import { describe, expect, it } from 'vitest';
import { PHONETIC_PREFIX, phoneticKey, phoneticKeys, phoneticQueryKeys, phoneticTokens, soundsLike } from '../src/phonetic.js';

describe('phoneticKey: one key for Latin, Hebrew and Arabic spellings', () => {
  it('rambo / ראמבו / רמבו / رامبو all give the same key', () => {
    const keys = ['rambo', 'Rambo', 'RAMBO', 'ראמבו', 'רמבו', 'رامبو', 'رمبو'].map(phoneticKey);
    expect(new Set(keys)).toEqual(new Set(['rmb']));
  });

  it('well-known snack names agree across the three scripts', () => {
    const groups: string[][] = [
      ['bamba', 'במבה', 'بمبا'],
      ['bissli', 'ביסלי', 'بسلي'],
      ['pepsi', 'פפסי', 'بيبسي'],
      ['vitamin', 'ויטמין', 'فيتامين'],
      ['yogurt', 'יוגורט', 'يوغورت'],
      ['hamburger', 'המבורגר', 'همبرغر'],
      ['tahini', 'טחינה', 'طحينة'],
    ];
    for (const group of groups) {
      const keys = group.map(phoneticKey);
      expect(new Set(keys).size, `${group.join(' = ')} → ${keys.join(' / ')}`).toBe(1);
    }
  });

  it('merges the letters people swap: כ/ק/ك/ق → k, ט/ת/ط/ت → t, צ/ص → s, ש/ش → x, ח/خ/ح → h', () => {
    expect(new Set(['כ', 'ק', 'ك', 'ق', 'k', 'q', 'c'].map((c) => phoneticKey(`${c}m`)))).toEqual(new Set(['km']));
    expect(new Set(['ט', 'ת', 'ط', 'ت', 't'].map((c) => phoneticKey(`${c}m`)))).toEqual(new Set(['tm']));
    expect(new Set(['צ', 'ץ', 'ص', 's', 'z', 'ס', 'ז', 'س'].map((c) => phoneticKey(`${c}m`)))).toEqual(new Set(['sm']));
    expect(new Set(['ש', 'ش', 'sh', 'ch'].map((c) => phoneticKey(`${c}m`)))).toEqual(new Set(['xm']));
    expect(new Set(['ח', 'خ', 'ح', 'h', 'kh'].map((c) => phoneticKey(`${c}m`)))).toEqual(new Set(['hm']));
  });

  it('ignores niqqud, tashkeel, tatweel, accents, quotes and capital letters', () => {
    expect(phoneticKey('רָאמְבּוֹ')).toBe('rmb');
    expect(phoneticKey('رَامْبُو')).toBe('rmb');
    expect(phoneticKey('رامـــبو')).toBe('rmb');
    expect(phoneticKey('Rámbô')).toBe('rmb');
  });

  it('vowel-like letters are dropped inside a word, and are consonants when they start it', () => {
    expect(phoneticKey('אוראו')).toBe('r'); // Oreo
    expect(phoneticKey('oreo')).toBe('r');
    expect(phoneticKey('ויסקי')).toBe(phoneticKey('whisky')); // initial ו = v/w
    expect(phoneticKey('وافل')).toBe(phoneticKey('wafel')); // initial و = w
    expect(phoneticKey('הלווה')).toBe(phoneticKey('halva')); // initial ה = h
    expect(phoneticKey('ة')).toBe('');
    expect(phoneticKey('شوكولاتة')).toBe(phoneticKey('shokolat')); // a final ة is a plain "a"
  });

  it("צ' (ch) and the Latin ch/sh/tsh digraphs agree; ts/tz meet צ", () => {
    expect(phoneticKey("צ'יפס")).toBe(phoneticKey('chips'));
    expect(phoneticKey('تشيبس')).toBe(phoneticKey('chips'));
    expect(phoneticKey('שוקולד')).toBe(phoneticKey('shokolad'));
    expect(phoneticKey('צמוקים')).toBe(phoneticKey('tsmukim'));
  });

  it('collapses doubled letters and keeps digits', () => {
    expect(phoneticKey('Hamma')).toBe(phoneticKey('hama'));
    expect(phoneticKey('330')).toBe('330');
    expect(phoneticKeys('330ml cola')).toEqual(['330', 'ml', 'kl']);
  });

  it('is cut at 12 letters and never throws on odd input', () => {
    expect(phoneticKey('a'.repeat(5) + 'bcdfghjklmnprstvwxz'.repeat(3)).length).toBeLessThanOrEqual(12);
    for (const text of ['', ' ', '!!!', '日本語', '😀', 'ー', '\u0000']) expect(() => phoneticKeys(text)).not.toThrow();
  });
});

describe('phoneticKeys / phoneticTokens / phoneticQueryKeys', () => {
  it('"Rambo chips" has the same keys written in Hebrew or Arabic', () => {
    expect(phoneticKeys('Rambo chips')).toEqual(['rmb', 'xbs']);
    expect(phoneticKeys("ראמבו צ'יפס")).toEqual(['rmb', 'xbs']);
    expect(phoneticKeys('رامبو تشيبس')).toEqual(['rmb', 'xbs']);
  });

  it('index tokens are zq-prefixed, distinct, at least two letters and never plain numbers', () => {
    expect(PHONETIC_PREFIX).toBe('zq');
    expect(phoneticTokens('Rambo chips 330 g rambo')).toEqual(['zqrmb', 'zqxbs']);
    expect(phoneticTokens('a')).toEqual([]);
  });

  it('a typed text keeps only keys that can be searched by prefix (two letters or more)', () => {
    expect(phoneticQueryKeys('ra')).toEqual([]); // a one-letter key would match half the catalogue
    expect(phoneticQueryKeys('ram')).toEqual(['rm']);
    expect(phoneticQueryKeys('rambo ch')).toEqual(['rmb']);
  });
});

describe('soundsLike', () => {
  const name = phoneticKeys('Rambo chips');
  it('every typed key must start a word of the name', () => {
    expect(soundsLike(phoneticQueryKeys('ראמבו'), name)).toBe(true);
    expect(soundsLike(phoneticQueryKeys('رام'), name)).toBe(true); // half typed
    expect(soundsLike(phoneticQueryKeys('רמבו צ׳יפס'), name)).toBe(true);
    expect(soundsLike(phoneticQueryKeys('rambo tahini'), name)).toBe(false);
    expect(soundsLike([], name)).toBe(false);
  });
});
