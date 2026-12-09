/**
 * Streaming reader for the Israeli price-transparency XML ("PriceFull" files).
 *
 * The files are big (10-60 MB of XML per store), so they are never parsed as a whole document: this
 * reads the byte stream, decodes it incrementally (UTF-8, UTF-8 with BOM, UTF-16 LE/BE, or whatever the
 * XML declaration names, e.g. windows-1255), and yields one flat record per `<Item>` / `<Product>`
 * element (`{ ItemCode: '729...', ItemName: '...' }`). A malformed element (no closing tag, junk
 * between elements) is skipped; it never stops the stream.
 */

export type XmlRecord = Record<string, string>;

export interface XmlItemOptions {
  /** Element names that wrap one product. */
  itemTags?: readonly string[];
  /** A single element longer than this is treated as malformed and skipped. */
  maxItemChars?: number;
}

const DEFAULT_ITEM_TAGS = ['Item', 'Product'] as const;
// A real item is about 1 KB. The cap bounds the work one never-closing element can cause.
const DEFAULT_MAX_ITEM_CHARS = 50_000;

/** Pick a text decoder from the first bytes: BOM, UTF-16 without BOM, or the XML declaration. */
export function detectEncoding(head: Uint8Array): string {
  const b = (i: number): number => head[i] ?? -1;
  if (b(0) === 0xef && b(1) === 0xbb && b(2) === 0xbf) return 'utf-8';
  if (b(0) === 0xff && b(1) === 0xfe) return 'utf-16le';
  if (b(0) === 0xfe && b(1) === 0xff) return 'utf-16be';
  if (b(0) === 0x3c && b(1) === 0x00) return 'utf-16le'; // "<\0" without a BOM
  if (b(0) === 0x00 && b(1) === 0x3c) return 'utf-16be';
  const ascii = Buffer.from(head.subarray(0, 200)).toString('latin1');
  const declared = /^\s*<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/i.exec(ascii)?.[1]?.toLowerCase();
  if (declared !== undefined) {
    if (declared === 'utf-16' || declared === 'utf16') return 'utf-16le';
    try {
      new TextDecoder(declared);
      return declared;
    } catch {
      return 'utf-8'; // an encoding name this runtime does not know: decoding as UTF-8 is the best guess
    }
  }
  return 'utf-8';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decode XML character data: CDATA wrappers, the five named entities, numeric references. */
export function decodeXmlText(raw: string): string {
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, inner: string) =>
    inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  );
  return unwrapped
    .replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      return ENTITIES[entity] ?? whole;
    })
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim();
}

const CHILD = /<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/\1>)/g;

/** Flat `{ tag: text }` of the direct children of one element body (the first occurrence of a tag wins). */
export function parseElementChildren(body: string): XmlRecord {
  const record: XmlRecord = {};
  CHILD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CHILD.exec(body)) !== null) {
    const name = match[1];
    if (name === undefined || name in record) continue;
    record[name] = decodeXmlText(match[2] ?? '');
  }
  return record;
}

/** Yield one record per product element of an XML byte stream. */
export async function* iterateXmlItems(
  source: AsyncIterable<Uint8Array>,
  options: XmlItemOptions = {},
): AsyncGenerator<XmlRecord> {
  const tags = options.itemTags ?? DEFAULT_ITEM_TAGS;
  const maxItemChars = options.maxItemChars ?? DEFAULT_MAX_ITEM_CHARS;
  const startPattern = new RegExp(`<(${tags.join('|')})(?=[\\s>/])`);

  let decoder: TextDecoder | null = null;
  let head: Uint8Array[] = [];
  let headBytes = 0;
  let text = '';

  function* drain(final: boolean): Generator<XmlRecord> {
    for (;;) {
      const start = startPattern.exec(text);
      if (start === null) {
        // Keep a short tail: a start tag may be split across two chunks.
        text = final ? '' : text.slice(-64);
        return;
      }
      const tag = start[1] ?? '';
      const tagEnd = text.indexOf('>', start.index);
      if (tagEnd === -1) {
        text = text.slice(start.index);
        if (final || text.length > maxItemChars) text = '';
        return;
      }
      if (text[tagEnd - 1] === '/') {
        text = text.slice(tagEnd + 1); // an empty element: nothing to read
        continue;
      }
      const closing = `</${tag}>`;
      const close = text.indexOf(closing, tagEnd);
      if (close === -1) {
        if (final) {
          text = '';
          return;
        }
        if (text.length - start.index > maxItemChars) {
          text = text.slice(tagEnd + 1); // malformed (never closes): skip this start tag, look for the next
          continue;
        }
        text = text.slice(start.index);
        return;
      }
      const body = text.slice(tagEnd + 1, close);
      text = text.slice(close + closing.length);
      if (body.length <= maxItemChars) yield parseElementChildren(body);
    }
  }

  for await (const chunk of source) {
    if (decoder === null) {
      head.push(chunk);
      headBytes += chunk.byteLength;
      if (headBytes < 256) continue; // wait for enough bytes to detect the encoding
      decoder = new TextDecoder(detectEncoding(Buffer.concat(head)));
      text += decoder.decode(Buffer.concat(head), { stream: true });
      head = [];
    } else {
      text += decoder.decode(chunk, { stream: true });
    }
    yield* drain(false);
  }
  if (decoder === null) {
    const all = Buffer.concat(head);
    if (all.byteLength === 0) return;
    decoder = new TextDecoder(detectEncoding(all));
    text += decoder.decode(all, { stream: true });
  }
  text += decoder.decode();
  yield* drain(true);
}
