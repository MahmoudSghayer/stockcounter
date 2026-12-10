/**
 * Cross-script "sounds like" key for product names: Latin, Hebrew and Arabic spellings of the same word get the SAME
 * short key, so "rambo", "ראמבו", "רמבו" and "رامبو" all find "Rambo chips".
 *
 * The key is a consonant skeleton in a common Latin alphabet. Vowels are dropped (vowel-like letters too: Hebrew א ע ו י ה,
 * Arabic ا ع و ي ه ة), consonants that people interchange between the scripts are merged into one letter:
 *
 *   b  b p f v w   ב פ ף   ب پ ف ڤ        (Arabic has no p; Hebrew פ is p or f)
 *   k  k c q       כ ך ק   ك ک ق
 *   g  g j         ג       ج غ گ
 *   t  t           ט ת     ت ط ث
 *   d  d           ד       د ذ ض
 *   s  s z (c before e/i/y)   ס ז צ ץ   ز س ص
 *   x  sh ch tsh   ש צ'     ش چ           (the "sh" sound)
 *   h  h kh        ח       ح خ
 *   m n l r        מ ם נ ן ל ר            م ن ل ر
 *
 * A vowel-like letter that STARTS a word is a consonant: ו/و is "b" (v/w), a leading ה/ه is "h", י/ي before ו is "y".
 * Niqqud, tashkeel, tatweel, Latin accents and quotes are ignored; doubled letters collapse. The key of every word of a
 * name is searched by PREFIX, so a half-typed name still matches. The index stores each key as the token `zq<key>`.
 */

/** Prefix of an indexed phonetic token. Starts with letters no real product word starts with (`zq`). */
export const PHONETIC_PREFIX = 'zq';
/** A word's key is cut here (no real word needs more to be told apart, and prefixes keep working). */
export const PHONETIC_MAX_KEY = 12;

const HEBREW_VOWEL_LIKE = new Set(['א', 'ע', 'ה', 'ו', 'י']);
const GERESH = new Set(["'", '’', '׳']);

const SIMPLE: Record<string, string> = {
  // Hebrew
  ב: 'b', פ: 'b', ף: 'b', כ: 'k', ך: 'k', ק: 'k', ג: 'g', ד: 'd', ט: 't', ת: 't', ז: 's', ס: 's', צ: 's', ץ: 's', ש: 'x', ח: 'h',
  מ: 'm', ם: 'm', נ: 'n', ן: 'n', ל: 'l', ר: 'r',
  // Arabic (and the Persian/Urdu letters used for p, v, ch, g)
  ب: 'b', پ: 'b', ف: 'b', ڤ: 'b', ت: 't', ط: 't', ث: 't', ج: 'g', غ: 'g', گ: 'g', چ: 'x', ح: 'h', خ: 'h', د: 'd', ذ: 'd', ض: 'd',
  ر: 'r', ز: 's', س: 's', ص: 's', ش: 'x', ك: 'k', ک: 'k', ق: 'k', ل: 'l', م: 'm', ن: 'n',
  // Latin
  b: 'b', p: 'b', f: 'b', v: 'b', w: 'b', k: 'k', q: 'k', g: 'g', j: 'g', t: 't', d: 'd', s: 's', z: 's', h: 'h', m: 'm', n: 'n', l: 'l', r: 'r',
};

const LATIN_VOWELS = new Set(['a', 'e', 'i', 'o', 'u', 'y']);

function isLetterOrDigit(ch: string): boolean {
  return /[\p{L}\p{N}]/u.test(ch);
}

/** Letters of one word as a skeleton. `chars` are already folded (marks stripped, lower case). */
function skeleton(chars: string[]): string {
  const out: string[] = [];
  const push = (letter: string): void => {
    if (out[out.length - 1] !== letter) out.push(letter);
  };
  const at = (i: number): string => chars[i] ?? '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = at(i);
    const next = at(i + 1);
    const pair = ch + next;
    const triple = pair + at(i + 2);
    if (GERESH.has(ch)) continue;
    if (/\p{N}/u.test(ch)) {
      out.push(ch); // digits are kept as they are (never collapsed)
      continue;
    }
    // --- Latin ---------------------------------------------------------------------------------------------------------
    if (/[a-z]/.test(ch)) {
      if (triple === 'sch' || triple === 'tsh' || triple === 'tch') {
        push('x');
        i += 2;
      } else if (pair === 'sh' || pair === 'ch') {
        push('x');
        i += 1;
      } else if (pair === 'ts' || pair === 'tz') {
        push('s');
        i += 1;
      } else if (pair === 'kh') {
        push('h');
        i += 1;
      } else if (pair === 'wh') {
        push('b'); // "whisky": the h is silent
        i += 1;
      } else if (pair === 'ph') {
        push('b');
        i += 1;
      } else if (pair === 'th') {
        push('t');
        i += 1;
      } else if (pair === 'dh') {
        push('d');
        i += 1;
      } else if (pair === 'gh') {
        push('g');
        i += 1;
      } else if (pair === 'ck') {
        push('k');
        i += 1;
      } else if (pair === 'qu') {
        push('k');
        i += 1;
      } else if (ch === 'c') {
        push('eiy'.includes(next) && next !== '' ? 's' : 'k');
      } else if (ch === 'x') {
        push('k');
        push('s');
      } else if (ch === 'y') {
        if (i === 0 && LATIN_VOWELS.has(next) && next !== 'y') push('y'); // "yogurt"
      } else if (LATIN_VOWELS.has(ch)) {
        // dropped
      } else {
        const letter = SIMPLE[ch];
        if (letter !== undefined) push(letter);
      }
      continue;
    }
    // --- Hebrew vowel-like letters --------------------------------------------------------------------------------------
    if (ch === 'ו' && next === 'ו' && i > 0) {
      push('b'); // a doubled ו inside a word is the consonant (v/w)
      i += 1;
      continue;
    }
    if (HEBREW_VOWEL_LIKE.has(ch)) {
      if (ch === 'ו' && (i === 0 || (i === 1 && at(0) === 'ו'))) push('b'); // initial ו (or וו) is v/w
      else if (ch === 'ה' && i === 0) push('h');
      else if (ch === 'י' && i === 0 && next === 'ו') push('y');
      continue;
    }
    if ((ch === 'צ' || ch === 'ץ') && GERESH.has(next)) {
      push('x'); // צ' is "ch"
      continue;
    }
    // --- Arabic vowel-like letters --------------------------------------------------------------------------------------
    if (ch === 'ت' && next === 'ش') {
      push('x'); // ت+ش is "ch"
      i += 1;
      continue;
    }
    if (ch === 'ا' || ch === 'ٱ' || ch === 'ء' || ch === 'ع' || ch === 'ى') continue;
    if (ch === 'و') {
      if (i === 0) push('b');
      continue;
    }
    if (ch === 'ي' || ch === 'ئ') {
      if (i === 0 && (next === 'و' || next === 'ُ')) push('y');
      continue;
    }
    if (ch === 'ؤ') continue;
    if (ch === 'ه') {
      if (i === 0) push('h');
      continue;
    }
    if (ch === 'ة') {
      if (i < chars.length - 1) push('t'); // a ta marbuta inside a word is a t; at the end it is a plain "a"
      continue;
    }
    const letter = SIMPLE[ch];
    if (letter !== undefined) push(letter);
  }
  return out.join('').slice(0, PHONETIC_MAX_KEY);
}

/** Lower case, accents / niqqud / tashkeel / tatweel removed, and the text cut into words (letters and digits only). */
function words(text: string): string[][] {
  const folded = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '') // niqqud, cantillation, tashkeel, Latin accents, the hamza above of أ إ ؤ ئ
    .replace(/ـ/g, '') // tatweel
    .toLowerCase();
  const out: string[][] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) out.push(current);
    current = [];
  };
  let previousKind: 'digit' | 'letter' | null = null;
  for (const ch of folded) {
    if (GERESH.has(ch) && current.length > 0) {
      current.push(ch); // kept for the צ' rule, ignored elsewhere
      continue;
    }
    if (!isLetterOrDigit(ch)) {
      flush();
      previousKind = null;
      continue;
    }
    const kind = /\p{N}/u.test(ch) ? 'digit' : 'letter';
    if (previousKind !== null && previousKind !== kind) flush(); // "330ml" is two words
    current.push(ch);
    previousKind = kind;
  }
  flush();
  return out;
}

/** The key of ONE word ("" when it has no consonant). Digits come back as they are. */
export function phoneticKey(word: string): string {
  const parts = words(word);
  return parts.map((chars) => skeleton(chars)).join('');
}

/** The keys of every word of a text, in order. Words without a consonant are skipped. */
export function phoneticKeys(text: string): string[] {
  return words(text)
    .map((chars) => skeleton(chars))
    .filter((key) => key !== '');
}

/** Keys that are worth indexing: letters only (numbers are found by the normal index) and at least two long. */
function isIndexable(key: string): boolean {
  return key.length >= 2 && !/^\d+$/.test(key);
}

/** The tokens stored in the search index for a name: `zq<key>` for each distinct word key. */
export function phoneticTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const key of phoneticKeys(text)) {
    if (isIndexable(key)) seen.add(`${PHONETIC_PREFIX}${key}`);
  }
  return [...seen];
}

/**
 * The keys of what the person typed that can be searched by prefix. A one-letter key (the start of a word) would match
 * half the catalogue, so it is left out; with nothing left (a very short text) there is no sound search at all.
 */
export function phoneticQueryKeys(text: string): string[] {
  return phoneticKeys(text).filter(isIndexable);
}

/**
 * Does a name sound like the typed text? Every typed key must be the start of some word key of the name. Used for the
 * lists held in memory (the catalog, past counts); the reference index answers the same question with `zq<key>*`.
 */
export function soundsLike(typedKeys: readonly string[], nameKeys: readonly string[]): boolean {
  if (typedKeys.length === 0) return false;
  return typedKeys.every((typed) => nameKeys.some((key) => key.startsWith(typed)));
}
