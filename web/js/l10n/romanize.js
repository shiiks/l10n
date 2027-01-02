/**
 * Script bridge, part 2: show a line in Latin letters so that someone who speaks a language but cannot read its
 * script (diaspora, travellers) can still pronounce it.
 *
 * Pure, offline and deterministic. `romanize(text, lang, opts)` walks the text, hands each run of a script it knows
 * to that script's transliterator and leaves everything else (Latin, ASCII digits, punctuation, emoji, Han, Thai)
 * exactly as it was.
 *
 * Styles
 *   'simple' (default)  what people actually type: no diacritics, long vowels doubled (aa / ee / oo), sh, ch, chh …
 *   'iso'               the scholarly scheme of each script: ISO 15919 (Indic), ISO 9 (Cyrillic), ISO 843-like
 *                       (Greek), Hepburn with macrons (kana). Hangul is Revised Romanization in both styles.
 *
 * How exact is it?
 *   - Indic scripts, Cyrillic, Greek, Hangul and kana are spelled phonetically, so the result is reliable; what
 *     cannot be known without a dictionary is approximated by rule (Hindi schwa deletion, Tamil voicing, Korean
 *     sound changes across syllables, Japanese particles).
 *   - Arabic-script and Hebrew text normally omits short vowels. Their output is a consonantal reading with the
 *     long vowels filled in — a hint, not a pronunciation. Callers must label it as approximate
 *     (`isApproximate(script)`).
 */

import { guessLanguage } from './detect.js';

/** @typedef {'simple'|'iso'} Style */
/**
 * @typedef {Object} RunContext
 * @property {Style} style
 * @property {string} lang     language of this run (already resolved for the run's script)
 * @property {string} before   the character just before the run ('' at the start of the text)
 */
/** @typedef {(run: string, ctx: RunContext) => string} Transliterator */

const ZWNJ = 0x200c;
const ZWJ = 0x200d;

/* ==================================================================================================================
 * Brahmic family: Devanagari, Bengali–Assamese, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam, Sinhala
 *
 * One engine, three steps:
 *   1. read    code points → phones (consonants, vowels, nasal marks …). A consonant letter carries an inherent
 *              "a" unless a vowel sign or a virama follows it.
 *   2. schwa   for Hindi-like languages, silence the inherent vowels that are written but not spoken.
 *   3. spell   phones → Latin, per style, with the script's and the language's spelling habits.
 *
 * Phones are named by their ISO 15919 spelling, so the 'iso' style is the identity and 'simple' is a table.
 * ================================================================================================================ */

const VOCALIC_R = 'r\u0325';
const VOCALIC_RR = 'r\u0325\u0304';
const VOCALIC_L = 'l\u0325';
const VOCALIC_LL = 'l\u0325\u0304';
const HALF_U = 'ŭ';
const ISO_ANUSVARA = 'ṁ';
const ISO_CANDRABINDU = 'm\u0310';
const ISO_VISARGA = 'ḥ';
const ISO_AVAGRAHA = '\u2019';
const ISO_KHA_NUKTA = 'k\u035fh';
/** Sinhala prenasalised stops (ISO 15919 writes them with a breve on the nasal). */
const PRENASAL = { g: 'n\u0306g', j: 'n\u0306j', dd: 'n\u0306ḍ', d: 'n\u0306d', b: 'm\u0306b' };

/**
 * What a code point is in its script.
 * @typedef {'consonant'|'bare'|'vowel'|'sign'|'virama'|'nukta'|'anusvara'|'candrabindu'|'visarga'|'avagraha'|
 *           'geminate'|'carrier'|'word'|'skip'} GlyphKind
 * @typedef {{kind: GlyphKind, iso?: string, simple?: string}} Glyph
 *   'bare' is a consonant without inherent vowel (Malayalam chillus, Bengali khanda ta, Tamil aytham);
 *   'carrier' is a vowel bearer with no sound of its own (Gurmukhi iri and ura);
 *   'word' is a sign read as a whole word (om).
 */

/*
 * The Indic blocks of Unicode share one layout inherited from ISCII: the same offset from the start of the block
 * is the same sound in every script. Offsets a script does not use are unassigned and are skipped when the
 * script's table is built.
 */
const LAYOUT_VOWELS_AT = 0x05;
const LAYOUT_VOWELS = ['a', 'ā', 'i', 'ī', 'u', 'ū', VOCALIC_R, VOCALIC_L, 'ê', 'e', 'ē', 'ai', 'ô', 'o', 'ō', 'au'];
const LAYOUT_CONSONANTS_AT = 0x15;
const LAYOUT_CONSONANTS = 'k kh g gh ṅ c ch j jh ñ ṭ ṭh ḍ ḍh ṇ t th d dh n ṉ p ph b bh m y r ṟ l ḷ ḻ v ś ṣ s h'.split(' ');
const LAYOUT_SIGNS_AT = 0x3e;
const LAYOUT_SIGNS = ['ā', 'i', 'ī', 'u', 'ū', VOCALIC_R, VOCALIC_RR, 'ê', 'e', 'ē', 'ai', 'ô', 'o', 'ō', 'au'];
/** @type {[number, GlyphKind, string?][]} */
const LAYOUT_OTHERS = [
  [0x01, 'candrabindu'], [0x02, 'anusvara'], [0x03, 'visarga'], [0x3c, 'nukta'], [0x3d, 'avagraha'], [0x4d, 'virama'],
  [0x50, 'word', 'ōṁ'],
  [0x55, 'skip'], [0x56, 'skip'], [0x57, 'skip'], // length marks: the second half of two-part vowel signs
  [0x60, 'vowel', VOCALIC_RR], [0x61, 'vowel', VOCALIC_LL], [0x62, 'sign', VOCALIC_L], [0x63, 'sign', VOCALIC_LL],
];

/**
 * @typedef {Object} BrahmicScript
 * @property {number} [base]      first code point of the block, for scripts that follow the shared layout
 * @property {string} lang        language assumed when the caller names none that is written in this script
 * @property {Record<string, string>} [nukta]   consonant (ISO) → the consonant it becomes with a nukta
 * @property {Record<string, [GlyphKind, string?, string?]>} [glyphs]   this script's own letters: [kind, iso, simple]
 * @property {Record<string, string>} [simple]  'simple' spellings that differ from the family's
 * @property {boolean} [finalViramaVowel]       a word-final virama is a short vowel, not silence (Malayalam)
 */

/** @type {Record<string, BrahmicScript>} */
const BRAHMIC_SCRIPTS = {
  Deva: {
    base: 0x0900, lang: 'hi',
    nukta: { k: 'q', kh: ISO_KHA_NUKTA, g: 'ġ', j: 'z', 'ḍ': 'ṛ', 'ḍh': 'ṛh', ph: 'f', y: 'ẏ' },
    glyphs: { 'ॲ': ['vowel', 'ê'], 'ऄ': ['vowel', 'a'] },
    // ड़ ढ़ are flaps; everyday Hindi spells them d / dh (ladka, padhna).
    simple: { 'ṛ': 'd', 'ṛh': 'dh' },
  },
  Beng: {
    base: 0x0980, lang: 'bn',
    nukta: { 'ḍ': 'ṛ', 'ḍh': 'ṛh', y: 'ẏ' },
    glyphs: { 'ৎ': ['bare', 't'], 'ৰ': ['consonant', 'r'], 'ৱ': ['consonant', 'v', 'w'] },
    simple: { 'ṛ': 'r', 'ṛh': 'rh' },
  },
  Guru: {
    base: 0x0a00, lang: 'pa',
    nukta: { kh: ISO_KHA_NUKTA, g: 'ġ', j: 'z', ph: 'f', s: 'ś', l: 'ḷ' },
    glyphs: {
      'ੰ': ['anusvara'], 'ੱ': ['geminate'], 'ੲ': ['carrier'], 'ੳ': ['carrier'], 'ੜ': ['consonant', 'ṛ'],
      'ੴ': ['word', 'ik ōaṅkār', 'ik onkar'],
    },
    simple: { 'ṛ': 'd', 'ṛh': 'dh' },
  },
  Gujr: { base: 0x0a80, lang: 'gu', nukta: { j: 'z', ph: 'f' } },
  Orya: {
    base: 0x0b00, lang: 'or',
    nukta: { 'ḍ': 'ṛ', 'ḍh': 'ṛh' },
    glyphs: { 'ୟ': ['consonant', 'ẏ'], 'ୱ': ['consonant', 'v', 'w'] },
    simple: { 'ṛ': 'r', 'ṛh': 'rh' },
  },
  Taml: { base: 0x0b80, lang: 'ta', glyphs: { 'ஃ': ['bare', 'ḵ'] } },
  Telu: {
    base: 0x0c00, lang: 'te',
    glyphs: { '\u0c00': ['candrabindu'], 'ౘ': ['consonant', 'ts'], 'ౙ': ['consonant', 'dz'], 'ౚ': ['consonant', 'ṟ'] },
  },
  Knda: { base: 0x0c80, lang: 'kn', nukta: { j: 'z', ph: 'f' }, glyphs: { 'ೞ': ['consonant', 'ḻ'] } },
  Mlym: {
    base: 0x0d00, lang: 'ml',
    glyphs: {
      '\u0d00': ['anusvara'], 'ഺ': ['consonant', 'ṯ'], '\u0d3b': ['virama'], '\u0d3c': ['virama'], 'ൎ': ['bare', 'r'],
      'ൺ': ['bare', 'ṇ'], 'ൻ': ['bare', 'n'], 'ർ': ['bare', 'r'], 'ൽ': ['bare', 'l'], 'ൾ': ['bare', 'ḷ'], 'ൿ': ['bare', 'k'],
      'ൔ': ['bare', 'm'], 'ൕ': ['bare', 'y'], 'ൖ': ['bare', 'ḻ'],
    },
    // Everyday Malayalam writes ഞ as nj (njaan).
    simple: { 'ñ': 'nj' },
    finalViramaVowel: true,
  },
  // Sinhala does not follow the shared layout: its whole table is explicit.
  Sinh: { lang: 'si', glyphs: sinhalaGlyphs() },
};

/** @returns {Record<string, [GlyphKind, string?, string?]>} */
function sinhalaGlyphs() {
  /** @type {Record<string, [GlyphKind, string?, string?]>} */
  const glyphs = { 'ං': ['anusvara'], 'ඃ': ['visarga'], '්': ['virama'] };
  const vowels = ['a', 'ā', 'æ', 'ǣ', 'i', 'ī', 'u', 'ū', VOCALIC_R, VOCALIC_RR, VOCALIC_L, VOCALIC_LL, 'e', 'ē', 'ai', 'o', 'ō', 'au'];
  Array.from('අආඇඈඉඊඋඌඍඎඏඐඑඒඓඔඕඖ').forEach((ch, i) => { glyphs[ch] = ['vowel', vowels[i]]; });
  const consonants = {
    'ක': 'k', 'ඛ': 'kh', 'ග': 'g', 'ඝ': 'gh', 'ඞ': 'ṅ', 'ඟ': PRENASAL.g, 'ච': 'c', 'ඡ': 'ch', 'ජ': 'j', 'ඣ': 'jh',
    'ඤ': 'ñ', 'ඥ': 'jñ', 'ඦ': PRENASAL.j, 'ට': 'ṭ', 'ඨ': 'ṭh', 'ඩ': 'ḍ', 'ඪ': 'ḍh', 'ණ': 'ṇ', 'ඬ': PRENASAL.dd,
    'ත': 't', 'ථ': 'th', 'ද': 'd', 'ධ': 'dh', 'න': 'n', 'ඳ': PRENASAL.d, 'ප': 'p', 'ඵ': 'ph', 'බ': 'b', 'භ': 'bh',
    'ම': 'm', 'ඹ': PRENASAL.b, 'ය': 'y', 'ර': 'r', 'ල': 'l', 'ව': 'v', 'ශ': 'ś', 'ෂ': 'ṣ', 'ස': 's', 'හ': 'h', 'ළ': 'ḷ',
    'ෆ': 'f',
  };
  for (const [ch, iso] of Object.entries(consonants)) glyphs[ch] = ['consonant', iso];
  const signs = {
    'ා': 'ā', 'ැ': 'æ', 'ෑ': 'ǣ', 'ි': 'i', 'ී': 'ī', 'ු': 'u', 'ූ': 'ū', 'ෘ': VOCALIC_R, 'ෙ': 'e', 'ේ': 'ē', 'ෛ': 'ai',
    'ො': 'o', 'ෝ': 'ō', 'ෞ': 'au', 'ෟ': VOCALIC_L, 'ෲ': VOCALIC_RR, 'ෳ': VOCALIC_LL,
  };
  for (const [ch, iso] of Object.entries(signs)) glyphs[ch] = ['sign', iso];
  return glyphs;
}

const UNASSIGNED = /^\p{Cn}$/u;

/** @type {Map<string, Map<number, Glyph>>} built on first use */
const GLYPH_TABLES = new Map();

/** @param {string} scriptCode @returns {Map<number, Glyph>} */
function glyphTable(scriptCode) {
  let table = GLYPH_TABLES.get(scriptCode);
  if (table) return table;
  table = new Map();
  const script = BRAHMIC_SCRIPTS[scriptCode];
  if (script.base !== undefined) {
    /** @param {number} offset @param {GlyphKind} kind @param {string} [iso] */
    const place = (offset, kind, iso) => {
      const cp = script.base + offset;
      if (!UNASSIGNED.test(String.fromCodePoint(cp))) table.set(cp, { kind, iso });
    };
    LAYOUT_VOWELS.forEach((iso, i) => place(LAYOUT_VOWELS_AT + i, 'vowel', iso));
    LAYOUT_CONSONANTS.forEach((iso, i) => place(LAYOUT_CONSONANTS_AT + i, 'consonant', iso));
    LAYOUT_SIGNS.forEach((iso, i) => place(LAYOUT_SIGNS_AT + i, 'sign', iso));
    for (const [offset, kind, iso] of LAYOUT_OTHERS) place(offset, kind, iso);
  }
  for (const [ch, [kind, iso, simple]] of Object.entries(script.glyphs ?? {})) {
    table.set(ch.codePointAt(0), { kind, iso, simple });
  }
  GLYPH_TABLES.set(scriptCode, table);
  return table;
}

/**
 * One sound (or sign) of a word.
 * @typedef {Object} Phone
 * @property {'c'|'v'|'anusvara'|'candrabindu'|'visarga'|'avagraha'|'geminate'|'word'|'literal'} kind
 * @property {string} iso        ISO 15919 spelling; for 'literal', the untouched source character
 * @property {string} [simple]   'simple' spelling when the letter has one of its own
 * @property {boolean} [inherent]  a vowel that was not written: the consonant's inherent a
 * @property {boolean} [silent]    an inherent vowel that is not pronounced (schwa deletion)
 */

/**
 * Step 1: code points of one word → phones.
 * @param {string} word        NFC text of one script
 * @param {string} scriptCode
 * @returns {Phone[]}
 */
function readBrahmic(word, scriptCode) {
  const script = BRAHMIC_SCRIPTS[scriptCode];
  const table = glyphTable(scriptCode);
  const cps = Array.from(word, (ch) => ch.codePointAt(0));
  /** @type {Phone[]} */
  const phones = [];
  let i = 0;
  const skipJoiners = () => { while (cps[i] === ZWJ || cps[i] === ZWNJ) i += 1; };
  /** @param {GlyphKind} kind */
  const nextIs = (kind) => table.get(cps[i])?.kind === kind;

  while (i < cps.length) {
    const cp = cps[i];
    const glyph = table.get(cp);
    i += 1;
    if (!glyph) {
      if (cp !== ZWJ && cp !== ZWNJ) phones.push({ kind: 'literal', iso: String.fromCodePoint(cp) });
      continue;
    }
    switch (glyph.kind) {
      case 'consonant': {
        let iso = glyph.iso;
        if (nextIs('nukta')) { iso = script.nukta?.[iso] ?? iso; i += 1; }
        phones.push({ kind: 'c', iso, simple: iso === glyph.iso ? glyph.simple : undefined });
        skipJoiners();
        if (nextIs('virama')) {
          i += 1;
          skipJoiners();
          if (script.finalViramaVowel && i >= cps.length) phones.push({ kind: 'v', iso: HALF_U });
        } else if (nextIs('sign')) {
          phones.push({ kind: 'v', iso: table.get(cps[i]).iso });
          i += 1;
          // Malayalam also writes the half-u as the u sign followed by a virama.
          if (script.finalViramaVowel && nextIs('virama') && i + 1 >= cps.length) { phones[phones.length - 1].iso = HALF_U; i += 1; }
        } else {
          phones.push({ kind: 'v', iso: 'a', inherent: true });
        }
        break;
      }
      case 'bare':
        phones.push({ kind: 'c', iso: glyph.iso });
        break;
      case 'vowel':
      case 'carrier':
        // A vowel sign written on a vowel letter or on a carrier replaces it (ਇ = ੲ + ਿ, अॅ).
        if (nextIs('sign')) { phones.push({ kind: 'v', iso: table.get(cps[i]).iso }); i += 1; }
        else if (glyph.kind === 'vowel') phones.push({ kind: 'v', iso: glyph.iso });
        break;
      case 'sign':
        phones.push({ kind: 'v', iso: glyph.iso });
        break;
      case 'anusvara': case 'candrabindu': case 'visarga': case 'avagraha': case 'geminate':
        phones.push({ kind: glyph.kind, iso: '' });
        break;
      case 'word':
        phones.push({ kind: 'word', iso: glyph.iso, simple: glyph.simple });
        break;
      default: // virama without a consonant, stray nukta, length marks: nothing to say
        break;
    }
  }
  return phones;
}

/**
 * How a language pronounces and habitually spells its Brahmic script.
 * @typedef {Object} BrahmicLanguage
 * @property {string} script
 * @property {{medial: boolean, afterCluster: 'keep'|'glides'}|null} schwa
 *   null: every inherent vowel is spoken. Otherwise the word-final one is dropped; `medial` also drops those in
 *   the VC_CV environment; `afterCluster` says when a final one survives after a conjunct.
 * @property {'n'|'m'|'ng'} nasal       a nasal mark with no consonant after it (हैं → hain, నమస్కారం → …ram)
 * @property {boolean} [velarAnusvara]  the anusvara is always ng (Bengali ং)
 * @property {string} jn                the conjunct jñ: gyaan / dnyaan / gnaan / jnaana
 * @property {string} [vocalicR]        ऋ when it is not "ri"
 * @property {Record<string, string>} [simple]   further 'simple' spellings of this language
 */

/** @type {Record<string, BrahmicLanguage>} */
const BRAHMIC_LANGUAGES = {
  hi: { script: 'Deva', schwa: { medial: true, afterCluster: 'glides' }, nasal: 'n', jn: 'gy' },
  mr: { script: 'Deva', schwa: { medial: true, afterCluster: 'keep' }, nasal: 'n', jn: 'dny', vocalicR: 'ru' },
  ne: { script: 'Deva', schwa: { medial: true, afterCluster: 'keep' }, nasal: 'n', jn: 'gy' },
  sa: { script: 'Deva', schwa: null, nasal: 'm', jn: 'jn' },
  pi: { script: 'Deva', schwa: null, nasal: 'm', jn: 'jn' },
  bn: { script: 'Beng', schwa: { medial: true, afterCluster: 'keep' }, nasal: 'n', velarAnusvara: true, jn: 'gy' },
  // Assamese has no affricates: চ and ছ are both s.
  as: { script: 'Beng', schwa: { medial: true, afterCluster: 'keep' }, nasal: 'n', velarAnusvara: true, jn: 'gy', simple: { c: 's', ch: 's' } },
  pa: { script: 'Guru', schwa: { medial: true, afterCluster: 'glides' }, nasal: 'n', jn: 'gy' },
  gu: { script: 'Gujr', schwa: { medial: true, afterCluster: 'glides' }, nasal: 'n', jn: 'gn', vocalicR: 'ru' },
  // Odia speaks its medial inherent vowels; only the final one is dropped, as people do when they type.
  or: { script: 'Orya', schwa: { medial: false, afterCluster: 'keep' }, nasal: 'n', jn: 'gy', vocalicR: 'ru' },
  ta: { script: 'Taml', schwa: null, nasal: 'm', jn: 'jn' },
  te: { script: 'Telu', schwa: null, nasal: 'm', jn: 'jn' },
  kn: { script: 'Knda', schwa: null, nasal: 'm', jn: 'jn' },
  ml: { script: 'Mlym', schwa: null, nasal: 'm', jn: 'jn' },
  si: { script: 'Sinh', schwa: null, nasal: 'n', jn: 'gn' },
};

/** @param {string} scriptCode @param {string} lang @returns {BrahmicLanguage} */
function brahmicLanguage(scriptCode, lang) {
  const named = BRAHMIC_LANGUAGES[lang];
  return named?.script === scriptCode ? named : BRAHMIC_LANGUAGES[BRAHMIC_SCRIPTS[scriptCode].lang];
}

const GLIDES = new Set(['y', 'r', 'l', 'v']);
/** After these vowels a final "y" cannot stand alone: प्रिय is priya, भारतीय is …eeya (but समय is samay). */
const VOWELS_KEEPING_FINAL_YA = new Set(['i', 'ī', 'ū', 'ē', VOCALIC_R]);

/** @param {Phone|undefined} phone */
const isSpokenVowel = (phone) => phone?.kind === 'v' && !phone.silent;
/** A nasal mark or visarga belongs to the vowel before it: the syllable still ends in a vowel sound. @param {Phone|undefined} phone */
const endsInVowelSound = (phone) => isSpokenVowel(phone) || phone?.kind === 'anusvara' || phone?.kind === 'candrabindu' || phone?.kind === 'visarga';

/**
 * Step 2: mark the inherent vowels a Hindi-like language writes but does not speak.
 *   final   कमल → kamal; kept in one-syllable words (न → na), after a conjunct where the language keeps it
 *           (मित्र → mitra) and in …iya (प्रिय → priya)
 *   medial  right to left, in the environment vowel–consonant–_–consonant–vowel: समझना → samajhna, लड़का → ladka
 * @param {Phone[]} phones  modified in place
 * @param {NonNullable<BrahmicLanguage['schwa']>} rule
 */
function silenceSchwas(phones, rule) {
  const last = phones.length - 1;
  const final = phones[last];
  if (final?.inherent && phones[last - 1]?.kind === 'c' && phones.some((p, i) => i !== last && p.kind === 'v')) {
    const consonant = phones[last - 1].iso;
    const before = phones[last - 2];
    const kept = before?.kind === 'c'
      ? rule.afterCluster === 'keep' || GLIDES.has(consonant)
      : consonant === 'y' && before?.kind === 'v' && VOWELS_KEEPING_FINAL_YA.has(before.iso);
    if (!kept && endsInVowelSound(before) || (!kept && before?.kind === 'c')) final.silent = true;
  }
  if (!rule.medial) return;
  for (let i = last - 1; i >= 2; i -= 1) {
    const phone = phones[i];
    if (!phone.inherent) continue;
    const opensAfterVowel = phones[i - 1].kind === 'c' && endsInVowelSound(phones[i - 2]);
    const nextSyllableFollows = phones[i + 1]?.kind === 'c' && isSpokenVowel(phones[i + 2]);
    if (opensAfterVowel && nextSyllableFollows) phone.silent = true;
  }
}

/** 'simple' spellings shared by the whole family (ISO 15919 → everyday Latin). Anything absent is spelled as in ISO. */
const SIMPLE_CONSONANTS = {
  c: 'ch', ch: 'chh', 'ṭ': 't', 'ṭh': 'th', 'ḍ': 'd', 'ḍh': 'dh', 'ṇ': 'n', 'ṅ': 'ng', 'ñ': 'ny', 'ś': 'sh', 'ṣ': 'sh',
  'ḷ': 'l', 'ḻ': 'zh', 'ṟ': 'r', 'ṉ': 'n', 'ṯ': 't', 'ṛ': 'r', 'ṛh': 'rh', [ISO_KHA_NUKTA]: 'kh', 'ġ': 'g', 'ẏ': 'y',
  'ḵ': 'h', [PRENASAL.g]: 'ng', [PRENASAL.j]: 'nj', [PRENASAL.dd]: 'nd', [PRENASAL.d]: 'nd', [PRENASAL.b]: 'mb',
};
const SIMPLE_VOWELS = {
  'ā': 'aa', 'ī': 'ee', 'ū': 'oo', 'ē': 'e', 'ō': 'o', 'ê': 'e', 'ô': 'o', 'æ': 'ae', 'ǣ': 'aae', [HALF_U]: 'u',
  [VOCALIC_R]: 'ri', [VOCALIC_RR]: 'ree', [VOCALIC_L]: 'li', [VOCALIC_LL]: 'lee',
};

const VELARS = new Set(['k', 'kh', 'g', 'gh']);
const PALATALS = new Set(['c', 'ch', 'j', 'jh']);
const LABIALS = new Set(['p', 'ph', 'b', 'bh', 'm', PRENASAL.b]);
const NASALS = new Set(['ṅ', 'ñ', 'ṇ', 'n', 'ṉ', 'm']);

/**
 * Two letters that 'simple' spells as one sound: [first, second, merged ISO name].
 * ज्ञ is gy/dny/gn by language (see BrahmicLanguage.jn); Tamil ஃப is f.
 */
const SIMPLE_MERGES = [['j', 'ñ', 'jñ'], ['ḵ', 'p', 'f']];

/** @param {Phone[]} phones @returns {Phone[]} */
function mergeForSimple(phones) {
  /** @type {Phone[]} */
  const merged = [];
  for (let i = 0; i < phones.length; i += 1) {
    const phone = phones[i];
    const next = phones[i + 1];
    const merge = phone.kind === 'c' && next?.kind === 'c' && SIMPLE_MERGES.find(([a, b]) => a === phone.iso && b === next.iso);
    if (merge) { merged.push({ kind: 'c', iso: merge[2] }); i += 1; } else merged.push(phone);
  }
  return merged;
}

/** The consonant written directly before/after position i, with no vowel in between (a conjunct). */
const clusterBefore = (/** @type {Phone[]} */ phones, /** @type {number} */ i) => (phones[i - 1]?.kind === 'c' ? phones[i - 1].iso : null);
const clusterAfter = (/** @type {Phone[]} */ phones, /** @type {number} */ i) => (phones[i + 1]?.kind === 'c' ? phones[i + 1].iso : null);

/** Tamil writes one letter for each pair of stops; which one is heard depends on where it stands: [voiceless, voiced]. */
const TAMIL_STOPS = { k: ['k', 'g'], c: ['ch', 'j'], 'ṭ': ['t', 'd'], t: ['t', 'd'], p: ['p', 'b'] };
const TAMIL_VOICING_SONORANTS = new Set(['y', 'r', 'l', 'ḷ', 'ḻ']);

/**
 * Tamil stops and ற in the 'simple' style.
 *   doubled → voiceless (வணக்கம் vanakkam); after a nasal → voiced (எங்கே enge, தம்பி tambi);
 *   between vowels and after y/r/l → voiced (படம் padam, அவர்கள் avargal); elsewhere voiceless.
 *   ச is s at the start of a word and between vowels. ற்ற is tr, ன்ற is ndr.
 * @param {Phone[]} phones @param {number} i
 * @returns {string|null} null when the consonant needs no Tamil-specific spelling
 */
function tamilConsonant(phones, i) {
  const iso = phones[i].iso;
  const before = clusterBefore(phones, i);
  const after = clusterAfter(phones, i);
  if (iso === 'ṟ') {
    if (after === 'ṟ') return 't';
    if (before === 'ṉ' || before === 'n') return 'dr';
    return 'r';
  }
  const stop = TAMIL_STOPS[iso];
  if (!stop) return null;
  const [voiceless, voiced] = stop;
  if (before === iso || after === iso) return voiceless;
  if (NASALS.has(before) || TAMIL_VOICING_SONORANTS.has(before)) return voiced;
  if (before) return voiceless;
  const betweenVowels = phones[i - 1]?.kind === 'v' && phones[i + 1]?.kind === 'v';
  if (iso === 'c') return 's';
  return betweenVowels ? voiced : voiceless;
}

/**
 * A consonant in the 'simple' style, with the spelling habits that depend on its neighbours.
 * @param {Phone[]} phones @param {number} i
 * @param {string} scriptCode @param {BrahmicLanguage} language
 * @returns {string}
 */
function simpleConsonant(phones, i, scriptCode, language) {
  const phone = phones[i];
  const iso = phone.iso;
  const before = clusterBefore(phones, i);
  const after = clusterAfter(phones, i);
  if (iso === 'jñ') return language.jn;
  if (scriptCode === 'Taml') {
    const tamil = tamilConsonant(phones, i);
    if (tamil !== null) return tamil;
  }
  // A nasal before a stop of its own class is just "n": अङ्क ank, पञ्च panch; doubled it is written once.
  if (iso === 'ṅ' && VELARS.has(after)) return 'n';
  if (iso === 'ñ' && PALATALS.has(after)) return 'n';
  if ((iso === 'ṅ' || iso === 'ñ') && after === iso) return '';
  if (scriptCode === 'Mlym' && iso === 'ṟ') {
    // റ്റ is tt and ന്റ is nt (എന്റെ ente).
    if (after === 'ṟ' || before === 'ṟ' || before === 'n' || before === 'ṉ') return 't';
  }
  if (scriptCode === 'Beng' || scriptCode === 'Orya') {
    // য is j, but y as the second member of a conjunct (ya-phala); ব under another consonant is w (স্বাগত swagat).
    if (iso === 'y') return before ? 'y' : 'j';
    if (iso === 'b' && before && before !== 'm' && before !== 'b') return 'w';
  }
  const script = BRAHMIC_SCRIPTS[scriptCode];
  return phone.simple ?? language.simple?.[iso] ?? script.simple?.[iso] ?? SIMPLE_CONSONANTS[iso] ?? iso;
}

/** The unaspirated partner that a doubled consonant starts with (ਅੱਛਾ: c + ch). @param {string} iso */
const unaspirated = (iso) => (iso.length > 1 && iso.endsWith('h') ? iso.slice(0, -1) : iso);

/**
 * Step 3: phones → Latin.
 * @param {Phone[]} phones @param {string} scriptCode @param {BrahmicLanguage} language @param {Style} style
 * @returns {string}
 */
function spellBrahmic(phones, scriptCode, language, style) {
  const simple = style === 'simple';
  const list = simple ? mergeForSimple(phones) : phones;
  let out = '';
  for (let i = 0; i < list.length; i += 1) {
    const phone = list[i];
    if (phone.silent) continue;
    const after = clusterAfter(list, i);
    switch (phone.kind) {
      case 'c':
        out += simple ? simpleConsonant(list, i, scriptCode, language) : phone.iso;
        break;
      case 'v':
        if (!simple) out += phone.iso;
        else out += (phone.iso === VOCALIC_R && language.vocalicR) || SIMPLE_VOWELS[phone.iso] || phone.iso;
        break;
      case 'anusvara':
      case 'candrabindu':
        if (!simple) out += phone.kind === 'anusvara' ? ISO_ANUSVARA : ISO_CANDRABINDU;
        else if (phone.kind === 'anusvara' && language.velarAnusvara) out += 'ng';
        else if (!after) out += language.nasal;
        else out += LABIALS.has(after) ? 'm' : 'n';
        break;
      case 'visarga':
        out += simple ? 'h' : ISO_VISARGA;
        break;
      case 'avagraha':
        out += simple ? '' : ISO_AVAGRAHA;
        break;
      case 'geminate':
        if (after) out += simple ? simpleConsonant([{ kind: 'c', iso: unaspirated(after) }], 0, scriptCode, language) : unaspirated(after);
        break;
      case 'word':
        out += simple ? phone.simple ?? 'om' : phone.iso;
        break;
      default:
        out += phone.iso;
    }
  }
  return out;
}

/** Bengali spells the vowel of "app" as a + ya-phala + aa (অ্যাপ). */
const BENGALI_AE = /[অএ]\u09cd\u09af\u09be/gu;

/** @param {string} scriptCode @returns {Transliterator} */
function brahmicTransliterator(scriptCode) {
  return (run, ctx) => {
    const language = brahmicLanguage(scriptCode, ctx.lang);
    let word = run.normalize('NFC');
    if (scriptCode === 'Beng') word = word.replace(BENGALI_AE, 'এ');
    const phones = readBrahmic(word, scriptCode);
    if (language.schwa) silenceSchwas(phones, language.schwa);
    return spellBrahmic(phones, scriptCode, language, ctx.style);
  };
}

/* ==================================================================================================================
 * Dispatch: split the text into runs of one script, transliterate the runs we can, keep the rest
 * ================================================================================================================ */

/**
 * Transliterators by ISO 15919 script code. Hira and Kana share one; Han and Thai are absent on purpose
 * (reading them needs a dictionary).
 * @type {Record<string, Transliterator>}
 */
const TRANSLITERATORS = {};
for (const scriptCode of Object.keys(BRAHMIC_SCRIPTS)) TRANSLITERATORS[scriptCode] = brahmicTransliterator(scriptCode);

/** Scripts whose romanisation is a consonantal approximation (short vowels are not written). */
const APPROXIMATE_SCRIPTS = new Set(['Arab', 'Hebr']);

/**
 * Code point ranges → the transliterator that owns them. Ranges, not Script property escapes, because a run
 * also needs the script's own signs that Unicode classifies as Common or Inherited (ー, tatweel, harakat).
 * @type {[number, number, string][]}
 */
const SCRIPT_RANGES = [
  [0x0370, 0x03ff, 'Grek'], [0x1f00, 0x1fff, 'Grek'],
  [0x0400, 0x052f, 'Cyrl'], [0x1c80, 0x1c8f, 'Cyrl'], [0x2de0, 0x2dff, 'Cyrl'], [0xa640, 0xa69f, 'Cyrl'],
  [0x0590, 0x05ff, 'Hebr'], [0xfb1d, 0xfb4f, 'Hebr'],
  [0x0600, 0x06ff, 'Arab'], [0x0750, 0x077f, 'Arab'], [0x08a0, 0x08ff, 'Arab'], [0xfb50, 0xfdff, 'Arab'], [0xfe70, 0xfefc, 'Arab'],
  [0x0900, 0x097f, 'Deva'], [0x0980, 0x09ff, 'Beng'], [0x0a00, 0x0a7f, 'Guru'], [0x0a80, 0x0aff, 'Gujr'],
  [0x0b00, 0x0b7f, 'Orya'], [0x0b80, 0x0bff, 'Taml'], [0x0c00, 0x0c7f, 'Telu'], [0x0c80, 0x0cff, 'Knda'],
  [0x0d00, 0x0d7f, 'Mlym'], [0x0d80, 0x0dff, 'Sinh'],
  [0x1100, 0x11ff, 'Hang'], [0x3130, 0x318f, 'Hang'], [0xa960, 0xa97f, 'Hang'], [0xac00, 0xd7ff, 'Hang'],
  [0x3041, 0x309f, 'Kana'], [0x30a0, 0x30ff, 'Kana'], [0x31f0, 0x31ff, 'Kana'], [0xff66, 0xff9f, 'Kana'],
];

/** First code point of each run of native digits 0–9 in the scripts handled here. */
const DIGIT_ZEROS = [0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0de6];

/** Script-specific punctuation with an exact ASCII counterpart. */
const PUNCTUATION = new Map(Object.entries({
  '।': '.', '॥': '.', '॰': '.', '෴': '.',
  '،': ',', '؛': ';', '؟': '?', '۔': '.', '٪': '%', '٫': '.', '٬': ',',
}));

const COMBINING_MARK = /^\p{M}$/u;

/** @param {number} cp @returns {string|null} ASCII digit for a native digit of a handled script */
function asciiDigit(cp) {
  for (const zero of DIGIT_ZEROS) if (cp >= zero && cp <= zero + 9) return String(cp - zero);
  return null;
}

/** @param {number} cp @returns {string|null} script code of the transliterator that owns this code point */
function ownerOf(cp) {
  if (cp < 0x0370) return null;
  for (const [from, to, scriptCode] of SCRIPT_RANGES) if (cp >= from && cp <= to) return scriptCode;
  return null;
}

/**
 * @param {string} text
 * @returns {{owner: string|null, text: string}[]} maximal runs; owner null = not ours, keep (after digit/punctuation mapping)
 */
function splitRuns(text) {
  /** @type {{owner: string|null, text: string}[]} */
  const runs = [];
  let current = null;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    let owner = null;
    let piece = ch;
    const replacement = PUNCTUATION.get(ch) ?? asciiDigit(cp);
    if (replacement !== null && replacement !== undefined) piece = replacement;
    else {
      owner = ownerOf(cp);
      // Joiners and combining marks stay with the letters they modify.
      if (!owner && current?.owner && (cp === ZWJ || cp === ZWNJ || COMBINING_MARK.test(ch))) owner = current.owner;
    }
    if (current && current.owner === owner) current.text += piece;
    else { current = { owner, text: piece }; runs.push(current); }
  }
  return runs;
}

/** Languages a transliterator tells apart, per script; the first is the default. */
const SCRIPT_LANGUAGES = {
  Cyrl: ['ru', 'uk', 'bg', 'sr', 'mk', 'be'],
  Arab: ['ar', 'fa', 'ur', 'ps', 'sd', 'ckb', 'ug', 'ks'],
  Beng: ['bn', 'as'],
};

/** @param {string|null|undefined} tag @returns {string} primary language subtag, lower-case ('' when absent) */
function baseLanguage(tag) {
  return typeof tag === 'string' ? tag.trim().split(/[-_]/)[0].toLowerCase() : '';
}

/**
 * The language to read a run of `scriptCode` in: the caller's when it is written in that script, otherwise a
 * guess from the text for the scripts where it changes the spelling, otherwise the script's main language.
 * @param {string} scriptCode @param {string} lang @param {string} text
 * @returns {string}
 */
function languageFor(scriptCode, lang, text) {
  const options = SCRIPT_LANGUAGES[scriptCode];
  if (!options) return lang;
  if (options.includes(lang)) return lang;
  return guessLanguage(text, options)?.lang ?? options[0];
}

/** @param {string} script @returns {string} canonical 'Xxxx' form ('' when not a script code) */
function canonicalScript(script) {
  if (typeof script !== 'string' || script.length !== 4) return '';
  return script[0].toUpperCase() + script.slice(1).toLowerCase();
}

/**
 * Whether `romanize` can turn text in this script into Latin letters. False for Latin itself (nothing to do),
 * for Han and Thai (a dictionary is needed) and for every script without a transliterator.
 * @param {string} script ISO 15924 code, case-insensitive
 * @returns {boolean}
 */
export function canRomanize(script) {
  return Object.hasOwn(TRANSLITERATORS, canonicalScript(script));
}

/**
 * Whether the romanisation of this script is only a consonantal approximation (Arabic-script, Hebrew): the UI
 * must present it as a hint.
 * @param {string} script ISO 15924 code, case-insensitive
 * @returns {boolean}
 */
export function isApproximate(script) {
  return APPROXIMATE_SCRIPTS.has(canonicalScript(script));
}

/**
 * Romanise text: every run in a script this module knows becomes Latin letters; Latin text, ASCII digits,
 * punctuation, emoji and scripts it cannot read (Han, Thai …) are returned untouched. Native digits of the
 * handled scripts become 0–9 and the danda becomes a full stop.
 *
 * @param {string} text
 * @param {string} [lang]   BCP-47 tag of the text's language; decides language-specific readings
 *                          (schwa deletion for hi/mr/…, г in ru vs uk, و in ar vs ur). Optional.
 * @param {{style?: Style}} [opts]  'simple' (default) or 'iso'
 * @returns {string}
 */
export function romanize(text, lang, opts) {
  if (typeof text !== 'string' || text === '') return '';
  /** @type {Style} */
  const style = opts?.style === 'iso' ? 'iso' : 'simple';
  const named = baseLanguage(lang);
  /** @type {Map<string, string>} */
  const languages = new Map();
  let out = '';
  for (const run of splitRuns(text)) {
    const transliterate = run.owner && TRANSLITERATORS[run.owner];
    if (!transliterate) { out += run.text; continue; }
    if (!languages.has(run.owner)) languages.set(run.owner, languageFor(run.owner, named, text));
    const before = out === '' ? '' : Array.from(out.slice(-2)).pop();
    out += transliterate(run.text, { style, lang: languages.get(run.owner), before }).normalize('NFC');
  }
  return out;
}
