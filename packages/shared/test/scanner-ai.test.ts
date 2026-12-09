import { describe, expect, it } from 'vitest';
import {
  FUZZY_MATCH_THRESHOLD,
  barcodeVariants,
  composeProductName,
  isPlausibleScan,
  isValidGtin,
  nameSimilarity,
  normalizeGtin,
  normalizeNameForMatch,
  parseModelOutput,
  scanRequestSchema,
} from '../src/index.js';

describe('barcode rules of the scanner', () => {
  it('validates the GS1 check digit for EAN/UPC reads but lets Code 128/39 carry any text', () => {
    expect(isPlausibleScan('ean_13', '5901234123457', isValidGtin)).toBe(true);
    expect(isPlausibleScan('ean_13', '5901234123450', isValidGtin)).toBe(false);
    expect(isPlausibleScan('upc_a', '036000291452', isValidGtin)).toBe(true);
    expect(isPlausibleScan('upc_a', '036000291453', isValidGtin)).toBe(false);
    expect(isPlausibleScan('ean_8', '96385074', isValidGtin)).toBe(true);
    expect(isPlausibleScan('ean_8', '96385075', isValidGtin)).toBe(false);
    expect(isPlausibleScan('code_128', 'SKU-0042/B', isValidGtin)).toBe(true);
    expect(isPlausibleScan('code_39', 'ABC123', isValidGtin)).toBe(true);
    expect(isPlausibleScan('itf', '10012345678902', isValidGtin)).toBe(true);
    expect(isPlausibleScan('itf', '10012345678900', isValidGtin)).toBe(false);
    expect(isPlausibleScan('itf', '123456', isValidGtin)).toBe(true); // short ITF is free numeric text
    expect(isPlausibleScan('code_128', '   ', isValidGtin)).toBe(false);
  });

  it('lists every stored form of one product code, the scanned text first', () => {
    expect(barcodeVariants('036000291452', normalizeGtin)).toEqual(['036000291452', '0036000291452']);
    expect(barcodeVariants('0036000291452', normalizeGtin)).toEqual(['0036000291452', '036000291452']);
    // an EAN-8 is also stored zero-padded to 13 digits (and its 12-digit form); the 8-digit form is the scanned text itself
    expect(barcodeVariants('96385074', normalizeGtin)).toEqual(['96385074', '0000096385074', '000096385074']);
    expect(barcodeVariants('7290000000002', normalizeGtin)).toEqual(['7290000000002']);
    expect(barcodeVariants('12345', normalizeGtin)).toEqual(['12345']); // an internal code has one form
  });

  it('the scan request needs a clientOpId and a printable barcode, and defaults to a camera read', () => {
    const ok = scanRequestSchema.parse({ clientOpId: 'scan-12345678', barcode: '5901234123457' });
    expect(ok.method).toBe('CAMERA');
    expect(scanRequestSchema.safeParse({ barcode: '1' }).success).toBe(false);
    expect(scanRequestSchema.safeParse({ clientOpId: 'scan-12345678', barcode: 'a b' }).success).toBe(false);
    expect(scanRequestSchema.safeParse({ clientOpId: 'scan-12345678', barcode: '1', format: 'qr_code' }).success).toBe(false);
  });
});

describe('model output parsing', () => {
  const answer = { name: 'חלב', brand: 'תנובה', type: 'חלב', size: '1 ליטר', visibleText: 'חלב | תנובה', selfConfidence: 0.8 };

  it('reads the JSON the model was asked for', () => {
    expect(parseModelOutput(JSON.stringify(answer))).toEqual(answer);
    expect(parseModelOutput(answer)).toEqual(answer);
  });

  it('is tolerant: code fences, a percentage confidence, null fields, a list of texts', () => {
    expect(parseModelOutput(`\`\`\`json\n${JSON.stringify({ ...answer, selfConfidence: 85 })}\n\`\`\``)?.selfConfidence).toBe(0.85);
    expect(parseModelOutput({ ...answer, selfConfidence: '90%' })?.selfConfidence).toBe(0.9);
    expect(parseModelOutput({ ...answer, brand: null, size: undefined })).toMatchObject({ brand: '', size: '' });
    expect(parseModelOutput({ ...answer, visibleText: ['a', 'b'] })?.visibleText).toBe('a | b');
    expect(parseModelOutput({ ...answer, selfConfidence: 7 })?.selfConfidence).toBe(0.07);
    expect(parseModelOutput({ ...answer, selfConfidence: -3 })?.selfConfidence).toBe(0);
    expect(parseModelOutput({ ...answer, selfConfidence: 'high' })?.selfConfidence).toBe(0);
  });

  it('refuses text that is not an object', () => {
    for (const bad of ['', 'sorry', '[1,2]', 'null', '42', null, undefined, 7]) expect(parseModelOutput(bad), String(bad)).toBeNull();
  });
});

describe('name matching (Hebrew and English)', () => {
  it('normalises case, niqqud, final letters, quotes and punctuation', () => {
    expect(normalizeNameForMatch('Coca-Cola  ZERO!')).toBe('coca cola zero');
    expect(normalizeNameForMatch('חָלָב תְּנוּבָה')).toBe('חלב תנובה');
    expect(normalizeNameForMatch('מים מינרלים')).toBe(normalizeNameForMatch('מימ מינרלימ'));
    expect(normalizeNameForMatch("צ'יפס ״עלית״")).toBe('ציפס עלית');
  });

  it('scores the same product written differently high, different products low', () => {
    expect(nameSimilarity('Coca Cola Zero 330ml', 'coca-cola zero 330 ml')).toBeGreaterThanOrEqual(FUZZY_MATCH_THRESHOLD);
    expect(nameSimilarity('חלב תנובה 3%', 'תנובה חלב 3%')).toBe(1);
    expect(nameSimilarity('חלב תנובה 3% 1 ליטר', 'חלב תנובה 3%')).toBeGreaterThanOrEqual(FUZZY_MATCH_THRESHOLD);
    expect(nameSimilarity('אקסלנס שוקולד מריר', 'אקסלנס שוקולד מריר 100 גרם')).toBeGreaterThanOrEqual(FUZZY_MATCH_THRESHOLD);
    expect(nameSimilarity('חלב תנובה 3%', 'שמפו הד אנד שולדרס')).toBeLessThan(0.5);
    expect(nameSimilarity('Pepsi Max', 'Coca Cola Zero')).toBeLessThan(FUZZY_MATCH_THRESHOLD);
    expect(nameSimilarity('', 'x')).toBe(0);
    expect(nameSimilarity('...', 'חלב')).toBe(0);
  });
});

describe('composeProductName', () => {
  it('adds the brand and size once, and never repeats a part the name already has', () => {
    expect(composeProductName({ name: 'Cola Zero', brand: 'Coca-Cola', size: '330 ml' })).toBe('Coca-Cola Cola Zero 330 ml');
    expect(composeProductName({ name: 'Coca-Cola Zero 330 ml', brand: 'Coca-Cola', size: '330 ml' })).toBe('Coca-Cola Zero 330 ml');
    expect(composeProductName({ name: 'חלב תנובה 3%', brand: 'תנובה', size: '1 ליטר' })).toBe('חלב תנובה 3% 1 ליטר');
    expect(composeProductName({ name: '  Tahini  ', brand: undefined, size: '' })).toBe('Tahini');
  });
});
