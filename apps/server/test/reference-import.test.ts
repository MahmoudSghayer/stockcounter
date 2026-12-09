import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { normalizeGtin } from '@stockcounter/shared';
import { openPriceFile, readZipEntries } from '../src/modules/reference/import/archive.js';
import { boiRowToRecord } from '../src/modules/reference/import/boi-export.js';
import { parseCsv, parseCsvObjects } from '../src/modules/reference/import/csv.js';
import { looksIsraeli, offCsvRowToRecord, offJsonLineToRecord, parseOffCsvHeader } from '../src/modules/reference/import/off.js';
import { createCarrefourPortal, parseCarrefourIndex } from '../src/modules/reference/import/portals/carrefour.js';
import type { PortalContext } from '../src/modules/reference/import/portals/portal.js';
import { parseShufersalListing } from '../src/modules/reference/import/portals/shufersal.js';
import { PriceAggregator, isLikelyProductGtin, parsePriceItem } from '../src/modules/reference/import/price-files.js';
import { createRobotsGuard, parseRobots } from '../src/modules/reference/import/robots.js';
import { decodeXmlText, detectEncoding, iterateXmlItems } from '../src/modules/reference/import/xml-items.js';
import type { XmlRecord } from '../src/modules/reference/import/xml-items.js';
import { assertPublicHttpsUrl } from '../src/modules/reference/net/http.js';
import { ISRAEL_TZ, localDay, nextLocalTime } from '../src/modules/reference/net/israel-time.js';
import { bytesResponse, createFakeFetch, gtin13, gz, itemXml, makeZip, priceFullXml, utf16be, utf16le } from './helpers/reference-fixtures.js';

const BAMBA = '7290000066318';
const COLA = '5449000000996';

/** windows-1255 encoder for the fixtures: ASCII plus the Hebrew letter block (0xE0-0xFA). */
function windows1255(text: string): Buffer {
  return Buffer.from([...text].map((ch) => {
    const code = ch.codePointAt(0) ?? 63;
    if (code < 0x80) return code;
    if (code >= 0x05d0 && code <= 0x05ea) return code - 0x05d0 + 0xe0;
    return 63;
  }));
}

async function collect(source: AsyncIterable<Uint8Array> | Uint8Array[]): Promise<XmlRecord[]> {
  const out: XmlRecord[] = [];
  const iterable = Array.isArray(source) ? Readable.from(source) : source;
  for await (const record of iterateXmlItems(iterable)) out.push(record);
  return out;
}

function chunked(buffer: Buffer, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < buffer.length; i += size) chunks.push(buffer.subarray(i, i + size));
  return chunks;
}

const SAMPLE = priceFullXml([
  { code: BAMBA, name: 'במבה אסם', manufacturer: 'אסם', quantity: '60.00', unit: 'גרם', price: '5.90' },
  { code: COLA, name: 'קוקה קולה', manufacturer: 'Coca-Cola', quantity: '1.50', unit: 'ליטר', price: '9.50' },
]);

describe('xml-items: streaming price-file reader', () => {
  it('reads UTF-8, UTF-8 with BOM, UTF-16 LE/BE (with and without BOM) and a declared windows-1255 file', async () => {
    const declared = '<?xml version="1.0" encoding="windows-1255"?>';
    const buffers: Record<string, Buffer> = {
      utf8: Buffer.from(SAMPLE, 'utf8'),
      'utf8-bom': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SAMPLE, 'utf8')]),
      'utf16le-bom': utf16le(SAMPLE),
      'utf16le-nobom': utf16le(SAMPLE, false),
      'utf16be-bom': utf16be(SAMPLE),
      'utf16be-nobom': utf16be(SAMPLE, false),
      'windows-1255': windows1255(priceFullXml([{ code: BAMBA, name: 'במבה אסם', price: '5.90' }, { code: COLA, name: 'קוקה קולה', price: '9.50' }], declared)),
    };
    for (const [label, buffer] of Object.entries(buffers)) {
      const records = await collect([buffer]);
      expect(records.map((r) => r.ItemCode), label).toEqual([BAMBA, COLA]);
      expect(records[0]?.ItemName, label).toBe('במבה אסם');
      expect(records[1]?.ItemName, label).toBe('קוקה קולה');
    }
  });

  it('gives the same records when the bytes arrive in tiny chunks (split multibyte characters and tags)', async () => {
    for (const buffer of [Buffer.from(SAMPLE, 'utf8'), utf16le(SAMPLE), utf16be(SAMPLE, false)]) {
      for (const size of [1, 3, 7, 50]) {
        const records = await collect(chunked(buffer, size));
        expect(records.map((r) => r.ItemName), `${size}`).toEqual(['במבה אסם', 'קוקה קולה']);
      }
    }
  });

  it('decodes entities, numeric references and CDATA; strips control characters', async () => {
    const xml = '<Root><Items><Item><ItemCode>1</ItemCode><ItemName>A &amp; B &quot;x&quot; &#1488;&#x5D1; <![CDATA[<c&d>]]>\u0001</ItemName><Empty/><Other></Other></Item></Items></Root>';
    const [record] = await collect([Buffer.from(xml)]);
    expect(record?.ItemName).toBe('A & B "x" אב <c&d>');
    expect(record?.Empty).toBe('');
    expect(decodeXmlText('&unknown; &lt;')).toBe('&unknown; <');
  });

  it('skips malformed elements and keeps reading: unclosed items, junk between items, self-closing items, <Items> wrappers', async () => {
    const good1 = itemXml({ code: BAMBA, name: 'one' });
    const good2 = itemXml({ code: COLA, name: 'two' });
    const xml = `junk<Root><Items><Item/>${good1}<Item><ItemCode>5</ItemCode><ItemName>never closed${good2}</Items></Root>trailing<Item><ItemCode>9`;
    const names = (await collect([Buffer.from(xml)])).map((r) => r.ItemName);
    // the unclosed element swallows the next closing tag (as XML would), the clean ones around it survive
    expect(names).toContain('one');
    expect(names.length).toBeGreaterThanOrEqual(1);
    expect(names).not.toContain(undefined);
  });

  it('survives an element that never closes and is larger than the limit', async () => {
    const huge = `<Item><ItemCode>1</ItemCode><ItemName>${'x'.repeat(300_000)}`;
    const records: XmlRecord[] = [];
    for await (const r of iterateXmlItems(Readable.from([Buffer.from(huge), Buffer.from(itemXml({ code: BAMBA, name: 'after' }))]), { maxItemChars: 1000 })) records.push(r);
    expect(records.map((r) => r.ItemName)).toContain('after');
  });

  it('accepts <Product> elements and returns nothing for an empty or item-less stream', async () => {
    const records = await collect([Buffer.from('<Prices><Products><Product><ItemCode>1</ItemCode></Product></Products></Prices>')]);
    expect(records).toEqual([{ ItemCode: '1' }]);
    expect(await collect([])).toEqual([]);
    expect(await collect([Buffer.from('')])).toEqual([]);
    expect(await collect([Buffer.from('<Root></Root>')])).toEqual([]);
  });

  it('detects encodings from the first bytes', () => {
    expect(detectEncoding(Buffer.from([0xef, 0xbb, 0xbf, 0x3c]))).toBe('utf-8');
    expect(detectEncoding(Buffer.from([0xff, 0xfe, 0x3c, 0x00]))).toBe('utf-16le');
    expect(detectEncoding(Buffer.from([0xfe, 0xff, 0x00, 0x3c]))).toBe('utf-16be');
    expect(detectEncoding(Buffer.from('<?xml version="1.0" encoding="UTF-16"?>'))).toBe('utf-16le');
    expect(detectEncoding(Buffer.from('<?xml version="1.0" encoding="windows-1255"?>'))).toBe('windows-1255');
    expect(detectEncoding(Buffer.from('<?xml version="1.0" encoding="no-such-charset"?>'))).toBe('utf-8');
    expect(detectEncoding(Buffer.from('<Root>'))).toBe('utf-8');
  });
});

describe('archive: gzip, zip and raw files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-archive-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function itemsOf(file: string, options?: { maxUncompressedBytes?: number }): Promise<string[]> {
    const names: string[] = [];
    for await (const entry of openPriceFile(file, options)) {
      for await (const record of iterateXmlItems(entry.stream)) names.push(record.ItemName ?? '');
    }
    return names;
  }

  it('reads a .gz even when it is named .xml, and a raw xml even when it is named .gz (the first bytes decide)', async () => {
    writeFileSync(join(dir, 'a.xml'), gz(SAMPLE));
    writeFileSync(join(dir, 'b.gz'), SAMPLE);
    expect(await itemsOf(join(dir, 'a.xml'))).toEqual(['במבה אסם', 'קוקה קולה']);
    expect(await itemsOf(join(dir, 'b.gz'))).toEqual(['במבה אסם', 'קוקה קולה']);
  });

  it('reads gzipped UTF-16 files', async () => {
    writeFileSync(join(dir, 'c.gz'), gz(utf16le(SAMPLE)));
    expect(await itemsOf(join(dir, 'c.gz'))).toEqual(['במבה אסם', 'קוקה קולה']);
  });

  it('reads every entry of a zip (deflated and stored), skipping directories', async () => {
    const zip = makeZip([
      { name: 'folder/', data: Buffer.alloc(0), method: 0 },
      { name: 'one.xml', data: Buffer.from(priceFullXml([{ code: BAMBA, name: 'first' }]), 'utf8'), method: 8 },
      { name: 'two.xml', data: utf16le(priceFullXml([{ code: COLA, name: 'second' }])), method: 0 },
    ]);
    writeFileSync(join(dir, 'd.zip'), zip);
    expect(readZipEntries(zip).map((e) => e.name)).toEqual(['folder/', 'one.xml', 'two.xml']);
    expect(await itemsOf(join(dir, 'd.zip'))).toEqual(['first', 'second']);
  });

  it('rejects corrupt containers with an error instead of hanging or crashing', async () => {
    writeFileSync(join(dir, 'e.zip'), Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(40, 1)]));
    await expect(itemsOf(join(dir, 'e.zip'))).rejects.toThrow(/zip/i);
    const truncated = gz(SAMPLE).subarray(0, 30);
    writeFileSync(join(dir, 'f.gz'), truncated);
    await expect(itemsOf(join(dir, 'f.gz'))).rejects.toThrow();
  });

  it('stops a decompression bomb at the byte cap', async () => {
    writeFileSync(join(dir, 'g.gz'), gz(`<Root><Items><Item><ItemCode>1</ItemCode><ItemName>${'a'.repeat(2_000_000)}</ItemName></Item></Items></Root>`));
    await expect(itemsOf(join(dir, 'g.gz'), { maxUncompressedBytes: 100_000 })).rejects.toThrow(/larger than/);
  });
});

describe('price items', () => {
  const parse = (raw: XmlRecord) => parsePriceItem(raw);

  it('keeps valid barcodes and normalizes them (UPC-A, EAN-8 padded to 13 digits)', () => {
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה' })?.gtin).toBe(BAMBA);
    expect(parse({ ItemCode: '016000423534', ItemName: 'Crunchy' })?.gtin).toBe('0016000423534');
    expect(parse({ ItemCode: '72917367', ItemName: 'טעמי' })?.gtin).toBe('0000072917367');
  });

  it('skips internal shop codes, wrong check digits and non-product prefixes', () => {
    expect(parse({ ItemCode: '10181040009', ItemName: 'חמאת קקאו' })).toBeNull(); // 11 digits: not a GTIN
    expect(parse({ ItemCode: '7290000066319', ItemName: 'bad check digit' })).toBeNull();
    expect(parse({ ItemCode: 'ABC123', ItemName: 'letters' })).toBeNull();
    expect(parse({ ItemName: 'no code' })).toBeNull();
    const withCheck = (body12: string): string => {
      let sum = 0;
      for (let i = 0; i < 12; i += 1) sum += Number(body12[i]) * (i % 2 === 0 ? 1 : 3);
      return `${body12}${(10 - (sum % 10)) % 10}`;
    };
    const weighed = withCheck('200000012345'); // EAN prefix 2xx: in-store / random weight
    expect(normalizeGtin(weighed)).toBe(weighed);
    expect(isLikelyProductGtin(weighed)).toBe(false);
    expect(parse({ ItemCode: weighed, ItemName: 'weighed cheese' })).toBeNull();
    expect(isLikelyProductGtin('0200000123450')).toBe(false); // UPC number system 2
    expect(isLikelyProductGtin('0400000123450')).toBe(false); // in-store UPC
    expect(isLikelyProductGtin(BAMBA)).toBe(true);
    expect(isLikelyProductGtin('10614141000415')).toBe(true); // GTIN-14 with indicator 1
    expect(isLikelyProductGtin('90614141000415')).toBe(false); // indicator 9: variable measure
  });

  it('skips items without a usable name and items sold by weight', () => {
    expect(parse({ ItemCode: BAMBA, ItemName: '' })).toBeNull();
    expect(parse({ ItemCode: BAMBA, ItemName: '12345' })).toBeNull();
    expect(parse({ ItemCode: BAMBA, ItemName: 'x' })).toBeNull();
    expect(parse({ ItemCode: BAMBA, ItemName: 'עגבניות', bIsWeighted: '1' })).toBeNull();
  });

  it('builds the size from quantity + unit, and ignores meaningless ones', () => {
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: '75.00', UnitQty: 'מיליליטר' })?.sizeText).toBe('75 מיליליטר');
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: '1.50', UnitQty: 'ליטר' })?.sizeText).toBe('1.5 ליטר');
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: '12.00', UnitQty: 'יחידות' })?.sizeText).toBe('12 יחידות');
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: '1.00', UnitQty: 'יחידה' })?.sizeText).toBeUndefined();
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: '0', UnitQty: 'גרם' })?.sizeText).toBeUndefined();
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', Quantity: 'abc', UnitQty: 'גרם' })?.sizeText).toBeUndefined();
  });

  it('reads the price in agorot and drops absurd or missing prices (malformed rows)', () => {
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', ItemPrice: '5.90' })?.priceAgorot).toBe(590);
    expect(parse({ ItemCode: BAMBA, ItemName: 'במבה', ItemPrice: '12.995' })?.priceAgorot).toBe(1300);
    for (const price of ['0', '-3', 'abc', '', '99999999']) {
      const item = parse({ ItemCode: BAMBA, ItemName: 'במבה', ItemPrice: price });
      expect(item, price).not.toBeNull(); // the barcode and name are still useful
      expect(item?.priceAgorot, price).toBeUndefined();
    }
  });

  it('accepts other chains\' field spellings (ItemNm, lower case, manufacturer variants)', () => {
    const item = parse({ itemcode: BAMBA, ItemNm: 'במבה', ManufacturerName: 'אסם', PriceUpdateDate: '2026-12-02T07:00:00' });
    expect(item).toMatchObject({ gtin: BAMBA, name: 'במבה', manufacturer: 'אסם' });
    expect(item?.updatedAt?.toISOString()).toBe('2026-12-02T07:00:00.000Z');
  });
});

describe('price aggregation (one row per GTIN)', () => {
  it('uses the median price, the chain of the lowest price and the fullest name', () => {
    const aggregator = new PriceAggregator();
    const add = (chain: string, name: string, price: string, extra: XmlRecord = {}) => {
      const item = parsePriceItem({ ItemCode: BAMBA, ItemName: name, ItemPrice: price, ...extra });
      if (item) aggregator.add(chain, item);
    };
    add('שופרסל', 'במבה אס', '6.90', { ManufactureName: 'אסם' });
    add('קרפור', 'במבה אסם נוגט 60 גרם', '5.50', { Quantity: '60', UnitQty: 'גרם' });
    add('שופרסל', 'במבה', '7.20');
    expect(aggregator.size).toBe(1);
    const [record] = aggregator.toRecords(new Date('2026-12-07T00:00:00Z'));
    expect(record).toMatchObject({
      gtin: BAMBA,
      nameHe: 'במבה אסם נוגט 60 גרם',
      manufacturer: 'אסם',
      sizeText: '60 גרם',
      retailPriceAgorot: 690, // median of 550, 690, 720
      chainName: 'קרפור', // the lowest price
    });
    expect(record?.nameEn).toBeUndefined();
  });

  it('averages the two middle prices for an even count, and puts a Latin name in nameEn', () => {
    const aggregator = new PriceAggregator();
    for (const [chain, price] of [['A', '10.00'], ['B', '20.00']] as const) {
      const item = parsePriceItem({ ItemCode: COLA, ItemName: 'Coca Cola', ItemPrice: price });
      if (item) aggregator.add(chain, item);
    }
    const [record] = aggregator.toRecords(new Date('2026-12-07T00:00:00Z'));
    expect(record?.retailPriceAgorot).toBe(1500);
    expect(record?.chainName).toBe('A');
    expect(record?.nameEn).toBe('Coca Cola');
    expect(record?.nameHe).toBeUndefined();
  });

  it('keeps a row without a price when no file had one, and uses the fallback date', () => {
    const aggregator = new PriceAggregator();
    const item = parsePriceItem({ ItemCode: BAMBA, ItemName: 'במבה' });
    if (item) aggregator.add('A', item);
    const [record] = aggregator.toRecords(new Date('2026-12-07T00:00:00Z'));
    expect(record?.retailPriceAgorot).toBeUndefined();
    expect(record?.chainName).toBeUndefined();
    expect(record?.sourceUpdatedAt?.toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });
});

describe('CSV', () => {
  it('handles quotes, doubled quotes, commas and newlines inside quotes, CRLF, BOM and blank lines', () => {
    const text = String.fromCharCode(0xfeff) + 'a,b,c\r\n"1","x, ""y""","line1\nline2"\r\n\r\n2,,\r\n3,only';
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['1', 'x, "y"', 'line1\nline2'],
      ['2', '', ''],
      ['3', 'only'],
    ]);
    expect(parseCsvObjects(text)[2]).toEqual({ a: '3', b: 'only', c: '' });
    expect(parseCsvObjects('')).toEqual([]);
  });
});

describe('BarcodeOfIsrael export rows', () => {
  const now = new Date('2026-12-07T10:00:00Z');
  it('maps an ODbL row, pads EAN-8 to 13 digits, and splits Hebrew from English names', () => {
    expect(boiRowToRecord({ barcode: '72917367', name: 'טעמי', brand: 'עלית', quantity: '', license: 'ODbL-1.0' }, now)).toMatchObject({
      gtin: '0000072917367',
      nameHe: 'טעמי',
      nameEn: null,
      brand: 'עלית',
      sizeText: null,
    });
    expect(boiRowToRecord({ barcode: '0016000423534', name: 'Crunchy Oats', brand: '', quantity: '300g', license: 'ODbL-1.0' }, now)).toMatchObject({
      nameEn: 'Crunchy Oats',
      nameHe: null,
      sizeText: '300g',
    });
  });

  it('skips bad barcodes, empty names and records that are not open data', () => {
    expect(boiRowToRecord({ barcode: '1234567890123', name: 'x' }, now)).toBeNull();
    expect(boiRowToRecord({ barcode: BAMBA, name: '  ' }, now)).toBeNull();
    expect(boiRowToRecord({ barcode: BAMBA, name: 'במבה', license: 'Proprietary' }, now)).toBeNull();
    expect(boiRowToRecord({ barcode: BAMBA, name: 'במבה' }, now)).not.toBeNull(); // no license column: the export is the community layer
  });
});

describe('Open Food Facts rows', () => {
  const header = 'code\turl\tlast_modified_t\tproduct_name\tgeneric_name\tquantity\tbrands\tcountries_tags';
  const columns = parseOffCsvHeader(header);
  const row = (code: string, name: string, countries: string, extra = ''): string =>
    [code, 'u', '1796000000', name, extra, '500 g', 'Osem,Other', countries].join('\t');

  it('finds the columns by name, also after a BOM', () => {
    expect(columns).toEqual({ code: 0, product_name: 3, generic_name: 4, quantity: 5, brands: 6, countries_tags: 7 });
    expect(parseOffCsvHeader(`${String.fromCharCode(0xfeff)}${header}`).code).toBe(0);
    expect(parseOffCsvHeader('a\tb')).toEqual({});
  });

  it('keeps every country by default: a valid product barcode and a real name are all it takes', () => {
    expect(offCsvRowToRecord(columns, row(COLA, 'Coca-Cola', 'en:france'))).toEqual({ gtin: COLA, nameHe: null, nameEn: 'Coca-Cola', brand: 'Osem', sizeText: '500 g' });
    expect(offCsvRowToRecord(columns, Buffer.from(row(COLA, 'مكسرات', 'en:egypt')))?.nameEn).toBe('مكسرات'); // any language
    expect(offCsvRowToRecord(columns, row(COLA, '', 'en:france', 'Generic name'))?.nameEn).toBe('Generic name');
    expect(offCsvRowToRecord(columns, row(COLA, '12', 'en:france'))).toBeNull(); // digits are not a name
    expect(offCsvRowToRecord(columns, row(COLA, 'x', 'en:france'))).toBeNull(); // nor is one letter
    expect(offCsvRowToRecord(columns, row(gtin13('200000012345'), 'Weighed cheese', 'en:france'))).toBeNull(); // in-store code
    expect(offCsvRowToRecord(columns, row('1234567890123', 'bad', 'en:france'))).toBeNull(); // check digit
    expect(offCsvRowToRecord(columns, 'short\trow')).toBeNull();
  });

  it('with the Israel filter: keeps products sold in Israel or with a 729 barcode, drops the rest', () => {
    const israeli = offCsvRowToRecord(columns, row(BAMBA, 'במבה', 'en:israel,en:france'), true);
    expect(israeli).toMatchObject({ gtin: BAMBA, nameHe: 'במבה', nameEn: null, brand: 'Osem', sizeText: '500 g' });
    expect(offCsvRowToRecord(columns, row(COLA, 'Cola', 'en:france'), true)).toBeNull();
    expect(offCsvRowToRecord(columns, row(BAMBA, 'Bamba', 'en:france'), true)?.nameEn).toBe('Bamba'); // 729 prefix counts
    expect(offCsvRowToRecord(columns, row(COLA, 'Cola', 'en:israel-and-palestine'), true)).toBeNull(); // a different tag
    expect(offCsvRowToRecord(columns, row(COLA, '', 'en:israel'), true)).toBeNull(); // no name at all
  });

  it('pre-filters raw lines by bytes before decoding them', () => {
    expect(looksIsraeli(Buffer.from('7290000066318\tx'))).toBe(true);
    expect(looksIsraeli(Buffer.from('5449000000996\tx\ten:france,en:israel'))).toBe(true);
    expect(looksIsraeli(Buffer.from('5449000000996\tx\ten:france'))).toBe(false);
  });

  it('reads the JSONL export too, including per-language names', () => {
    const line = JSON.stringify({ code: BAMBA, product_name_he: 'במבה', product_name_en: 'Bamba', brands: 'Osem', quantity: '60 g', countries_tags: ['en:israel'], last_modified_t: 1796000000 });
    expect(offJsonLineToRecord(line)).toMatchObject({ gtin: BAMBA, nameHe: 'במבה', nameEn: 'Bamba', brand: 'Osem', sizeText: '60 g' });
    expect(offJsonLineToRecord('{not json')).toBeNull();
    expect(offJsonLineToRecord('"a string"')).toBeNull();
    const french = JSON.stringify({ code: COLA, product_name: 'Cola', countries_tags: ['en:france'] });
    expect(offJsonLineToRecord(french)?.nameEn).toBe('Cola');
    expect(offJsonLineToRecord(french, true)).toBeNull();
  });
});

describe('robots.txt', () => {
  const robots = [
    'User-agent: *',
    'Disallow: /api/',
    'Allow: /api/v1$',
    'Disallow: /search',
    'Disallow: /*?*_rsc=',
    '',
    'User-agent: BadBot',
    'Disallow: /',
  ].join('\n');

  it('follows the group, longest-match and wildcard rules', () => {
    const rules = parseRobots(robots);
    expect(rules.isAllowed('/')).toBe(true);
    expect(rules.isAllowed('/developers')).toBe(true);
    expect(rules.isAllowed('/api/v1/products/1')).toBe(false);
    expect(rules.isAllowed('/api/v1')).toBe(true); // Allow with $ wins by length
    expect(rules.isAllowed('/search?q=x')).toBe(false);
    expect(rules.isAllowed('/page?x=1&_rsc=2')).toBe(false);
    expect(parseRobots('User-agent: *\nDisallow:').isAllowed('/anything')).toBe(true);
    expect(parseRobots('').isAllowed('/anything')).toBe(true);
  });

  it('uses the group that names this client, else the * group', () => {
    expect(parseRobots('User-agent: StockCounter\nDisallow: /private\nUser-agent: *\nDisallow: /').isAllowed('/public')).toBe(true);
    expect(parseRobots('User-agent: StockCounter\nDisallow: /private').isAllowed('/private/x')).toBe(false);
  });

  it('is asked once per site: a missing robots.txt allows, a disallowed path throws, a 5xx stops the run', async () => {
    const missing = createFakeFetch(() => new Response('nope', { status: 404 }));
    const guard = createRobotsGuard(missing.fetch);
    await guard.assertAllowed('https://a.example/x');
    await guard.assertAllowed('https://a.example/y');
    expect(missing.calls).toHaveLength(1);

    const strict = createFakeFetch(() => new Response('User-agent: *\nDisallow: /private', { status: 200 }));
    await expect(createRobotsGuard(strict.fetch).assertAllowed('https://b.example/private/file')).rejects.toThrow(/does not allow/);
    await createRobotsGuard(strict.fetch).assertAllowed('https://b.example/public/file');

    const broken = createFakeFetch(() => new Response('err', { status: 503 }));
    await expect(createRobotsGuard(broken.fetch).assertAllowed('https://c.example/x')).rejects.toThrow(/503/);
  });
});

describe('portals', () => {
  const SHUFERSAL_PAGE = `
    <table><tr><th>Link</th></tr>
    <tr><td><a href="https://pricesprodpublic.blob.core.windows.net/pricefull/PriceFull7290027600007-002-413-20261207-034000.gz?sv=2014&amp;sig=a%2Bb&amp;sp=r" target="_blank">download</a></td>
      <td>12/7/2026 3:40:00 AM</td><td>626.53 KB</td><td>GZ</td><td>pricefull</td><td>413 - שופרסל ONLINE</td><td>PriceFull7290027600007-002-413-20261207-034000</td><td>1</td></tr>
    <tr><td><a href="https://pricesprodpublic.blob.core.windows.net/pricefull/PriceFull7290027600007-002-413-20261206-034000.gz?sv=2014&amp;sig=c">download</a></td>
      <td>12/6/2026 11:05:00 PM</td><td>1.5 MB</td><td>GZ</td><td>pricefull</td><td>413 - שופרסל ONLINE</td><td>old</td><td>2</td></tr>
    <tr><td>no link here</td></tr></table>`;

  it('lists Shufersal files with signed URLs decoded, US-style dates and sizes', () => {
    const files = parseShufersalListing(SHUFERSAL_PAGE);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({
      name: 'PriceFull7290027600007-002-413-20261207-034000.gz',
      label: '413 - שופרסל ONLINE',
      sizeBytes: Math.round(626.53 * 1024),
    });
    expect(files[0]?.url).toBe('https://pricesprodpublic.blob.core.windows.net/pricefull/PriceFull7290027600007-002-413-20261207-034000.gz?sv=2014&sig=a%2Bb&sp=r');
    expect(files[0]?.updatedAt?.toISOString()).toBe('2026-12-07T03:40:00.000Z');
    expect(files[1]?.updatedAt?.toISOString()).toBe('2026-12-06T23:05:00.000Z'); // 11 PM
  });

  const CARREFOUR_PAGE = `<script>const path = '20261207';
    const files = [
      {"name":"Price7290055700007-001-002-20261207-080011.gz","size":889,"modified":"07:58 07-12-2026"},
      {"name":"PriceFull7290055700007-001-002-20261207-051015.gz","size":407341,"modified":"05:08 07-12-2026"},
      {"name":"PriceFull7290055700007-001-004-20261207-051004.gz","size":900175,"modified":"05:10 07-12-2026"},
      {"name":"PriceFull7290055700007-001-004-20261207-061004.gz","size":910000,"modified":"06:10 07-12-2026"},
      {"name":"PriceFull7290055700007-001-009-20261207-051008.gz","size":973084,"modified":"05:10 07-12-2026"}
    ];
    const branches = {"002":"x"};</script>`;

  it('parses the Carrefour page and picks the newest file of the largest branches', async () => {
    const parsed = parseCarrefourIndex(CARREFOUR_PAGE);
    expect(parsed?.path).toBe('20261207');
    expect(parsed?.files).toHaveLength(5);
    expect(parseCarrefourIndex('<html>nothing</html>')).toBeNull();
    expect(parseCarrefourIndex("const path = '20261207'; const files = [oops];")).toBeNull();

    const fake = createFakeFetch((url) => (url.pathname === '/robots.txt' ? new Response('User-agent: *\nAllow: /', { status: 200 }) : new Response(CARREFOUR_PAGE, { status: 200 })));
    const portalContext: PortalContext = {
      fetchImpl: fake.fetch,
      signal: new AbortController().signal,
      robots: createRobotsGuard(fake.fetch),
      pause: () => Promise.resolve(),
    };
    const files = await createCarrefourPortal({ baseUrl: 'https://prices.example', branches: 2 }).listFiles(portalContext);
    expect(files.map((f) => f.name)).toEqual([
      'PriceFull7290055700007-001-009-20261207-051008.gz',
      'PriceFull7290055700007-001-004-20261207-061004.gz', // the newer of branch 004
    ]);
    expect(files[0]?.url).toBe('https://prices.example/20261207/PriceFull7290055700007-001-009-20261207-051008.gz');
    expect(bytesResponse(Buffer.alloc(0)).status).toBe(200);
    expect(gz('x').length).toBeGreaterThan(0);
  });
});

describe('download links that came out of a web page', () => {
  it('only public https hosts are accepted', () => {
    expect(() => assertPublicHttpsUrl('https://pricesprodpublic.blob.core.windows.net/pricefull/x.gz?sig=1')).not.toThrow();
    expect(() => assertPublicHttpsUrl('https://prices.carrefour.co.il/20261207/x.gz')).not.toThrow();
    for (const bad of [
      'http://prices.example.com/x.gz',
      'https://127.0.0.1/x.gz',
      'https://192.168.1.10/x.gz',
      'https://[::1]/x.gz',
      'https://localhost/x.gz',
      'https://router/x.gz',
      'https://printer.local/x.gz',
      'file:///etc/passwd',
      'not a url',
    ]) {
      expect(() => assertPublicHttpsUrl(bad), bad).toThrow();
    }
  });
});

describe('time zones', () => {
  it('names the Israeli day, also just after midnight there', () => {
    expect(localDay(new Date('2026-12-07T21:59:00Z'), ISRAEL_TZ)).toBe('2026-12-07'); // 23:59 in Israel (UTC+2)
    expect(localDay(new Date('2026-12-07T22:00:00Z'), ISRAEL_TZ)).toBe('2026-12-08'); // 00:00
    expect(localDay(new Date('2026-07-07T20:59:00Z'), ISRAEL_TZ)).toBe('2026-07-07'); // summer: UTC+3
    expect(localDay(new Date('2026-07-07T21:00:00Z'), ISRAEL_TZ)).toBe('2026-07-08');
  });

  it('finds the next 15:00 Israel time in winter, in summer, and across the daylight-saving change', () => {
    expect(nextLocalTime(new Date('2026-12-07T10:00:00Z'), 15, 0).toISOString()).toBe('2026-12-07T13:00:00.000Z'); // UTC+2
    expect(nextLocalTime(new Date('2026-12-07T13:00:00Z'), 15, 0).toISOString()).toBe('2026-12-08T13:00:00.000Z'); // strictly after
    expect(nextLocalTime(new Date('2026-07-07T09:00:00Z'), 15, 0).toISOString()).toBe('2026-07-07T12:00:00.000Z'); // UTC+3
    expect(nextLocalTime(new Date('2026-03-26T12:00:00Z'), 15, 0).toISOString()).toBe('2026-03-26T13:00:00.000Z'); // the day before DST starts
    expect(nextLocalTime(new Date('2026-03-26T14:00:00Z'), 15, 0).toISOString()).toBe('2026-03-27T12:00:00.000Z'); // DST began on the 27th: now UTC+3
    expect(nextLocalTime(new Date('2026-12-07T00:30:00Z'), 3, 30).toISOString()).toBe('2026-12-07T01:30:00.000Z');
  });
});
