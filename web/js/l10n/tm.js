/**
 * Translation memory: what was translated once is answered the same way the next time — at once, offline and
 * without an engine — and a sentence that is only nearly the same finds its closest remembered neighbour.
 * The memory travels between devices and other translation tools as TMX 1.4b.
 *
 * Sentences are keyed by language pair and normalised text, so case, spacing, invisible characters and closing
 * punctuation do not matter. The one thing closing punctuation says is kept: «ठीक है?» and «ठीक है।» share their
 * words but must not share a translation, so an explicit question ends its key with `?` and is never answered
 * by, or for, an explicit statement as an exact hit. A sentence that closes with no punctuation at all (most
 * speech recognisers write none) could be either, and takes the question's translation when it has none of its
 * own. A fuzzy lookup compares words only: it may offer the one for the other, but marked 'fuzzy' and scored
 * below 1, never as the same sentence.
 *
 * Pure module: no DOM, no network, no ambient locale. Storage and the clock are injected.
 */

/**
 * One remembered sentence.
 * @typedef {Object} TmEntry
 * @property {string} key          `src|tgt|normalize(source)`, plus `?` when the source is an explicit question
 * @property {string} pair         `src|tgt`, e.g. 'en|hi'
 * @property {string} source       the sentence as it was last stored
 * @property {string} target       its latest translation
 * @property {string|null} engine  what produced the target; 'tmx' for a unit imported from another tool's file
 * @property {number} uses         times it was stored; an imported unit starts from its usage count (else 0)
 * @property {number} createdAt    ms since the epoch
 * @property {number} updatedAt    ms since the epoch; every use moves it forward
 */

/**
 * Where entries are kept. Methods may be async; `get` answers undefined (or null) for an unknown key.
 * @typedef {Object} TmStorage
 * @property {(key: string) => any} get
 * @property {(key: string, value: TmEntry) => any} put
 * @property {(key: string) => any} delete
 * @property {() => any} all        every entry, in any order
 * @property {() => any} clear
 */

/**
 * @typedef {{target: string, score: number, kind: 'exact'|'fuzzy', entry: TmEntry}} TmHit
 *   score is 1 for an exact hit and at most FUZZY_CEILING for a fuzzy one
 *
 * @typedef {Object} TmOptions
 * @property {() => number} [now]   clock, ms since the epoch (default Date.now)
 * @property {(tag: string) => (string|{code: string}|null|undefined)} [resolveLang]
 *   the app's language code for a tag found in an imported TMX file ('EN-US' → 'en', 'zh-CN' → 'zh-Hans'):
 *   pass `resolveLang` of core/languages.js. Without it a tag is cut down to language (+ script): 'en', 'zh-Hant'.
 */

/** Fuzzy lookups compare with this many entries of the language pair: the most recently used ones. */
const FUZZY_SCAN_LIMIT = 5000;

/** The similarity a fuzzy match must reach unless the caller asks for another. */
const FUZZY_MIN = 0.85;

/** The best score a fuzzy match can have: 1 always means "this very sentence". */
const FUZZY_CEILING = 0.99;

/** What an explicit question's key ends with, whatever script its question mark came from. */
const QUESTION = '?';

// ---------------------------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------------------------

/**
 * Invisible formatting characters that never change what a sentence says: soft hyphen, zero-width space, word
 * joiner, byte-order mark, and the directional marks, embeddings, overrides and isolates.
 */
const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;

const ZWNJ = '\u200C';
const ZWJ = '\u200D';

/**
 * Scripts (ISO 15924) in which a zero-width joiner or non-joiner between two letters is spelling, not noise:
 * it chooses conjunct, half and chillu forms in the Indic scripts and breaks cursive joining in Arabic-script
 * languages (the Persian "mi-" prefix). Everywhere else the two go the way of the other invisible characters.
 */
const JOINER_SCRIPTS = ['Arab', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh'];
const JOINER_SCRIPT = new RegExp(`^[${JOINER_SCRIPTS.map((script) => `\\p{scx=${script}}`).join('')}]$`, 'u');
const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;

const DOTLESS_I = '\u0131';       // ı
const DOTTED_I = /i\u0307/g;      // i̇ — what İ lower-cases to
const FINAL_SIGMA = /\u03C2/g;    // ς
const SIGMA = '\u03C3';           // σ

const WHITESPACE = /\p{White_Space}+/gu;

/** Sentence closers that Unicode's Sentence_Terminal property leaves out: … ‥ ⋯, Tibetan shad, Khmer khan. */
const MORE_TERMINALS = '\u2026\u2025\u22EF\u0F0D\u0F0E\u17D4\u17D5';
const TERMINAL = `\\p{Sentence_Terminal}${MORE_TERMINALS}`;

/** Splits text (whitespace already collapsed) into what is said and the punctuation, spaces included, that closes it. */
const WORDS_AND_CLOSE = new RegExp(`^([\\s\\S]*[^${TERMINAL} ])?([${TERMINAL} ]*)$`, 'u');

/** Question marks: ? ？ ؟ ⁇ ⁈ ⁉ ‽ ⸮ ፧ ﹖ ︖ (each is a Sentence_Terminal, so each is found in the close). */
const QUESTION_MARK = /[?\uFF1F\u061F\u2047-\u2049\u203D\u2E2E\u1367\uFE56\uFE16]/;

/**
 * Greek asks with ';' (U+037E, which NFC makes the ordinary semicolon). Closing a sentence after a Greek letter
 * it is read as the question mark it is; anywhere else a semicolon stays what it was.
 */
const GREEK_QUESTION = new RegExp(`(\\p{Script=Greek}\\p{M}*)[${TERMINAL} ]*;[${TERMINAL} ;]*$`, 'u');

/** The marks Spanish opens a question or exclamation with. They say nothing the closing mark does not, and are often left out. */
const OPENING_MARKS = /^[\u00BF\u00A1 ]+/;

/**
 * The form of a sentence used for matching: NFC, case-folded without a locale, invisible characters removed,
 * every run of Unicode whitespace one space, no closing sentence punctuation (. ! ? … । ॥ ۔ ؟ 。 ！ ？ and the
 * like, in any script; the Greek question mark ';' after Greek words) and no opening ¿ or ¡. Punctuation inside
 * the sentence, and a closing quote or bracket with whatever it encloses, stay. Text that is nothing but
 * sentence punctuation normalises to ''.
 * @param {unknown} text
 * @returns {string}
 */
export function normalize(text) {
  return readSentence(text).words;
}

/**
 * @param {unknown} text
 * @returns {{words: string, ending: 'question'|'statement'|'open'}} the normalised sentence and how it closed:
 *   with a question mark, with other sentence punctuation, or with none
 */
function readSentence(text) {
  const visible = stripInvisible(String(text ?? '').normalize('NFC'));
  const spaced = foldCase(visible).normalize('NFC').replace(WHITESPACE, ' ').trim();
  const sentence = spaced.replace(OPENING_MARKS, '').replace(GREEK_QUESTION, `$1${QUESTION}`);
  const [, words = '', close = ''] = WORDS_AND_CLOSE.exec(sentence);
  return { words, ending: QUESTION_MARK.test(close) ? 'question' : close ? 'statement' : 'open' };
}

/**
 * @param {string} text
 * @returns {string} text without invisible formatting; a joiner stays only between two letters of a script that spells with it
 */
function stripInvisible(text) {
  const visible = text.replace(INVISIBLE, '');
  if (!visible.includes(ZWNJ) && !visible.includes(ZWJ)) return visible;
  const chars = Array.from(visible);
  let kept = '';
  for (let i = 0; i < chars.length; i += 1) {
    if (!isJoiner(chars[i])) {
      kept += chars[i];
      continue;
    }
    const joiner = chars[i];
    const before = chars[i - 1];
    while (isJoiner(chars[i + 1])) i += 1;   // a run of joiners counts once
    if (spellsWithJoiners(before) && spellsWithJoiners(chars[i + 1])) kept += joiner;
  }
  return kept;
}

/** @param {string|undefined} ch */
const isJoiner = (ch) => ch === ZWNJ || ch === ZWJ;

/** @param {string|undefined} ch one code point @returns {boolean} a letter or mark of a script in JOINER_SCRIPTS */
const spellsWithJoiners = (ch) => ch !== undefined && LETTER_OR_MARK.test(ch) && JOINER_SCRIPT.test(ch);

/**
 * Unicode full case folding, no locale involved: «STRASSE» meets «Straße», «ΟΔΟΣ» meets «οδος».
 *
 * JavaScript has no case-fold function. Lower → upper → lower visits every case variant of a letter and ends
 * in one of them; checked against CaseFolding.txt it draws exactly the equivalence classes of full case
 * folding for every code point, given two repairs: the Turkic dotless ı is carried across (the round trip
 * alone would merge it with i, which folding must not), and the word-final sigma that lower-casing produces
 * becomes σ. The upper-cased text is never compared — it is only a step on the way to the fold.
 *
 * One deliberate addition: the dot that lower-casing İ leaves on its i is dropped, so «İSTANBUL» meets «istanbul».
 * @param {string} text
 * @returns {string} folded text (may need NFC again)
 */
function foldCase(text) {
  const folded = text.split(DOTLESS_I).map((part) => part.toLowerCase().toUpperCase().toLowerCase()).join(DOTLESS_I);
  return folded.replace(FINAL_SIGMA, SIGMA).replace(DOTTED_I, 'i');
}

// ---------------------------------------------------------------------------------------------
// Similarity
// ---------------------------------------------------------------------------------------------

/**
 * A text's character trigrams, with how often each occurs.
 * @typedef {{size: number, counts: Map<string, number>}} Profile   size = number of trigrams = code points + 2
 */

/** Two spaces on either side give every character three trigrams, and the shortest text three to compare. */
const PAD = '  ';

/**
 * How alike two sentences are, from 0 (no character trigram in common) to 1 (the same after normalisation):
 * the Dice coefficient of their character-trigram multisets. Characters are code points and nothing depends on
 * word boundaries, so it works the same for Chinese, Japanese and Thai as for spaced scripts.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {number}
 */
export function similarity(a, b) {
  return dice(trigramProfile(normalize(a)), trigramProfile(normalize(b)));
}

/** @param {string} text normalised text @returns {Profile} */
function trigramProfile(text) {
  const chars = Array.from(`${PAD}${text}${PAD}`);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (let i = 0; i + 2 < chars.length; i += 1) {
    const gram = chars[i] + chars[i + 1] + chars[i + 2];
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return { size: chars.length - 2, counts };
}

/** @param {Profile} a @param {Profile} b @returns {number} 2·|A∩B| / (|A|+|B|) over multisets */
function dice(a, b) {
  const [fewer, more] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let shared = 0;
  for (const [gram, count] of fewer.counts) shared += Math.min(count, more.counts.get(gram) ?? 0);
  return (2 * shared) / (a.size + b.size);
}

/** The most dice() can give profiles of these sizes that have at most `shared` trigrams in common. */
const diceAtMost = (shared, sizeA, sizeB) => (2 * shared) / (sizeA + sizeB);

// ---------------------------------------------------------------------------------------------
// Entries, keys and the index fuzzy lookups scan
// ---------------------------------------------------------------------------------------------

/** A language code as the app writes it ('hi', 'zh-Hans', 'pt-BR'): anything without spaces or the key separator. */
const LANG_CODE = /^[^\s|]+$/;

/** @param {unknown} code @returns {code is string} */
const isLangCode = (code) => typeof code === 'string' && LANG_CODE.test(code);

/**
 * Where a sentence lives in the memory.
 * @typedef {Object} Place
 * @property {string} pair          `src|tgt`
 * @property {string} words         the normalised sentence
 * @property {string} key           its own entry
 * @property {string|null} asked    the entry of the same words asked as a question — set only for a sentence
 *   without closing punctuation, which may have been that question
 */

/**
 * @param {unknown} src
 * @param {unknown} tgt
 * @param {unknown} text
 * @returns {Place|null} null when there is nothing to remember the sentence by
 */
function locate(src, tgt, text) {
  if (!isLangCode(src) || !isLangCode(tgt)) return null;
  const { words, ending } = readSentence(text);
  if (!words) return null;
  const pair = `${src}|${tgt}`;
  const plain = `${pair}|${words}`;
  if (ending === 'question') return { pair, words, key: plain + QUESTION, asked: null };
  return { pair, words, key: plain, asked: ending === 'open' ? plain + QUESTION : null };
}

/** @param {TmEntry} entry @returns {string} its normalised source, read back from the key */
function wordsOf(entry) {
  const words = entry.key.slice(entry.pair.length + 1);
  return words.endsWith(QUESTION) ? words.slice(0, -QUESTION.length) : words;   // normalised words never end in '?'
}

/** @param {any} value @returns {value is TmEntry} a record this module can work with; anything else in storage is ignored */
function isEntry(value) {
  return Boolean(value)
    && [value.key, value.pair, value.source, value.target].every((field) => typeof field === 'string')
    && [value.uses, value.createdAt, value.updatedAt].every((field) => Number.isFinite(field))
    && value.key.startsWith(`${value.pair}|`);
}

/** @param {string} a @param {string} b by UTF-16 code unit — the same order on every device */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {TmEntry} entry @param {number} score @param {'exact'|'fuzzy'} kind @returns {TmHit} */
const hit = (entry, score, kind) => ({ target: entry.target, score, kind, entry });

/**
 * What a fuzzy lookup compares a sentence with: an entry's normalised words, how many trigrams they make, and
 * a signature of those trigrams (see signatureOf).
 * @typedef {{key: string, words: string, size: number, signature: Int32Array}} Candidate
 *
 * Per language pair, the candidates of its most recently used entries, least recent first (a Map keeps that
 * order). Reading all of storage for every lookup would cost far more than the comparison itself.
 * @typedef {Map<string, Map<string, Candidate>>} RecentIndex
 */

/** Bits in a signature: enough that two unrelated sentences share few of them. */
const SIGNATURE_BITS = 256;

/** @param {number} a @param {number} b @param {number} c code points @returns {number} the signature bit their trigram sets */
const signatureBit = (a, b, c) => ((Math.imul(Math.imul(a, 31) + b, 31) + c) >>> 0) % SIGNATURE_BITS;

/** @param {string} text normalised text @returns {number[]} the signature bit of each of its trigrams, in order */
function trigramBits(text) {
  const codes = Array.from(`${PAD}${text}${PAD}`, (ch) => ch.codePointAt(0));
  const bits = [];
  for (let i = 0; i + 2 < codes.length; i += 1) bits.push(signatureBit(codes[i], codes[i + 1], codes[i + 2]));
  return bits;
}

/**
 * A text's set of trigrams squeezed into SIGNATURE_BITS bits: every trigram sets one bit, which a few others
 * set too. It answers "may this trigram be in the text?" without keeping the trigrams — never a wrong no.
 * @param {number[]} bits
 * @returns {Int32Array}
 */
function signatureOf(bits) {
  const signature = new Int32Array(SIGNATURE_BITS / 32);
  for (const bit of bits) signature[bit >> 5] |= 1 << (bit & 31);
  return signature;
}

/**
 * @param {number[]} bits          the trigrams of one text
 * @param {Int32Array} signature   of another
 * @returns {number} how many of them may be in the other text: never fewer than really are
 */
function possiblyShared(bits, signature) {
  let count = 0;
  for (const bit of bits) {
    if (signature[bit >> 5] & (1 << (bit & 31))) count += 1;
  }
  return count;
}

/** @param {TmEntry} entry @returns {Candidate} */
function candidateOf(entry) {
  const words = wordsOf(entry);
  const bits = trigramBits(words);
  return { key: entry.key, words, size: bits.length, signature: signatureOf(bits) };
}

/** @param {TmEntry[]} entries @returns {RecentIndex} */
function indexRecent(entries) {
  /** @type {Map<string, TmEntry[]>} */
  const byPair = new Map();
  for (const entry of entries) {
    const ofPair = byPair.get(entry.pair) ?? [];
    byPair.set(entry.pair, ofPair);
    ofPair.push(entry);
  }
  /** @type {RecentIndex} */
  const index = new Map();
  for (const [pair, ofPair] of byPair) {
    const recent = ofPair.sort((a, b) => a.updatedAt - b.updatedAt || compare(a.key, b.key)).slice(-FUZZY_SCAN_LIMIT);
    index.set(pair, new Map(recent.map((entry) => [entry.key, candidateOf(entry)])));
  }
  return index;
}

/**
 * Move an entry to the most recent end of its language pair; past the scan limit the least recent one drops out.
 * @param {RecentIndex} index
 * @param {TmEntry} entry
 */
function markUsed(index, entry) {
  const recent = index.get(entry.pair) ?? new Map();
  index.set(entry.pair, recent);
  const candidate = recent.get(entry.key) ?? candidateOf(entry);   // same key, same words
  recent.delete(entry.key);
  recent.set(entry.key, candidate);
  if (recent.size > FUZZY_SCAN_LIMIT) recent.delete(recent.keys().next().value);
}

/**
 * The candidate most similar to a sentence. Most are dismissed without being compared: by length, then by
 * signature — both are upper bounds of the real score, so neither can dismiss a match.
 * @param {Iterable<Candidate>} candidates   least recently used first
 * @param {string} words                     the normalised sentence looked for
 * @param {number} threshold                 the score a match must reach
 * @returns {{candidate: Candidate, score: number}|null} the best match; of equally good ones the most recently used
 */
function closest(candidates, words, threshold) {
  const profile = trigramProfile(words);
  const bits = trigramBits(words);
  let best = null;
  for (const candidate of candidates) {
    const { size, signature } = candidate;
    if (diceAtMost(Math.min(profile.size, size), profile.size, size) < threshold) continue;
    if (diceAtMost(possiblyShared(bits, signature), profile.size, size) < threshold) continue;
    const score = Math.min(dice(profile, trigramProfile(candidate.words)), FUZZY_CEILING);
    if (score >= threshold && (!best || score >= best.score)) best = { candidate, score };
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// The memory
// ---------------------------------------------------------------------------------------------

export class TranslationMemory {
  /**
   * @param {TmStorage} storage   e.g. tmStorage(db) from core/db.js, or a MemoryStorage
   * @param {TmOptions} [options]
   */
  constructor(storage, options = {}) {
    if (!storage || ['get', 'put', 'delete', 'all', 'clear'].some((method) => typeof storage[method] !== 'function')) {
      throw new TypeError('TranslationMemory: storage must implement get, put, delete, all and clear');
    }
    this._storage = storage;
    this._now = options.now ?? Date.now;
    this._resolveLang = options.resolveLang ?? null;
    /** @type {Promise<any>} the last write, settled or not — see _inTurn */
    this._lastWrite = Promise.resolve();
    /** @type {RecentIndex|null} what fuzzy lookups scan — see _recentIndex */
    this._recent = null;
  }

  /**
   * Find the translation of a sentence. Reads only: call store() when a hit is used, to count the use.
   * @param {string} src    source language code
   * @param {string} tgt    target language code
   * @param {string} text   the sentence
   * @param {{fuzzy?: boolean, min?: number}} [opts]   fuzzy: when there is no exact hit, settle for the most
   *   similar sentence among the 5000 most recently used of the same language pair; min: the similarity it
   *   must reach (default 0.85)
   * @returns {Promise<TmHit|null>}
   */
  async lookup(src, tgt, text, opts) {
    const wanted = locate(src, tgt, text);
    if (!wanted) return null;
    const exact = await this._remembered(wanted.key) ?? await this._remembered(wanted.asked);
    if (exact) return hit(exact, 1, 'exact');
    return opts?.fuzzy ? this._closest(wanted, opts.min) : null;
  }

  /**
   * Remember a translation. A sentence already known keeps its entry: the target (and source spelling) become
   * the latest ones, the use count goes up by one, the creation time stays.
   * @param {string} src
   * @param {string} tgt
   * @param {string} text     the source sentence
   * @param {string} target   its translation
   * @param {{engine?: string}} [meta]   what produced the translation; left out, a known entry keeps its engine
   * @returns {Promise<TmEntry|null>} the entry as stored; null when there was nothing to remember
   *   (empty or punctuation-only text, empty translation, unusable language code)
   */
  async store(src, tgt, text, target, meta) {
    const place = locate(src, tgt, text);
    if (!place || typeof target !== 'string' || !target.trim()) return null;
    return this._inTurn(async () => {
      const known = await this._remembered(place.key);
      const asked = known ? null : await this._remembered(place.asked);
      const now = this._now();
      /** @type {TmEntry} */
      const entry = asked?.target === target
        ? { ...asked, uses: asked.uses + 1, updatedAt: now }   // answered from its question's entry: that entry, used again
        : {
          key: place.key,
          pair: place.pair,
          source: String(text),
          target,
          engine: meta?.engine || known?.engine || null,
          uses: (known?.uses ?? 0) + 1,
          createdAt: known?.createdAt ?? now,
          updatedAt: now,
        };
      await this._storage.put(entry.key, entry);
      if (this._recent) markUsed(this._recent, entry);
      return entry;
    });
  }

  /** @returns {Promise<{entries: number, pairs: Record<string, number>, uses: number}>} pairs: entries per 'src|tgt' */
  async stats() {
    const entries = await this._entries();
    /** @type {Map<string, number>} */
    const perPair = new Map();
    let uses = 0;
    for (const entry of entries) {
      perPair.set(entry.pair, (perPair.get(entry.pair) ?? 0) + 1);
      uses += entry.uses;
    }
    const pairs = Object.fromEntries([...perPair].sort(([a], [b]) => compare(a, b)));
    return { entries: entries.length, pairs, uses };
  }

  /**
   * The whole memory as a TMX 1.4b document: one translation unit per entry, source variant first, with its
   * use count, creation and last-use dates (to the second) and engine, so importTmx() restores it as it was.
   * @returns {Promise<string>}
   */
  async exportTmx() {
    const entries = (await this._entries()).sort((a, b) => compare(a.pair, b.pair) || compare(a.key, b.key));
    return writeTmx(entries, this._now());
  }

  /**
   * Merge a TMX document into the memory. Tolerant of what other tools write: TMX 1.1 to 1.4, attributes in any
   * order, entities, CDATA, inline formatting codes, units with many languages (the unit's source language — or
   * its first variant when the file names none — is paired with every other variant).
   *
   * An imported translation replaces the remembered one for the same sentence; its use count never lowers a
   * count, and importing a file twice changes nothing more. Writes are not one transaction: if storage fails
   * part-way, the units written so far stay.
   * @param {string|ArrayBuffer|ArrayBufferView} xml   the document; pass the file's bytes rather than text when
   *   you have them, so UTF-16 files (common from desktop tools) are decoded by their byte-order mark or declaration
   * @returns {Promise<number>} how many entries were written
   */
  async importTmx(xml) {
    const { own, pairs } = readTmx(xmlText(xml));
    if (!pairs.length) return 0;
    const code = this._codes(own);
    return this._inTurn(async () => {
      const known = new Map((await this._entries()).map((entry) => [entry.key, entry]));
      /** @type {Map<string, TmEntry>} */
      const incoming = new Map();
      const now = this._now();
      for (const unit of pairs) {
        const [src, tgt] = [code(unit.src), code(unit.tgt)];
        const place = src === tgt ? null : locate(src, tgt, unit.source);
        if (!place) continue;
        const before = incoming.get(place.key) ?? known.get(place.key);
        const updatedAt = unit.updatedAt ?? now;
        incoming.set(place.key, {
          key: place.key,
          pair: place.pair,
          source: unit.source,
          target: unit.target,
          engine: unit.engine ?? (own ? null : IMPORTED),
          uses: Math.max(unit.uses ?? 0, before?.uses ?? 0),
          createdAt: Math.min(unit.createdAt ?? updatedAt, before?.createdAt ?? Infinity),
          updatedAt: Math.max(updatedAt, before?.updatedAt ?? 0),
        });
      }
      try {
        await putAll(this._storage, [...incoming.values()]);
      } finally {
        this._recent = null;   // imported units carry their own dates: let the next fuzzy lookup re-read the order
      }
      return incoming.size;
    });
  }

  /** Forget everything. @returns {Promise<void>} */
  async clear() {
    await this._inTurn(async () => {
      await this._storage.clear();
      this._recent = null;
    });
  }

  /** @returns {Promise<TmEntry[]>} every well-formed entry in storage */
  async _entries() {
    return (await this._storage.all()).filter(isEntry);
  }

  /** @param {string|null} key @returns {Promise<TmEntry|null>} the entry stored under a key, if there is a well-formed one */
  async _remembered(key) {
    const found = key === null ? null : await this._storage.get(key);
    return isEntry(found) ? found : null;
  }

  /**
   * The most similar remembered sentence of a language pair, if it is similar enough.
   * @param {{pair: string, words: string}} wanted
   * @param {number} [min]
   * @returns {Promise<TmHit|null>}
   */
  async _closest(wanted, min) {
    const threshold = typeof min === 'number' && !Number.isNaN(min) ? min : FUZZY_MIN;
    const recent = (await this._recentIndex()).get(wanted.pair);
    while (recent?.size) {
      const best = closest(recent.values(), wanted.words, threshold);
      if (!best) return null;
      const entry = await this._remembered(best.candidate.key);
      if (entry) return hit(entry, best.score, 'fuzzy');
      recent.delete(best.candidate.key);   // removed from storage behind this memory's back: forget it, look again
    }
    return null;
  }

  /**
   * What fuzzy lookups scan. Read from storage on first need — in turn with the writes, so none slips past —
   * then kept current by store(). Entries another tab or another TranslationMemory adds are not in it until
   * the next import, clear or page load; exact lookups always see them.
   * @returns {Promise<RecentIndex>}
   */
  async _recentIndex() {
    return this._recent ?? this._inTurn(async () => (this._recent ??= indexRecent(await this._entries())));
  }

  /**
   * Run a read-modify-write after every write asked for before it, so overlapping store() calls cannot lose
   * an update. A failed write fails its own caller only.
   * @template T
   * @param {() => T|Promise<T>} write
   * @returns {Promise<T>}
   */
  _inTurn(write) {
    const done = this._lastWrite.then(() => write());
    this._lastWrite = done.catch(() => {});
    return done;
  }

  /**
   * @param {boolean} own   the file was written by exportTmx(), so its tags already are app codes
   * @returns {(tag: string) => string|null} the app's language code for a tag of a TMX file (remembered per tag)
   */
  _codes(own) {
    /** @type {Map<string, string|null>} */
    const codes = new Map();
    return (tag) => {
      if (!codes.has(tag)) codes.set(tag, this._resolved(tag) ?? (own ? tag : baseLanguage(tag)));
      return codes.get(tag);
    };
  }

  /** @param {string} tag @returns {string|null} what the injected resolver makes of a tag; null when it has no answer */
  _resolved(tag) {
    if (!this._resolveLang) return null;
    try {
      const answer = this._resolveLang(tag);
      const code = typeof answer === 'string' ? answer : answer?.code;
      return isLangCode(code) ? code : null;
    } catch {
      return null;
    }
  }
}

/** Entries written per round when importing: enough to be quick, few enough not to flood the storage. */
const WRITE_BATCH = 200;

/** @param {TmStorage} storage @param {TmEntry[]} entries */
async function putAll(storage, entries) {
  for (let start = 0; start < entries.length; start += WRITE_BATCH) {
    await Promise.all(entries.slice(start, start + WRITE_BATCH).map((entry) => storage.put(entry.key, entry)));
  }
}

/** @param {string} tag a BCP 47 tag as tools write it ('EN-US', 'zh_Hant_TW') @returns {string|null} 'en', 'zh-Hant' */
function baseLanguage(tag) {
  try {
    const { language, script } = new Intl.Locale(tag.replace(/_/g, '-'));
    return script ? `${language}-${script}` : language;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// TMX 1.4b — writing
// ---------------------------------------------------------------------------------------------

const TOOL = 'l10n';

/** Revision of the TMX this module writes (the required `creationtoolversion`); raise it when the layout changes. */
const TOOL_VERSION = '2.0';

/** Where a unit carries the engine that produced its translation. */
const ENGINE_PROP = 'x-l10n-engine';

/** The engine recorded for a unit imported from another tool's file. */
const IMPORTED = 'tmx';

/** Characters XML 1.0 cannot carry, not even as references: most C0 controls, U+FFFE, U+FFFF, lone surrogates. */
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|\p{Cs}/gu;

/** A carriage return is escaped too: written raw, XML parsers would turn it into a line feed. */
const XML_ESCAPES = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ['\r', '&#13;']]);

/** @param {unknown} text @returns {string} safe as element content and inside a double-quoted attribute */
function escapeXml(text) {
  return String(text).replace(XML_ILLEGAL, '').replace(/[&<>"\r]/g, (ch) => XML_ESCAPES.get(ch));
}

/** @param {Record<string, string|number|undefined>} values @returns {string} ` name="value"` for every defined value */
function attributes(values) {
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join('');
}

/** @param {number} ms @returns {string|undefined} a TMX date — UTC, to the second: 20270102T093000Z */
function tmxDate(ms) {
  const date = new Date(ms);
  const year = date.getUTCFullYear();   // NaN for an invalid date
  if (!(year >= 1970 && year <= 9999)) return undefined;
  return `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

/**
 * @param {TmEntry[]} entries   in the order they should appear
 * @param {number} now          creation date of the document
 * @returns {string}
 */
function writeTmx(entries, now) {
  const header = {
    creationtool: TOOL,
    creationtoolversion: TOOL_VERSION,
    segtype: 'sentence',
    'o-tmf': TOOL,
    adminlang: 'en',
    srclang: '*all*',
    datatype: 'plaintext',
    creationdate: tmxDate(now),
  };
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tmx version="1.4">', `  <header${attributes(header)}/>`, '  <body>'];
  for (const entry of entries) {
    const [src, tgt] = entry.pair.split('|');
    const unit = {
      srclang: src,
      usagecount: entry.uses,
      creationdate: tmxDate(entry.createdAt),
      changedate: tmxDate(entry.updatedAt),
    };
    lines.push(`    <tu${attributes(unit)}>`);
    if (entry.engine) lines.push(`      <prop type="${ENGINE_PROP}">${escapeXml(entry.engine)}</prop>`);
    lines.push(
      `      <tuv${attributes({ 'xml:lang': src })}><seg>${escapeXml(entry.source)}</seg></tuv>`,
      `      <tuv${attributes({ 'xml:lang': tgt })}><seg>${escapeXml(entry.target)}</seg></tuv>`,
      '    </tu>',
    );
  }
  lines.push('  </body>', '</tmx>', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// TMX — reading. Regular expressions only (no DOMParser: the same code runs in a worker and under Node),
// arranged so that time stays linear in the size of the document however broken it is.
// ---------------------------------------------------------------------------------------------

/**
 * One source → target pair read from a TMX document.
 * @typedef {Object} TmxPair
 * @property {string} src       language tags as the file writes them
 * @property {string} tgt
 * @property {string} source
 * @property {string} target
 * @property {string} [engine]
 * @property {number} [uses]
 * @property {number} [createdAt]
 * @property {number} [updatedAt]
 *
 * @typedef {{lang: string, text: string|undefined, attrs: Map<string, string>}} TmxVariant
 * @typedef {{attrs: Map<string, string>, engine: string|undefined, variants: TmxVariant[]}} TmxUnit
 *
 * @typedef {Object} Tag
 * @property {string} name       lower-cased
 * @property {boolean} closing   `</name>`
 * @property {boolean} empty     `<name/>`
 * @property {string} rest       what follows the name inside the tag: its attributes
 * @property {number} index      where the tag starts
 * @property {number} end        where it ends
 */

/**
 * A start or end tag. A quoted attribute value may hold '>' but not '<' (XML forbids it there), so a match
 * never runs past the next '<' — which is what keeps scanning linear.
 */
const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/g;

const ATTRIBUTE = /([^\s=<>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY = /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(\w+));/g;
const NAMED_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
const TMX_DATE = /^(\d{4})-?(\d\d)-?(\d\d)T(\d\d):?(\d\d):?(\d\d)/;

/** Inline codes: their content is the original format's markup, not words, and is left out. */
const FORMATTING_CODES = new Set(['bpt', 'ept', 'it', 'ut']);

/** The inline code that stands where something was (a line break, a variable): a space takes its place. */
const PLACEHOLDER = 'ph';

/** Everything that may appear inside a <seg>; any other tag ends the segment, closed or not. */
const INLINE = new Set([...FORMATTING_CODES, PLACEHOLDER, 'hi', 'sub']);

/** @param {string} markup @returns {Generator<Tag>} its tags, in order */
function* tagsOf(markup) {
  for (const match of markup.matchAll(TAG)) {
    const [whole, slash, name, rest] = match;
    yield {
      name: name.toLowerCase(),
      closing: slash === '/',
      empty: rest.endsWith('/'),
      rest,
      index: match.index,
      end: match.index + whole.length,
    };
  }
}

/**
 * @param {string} xml
 * @returns {string} the document without comments, its CDATA sections turned into ordinary escaped text — so
 *   nothing inside either can pass for markup. A comment or section that never closes takes the rest with it.
 */
function withoutCommentsAndCdata(xml) {
  const opener = /<!--|<!\[CDATA\[/g;
  const parts = [];
  let from = 0;
  for (let found = opener.exec(xml); found; found = opener.exec(xml)) {
    const comment = found[0] === '<!--';
    const inside = found.index + found[0].length;
    const end = xml.indexOf(comment ? '-->' : ']]>', inside);
    parts.push(xml.slice(from, found.index));
    if (end === -1) return parts.join('');
    if (!comment) parts.push(escapeXml(xml.slice(inside, end)));
    from = end + 3;
    opener.lastIndex = from;
  }
  parts.push(xml.slice(from));
  return parts.join('');
}

/** @param {number} code @returns {boolean} a character XML 1.0 allows */
const isXmlChar = (code) => code === 0x9 || code === 0xA || code === 0xD || (code >= 0x20 && code <= 0xD7FF)
  || (code >= 0xE000 && code <= 0xFFFD) || (code >= 0x10000 && code <= 0x10FFFF);

/** @param {string} text @returns {string} with character and predefined entity references resolved (others stay as written) */
function decodeEntities(text) {
  return text.replace(ENTITY, (whole, decimal, hex, name) => {
    if (name) return NAMED_ENTITIES.get(name) ?? whole;
    const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16);
    return isXmlChar(code) ? String.fromCodePoint(code) : '';
  });
}

/** @param {string} markup the inside of a start tag @returns {Map<string, string>} lower-cased name → value */
function attributesOf(markup) {
  /** @type {Map<string, string>} */
  const attrs = new Map();
  for (const [, name, double, single] of markup.matchAll(ATTRIBUTE)) {
    attrs.set(name.toLowerCase(), decodeEntities(double ?? single));
  }
  return attrs;
}

/**
 * @param {string} markup the content of a <seg>
 * @returns {string} its words: inline codes left out, a placeholder read as a space, other tags (<hi>) unwrapped
 */
function segmentText(markup) {
  const runs = [''];   // text between placeholders
  let inCode = 0;      // how deep inside inline codes
  let from = 0;
  for (const tag of tagsOf(markup)) {
    if (inCode === 0) runs[runs.length - 1] += markup.slice(from, tag.index);
    from = tag.end;
    if (tag.name !== PLACEHOLDER && !FORMATTING_CODES.has(tag.name)) continue;
    if (tag.closing) inCode = Math.max(0, inCode - 1);
    else if (!tag.empty) inCode += 1;
    if (inCode === 0 && tag.name === PLACEHOLDER) runs.push('');
  }
  if (inCode === 0) runs[runs.length - 1] += markup.slice(from);
  return runs.map((run) => decodeEntities(run).trim()).filter(Boolean).join(' ');
}

/** @param {Map<string, string>} attrs of a <tuv> @returns {TmxVariant} with its text still to be read */
function newVariant(attrs) {
  const lang = (attrs.get('xml:lang') ?? attrs.get('lang') ?? '').trim();   // `lang` is TMX 1.1
  return { lang, text: undefined, attrs };
}

/**
 * The variant a unit was translated from: the one in the declared source language (exactly, else by its
 * language subtag), or the first when the file declares none ('*all*') or has no such variant.
 * @param {TmxVariant[]} variants
 * @param {string|undefined} srclang
 * @returns {TmxVariant|undefined}
 */
function sourceOf(variants, srclang) {
  const wanted = (srclang ?? '').trim().toLowerCase();
  if (!wanted || wanted === '*all*') return variants[0];
  const language = (tag) => tag.toLowerCase().split(/[-_]/)[0];
  return variants.find((variant) => variant.lang.toLowerCase() === wanted)
    ?? variants.find((variant) => language(variant.lang) === language(wanted))
    ?? variants[0];
}

/** @param {string|undefined} value a TMX date (20270102T093000Z; ISO punctuation tolerated) @returns {number|undefined} ms */
function tmxTime(value) {
  const match = TMX_DATE.exec((value ?? '').trim());
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return year >= 1970 ? Date.UTC(year, month - 1, day, hour, minute, second) : undefined;
}

/** @param {string|undefined} value @returns {number|undefined} a usage count */
function tmxCount(value) {
  const count = Number.parseInt(value ?? '', 10);
  return count >= 0 ? count : undefined;
}

/**
 * @param {TmxUnit} unit
 * @param {string|undefined} fileSrclang   the header's srclang, for units that do not name their own
 * @returns {TmxPair[]} the unit's source paired with each of its other variants
 */
function pairsOf(unit, fileSrclang) {
  const source = sourceOf(unit.variants, unit.attrs.get('srclang') ?? fileSrclang);
  /** @type {TmxPair[]} */
  const pairs = [];
  for (const target of unit.variants) {
    if (target === source) continue;
    const attr = (name) => target.attrs.get(name) ?? unit.attrs.get(name);   // tools date the unit or the variant
    const createdAt = tmxTime(attr('creationdate'));
    const updatedAt = tmxTime(attr('lastusagedate')) ?? tmxTime(attr('changedate')) ?? createdAt;
    pairs.push({
      src: source.lang,
      tgt: target.lang,
      source: source.text,
      target: target.text,
      engine: unit.engine,
      uses: tmxCount(attr('usagecount')),
      createdAt: createdAt ?? updatedAt,
      updatedAt,
    });
  }
  return pairs;
}

/**
 * @param {string} xml
 * @returns {{own: boolean, pairs: TmxPair[]}} own: the document was written by exportTmx()
 */
function readTmx(xml) {
  const doc = withoutCommentsAndCdata(xml);
  /** @type {Map<string, string>} */
  let header = new Map();
  /** @type {TmxPair[]} */
  const pairs = [];
  /** @type {TmxUnit|null} the <tu> being read */
  let unit = null;
  /** @type {TmxVariant|null} its <tuv> being read */
  let variant = null;
  /** @type {{from: number, keep: (content: string) => void}|null} the <seg> or <prop> whose content is being read */
  let open = null;

  const endVariant = () => {
    if (variant?.lang && variant.text) unit.variants.push(variant);
    variant = null;
  };
  const endUnit = () => {
    if (!unit) return;
    endVariant();
    pairs.push(...pairsOf(unit, header.get('srclang')));
    unit = null;
  };

  for (const tag of tagsOf(doc)) {
    if (open && INLINE.has(tag.name)) continue;   // markup inside a segment: segmentText() reads it
    if (open) {
      open.keep(doc.slice(open.from, tag.index));
      open = null;
    }
    const opens = !tag.closing && !tag.empty;
    if (tag.name === 'header' && !tag.closing) {
      header = attributesOf(tag.rest);
    } else if (tag.name === 'tu') {
      endUnit();
      if (opens) unit = { attrs: attributesOf(tag.rest), engine: undefined, variants: [] };
    } else if (tag.name === 'tuv' && unit) {
      endVariant();
      if (opens) variant = newVariant(attributesOf(tag.rest));
    } else if (tag.name === 'seg' && opens && variant && variant.text === undefined) {
      const reading = variant;
      open = { from: tag.end, keep: (content) => { reading.text = segmentText(content); } };
    } else if (tag.name === 'prop' && opens && unit && !variant && attributesOf(tag.rest).get('type') === ENGINE_PROP) {
      const reading = unit;
      open = { from: tag.end, keep: (content) => { reading.engine = decodeEntities(content).trim() || undefined; } };
    }
  }
  endUnit();   // a file cut off inside its last unit still gives what that unit had
  return { own: header.get('creationtool') === TOOL, pairs };
}

/** @param {unknown} xml @returns {string} the document as text ('' for anything that is neither text nor bytes) */
function xmlText(xml) {
  if (typeof xml === 'string') return xml;
  if (xml instanceof ArrayBuffer) return decodeXml(new Uint8Array(xml));
  if (ArrayBuffer.isView(xml)) return decodeXml(new Uint8Array(xml.buffer, xml.byteOffset, xml.byteLength));
  return '';
}

/** @param {Uint8Array} bytes @returns {string} decoded by byte-order mark, else by the XML declaration, else as UTF-8 */
function decodeXml(bytes) {
  return new TextDecoder(xmlEncoding(bytes)).decode(bytes);
}

/** @param {Uint8Array} bytes @returns {string} an encoding label TextDecoder accepts */
function xmlEncoding(bytes) {
  const [first, second] = bytes;
  if ((first === 0xFF && second === 0xFE) || (first === 0x3C && second === 0x00)) return 'utf-16le';   // BOM, or '<' in 16 bits
  if ((first === 0xFE && second === 0xFF) || (first === 0x00 && second === 0x3C)) return 'utf-16be';
  const start = String.fromCharCode(...bytes.subarray(0, 200));
  const declared = /<\?xml[^>]*?\sencoding\s*=\s*["']([\w.:-]+)["']/i.exec(start)?.[1];
  try {
    return new TextDecoder(declared).encoding;
  } catch {
    return 'utf-8';
  }
}

// ---------------------------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------------------------

/** Copies a record the way IndexedDB does, so nothing outside can change what is stored by keeping a reference. */
const snapshot = typeof structuredClone === 'function' ? structuredClone : (value) => JSON.parse(JSON.stringify(value));

/**
 * TmStorage over a Map: for tests, and for sessions where nothing may be written to disk (private browsing,
 * blocked storage). Like IndexedDB it stores and returns copies.
 * @implements {TmStorage}
 */
export class MemoryStorage {
  constructor() {
    /** @type {Map<string, any>} */
    this._records = new Map();
  }

  /** @param {string} key @returns {Promise<any>} the record, or undefined */
  async get(key) {
    return this._records.has(key) ? snapshot(this._records.get(key)) : undefined;
  }

  /** @param {string} key @param {any} value @returns {Promise<void>} */
  async put(key, value) {
    this._records.set(key, snapshot(value));
  }

  /** @param {string} key @returns {Promise<void>} */
  async delete(key) {
    this._records.delete(key);
  }

  /** @returns {Promise<any[]>} every record, in insertion order */
  async all() {
    return Array.from(this._records.values(), (value) => snapshot(value));
  }

  /** @returns {Promise<void>} */
  async clear() {
    this._records.clear();
  }
}
