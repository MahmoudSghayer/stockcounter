import { describe, expect, it } from 'vitest';
import { buildFtsQuery, buildSearchText, normalizeSearchText, normalizeTokens } from '../src/modules/reference/text.js';

describe('search text normalization (Hebrew + English)', () => {
  it('strips niqqud and cantillation marks', () => {
    expect(normalizeSearchText('בָּמְבָּה')).toBe('במבה');
    expect(normalizeSearchText('שָׁלוֹם')).toBe('שלומ'); // also folds the final mem
  });

  it('removes quotes, geresh and gershayim instead of splitting words', () => {
    expect(normalizeSearchText('תנובה בע"מ')).toBe('תנובה בעמ');
    expect(normalizeSearchText('ג׳ל רחצה')).toBe('גל רחצה'); // U+05F3 geresh
    expect(normalizeSearchText('צה״ל')).toBe('צהל'); // U+05F4 gershayim
    expect(normalizeSearchText("ג'ל O'Neil")).toBe('גל oneil');
  });

  it('folds the five Hebrew final letters', () => {
    expect(normalizeSearchText('שמן זית ים חלב')).toBe(normalizeSearchText('שמנ זית ימ חלב'));
    expect(normalizeSearchText('ךםןףץ')).toBe('כמנפצ');
  });

  it('normalizes units: גרם / ג׳ / gr / g all become "g"', () => {
    const variants = ['500 גרם', '500ג׳', "500ג'", '500 ג', '500 gr', '500g', '500 G', '500 grams', '500 גר׳'];
    for (const text of variants) expect(normalizeSearchText(text), text).toBe('500 g');
    expect(normalizeSearchText('2 ק"ג')).toBe('2 kg');
    expect(normalizeSearchText('2 קילו')).toBe('2 kg');
    expect(normalizeSearchText('330 מ"ל')).toBe('330 ml');
    expect(normalizeSearchText('330ml')).toBe('330 ml');
    expect(normalizeSearchText('1.5 ליטר')).toBe('1.5 l');
    expect(normalizeSearchText('1,5 ל')).toBe('1.5 l');
    expect(normalizeSearchText('1.5l')).toBe('1.5 l');
    expect(normalizeSearchText('6 יחידות')).toBe('6 pcs');
    expect(normalizeSearchText('12 pcs')).toBe('12 pcs');
  });

  it('treats a one-letter unit as a unit only right after a number', () => {
    expect(normalizeSearchText('חלב ל')).toBe('חלב ל');
    expect(normalizeSearchText('ג')).toBe('ג');
    expect(normalizeSearchText('מנה ג 500 ג')).toBe('מנה ג 500 g');
  });

  it('lowercases and folds Latin accents', () => {
    expect(normalizeSearchText('Crème BRÛLÉE')).toBe('creme brulee');
    expect(normalizeSearchText('Nestlé')).toBe('nestle');
  });

  it('turns other punctuation into spaces and keeps decimals', () => {
    expect(normalizeSearchText('שוקולד-חלב, 100%!')).toBe('שוקולד חלב 100');
    expect(normalizeSearchText('3.5% fat; 1.2 kg')).toBe('3.5 fat 1.2 kg');
    expect(normalizeSearchText('  ... ')).toBe('');
  });

  it('is idempotent', () => {
    for (const text of ['במבה אסם 60 גרם', 'Coca-Cola 1.5L', 'שמן זית בכמות 750 מ"ל']) {
      const once = normalizeSearchText(text);
      expect(normalizeSearchText(once)).toBe(once);
    }
  });

  it('builds one search string from all the fields, without repeating a token', () => {
    const text = buildSearchText({
      nameHe: 'במבה אסם 60 גרם',
      nameEn: 'Bamba',
      brand: 'אסם',
      manufacturer: 'Osem',
      sizeText: '60 גרם',
    });
    expect(text).toBe('במבה אסמ 60 g bamba osem');
    expect(buildSearchText({})).toBe('');
  });
});

describe('FTS5 query building', () => {
  it('requires every token and prefix-matches the last one', () => {
    expect(buildFtsQuery('במבה אס')).toBe('"במבה" AND "אס"*');
    expect(buildFtsQuery('חלב')).toBe('"חלב"*');
  });

  it('loosens to "any token" with prefixes on longer tokens in any-mode', () => {
    expect(buildFtsQuery('במבה אסם 60', 'any')).toBe('"במבה"* OR "אסמ"* OR "60"*');
    expect(buildFtsQuery('ab cd', 'any')).toBe('"ab" OR "cd"*');
  });

  it('returns null when nothing searchable is left', () => {
    expect(buildFtsQuery('')).toBeNull();
    expect(buildFtsQuery('!!! ... ??')).toBeNull();
  });

  it('cannot be used to inject FTS operators', () => {
    const query = buildFtsQuery('a" OR "b NEAR(x y) * -z') ?? '';
    // every token is a quoted phrase; operators only appear between phrases and are the ones we wrote
    expect(query.replace(/"[^"]*"\*?/g, '').replace(/ AND /g, '').trim()).toBe('');
    expect(normalizeTokens('a" OR "b')).toEqual(['a', 'or', 'b']);
  });
});
