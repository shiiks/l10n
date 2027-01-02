/**
 * Numerals: digits, number parsing and large-number words for every script the app speaks.
 *
 * Pure module: no DOM, no network, no ambient locale. Every Intl call names its locale, and a locale the runtime
 * does not know resolves to 'en' here instead of silently falling back to the machine's default.
 *
 * Used by adapt.js ("localize, don't just translate") and by the UI for native-digit display.
 */

/* ------------------------------------------------------------------------------------------------------------------
 * Digits
 * ---------------------------------------------------------------------------------------------------------------- */

/** Code point of "zero" for each decimal digit block, keyed by Intl numbering-system id. All are in the BMP. */
const DIGIT_ZERO = new Map([
  ['latn', 0x0030], ['arab', 0x0660], ['arabext', 0x06f0], ['deva', 0x0966], ['beng', 0x09e6], ['guru', 0x0a66],
  ['gujr', 0x0ae6], ['orya', 0x0b66], ['tamldec', 0x0be6], ['telu', 0x0c66], ['knda', 0x0ce6], ['mlym', 0x0d66],
  ['thai', 0x0e50], ['laoo', 0x0ed0], ['tibt', 0x0f20], ['mymr', 0x1040], ['khmr', 0x17e0], ['olck', 0x1c50],
  ['mtei', 0xabf0], ['fullwide', 0xff10],
]);

/** Intl's 'taml' is the traditional, non-positional Tamil system; for transliteration we mean the decimal digits. */
const NUMBERING_ALIASES = new Map([['taml', 'tamldec']]);

/** @type {Map<string, number>} digit character → value 0..9, for every block above */
const DIGIT_VALUES = new Map();
for (const zero of DIGIT_ZERO.values()) {
  for (let digit = 0; digit < 10; digit += 1) DIGIT_VALUES.set(String.fromCodePoint(zero + digit), digit);
}

/**
 * Transliterate every decimal digit in `str` (whatever script it is written in) to the digits of `numberingSystem`.
 * Separators and all other characters are left untouched. An unknown numbering system returns the input unchanged.
 * @param {string} str
 * @param {string} [numberingSystem] Intl id: 'latn' | 'deva' | 'beng' | 'arab' | 'arabext' | 'taml' | 'tamldec' | …
 * @returns {string}
 */
export function toDigits(str, numberingSystem = 'latn') {
  const text = String(str ?? '');
  const zero = DIGIT_ZERO.get(NUMBERING_ALIASES.get(numberingSystem) ?? numberingSystem);
  if (zero === undefined) return text;
  let out = '';
  for (const ch of text) {
    const digit = DIGIT_VALUES.get(ch);
    out += digit === undefined ? ch : String.fromCodePoint(zero + digit);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Locale plumbing
 * ---------------------------------------------------------------------------------------------------------------- */

/** @type {Map<string, string>} */
const LOCALE_CACHE = new Map();

/**
 * A locale tag that Intl really has data for. Unknown or malformed tags become 'en' — explicit, so that output never
 * depends on the machine's default locale.
 * @param {string} locale
 * @returns {string}
 */
export function resolveLocale(locale) {
  const key = typeof locale === 'string' ? locale : '';
  let resolved = LOCALE_CACHE.get(key);
  if (resolved === undefined) {
    resolved = 'en';
    try {
      if (key && Intl.NumberFormat.supportedLocalesOf([key]).length > 0) resolved = key;
    } catch { /* malformed tag */ }
    LOCALE_CACHE.set(key, resolved);
  }
  return resolved;
}

/**
 * Primary language subtag, lower-cased ('en-US' → 'en', 'zh_Hant' → 'zh', undefined → '').
 * @param {string} [tag]
 * @returns {string}
 */
export function languageOf(tag) {
  return typeof tag === 'string' ? tag.trim().toLowerCase().split(/[-_]/u)[0] : '';
}

/** @type {Map<string, {decimal: string, group: string}>} */
const SEPARATOR_CACHE = new Map();

/**
 * Decimal and grouping separators a language writes with Latin digits ('de' → ',' and '.', 'fr' → ',' and U+202F).
 * Unknown languages get the international '.' and ','.
 * @param {string} [lang]
 * @returns {{decimal: string, group: string}}
 */
export function numberSeparators(lang) {
  const key = typeof lang === 'string' ? lang : '';
  let found = SEPARATOR_CACHE.get(key);
  if (!found) {
    found = { decimal: '.', group: ',' };
    try {
      if (key && Intl.NumberFormat.supportedLocalesOf([key]).length > 0) {
        const parts = new Intl.NumberFormat(key, { numberingSystem: 'latn', useGrouping: true }).formatToParts(1234567.5);
        for (const part of parts) {
          if (part.type === 'decimal') found.decimal = part.value;
          else if (part.type === 'group') found.group = part.value;
        }
      }
    } catch { /* malformed tag: keep the defaults */ }
    SEPARATOR_CACHE.set(key, found);
  }
  return found;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Number parsing
 * ---------------------------------------------------------------------------------------------------------------- */

const ARABIC_DECIMAL = '\u066B';
const ARABIC_GROUP = '\u066C';
const NUMBER_CHARS = /^[\d.,' \u066B\u066C]+$/u;

/** @param {string} text @param {string} ch */
function countOf(text, ch) {
  let n = 0;
  for (let at = text.indexOf(ch); at !== -1; at = text.indexOf(ch, at + 1)) n += 1;
  return n;
}

/**
 * Remove grouping separators from an integer part, or return null when the grouping is not one a person would write:
 * Western (1,234,567 · 1.234.567 · 1 234 567 · 1'234'567) or Indian (12,34,567).
 * @param {string} intPart
 * @returns {string | null}
 */
function ungroup(intPart) {
  if (/^\d*$/u.test(intPart)) return intPart;
  const separators = new Set(intPart.replace(/\d/gu, ''));
  if (separators.size !== 1) return null;
  const [separator] = separators;
  const groups = intPart.split(separator);
  if (!groups.every((group) => /^\d+$/u.test(group))) return null;
  const tail = groups.slice(1);
  const western = groups[0].length <= 3 && tail.every((group) => group.length === 3);
  const indian = separator === ',' && groups[0].length <= 2 && tail[tail.length - 1].length === 3
    && tail.slice(0, -1).every((group) => group.length === 2);
  return western || indian ? groups.join('') : null;
}

/**
 * Is the only '.' or ',' in `text` (at index `at`) a decimal mark or a thousands separator?
 * Structure decides where it can; the language's convention breaks ties ("1,234" is 1234 in English, 1.234 in German).
 * @param {string} text @param {number} at @param {string} [lang]
 * @returns {'decimal' | 'group' | null}
 */
function classifyLoneSeparator(text, at, lang) {
  const mark = text[at];
  if (mark === numberSeparators(lang).decimal) return 'decimal';
  if (/^[1-9]\d{0,2}$/u.test(text.slice(0, at)) && /^\d{3}$/u.test(text.slice(at + 1))) return 'group';
  // A dot that cannot be grouping is a decimal point everywhere ("1.5 km" in a German chat); a stray comma is not.
  return mark === '.' ? 'decimal' : null;
}

/** @param {string} intDigits @param {string} fraction */
function significantDigits(intDigits, fraction) {
  const int = intDigits.replace(/^0+/u, '');
  if (fraction) return (int + fraction).replace(/^0+/u, '').length || 1;
  return int.replace(/0+$/u, '').length || 1;
}

/**
 * @typedef {Object} NumberDetail
 * @property {number} value
 * @property {number} decimals      digits written after the decimal mark
 * @property {number} significant   significant digits as written (trailing zeros of an integer do not count)
 */

/**
 * Parse a number the way it is written in `lang`, keeping how precisely it was written.
 * Accepts digits of any supported script, Western / Indian / European grouping (including NBSP, narrow NBSP, thin
 * space and apostrophe), the Arabic decimal and thousands marks, and a leading sign.
 * @param {string} str
 * @param {string} [lang] BCP-47 tag of the text the number appears in
 * @returns {NumberDetail | null} null when `str` is not a single well-formed number
 */
export function parseNumberDetail(str, lang) {
  if (typeof str !== 'string') return null;
  let text = toDigits(str.trim(), 'latn');
  let sign = 1;
  if (/^[+\-\u2212]/u.test(text)) {
    if (text[0] !== '+') sign = -1;
    text = text.slice(1);
  }
  text = text
    .replace(/[\u00A0\u202F\u2009]/gu, ' ')
    .replace(/[\u2019\u02BC]/gu, "'")
    .replace(/\uFF0C/gu, ',')
    .replace(/\uFF0E/gu, '.');
  if (!NUMBER_CHARS.test(text) || !/\d/u.test(text)) return null;

  let decimalAt = -1;
  if (text.includes(ARABIC_DECIMAL)) {
    if (countOf(text, ARABIC_DECIMAL) !== 1) return null;
    decimalAt = text.indexOf(ARABIC_DECIMAL);
  } else {
    const dots = countOf(text, '.');
    const commas = countOf(text, ',');
    if (dots > 0 && commas > 0) {
      // Both present: the last one is the decimal mark, whatever the language ("1.234,5" and "1,234.5").
      decimalAt = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','));
      if (countOf(text, text[decimalAt]) !== 1) return null;
    } else if (dots + commas === 1) {
      const at = dots === 1 ? text.indexOf('.') : text.indexOf(',');
      const role = classifyLoneSeparator(text, at, lang);
      if (role === null) return null;
      if (role === 'decimal') decimalAt = at;
    }
  }

  const fraction = decimalAt === -1 ? '' : text.slice(decimalAt + 1);
  if (decimalAt !== -1 && !/^\d+$/u.test(fraction)) return null;
  const intPart = (decimalAt === -1 ? text : text.slice(0, decimalAt)).replace(/\u066C/gu, ',');
  const intDigits = ungroup(intPart);
  if (intDigits === null || (intDigits === '' && fraction === '')) return null;

  const value = sign * Number(`${intDigits || '0'}.${fraction || '0'}`);
  if (!Number.isFinite(value)) return null;
  return { value, decimals: fraction.length, significant: significantDigits(intDigits, fraction) };
}

/**
 * Parse a localized number: '1,00,000' → 100000, '1.000,5' (de) → 1000.5, '१२,५००' → 12500, '٣٫٥' → 3.5.
 * @param {string} str
 * @param {string} [lang]
 * @returns {number} NaN when `str` is not a single well-formed number
 */
export function parseLocalizedNumber(str, lang) {
  const detail = parseNumberDetail(str, lang);
  return detail ? detail.value : NaN;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Text folding for matching
 * ---------------------------------------------------------------------------------------------------------------- */

/** Characters that never matter for matching: soft hyphen, zero-width and bidi controls, tatweel, variation selectors. */
const INVISIBLE = /[\u00AD\u061C\u0640\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFE00-\uFE0F\uFEFF]/u;
/** Marks dropped after decomposition wherever they occur: Indic nuktas and Arabic vowel points. */
const IGNORED_MARKS = /[\u093C\u09BC\u0A3C\u0ABC\u0B3C\u0CBC\u064B-\u065F\u0670]/gu;
/** Accents above/below a letter; dropped only on Latin letters (so "millón" = "millon" but Cyrillic й stays й). */
const ACCENT = /[\u0300-\u036F]/u;
const ACCENTS = /[\u0300-\u036F]/gu;
const LATIN_LETTER = /[a-z]/iu;

/** Look-alikes unified before anything else (keys are single code points). */
const CHAR_EQUIVALENTS = new Map([
  // hyphens, dashes and the minus sign
  ['\u2010', '-'], ['\u2011', '-'], ['\u2012', '-'], ['\u2013', '-'], ['\u2014', '-'], ['\u2015', '-'],
  ['\u2212', '-'], ['\uFE58', '-'], ['\uFE63', '-'], ['\uFF0D', '-'],
  // apostrophes and primes (feet), quotation marks and double primes (inches)
  ['\u2018', "'"], ['\u2019', "'"], ['\u02BC', "'"], ['\u2032', "'"], ['\uFF07', "'"],
  ['\u201C', '"'], ['\u201D', '"'], ['\u2033', '"'], ['\uFF02', '"'],
  // degree look-alikes: masculine ordinal, ring above
  ['\u00BA', '\u00B0'], ['\u02DA', '\u00B0'],
  // Devanagari chandrabindu → anusvara ("पाँच" = "पांच")
  ['\u0901', '\u0902'],
  // Arabic-script letter variants used interchangeably across Arabic, Persian and Urdu
  ['\u064A', '\u06CC'], ['\u0649', '\u06CC'], ['\u0643', '\u06A9'], ['\u06C1', '\u0647'], ['\u0629', '\u0647'],
]);

/** @type {Map<string, string>} */
const FOLD_CACHE = new Map();

/**
 * Fold one code point: digits → ASCII, look-alikes unified, compatibility forms expanded (℃ → °C, ㎞ → km, ＄ → $),
 * accents removed from Latin letters, nukta and vowel points removed. Case is preserved.
 * @param {string} ch a single code point
 * @returns {string} zero or more UTF-16 units
 */
function foldChar(ch) {
  const code = ch.codePointAt(0);
  if (code < 0x80) return ch;
  let folded = FOLD_CACHE.get(ch);
  if (folded !== undefined) return folded;

  const digit = DIGIT_VALUES.get(ch);
  if (digit !== undefined) folded = String(digit);
  else if (CHAR_EQUIVALENTS.has(ch)) folded = CHAR_EQUIVALENTS.get(ch);
  else if (INVISIBLE.test(ch)) folded = '';
  // Spaces keep their identity (a no-break space inside a number is a grouping mark, a plain space is not), and
  // superscripts / vulgar fractions keep theirs ("m²" must not become "m2", nor "5²" the number 52).
  else if (/[\s\p{No}]/u.test(ch)) folded = ch;
  else {
    folded = ch.normalize('NFKD').replace(IGNORED_MARKS, '');
    if (LATIN_LETTER.test(folded[0] ?? '')) folded = folded.replace(ACCENTS, '');
    let out = '';
    for (const part of folded) out += CHAR_EQUIVALENTS.get(part) ?? part;
    folded = out;
  }
  FOLD_CACHE.set(ch, folded);
  return folded;
}

/**
 * @typedef {Object} FoldedText
 * @property {string} cased    folded text with the original letter case
 * @property {string} lower    same text lower-cased (same length, index for index)
 * @property {number[]} starts for each folded UTF-16 unit, the offset in the ORIGINAL string where its source
 *                             code point begins
 * @property {number[]} ends   …and where that code point ends
 */

/**
 * Fold text for table matching while remembering where every folded unit came from, so matches can be reported as
 * UTF-16 offsets into the original string.
 * @param {string} text
 * @returns {FoldedText}
 */
export function foldText(text) {
  let cased = '';
  let lower = '';
  /** @type {number[]} */
  const starts = [];
  /** @type {number[]} */
  const ends = [];
  let offset = 0;
  let afterLatin = false;
  for (const ch of String(text ?? '')) {
    const next = offset + ch.length;
    // A combining accent typed separately follows the same rule as a precomposed letter: dropped on Latin only.
    const piece = ACCENT.test(ch) ? (afterLatin ? '' : ch) : foldChar(ch);
    if (piece) {
      // Locale-independent lower-casing on purpose: ISO codes and unit symbols must not change under Turkish rules.
      const low = piece.toLowerCase();
      cased += piece;
      lower += low.length === piece.length ? low : piece;
      for (let unit = 0; unit < piece.length; unit += 1) {
        starts.push(offset);
        ends.push(next);
      }
      if (!ACCENT.test(ch)) afterLatin = LATIN_LETTER.test(piece[piece.length - 1]);
    }
    offset = next;
  }
  return { cased, lower, starts, ends };
}

/**
 * Fold a single word or phrase for table lookups (lower-cased).
 * @param {string} text
 * @returns {string}
 */
export function foldKey(text) {
  return foldText(text).lower;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Large-number words
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Large-number words, language → word → multiplier. Lookups fold both sides (case, accents, nukta), so one spelling
 * per word is enough ('हज़ार' also matches 'हजार', 'millón' also matches 'millon').
 *
 * Scale matters and is the reason for per-language tables: "billion" is 1e9 in English but 1e12 in German, French,
 * Spanish and Dutch. South Asian words were checked against CLDR's spell-out rules (common/rbnf/<lang>.xml).
 * @type {Record<string, Record<string, number>>}
 */
const MAGNITUDE_WORDS = {
  en: {
    hundred: 1e2, thousand: 1e3, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, million: 1e6, crore: 1e7, crores: 1e7,
    billion: 1e9, trillion: 1e12,
    // romanised Hindi/Urdu as typed in chats
    hazaar: 1e3, hazar: 1e3, hajar: 1e3, hajaar: 1e3, karod: 1e7, karor: 1e7,
  },
  hi: { 'सौ': 1e2, 'हज़ार': 1e3, 'लाख': 1e5, 'करोड़': 1e7, 'अरब': 1e9, 'खरब': 1e11, 'मिलियन': 1e6, 'बिलियन': 1e9, 'ट्रिलियन': 1e12 },
  mr: { 'हजार': 1e3, 'लाख': 1e5, 'कोटी': 1e7, 'अब्ज': 1e9, 'खर्व': 1e11 },
  ne: { 'सय': 1e2, 'हजार': 1e3, 'लाख': 1e5, 'करोड': 1e7, 'अरब': 1e9, 'अर्ब': 1e9, 'खरब': 1e11, 'खर्ब': 1e11 },
  bn: { 'হাজার': 1e3, 'লাখ': 1e5, 'লক্ষ': 1e5, 'কোটি': 1e7 },
  as: { 'হাজাৰ': 1e3, 'লাখ': 1e5, 'কোটি': 1e7 },
  gu: { 'હજાર': 1e3, 'લાખ': 1e5, 'કરોડ': 1e7, 'અબજ': 1e9 },
  pa: { 'ਹਜ਼ਾਰ': 1e3, 'ਲੱਖ': 1e5, 'ਕਰੋੜ': 1e7, 'ਅਰਬ': 1e9 },
  ta: { 'ஆயிரம்': 1e3, 'லட்சம்': 1e5, 'இலட்சம்': 1e5, 'கோடி': 1e7 },
  te: { 'వేల': 1e3, 'వెయ్యి': 1e3, 'లక్ష': 1e5, 'లక్షల': 1e5, 'కోటి': 1e7, 'కోట్ల': 1e7 },
  kn: { 'ಸಾವಿರ': 1e3, 'ಲಕ್ಷ': 1e5, 'ಕೋಟಿ': 1e7 },
  ml: { 'ആയിരം': 1e3, 'ലക്ഷം': 1e5, 'കോടി': 1e7 },
  or: { 'ହଜାର': 1e3, 'ଲକ୍ଷ': 1e5, 'କୋଟି': 1e7 },
  ur: { 'سو': 1e2, 'ہزار': 1e3, 'لاکھ': 1e5, 'کروڑ': 1e7, 'ارب': 1e9, 'کھرب': 1e11 },
  de: { tausend: 1e3, million: 1e6, millionen: 1e6, mio: 1e6, milliarde: 1e9, milliarden: 1e9, mrd: 1e9, billion: 1e12, billionen: 1e12 },
  fr: { mille: 1e3, million: 1e6, millions: 1e6, milliard: 1e9, milliards: 1e9, billion: 1e12, billions: 1e12 },
  es: { mil: 1e3, 'millón': 1e6, millones: 1e6, 'billón': 1e12, billones: 1e12 },
  pt: { mil: 1e3, 'milhão': 1e6, 'milhões': 1e6, 'bilhão': 1e9, 'bilhões': 1e9, 'bilião': 1e12, 'biliões': 1e12 },
  it: { mila: 1e3, milione: 1e6, milioni: 1e6, miliardo: 1e9, miliardi: 1e9 },
  nl: { duizend: 1e3, miljoen: 1e6, miljard: 1e9, biljoen: 1e12 },
  ja: { '万': 1e4, '億': 1e8, '兆': 1e12 },
  zh: { '万': 1e4, '萬': 1e4, '亿': 1e8, '億': 1e8 },
  ko: { '만': 1e4, '억': 1e8, '조': 1e12 },
  ru: {
    'тысяча': 1e3, 'тысячи': 1e3, 'тысяч': 1e3, 'тыс': 1e3, 'миллион': 1e6, 'миллиона': 1e6, 'миллионов': 1e6,
    'млн': 1e6, 'миллиард': 1e9, 'миллиарда': 1e9, 'миллиардов': 1e9, 'млрд': 1e9, 'триллион': 1e12,
    'триллиона': 1e12, 'триллионов': 1e12, 'трлн': 1e12,
  },
};

/** Abbreviations glued to a number ("10k", "$5M", "₹2Cr", "$3bn"); language-neutral. */
const MAGNITUDE_ABBREVIATIONS = { k: 1e3, l: 1e5, m: 1e6, mn: 1e6, mm: 1e6, cr: 1e7, b: 1e9, bn: 1e9, t: 1e12, tn: 1e12 };

/** Words for 1e9 that belong to the lakh/crore system (the Western "billion" has the same value). */
const INDIAN_BILLION_WORDS = ['अरब', 'अर्ब', 'अब्ज', 'અબજ', 'ਅਰਬ', 'ارب'];

/** Languages whose speakers routinely mix English number words into their own speech. */
const SOUTH_ASIAN_LANGUAGES = new Set([
  'hi', 'bn', 'mr', 'gu', 'pa', 'ta', 'te', 'kn', 'ml', 'or', 'as', 'ur', 'ne', 'si', 'sd', 'ks', 'kok', 'mai',
  'doi', 'brx', 'mni', 'sat', 'sa', 'bho',
]);

/** Languages that count in myriads: 万 (1e4), 億 (1e8), 兆 (1e12). */
const MYRIAD_LANGUAGES = new Set(['ja', 'zh', 'ko']);

/**
 * @typedef {Object} MagnitudeInfo
 * @property {number} value   multiplier, e.g. 1e5
 * @property {'indian'|'western'|'myriad'|'neutral'} scale   the counting system the word belongs to: lakh/crore,
 *           million/billion, 万/億 — or 'neutral' for words every system shares (hundred, thousand)
 */

/** @type {Map<string, Map<string, MagnitudeInfo>>} language → folded word → info */
const MAGNITUDE_INDEX = new Map();
{
  const indianBillions = new Set(INDIAN_BILLION_WORDS.map(foldKey));
  /** @param {string} lang @param {string} word @param {number} value @returns {MagnitudeInfo} */
  const info = (lang, word, value) => {
    if (MYRIAD_LANGUAGES.has(lang)) return { value, scale: 'myriad' };
    if (value === 1e5 || value === 1e7 || value === 1e11 || indianBillions.has(word)) return { value, scale: 'indian' };
    return { value, scale: value < 1e5 ? 'neutral' : 'western' };
  };
  for (const [lang, words] of Object.entries(MAGNITUDE_WORDS)) {
    const index = new Map();
    for (const [word, value] of Object.entries(words)) {
      const key = foldKey(word);
      index.set(key, info(lang, key, value));
    }
    MAGNITUDE_INDEX.set(lang, index);
  }
}

/**
 * Does English vocabulary apply to text in `lang`? Yes for English itself, for unlabelled text, and for South Asian
 * languages (code-switching). Not for e.g. German, where "Billion" means something else.
 * @param {string} [lang]
 * @returns {boolean}
 */
export function usesEnglishWords(lang) {
  const language = languageOf(lang);
  return language === '' || language === 'en' || language === 'und' || SOUTH_ASIAN_LANGUAGES.has(language);
}

/**
 * The large-number words that can occur in text of language `lang`: the language's own, English where it is mixed in,
 * and every word written in a non-Latin script (a Devanagari 'लाख' means lakh whatever the text was labelled as).
 * @param {string} [lang]
 * @returns {Map<string, MagnitudeInfo>} folded word → info
 */
export function magnitudeWordsFor(lang) {
  const language = languageOf(lang);
  /** @type {Map<string, MagnitudeInfo>} */
  const active = new Map();
  for (const [tableLang, index] of MAGNITUDE_INDEX) {
    if (tableLang === language) continue;
    for (const [word, info] of index) {
      if (!LATIN_LETTER.test(word) && !active.has(word)) active.set(word, info);
    }
  }
  if (usesEnglishWords(language)) for (const [word, info] of MAGNITUDE_INDEX.get('en')) active.set(word, info);
  for (const [word, info] of MAGNITUDE_INDEX.get(language) ?? []) active.set(word, info);
  return active;
}

/**
 * Multiplier and numbering system of a large-number word.
 * @param {string} word 'lakh' | 'लाख' | 'crore' | 'million' | 'Milliarden' | 'k' | 'bn' | …
 * @param {string} [lang] language of the surrounding text; decides e.g. 'billion' (en 1e9, de/fr 1e12)
 * @returns {MagnitudeInfo | null}
 */
export function magnitudeInfo(word, lang) {
  if (typeof word !== 'string') return null;
  const key = foldKey(word.trim()).replace(/\.$/u, '');
  if (!key) return null;
  const known = magnitudeWordsFor(lang).get(key);
  if (known) return known;
  if (Object.hasOwn(MAGNITUDE_ABBREVIATIONS, key)) {
    const value = MAGNITUDE_ABBREVIATIONS[key];
    return { value, scale: value === 1e5 || value === 1e7 ? 'indian' : value < 1e5 ? 'neutral' : 'western' };
  }
  return null;
}

/**
 * Multiplier of a large-number word or abbreviation: 'lakh' | 'lac' | 'लाख' → 1e5, 'crore' | 'करोड़' → 1e7,
 * 'million' | 'm' → 1e6, 'billion' | 'bn' → 1e9, 'thousand' | 'हज़ार' | 'k' → 1e3.
 * @param {string} word
 * @param {string} [lang]
 * @returns {number | null} null when the word is not a magnitude in that language
 */
export function magnitudeValue(word, lang) {
  return magnitudeInfo(word, lang)?.value ?? null;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Describing large numbers
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Words for lakh and crore as written in each language (checked against CLDR spell-out rules; 'as' has none there).
 * @type {Record<string, {lakh: string, crore: string}>}
 */
const INDIAN_SCALE_LABELS = {
  en: { lakh: 'lakh', crore: 'crore' },
  hi: { lakh: 'लाख', crore: 'करोड़' },
  bn: { lakh: 'লাখ', crore: 'কোটি' },
  mr: { lakh: 'लाख', crore: 'कोटी' },
  gu: { lakh: 'લાખ', crore: 'કરોડ' },
  pa: { lakh: 'ਲੱਖ', crore: 'ਕਰੋੜ' },
  ta: { lakh: 'லட்சம்', crore: 'கோடி' },
  te: { lakh: 'లక్ష', crore: 'కోటి' },
  kn: { lakh: 'ಲಕ್ಷ', crore: 'ಕೋಟಿ' },
  ml: { lakh: 'ലക്ഷം', crore: 'കോടി' },
  or: { lakh: 'ଲକ୍ଷ', crore: 'କୋଟି' },
  as: { lakh: 'লাখ', crore: 'কোটি' },
  ur: { lakh: 'لاکھ', crore: 'کروڑ' },
  ne: { lakh: 'लाख', crore: 'करोड' },
};

/**
 * How a value is said in the lakh/crore system: which divisor and which words follow the number.
 * Very large values stay in crore ("10,000 crore", then "1 lakh crore") rather than arab/kharab, as Indian media do.
 * @param {number} value
 * @returns {{divisor: number, words: Array<'lakh'|'crore'>} | null} null below one lakh
 */
export function indianScale(value) {
  const size = Math.abs(value);
  if (size >= 1e12) return { divisor: 1e12, words: ['lakh', 'crore'] };
  if (size >= 1e7) return { divisor: 1e7, words: ['crore'] };
  if (size >= 1e5) return { divisor: 1e5, words: ['lakh'] };
  return null;
}

/**
 * The lakh/crore words of a locale's language, joined for the given scale ('लाख' / 'करोड़' / 'लाख करोड़').
 * Languages without an entry get the English words, which are understood across South Asia.
 * @param {Array<'lakh'|'crore'>} words
 * @param {string} locale
 * @returns {string}
 */
export function indianScaleLabel(words, locale) {
  const labels = INDIAN_SCALE_LABELS[languageOf(locale)] ?? INDIAN_SCALE_LABELS.en;
  return words.map((word) => labels[word]).join(' ');
}

/**
 * How each large-number system prints powers of ten in compact notation: value → acceptable leading numbers.
 * (One hundred thousand is "100 thousand" or, where thousands are not abbreviated, "100,000" in the Western system,
 * "1 lakh" in the Indian one and "10万" in the East Asian one.)
 * @type {Record<'western'|'indian'|'myriad', Array<[number, number[]]>>}
 */
const COMPACT_SCALE_PROBES = {
  western: [[1e5, [100, 100000]], [1e6, [1]], [1e7, [10]], [1e8, [100]]],
  indian: [[1e5, [1]], [1e6, [10]], [1e7, [1]], [1e8, [10]]],
  myriad: [[1e4, [1]], [1e5, [10]], [1e6, [100]], [1e7, [1000]], [1e8, [1]]],
};

/** @type {Map<string, 'western'|'indian'|'myriad'|null>} */
const COMPACT_SCALE_CACHE = new Map();

/**
 * Which large-number system a locale's compact notation uses, verified by formatting powers of ten:
 * 'western' (million/billion), 'indian' (lakh/crore), 'myriad' (万/億) — or null when the runtime's data for that
 * locale is inconsistent with all three (it happens: some CLDR locales ship shifted compact patterns) and must not be
 * trusted.
 * @param {string} locale
 * @param {'long'|'short'} [compactDisplay]
 * @returns {'western'|'indian'|'myriad'|null}
 */
export function compactScale(locale, compactDisplay = 'long') {
  const key = `${compactDisplay}|${locale}`;
  if (COMPACT_SCALE_CACHE.has(key)) return COMPACT_SCALE_CACHE.get(key);
  /** @type {'western'|'indian'|'myriad'|null} */
  let scale = null;
  try {
    const format = new Intl.NumberFormat(resolveLocale(locale), { notation: 'compact', compactDisplay, maximumFractionDigits: 0 });
    /** @param {number} value */
    const leading = (value) => Number(toDigits(
      format.formatToParts(value).filter((part) => part.type === 'integer').map((part) => part.value).join(''),
      'latn',
    ));
    for (const [name, probes] of Object.entries(COMPACT_SCALE_PROBES)) {
      if (probes.every(([value, expected]) => expected.includes(leading(value)))) {
        scale = /** @type {'western'|'indian'|'myriad'} */ (name);
        break;
      }
    }
  } catch { /* no compact notation in this runtime */ }
  COMPACT_SCALE_CACHE.set(key, scale);
  return scale;
}

/**
 * A locale whose compact notation can express values the way a listener with `numbering` expects, or null.
 * 'indian' needs lakh/crore data ('en-IN', 'hi-IN'); 'western' accepts the locale's own non-Indian system and, for
 * e.g. 'en-IN', falls back to the bare language ('en').
 * @param {string} locale
 * @param {'indian'|'western'} numbering
 * @param {'long'|'short'} [compactDisplay]
 * @returns {string | null}
 */
export function compactLocale(locale, numbering, compactDisplay = 'long') {
  const resolved = resolveLocale(locale);
  const candidates = numbering === 'indian' ? [resolved] : [resolved, languageOf(resolved)];
  for (const candidate of candidates) {
    const scale = compactScale(candidate, compactDisplay);
    if (numbering === 'indian' ? scale === 'indian' : scale === 'western' || scale === 'myriad') return candidate;
  }
  return null;
}

/**
 * Plain digits with three-digit grouping in the locale's own digits: the fallback when a locale has no trustworthy
 * words for millions and billions.
 * @param {number} value @param {string} locale
 */
function westernDigits(value, locale) {
  const { numberingSystem } = new Intl.NumberFormat(resolveLocale(locale)).resolvedOptions();
  return new Intl.NumberFormat('en', { numberingSystem, maximumFractionDigits: 2 }).format(value);
}

/**
 * Say a large number the way the listener counts.
 *   describeMagnitude(2500000, 'indian', 'en-IN')  → '25 lakh'
 *   describeMagnitude(2500000, 'indian', 'hi-IN')  → '25 लाख'
 *   describeMagnitude(30000000, 'western', 'en-US') → '30 million'
 *   describeMagnitude(1e11, 'indian', 'en-IN')     → '10,000 crore'
 * Numbers are formatted by Intl for `locale`; lakh/crore come from a per-language table, million/billion/trillion
 * (or 万/億 for East Asian locales) from Intl's long compact notation. Below one lakh / one million the plain number
 * is returned.
 * @param {number} value
 * @param {'indian'|'western'} numbering
 * @param {string} locale BCP-47
 * @returns {string}
 */
export function describeMagnitude(value, numbering, locale) {
  if (!Number.isFinite(value)) return '';
  const resolved = resolveLocale(locale);
  const plain = new Intl.NumberFormat(resolved, { maximumFractionDigits: 2 });
  if (numbering === 'indian') {
    const scale = indianScale(value);
    if (!scale) return plain.format(value);
    return `${plain.format(value / scale.divisor)} ${indianScaleLabel(scale.words, resolved)}`;
  }
  if (Math.abs(value) < 1e6) return plain.format(value);
  const wordsLocale = compactLocale(resolved, 'western');
  if (!wordsLocale) return westernDigits(value, resolved);
  return new Intl.NumberFormat(wordsLocale, { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 2 }).format(value);
}

/* ------------------------------------------------------------------------------------------------------------------
 * Spelled-out numbers
 * ---------------------------------------------------------------------------------------------------------------- */

const EN_UNITS = new Map([
  ['zero', 0], ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7], ['eight', 8],
  ['nine', 9], ['ten', 10], ['eleven', 11], ['twelve', 12], ['thirteen', 13], ['fourteen', 14], ['fifteen', 15],
  ['sixteen', 16], ['seventeen', 17], ['eighteen', 18], ['nineteen', 19],
]);
const EN_TENS = new Map([
  ['twenty', 20], ['thirty', 30], ['forty', 40], ['fifty', 50], ['sixty', 60], ['seventy', 70], ['eighty', 80], ['ninety', 90],
]);
const EN_GLUE = new Set(['a', 'an', 'and', 'half', 'hundred']);

/** @param {string} word */
const isEnglishNumeral = (word) => EN_UNITS.has(word) || EN_TENS.has(word) || word === 'hundred';

/**
 * Parse the longest English cardinal below ten thousand at the start of `words`: zero … ninety-nine and hundreds
 * ("a hundred", "fifteen hundred", "one hundred and fifty"). "thousand" and larger are magnitude words.
 * @param {string[]} words lower-case
 * @returns {{value: number, count: number} | null} count = words consumed
 */
function parseEnglishCardinal(words) {
  let at = 0;

  /** @returns {number | null} */
  const below100 = () => {
    const word = words[at];
    if (EN_UNITS.has(word)) {
      at += 1;
      return EN_UNITS.get(word);
    }
    if (!EN_TENS.has(word)) return null;
    at += 1;
    const unit = EN_UNITS.get(words[at]);
    if (unit >= 1 && unit <= 9) {
      at += 1;
      return EN_TENS.get(word) + unit;
    }
    return EN_TENS.get(word);
  };

  let head;
  if ((words[0] === 'a' || words[0] === 'an') && words[1] === 'hundred') {
    at = 1;
    head = 1;
  } else head = below100();
  if (head === null) return null;
  if (words[at] !== 'hundred') return { value: head, count: at };
  if (head === 0) return null;
  at += 1;

  // optional "[and] <below 100>" after the hundreds
  const mark = at;
  if (words[at] === 'and') at += 1;
  const rest = below100();
  if (rest === null || rest === 0) return { value: head * 100, count: mark };
  return { value: head * 100 + rest, count: at };
}

/**
 * Hindi cardinals 0–99 (CLDR spell-out rules, plus the common variant spellings). Keys are folded on load, so nukta
 * and chandrabindu variants ('पाँच'/'पांच', 'अड़तीस'/'अडतीस') need no separate entries.
 * @type {Array<[number, string[]]>}
 */
const HI_CARDINALS = [
  [0, ['शून्य']], [1, ['एक']], [2, ['दो']], [3, ['तीन']], [4, ['चार']], [5, ['पाँच']], [6, ['छह', 'छः', 'छ:', 'छे', 'छ']],
  [7, ['सात']], [8, ['आठ']], [9, ['नौ']], [10, ['दस']], [11, ['ग्यारह']], [12, ['बारह']], [13, ['तेरह']], [14, ['चौदह']],
  [15, ['पन्द्रह', 'पंद्रह']], [16, ['सोलह']], [17, ['सत्रह']], [18, ['अठारह']], [19, ['उन्नीस']], [20, ['बीस']],
  [21, ['इक्कीस']], [22, ['बाईस']], [23, ['तेईस']], [24, ['चौबीस']], [25, ['पच्चीस']], [26, ['छब्बीस']], [27, ['सत्ताईस']],
  [28, ['अट्ठाईस', 'अठाईस']], [29, ['उनतीस', 'उन्तीस']], [30, ['तीस']], [31, ['इकतीस', 'इकत्तीस']], [32, ['बत्तीस']],
  [33, ['तैंतीस']], [34, ['चौंतीस']], [35, ['पैंतीस']], [36, ['छत्तीस']], [37, ['सैंतीस']], [38, ['अड़तीस']],
  [39, ['उनतालीस']], [40, ['चालीस']], [41, ['इकतालीस']], [42, ['बयालीस']], [43, ['तैंतालीस']], [44, ['चौवालीस', 'चवालीस']],
  [45, ['पैंतालीस']], [46, ['छियालीस']], [47, ['सैंतालीस']], [48, ['अड़तालीस']], [49, ['उनचास']], [50, ['पचास']],
  [51, ['इक्यावन']], [52, ['बावन']], [53, ['तिरेपन', 'तिरपन']], [54, ['चौवन']], [55, ['पचपन']], [56, ['छप्पन']],
  [57, ['सत्तावन']], [58, ['अट्ठावन', 'अठावन']], [59, ['उनसठ']], [60, ['साठ']], [61, ['इकसठ']], [62, ['बासठ']],
  [63, ['तिरेसठ', 'तिरसठ']], [64, ['चौंसठ']], [65, ['पैंसठ']], [66, ['छियासठ']], [67, ['सड़सठ']], [68, ['अड़सठ']],
  [69, ['उनहत्तर']], [70, ['सत्तर']], [71, ['इकहत्तर']], [72, ['बहत्तर']], [73, ['तिहत्तर']], [74, ['चौहत्तर']],
  [75, ['पचहत्तर']], [76, ['छिहत्तर']], [77, ['सतहत्तर']], [78, ['अठहत्तर']], [79, ['उनासी', 'उन्यासी']], [80, ['अस्सी']],
  [81, ['इक्यासी']], [82, ['बयासी']], [83, ['तिरासी']], [84, ['चौरासी']], [85, ['पचासी']], [86, ['छियासी']],
  [87, ['सत्तासी']], [88, ['अट्ठासी', 'अठासी']], [89, ['नवासी']], [90, ['नब्बे']], [91, ['इक्यानबे', 'इक्यानवे']],
  [92, ['बानबे', 'बानवे']], [93, ['तिरानबे', 'तिरानवे']], [94, ['चौरानबे', 'चौरानवे']], [95, ['पंचानबे', 'पचानवे', 'पंचानवे']],
  [96, ['छियानबे', 'छियानवे']], [97, ['सत्तानबे', 'सत्तानवे']], [98, ['अट्ठानबे', 'अट्ठानवे', 'अठानवे']],
  [99, ['निन्यानबे', 'निन्यानवे']],
];
/** Hindi words that are numbers in themselves: डेढ़ 1½, ढाई 2½, आधा ½, पौन ¾, and सवा (1¼ when nothing follows). */
const HI_FRACTION_WORDS = [[1.5, ['डेढ़']], [2.5, ['ढाई', 'अढ़ाई']], [0.5, ['आधा', 'आधे', 'आधी']], [0.75, ['पौन', 'पौना']], [1.25, ['सवा']]];
/** Hindi words that shift the cardinal that follows: साढ़े तीन = 3½, सवा तीन = 3¼, पौने तीन = 2¾. */
const HI_SHIFT_WORDS = [[0.5, ['साढ़े']], [0.25, ['सवा']], [-0.25, ['पौने']]];

/** @param {Array<[number, string[]]>} table @returns {Map<string, number>} */
function indexWords(table) {
  const index = new Map();
  for (const [value, words] of table) for (const word of words) index.set(foldKey(word), value);
  return index;
}
const HI_CARDINAL_INDEX = indexWords(HI_CARDINALS);
const HI_FRACTION_INDEX = indexWords(/** @type {Array<[number, string[]]>} */ (HI_FRACTION_WORDS));
const HI_SHIFT_INDEX = indexWords(/** @type {Array<[number, string[]]>} */ (HI_SHIFT_WORDS));

const EN_WORD = /[a-z]+/yu;
const EN_JOINER = /(?:-|[ \u00A0]+)/yu;
const DEVANAGARI_WORD = /[\u0900-\u0963\u0970-\u097F:]+/yu;
const SPACES = /[ \u00A0]+/yu;

/**
 * Read up to `limit` consecutive words at `pos`.
 * @param {string} text @param {number} pos @param {RegExp} wordRe sticky @param {RegExp} joinRe sticky
 * @param {(word: string) => boolean} accept @param {number} limit
 * @returns {Array<{word: string, end: number}>}
 */
function readWords(text, pos, wordRe, joinRe, accept, limit) {
  const words = [];
  let at = pos;
  while (words.length < limit) {
    wordRe.lastIndex = at;
    const match = wordRe.exec(text);
    if (!match || !accept(match[0])) break;
    words.push({ word: match[0], end: at + match[0].length });
    joinRe.lastIndex = at + match[0].length;
    const joiner = joinRe.exec(text);
    if (!joiner) break;
    at = joinRe.lastIndex;
  }
  return words;
}

/**
 * @typedef {Object} NumberWords
 * @property {number | null} value  null: number words are present but do not form one number ("nineteen ninety")
 * @property {number} end           index just after the words
 * @property {boolean} [article]    the match is only "a"/"an" — a number solely before a magnitude word ("a million")
 */

/** @param {string} lower @param {number} pos @returns {NumberWords | null} */
function matchEnglishNumber(lower, pos) {
  const tokens = readWords(lower, pos, EN_WORD, EN_JOINER, (word) => isEnglishNumeral(word) || EN_GLUE.has(word), 14);
  if (tokens.length === 0) return null;
  const words = tokens.map((token) => token.word);
  const endOf = (/** @type {number} */ count) => tokens[count - 1].end;
  const isArticle = (/** @type {string} */ word) => word === 'a' || word === 'an';

  // half a million · half an acre · half · a half
  if (words[0] === 'half') return { value: 0.5, end: endOf(isArticle(words[1]) ? 2 : 1) };
  if (isArticle(words[0]) && words[1] === 'half') return { value: 0.5, end: endOf(2) };

  const cardinal = parseEnglishCardinal(words);
  if (!cardinal) return isArticle(words[0]) ? { value: 1, end: endOf(1), article: true } : null;
  let { value, count } = cardinal;
  if (words[count] === 'and' && isArticle(words[count + 1]) && words[count + 2] === 'half') {
    value += 0.5;
    count += 3;
  }
  // Numerals left over ("nineteen ninety", "twenty thirty") are a year or a list, not one number.
  if (count < words.length && isEnglishNumeral(words[count])) {
    let last = count;
    while (last < words.length && isEnglishNumeral(words[last])) last += 1;
    return { value: null, end: endOf(last) };
  }
  return { value, end: endOf(count) };
}

/** @param {string} lower @param {number} pos @returns {NumberWords | null} */
function matchHindiNumber(lower, pos) {
  const known = (/** @type {string} */ word) => HI_CARDINAL_INDEX.has(word) || HI_FRACTION_INDEX.has(word) || HI_SHIFT_INDEX.has(word);
  const tokens = readWords(lower, pos, DEVANAGARI_WORD, SPACES, known, 3);
  if (tokens.length === 0) return null;
  const [first, second] = tokens;
  if (HI_SHIFT_INDEX.has(first.word) && second && HI_CARDINAL_INDEX.has(second.word)) {
    const base = HI_CARDINAL_INDEX.get(second.word);
    if (base >= 2) return { value: base + HI_SHIFT_INDEX.get(first.word), end: second.end };
  }
  if (HI_FRACTION_INDEX.has(first.word)) return { value: HI_FRACTION_INDEX.get(first.word), end: first.end };
  if (!HI_CARDINAL_INDEX.has(first.word)) return null;
  // Two cardinals in a row ("दो तीन") mean "two or three", not one number.
  if (second && HI_CARDINAL_INDEX.has(second.word)) return { value: null, end: second.end };
  return { value: HI_CARDINAL_INDEX.get(first.word), end: first.end };
}

/**
 * Spelled-out number starting exactly at `pos` of an already folded, lower-cased text (see foldText):
 * English ("twenty-five", "a hundred", "two and a half", "half a") and Hindi ("पाँच", "ढाई", "साढ़े तीन").
 * Larger words (thousand, million, lakh, हज़ार, करोड़ …) are magnitudes and are left to the caller.
 * @param {string} lower
 * @param {number} pos
 * @param {string} [lang] English words are only read in text where English applies (see usesEnglishWords)
 * @returns {NumberWords | null}
 */
export function matchNumberWords(lower, pos, lang) {
  const code = lower.charCodeAt(pos);
  if (code >= 0x0900 && code <= 0x097f) return matchHindiNumber(lower, pos);
  if (code >= 0x61 && code <= 0x7a && usesEnglishWords(lang)) return matchEnglishNumber(lower, pos);
  return null;
}

/**
 * Significant digits and decimals of a value that was spoken rather than written ("two and a half" → 2 and 1).
 * @param {number} value
 * @returns {{significant: number, decimals: number}}
 */
export function precisionOf(value) {
  const text = String(Math.abs(Number(value.toPrecision(12))));
  if (text.includes('e')) return { significant: 1, decimals: 0 };
  const [int, fraction = ''] = text.split('.');
  return { significant: significantDigits(int, fraction), decimals: fraction.length };
}
