/**
 * Terminology control for live translation: the words a user has decided on — product names that must stay as they
 * are, jargon with one approved rendering — come out of any engine exactly as decided.
 *
 *   protect()      swaps every glossary term in the source for a placeholder the engine carries through untouched
 *   restore()      puts the approved target (or the original words) back, however the engine bent the placeholder
 *   verify()       says, for any engine, which terms made it into the translation and which did not
 *   promptBlock()  the same glossary as instructions for LLM translators, which need no placeholders
 *   parseCsv() / toCsv()   interchange with spreadsheets and other translation tools
 *
 * Pure module: no DOM, no network, no ambient locale; runs in browsers and under Node 22.
 */

import { scriptOf } from './detect.js';

/**
 * @typedef {Object} Term
 * @property {string} id
 * @property {string} source            the term as it is said in the source language
 * @property {string|null} target       its required rendering; null = do not translate (keep the source form)
 * @property {string} [srcLang]         applies only when translating from this language (unset = any)
 * @property {string} [tgtLang]         applies only when translating into this language (unset = any)
 * @property {boolean} [caseSensitive]  match the source in exactly this case (default: case does not matter)
 * @property {string} [note]
 */

/**
 * @typedef {{term: Term, found: string}} TermHit   found = the source text that matched the term
 */

/**
 * One placeholder handed to the engine. Occurrences that will be restored to the same text share one slot, so the
 * engine sees one entity where the speaker named one thing twice.
 * @typedef {Object} Slot
 * @property {string} placeholder   what stands in the protected text, e.g. 'ZXQ0ZXQ'
 * @property {Term} term
 * @property {string} found         the source text it replaced (as first found)
 * @property {number} index         the number inside the placeholder; slots[i].index === i
 * @property {number} count         how many occurrences in the source it stands for
 */

/**
 * @typedef {Object} PairOptions
 * @property {string} [srcLang]   language of the text being translated ('auto' or unset = unknown)
 * @property {string} [tgtLang]   language it is translated into
 */

// ---------------------------------------------------------------------------------------------
// Placeholders
//
// The format was chosen by measurement, not by taste.
//
// 2027-01-01 · https://translate.googleapis.com/translate_a/single?client=gtx&dt=t · 95 requests in all
//
// A. Eighteen candidates, en → hi ta bn ja zh-CN ar ru de es, fifteen sentences each: placeholder first, in the
//    middle and last; one, two, three and five per sentence; possessive, list, quoted, beside numbers, two in a
//    row, the same one twice, unpunctuated speech, hyphenated compounds.
//    intact  = placeholders that came back character for character, out of 288
//    as name = languages (of 9) in which "… sends the report to B through C" still meant "via C". An engine that
//              takes the placeholder for a number writes "until C": the placeholder survives, the sentence does not.
//
//      format      intact  as name  what went wrong
//      ZXQ0ZXQ      288      9      nothing
//      T0TQX        288      9      nothing
//      @@0@@        288      9      nothing here, but "@@" is the subword joiner of Marian/OPUS-MT pipelines
//      ZXQAZXQ      287      9      ta: ZXQBZXQ came back as ZXQAZXQ, another valid slot; nothing could detect it
//      zxq0.io      286      9      hi: "Zxq0.io" (sentence case); ja: second mention dropped
//      ZXQ-0-ZXQ    282      9      ja: "ZXQ-0～ZXQ", the hyphen read as a range, six times
//      #ZXQ0        288      8      ru: until
//      [[0]]        288      8      de: until
//      %1$s         288      8      ru: until; ar bn: "change it later in %1$s" became "within %1$s"
//      §0§          288      8      ru: until
//      8880888      288      8      ja: until; ta bn ar ru: "the number 8880888"
//      ⟦0⟧          288      7      ru de: until; ta: "connect A to B" became "from A to B"
//      <x0/>        288      7      ru de: until
//      #0#          288      7      ru de: until
//      [0]          288      7      ta de: until; ru: U+200B inserted after "[1]"
//      __0__        288      6      ta ru de: until; ta: "from A to B"
//      {{0}}        288      5      hi ta ru de: until
//      {0}          288      3      hi ta zh-CN ar ru de: until
//
//    So today's engine keeps almost anything intact; what separates the formats is whether the sentence around
//    them is still translated correctly. Only tokens that read as a name pass both columns, and of those ZXQ0ZXQ
//    carries its number in digits (letters were swapped), in capitals (lower case was re-cased), without
//    punctuation (a hyphen became a range) and between two sentinels (either one lost can be made up for).
//
// B. ZXQ<n>ZXQ alone, every placeholder intact:
//      en → fa ur mr ne gu pa te kn ml th ko my km, the same fifteen sentences           416 / 416
//      hi→en hi→ta ta→hi bn→en ja→en zh-CN→en ar→en ru→en de→en es→en ja→zh-CN             99 / 99
//      en → the nine languages of A: indices 25, 99 and 137, eight in one sentence,
//        a placeholder alone, before "/", ":", "!" and inside brackets                    180 / 180
//      QXZ<n>QXZ, the fallback when a text already contains "ZXQ", same as A             288 / 288
//      2027-01-02, 5 more requests: the source's own clitics and endings written onto the placeholder, as
//        protect() leaves them ("الZXQ0ZXQ", "بالZXQ1ZXQ", "בZXQ0ZXQ", "ZXQ0ZXQக்கு", "ZXQ0ZXQसे"),
//        ar→en ar→hi he→en ta→en hi→en; every clitic was translated as such ("in", "for", "'s")    24 / 24
//
// C. What engines did around an intact placeholder, which restore() therefore puts right:
//      ja zh-CN th km: spaces on both sides of the Latin token ("在 ZXQ0ZXQ 中") where the same sentence with a
//        native noun has none ("如何重置我的诺基亚？")                                    → SPACELESS_SCRIPTS
//      ko: the particle that suits a word ending in a vowel ("ZXQ0ZXQ를"), wrong after 삼성 → KOREAN_PARTICLES
//      ta bn ar ko ja: suffixes, particles and conjunctions glued on ("ZXQ1ZXQக்கு", "وZXQ1ZXQ", "ZXQ0ZXQ-এর")
//        → a placeholder is recognised anywhere, not only between spaces
//      ja ar (other formats): a repeated mention dropped → one slot per restored text, so nothing is "lost"
//
//    The deformations restore() accepts beyond those (spaces or invisible characters inside the placeholder, lower
//    and full-width letters, digits of any script, a lost sentinel, stuttered repeats) did not occur on this
//    endpoint for this format. They are what weaker engines do to unknown tokens, and cost nothing to accept.
// ---------------------------------------------------------------------------------------------

/** Letter triples that occur in no natural text. The first that the source text does not contain is used. */
const SENTINELS = ['ZXQ', 'QXZ', 'XZQ', 'QZX', 'ZQX', 'XQZ'];

/** What an engine may slip inside a placeholder: spaces (never a line break) and invisible format characters. */
const GAP = '[ \\t\\u00A0\\u00AD\\u2000-\\u200F\\u202F\\u205F\\u2060\\u3000\\uFEFF]*';

/** Full-width forms sit this far above their ASCII originals. */
const FULLWIDTH_OFFSET = 0xfee0;

/** @param {string} sentinel @param {number} index */
const placeholderFor = (sentinel, index) => `${sentinel}${index}${sentinel}`;

/** One sentinel letter as engines may return it: either case, ASCII or full-width. @param {string} capital */
function letterClass(capital) {
  const small = String.fromCharCode(capital.charCodeAt(0) + 32);
  const wide = (/** @type {string} */ ch) => String.fromCharCode(ch.charCodeAt(0) + FULLWIDTH_OFFSET);
  return `[${capital}${small}${wide(capital)}${wide(small)}]`;
}

/** @type {Map<string, {token: RegExp, bare: RegExp}>} */
const PATTERNS = new Map();

/**
 * How a sentinel's placeholders are recognised in engine output. `token` matches, at any position, the first of:
 *   group 1  a whole placeholder, with gaps tolerated anywhere   "zxq 12 ZXQ", "ＺＸＱ１２ＺＸＱ", "ZXQ१२ZXQ"
 *   group 2  one that lost its closing sentinel                  "ZXQ12"
 *   group 3  one that lost its opening sentinel                  "12ZXQ"
 *   no group a sentinel with no number left                      "ZXQ"
 * The one-sided forms allow no gap, so a number that merely stands next to a leftover sentinel is not swallowed.
 * A number glued to the front of a sentinel is read as group 3 unless another number follows at once ("2024ZXQ0ZXQ"
 * is 2024 and a whole placeholder); the caller gives it back to the text when no slot has that number.
 * For the same reason a sentinel that stands apart from the number before it and runs straight into another number
 * does not close a placeholder: in "ZXQ0 ZXQ1" it opens the second of two that each lost their closing sentinel.
 * @param {string} sentinel
 */
function patternsFor(sentinel) {
  let patterns = PATTERNS.get(sentinel);
  if (!patterns) {
    const letters = Array.from(sentinel, letterClass);
    const tight = letters.join('');
    const loose = letters.join(GAP);
    const number = '(\\p{Nd}+)';
    const whole = `${loose}${GAP}${number}(?:${tight}|${GAP}${loose}(?!\\p{Nd}))`;
    const opened = `${tight}${number}`;
    const closed = `${number}${tight}(?!\\p{Nd})`;
    patterns = { token: new RegExp(`${whole}|${opened}|${closed}|${tight}`, 'gu'), bare: new RegExp(tight, 'u') };
    PATTERNS.set(sentinel, patterns);
  }
  return patterns;
}

/** The sentinel of a placeholder made by protect(), or null for anything else. @param {string} placeholder */
function sentinelOf(placeholder) {
  const match = /^([A-Z]+)\d+\1$/.exec(String(placeholder));
  return match ? match[1] : null;
}

/**
 * Value of a decimal digit of any script. Unicode encodes every set of decimal digits as ten consecutive code
 * points starting at zero, so the distance to the start of the run gives the value.
 * @param {string} digit
 */
function digitValue(digit) {
  const codePoint = /** @type {number} */ (digit.codePointAt(0));
  let zero = codePoint;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return (codePoint - zero) % 10;
}

/** @param {string} digits  decimal digits of any script, e.g. '12', '१२', '１２' */
function numberOf(digits) {
  let value = 0;
  for (const digit of digits) value = value * 10 + digitValue(digit);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Which terms apply to a language pair
// ---------------------------------------------------------------------------------------------

/** Tags that say nothing about the language. */
const UNSPECIFIED_LANGS = new Set(['auto', 'und', 'mul', 'zxx', '*']);

/** @typedef {{language: string, script?: string, region?: string, likelyScript?: string}} LangParts */

/** @type {Map<string, LangParts|null>} */
const LANG_PARTS = new Map();

/**
 * @param {unknown} tag
 * @returns {LangParts|null} null when the tag names no particular language
 */
function langParts(tag) {
  const raw = typeof tag === 'string' ? tag.trim().replace(/_/g, '-') : '';
  if (!raw || UNSPECIFIED_LANGS.has(raw.toLowerCase())) return null;
  let parts = LANG_PARTS.get(raw);
  if (parts === undefined) {
    try {
      const locale = new Intl.Locale(raw);
      parts = { language: locale.language, script: locale.script, region: locale.region, likelyScript: locale.maximize().script };
    } catch {
      parts = { language: raw.split('-')[0].toLowerCase() };   // not BCP 47: compare what can be compared
    }
    LANG_PARTS.set(raw, parts);
  }
  return parts;
}

/**
 * Does a term written for `wanted` apply when the session language is `actual`?
 *  - the language must be the same ('iw' is 'he', 'cmn' is 'zh');
 *  - a bare language covers all its variants: 'zh' applies to 'zh-TW' and 'zh-Hans' alike;
 *  - otherwise the script must be the same, stated or implied: 'zh-Hans' applies to 'zh-CN', not to 'zh-TW';
 *  - regions exclude each other only when both are stated: 'pt-BR' applies to 'pt', not to 'pt-PT'.
 * A side that is unset or unknown ('auto') excludes nothing.
 * @param {string|undefined} wanted @param {string|undefined} actual
 */
function languageApplies(wanted, actual) {
  const want = langParts(wanted);
  const have = langParts(actual);
  if (!want || !have) return true;
  const bare = !want.script && !want.region;
  return want.language === have.language
    && (bare || want.likelyScript === have.likelyScript)
    && !(want.region && have.region && want.region !== have.region);
}

/**
 * @param {unknown} terms @param {PairOptions|null|undefined} opts
 * @returns {Term[]} the usable terms that apply to the pair, in their given order
 */
function applicableTerms(terms, opts) {
  if (!Array.isArray(terms)) return [];
  return terms.filter((term) => term && typeof term.source === 'string'
    && languageApplies(term.srcLang, opts?.srcLang) && languageApplies(term.tgtLang, opts?.tgtLang));
}

/** The more a term says about when it applies, the sooner it wins a tie. @param {Term} term */
const specificity = (term) => (term.caseSensitive ? 4 : 0) + (term.srcLang ? 1 : 0) + (term.tgtLang ? 1 : 0);

/** What a term must read as in the translation. @param {Term} term @param {string} found */
function renderingOf(term, found) {
  const target = typeof term.target === 'string' ? term.target.normalize('NFC').trim() : '';
  return target || found;
}

// ---------------------------------------------------------------------------------------------
// Comparison views: text as it is compared (case, spacing and invisible characters evened out), with the way back
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} View
 * @property {string} text      the text as compared
 * @property {number[]} from    from[i] = offset in the original where the character behind unit i starts, else -1
 * @property {number[]} to      to[i] = offset in the original where the character behind unit i ends, else -1
 */

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;   // ZWJ, ZWNJ, zero-width space, soft hyphen, bidi marks, variation selectors
const WHITE_SPACE = /\s/u;

/**
 * Marks that writers add or leave out at will without changing the word: Arabic vowel signs and the tatweel that
 * stretches a word, Hebrew points and accents.
 */
const OPTIONAL_MARK = /[\u0640\u064B-\u0652\u0670\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]/u;

/** Does this character take no part in a comparison? @param {string} char  one code point */
const uncompared = (char) => IGNORABLE.test(char) || OPTIONAL_MARK.test(char);

/** Where lower-casing alone is not a language-neutral fold: final sigma, sharp s, the dotted and dotless i. */
const FOLD_EXCEPTIONS = new Map([['ς', 'σ'], ['ß', 'ss'], ['i\u0307', 'i'], ['ı', 'i']]);
const DOT_ABOVE = '\u0307';

/** @param {string} char  one code point */
function foldChar(char) {
  const lower = char.toLowerCase();
  return FOLD_EXCEPTIONS.get(lower) ?? lower;
}

/**
 * @param {string} text  NFC
 * @param {boolean} fold  even out case as well
 * @returns {View}
 */
function makeView(text, fold) {
  let out = '';
  /** @type {number[]} */ const from = [];
  /** @type {number[]} */ const to = [];
  let offset = 0;
  let inSpace = false;
  for (const char of text) {
    const next = offset + char.length;
    if (uncompared(char) || (fold && char === DOT_ABOVE && out.endsWith('i'))) {
      // invisible, optional, or the dot that a lower-cased İ carries: takes no part in the comparison
    } else if (WHITE_SPACE.test(char)) {
      if (inSpace) to[to.length - 1] = next;                 // a run of white space compares as one space
      else { out += ' '; from.push(offset); to.push(next); inSpace = true; }
    } else {
      const piece = fold ? foldChar(char) : char;
      for (let i = 0; i < piece.length; i += 1) {
        from.push(i === 0 ? offset : -1);
        to.push(i === piece.length - 1 ? next : -1);
      }
      out += piece;
      inSpace = false;
    }
    offset = next;
  }
  return { text: out, from, to };
}

/** A string as it is compared. @param {string} value @param {boolean} fold */
const comparable = (value, fold) => makeView(String(value).normalize('NFC'), fold).text.trim();

/**
 * The two views of one text, each built when first asked for.
 * @param {string} text  NFC
 * @returns {(fold: boolean) => View}
 */
function viewsOf(text) {
  /** @type {{[key: string]: View}} */
  const built = {};
  return (fold) => (built[String(fold)] ??= makeView(text, fold));
}

// ---------------------------------------------------------------------------------------------
// Word boundaries: a term is a word (or several), never a piece of one
// ---------------------------------------------------------------------------------------------

/**
 * Scripts written without spaces between words. Their words are found by dictionary, which knows no brand names
 * and no new coinages, so a term in these scripts may begin and end anywhere between two characters.
 */
const UNSEGMENTED = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

/**
 * Where an apostrophe inside a word does separate a term from what is attached to it. Word segmentation keeps
 * "Acme's", "l'API" and "Nokia'nın" whole; these are the attachments that are safe to look through.
 */
const POSSESSIVE = /^['’]s$/iu;                                   // Acme's
const NAME_SUFFIX = /^['’]\p{L}+$/u;                              // Nokia'nın (tr), Macroni → Macron'i (et)
const NAME_SUFFIX_LANGS = new Set(['tr', 'az', 'et', 'fi', 'pl']);
const ELISION = /^(?:l|d|qu|un|jusqu|lorsqu|puisqu|all|dall|dell|nell|sull|coll|quell|quest|bell|sant)['’]$/iu;   // l'API, dell'API

/**
 * Small words written onto the front of the next word, by language. What stands between the start of the word and
 * the term must be one of these, whole.
 *   ar  و ف (and, so), ب ل ك (by, for, like) and the article ال, alone or stacked: والخادم، بالخادم، للخادم
 *   he  ו ה ב ל מ ש כ (and, the, in, to, from, that, like), one or two of them: בענן, והענן
 */
const PROCLITICS = new Map([
  ['ar', /^[وف]?(?:[بك]?ال|لل|[بلك])?$/u],
  ['he', /^[ושהבלמכ]{1,2}$/u],
]);

/** Written in capitals only: IA, ONU. Such a term is not the small word that spells the same: "je l'ai". */
const isAcronym = (/** @type {string} */ value) => /\p{Lu}/u.test(value) && !/\p{Ll}/u.test(value);

/** @type {Map<string, Intl.Segmenter>} */
const WORD_SEGMENTERS = new Map();
/** @type {Intl.Segmenter|undefined} */
let graphemeSegmenter;

/** @param {string|undefined} lang */
function wordSegmenter(lang) {
  let locale = 'und';
  try {
    if (langParts(lang)) locale = Intl.getCanonicalLocales(String(lang).trim().replace(/_/g, '-'))[0];
  } catch { /* not a language tag: segment by the language-neutral rules */ }
  let segmenter = WORD_SEGMENTERS.get(locale);
  if (!segmenter) WORD_SEGMENTERS.set(locale, (segmenter = new Intl.Segmenter(locale, { granularity: 'word' })));
  return segmenter;
}

/**
 * @typedef {Object} Boundaries
 * @property {(offset: number) => boolean} isWord       a word starts or ends here
 * @property {(offset: number) => boolean} isGrapheme   a user-perceived character starts or ends here
 * @property {(offset: number) => number} wordStart     start of the word that contains this offset
 * @property {(offset: number) => number} wordEnd       end of the word that contains this offset
 */

/**
 * @param {string} text @param {string|undefined} lang
 * @returns {Boundaries}
 */
function boundariesOf(text, lang) {
  const mark = (/** @type {Intl.Segmenter} */ segmenter) => {
    const flags = new Uint8Array(text.length + 1);
    for (const { index } of segmenter.segment(text)) flags[index] = 1;
    flags[text.length] = 1;
    return flags;
  };
  const words = mark(wordSegmenter(lang));
  /** @type {Uint8Array|undefined} */
  let graphemes;
  return {
    isWord: (offset) => words[offset] === 1,
    isGrapheme: (offset) => {
      graphemes ??= mark(graphemeSegmenter ??= new Intl.Segmenter('und', { granularity: 'grapheme' }));
      return graphemes[offset] === 1;
    },
    wordStart: (offset) => { let at = offset; while (at > 0 && !words[at]) at -= 1; return at; },
    wordEnd: (offset) => { let at = offset; while (at < text.length && !words[at]) at += 1; return at; },
  };
}

const firstChar = (/** @type {string} */ value) => (value ? String.fromCodePoint(/** @type {number} */ (value.codePointAt(0))) : '');
const lastChar = (/** @type {string} */ value) => /.$/su.exec(value)?.[0] ?? '';

// ---------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} Match
 * @property {number} start   UTF-16 offset in the NFC text
 * @property {number} end
 * @property {Term} term
 * @property {string} found   the text between start and end
 * @property {number} order   position of the term in the list (earlier wins a tie)
 */

/**
 * @typedef {Object} Scan
 * @property {string} text
 * @property {Boundaries} bounds
 * @property {string} lang   primary language subtag of the text, '' when unknown
 */

/** The code point that starts at this offset, '' at the end of the text. @param {string} text @param {number} offset */
const charAfter = (text, offset) => firstChar(text.slice(offset, offset + 2));

/** The code point that ends at this offset, '' at the start of the text. @param {string} text @param {number} offset */
const charBefore = (text, offset) => lastChar(text.slice(Math.max(0, offset - 2), offset));

/**
 * Are these two characters of different scripts? Where the script changes inside a word, a name of one language
 * carries an ending of another: "WhatsAppல்", "UPIसे". Digits, punctuation and marks of no one script change nothing.
 * @param {string} a @param {string} b  one code point each
 */
function changesScript(a, b) {
  const [one, other] = [scriptOf(a), scriptOf(b)];
  return one !== 'Zyyy' && other !== 'Zyyy' && one !== other;
}

/**
 * May a match begin or end at this offset?
 * @param {Scan} scan @param {number} offset
 * @param {string} inside   the character of the match that sits at the edge
 * @param {string} outside  the character of the text on the other side of it
 */
function edgeIsFree(scan, offset, inside, outside) {
  if (scan.bounds.isWord(offset)) return true;
  return scan.bounds.isGrapheme(offset) && (UNSEGMENTED.test(inside) || changesScript(inside, outside));
}

/** @param {Scan} scan @param {Match} match */
function startsAtWord(scan, match) {
  if (edgeIsFree(scan, match.start, firstChar(match.found), charBefore(scan.text, match.start))) return true;
  const before = comparable(scan.text.slice(scan.bounds.wordStart(match.start), match.start), false);
  if (!before || PROCLITICS.get(scan.lang)?.test(before)) return true;   // nothing visible before it, or a small word
  if (!ELISION.test(before)) return false;
  const source = comparable(match.term.source, false);
  return !isAcronym(source) || comparable(match.found, false) === source;
}

/** @param {Scan} scan @param {Match} match */
function endsAtWord(scan, match) {
  let end = match.end;                                       // a direction mark after the term still belongs to its word
  while (end < scan.text.length && IGNORABLE.test(scan.text[end])) end += 1;
  if (edgeIsFree(scan, end, lastChar(match.found), charAfter(scan.text, end))) return true;
  const after = scan.text.slice(match.end, scan.bounds.wordEnd(match.end));
  return POSSESSIVE.test(after) || (NAME_SUFFIX_LANGS.has(scan.lang) && NAME_SUFFIX.test(after));
}

/**
 * The end of a match, moved past what the comparison left out but belongs to its last character: the variation
 * selector of an emoji, a joiner, vowel signs. (A direction mark is a character of its own and stays outside.)
 * @param {Scan} scan @param {number} end
 */
function withAttachments(scan, end) {
  let char = charAfter(scan.text, end);
  while (char && uncompared(char) && !scan.bounds.isGrapheme(end)) {
    end += char.length;
    char = charAfter(scan.text, end);
  }
  return end;
}

/**
 * Longest match wins; among equals the earlier one, then the more specific term, then the earlier term.
 * @param {Match[]} candidates @param {number} length  of the text
 * @returns {Match[]} non-overlapping, in text order
 */
function keepLongest(candidates, length) {
  candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start
    || specificity(b.term) - specificity(a.term) || a.order - b.order);
  const taken = new Uint8Array(length);
  const kept = [];
  for (const candidate of candidates) {
    if (taken.subarray(candidate.start, candidate.end).some(Boolean)) continue;
    taken.fill(1, candidate.start, candidate.end);
    kept.push(candidate);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/**
 * Every place a term occurs in the text as a word of its own.
 * @param {string} text  NFC
 * @param {Term[]} terms  already filtered for the language pair
 * @param {string|undefined} srcLang
 * @returns {Match[]} non-overlapping, in text order
 */
function findMatches(text, terms, srcLang) {
  if (!text || !terms.length) return [];
  /** @type {Scan} */
  const scan = { text, bounds: boundariesOf(text, srcLang), lang: langParts(srcLang)?.language ?? '' };
  const view = viewsOf(text);
  /** @type {Match[]} */
  const candidates = [];
  terms.forEach((term, order) => {
    const fold = !term.caseSensitive;
    const needle = comparable(term.source, fold);
    if (!needle) return;
    const { text: hay, from, to } = view(fold);
    for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
      const start = from[at];
      const last = to[at + needle.length - 1];
      if (start < 0 || last < 0) continue;                   // would cut a character in two
      const end = withAttachments(scan, last);
      const match = { start, end, term, found: text.slice(start, end), order };
      if (startsAtWord(scan, match) && endsAtWord(scan, match)) candidates.push(match);
    }
  });
  return keepLongest(candidates, text.length);
}

// ---------------------------------------------------------------------------------------------
// protect
// ---------------------------------------------------------------------------------------------

/**
 * Replace every glossary term in a source text by a placeholder that machine-translation engines carry through.
 *
 * Matching is on NFC text, ignores case unless `term.caseSensitive`, treats any run of white space as one space and
 * ignores invisible characters. A term matches whole words only (Intl.Segmenter for `opts.srcLang`): "app" is not
 * found in "apple", nor "भाषा" in "भाषाओं". Three refinements:
 *  - in scripts written without spaces (Han, Kana, Thai, Lao, Khmer, Myanmar) a term may sit anywhere;
 *  - an apostrophe separates a term from a possessive ("Acme's"), an elided article ("l'API", "dell'API") and,
 *    in Turkish, Azerbaijani, Estonian, Finnish and Polish, a suffix on a name ("Nokia'nın");
 *  - a change of script separates a term from an ending in another script ("WhatsAppல்", "UPIसे");
 *  - in Arabic and Hebrew the conjunctions, prepositions and article written onto a word do not hide it
 *    ("والخادم", "בענן"), and optional vowel signs are not compared;
 *  - inflected forms without such a mark ("APIs", "சென்னையில்", "삼성을") are different words and do not match.
 * Where matches overlap the longest wins. Terms scoped to another language pair are ignored; an unset or unknown
 * language on either side excludes nothing.
 *
 * Occurrences that restore to the same text share one placeholder, so `slots` may be shorter than the number of
 * occurrences; `slot.count` says how many each stands for. The placeholder letters are chosen so that the text
 * does not already contain them; a text that contains every choice is returned unprotected, with no slots.
 *
 * @param {string} text
 * @param {Term[]} terms
 * @param {PairOptions} [opts]
 * @returns {{text: string, slots: Slot[]}} the protected text (NFC) and what restore() needs to undo it
 */
export function protect(text, terms, opts) {
  const source = String(text ?? '').normalize('NFC');
  const matches = findMatches(source, applicableTerms(terms, opts), opts?.srcLang);
  const sentinel = SENTINELS.find((candidate) => !patternsFor(candidate).bare.test(source));
  if (!matches.length || !sentinel) return { text: source, slots: [] };

  /** @type {Slot[]} */
  const slots = [];
  /** @type {Map<string, Slot>} */
  const slotByRendering = new Map();
  let out = '';
  let at = 0;
  for (const match of matches) {
    const key = `${match.order}\u0000${renderingOf(match.term, match.found)}`;
    let slot = slotByRendering.get(key);
    if (slot) slot.count += 1;
    else {
      slot = { placeholder: placeholderFor(sentinel, slots.length), term: match.term, found: match.found, index: slots.length, count: 1 };
      slots.push(slot);
      slotByRendering.set(key, slot);
    }
    out += source.slice(at, match.start) + slot.placeholder;
    at = match.end;
  }
  return { text: out + source.slice(at), slots };
}

// ---------------------------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------------------------

/**
 * Scripts that put no space between words. Engines set a Latin placeholder off with spaces; once a term of the
 * same script takes its place those spaces are wrong. (Myanmar is left alone: its spaces separate phrases.)
 */
const SPACELESS_SCRIPTS = [/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/u, /\p{scx=Thai}/u, /\p{scx=Lao}/u, /\p{scx=Khmer}/u];

/** Do both characters belong to one script that is written without spaces? @param {string} a @param {string} b */
const spaceless = (a, b) => SPACELESS_SCRIPTS.some((script) => script.test(a) && script.test(b));

/**
 * Korean particles that take one form after a consonant and another after a vowel. An engine picks the form for the
 * placeholder it sees, not for the word that will stand there.
 *   after  = what may follow the particle before the word ends
 *   rieul  = a final ㄹ counts as a vowel (으로 / 로 only)
 *   hedges = both forms at once, which engines write when they cannot tell
 */
const KOREAN_PARTICLES = [
  { consonant: '으로', vowel: '로', after: '(?:서|써|부터|는|도|만)?', rieul: true, hedges: ['(으)로'] },
  { consonant: '은', vowel: '는', after: '', rieul: false, hedges: ['은(는)', '는(은)'] },
  { consonant: '이', vowel: '가', after: '', rieul: false, hedges: ['이(가)', '가(이)'] },
  { consonant: '을', vowel: '를', after: '', rieul: false, hedges: ['을(를)', '를(을)'] },
  { consonant: '과', vowel: '와', after: '(?:의|는|도|만)?', rieul: false, hedges: ['과(와)', '와(과)'] },
].map((particle) => {
  const forms = [...particle.hedges, particle.consonant, particle.vowel].map((form) => form.replace(/[()]/g, '\\$&'));
  return { ...particle, pattern: new RegExp(`^(?:${forms.join('|')})(?=${particle.after}(?![\\uAC00-\\uD7A3]))`, 'u') };
});

const HANGUL_FIRST = 0xac00;
const HANGUL_LAST = 0xd7a3;
const FINALS_PER_SYLLABLE = 28;
const FINAL_RIEUL = 8;

/**
 * Make the particle that follows a restored Korean word agree with how that word ends.
 * @param {string} word   the restored term
 * @param {string} after  the text that follows it
 */
function agreeKoreanParticle(word, after) {
  const last = lastChar(word).codePointAt(0) ?? 0;
  if (last < HANGUL_FIRST || last > HANGUL_LAST) return after;
  const final = (last - HANGUL_FIRST) % FINALS_PER_SYLLABLE;
  for (const particle of KOREAN_PARTICLES) {
    const match = particle.pattern.exec(after);
    if (!match) continue;
    const endsInVowel = final === 0 || (particle.rieul && final === FINAL_RIEUL);
    return (endsInVowel ? particle.vowel : particle.consonant) + after.slice(match[0].length);
  }
  return after;
}

/**
 * Fit a restored term between the text before and after it.
 * @param {string} before @param {string} term @param {string} after
 * @returns {[string, string]} the text before and after, adjusted
 */
function seat(before, term, after) {
  const left = /([^ \u00A0])[ \u00A0]+$/u.exec(before);
  if (left && spaceless(left[1], firstChar(term))) before = before.slice(0, left.index + left[1].length);
  const right = /^[ \u00A0]+([^ \u00A0])/u.exec(after);
  if (right && spaceless(lastChar(term), right[1])) after = after.slice(right[0].length - right[1].length);
  return [before, agreeKoreanParticle(term, after)];
}

/** Punctuation that closes what came before it and so takes no space in front. */
const CLOSING = /^[.,!?;:…。、，．！？；：।॥؟،؛)\]}»”’」』）】》〉]/u;

/**
 * Close the hole left by a placeholder that could not be restored, so that no doubled or stranded space remains.
 * @param {string} before @param {string} after @param {boolean} atEnd  nothing follows `after`
 * @returns {[string, string]}
 */
function closeGap(before, after, atEnd) {
  if (/^\s/u.test(after) || CLOSING.test(after) || (after === '' && atEnd)) before = before.replace(/[ \t\u00A0]+$/u, '');
  if (before === '' || before.endsWith('\n')) after = after.replace(/^[ \t\u00A0]+/u, '');
  return [before, after];
}

/**
 * A piece of engine output: plain text, a restored term, or the hole where an unusable placeholder was.
 * @typedef {{kind: 'text'|'term'|'gap', value: string, slot?: Slot}} Part
 */

/**
 * Cut engine output into text, restored terms and the holes left by unusable placeholders. Text and the other two
 * strictly alternate, starting and ending with text (possibly empty).
 * @param {string} text @param {Slot[]} slots @param {string} sentinel
 * @returns {{parts: Part[], found: Set<Slot>}}
 */
function splitAtPlaceholders(text, slots, sentinel) {
  const slotByIndex = new Map(slots.map((slot) => [slot.index, slot]));
  /** @type {Map<Slot, number>} */
  const copies = new Map();
  /** @type {Part[]} */
  const parts = [{ kind: 'text', value: '' }];
  const tail = () => parts[parts.length - 1];
  let at = 0;
  const token = new RegExp(patternsFor(sentinel).token);     // a copy: this scan moves its lastIndex
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [matched, whole, opened, closed] = match;
    const digits = whole ?? opened ?? closed;
    const slot = digits === undefined ? undefined : slotByIndex.get(numberOf(digits));
    if (!slot && closed !== undefined) {
      // A number no slot has, before a sentinel: the number is the text's own ("3310ZXQ 0 ZXQ"). Look at the
      // sentinel again, which may open a placeholder.
      token.lastIndex = match.index + closed.length;
      continue;
    }
    tail().value += text.slice(at, match.index);
    at = match.index + matched.length;
    if (!slot) {
      parts.push({ kind: 'gap', value: '' }, { kind: 'text', value: '' });
      continue;
    }
    const seen = copies.get(slot) ?? 0;
    const previous = parts[parts.length - 2];
    const stutter = previous?.kind === 'term' && previous.slot === slot && !/\S/u.test(tail().value);
    if (stutter && seen >= (slot.count > 0 ? slot.count : Infinity)) {
      tail().value = '';                                     // the engine said it once more than the speaker did
      continue;
    }
    copies.set(slot, seen + 1);
    parts.push({ kind: 'term', value: renderingOf(slot.term, slot.found), slot }, { kind: 'text', value: '' });
  }
  tail().value += text.slice(at);
  return { parts, found: new Set(copies.keys()) };
}

/**
 * Put glossary terms back into a translation that went through an engine with protect()'s placeholders.
 *
 * Each placeholder becomes its term's target, or the words originally found when the target is null. Placeholders
 * are recognised in whatever order they come back, attached to other letters, in lower case, in full-width form,
 * with spaces or invisible characters inside, with digits of any script, with one sentinel missing, and repeated.
 * A repeat directly after the same placeholder, beyond what the source contained, is an engine stutter and is
 * dropped. Around a restored term, spaces that only a Latin token needed are removed in scripts written without
 * spaces, and a Korean particle is made to agree with the word it now follows.
 *
 * Slots whose placeholder did not come back are reported in `lost`; whatever is left of a broken placeholder is
 * removed from the text.
 *
 * @param {string} text   the engine's output
 * @param {Slot[]} slots  from protect()
 * @returns {{text: string, restored: number, lost: Slot[]}} restored + lost.length === slots.length
 */
export function restore(text, slots) {
  const input = String(text ?? '');
  const list = Array.isArray(slots) ? slots.filter(Boolean) : [];
  if (!list.length) return { text: input, restored: 0, lost: [] };

  const sentinel = sentinelOf(list[0].placeholder);
  if (!sentinel) return restoreVerbatim(input, list);

  const { parts, found } = splitAtPlaceholders(input, list, sentinel);
  let out = '';
  parts.forEach((part, i) => {
    if (part.kind === 'text') { out += part.value; return; }
    const next = parts[i + 1];
    if (part.kind === 'gap') [out, next.value] = closeGap(out, next.value, i + 2 === parts.length);
    else [out, next.value] = seat(out, part.value, next.value);
    out += part.value;
  });
  return { text: out, restored: found.size, lost: list.filter((slot) => !found.has(slot)) };
}

/**
 * Slots that protect() did not make (another placeholder format): replace the placeholders as they are written.
 * @param {string} text @param {Slot[]} slots
 */
function restoreVerbatim(text, slots) {
  let out = text;
  /** @type {Slot[]} */
  const lost = [];
  for (const slot of slots) {
    const placeholder = String(slot.placeholder ?? '');
    if (!placeholder || !out.includes(placeholder)) { lost.push(slot); continue; }
    out = out.split(placeholder).join(renderingOf(slot.term, slot.found));
  }
  return { text: out, restored: slots.length - lost.length, lost };
}

// ---------------------------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------------------------

const CASED_LETTER = /\p{Cased}/u;
const SMALL_LETTER = /\p{Lowercase}/u;
const DIGIT = /\p{Nd}/u;

/**
 * Would `neighbour` be read as one word with `edge`, the character of an acronym that it touches? Letters that
 * have case run on into each other, and digits into digits; "AI" next to は, و or a hyphen stands by itself.
 * @param {string} edge @param {string} neighbour  one code point each, '' at the ends of the text
 */
const runsOn = (edge, neighbour) => (CASED_LETTER.test(edge) && CASED_LETTER.test(neighbour))
  || (DIGIT.test(edge) && DIGIT.test(neighbour));

/**
 * Does text[start, end) stand as a word of its own? An ending in small letters on capitals still does: "APIs",
 * "МИДа".
 * @param {string} text @param {number} start @param {number} end
 */
function standsAsWord(text, start, end) {
  const form = text.slice(start, end);
  const after = charAfter(text, end);
  if (runsOn(firstChar(form), charBefore(text, start))) return false;
  return !runsOn(lastChar(form), after) || (isAcronym(form) && SMALL_LETTER.test(after));
}

/** A term as its glossary entry writes it: its target, or the source of a do-not-translate term. @param {Term} term */
const writtenForm = (term) => renderingOf(term, comparable(term.source, false));

/**
 * Is a required form in the translation?
 * @param {string} text  the translation, NFC
 * @param {View} view  of that text, folded like the form
 * @param {string} form  as compared
 * @param {boolean} asWord  accept only occurrences that stand as a word
 */
function occurs(text, view, form, asWord) {
  if (!asWord) return view.text.includes(form);
  for (let at = view.text.indexOf(form); at !== -1; at = view.text.indexOf(form, at + 1)) {
    const start = view.from[at];
    const end = view.to[at + form.length - 1];
    if (start >= 0 && end >= 0 && standsAsWord(text, start, end)) return true;
  }
  return false;
}

/**
 * Check a translation against the glossary, whatever produced it. For every term that occurs in the source (same
 * matching as protect()), is its required form in the target: the term's target, or the source words themselves
 * for a do-not-translate term? The target is compared on NFC text, ignoring case unless the term is case-sensitive,
 * and anywhere in the text, because target languages attach suffixes, particles and prefixes to the term and join
 * it into compounds ("மேகக்கணியில்", "والذكاء", "Datenbankserver"). The exception is a form written in capitals
 * (AI, UPI, МИД), which must stand as a word: "said" and "occupied" contain no acronym.
 *
 * @param {string} sourceText
 * @param {string} targetText
 * @param {Term[]} terms
 * @param {PairOptions} [opts]
 * @returns {{hits: TermHit[], misses: TermHit[]}} one entry per term, in the order the terms first occur
 */
export function verify(sourceText, targetText, terms, opts) {
  const source = String(sourceText ?? '').normalize('NFC');
  const target = String(targetText ?? '').normalize('NFC');
  const targetView = viewsOf(target);
  /** @type {TermHit[]} */ const hits = [];
  /** @type {TermHit[]} */ const misses = [];
  const seen = new Set();
  for (const { term, found } of findMatches(source, applicableTerms(terms, opts), opts?.srcLang)) {
    if (seen.has(term)) continue;
    seen.add(term);
    const fold = !term.caseSensitive;
    const required = comparable(renderingOf(term, found), fold);
    const present = occurs(target, targetView(fold), required, isAcronym(writtenForm(term)));
    (present ? hits : misses).push({ term, found });
  }
  return { hits, misses };
}

// ---------------------------------------------------------------------------------------------
// promptBlock
// ---------------------------------------------------------------------------------------------

/** Read by a model, never shown to a user, and deliberately in English whatever the language pair. */
const PROMPT_HEADING = 'Glossary (mandatory). Translate each term on the left as shown on the right, adding only the endings grammar requires; "(keep unchanged)" means copy the term exactly as written.';
const PROMPT_MAX_TERMS = 100;

const oneLine = (/** @type {unknown} */ value) => String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();

/**
 * Of terms with the same source, the one matching would use: the most specific, then the earliest.
 * @param {Term[]} terms
 * @returns {Term[]} in their given order
 */
function withoutDuplicateSources(terms) {
  /** @type {Map<string, Term>} */
  const bySource = new Map();
  for (const term of terms) {
    const key = comparable(term.source, true);
    const rival = bySource.get(key);
    if (key && (!rival || specificity(term) > specificity(rival))) bySource.set(key, term);
  }
  const kept = new Set(bySource.values());
  return terms.filter((term) => kept.has(term));
}

/**
 * The glossary as an instruction block for LLM translators, which follow terminology without placeholders.
 * One line per term, "source → target" or "source (keep unchanged)", under a one-line heading, in the order given;
 * only terms that apply to the language pair, each source once, at most 100.
 *
 * @param {Term[]} terms
 * @param {PairOptions & {text?: string, max?: number}} [opts]
 *   text: list only the terms that occur in this source text (same matching as protect()), for per-sentence prompts
 *   max:  list fewer than 100
 * @returns {string} '' when no term applies
 */
export function promptBlock(terms, opts) {
  let list = applicableTerms(terms, opts);
  if (typeof opts?.text === 'string') {
    const present = new Set(findMatches(opts.text.normalize('NFC'), list, opts.srcLang).map((match) => match.term));
    list = list.filter((term) => present.has(term));
  }
  const max = Number(opts?.max);
  const limit = Number.isFinite(max) ? Math.min(PROMPT_MAX_TERMS, Math.max(0, Math.floor(max))) : PROMPT_MAX_TERMS;
  const lines = withoutDuplicateSources(list).slice(0, limit).map((term) => {
    const target = oneLine(term.target);
    return target ? `${oneLine(term.source)} → ${target}` : `${oneLine(term.source)} (keep unchanged)`;
  });
  return lines.length ? `${PROMPT_HEADING}\n${lines.join('\n')}` : '';
}

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

/** Column order of a file without a header row, and of toCsv(). */
const CSV_COLUMNS = ['source', 'target', 'srcLang', 'tgtLang', 'note', 'caseSensitive', 'id'];

/** Header cells, lower-cased and stripped to letters, and the column they name. */
const CSV_HEADER_NAMES = new Map(Object.entries({
  source: 'source', term: 'source', src: 'source', sourceterm: 'source',
  target: 'target', translation: 'target', tgt: 'target', targetterm: 'target',
  srclang: 'srcLang', sourcelang: 'srcLang', sourcelanguage: 'srcLang', from: 'srcLang',
  tgtlang: 'tgtLang', targetlang: 'tgtLang', targetlanguage: 'tgtLang', to: 'tgtLang',
  note: 'note', notes: 'note', comment: 'note', comments: 'note', description: 'note',
  casesensitive: 'caseSensitive', matchcase: 'caseSensitive', case: 'caseSensitive',
  id: 'id',
}));

const CSV_TRUE = /^(?:true|yes|y|1)$/iu;

/** Separators a glossary file may use. Among equals the earlier wins. */
const CSV_DELIMITERS = ['\t', ',', ';'];

/** How much of a file is looked at to tell its separator. */
const CSV_SNIFF_CHARS = 16384;

/**
 * The separator of a delimited file: the one that splits the most of its first records in two or more fields.
 * A tab-separated file may have commas in every term, and the semicolon files that spreadsheets write in many
 * locales may have commas in some; counting split records tells them apart where counting characters does not.
 * @param {string} text
 */
function detectDelimiter(text) {
  const sample = text.slice(0, CSV_SNIFF_CHARS);
  let best = ',';
  let mostSplit = 0;
  for (const delimiter of CSV_DELIMITERS) {
    const split = parseDelimited(sample, delimiter).filter((row) => row.length > 1).length;
    if (split > mostSplit) { best = delimiter; mostSplit = split; }
  }
  return best;
}

/**
 * A quoted field (RFC 4180): everything up to the closing quote, with doubled quotes standing for one.
 * @param {string} text @param {number} start  offset of the opening quote
 * @param {string} delimiter
 * @returns {{value: string, end: number}|null} the field and the offset of what ends it (delimiter, line end or end
 *   of text), or null when the quote does not open a field that is properly closed
 */
function readQuoted(text, start, delimiter) {
  let value = '';
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] !== '"') { value += text[i]; continue; }
    if (text[i + 1] === '"') { value += '"'; i += 1; continue; }
    let end = i + 1;
    while (text[end] === ' ') end += 1;
    const closes = end >= text.length || text[end] === delimiter || text[end] === '\n' || text[end] === '\r';
    return closes ? { value, end } : null;
  }
  return null;
}

/**
 * Records and fields of delimited text. Fields may be quoted as in RFC 4180 and then contain the delimiter, line
 * breaks and doubled quotes. Lenient where files in the wild are: any line ending, and a quote that does not open
 * a properly closed field is an ordinary character (`5" screen`, `"smart" mode`).
 * @param {string} text @param {string} delimiter
 * @returns {string[][]}
 */
function parseDelimited(text, delimiter) {
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = '';
  const endRow = () => { row.push(field); rows.push(row); row = []; field = ''; };
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const quoted = char === '"' && field.trim() === '' ? readQuoted(text, i, delimiter) : null;
    if (quoted) { field = quoted.value; i = quoted.end; continue; }
    if (char === delimiter) { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') { if (char === '\r' && text[i + 1] === '\n') i += 1; endRow(); }
    else field += char;
    i += 1;
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

/**
 * The columns a header row names, or null when the row is not a header: every cell must name a column, no column
 * twice, and one of them the source. (So the glossary entry `source,source` is an entry.)
 * @param {string[]} row  trimmed cells
 * @returns {(string|undefined)[]|null}
 */
function headerColumns(row) {
  const columns = row.map((cell) => CSV_HEADER_NAMES.get(cell.toLowerCase().replace(/[^a-z]/g, '')));
  const named = columns.filter(Boolean);
  const isHeader = named.includes('source') && new Set(named).size === named.length
    && row.every((cell, i) => !cell || columns[i]);
  return isHeader ? columns : null;
}

/** A language tag in its canonical spelling ('EN-us' → 'en-US'); anything else as written. @param {string} tag */
function cleanLang(tag) {
  try { return Intl.getCanonicalLocales(tag.replace(/_/g, '-'))[0]; } catch { return tag; }
}

/**
 * An id that is the same wherever the same term is imported: FNV-1a (64-bit) of source and languages.
 * @param {string} source @param {string} [srcLang] @param {string} [tgtLang]
 */
function stableId(source, srcLang, tgtLang) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode([source, srcLang ?? '', tgtLang ?? ''].join('\u001f'))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return `t_${hash.toString(16).padStart(16, '0')}`;
}

/**
 * Read a glossary from CSV or TSV text.
 *
 * Columns are `source,target,srcLang,tgtLang,note` (then optionally `caseSensitive,id`). A header row is detected
 * and may put the columns in any order; without one they are taken in the order above. Comma, tab and semicolon
 * separators are recognised, RFC 4180 quoting is honoured, a UTF-8 byte-order mark is dropped, empty lines and rows
 * without a source are skipped, and values are trimmed and normalised to NFC. An empty target means do-not-translate.
 * A term without an id gets a stable one derived from its source and languages; when an id repeats, the later row
 * replaces the earlier.
 *
 * @param {string} text
 * @returns {Term[]}
 */
export function parseCsv(text) {
  const body = String(text ?? '').replace(/^\uFEFF/u, '');
  const rows = parseDelimited(body, detectDelimiter(body))
    .map((row) => row.map((cell) => cell.normalize('NFC').trim()))
    .filter((row) => row.some(Boolean));
  if (!rows.length) return [];

  const columns = headerColumns(rows[0]);

  /** @type {Map<string, Term>} */
  const byId = new Map();
  for (const row of columns ? rows.slice(1) : rows) {
    /** @type {{[column: string]: string}} */
    const cell = {};
    (columns ?? CSV_COLUMNS).forEach((column, i) => { if (column) cell[column] = row[i] ?? ''; });
    if (!cell.source) continue;
    const srcLang = cell.srcLang ? cleanLang(cell.srcLang) : undefined;
    const tgtLang = cell.tgtLang ? cleanLang(cell.tgtLang) : undefined;
    /** @type {Term} */
    const term = { id: cell.id || stableId(cell.source, srcLang, tgtLang), source: cell.source, target: cell.target || null };
    if (srcLang) term.srcLang = srcLang;
    if (tgtLang) term.tgtLang = tgtLang;
    if (CSV_TRUE.test(cell.caseSensitive ?? '')) term.caseSensitive = true;
    if (cell.note) term.note = cell.note;
    byId.set(term.id, term);
  }
  return [...byId.values()];
}

/** @param {unknown} value */
function csvField(value) {
  const field = value == null ? '' : String(value);
  return /[",;\t\r\n]/u.test(field) || field !== field.trim() ? `"${field.replace(/"/g, '""')}"` : field;
}

/**
 * Write a glossary as RFC 4180 CSV (comma-separated, CRLF line ends, header row) that parseCsv() reads back to the
 * same terms. A do-not-translate term has an empty target.
 *
 * @param {Term[]} terms
 * @param {{bom?: boolean}} [opts]  bom: start with a UTF-8 byte-order mark, which spreadsheet applications need in
 *   order to read non-Latin text correctly
 * @returns {string}
 */
export function toCsv(terms, opts) {
  const rows = [CSV_COLUMNS, ...(Array.isArray(terms) ? terms : []).filter(Boolean).map((term) => [
    term.source, term.target, term.srcLang, term.tgtLang, term.note, term.caseSensitive ? 'true' : '', term.id,
  ])];
  return (opts?.bom ? '\uFEFF' : '') + rows.map((row) => `${row.map(csvField).join(',')}\r\n`).join('');
}
