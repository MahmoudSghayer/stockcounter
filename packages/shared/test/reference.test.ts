import { describe, expect, it } from 'vitest';
import {
  REFERENCE_ATTRIBUTIONS,
  REFERENCE_HIT_SOURCES,
  REFERENCE_SOURCE_ENABLED_KEYS,
  SETTING_DEFINITIONS,
  STORED_REFERENCE_SOURCES,
  UPCITEMDB_MAX_DAILY_BUDGET,
  defaultSettings,
  expandUpcE,
  isValidGtin,
  normalizeGtin,
  referenceHitSchema,
  referenceLookupParamsSchema,
  referenceSearchQuerySchema,
  referenceSyncRequestSchema,
} from '../src/index.js';

/** Independent GS1 check-digit implementation (weights 3,1,3,1... from the right) used to build valid numbers. */
function withCheck(body: string): string {
  let sum = 0;
  let weight = 3;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

describe('normalizeGtin / isValidGtin', () => {
  it('accepts well-known valid numbers of every symbology', () => {
    expect(normalizeGtin('4006381333931')).toBe('4006381333931'); // EAN-13
    expect(normalizeGtin('7290000000008')).toBe('7290000000008'); // an Israeli (729) EAN-13
    expect(normalizeGtin('036000291452')).toBe('0036000291452'); // UPC-A → 13 digits
    expect(normalizeGtin('96385074')).toBe('0000096385074'); // EAN-8 → 13 digits
    expect(normalizeGtin('10614141000415')).toBe('10614141000415'); // GTIN-14 with an indicator digit stays 14
    expect(normalizeGtin('04006381333931')).toBe('4006381333931'); // GTIN-14 with indicator 0 → its 13-digit form
  });

  it('gives one key to one product whatever form it arrives in', () => {
    const forms = ['0036000291452', '036000291452', '0 36000 29145 2', '036-000-291-452', '00036000291452', '  036000291452  '];
    for (const form of forms) expect(normalizeGtin(form), form).toBe('0036000291452');
  });

  it('reads an 8-digit code as UPC-E only when it is not a valid EAN-8 (known pair 04252614 → 042100005264)', () => {
    expect(expandUpcE('04252614')).toBe('042100005264');
    expect(normalizeGtin('04252614')).toBe('0042100005264'); // bad EAN-8 check digit, valid once expanded
    expect(normalizeGtin('96385074')).toBe('0000096385074'); // plain EAN-8
    // 12345670 is a valid EAN-8 AND expands to a valid UPC-A (123456000070): the EAN-8 reading wins.
    expect(expandUpcE('12345670')).toBe('123456000070');
    expect(normalizeGtin('12345670')).toBe('0000012345670');
    // not a valid EAN-8 and the expansion has a bad check digit either
    expect(normalizeGtin('04252615')).toBeNull();
  });

  it('expands every UPC-E zero-suppression pattern (last digit 0-2, 3, 4, 5-9) to the right 12-digit UPC-A', () => {
    const cases: Array<[string, string]> = [
      ['0', '01200000345'],
      ['1', '01210000345'],
      ['2', '01220000345'],
      ['3', '01230000045'],
      ['4', '01234000005'],
      ['5', '01234500005'],
      ['9', '01234500009'],
    ];
    for (const [d6, bodyA] of cases) {
      const upcA = withCheck(bodyA);
      const upcE = `0${'12345'}${d6}${upcA.slice(-1)}`;
      expect(upcA).toHaveLength(12);
      expect(expandUpcE(upcE), `UPC-E ${upcE}`).toBe(upcA);
    }
  });

  it('expandUpcE refuses what is not a UPC-E', () => {
    expect(expandUpcE('24252614')).toBeNull(); // number system must be 0 or 1
    expect(expandUpcE('0425261')).toBeNull(); // 7 digits
    expect(expandUpcE('042526145')).toBeNull(); // 9 digits
    expect(expandUpcE('0425261A')).toBeNull();
  });

  it('rejects bad check digits, wrong lengths, letters and empty input', () => {
    expect(normalizeGtin('4006381333932')).toBeNull(); // wrong check digit
    expect(normalizeGtin('036000291453')).toBeNull();
    expect(normalizeGtin('96385075')).toBeNull();
    expect(normalizeGtin('10614141000416')).toBeNull();
    expect(normalizeGtin('40063813339312')).toBeNull(); // 14 digits, bad check
    expect(normalizeGtin('4006381333')).toBeNull(); // 10 digits
    expect(normalizeGtin('400638133393100')).toBeNull(); // 15 digits
    expect(normalizeGtin('40063A1333931')).toBeNull();
    expect(normalizeGtin('')).toBeNull();
    expect(normalizeGtin('   ')).toBeNull();
    expect(normalizeGtin('1234')).toBeNull(); // an internal shop code
    expect(isValidGtin('4006381333931')).toBe(true);
    expect(isValidGtin('4006381333932')).toBe(false);
    expect(isValidGtin('not a barcode')).toBe(false);
  });

  it('catches EVERY wrong check digit and every single-digit typo in the body (property over many numbers)', () => {
    let seed = 12345;
    const rand = (): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
      return seed;
    };
    for (let n = 0; n < 200; n += 1) {
      const body = Array.from({ length: 12 }, () => String(rand() % 10)).join('');
      const valid = withCheck(body);
      expect(isValidGtin(valid), valid).toBe(true);
      const last = Number(valid.slice(-1));
      for (let wrong = 0; wrong <= 9; wrong += 1) {
        if (wrong !== last) expect(isValidGtin(`${body}${wrong}`), `${body}${wrong}`).toBe(false);
      }
      // A single mistyped digit anywhere in the body is always caught (the GS1 weights 1 and 3 are both invertible mod 10).
      const at = rand() % 12;
      const replacement = (Number(body[at]) + 1 + (rand() % 9)) % 10;
      const typo = `${body.slice(0, at)}${replacement}${body.slice(at + 1)}${valid.slice(-1)}`;
      expect(isValidGtin(typo), typo).toBe(false);
    }
  });

  it('normalizes valid generated numbers of each length', () => {
    const ean8 = withCheck('2345678');
    const upcA = withCheck('12345678901');
    const ean13 = withCheck('123456789012');
    const gtin14 = withCheck('1234567890123');
    expect(normalizeGtin(ean8)).toBe(ean8.padStart(13, '0'));
    expect(normalizeGtin(upcA)).toBe(upcA.padStart(13, '0'));
    expect(normalizeGtin(ean13)).toBe(ean13);
    expect(normalizeGtin(gtin14)).toBe(gtin14); // indicator digit 1 → stays 14 digits
  });
});

describe('reference schemas and constants', () => {
  const hit = {
    gtin: '7290000000008',
    source: 'OPEN_FOOD_FACTS',
    name: 'שמן זית',
    brand: 'Yad Mordechai',
    sizeText: '500 ml',
    retailPriceAgorot: 3590,
    chainName: 'Shufersal',
    attribution: { label: 'Open Food Facts (ODbL)', url: 'https://world.openfoodfacts.org' },
    live: false,
  };

  it('validates a ReferenceHit, strips unknown fields (no raw API data can leak) and rejects bad ones', () => {
    expect(referenceHitSchema.parse(hit)).toEqual(hit);
    const parsed = referenceHitSchema.parse({ ...hit, apiKey: 'secret', rawResponse: { x: 1 } });
    expect(parsed).not.toHaveProperty('apiKey');
    expect(parsed).not.toHaveProperty('rawResponse');
    expect(referenceHitSchema.safeParse({ ...hit, gtin: '123' }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, gtin: '72900000000A8' }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, source: 'GOOGLE' }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, retailPriceAgorot: -1 }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, retailPriceAgorot: 12.5 }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, name: '' }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, attribution: { label: 'x', url: 'not a url' } }).success).toBe(false);
    expect(referenceHitSchema.safeParse({ ...hit, live: 'yes' }).success).toBe(false);
    const minimal = { gtin: '7290000000008', source: 'WIZSTORE', name: 'x', attribution: REFERENCE_ATTRIBUTIONS.WIZSTORE, live: true };
    expect(referenceHitSchema.safeParse(minimal).success).toBe(true);
  });

  it('WizStore is live-only (never a stored source) and every source has an attribution', () => {
    // The order is the order "update all" runs them in: the team's products first, the 1.5 GB world dump last.
    expect([...STORED_REFERENCE_SOURCES]).toEqual([
      'LOCAL',
      'PRICE_FILE',
      'BARCODE_OF_ISRAEL',
      'OPEN_PRODUCTS_FACTS',
      'OPEN_BEAUTY_FACTS',
      'OPEN_PET_FOOD_FACTS',
      'OPEN_FOOD_FACTS',
      'GS1',
    ]);
    expect([...REFERENCE_HIT_SOURCES]).toEqual([...STORED_REFERENCE_SOURCES, 'WIZSTORE', 'UPCITEMDB']);
    for (const live of ['WIZSTORE', 'UPCITEMDB']) expect((STORED_REFERENCE_SOURCES as readonly string[]).includes(live)).toBe(false);
    for (const source of REFERENCE_HIT_SOURCES) expect(REFERENCE_ATTRIBUTIONS[source].label.length).toBeGreaterThan(0);
    expect(REFERENCE_ATTRIBUTIONS.WIZSTORE.label).toContain('WizStore');
    expect(REFERENCE_ATTRIBUTIONS.UPCITEMDB.label).toContain('UPCitemdb');
    for (const odbl of ['OPEN_FOOD_FACTS', 'OPEN_PRODUCTS_FACTS', 'OPEN_BEAUTY_FACTS', 'OPEN_PET_FOOD_FACTS'] as const) {
      expect(REFERENCE_ATTRIBUTIONS[odbl].label).toContain('ODbL');
    }
  });

  it('has a setting switch per stored source plus the live-source and budget settings, with safe defaults', () => {
    const keys = Object.keys(SETTING_DEFINITIONS);
    for (const source of STORED_REFERENCE_SOURCES) expect(keys).toContain(REFERENCE_SOURCE_ENABLED_KEYS[source]);
    const defaults = defaultSettings();
    expect(defaults['reference.priceFile.enabled']).toBe(true);
    expect(defaults['reference.openFoodFacts.enabled']).toBe(true);
    expect(defaults['reference.gs1.enabled']).toBe(false); // off until the owner gets access
    expect(defaults['reference.barcodeOfIsrael.enabled']).toBe(true); // free ODbL export; its terms were read (HANDOFF-E section 3)
    expect(defaults['reference.wizstore.enabled']).toBe(false); // needs a personal key
    expect(defaults['reference.barcodeOfIsraelLive.enabled']).toBe(true);
    expect(defaults['reference.wizstore.dailyBudget']).toBeLessThanOrEqual(1000); // the free tier's daily limit
    const budget = SETTING_DEFINITIONS['reference.wizstore.dailyBudget'].schema;
    expect(budget.safeParse(1001).success).toBe(false);
    expect(budget.safeParse(-1).success).toBe(false);
    expect(budget.safeParse(1.5).success).toBe(false);
    expect(budget.safeParse(500).success).toBe(true);
  });

  it('the new sources are on by default, the owner can narrow them, and UPCitemdb stays under its free allowance', () => {
    const defaults = defaultSettings();
    for (const key of [
      'reference.local.enabled',
      'reference.openProductsFacts.enabled',
      'reference.openBeautyFacts.enabled',
      'reference.openPetFoodFacts.enabled',
      'reference.upcitemdb.enabled',
    ] as const) {
      expect(defaults[key]).toBe(true);
    }
    expect(defaults['reference.openFoodFacts.israelOnly']).toBe(false); // the whole world by default
    expect(defaults['reference.priceFile.maxStoresPerChain']).toBeGreaterThanOrEqual(1);
    expect(defaults['reference.upcitemdb.dailyBudget']).toBeLessThanOrEqual(UPCITEMDB_MAX_DAILY_BUDGET);
    const budget = SETTING_DEFINITIONS['reference.upcitemdb.dailyBudget'].schema;
    expect(budget.safeParse(UPCITEMDB_MAX_DAILY_BUDGET + 1).success).toBe(false);
    expect(budget.safeParse(0).success).toBe(true); // off without switching it off
    expect(budget.safeParse(-1).success).toBe(false);
  });

  it('validates the request schemas', () => {
    expect(referenceLookupParamsSchema.safeParse({ gtin: ' 7290000000008 ' }).data).toEqual({ gtin: '7290000000008' });
    expect(referenceLookupParamsSchema.safeParse({ gtin: '   ' }).success).toBe(false);
    expect(referenceLookupParamsSchema.safeParse({ gtin: '1'.repeat(33) }).success).toBe(false);
    expect(referenceSearchQuerySchema.parse({ q: ' שמן ' })).toEqual({ q: 'שמן', limit: 10 });
    expect(referenceSearchQuerySchema.safeParse({ q: 'a' }).success).toBe(false);
    expect(referenceSearchQuerySchema.safeParse({ q: 'ab', limit: '51' }).success).toBe(false);
    expect(referenceSearchQuerySchema.safeParse({ q: 'ab', limit: '0' }).success).toBe(false);
    expect(referenceSearchQuerySchema.parse({ q: 'ab', limit: '25' }).limit).toBe(25);
    expect(referenceSyncRequestSchema.safeParse({}).success).toBe(true);
    expect(referenceSyncRequestSchema.safeParse({ source: 'OPEN_FOOD_FACTS' }).success).toBe(true);
    expect(referenceSyncRequestSchema.safeParse({ source: 'WIZSTORE' }).success).toBe(false);
  });
});
