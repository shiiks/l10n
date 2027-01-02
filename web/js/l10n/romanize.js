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
 *                       (Serbian is the one exception: its own Latin alphabet has č ć š ž đ, and readers expect them.)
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
    glyphs: {
      'ॲ': ['vowel', 'ê'], 'ऄ': ['vowel', 'a'],
      // Sindhi implosives, read as their plain partners.
      'ॻ': ['consonant', 'g'], 'ॼ': ['consonant', 'j'], 'ॾ': ['consonant', 'ḍ'], 'ॿ': ['consonant', 'b'],
    },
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
    if (!kept) final.silent = true;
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

/** Nobody doubles a long vowel at the end of a word: लड़का is ladka, पानी is paani, आलू is aalu. */
const FINAL_LONG_VOWELS = { 'ā': 'a', 'ī': 'i', 'ū': 'u' };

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
        else if (i > 0 && i === list.length - 1 && FINAL_LONG_VOWELS[phone.iso]) out += FINAL_LONG_VOWELS[phone.iso];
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

/** Bengali spells the vowel of "app" as a + ya-phala + aa (অ্যাপ); read aloud it is closest to e. */
const BENGALI_AE = /[অএ]\u09cd\u09af\u09be/gu;

/** @param {string} scriptCode @returns {Transliterator} */
function brahmicTransliterator(scriptCode) {
  return (run, ctx) => {
    const language = brahmicLanguage(scriptCode, ctx.lang);
    let word = run.normalize('NFC');
    if (scriptCode === 'Beng' && ctx.style === 'simple') word = word.replace(BENGALI_AE, 'এ');
    const phones = readBrahmic(word, scriptCode);
    if (language.schwa) silenceSchwas(phones, language.schwa);
    return spellBrahmic(phones, scriptCode, language, ctx.style);
  };
}

/* ==================================================================================================================
 * Helpers shared by the alphabets
 * ================================================================================================================ */

/**
 * Read a table written as alternating "source latin" words; "-" stands for the empty string.
 * (Keeps right-to-left letters and their Latin values readable on one line.)
 * @param {string} spec
 * @returns {Record<string, string>}
 */
function table(spec) {
  const words = spec.trim().split(/\s+/);
  /** @type {Record<string, string>} */
  const map = {};
  for (let i = 0; i + 1 < words.length; i += 2) map[words[i]] = words[i + 1] === '-' ? '' : words[i + 1];
  return map;
}

/** @param {string|undefined} ch */
const isUpperCase = (ch) => ch !== undefined && ch !== ch.toLowerCase();

/**
 * Give a Latin spelling the case of the letter(s) it stands for: Щ → Shch, and SHCH inside a word in capitals.
 * @param {string} latin  lower-case spelling
 * @param {string[]} chars source letters of the word
 * @param {number} i      index of the source letter
 * @param {number} [span] how many source letters the spelling covers
 */
function likeSource(latin, chars, i, span = 1) {
  if (!latin || !isUpperCase(chars[i])) return latin;
  const next = chars[i + span];
  const inCapitals = isUpperCase(next) || (next === undefined && isUpperCase(chars[i - 1]));
  return inCapitals ? latin.toUpperCase() : latin[0].toUpperCase() + latin.slice(1);
}

/* ==================================================================================================================
 * Cyrillic: Russian, Ukrainian, Bulgarian, Serbian (+ Macedonian, Belarusian and the Turkic/Tajik extra letters)
 *   simple: the romanisation each country uses on passports and road signs (Serbian: its own Latin alphabet)
 *   iso:    ISO 9:1995, one Latin letter per Cyrillic letter
 * ================================================================================================================ */

const CYRILLIC_ISO9 = table(`а a б b в v г g ґ g\u0300 д d ђ đ ѓ ǵ е e ё ë є ê ж ž з z ѕ ẑ и i і ì ї ï й j ј ǰ к k л l љ l\u0302
  м m н n њ n\u0302 о o п p р r с s т t ћ ć ќ ḱ у u ў ŭ ф f х h ц c ч č џ d\u0302 ш š щ ŝ ъ ʺ ы y ь ʹ э è ю û я â
  ә a\u030b ғ ġ қ ķ ң ņ ө ô ұ u\u0304 ү ù һ ḥ`);

/** Russian-based default; each language below lists only what it does differently. */
const CYRILLIC_SIMPLE = table(`а a б b в v г g ґ g д d е e ё yo ж zh з z и i й y к k л l м m н n о o п p р r с s т t у u ф f
  х kh ц ts ч ch ш sh щ shch ъ - ы y ь - э e ю yu я ya і i ї yi є ye ў w ј j љ lj њ nj ћ c ђ dj џ dzh ѓ gj ќ kj ѕ dz
  ә a ғ gh қ q ң ng ө o ұ u ү u һ h`);

const CYRILLIC_VOWELS = new Set('аеёиоуыэюяіїєў');

/**
 * @typedef {Object} CyrillicLanguage
 * @property {Record<string, string>} [letters]     spellings that differ from CYRILLIC_SIMPLE
 * @property {Record<string, string>} [initial]     spellings at the start of a word
 * @property {Record<string, string>} [afterVowel]  spellings after a vowel or a hard/soft sign
 * @property {Record<string, string>} [pairs]       two letters spelled together
 * @property {Record<string, string>} [finalPairs]  two letters spelled together at the end of a word
 */
/** @type {Record<string, CyrillicLanguage>} */
const CYRILLIC_LANGUAGES = {
  // BGN/PCGN as commonly simplified: Ельцин → Yeltsin, Достоевский → Dostoyevskiy, новый → novy.
  ru: { initial: { е: 'ye' }, afterVowel: { е: 'ye' }, pairs: { ый: 'y' } },
  // Ukrainian national system (2010): Київ → Kyiv, Запоріжжя → Zaporizhzhia.
  uk: {
    letters: table('г h ґ g и y і i ї i й i є ie ю iu я ia'),
    initial: table('ї yi й y є ye ю yu я ya'),
    pairs: { зг: 'zgh' },
  },
  // Bulgarian streamlined system: София → Sofia, Благодаря → Blagodarya, щ → sht, ъ → a.
  bg: { letters: table('х h щ sht ъ a ь y'), finalPairs: { ия: 'ia' } },
  // Serbian is digraphic; its Latin alphabet (Gaj) is what readers expect, diacritics included.
  sr: { letters: table('ж ž х h ц c ч č ш š ћ ć ђ đ џ dž ј j љ lj њ nj') },
  mk: { letters: table('х h ц c ј j') },
  be: { letters: table('г h'), initial: { е: 'ye' }, afterVowel: { е: 'ye' } },
};

const COMBINING_ACUTE = '\u0301';

/** @type {Transliterator} */
function cyrillic(run, ctx) {
  const chars = Array.from(run.normalize('NFC')).filter((ch) => ch !== COMBINING_ACUTE); // stress marks in dictionaries
  const rules = CYRILLIC_LANGUAGES[ctx.lang] ?? CYRILLIC_LANGUAGES.ru;
  const lower = chars.map((ch) => ch.toLowerCase());
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = lower[i];
    if (ctx.style === 'iso') {
      out += ch in CYRILLIC_ISO9 ? likeSource(CYRILLIC_ISO9[ch], chars, i) : chars[i];
      continue;
    }
    const pair = ch + (lower[i + 1] ?? '');
    const joined = rules.pairs?.[pair] ?? (i + 2 === chars.length ? rules.finalPairs?.[pair] : undefined);
    if (joined !== undefined) { out += likeSource(joined, chars, i, 2); i += 1; continue; }
    const previous = lower[i - 1];
    const latin = (i === 0 ? rules.initial?.[ch] : undefined)
      ?? (previous !== undefined && (CYRILLIC_VOWELS.has(previous) || previous === 'ъ' || previous === 'ь') ? rules.afterVowel?.[ch] : undefined)
      ?? rules.letters?.[ch]
      ?? CYRILLIC_SIMPLE[ch];
    out += latin === undefined ? chars[i] : likeSource(latin, chars, i);
  }
  return out;
}

/* ==================================================================================================================
 * Greek (modern): ELOT 743 with the pronunciation of the digraphs; accents and breathings are dropped
 * ================================================================================================================ */

const GREEK_SIMPLE = table('α a β v γ g δ d ε e ζ z η i θ th ι i κ k λ l μ m ν n ξ x ο o π p ρ r σ s ς s τ t υ y φ f χ ch ψ ps ω o');
/** ISO 843 keeps η and ω apart from ι and ο. */
const GREEK_ISO = { ...GREEK_SIMPLE, η: 'ī', ω: 'ō' };
const GREEK_VOICELESS = new Set('θκξπσςτφχψ');
const GREEK_DIAERESIS = '\u0308';
const GREEK_ACCENTS = new Set(['\u0301', '\u0342', '\u0300']);

/**
 * Greek letter pairs that are one sound. `at` limits a rule to the start of a word ('start') or to any other
 * position ('inside'); rules are tried in order.
 * @type {{pair: string, latin: string, at?: 'start'|'inside'}[]}
 */
const GREEK_PAIRS = [
  { pair: 'ου', latin: 'ou' },
  { pair: 'γγ', latin: 'ng' }, { pair: 'γξ', latin: 'nx' }, { pair: 'γχ', latin: 'nch' },
  { pair: 'γκ', latin: 'g', at: 'start' }, { pair: 'γκ', latin: 'gk', at: 'inside' },
  { pair: 'μπ', latin: 'b', at: 'start' }, { pair: 'μπ', latin: 'mp', at: 'inside' },
  { pair: 'ντ', latin: 'd', at: 'start' }, { pair: 'ντ', latin: 'nt', at: 'inside' },
];

/** @type {Transliterator} */
function greek(run, ctx) {
  // Decompose, then keep the letters and remember only the marks that change the reading.
  /** @type {string[]} */
  const chars = [];
  /** @type {{diaeresis?: boolean, accent?: boolean}[]} */
  const marks = [];
  for (const ch of run.normalize('NFD')) {
    if (!COMBINING_MARK.test(ch)) { chars.push(ch); marks.push({}); continue; }
    const mark = marks[marks.length - 1];
    if (!mark) continue;
    if (ch === GREEK_DIAERESIS) mark.diaeresis = true;
    else if (GREEK_ACCENTS.has(ch)) mark.accent = true;
  }
  const lower = chars.map((ch) => ch.toLowerCase());
  const letters = ctx.style === 'iso' ? GREEK_ISO : GREEK_SIMPLE;
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = lower[i];
    const next = lower[i + 1];
    // A diaeresis on the second vowel, or an accent on the first, keeps the two vowels apart (αϋ, άυ).
    const together = next !== undefined && !marks[i + 1].diaeresis && !marks[i].accent;
    if (together && ctx.style === 'simple' && next === 'υ' && (ch === 'α' || ch === 'ε' || ch === 'η')) {
      const after = lower[i + 2];
      const voiceless = after === undefined || GREEK_VOICELESS.has(after);
      out += likeSource(letters[ch] + (voiceless ? 'f' : 'v'), chars, i, 2);
      i += 1;
      continue;
    }
    const rule = together && GREEK_PAIRS.find((r) => r.pair === ch + next
      && (ctx.style === 'simple' || r.pair === 'ου')
      && (!r.at || (r.at === 'start') === (i === 0)));
    if (rule) { out += likeSource(rule.latin, chars, i, 2); i += 1; continue; }
    out += ch in letters ? likeSource(letters[ch], chars, i) : chars[i];
  }
  return out;
}

/* ==================================================================================================================
 * Hangul: Revised Romanization of Korean, computed from the arithmetic of the syllable block
 * (syllable = 0xAC00 + (initial × 21 + vowel) × 28 + final), with the standard sound changes between syllables
 * ================================================================================================================ */

const HANGUL_FIRST = 0xac00;
const HANGUL_LAST = 0xd7a3;
const HANGUL_INITIALS = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const HANGUL_VOWELS = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
/** Finals in Unicode order: (none) ㄱ ㄲ ㄳ ㄴ ㄵ ㄶ ㄷ ㄹ ㄺ ㄻ ㄼ ㄽ ㄾ ㄿ ㅀ ㅁ ㅂ ㅄ ㅅ ㅆ ㅇ ㅈ ㅊ ㅋ ㅌ ㅍ ㅎ */
/** …as pronounced at the end of a word or before a consonant (only seven sounds are possible). */
const HANGUL_FINALS = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
/** …as pronounced when a vowel follows: the final moves into the next syllable with its full value. */
const HANGUL_LINKED = ['', 'g', 'kk', 'ks', 'n', 'nj', 'n', 'd', 'r', 'lg', 'lm', 'lb', 'ls', 'lt', 'lp', 'r', 'm', 'b', 'ps', 's', 'ss', 'ng', 'j', 'ch', 'k', 't', 'p', ''];
const INITIAL = { G: 0, N: 2, D: 3, R: 5, M: 6, S: 9, NONE: 11, J: 12 };
const FINAL = { D: 7, NH: 6, LH: 15, T: 25, H: 27 };
const VOWEL = { YEO: 6, I: 20 };
/** Finals containing ㅎ: what is left of them, and how ㅎ aspirates the next ㄱ ㄷ ㅈ. */
const H_FINAL_REST = { [FINAL.H]: '', [FINAL.NH]: 'n', [FINAL.LH]: 'l' };
const ASPIRATED = { [INITIAL.G]: 'k', [INITIAL.D]: 't', [INITIAL.J]: 'ch' };
const NASALISED = { k: 'ng', t: 'n', p: 'm' };
/** Compatibility jamo typed on their own (ㅋㅋ, ㅠㅠ): consonants then vowels, in Unicode order from U+3131. */
const COMPAT_CONSONANTS = ['g', 'kk', 'gs', 'n', 'nj', 'nh', 'd', 'tt', 'r', 'lg', 'lm', 'lb', 'ls', 'lt', 'lp', 'lh', 'm', 'b', 'pp', 'bs', 's', 'ss', 'ng', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];

/** @param {string|undefined} ch @returns {{initial: number, vowel: number, final: number}|null} */
function hangulSyllable(ch) {
  const cp = ch?.codePointAt(0);
  if (cp === undefined || cp < HANGUL_FIRST || cp > HANGUL_LAST) return null;
  const index = cp - HANGUL_FIRST;
  return { initial: Math.floor(index / 588), vowel: Math.floor((index % 588) / 28), final: index % 28 };
}

/**
 * How a final and the initial of the next syllable are pronounced together.
 * @param {number} final
 * @param {{initial: number, vowel: number}|null} next
 * @returns {[string, string|null]} [spelling of the final, spelling of the next initial or null when unchanged]
 */
function hangulBoundary(final, next) {
  const sound = HANGUL_FINALS[final];
  if (!next || final === 0) return [sound, null];
  if (next.initial === INITIAL.NONE) {
    // 같이 → gachi, 굳이 → guji: ㄷ ㅌ before i / yeo are palatalised.
    const palatal = next.vowel === VOWEL.I || next.vowel === VOWEL.YEO;
    if (palatal && final === FINAL.D) return ['j', null];
    if (palatal && final === FINAL.T) return ['ch', null];
    return [HANGUL_LINKED[final], null];
  }
  if (final in H_FINAL_REST) {
    if (next.initial in ASPIRATED) return [H_FINAL_REST[final], ASPIRATED[next.initial]]; // 좋다 → jota
    if (next.initial === INITIAL.S) return [H_FINAL_REST[final], null];
  }
  if (next.initial === INITIAL.N || next.initial === INITIAL.M) {
    if (sound === 'l' && next.initial === INITIAL.N) return ['l', 'l']; // 설날 → seollal
    return [NASALISED[sound] ?? sound, null]; // 합니다 → hamnida
  }
  if (next.initial === INITIAL.R) {
    if (sound === 'n' || sound === 'l') return ['l', 'l']; // 신라 → silla
    return [NASALISED[sound] ?? sound, 'n']; // 종로 → jongno, 독립 → dongnip
  }
  return [sound, null];
}

/** @type {Transliterator} */
function hangul(run) {
  const chars = Array.from(run.normalize('NFC'));
  let out = '';
  /** @type {string|null} */
  let initialOverride = null;
  for (let i = 0; i < chars.length; i += 1) {
    const syllable = hangulSyllable(chars[i]);
    if (!syllable) {
      const compat = chars[i].codePointAt(0) - 0x3131;
      if (compat >= 0 && compat < COMPAT_CONSONANTS.length) out += COMPAT_CONSONANTS[compat];
      else if (compat >= COMPAT_CONSONANTS.length && compat < COMPAT_CONSONANTS.length + HANGUL_VOWELS.length) out += HANGUL_VOWELS[compat - COMPAT_CONSONANTS.length];
      else out += chars[i];
      initialOverride = null;
      continue;
    }
    const [final, nextInitial] = hangulBoundary(syllable.final, hangulSyllable(chars[i + 1]));
    out += (initialOverride ?? HANGUL_INITIALS[syllable.initial]) + HANGUL_VOWELS[syllable.vowel] + final;
    initialOverride = nextInitial;
  }
  return out;
}

/* ==================================================================================================================
 * Kana: Hepburn. simple = as typed (arigatou, raamen); iso = with macrons (arigatō, rāmen)
 * ================================================================================================================ */

/** @returns {Record<string, string>} hiragana → romaji */
function kanaTable() {
  /** @type {Record<string, string>} */
  const map = {};
  const rows = table('- あいうえお k かきくけこ g がぎぐげご s さしすせそ z ざじずぜぞ t たちつてと d だぢづでど n なにぬねの h はひふへほ b ばびぶべぼ p ぱぴぷぺぽ m まみむめも r らりるれろ');
  for (const [consonant, kana] of Object.entries(rows).map(([k, v]) => [k === '-' ? '' : k, v])) {
    Array.from(kana).forEach((ch, i) => { map[ch] = consonant + 'aiueo'[i]; });
  }
  return Object.assign(map, table(`し shi ち chi つ tsu ふ fu じ ji ぢ ji づ zu や ya ゆ yu よ yo わ wa ゐ i ゑ e を o ん n ゔ vu
    ぁ a ぃ i ぅ u ぇ e ぉ o ゃ ya ゅ yu ょ yo ゎ wa ゕ ka ゖ ke`));
}
const KANA = kanaTable();
/** Kana followed by a small vowel, mostly in loanwords (ファ, ティ, ウィ …). Regular ki+ya → kya is computed. */
const KANA_DIGRAPHS = table(`ふぁ fa ふぃ fi ふぇ fe ふぉ fo ふゅ fyu うぃ wi うぇ we うぉ wo ゔぁ va ゔぃ vi ゔぇ ve ゔぉ vo ゔゅ vyu
  てぃ ti でぃ di とぅ tu どぅ du てゅ tyu でゅ dyu しぇ she じぇ je ちぇ che つぁ tsa つぃ tsi つぇ tse つぉ tso いぇ ye くぁ kwa ぐぁ gwa`);
const KANA_GLIDES = { 'ゃ': 'a', 'ゅ': 'u', 'ょ': 'o' };
const SOKUON = 'っ';
const LONG_MARK = 'ー';
const MACRONS = { a: 'ā', i: 'ī', u: 'ū', e: 'ē', o: 'ō' };
/** Greetings that end in the particle は, which is read wa. */
const KANA_WA_WORDS = ['こんにちは', 'こんばんは'];
const LETTER = /^\p{L}$/u;

/** @param {string} ch one kana @returns {string} its hiragana (katakana and hiragana are 0x60 apart) */
function toHiragana(ch) {
  const cp = ch.codePointAt(0);
  return cp >= 0x30a1 && cp <= 0x30f6 ? String.fromCodePoint(cp - 0x60) : ch;
}

/**
 * Romaji of the syllable starting at index i.
 * @param {string[]} kana hiragana
 * @param {number} i
 * @returns {{latin: string, length: number}|null}
 */
function kanaSyllable(kana, i) {
  const ch = kana[i];
  const next = kana[i + 1];
  if (next !== undefined) {
    const digraph = KANA_DIGRAPHS[ch + next];
    if (digraph) return { latin: digraph, length: 2 };
    const base = KANA[ch];
    const glide = KANA_GLIDES[next];
    if (glide && base && base.length > 1 && base.endsWith('i')) {
      const stem = base.slice(0, -1);
      // shi + ya → sha, chi + yo → cho, ji + yu → ju; ki + ya → kya
      return { latin: stem + (/(sh|ch|j)$/.test(stem) ? '' : 'y') + glide, length: 2 };
    }
  }
  return KANA[ch] === undefined ? null : { latin: KANA[ch], length: 1 };
}

/** @type {Transliterator} */
function kana(run, ctx) {
  const text = run.normalize('NFKC'); // half-width katakana, and voicing marks typed separately
  const source = Array.from(text);
  const hira = source.map(toHiragana);
  const word = hira.join('');
  let out = '';
  let doubled = false;
  for (let i = 0; i < hira.length; i += 1) {
    const ch = hira[i];
    if (ch === SOKUON) { doubled = true; continue; }
    if (ch === LONG_MARK && /[aiueo]$/.test(out)) {
      const vowel = out[out.length - 1];
      out = ctx.style === 'iso' ? out.slice(0, -1) + MACRONS[vowel] : out + vowel;
      continue;
    }
    const syllable = kanaSyllable(hira, i);
    if (!syllable) { out += source[i]; doubled = false; continue; }
    let { latin } = syllable;
    const last = i + syllable.length === hira.length;
    // The topic particle は is read wa: on its own after a word, and at the end of the fixed greetings.
    if (ch === 'は' && last && (hira.length === 1 ? LETTER.test(ctx.before) : KANA_WA_WORDS.some((w) => word.endsWith(w)))) latin = 'wa';
    if (doubled && /^[^aiueo]/.test(latin)) latin = (latin.startsWith('ch') ? 't' : latin[0]) + latin;
    doubled = false;
    // ん before a vowel or y is set off so that it is not read as na, ni, nya …
    if (/n$/.test(out) && hira[i - 1] === 'ん' && /^[aiueoy]/.test(latin)) out += "'";
    out += latin;
    i += syllable.length - 1;
  }
  return ctx.style === 'iso' ? out.replace(/o[ou]/g, 'ō').replace(/uu/g, 'ū') : out;
}

/* ==================================================================================================================
 * Arabic script (Arabic, Persian, Urdu, Pashto, Sindhi, Kurdish, Uyghur …) — APPROXIMATE
 *
 * Short vowels are normally not written, so this is a consonantal reading with the long vowels filled in:
 * كتاب → ktaab. When the text carries vowel marks (harakat) they are used and the result is accurate:
 * مَرْحَبًا → marhaban.
 * ================================================================================================================ */

const ARABIC_SIMPLE = table(`ب b پ p ت t ٹ t ث th ج j چ ch ح h خ kh د d ڈ d ذ dh ر r ڑ r ز z ژ zh س s ش sh ص s ض d ط t ظ z غ gh
  ف f ق q ك k ک k ڪ k گ g ل l م m ن n ں n ه h ہ h ھ h ة a ى a ے e ۓ e ء ' أ a إ i ؤ u ئ ' آ aa
  ٺ th ٽ t ٿ th ڀ bh ٻ b ڄ j ڃ ny ڇ chh ڏ d ڊ d ڌ dh ڍ dh ڻ n ڳ g ڱ ng ڦ ph ڙ r
  ټ t ډ d ړ r ڼ n ښ sh ږ zh څ ts ځ dz ګ g ې e ۍ ai ڕ r ڵ l ۆ o ێ e ە a ڤ v ۇ u ۈ u ۋ w ڭ ng ۾ men ۽ ain`);
const ARABIC_ISO = { ...ARABIC_SIMPLE, ...table(`ث ṯ ج ǧ چ č ح ḥ خ ḫ ذ ḏ ژ ž ش š ص ṣ ض ḍ ط ṭ ظ ẓ غ ġ ء ʾ ئ ʾ آ ā ى ā ٹ ṭ ڈ ḍ ڑ ṛ ں ṉ`) };
/** Outside Arabic these letters lost their Arabic sounds. */
const ARABIC_NON_ARABIC = table('ث s ذ z ض z');

/**
 * @typedef {Object} ArabicLanguage
 * @property {{a: string, i: string, u: string}} long   'simple' spelling of the long vowels ا ي و
 * @property {string} w                                  consonantal و
 * @property {string} finalH                             silent final ه: خانه is khane in Persian, خانہ khana in Urdu
 * @property {boolean} [article]                         ال is the definite article
 * @property {Record<string, string>} [letters]
 */
/** @type {Record<string, ArabicLanguage>} */
const ARABIC_LANGUAGES = {
  ar: { long: { a: 'aa', i: 'ee', u: 'oo' }, w: 'w', finalH: 'h', article: true },
  fa: { long: { a: 'a', i: 'i', u: 'u' }, w: 'v', finalH: 'e', letters: ARABIC_NON_ARABIC },
  ur: { long: { a: 'aa', i: 'ee', u: 'o' }, w: 'v', finalH: 'a', letters: ARABIC_NON_ARABIC },
  other: { long: { a: 'aa', i: 'ee', u: 'o' }, w: 'w', finalH: 'a', letters: ARABIC_NON_ARABIC },
};
const ISO_LONG = { a: 'ā', i: 'ī', u: 'ū' };

const ALEF = 'ا';
const AYN = 'ع';
const SHADDA = '\u0651';
const ARABIC_SHORT_VOWELS = { '\u064e': 'a', '\u064f': 'u', '\u0650': 'i', '\u0670': 'a' };
const ARABIC_NUNATION = { '\u064b': 'an', '\u064c': 'un', '\u064d': 'in' };
const ARABIC_WAW = new Set(['و']);
const ARABIC_YA = new Set(['ي', 'ی']);
const ARABIC_HA = new Set(['ه', 'ہ']);
const TATWEEL = 'ـ';

/**
 * A letter with the marks written on it.
 * @typedef {{ch: string, vowel: string|null, nunation: string|null, doubled: boolean, marked: boolean}} ArabicLetter
 * @param {string} word
 * @returns {ArabicLetter[]}
 */
function arabicLetters(word) {
  /** @type {ArabicLetter[]} */
  const letters = [];
  for (const ch of word) {
    if (ch === TATWEEL) continue;
    const letter = letters[letters.length - 1];
    if (!COMBINING_MARK.test(ch)) { letters.push({ ch, vowel: null, nunation: null, doubled: false, marked: false }); continue; }
    if (!letter) continue;
    letter.marked = true;
    if (ch in ARABIC_SHORT_VOWELS) letter.vowel = ARABIC_SHORT_VOWELS[ch];
    else if (ch in ARABIC_NUNATION) letter.nunation = ARABIC_NUNATION[ch];
    else if (ch === SHADDA) letter.doubled = true;
  }
  return letters;
}

/**
 * @param {string} word one word without joiners
 * @param {ArabicLanguage} language
 * @param {Style} style
 */
function arabicWord(word, language, style) {
  const letters = arabicLetters(word);
  const consonants = style === 'iso' ? ARABIC_ISO : ARABIC_SIMPLE;
  const long = style === 'iso' ? ISO_LONG : language.long;
  /** و or ي standing for the long vowel u / i rather than the consonant w / y. @param {number} i @param {Set<string>} kind @param {string} short */
  const isLongVowel = (i, kind, short) => {
    const letter = letters[i];
    if (!letter || !kind.has(letter.ch) || i === 0 || letter.vowel || letter.nunation || letter.doubled) return false;
    const next = letters[i + 1]?.ch;
    if (next === ALEF || next === 'آ') return false; // وا, يا: consonant + long a
    const before = letters[i - 1];
    return !before.vowel || before.vowel === short; // after another short vowel it closes a diphthong: يَوْم yawm
  };
  const longU = (/** @type {number} */ i) => isLongVowel(i, ARABIC_WAW, 'u');
  const longI = (/** @type {number} */ i) => isLongVowel(i, ARABIC_YA, 'i');
  let out = '';
  let start = 0;
  let hyphenAfterFirstHalf = false;
  if (language.article && letters.length > 3 && letters[0].ch === ALEF && letters[1].ch === 'ل' && !letters[1].vowel) {
    // The article's l assimilates to a doubled "sun letter": السَّلام is as-salaam, not al-ssalaam.
    const assimilated = letters[2].doubled;
    out = assimilated ? 'a' : 'al-';
    start = 2;
    if (assimilated) hyphenAfterFirstHalf = true;
  }
  for (let i = start; i < letters.length; i += 1) {
    const letter = letters[i];
    const { ch } = letter;
    const last = i === letters.length - 1;
    // A written short vowel is part of the long vowel letter that follows it (ـَا, ـِي, ـُو).
    const absorbed = (letter.vowel === 'a' && letters[i + 1]?.ch === ALEF) || (letter.vowel === 'i' && longI(i + 1)) || (letter.vowel === 'u' && longU(i + 1));
    const tail = (letter.vowel && !absorbed ? letter.vowel : '') + (letter.nunation ?? '');
    let sound;
    if (ch === ALEF) {
      if (i === 0) sound = letter.marked ? '' : (longU(1) || longI(1) ? '' : 'a'); // a bare seat for the vowel that follows
      else sound = letter.nunation || letters[i - 1].nunation ? '' : long.a;
    } else if (ch === AYN) {
      if (style === 'iso') sound = 'ʿ';
      else sound = i === 0 ? (letter.marked || longU(1) || longI(1) ? '' : 'a') : "'";
    } else if (longU(i)) sound = long.u;
    else if (longI(i)) sound = long.i;
    else if (ARABIC_WAW.has(ch)) sound = style === 'iso' ? 'w' : language.w;
    else if (ARABIC_YA.has(ch)) sound = 'y';
    else if (ARABIC_HA.has(ch) && last && i > 0 && !letter.marked && style === 'simple' && !letters[i - 1].vowel && letters[i - 1].ch !== ALEF && !longU(i - 1)) {
      sound = language.finalH;
    } else if ((ch === 'ة' || ch === 'ى') && letters[i - 1]?.vowel === 'a') sound = '';
    else sound = (style === 'simple' ? language.letters?.[ch] : undefined) ?? consonants[ch] ?? ch;
    const link = hyphenAfterFirstHalf && i === start ? '-' : '';
    out += (letter.doubled ? sound + link + sound : sound) + tail;
  }
  return out;
}

/** @type {Transliterator} */
function arabic(run, ctx) {
  const language = ARABIC_LANGUAGES[ctx.lang] ?? ARABIC_LANGUAGES.other;
  // Presentation forms fold back to letters; a zero-width non-joiner ends a word part (Persian می‌خواهم).
  return run.normalize('NFKC').split(/[\u200c\u200d]+/u).map((part) => arabicWord(part, language, ctx.style)).join('');
}

/* ==================================================================================================================
 * Hebrew — APPROXIMATE
 *
 * Unpointed Hebrew writes consonants and a few vowel letters: שלום → shlom. Pointed text (niqqud) is read with
 * its vowels: שָׁלוֹם → shalom. iso = consonant-for-consonant transliteration (ISO 259 letters).
 * ================================================================================================================ */

const HEBREW_SIMPLE = table('ב v ג g ד d ה h ו v ז z ח ch ט t י y כ kh ך kh ל l מ m ם m נ n ן n ס s פ f ף f צ ts ץ ts ק k ר r ש sh ת t װ v ױ oy ײ ey');
const HEBREW_ISO = table('א ʾ ב b ג g ד d ה h ו w ז z ח ḥ ט ṭ י y כ k ך k ל l מ m ם m נ n ן n ס s ע ʿ פ p ף p צ ṣ ץ ṣ ק q ר r ש š ת t װ w ױ wy ײ yy');
/** ב כ פ are b k p at the start of a word or with a dagesh, v kh f otherwise. */
const HEBREW_HARD = table('ב b כ k ך k פ p ף p');
const HEBREW_VOWELS = table('\u05b0 - \u05b1 e \u05b2 a \u05b3 o \u05b4 i \u05b5 e \u05b6 e \u05b7 a \u05b8 a \u05b9 o \u05ba o \u05bb u \u05c7 o');
const HEBREW_PUNCTUATION = { '־': '-', '׳': "'", '״': '"', '׃': ':' };
const DAGESH = '\u05bc';
const SIN_DOT = '\u05c2';
const HEBREW_SILENT = new Set(['א', 'ע']);

/**
 * @typedef {{ch: string, vowel: string|null, dagesh: boolean, sin: boolean, pointed: boolean}} HebrewLetter
 * @param {string} word
 * @returns {HebrewLetter[]}
 */
function hebrewLetters(word) {
  /** @type {HebrewLetter[]} */
  const letters = [];
  for (const ch of word) {
    const letter = letters[letters.length - 1];
    if (!COMBINING_MARK.test(ch)) { letters.push({ ch, vowel: null, dagesh: false, sin: false, pointed: false }); continue; }
    if (!letter) continue;
    if (ch in HEBREW_VOWELS) { letter.vowel = HEBREW_VOWELS[ch]; letter.pointed = true; }
    else if (ch === DAGESH) { letter.dagesh = true; letter.pointed = true; }
    else if (ch === SIN_DOT) letter.sin = true;
  }
  return letters;
}

/** @param {string} word @param {Style} style */
function hebrewWord(word, style) {
  const letters = hebrewLetters(word);
  const pointed = letters.some((l) => l.pointed);
  /** Unpointed ו / י inside a word stand for o / i. @param {number} i */
  const isVowelLetter = (i) => {
    const letter = letters[i];
    return Boolean(letter) && i > 0 && !pointed && (letter.ch === 'ו' || letter.ch === 'י') && letters[i - 1].ch !== letter.ch && letters[i + 1]?.ch !== letter.ch;
  };
  let out = '';
  for (let i = 0; i < letters.length; i += 1) {
    const letter = letters[i];
    const { ch } = letter;
    const previous = letters[i - 1];
    const last = i === letters.length - 1;
    const vowel = letter.vowel ?? '';
    if (ch in HEBREW_PUNCTUATION) { out += HEBREW_PUNCTUATION[ch]; continue; }
    if (style === 'iso') { out += (HEBREW_ISO[ch] ?? ch) + vowel; continue; }
    let sound;
    if (HEBREW_SILENT.has(ch)) {
      // Silent letters only carry a vowel. Unpointed, the likeliest one is a — unless a vowel letter follows or precedes.
      sound = pointed || isVowelLetter(i + 1) || (last && isVowelLetter(i - 1)) ? '' : 'a';
    } else if (ch === 'ו') {
      if (letter.dagesh && !letter.vowel) sound = 'u'; // shuruk
      else if (letter.vowel === 'o') { out += 'o'; continue; } // holam male
      else if (previous?.ch === 'ו' && !pointed) sound = ''; // וו is one v
      else sound = isVowelLetter(i) ? 'o' : 'v';
    } else if (ch === 'י') {
      if (pointed && !letter.vowel && (previous?.vowel === 'i' || previous?.vowel === 'e')) sound = ''; // mater lectionis
      else if (previous?.ch === 'י' && !pointed) sound = '';
      else sound = isVowelLetter(i) ? 'i' : 'y';
    } else if (ch === 'ה' && last && i > 0) {
      sound = pointed ? (previous.vowel ? '' : 'h') : (isVowelLetter(i - 1) ? 'h' : 'a');
    } else if (ch === 'ש') sound = letter.sin ? 's' : 'sh';
    else if (ch in HEBREW_HARD && (letter.dagesh || (i === 0 && !pointed))) sound = HEBREW_HARD[ch];
    else sound = HEBREW_SIMPLE[ch] ?? ch;
    out += sound + vowel;
  }
  return out;
}

/** @type {Transliterator} */
function hebrew(run, ctx) {
  return hebrewWord(run.normalize('NFC'), ctx.style);
}

/* ==================================================================================================================
 * Dispatch: split the text into runs of one script, transliterate the runs we can, keep the rest
 * ================================================================================================================ */

/**
 * Transliterators by ISO 15919 script code. Hira and Kana share one; Han and Thai are absent on purpose
 * (reading them needs a dictionary).
 * @type {Record<string, Transliterator>}
 */
const TRANSLITERATORS = { Cyrl: cyrillic, Grek: greek, Hang: hangul, Hira: kana, Kana: kana, Arab: arabic, Hebr: hebrew };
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
