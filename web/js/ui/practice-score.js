/**
 * Scoring for the pronunciation coach ("Say it yourself"): how much of a phrase did the speech recogniser hear?
 *
 * Pure module (no DOM, no network, runs under Node). Nothing here judges an accent — a recogniser only reports words —
 * so the score answers one honest question: would a listener's phone have understood the phrase?
 *
 * Unicode rules: NFKC + locale case folding, punctuation and symbols removed, combining marks KEPT (a Devanagari
 * matra or an Arabic shadda is part of the word). Words come from Intl.Segmenter; scripts written without spaces
 * (Han, kana, Thai, Lao, Khmer, Myanmar) are aligned grapheme by grapheme, so a recogniser that cuts words
 * differently from the phrase does not cost points.
 */

/** Score bands, best first: the lowest score (0–100) that still belongs to the band. */
export const BANDS = Object.freeze({ great: 90, good: 70, close: 40 });

/** Scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORDLIKE = /[\p{L}\p{N}]/u;
const STRIP = /[\p{P}\p{S}\p{Cf}]/gu;   // punctuation, symbols, invisible format characters (ZWJ/ZWNJ, bidi marks)
const SPACE = /\s+/gu;

/** @type {Map<string, any>} */
const segmenters = new Map();

/** @param {string} lang @param {'word'|'grapheme'} granularity */
function segmenter(lang, granularity) {
  const Segmenter = /** @type {any} */ (Intl).Segmenter;
  if (!Segmenter) return null;
  const key = `${lang}|${granularity}`;
  if (!segmenters.has(key)) {
    let made;
    try { made = new Segmenter(lang || undefined, { granularity }); } catch { made = new Segmenter(undefined, { granularity }); }
    segmenters.set(key, made);
  }
  return segmenters.get(key);
}

/** @param {string} text @param {string} [lang] @returns {string[]} user-perceived characters */
export function graphemes(text, lang = '') {
  const seg = segmenter(lang, 'grapheme');
  if (!seg) return Array.from(text);
  return Array.from(seg.segment(text), (part) => /** @type {any} */ (part).segment);
}

/** @param {string} text @param {string} lang */
function fold(text, lang) {
  try { return text.toLocaleLowerCase(lang || undefined); } catch { return text.toLowerCase(); }
}

/**
 * What two spellings of the same spoken words have in common: NFKC, lower case for the language, no punctuation or
 * symbols, single spaces. Combining marks stay.
 * @param {string} text @param {string} [lang] BCP-47
 * @returns {string}
 */
export function normalise(text, lang = '') {
  return fold(String(text ?? '').normalize('NFKC'), lang).replace(STRIP, ' ').replace(SPACE, ' ').trim();
}

/**
 * @typedef {Object} Token
 * @property {string} text    the word as written in the original text
 * @property {string} norm    its normalised form ('' never occurs)
 * @property {number} start   UTF-16 offset in the original text
 * @property {number} end
 * @property {string[]} units what is aligned: the word itself, or its graphemes in scripts written without spaces
 */

/**
 * The words of a text, in order, each with the pieces that are aligned.
 * @param {string} text @param {string} [lang]
 * @returns {Token[]}
 */
export function tokenise(text, lang = '') {
  const source = String(text ?? '');
  /** @type {Array<{segment: string, index: number}>} */
  let pieces = [];
  const seg = segmenter(lang, 'word');
  if (seg) {
    for (const part of seg.segment(source)) {
      if (part.isWordLike || WORDLIKE.test(part.segment)) pieces.push({ segment: part.segment, index: part.index });
    }
  } else {
    for (const match of source.matchAll(/[^\s\p{P}\p{S}]+/gu)) pieces.push({ segment: match[0], index: match.index ?? 0 });
  }
  /** @type {Token[]} */
  const out = [];
  for (const piece of pieces) {
    const norm = normalise(piece.segment, lang).replace(SPACE, '');
    if (!norm) continue;
    out.push({
      text: piece.segment,
      norm,
      start: piece.index,
      end: piece.index + piece.segment.length,
      units: UNSPACED.test(norm) ? graphemes(norm, lang) : [norm],
    });
  }
  return out;
}

/**
 * How alike two words are, 0..1, by user-perceived characters (1 − edit distance ÷ the longer length).
 * @param {string} a @param {string} b @param {string} [lang]
 */
export function similarity(a, b, lang = '') {
  if (a === b) return 1;
  const x = graphemes(a, lang);
  const y = graphemes(b, lang);
  if (!x.length || !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= y.length; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return 1 - prev[y.length] / Math.max(x.length, y.length);
}

/** A word this close to what was heard counts as said (a recogniser's spelling, a dropped mark). */
const NEAR = 0.7;
/** Above this many table cells the alignment keeps only exact matches (phrases are short; this is a guard). */
const MAX_CELLS = 250000;

/**
 * Longest common subsequence of two unit lists, allowing near-equal words.
 * @param {string[]} a @param {string[]} b @param {string} lang
 * @returns {Array<[number, number, number]>} pairs [index in a, index in b, credit 0..1], ascending
 */
function lcs(a, b, lang) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  const fuzzy = n * m <= MAX_CELLS / 8;
  /** @param {number} i @param {number} j */
  const credit = (i, j) => {
    if (a[i] === b[j]) return 1;
    if (!fuzzy) return 0;
    // Single characters are either the same or not; longer words may differ a little.
    if (graphemes(a[i], lang).length < 3 || graphemes(b[j], lang).length < 3) return 0;
    const sim = similarity(a[i], b[j], lang);
    return sim >= NEAR ? sim : 0;
  };
  const width = m + 1;
  const table = new Float64Array((n + 1) * width);
  const gain = new Float32Array(n * m);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const c = credit(i, j);
      gain[i * m + j] = c;
      table[i * width + j] = Math.max(table[(i + 1) * width + j], table[i * width + j + 1], c ? c + table[(i + 1) * width + j + 1] : 0);
    }
  }
  /** @type {Array<[number, number, number]>} */
  const pairs = [];
  let i = 0;
  let j = 0;
  const same = (/** @type {number} */ x, /** @type {number} */ y) => Math.abs(x - y) < 1e-9;
  while (i < n && j < m) {
    const here = table[i * width + j];
    const c = gain[i * m + j];
    if (c && same(here, c + table[(i + 1) * width + j + 1])) { pairs.push([i, j, c]); i += 1; j += 1; }
    else if (same(here, table[(i + 1) * width + j])) i += 1;
    else j += 1;
  }
  return pairs;
}

/**
 * @typedef {Object} WordResult
 * @property {string} text      the word as written in the phrase
 * @property {number} start     UTF-16 offsets in the phrase
 * @property {number} end
 * @property {boolean} said     heard (fully or closely enough)
 * @property {number} credit    0..1 share of the word that was heard
 *
 * @typedef {Object} Alignment
 * @property {WordResult[]} words       every word of the phrase, in order
 * @property {number} total             alignment units in the phrase
 * @property {number} heard             alignment units in what was heard
 * @property {number} matched           credit earned (≤ total)
 * @property {string[]} extra           words that were heard but are not in the phrase
 */

/**
 * Align what was heard with the phrase.
 * @param {string} expected  the phrase @param {string} heard  the recogniser's text @param {string} [lang]
 * @returns {Alignment}
 */
export function align(expected, heard, lang = '') {
  const want = tokenise(expected, lang);
  const got = tokenise(heard, lang);
  const a = want.flatMap((token) => token.units);
  const b = got.flatMap((token) => token.units);
  const pairs = lcs(a, b, lang);
  const creditA = new Float64Array(a.length);
  const usedB = new Uint8Array(b.length);
  for (const [i, j, c] of pairs) { creditA[i] = c; usedB[j] = 1; }

  let cursor = 0;
  let matched = 0;
  const words = want.map((token) => {
    let sum = 0;
    for (let k = 0; k < token.units.length; k += 1) sum += creditA[cursor + k];
    cursor += token.units.length;
    matched += sum;
    const credit = sum / token.units.length;
    return { text: token.text, start: token.start, end: token.end, said: credit > 0.5, credit };
  });

  cursor = 0;
  const extra = [];
  for (const token of got) {
    let used = 0;
    for (let k = 0; k < token.units.length; k += 1) used += usedB[cursor + k];
    cursor += token.units.length;
    if (!used) extra.push(token.text);
  }
  return { words, total: a.length, heard: b.length, matched, extra };
}

/**
 * Which band a score belongs to.
 * @param {number} value 0–100
 * @returns {'great'|'good'|'close'|'again'}
 */
export function band(value) {
  if (value >= BANDS.great) return 'great';
  if (value >= BANDS.good) return 'good';
  if (value >= BANDS.close) return 'close';
  return 'again';
}

/**
 * @typedef {Object} Attempt
 * @property {number} score             0–100, whole number
 * @property {'great'|'good'|'close'|'again'|'silent'} band   'silent': nothing was heard
 * @property {WordResult[]} words
 * @property {string[]} extra
 * @property {string} heard             what the recogniser returned, trimmed
 */

/**
 * Score one attempt.
 *
 * Words decide most of it: an F-score over the aligned words in which missing a word of the phrase costs twice as
 * much as saying something extra. A quarter comes from characters (chrF from l10n/verify.js when given, otherwise
 * the edit distance of the normalised texts), so a recogniser's different spelling of a word that was said right
 * does not read as a miss.
 *
 * @param {string} expected @param {string} heard @param {string} [lang]
 * @param {{chrF?: (a: string, b: string) => number}} [deps]
 * @returns {Attempt}
 */
export function scoreAttempt(expected, heard, lang = '', deps = {}) {
  const said = String(heard ?? '').trim();
  const alignment = align(expected, said, lang);
  if (!alignment.heard || !alignment.total) {
    return { score: 0, band: 'silent', words: alignment.words, extra: alignment.extra, heard: said };
  }
  const recall = alignment.matched / alignment.total;
  const precision = alignment.matched / alignment.heard;
  const words = precision + recall > 0 ? (5 * precision * recall) / (4 * precision + recall) : 0;
  // Characters are compared on the words alone, so punctuation in the phrase never reads as a difference.
  const joined = (/** @type {string} */ text) => tokenise(text, lang).map((token) => token.norm).join(UNSPACED.test(text) ? '' : ' ');
  const x = joined(expected);
  const y = joined(said);
  let chars = NaN;
  if (deps.chrF) { try { chars = deps.chrF(x, y); } catch { chars = NaN; } }
  if (!Number.isFinite(chars)) chars = similarity(x, y, lang);
  // No word in common is a miss, whatever letters happen to be shared.
  const value = alignment.matched === 0 ? 0 : Math.round(100 * Math.min(1, Math.max(0, 0.75 * words + 0.25 * chars)));
  return { score: value, band: band(value), words: alignment.words, extra: alignment.extra, heard: said };
}

/**
 * The phrase cut into runs for display: words (said or missed) and the text between them (spaces, punctuation).
 * Joining every `text` gives the phrase back exactly.
 * @param {string} phrase @param {WordResult[]} words
 * @returns {Array<{text: string, kind: 'said'|'missed'|'gap'}>}
 */
export function phraseRuns(phrase, words) {
  /** @type {Array<{text: string, kind: 'said'|'missed'|'gap'}>} */
  const runs = [];
  let at = 0;
  for (const word of words) {
    if (word.start > at) runs.push({ text: phrase.slice(at, word.start), kind: 'gap' });
    runs.push({ text: phrase.slice(word.start, word.end), kind: word.said ? 'said' : 'missed' });
    at = word.end;
  }
  if (at < phrase.length) runs.push({ text: phrase.slice(at), kind: 'gap' });
  return runs;
}

/**
 * A plausible attempt for demo mode: the first try drops one word from the middle, later tries get it all.
 * @param {string} phrase @param {string} lang @param {number} attempt 1-based
 * @returns {string} what the recogniser "heard"
 */
export function simulateHeard(phrase, lang, attempt) {
  const words = tokenise(phrase, lang);
  if (attempt > 1 || words.length < 3) return words.map((word) => word.text).join(UNSPACED.test(phrase) ? '' : ' ');
  const drop = Math.floor(words.length / 2);
  return words.filter((_, index) => index !== drop).map((word) => word.text).join(UNSPACED.test(phrase) ? '' : ' ');
}
