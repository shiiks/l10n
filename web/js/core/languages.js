// Language registry: which languages the app offers, how each is written, and which engine understands it under
// which code. Pure module (no DOM, no network); the facts live in languages.data.js (generated, see
// scripts/gen-languages.mjs).

import { LANGUAGE_ROWS, WEB_SPEECH_TAGS, SEARCH_ALIASES } from './languages.data.js';

/**
 * @typedef {'ws'|'wh'|'live'|'bh'|'gt'|'cmt'} Engine
 *   ws = Web Speech API recognition (Chrome) · wh = Whisper · live = Gemini Live translate target · bh = Bhashini ·
 *   gt = Google Translate web endpoint · cmt = Chrome on-device Translator API
 *
 * @typedef {Object} Lang
 * @property {string} code      canonical app code: ISO 639 (+script/region only when needed): 'hi', 'zh-Hans', 'pt-BR'
 * @property {string} name      English name
 * @property {string} autonym   the language's name in the language itself
 * @property {string} script    ISO 15924 code of the script the engines read and write for this row
 * @property {boolean} rtl      written right to left
 * @property {string} region    default region for formatting ('IN')
 * @property {string} [group]   'indian' (the 22 scheduled languages of India) | undefined
 * @property {Readonly<Partial<Record<Engine, string>>>} s
 *   engine support: the code each engine wants for this language, e.g. { ws: 'hi-IN', wh: 'hi', gt: 'hi' };
 *   an engine that is absent does not support the language
 */

/** Engine ids, in the order they are listed in a data row. @type {readonly Engine[]} */
export const ENGINES = Object.freeze(/** @type {Engine[]} */ (['ws', 'wh', 'live', 'bh', 'gt', 'cmt']));

/**
 * 'ws:hi-IN wh gt' → { ws: 'hi-IN', wh: 'hi', gt: 'hi' }
 * @param {string} code  @param {string} spec
 * @returns {Readonly<Partial<Record<Engine, string>>>}
 */
function parseSupport(code, spec) {
  /** @type {Partial<Record<Engine, string>>} */
  const support = {};
  for (const token of spec.split(' ').filter(Boolean)) {
    const colon = token.indexOf(':');
    const engine = /** @type {Engine} */ (colon < 0 ? token : token.slice(0, colon));
    support[engine] = colon < 0 ? code : token.slice(colon + 1);
  }
  return Object.freeze(support);
}

/** @param {import('./languages.data.js').LanguageRow} row  @returns {Lang} */
function toLang([code, name, autonym, script, rtl, region, engines, group]) {
  /** @type {Lang} */
  const lang = { code, name, autonym, script, rtl, region, s: parseSupport(code, engines) };
  if (group) lang.group = group;
  return Object.freeze(lang);
}

/**
 * Every language the app knows, ordered by code. The array and its objects are frozen; the type stays a plain
 * `Lang[]` so it can be passed wherever a list of languages is expected.
 * @type {Lang[]}
 */
export const LANGUAGES = /** @type {Lang[]} */ (Object.freeze(LANGUAGE_ROWS.map(toLang)));

/** @type {Map<string, Lang>} */
const BY_CODE = new Map(LANGUAGES.map((lang) => [lang.code, lang]));
/** Lower-cased code → Lang, for tolerant lookups. @type {Map<string, Lang>} */
const BY_LOWER_CODE = new Map(LANGUAGES.map((lang) => [lang.code.toLowerCase(), lang]));

/**
 * The language with exactly this app code.
 * @param {string} code
 * @returns {Lang|null}
 */
export function getLang(code) {
  return BY_CODE.get(code) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Tolerant resolution of tags that come from browsers, engines and imported files

/**
 * Language subtags other systems use for one of our languages (lower-case). Old ISO 639 codes browsers and Google
 * still send (iw, in, jw, ji), macrolanguage members (nb/nn → no, cmn → zh), and codes whose language we list under
 * another code (gom = Goan Konkani → kok, zgh = Standard Moroccan Tamazight → ber).
 * @type {Record<string, string>}
 */
const LANGUAGE_ALIASES = {
  iw: 'he', in: 'id', jw: 'jv', ji: 'yi', tl: 'fil', nb: 'no', nn: 'no', mo: 'ro', cmn: 'zh', gom: 'kok', zgh: 'ber',
};

/** Whole tags (lower-case) that name one of our languages differently. @type {Record<string, string>} */
const TAG_ALIASES = {
  'bm-nkoo': 'nqo',      // Google's code for N'Ko
  prs: 'fa-AF',          // ISO 639-3 for Dari
  pnb: 'pa-Arab',        // ISO 639-3 for Western (Shahmukhi) Punjabi
  'zh-yue': 'yue',       // pre-2009 tags for Cantonese and Mandarin, still found in subtitle files
  'zh-cmn': 'zh-Hans',
};

/**
 * Languages that exist only as regional or script variants: the row to use for a tag that names none of them
 * ('pt-AO' → European Portuguese, 'zh-Latn' → Simplified Chinese). The bare language ('pt', 'zh') resolves through
 * its likely subtags first, which is how 'pt' becomes pt-BR.
 * @type {Record<string, string>}
 */
const VARIANT_FALLBACK = { pt: 'pt-PT', zh: 'zh-Hans' };

/**
 * Split a tag into lower-cased language, script and region; tolerant of '_' separators, POSIX suffixes
 * ('en_US.UTF-8', 'sr@latin') and case. Applies LANGUAGE_ALIASES to the language subtag.
 * @param {string} tag
 * @returns {{language: string, script: string, region: string, likelyScript: string, likelyRegion: string}|null}
 */
function parseTag(tag) {
  const subtags = tag.split(/[.@]/)[0].trim().replace(/_/g, '-').toLowerCase().split('-');
  subtags[0] = LANGUAGE_ALIASES[subtags[0]] || subtags[0];
  if (!/^[a-z]{2,3}$/.test(subtags[0])) return null;
  try {
    const locale = new Intl.Locale(subtags.join('-'));
    const likely = locale.maximize();
    const lower = (/** @type {string|undefined} */ value) => (value || '').toLowerCase();
    return {
      language: LANGUAGE_ALIASES[locale.language] || locale.language,
      script: lower(locale.script),
      region: lower(locale.region),
      likelyScript: lower(likely.script),
      likelyRegion: lower(likely.region),
    };
  } catch {
    // not well-formed beyond the language subtag ('en-US-', 'hi-whatever!'): the language alone is still usable
    return { language: subtags[0], script: '', region: '', likelyScript: '', likelyRegion: '' };
  }
}

/**
 * The registry language a BCP-47-ish tag refers to, or null. Case-insensitive; accepts what browsers
 * (`navigator.languages`), engines (their own codes) and files (TMX, subtitles) produce:
 * 'hi-IN' → hi · 'en_GB' → en · 'zh', 'zh-CN', 'zh-SG', 'cmn-Hans-CN' → zh-Hans · 'zh-TW', 'zh-HK' → zh-Hant ·
 * 'pt' → pt-BR · 'pt-PT', 'pt-AO' → pt-PT · 'iw' → he · 'in' → id · 'tl' → fil · 'nb' → no · 'jw' → jv ·
 * 'pa-PK' → pa-Arab · 'gom' → kok · 'mni-Mtei' → mni.
 * @param {string} tag
 * @returns {Lang|null}
 */
export function resolveLang(tag) {
  if (typeof tag !== 'string') return null;
  const wanted = tag.trim().replace(/_/g, '-').toLowerCase();
  if (!wanted) return null;
  const direct = BY_LOWER_CODE.get(wanted) || BY_CODE.get(TAG_ALIASES[wanted]);
  if (direct) return direct;

  const parsed = parseTag(wanted);
  if (!parsed) return null;
  const { language, region } = parsed;
  // A region can imply a script ('pa-PK' is written in Arabic script, 'zh-TW' in Traditional Chinese).
  const script = parsed.script || parsed.likelyScript;
  const candidates = [
    script && region && `${language}-${script}-${region}`,
    script && `${language}-${script}`,
    region && `${language}-${region}`,
    language,
    !region && parsed.likelyRegion && `${language}-${parsed.likelyRegion}`,
  ];
  for (const candidate of candidates) {
    const found = candidate && BY_LOWER_CODE.get(candidate);
    if (found) return found;
  }
  return BY_CODE.get(VARIANT_FALLBACK[language]) ?? null;
}

/** @param {string} code  exact app code, or any tag resolveLang understands  @returns {Lang|null} */
function find(code) {
  return getLang(code) || resolveLang(code);
}

// ---------------------------------------------------------------------------------------------------------------
// Engines

/**
 * The code `engine` wants for this language, or null when the engine does not support it.
 * @param {string} code    app code (tags resolveLang understands are accepted too)
 * @param {Engine|string} engine
 * @returns {string|null}
 */
export function engineCode(code, engine) {
  const support = find(code)?.s;
  return (support && Object.hasOwn(support, engine) && support[/** @type {Engine} */ (engine)]) || null;
}

/**
 * Whether `engine` supports the language.
 * @param {string} code    app code (tags resolveLang understands are accepted too)
 * @param {Engine|string} engine   'ws' | 'wh' | 'live' | 'bh' | 'gt' | 'cmt'
 * @returns {boolean}
 */
export function supports(code, engine) {
  return engineCode(code, engine) !== null;
}

/** @param {unknown} region  @returns {string}  upper-cased ISO 3166-1 alpha-2 / UN M.49 region, or '' */
function normaliseRegion(region) {
  return typeof region === 'string' && /^(?:[A-Za-z]{2}|\d{3})$/.test(region.trim()) ? region.trim().toUpperCase() : '';
}

/**
 * The Web Speech API tag to recognise this language for a speaker in `region`: English in India is 'en-IN',
 * Urdu in India 'ur-IN', Tamil in Sri Lanka 'ta-LK'. Falls back to the language's default tag; null when Chrome's
 * recogniser does not know the language.
 * @param {string} code
 * @param {string} [region]
 * @returns {string|null}
 */
export function speechTag(code, region) {
  const lang = find(code);
  if (!lang?.s.ws) return null;
  const wanted = normaliseRegion(region);
  const regional = wanted && (WEB_SPEECH_TAGS[lang.code] || '').split(' ').find((tag) => tag.endsWith(`-${wanted}`));
  return regional || lang.s.ws;
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting locale

/**
 * The BCP-47 locale to format numbers, dates and units with for a speaker of `code` living in `region`:
 * ('hi', 'IN') → 'hi-IN' · ('en', 'IN') → 'en-IN' · ('hi') → 'hi-IN' (the language's default region) ·
 * ('zh-Hans', 'SG') → 'zh-Hans-SG' (a script that is part of the code is kept) ·
 * ('pt-BR', 'PT') → 'pt-BR' (a region that is part of the code names the language variant and wins) ·
 * ('mni') → 'mni-Mtei-IN' (the row's script is spelled out when it is not the one Intl would assume).
 *
 * Intl silently formats in the device's default locale when it has no data for a language, which would make output
 * depend on the device. How much data there is depends on the runtime: Node has nearly every language of the
 * registry, Chrome only about a quarter (not Assamese, for instance). For a language without data, and for any
 * unknown code, the result is therefore English conventions for the same region ('awa' in India → 'en-IN': Indian
 * digit grouping, Latin digits) — the region is what decides units, currency and grouping, and it is kept.
 * Use the result for Intl formatting only; it is not the language of the listener (that is `code`).
 * @param {string} code
 * @param {string} [region]  ISO 3166-1 alpha-2 (or UN M.49) of the listener
 * @returns {string}  always a well-formed tag the runtime's Intl has data for
 */
export function localeFor(code, region) {
  const wanted = normaliseRegion(region);
  const lang = find(code);
  let tag = '';
  try {
    const locale = new Intl.Locale(lang ? lang.code : String(code).trim().replace(/_/g, '-'));
    const script = locale.script || (lang && lang.script !== locale.maximize().script ? lang.script : '');
    tag = [locale.language, script, locale.region || wanted || lang?.region].filter(Boolean).join('-');
  } catch { /* not a tag at all: fall through to the fallback */ }
  if (tag && hasIntlData(tag)) return tag;
  return ['en', wanted || lang?.region].filter(Boolean).join('-');
}

/**
 * Whether this runtime's Intl can format for the tag's language (and is not just falling back to its default).
 * @param {string} tag
 */
function hasIntlData(tag) {
  try { return Intl.NumberFormat.supportedLocalesOf([tag]).length > 0; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------------------------
// Lists for the language picker

const NAME_COLLATOR = new Intl.Collator('en', { sensitivity: 'base' });
/** @type {readonly Lang[]} */
const BY_NAME = Object.freeze([...LANGUAGES].sort((a, b) => NAME_COLLATOR.compare(a.name, b.name) || (a.code < b.code ? -1 : 1)));

/**
 * The languages in picker order: India's scheduled languages, then everything else, each sorted by English name.
 * @returns {{indian: Lang[], other: Lang[]}}  fresh arrays on every call
 */
export function byGroup() {
  return {
    indian: BY_NAME.filter((lang) => lang.group === 'indian'),
    other: BY_NAME.filter((lang) => lang.group !== 'indian'),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Search

/**
 * Combining marks that are "accents" for search: typing without them must still match. Only marks that decorate a
 * base letter are listed — never the vowel signs of Indic scripts, which are letters in their own right.
 */
const ACCENT_MARKS = new RegExp(
  '[' +
    '\\u0300-\\u036f' +              // Latin, Greek, Cyrillic diacritics (after NFKD)
    '\\u0591-\\u05c7' +              // Hebrew points and cantillation
    '\\u0640\\u064b-\\u065f\\u0670' + // Arabic tatweel, harakat, superscript alef
  ']',
  'g',
);

/** Latin letters that do not decompose under NFKD, and the plain letters people type instead. */
const PLAIN_LETTERS = new Map(Object.entries({
  ø: 'o', đ: 'd', ð: 'd', ł: 'l', ħ: 'h', ŧ: 't', ı: 'i', ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th', ɣ: 'gh', ʋ: 'v', ɔ: 'o', ɛ: 'e', ŋ: 'ng',
}));

/** Apostrophe-like characters inside names (N’Ko, Qʼeqchiʼ, Oʻzbekcha, बर’): dropped so 'nko' finds N’Ko. */
const APOSTROPHES = /['’‘ʼʻʽ`´]/g;

/**
 * Reduce text to what a search compares: no case, no accents, punctuation as single spaces.
 * @param {string} text
 * @returns {string}
 */
export function foldForSearch(text) {
  const bare = String(text).normalize('NFKD').replace(ACCENT_MARKS, '').toLowerCase().replace(APOSTROPHES, '');
  let folded = '';
  for (const char of bare) folded += PLAIN_LETTERS.get(char) ?? char;
  return folded.normalize('NFC').replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
}

/** @param {string[]} names  @returns {string[]} */
const foldAll = (names) => names.map(foldForSearch).filter(Boolean);

/** Folded English name and autonym of every language (same order as BY_NAME). */
const NAME_TERMS = BY_NAME.map((lang) => foldAll([lang.name, lang.autonym]));
/** Folded other names of every language (same order as BY_NAME). */
const ALIAS_TERMS = BY_NAME.map((lang) => foldAll((SEARCH_ALIASES[lang.code] || '').split(';')));

/**
 * uiLocale → folded localized name of every language (same order as BY_NAME; '' when ICU has none).
 * @type {Map<string, string[]>}
 */
const LOCALIZED_TERMS = new Map();

/** @param {string} uiLocale  @returns {string[]} */
function localizedTerms(uiLocale) {
  let terms = LOCALIZED_TERMS.get(uiLocale);
  if (!terms) {
    /** @type {Intl.DisplayNames|null} */
    let names = null;
    try { names = new Intl.DisplayNames(uiLocale, { type: 'language', fallback: 'none' }); } catch { /* unknown locale: no localized names */ }
    terms = BY_NAME.map((lang) => {
      try { return foldForSearch(names?.of(lang.code) || ''); } catch { return ''; }
    });
    LOCALIZED_TERMS.set(uiLocale, terms);
  }
  return terms;
}

/** Kinds of match, best first. Even numbers: the match is in a name; the odd number after it: in an alias. */
const RANK = { exact: 0, prefix: 2, wordPrefix: 4, inside: 6, none: 8 };

/** How well a folded name matches the folded query. @param {string} term  @param {string} query */
function rankTerm(term, query) {
  if (term === query) return RANK.exact;
  if (term.startsWith(query)) return RANK.prefix;
  const at = term.indexOf(query);
  if (at < 0) return RANK.none;
  return term[at - 1] === ' ' ? RANK.wordPrefix : RANK.inside;
}

/** Best rank of the query over some names. @param {string[]} terms  @param {string} query */
function bestRank(terms, query) {
  return terms.reduce((best, term) => Math.min(best, rankTerm(term, query)), RANK.none);
}

/**
 * Languages matching what the user typed in the picker. Compares, without case or accents, with the English name,
 * the autonym, the name in the UI language (Intl.DisplayNames), other known names ('Farsi', 'Oriya', 'Mandarin')
 * and the code ('hi', 'zh-CN', 'iw'). Best matches first: exact, then names starting with the query, then names
 * with a word starting with it, then names containing it; at each step a match in a name comes before a match in
 * one of the other known names, and ties are in English-name order.
 * @param {string} query
 * @param {string} [uiLocale]  BCP-47 locale of the interface, for localized names (default 'en')
 * @returns {Lang[]}  every language (by English name) for an empty query
 */
export function searchLanguages(query, uiLocale = 'en') {
  const wanted = foldForSearch(typeof query === 'string' ? query : '');
  if (!wanted) return [...BY_NAME];
  const localized = localizedTerms(uiLocale);
  const byCode = resolveCode(String(query));

  /** @type {{lang: Lang, rank: number, order: number}[]} */
  const matches = [];
  BY_NAME.forEach((lang, order) => {
    const rank = Math.min(
      lang === byCode ? RANK.exact : RANK.none,
      bestRank(NAME_TERMS[order], wanted),
      localized[order] ? rankTerm(localized[order], wanted) : RANK.none,
      bestRank(ALIAS_TERMS[order], wanted) + 1,
    );
    if (rank < RANK.none) matches.push({ lang, rank, order });
  });
  return matches.sort((a, b) => a.rank - b.rank || a.order - b.order).map((match) => match.lang);
}

/**
 * A query that is a language code: only code-shaped input counts ('hi', 'zh-CN', 'pt_BR'), so that a word such
 * as 'in' is still matched as text as well.
 * @param {string} query
 * @returns {Lang|null}
 */
function resolveCode(query) {
  return /^\s*[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*\s*$/.test(query) ? resolveLang(query) : null;
}
