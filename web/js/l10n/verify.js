// Meaning check (pure module; imports and runs under Node 22).
//
// After translating A→B the app translates B back to A. `compare(source, back, lang)` says whether that round trip kept
// the meaning, so that someone who cannot read language B can still trust — or doubt — what was said for them.
//
// Both texts are in the SAME language (`lang`, the source language). Three independent signals are combined:
//   1. chrF   — character n-gram F-score: how much of the source wording survived (script-agnostic, no word lists);
//   2. flags  — cheap, targeted detectors for the errors a similarity score is blind to: a changed number, a lost or
//               added negation, a text that shrank or grew a lot, an empty answer (plus `swapped`: two words that
//               traded places);
//   3. diff   — a word-level diff the UI renders so the user can see what moved.
//
// Everything here returns codes and data; the UI words them with t().

/** @typedef {{op: 'eq'|'del'|'ins', text: string}} DiffPart */
/** @typedef {'number-mismatch'|'negation-mismatch'|'length-mismatch'|'empty'} VerifyFlag */
/** @typedef {'ok'|'check'|'risk'} VerifyLevel */
/**
 * @typedef {Object} Comparison
 * @property {number} score        0..1, chrF of the two texts
 * @property {VerifyLevel} level
 * @property {VerifyFlag[]} flags
 * @property {DiffPart[]} diff     word diff source → back-translation
 * @property {[string, string]|null} swapped   two source words that traded places in the back-translation, if any
 */

// ---------------------------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------------------------

/**
 * chrF score boundaries between the levels: `score >= ok` → 'ok', `score >= check` → 'check', below → 'risk'.
 *
 * Calibrated on 155 real NMT round trips (OPUS-MT; English, Hindi, Spanish, Arabic and Urdu sentences, each sent
 * through a pivot language and back): 103 of a correct sentence and 52 of a deliberately wrong translation (a clause
 * dropped, a number changed, polarity inverted, two roles swapped). With these values and the flags below
 *   - 48 of the 52 wrong translations come out 'check' or 'risk' (the 4 misses are of the kinds listed as blind
 *     spots at `compare`);
 *   - 78 of the 103 correct sentences come out 'ok'. Read by hand, most of the other 25 are real engine mistakes
 *     ("park" came back as "watch", a name or a clause got lost); about six are faithful but heavily reworded and
 *     land in 'check';
 *   - nothing that scored below 0.35 was a faithful round trip.
 * An `ok` boundary of 0.50 would pass three more errors to gain two faithful paraphrases; 0.60 would send four
 * faithful paraphrases to 'check' to catch two more errors. The hand-judged rows are the table in
 * test/unit/verify.test.js.
 */
export const THRESHOLDS = Object.freeze({ ok: 0.55, check: 0.35 });

/** @type {VerifyLevel[]} from best to worst; every flag moves one step to the right */
const LEVELS = ['ok', 'check', 'risk'];

/**
 * Allowed length ratio back/source (in code points), by the length of the longer text. Short texts swing a lot when
 * one polite word comes or goes, so they get the wide band; up to 20 code points a ratio means nothing at all.
 * The tighter band for longer texts is what catches a dropped clause whose remaining words came back verbatim
 * (chrF stays around 0.7 then): in the calibration data every such drop had a ratio ≤ 0.68, the faithful round trips
 * of texts longer than 40 code points stayed within roughly 0.75..1.35, and both texts above 1.5 were mistranslations.
 */
const LENGTH_BANDS = [
  { longerThan: 40, min: 0.7, max: 1.5 },
  { longerThan: 20, min: 0.5, max: 2.0 },
];

// ---------------------------------------------------------------------------------------------
// Text normalisation
// ---------------------------------------------------------------------------------------------

/** Invisible formatting that must not count as a difference: ZWSP, word joiner, BOM, soft hyphen, bidi controls. */
const INVISIBLE = /[\u200B\u2060\uFEFF\u00AD\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]/g;
const WHITESPACE_RUN = /\s+/g;

/**
 * @param {unknown} text
 * @returns {string} NFC text ('' for null/undefined)
 */
function nfc(text) {
  return String(text ?? '').normalize('NFC');
}

/**
 * Locale-independent lower-casing (final sigma folded so that Greek compares position-independently).
 * @param {string} text
 * @returns {string}
 */
function foldCase(text) {
  return text.toLowerCase().replace(/ς/g, 'σ');
}

/**
 * The form texts are scored in: NFC, case-folded, invisible formatting removed, whitespace runs collapsed to one space.
 * @param {unknown} text
 * @returns {string}
 */
function normalizeForScore(text) {
  return foldCase(nfc(text)).normalize('NFC').replace(INVISIBLE, '').replace(WHITESPACE_RUN, ' ').trim();
}

/** Zero of every decimal digit block we convert (Arabic-Indic, Persian, N'Ko, the Indic scripts, Thai … fullwidth). */
const DIGIT_ZEROS = [
  0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0de6, 0x0e50, 0x0ed0,
  0x0f20, 0x1040, 0x17e0, 0xff10,
];

/**
 * @param {string} text
 * @returns {string} text with native-script decimal digits replaced by ASCII digits
 */
function asciiDigits(text) {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const codePoint = digit.codePointAt(0);
    if (codePoint < 0x80) return digit;
    const zero = DIGIT_ZEROS.find((first) => codePoint >= first && codePoint <= first + 9);
    return zero === undefined ? digit : String(codePoint - zero);
  });
}

/** Spelling variants that MT engines and keyboards mix freely; folded away before a word is looked up in a table. */
const LOOKUP_FOLDS = /** @type {[RegExp, string][]} */ ([
  [/[\u0300-\u036f]/g, ''], // Latin/Cyrillic combining accents (text is NFD at this point): jamás = jamas, não = nao
  [/[\u2019\u02bc\u2018]/g, "'"], // typographic apostrophes: don’t = don't
  [/\u093c/g, ''], // Devanagari nukta: हज़ार = हजार, बग़ैर = बगैर
  [/\u0901/g, '\u0902'], // Devanagari chandrabindu → anusvara: पाँच = पांच
  [/[\u064b-\u0652\u0670\u0640]/g, ''], // Arabic harakat, superscript alef, tatweel (not the hamza/madda of أ إ آ)
  [/[\u064a\u0649]/g, '\u06cc'], // Arabic yeh / alef maksura → Farsi yeh (Urdu text arrives with either)
  [/\u0643/g, '\u06a9'], // Arabic kaf → keheh
  [/\u0647/g, '\u06c1'], // Arabic heh → heh goal
  [/[\u200c\u200d]/g, ''], // joiners
]);

/**
 * The form words are looked up in the number-word and negation tables. Both the tables and the text go through it.
 * @param {string} text
 * @returns {string}
 */
function foldForLookup(text) {
  let folded = foldCase(nfc(text)).replace(INVISIBLE, '').normalize('NFD');
  for (const [pattern, replacement] of LOOKUP_FOLDS) folded = folded.replace(pattern, replacement);
  return folded.normalize('NFC');
}

/** Legacy / alternative primary subtags → the code our tables use. */
const LANGUAGE_ALIASES = { cmn: 'zh', in: 'id' };

/**
 * @param {string} lang BCP-47 tag, e.g. 'zh-Hans', 'pt-BR'
 * @returns {string} lower-cased primary language subtag ('' when there is none)
 */
function baseLanguage(lang) {
  const base = String(lang ?? '').toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_ALIASES[base] ?? base;
}

/** @type {Map<string, Intl.Segmenter>} */
const segmenters = new Map();

/**
 * @param {string} lang
 * @param {'word'|'sentence'} granularity
 * @returns {Intl.Segmenter} cached; a malformed or unknown tag falls back to the root locale
 */
function segmenter(lang, granularity) {
  const key = `${granularity}:${lang}`;
  let found = segmenters.get(key);
  if (!found) {
    try {
      found = new Intl.Segmenter(lang || undefined, { granularity });
    } catch {
      found = new Intl.Segmenter('und', { granularity });
    }
    segmenters.set(key, found);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// chrF
// ---------------------------------------------------------------------------------------------

/**
 * @param {string[]} chars code points
 * @param {number} n
 * @returns {Map<string, number>} every n-gram of `chars` with how often it occurs
 */
function countNgrams(chars, n) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (let i = 0; i + n <= chars.length; i++) {
    const gram = chars.slice(i, i + n).join('');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/**
 * @param {Map<string, number>} a
 * @param {Map<string, number>} b
 * @returns {number} size of the multiset intersection
 */
function sharedCount(a, b) {
  let shared = 0;
  for (const [gram, count] of a) shared += Math.min(count, b.get(gram) ?? 0);
  return shared;
}

/**
 * chrF (Popović 2015): character n-gram F-score, 0..1.
 *
 * `a` is the reference (the source the user said), `b` the hypothesis (the back-translation). N-gram precision and
 * recall are averaged over the orders n = 1..maxN that both texts are long enough for, and combined into one F-beta
 * score. With beta = 2 recall — how much of `a` is found in `b` — weighs twice as much as precision, so text that went
 * missing costs more than text that was added, and the score is symmetric only for beta = 1.
 *
 * Texts are compared as NFC, case-folded code points with whitespace runs collapsed to one space. Two empty texts score
 * 1; an empty text against a non-empty one scores 0. For text that is already normalised this is the number sacreBLEU
 * reports for `CHRF(char_order=6, word_order=0, beta=2, whitespace=True, lowercase=True)`, divided by 100.
 *
 * @param {string} a reference
 * @param {string} b hypothesis
 * @param {{maxN?: number, beta?: number}} [opts] defaults: maxN 6, beta 2
 * @returns {number} 0..1
 */
export function chrF(a, b, opts = {}) {
  const maxN = Math.max(1, Math.floor(opts.maxN ?? 6));
  const weight = (opts.beta ?? 2) ** 2;
  const reference = Array.from(normalizeForScore(a));
  const hypothesis = Array.from(normalizeForScore(b));
  if (!reference.length || !hypothesis.length) return reference.length === hypothesis.length ? 1 : 0;

  const orders = Math.min(maxN, reference.length, hypothesis.length);
  let precision = 0;
  let recall = 0;
  for (let n = 1; n <= orders; n++) {
    const shared = sharedCount(countNgrams(reference, n), countNgrams(hypothesis, n));
    precision += shared / (hypothesis.length - n + 1);
    recall += shared / (reference.length - n + 1);
  }
  if (!precision || !recall) return 0;
  precision /= orders;
  recall /= orders;
  return ((1 + weight) * precision * recall) / (weight * precision + recall);
}

// ---------------------------------------------------------------------------------------------
// Word diff
// ---------------------------------------------------------------------------------------------

/**
 * One diff unit: a word (`core`) with the punctuation and whitespace that belong to it. `lead + core + trail` of all
 * units of a text concatenate back to the text. Units are matched on `core`; `lead`/`trail` are diffed on their own.
 * @typedef {{lead: string, core: string, trail: string}} Unit
 */

/** Above this many LCS table cells (|a| × |b| after trimming what both texts share at the ends) we diff coarser. */
const MAX_LCS_CELLS = 250_000;

/**
 * The part of a gap between two words that belongs to the FOLLOWING word: opening brackets/quotes/¿¡ at its end
 * (straight quotes only when they follow a space). Everything before it — closing punctuation, the space — stays with
 * the preceding word. Group 1 is the space before the opening run, which still belongs to the preceding word.
 * (No look-behind anywhere in this module: it is a syntax error in Safari < 16.4.)
 */
const OPENING_PUNCTUATION_AT_END = /(^|\s)["'\p{Ps}\p{Pi}¿¡]+$|()[\p{Ps}\p{Pi}¿¡]+$/u;

/**
 * @param {string} text
 * @param {string} lang
 * @returns {Unit[]} the words of `text` (Intl.Segmenter, so Hindi, Thai, Chinese or Japanese work without spaces),
 *   each carrying its neighbouring punctuation and whitespace
 */
function wordUnits(text, lang) {
  /** @type {Unit[]} */
  const units = [];
  let gap = '';
  for (const { segment, isWordLike } of segmenter(lang, 'word').segment(text)) {
    if (!isWordLike) {
      gap += segment;
      continue;
    }
    let lead = gap;
    if (units.length) {
      const opening = OPENING_PUNCTUATION_AT_END.exec(gap);
      const cut = opening ? opening.index + (opening[1] ?? '').length : gap.length;
      units[units.length - 1].trail = gap.slice(0, cut);
      lead = gap.slice(cut);
    }
    units.push({ lead, core: segment, trail: '' });
    gap = '';
  }
  if (units.length) units[units.length - 1].trail = gap;
  else if (gap) units.push({ lead: '', core: gap, trail: '' });
  return units;
}

/**
 * @param {string} text
 * @param {string} lang
 * @returns {Unit[]} the sentences of `text`, trailing whitespace split off so the same sentence matches anywhere
 */
function sentenceUnits(text, lang) {
  return Array.from(segmenter(lang, 'sentence').segment(text), ({ segment }) => {
    const core = segment.trimEnd();
    return core ? { lead: '', core, trail: segment.slice(core.length) } : { lead: '', core: segment, trail: '' };
  });
}

/**
 * @param {Unit[]} units
 * @returns {string}
 */
function unitsText(units) {
  return units.map((unit) => unit.lead + unit.core + unit.trail).join('');
}

/**
 * Longest common subsequence of two key lists.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {[number, number][]|null} index pairs (ascending) of the matched keys, or null when the table would exceed
 *   MAX_LCS_CELLS
 */
function align(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const rows = endA - start;
  const cols = endB - start;
  if (rows * cols > MAX_LCS_CELLS) return null;

  // table[i][j] = LCS length of a[start+i…endA) and b[start+j…endB); fits 16 bits because min(rows, cols) ≤ 500.
  const width = cols + 1;
  const table = new Uint16Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i * width + j] = a[start + i] === b[start + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  /** @type {[number, number][]} */
  const pairs = [];
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  for (let i = 0, j = 0; i < rows && j < cols;) {
    if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else j++;
  }
  for (let k = 0; endA + k < a.length; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

/**
 * Emits two units whose cores are equal; their attached punctuation/whitespace may still differ.
 * @param {Unit} x
 * @param {Unit} y
 * @param {DiffPart[]} out
 */
function emitMatched(x, y, out) {
  emitAttachment(x.lead, y.lead, out);
  out.push({ op: 'eq', text: x.core });
  emitAttachment(x.trail, y.trail, out);
}

/**
 * @param {string} x
 * @param {string} y
 * @param {DiffPart[]} out
 */
function emitAttachment(x, y, out) {
  if (x === y) out.push({ op: 'eq', text: x });
  else out.push({ op: 'del', text: x }, { op: 'ins', text: y });
}

/**
 * Walks two unit lists along their alignment. `onChange` receives every run of unmatched units between two matches.
 * @param {Unit[]} a
 * @param {Unit[]} b
 * @param {[number, number][]} pairs
 * @param {DiffPart[]} out
 * @param {(removed: Unit[], added: Unit[]) => void} onChange
 */
function walkAlignment(a, b, pairs, out, onChange) {
  let i = 0;
  let j = 0;
  for (const [matchA, matchB] of [...pairs, /** @type {[number, number]} */ ([a.length, b.length])]) {
    if (matchA > i || matchB > j) onChange(a.slice(i, matchA), b.slice(j, matchB));
    if (matchA < a.length) emitMatched(a[matchA], b[matchB], out);
    i = matchA + 1;
    j = matchB + 1;
  }
}

/**
 * Word-level diff of two texts.
 * @param {string} textA
 * @param {string} textB
 * @param {string} lang
 * @param {DiffPart[]} out
 * @returns {boolean} false (nothing emitted) when the texts are too long for a word-level table
 */
function diffWords(textA, textB, lang, out) {
  const a = wordUnits(textA, lang);
  const b = wordUnits(textB, lang);
  const pairs = align(a.map((unit) => unit.core), b.map((unit) => unit.core));
  if (!pairs) return false;
  walkAlignment(a, b, pairs, out, (removed, added) => emitChange(removed, added, out));
  return true;
}

/**
 * Emits a run of words that has no counterpart on the other side. When words were REPLACED, punctuation and
 * whitespace that is the same at both edges of the run stays unchanged, so that only the words themselves are marked:
 * "the hospital?" → "the clinic?" removes "hospital", not "hospital?".
 * @param {Unit[]} removed
 * @param {Unit[]} added
 * @param {DiffPart[]} out
 */
function emitChange(removed, added, out) {
  const before = unitsText(removed);
  const after = unitsText(added);
  const replaced = removed.length > 0 && added.length > 0;
  const lead = replaced && removed[0].lead === added[0].lead ? removed[0].lead : '';
  const trail = replaced && removed[removed.length - 1].trail === added[added.length - 1].trail ? added[added.length - 1].trail : '';
  out.push(
    { op: 'eq', text: lead },
    { op: 'del', text: before.slice(lead.length, before.length - trail.length) },
    { op: 'ins', text: after.slice(lead.length, after.length - trail.length) },
    { op: 'eq', text: trail },
  );
}

/**
 * Coarse diff for very long texts: sentences are aligned first; only the stretches between identical sentences are
 * diffed word by word (or replaced wholesale when even such a stretch is too long).
 * @param {string} textA
 * @param {string} textB
 * @param {string} lang
 * @param {DiffPart[]} out
 */
function diffSentences(textA, textB, lang, out) {
  const a = sentenceUnits(textA, lang);
  const b = sentenceUnits(textB, lang);
  const pairs = align(a.map((unit) => unit.core), b.map((unit) => unit.core)) ?? [];
  walkAlignment(a, b, pairs, out, (removed, added) => {
    const before = unitsText(removed);
    const after = unitsText(added);
    if (!before || !after || !diffWords(before, after, lang, out)) {
      out.push({ op: 'del', text: before }, { op: 'ins', text: after });
    }
  });
}

/**
 * Canonical form: no empty parts, neighbours of the same kind merged, and inside every change the removed text comes
 * before the added text (reordering a 'del' and an 'ins' that touch changes neither reconstruction).
 * @param {DiffPart[]} parts
 * @returns {DiffPart[]}
 */
function tidyDiff(parts) {
  /** @type {DiffPart[]} */
  const tidy = [];
  let removed = '';
  let added = '';
  const flushChange = () => {
    if (removed) tidy.push({ op: 'del', text: removed });
    if (added) tidy.push({ op: 'ins', text: added });
    removed = '';
    added = '';
  };
  for (const { op, text } of parts) {
    if (!text) continue;
    if (op === 'del') removed += text;
    else if (op === 'ins') added += text;
    else if (!removed && !added && tidy.length) tidy[tidy.length - 1].text += text;
    else {
      flushChange();
      tidy.push({ op: 'eq', text });
    }
  }
  flushChange();
  return tidy;
}

/**
 * Word-level diff between the source and its back-translation.
 *
 * Words come from `Intl.Segmenter(lang, {granularity: 'word'})`, so scripts without spaces (Chinese, Japanese, Thai)
 * and scripts with combining vowel signs (Devanagari, Tamil …) are split where a reader would split them. Punctuation
 * and whitespace travel with a neighbouring word instead of being diffed as words of their own.
 *
 * Both inputs are normalised to NFC first. The 'eq' and 'del' texts, concatenated in order, are exactly `a` (NFC);
 * the 'eq' and 'ins' texts are exactly `b` (NFC). Words are 'eq' only when they are identical, case included. Inside
 * a change the 'del' part precedes the 'ins' part.
 *
 * Cost is quadratic in the number of words that differ; beyond 250 000 table cells the diff falls back to aligning
 * whole sentences and refines only the stretches between identical sentences.
 *
 * @param {string} a source text
 * @param {string} b back-translation
 * @param {string} lang language of both texts (BCP-47)
 * @returns {DiffPart[]}
 */
export function wordDiff(a, b, lang) {
  const textA = nfc(a);
  const textB = nfc(b);
  /** @type {DiffPart[]} */
  const parts = [];
  if (!diffWords(textA, textB, lang, parts)) diffSentences(textA, textB, lang, parts);
  return tidyDiff(parts);
}

// ---------------------------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------------------------

/**
 * A number word. `value`: a number on its own (units, teens, tens, Spanish hundreds, Hindi 0–99); `scale`: multiplies
 * what precedes it (hundred, thousand, lakh …); `offset`: modifies the next value (Hindi साढ़े = "and a half");
 * `and`: a connector allowed inside a spelled-out number. `weak` words have a more common non-numeric meaning and
 * count only when another word follows them in the same clause (Hindi दो = "two", but clause-final दो = "give").
 * @typedef {{kind: 'value'|'scale'|'offset'|'and', v: number, weak?: boolean}} NumberWord
 */

/**
 * @param {Record<string, number>} values   words (space-separated alternatives) → value
 * @param {Record<string, number>} scales
 * @param {{offsets?: Record<string, number>, and?: string, weak?: string}} [extra]
 * @returns {Map<string, NumberWord>}
 */
function numberWords(values, scales, extra = {}) {
  /** @type {Map<string, NumberWord>} */
  const table = new Map();
  /** @param {Record<string, number>} group @param {NumberWord['kind']} kind */
  const add = (group, kind) => {
    for (const [words, v] of Object.entries(group)) {
      for (const word of words.split(' ')) table.set(foldForLookup(word), { kind, v });
    }
  };
  add(values, 'value');
  add(scales, 'scale');
  add(extra.offsets ?? {}, 'offset');
  if (extra.and) add({ [extra.and]: 0 }, 'and');
  for (const word of (extra.weak ?? '').split(' ').filter(Boolean)) table.get(foldForLookup(word)).weak = true;
  return table;
}

/**
 * @param {string[]} words one entry per value starting at `first`; alternatives separated by '/'
 * @param {number} [first]
 * @returns {Record<string, number>}
 */
function countingFrom(words, first = 0) {
  return Object.fromEntries(words.map((word, i) => [word.replaceAll('/', ' '), first + i]));
}

// Hindi has an irregular word for every number up to 99.
const HINDI_0_TO_99 = (
  'शून्य एक दो तीन चार पाँच छह/छः/छे/छ सात आठ नौ ' +
  'दस ग्यारह बारह तेरह चौदह पंद्रह/पन्द्रह सोलह सत्रह/सतरह अठारह/अट्ठारह उन्नीस ' +
  'बीस इक्कीस बाईस/बाइस तेईस/तेइस चौबीस पच्चीस छब्बीस सत्ताईस/सत्ताइस अट्ठाईस/अट्ठाइस/अठाईस उनतीस/उन्तीस ' +
  'तीस इकतीस/इकत्तीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस/उन्तालीस ' +
  'चालीस इकतालीस बयालीस तैंतालीस चौवालीस/चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास ' +
  'पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन/अठावन उनसठ ' +
  'साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर ' +
  'सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उनासी/उन्यासी ' +
  'अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी/अठासी नवासी ' +
  'नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे/पंचानवे छियानवे सत्तानवे अट्ठानवे/अठानवे निन्यानवे'
).split(' ');

/**
 * Spelled-out numbers per language. A language without a table is compared on digits only.
 * @type {Record<string, Map<string, NumberWord>>}
 */
const NUMBER_WORDS = {
  en: numberWords(
    {
      ...countingFrom('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ')),
      twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    },
    { hundred: 100, thousand: 1e3, 'lakh lakhs lac lacs': 1e5, 'million millions': 1e6, 'crore crores': 1e7, 'billion billions': 1e9, trillion: 1e12 },
    { and: 'and' },
  ),
  hi: numberWords(
    { ...countingFrom(HINDI_0_TO_99), डेढ़: 1.5, 'ढाई अढ़ाई': 2.5 },
    { 'सौ सैकड़ा': 100, हज़ार: 1e3, लाख: 1e5, करोड़: 1e7, अरब: 1e9 },
    { offsets: { साढ़े: 0.5, सवा: 0.25, पौने: -0.25 }, weak: 'दो' },
  ),
  ur: numberWords(
    {
      ...countingFrom('صفر ایک دو تین چار پانچ چھ/چھے سات آٹھ نو دس گیارہ بارہ تیرہ چودہ پندرہ سولہ سترہ اٹھارہ انیس بیس'.split(' ')),
      پچیس: 25, تیس: 30, چالیس: 40, پچاس: 50, ساٹھ: 60, ستر: 70, نوے: 90, ڈیڑھ: 1.5, ڈھائی: 2.5,
    },
    { سو: 100, ہزار: 1e3, لاکھ: 1e5, کروڑ: 1e7, ارب: 1e9 },
    { offsets: { ساڑھے: 0.5, پونے: -0.25 }, weak: 'دو' },
  ),
  es: numberWords(
    {
      ...countingFrom('cero uno/un/una dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve veinte veintiuno/veintiún/veintiuna veintidós veintitrés veinticuatro veinticinco veintiséis veintisiete veintiocho veintinueve'.split(' ')),
      treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
      'cien ciento': 100, 'doscientos doscientas': 200, 'trescientos trescientas': 300, 'cuatrocientos cuatrocientas': 400,
      'quinientos quinientas': 500, 'seiscientos seiscientas': 600, 'setecientos setecientas': 700,
      'ochocientos ochocientas': 800, 'novecientos novecientas': 900,
    },
    { mil: 1e3, 'millón millones': 1e6 },
    { and: 'y' },
  ),
};

/**
 * A number stated in a text. `start`/`end` are UTF-16 offsets of the digits or words that state it; `plain` is the
 * number in plain ASCII digits, or null when the mention must be left as written (see `plainNumbers`).
 * @typedef {{value: number, start: number, end: number, plain: string|null}} NumberMention
 */

/** A clock time, a run of digits (any script) with separators, or a word. */
const NUMBER_TOKEN = /(\p{Nd}{1,2}):(\p{Nd}{2})(?![\p{Nd}:])|\p{Nd}+(?:[.,\u066b\u066c]\p{Nd}+|[\u00a0\u202f]\p{Nd}{3}(?!\p{Nd}))*|[\p{L}\p{M}'\u2019\u200c\u200d]+/gu;
/** Only this may stand between the words of one spelled-out number ("twenty-five", "पाँच सौ"). */
const INSIDE_A_NUMBER = /^[\s\-\u2010\u2011]*$/;
const GROUPS_OF_THREE = /^[1-9]\d{0,2}(?: \d{3})+$/;
const INDIAN_GROUPS = /^[1-9]\d?(?: \d{2})* \d{3}$/;

/**
 * Reads one run of digits with separators without knowing the locale's conventions — which is fine because both
 * texts are read the same way: "5,000" / "5.000" / "5 000" / "1,00,000" are grouped integers, "3.5" / "3,5" / "9.00"
 * are decimals, "1.234,5" / "1,234.5" mix both, anything else ("12.05.2027", "2.4.1") is a list of integers.
 * @param {string} token digits of any script; separators '.', ',', Arabic ٫ ٬, no-break spaces
 * @returns {number[]}
 */
function readDigits(token) {
  const ascii = asciiDigits(token).replace(/\u066b/g, '.').replace(/[\u066c\u00a0\u202f]/g, ',');
  const parts = ascii.split(/[.,]/);
  if (parts.length === 1) return [Number(ascii)];
  const separators = ascii.replace(/\d/g, '');
  const sameSeparator = new Set(separators).size === 1;
  const isGrouped = (/** @type {string[]} */ groups) => GROUPS_OF_THREE.test(groups.join(' ')) || INDIAN_GROUPS.test(groups.join(' '));

  if (sameSeparator && isGrouped(parts)) return [Number(parts.join(''))];
  if (parts.length === 2) return [Number(`${parts[0]}.${parts[1]}`)];
  const whole = parts.slice(0, -1);
  const lastIsDecimalMark = new Set(separators.slice(0, -1)).size === 1 && separators.at(-1) !== separators[0];
  if (lastIsDecimalMark && isGrouped(whole)) return [Number(`${whole.join('')}.${parts.at(-1)}`)];
  return parts.map(Number);
}

/**
 * @param {number} value
 * @returns {string} the value in plain ASCII digits (also the key numbers are compared by)
 */
function plainDigits(value) {
  return String(Math.round(value * 1e6) / 1e6);
}

/**
 * Accumulates number words and digit tokens into numbers: "five thousand two hundred" → 5200, "5 lakh" → 500000,
 * "ढाई सौ" → 250, "साढ़े तीन" → 3.5, but "two three" → 2, 3.
 */
class NumberReader {
  /** @type {NumberMention[]} */
  found = [];
  /** completed thousands-and-up groups of the number being read */
  total = 0;
  /** @type {number|null} the group below 1000 being read */
  current = null;
  currentIsDigits = false;
  /** pending modifier for the next value (Hindi साढ़े: +0.5) */
  offset = 0;
  /** smallest scale ≥ 1000 used so far in this number: the next one must be smaller ("two thousand five hundred") */
  lastScale = Infinity;
  /** @type {number|null} where the number being read starts in the text */
  start = null;
  end = 0;
  /** the number being read is (partly) spelled out */
  spelled = false;

  /** @returns {boolean} in the middle of a spelled-out number (where a connector such as "and" may follow) */
  isReadingWords() {
    return (this.current !== null || this.total > 0) && !this.currentIsDigits;
  }

  /** Ends the number being read, if any. */
  flush() {
    if (this.current !== null || this.total) {
      const value = this.total + (this.current ?? 0);
      // A spelled-out 1 is left as written: "one" / "एक" / "un" are articles and pronouns as often as numbers.
      const plain = this.spelled && value === 1 ? null : plainDigits(value);
      this.found.push({ value, start: this.start, end: this.end, plain });
    }
    this.total = 0;
    this.current = null;
    this.currentIsDigits = false;
    this.offset = 0;
    this.lastScale = Infinity;
    this.start = null;
    this.spelled = false;
  }

  /**
   * Records that the token at `span` belongs to the number being read.
   * @param {{start: number, end: number}} span
   * @param {boolean} isWord
   */
  cover(span, isWord) {
    this.start ??= span.start;
    this.end = span.end;
    this.spelled ||= isWord;
  }

  /**
   * @param {number} v
   * @param {boolean} isDigits written in digits (digits never merge with a neighbouring value: "20 5" is two numbers)
   * @param {{start: number, end: number}} span
   */
  value(v, isDigits, span) {
    const lower = this.current === null ? 0 : this.current % 100;
    const extendsCurrent = this.current !== null && !isDigits && !this.currentIsDigits && Number.isInteger(this.current)
      && ((lower === 0 && this.current >= 100 && v < 100) || (lower >= 20 && lower % 10 === 0 && v > 0 && v < 10));
    if (extendsCurrent) {
      this.current += v;
    } else {
      const startsNewNumber = this.current !== null || (this.total > 0 && (isDigits || v >= this.lastScale));
      const { offset, start } = this;
      if (startsNewNumber) this.flush();
      else this.start = start;
      this.current = v + offset;
      this.currentIsDigits = isDigits;
      this.offset = 0;
    }
    this.cover(span, !isDigits);
  }

  /**
   * @param {number} factor 100, 1000, 100000 …
   * @param {{start: number, end: number}} span
   */
  scale(factor, span) {
    if (this.current === null && this.offset) this.current = 1 + this.offset; // सवा सौ = 125
    this.offset = 0;
    if (factor === 100) {
      if (this.current !== null && this.current >= 100) this.flush();
      this.current = (this.current ?? 1) * 100;
    } else {
      if (factor >= this.lastScale || (this.current === null && this.total > 0)) this.flush();
      this.total += (this.current ?? 1) * factor;
      this.current = null;
      this.lastScale = factor;
    }
    this.currentIsDigits = false;
    this.cover(span, true);
  }

  /**
   * @param {number} delta applies to the next value
   * @param {{start: number, end: number}} span
   */
  modifier(delta, span) {
    this.flush();
    this.offset = delta;
    this.cover(span, true);
  }
}

/**
 * Every number stated in `text`: digits in any script and (for languages with a table) spelled-out numbers.
 * @param {string} text
 * @param {string} lang
 * @returns {NumberMention[]} in text order
 */
function findNumbers(text, lang) {
  const table = NUMBER_WORDS[baseLanguage(lang)];
  const tokens = Array.from(text.matchAll(NUMBER_TOKEN), (match) => ({
    text: match[0], hours: match[1], minutes: match[2], start: match.index, end: match.index + match[0].length,
  }));
  const reader = new NumberReader();

  /** @param {number} i @returns {boolean} token i+1 continues the phrase token i is in */
  const nextIsAdjacent = (i) => i + 1 < tokens.length && INSIDE_A_NUMBER.test(text.slice(tokens[i].end, tokens[i + 1].start));
  /** @param {number} i @returns {NumberWord|undefined} */
  const wordAt = (i) => {
    const word = table?.get(foldForLookup(tokens[i].text));
    return word?.weak && !(nextIsAdjacent(i) && /^\p{L}/u.test(tokens[i + 1].text)) ? undefined : word;
  };
  /** Digits that are not one plain number (a time, a date, a version) are kept as written. */
  const literal = (/** @type {number[]} */ values, /** @type {{start: number, end: number}} */ span) => {
    reader.flush();
    for (const value of values) reader.found.push({ value, start: span.start, end: span.end, plain: null });
  };

  tokens.forEach((token, i) => {
    if (i > 0 && !nextIsAdjacent(i - 1)) reader.flush();
    if (token.hours !== undefined) {
      const [hours, minutes] = [token.hours, token.minutes].map((digits) => Number(asciiDigits(digits)));
      literal(minutes ? [hours, minutes] : [hours], token); // "9:00" states the same number as "nine"
    } else if (/^\p{Nd}/u.test(token.text)) {
      const values = readDigits(token.text);
      if (values.length === 1) reader.value(values[0], true, token);
      else literal(values, token);
    } else {
      const word = wordAt(i);
      if (word?.kind === 'value') reader.value(word.v, false, token);
      else if (word?.kind === 'scale') reader.scale(word.v, token);
      else if (word?.kind === 'offset') reader.modifier(word.v, token);
      else if (word?.kind === 'and' && reader.isReadingWords() && nextIsAdjacent(i) && wordAt(i + 1)?.kind === 'value') return;
      else reader.flush();
    }
  });
  reader.flush();
  return reader.found;
}

/**
 * @param {string} text
 * @param {NumberMention[]} mentions the numbers found in `text`
 * @returns {string} `text` with every number written in plain ASCII digits ("five thousand" / "5,000" / "५,०००" →
 *   "5000"), so that a different way of writing the same number is not a difference. Clock times, dates and a
 *   spelled-out 1 stay as written.
 */
function plainNumbers(text, mentions) {
  let plain = '';
  let done = 0;
  for (const { start, end, plain: digits } of mentions) {
    if (digits === null || start < done) continue;
    plain += text.slice(done, start) + digits;
    done = end;
  }
  return plain + text.slice(done);
}

/**
 * @param {NumberMention[]} mentions
 * @returns {Map<string, number>} value → how often it is stated. The value 1 is left out: "one", "एक", "un" double
 *   as articles and pronouns, so "1 ticket" ↔ "a ticket" must not count as a changed number.
 */
function numberMultiset(mentions) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const { value } of mentions) {
    if (!Number.isFinite(value) || value === 1) continue;
    const key = plainDigits(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * @param {NumberMention[]} sourceNumbers
 * @param {NumberMention[]} backNumbers
 * @returns {boolean} the two texts state different numbers
 */
function numbersDiffer(sourceNumbers, backNumbers) {
  const a = numberMultiset(sourceNumbers);
  const b = numberMultiset(backNumbers);
  if (a.size !== b.size) return true;
  for (const [value, count] of a) if (b.get(value) !== count) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Negation
// ---------------------------------------------------------------------------------------------

/**
 * How a language marks negation.
 *  - `words`:  free-standing negators (space-separated), compared with whole words;
 *  - `affixes`: patterns for negation that is part of a word (English n't, French n', Dravidian and Turkish verb forms);
 *  - `except`: words an affix pattern would wrongly catch;
 *  - `text`:   for languages we do not match word by word (Chinese, Japanese, Korean): a pattern over the whole text;
 *  - `ignore`: phrases removed before `text` is tried, in which a negator has lost its negative meaning (非常, 不过 …).
 * All of it is matched against lookup-folded text (lower case, Latin accents removed …), so write the entries folded or
 * let `negationCues` fold them.
 * @typedef {{words?: string, affixes?: RegExp[], except?: string, text?: RegExp, ignore?: RegExp}} NegationSpec
 */

/** @type {Record<string, NegationSpec>} */
const NEGATION = {
  en: { words: 'not no never none nobody nothing nowhere neither nor cannot without', affixes: [/n't$/] },
  hi: { words: 'नहीं नही न ना मत बिना बग़ैर' },
  ur: { words: 'نہیں نہ نا مت بغیر' },
  bn: {
    words: 'না নয় নেই নি নাই নহে ছাড়া',
    // attached perfect negative: করিনি, খাইনি, করোনি, করেনি, যায়নি, করেননি
    affixes: [/(?:[\u09bf\u09c7\u09cb\u0987\u0993\u09a8]|\u09af\u09bc)\u09a8\u09bf$/u],
    except: 'তিনি ইনি যিনি কিনি চিনি কাহিনি জিনি',
  },
  mr: { words: 'नाही नाहीत नाहीस नाहीये नको नका नये न नव्हे नव्हता नव्हती नव्हते नव्हत्या शिवाय विना' },
  gu: { words: 'નથી ન ના નહીં નહિ નહી નહોતો નહોતી નહોતું નહોતા વગર વિના' },
  pa: { words: 'ਨਹੀਂ ਨਹੀ ਨਾ ਨ ਮਤ ਬਿਨਾਂ ਬਿਨਾ ਬਗੈਰ' },
  ta: {
    words: 'இல்லை இல்ல அல்ல இல்லாமல் இன்றி வேண்டாம் கூடாது முடியாது',
    // வரவில்லை (did not come), மாட்டேன் (will not), வராது / போகாதே / செய்யாதீர்கள் (negative verb forms), சொல்லாமல் (without saying)
    affixes: [/ில்லை$/u, /மாட்ட/u, /.{3}ாது$/u, /ாதே$/u, /ாதீர்கள்$/u, /ாமல்$/u],
  },
  te: {
    words: 'లేదు కాదు లేరు లేను లేవు లేము లేడు వద్దు లేక లేకుండా కాకుండా కూడదు రాదు తెలియదు తెలీదు కుదరదు',
    // రాలేదు (did not come), చేయలేను (cannot do), చేయకూడదు (must not), చేయకండి (do not), చేయకుండా (without doing)
    affixes: [/లేదు$/u, /లే(?:ను|డు|రు|ము|వు)$/u, /కూడదు$/u, /వద్దు$/u, /కండి$/u, /కుండా$/u],
  },
  kn: {
    words: 'ಇಲ್ಲ ಅಲ್ಲ ಬೇಡ ಬೇಡಿ ಇಲ್ಲದೆ ಬಾರದು ಕೂಡದು ಆಗದು',
    // ಬರಲಿಲ್ಲ (did not come), ಗೊತ್ತಿಲ್ಲ (do not know), ಮಾಡಬೇಡಿ (do not do), ಮಾಡಬಾರದು (must not), ಹೇಳದೆ ಇಲ್ಲದೆ (without)
    affixes: [/ಿಲ್ಲ$/u, /ಬೇಡಿ?$/u, /ಬಾರದು$/u, /ಲ್ಲದೆ$/u],
  },
  ml: {
    words: 'ഇല്ല അല്ല വേണ്ട അരുത് ഇല്ലാതെ കൂടാതെ പാടില്ല',
    // വന്നില്ല (did not come), ചെയ്യരുത് (do not do), ഇല്ലാതെ (without)
    affixes: [/ില്ല$/u, /രുത്$/u, /ല്ലാതെ$/u],
    except: 'ജില്ല',
  },
  es: { words: 'no nunca jamás nada nadie ningún ninguno ninguna ni tampoco sin' },
  fr: { words: 'ne pas non jamais rien aucun aucune ni sans', affixes: [/^n'/] },
  de: { words: 'nicht kein keine keinen keinem keiner keines nie niemals nichts niemand nirgends weder ohne nein' },
  it: { words: 'non no niente nulla nessuno nessuna nessun senza neanche nemmeno neppure' },
  pt: { words: 'não nunca jamais nada ninguém nenhum nenhuma nem sem tampouco' },
  ru: { words: 'не нет нету ни никогда ничего ничто никто никак нигде нельзя без' },
  ar: { words: 'لا ولا فلا لم ولم فلم لن ولن فلن ليس وليس ليست وليست لست ولست لسنا ليسوا غير بدون وبدون عدم' },
  id: { words: 'tidak tak bukan jangan belum tanpa nggak gak enggak ndak tiada' },
  tr: {
    words: 'değil yok hayır asla hiç hiçbir',
    // gelmiyor, gelmedi(m/n/k/niz/ler), gelmeyecek, gelmez(sin/ler/di), gelmeyin(iz) — matched on folded text (ü→u, ğ→g)
    affixes: [/m[ıiu]yor/u, /m[ae]d[ıi](?:[mnk]|n[ıi]z|l[ae]r)?$/u, /m[ae]y[ae]c[ae][kg]/u, /m[ae]z(?:s[ıi]n(?:[ıi]z)?|l[ae]r|d[ıi])?$/u, /m[ae]y[ıi]n(?:[ıi]z)?$/u],
    except: 'komedi namaz',
  },
  ja: { text: /な(?:い|かった|くて|ければ|いで)|ません|ずに|禁止|不可|駄目|だめ|ダメ/u, ignore: /[少危切]な/gu },
  ko: { text: /않|없|아니|아닙|지\s?마|지\s?말|못\s?[하해했합]|(?:^|[^가-힣])[안못](?![가-힣])/u },
  zh: {
    text: /[不没沒无無未勿别別]/u,
    ignore: /对不起|對不起|不好意思|不[过過仅僅但管论論]|非常|[特区區分告性级級个個类類识識]别|[特區分告性級個類識]別|[别別][人的墅]|[无無][论論线線]|未[来來]/gu,
  },
};

/** @typedef {{words: Set<string>, affixes: RegExp[], except: Set<string>, text?: RegExp, ignore?: RegExp}} NegationCues */

/** @type {Map<string, NegationCues|null>} */
const negationCueCache = new Map();

/**
 * @param {string} lang
 * @returns {NegationCues|null} null when we have no negation table for the language
 */
function negationCues(lang) {
  const base = baseLanguage(lang);
  if (!negationCueCache.has(base)) {
    const spec = Object.hasOwn(NEGATION, base) ? NEGATION[base] : null;
    const folded = (/** @type {string|undefined} */ list) => new Set((list ?? '').split(' ').filter(Boolean).map(foldForLookup));
    negationCueCache.set(base, spec && { ...spec, words: folded(spec.words), affixes: spec.affixes ?? [], except: folded(spec.except) });
  }
  return negationCueCache.get(base);
}

/**
 * @param {string} text
 * @param {string} lang
 * @returns {boolean|null} whether `text` contains a negation; null when the language has no negation table
 */
function hasNegation(text, lang) {
  const cues = negationCues(lang);
  if (!cues) return null;
  const folded = foldForLookup(text);
  if (cues.text) return cues.text.test(cues.ignore ? folded.replace(cues.ignore, ' ') : folded);
  for (const { segment, isWordLike } of segmenter(lang, 'word').segment(folded)) {
    if (!isWordLike) continue;
    if (cues.words.has(segment)) return true;
    if (!cues.except.has(segment) && cues.affixes.some((affix) => affix.test(segment))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// compare
// ---------------------------------------------------------------------------------------------

/**
 * Two words that exchanged places while the words between them stayed where they were — "María lent Juan her car"
 * coming back as "Juan lent María her car". A similarity score cannot see this (the same characters are all there),
 * yet it is the classic way a translation reverses who did what to whom.
 *
 * Only words that occur exactly once in each text are looked at. They must be in the same order in both texts except
 * for one pair, and at least one of them must sit between the pair (two neighbours trading places is ordinary
 * rephrasing). A phrase that moved as a block is not a swap.
 *
 * @param {string} source
 * @param {string} back
 * @param {string} lang
 * @returns {[string, string]|null} the two words as written in the source, or null
 */
function findSwappedWords(source, back, lang) {
  const a = wordUnits(source, lang).map((unit) => unit.core);
  const b = wordUnits(back, lang).map((unit) => unit.core);
  const occurrences = (/** @type {string[]} */ words) => {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const word of words) counts.set(foldCase(word), (counts.get(foldCase(word)) ?? 0) + 1);
    return counts;
  };
  const inA = occurrences(a);
  const inB = occurrences(b);
  const onceInBoth = (/** @type {string} */ word) => inA.get(foldCase(word)) === 1 && inB.get(foldCase(word)) === 1;
  const sharedA = a.filter(onceInBoth);
  const sharedB = b.filter(onceInBoth);

  const moved = sharedA.flatMap((word, i) => (foldCase(word) === foldCase(sharedB[i]) ? [] : [i]));
  if (moved.length !== 2) return null;
  const [first, second] = moved;
  const traded = foldCase(sharedA[first]) === foldCase(sharedB[second]) && foldCase(sharedA[second]) === foldCase(sharedB[first]);
  return traded && second - first >= 2 ? [sharedA[first], sharedA[second]] : null;
}

/**
 * @param {number} sourceLength code points
 * @param {number} backLength code points
 * @returns {boolean} the back-translation is much shorter or longer than the source
 */
function lengthsDiffer(sourceLength, backLength) {
  const band = LENGTH_BANDS.find(({ longerThan }) => Math.max(sourceLength, backLength) > longerThan);
  const ratio = backLength / sourceLength;
  return band !== undefined && (ratio < band.min || ratio > band.max);
}

/**
 * @param {number} score chrF, 0..1
 * @param {number} warnings how many flags (and other warning signs) were raised
 * @returns {VerifyLevel} the level the score earns, lowered one step per warning
 */
function levelFor(score, warnings) {
  const byScore = score >= THRESHOLDS.ok ? 0 : score >= THRESHOLDS.check ? 1 : 2;
  return LEVELS[Math.min(LEVELS.length - 1, byScore + warnings)];
}

/**
 * Did the round trip keep the meaning?
 *
 * `score` is the chrF of the two texts after every number has been written in plain ASCII digits (`plainNumbers`), so
 * that "पाँच सौ" against "500", or "5,000" against "5000", is not held against the translation. The level starts from
 * the score (THRESHOLDS: ok ≥ 0.55, check ≥ 0.35, else risk) and drops one step (ok → check → risk) for every flag:
 *  - 'number-mismatch':   the numbers stated differ (compared as multisets; digits of any script and, for en/hi/ur/es,
 *                         spelled-out numbers: "5" = "five" = "पाँच"; the value 1 is ignored, see `numberMultiset`);
 *  - 'negation-mismatch': one text contains a negation and the other does not (languages in `NEGATION`);
 *  - 'length-mismatch':   the back-translation is much shorter or longer than the source, in code points with numbers
 *                         in plain digits (ratio outside 0.5..2.0 when the longer text exceeds 20, outside 0.7..1.5
 *                         when it exceeds 40);
 *  - 'empty':             either text is empty.
 * A number or negation mismatch therefore never leaves the level at 'ok'.
 *
 * One more signal lowers the level by a step without being a flag (the contract's flag list is closed and the UI has
 * a label for each): `swapped`, two words that traded places while everything between them stayed put — who did what
 * to whom may have been reversed (see `findSwappedWords`).
 *
 * What this cannot see (the diff still shows it): roles that were swapped while the sentence was also rephrased, a
 * wrong word of similar spelling and length, and a changed number that is spelled out in a language without a
 * number-word table.
 *
 * @param {string} source what was said (language `lang`)
 * @param {string} back the translation, translated back into `lang`
 * @param {string} lang BCP-47 tag of both texts
 * @returns {Comparison}
 */
export function compare(source, back, lang) {
  const original = nfc(source).trim();
  const returned = nfc(back).trim();
  const diff = wordDiff(original, returned, lang);
  if (!original || !returned) {
    const score = chrF(original, returned);
    return { score, level: levelFor(score, 1), flags: ['empty'], diff, swapped: null };
  }

  const sourceNumbers = findNumbers(original, lang);
  const backNumbers = findNumbers(returned, lang);
  const plainSource = plainNumbers(original, sourceNumbers);
  const plainBack = plainNumbers(returned, backNumbers);
  const negated = hasNegation(original, lang);

  /** @type {VerifyFlag[]} */
  const flags = [];
  if (numbersDiffer(sourceNumbers, backNumbers)) flags.push('number-mismatch');
  if (negated !== null && negated !== hasNegation(returned, lang)) flags.push('negation-mismatch');
  if (lengthsDiffer(Array.from(plainSource).length, Array.from(plainBack).length)) flags.push('length-mismatch');

  const swapped = findSwappedWords(original, returned, lang);
  const score = chrF(plainSource, plainBack);
  return { score, level: levelFor(score, flags.length + (swapped ? 1 : 0)), flags, diff, swapped };
}
