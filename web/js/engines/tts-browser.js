/**
 * Text-to-speech through the browser's own voices (speechSynthesis).
 *
 * speechSynthesis is full of platform quirks; this module carries the workarounds so callers can simply
 * `await speak(text, lang)`:
 *
 *   - One utterance at a time, from our own queue. The browser's queue cannot be trusted across cancel() and gives
 *     no way to drop one caller's speech, so utterances are handed over one by one and never overlap.
 *   - Long text is split at sentence boundaries (Intl.Segmenter): desktop Chrome cuts an utterance off after about
 *     15 seconds, so no single utterance is allowed to be that long.
 *   - resume() before every speak(): Chrome can be stuck in a paused state, in which speak() does nothing.
 *   - Keep-alive: while an utterance is still running after 10 s, desktop browsers are nudged with pause()/resume()
 *     (the other half of the 15 s workaround). Not on Android, where the same nudge kills the audio.
 *   - Unlock: browsers only allow programmatic speech after speak() has been called once from a user gesture; the
 *     first tap, click or key press does that with an empty utterance (see unlock()).
 *   - Lost events: utterances are kept referenced until they end (browsers garbage-collect them otherwise and the
 *     'end' event never comes), and the engine state is polled so that a missing 'start' or 'end' cannot hang the
 *     queue.
 *
 * Voice choice for a language: the user's pick (settings `audio.voices[lang]`) → a voice with exactly the language's
 * tag → a voice of the same language → the browser's default for the tag (only while no voice list is known).
 * With `privacy.localOnly` on, only voices that run on the device are considered.
 *
 * `where`: 'device', unless the voice that would speak is a remote one (`voice.localService === false`, e.g. the
 * "Google …" voices of desktop Chrome, which send the text to the vendor's servers): then 'google'.
 */
import { AppError, clamp, browserCloud } from '../core/util.js';
import { getLang, resolveLang } from '../core/languages.js';

/** Longest single utterance, in characters, for scripts written with spaces (about 12 s of speech). */
export const MAX_CHARS = 160;
/** The same for scripts where a character is a syllable or a word (Han, kana, Hangul, Thai…). */
export const MAX_CHARS_DENSE = 60;
/** How long the first speak() waits for the voice list to load. */
const VOICES_WAIT_MS = 1000;
/** An utterance that has not started by then failed (remote voices need a moment to fetch audio). */
const START_TIMEOUT_MS = 8000;
/** How often a running utterance is checked. */
const TICK_MS = 500;
/** Keep-alive nudge every this many ms of one utterance (v1 value). */
const KEEPALIVE_MS = 10000;
/** After cancel(), the next speak() waits this long: some browsers drop an utterance queued right behind a cancel. */
const AFTER_CANCEL_MS = 80;

/** @typedef {{voiceURI: string, name: string, lang: string, localService?: boolean, default?: boolean}} VoiceLike */
/** @typedef {{voiceURI: string, name: string, lang: string, local: boolean}} VoiceInfo */

/** @returns {SpeechSynthesis|null} */
function synth() {
  return /** @type {any} */ (globalThis).speechSynthesis || null;
}

function isAndroid() {
  const nav = /** @type {any} */ (globalThis).navigator;
  return Boolean(nav && (nav.userAgentData?.platform === 'Android' || /Android/i.test(nav.userAgent || '')));
}

// ---------------------------------------------------------------------------------------------
// Languages and voices (pure)
// ---------------------------------------------------------------------------------------------

/**
 * The BCP-47 tag to speak an app language with: 'hi' → 'hi-IN', 'zh-Hans' → 'zh-Hans-CN'. A tag the language
 * registry does not know is used as it is.
 * @param {string} lang
 * @returns {string}
 */
export function speechLocale(lang) {
  /** @type {any} */
  let known = null;
  try { known = getLang(lang) || null; } catch { known = null; }
  if (!known) {
    try {
      const resolved = /** @type {any} */ (resolveLang(lang));
      known = typeof resolved === 'string' ? getLang(resolved) : resolved;
    } catch { known = null; }
  }
  if (!known?.code) return String(lang || '');
  const code = String(known.code);
  if (!known.region || code.toLowerCase().endsWith(`-${String(known.region).toLowerCase()}`)) return code;
  try {
    return new Intl.Locale(code).region ? code : `${code}-${known.region}`;
  } catch {
    return code;
  }
}

/** Codes that voice lists and engines use for the same language, beyond what Intl.Locale canonicalises itself. */
const LANGUAGE_ALIASES = { no: 'nb', cmn: 'zh', iw: 'he', in: 'id', tl: 'fil', jw: 'jv' };

/**
 * A language tag taken apart for comparison, tolerant of what voice lists contain ('en_US', 'cmn-Hans-CN', 'iw-IL').
 * @param {string} tag
 * @returns {{tag: string, language: string, script: string, region: string}}
 */
function parseTag(tag) {
  const clean = String(tag || '').trim().replace(/_/g, '-');
  try {
    const locale = new Intl.Locale(clean);     // canonicalises most legacy codes: 'iw' → 'he', 'cmn' → 'zh'
    const language = LANGUAGE_ALIASES[locale.language] || locale.language;
    let script = locale.script || '';
    if (!script && (language === 'zh' || language === 'yue')) {
      // Chinese voices are tagged by region; what matters is which script that implies.
      try { script = locale.maximize().script || ''; } catch { script = ''; }
    }
    const region = locale.region || '';
    return { tag: [language, locale.script, region].filter(Boolean).join('-').toLowerCase(), language, script, region };
  } catch {
    const [first = '', ...rest] = clean.toLowerCase().split('-');
    const language = LANGUAGE_ALIASES[first] || first;
    const region = rest.find((part) => part.length === 2)?.toUpperCase() || '';
    return { tag: [language, ...rest].join('-'), language, script: '', region };
  }
}

/** Whether a voice tagged `have` speaks the language of `want`. */
function sameLanguage(have, want) {
  if (have.language === want.language) return true;
  // Cantonese voices are tagged 'yue-HK' on Android and 'zh-HK' everywhere else.
  return want.language === 'yue' && have.language === 'zh' && (have.region === 'HK' || have.region === 'MO');
}

/**
 * The voices that can speak a tag, best first: exactly the tag, then the same language — within each, the same
 * script and region first, then the platform's default voice, then voices on the device before remote ones.
 * @template {VoiceLike} V
 * @param {ReadonlyArray<V>} voices
 * @param {string} tag
 * @param {{localOnly?: boolean}} [opts]
 * @returns {V[]}
 */
export function rankVoices(voices, tag, opts = {}) {
  const want = parseTag(tag);
  if (!want.language) return [];
  const scored = [];
  voices.forEach((voice, index) => {
    if (!voice || (opts.localOnly && voice.localService === false)) return;
    const have = parseTag(voice.lang);
    if (!sameLanguage(have, want)) return;
    // A voice in another script of the language reads a different written language (zh-Hans text, zh-Hant voice).
    if (want.script && have.script && want.script !== have.script) return;
    let score = 0;
    if (have.tag === want.tag) score += 100;
    if (have.language === want.language) score += 50;
    if (want.region && have.region === want.region) score += 40;
    if (want.script && have.script === want.script) score += 20;
    if (voice.default) score += 4;
    if (voice.localService !== false) score += 2;
    scored.push({ voice, score, index });
  });
  scored.sort((x, y) => y.score - x.score || x.index - y.index);
  return scored.map((entry) => entry.voice);
}

/**
 * The voice to speak a tag with, or null when the list has none for the language.
 * @template {VoiceLike} V
 * @param {ReadonlyArray<V>} voices
 * @param {string} tag
 * @param {{preferred?: string, localOnly?: boolean}} [opts]   preferred: a voiceURI (or voice name) chosen by the user
 * @returns {V|null}
 */
export function chooseVoice(voices, tag, opts = {}) {
  if (opts.preferred) {
    const picked = voices.find((voice) => voice && (voice.voiceURI === opts.preferred || voice.name === opts.preferred));
    if (picked && !(opts.localOnly && picked.localService === false)) return picked;
  }
  return rankVoices(voices, tag, opts)[0] || null;
}

// ---------------------------------------------------------------------------------------------
// Splitting long text (pure)
// ---------------------------------------------------------------------------------------------

const DENSE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** A clause ends here: a good place to break a sentence that is too long by itself. */
const CLAUSE_END = /[,;:\u2014\u2013\u060C\u061B\u3001\uFF0C\uFF1B\uFF1A\u0964]\s*$/u;

/**
 * @param {string} lang @param {'sentence'|'word'} granularity
 * @returns {Intl.Segmenter|null}
 */
function segmenter(lang, granularity) {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null;
  try { return new Intl.Segmenter(lang || undefined, { granularity }); } catch { /* unknown tag */ }
  try { return new Intl.Segmenter(undefined, { granularity }); } catch { return null; }
}

/** Pack consecutive parts into pieces of at most `max` characters; a part longer than that stays alone. */
function pack(parts, max) {
  const pieces = [];
  let current = '';
  for (const part of parts) {
    if (current && current.length + part.length > max) { pieces.push(current); current = ''; }
    current += part;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Break one over-long sentence: at clause punctuation where that is enough, else between words. */
function breakSentence(sentence, lang, max) {
  const words = segmenter(lang, 'word');
  /** @type {string[]} */
  let tokens;
  if (words) {
    tokens = Array.from(words.segment(sentence), (part) => part.segment);
  } else {
    tokens = sentence.match(/\S+\s*|\s+/g) || [sentence];
  }
  // Clauses first: runs of tokens that end in clause punctuation.
  const clauses = [];
  let clause = '';
  for (const token of tokens) {
    clause += token;
    if (CLAUSE_END.test(clause)) { clauses.push(clause); clause = ''; }
  }
  if (clause) clauses.push(clause);
  const pieces = [];
  for (const piece of pack(clauses, max)) {
    if (piece.length <= max) { pieces.push(piece); continue; }
    // A clause that is still too long is cut between words, never inside one. Punctuation and spaces are glued
    // to the word before them so that no piece starts with a comma.
    const units = [];
    const inner = words ? Array.from(words.segment(piece)) : (piece.match(/\S+\s*|\s+/g) || [piece]).map((segment) => ({ segment, isWordLike: /\S/.test(segment) }));
    for (const part of inner) {
      if (units.length && !part.isWordLike) units[units.length - 1] += part.segment; else units.push(part.segment);
    }
    pieces.push(...pack(units, max));
  }
  return pieces;
}

/**
 * Split text into utterances that are each short enough to be spoken in one go: whole sentences packed together
 * up to the limit; a sentence that is longer by itself is broken at clause punctuation, then between words.
 * Nothing is dropped or reordered: the pieces joined by a space read as the input.
 * @param {string} text
 * @param {string} [lang]        BCP-47 tag, for the segmentation rules
 * @param {number} [maxChars]    default: 160, or 60 for scripts without spaces
 * @returns {string[]} trimmed, non-empty pieces
 */
export function splitForSpeech(text, lang = '', maxChars = 0) {
  const input = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!input) return [];
  const max = Math.max(8, Math.floor(maxChars || (DENSE_SCRIPT.test(input) ? MAX_CHARS_DENSE : MAX_CHARS)));
  if (input.length <= max) return [input];
  const sentences = segmenter(lang, 'sentence');
  const parts = sentences
    ? Array.from(sentences.segment(input), (part) => part.segment)
    : input.match(/[^.!?\u3002\uFF01\uFF1F\u0964]+[.!?\u3002\uFF01\uFF1F\u0964]*\s*/gu) || [input];
  const pieces = [];
  for (const piece of pack(parts, max)) {
    if (piece.length <= max) pieces.push(piece);
    else pieces.push(...breakSentence(piece, lang, max));
  }
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Voice list
// ---------------------------------------------------------------------------------------------

/** @type {Set<() => void>} */
const voiceListeners = new Set();
/** @type {any} the speechSynthesis object the 'voiceschanged' listener is attached to */
let watched = null;

function watchVoices() {
  const engine = synth();
  if (!engine || watched === engine) return;
  watched = engine;
  const changed = () => {
    for (const fn of [...voiceListeners]) {
      try { fn(); } catch (err) { console.error('[tts] voices listener threw', err); }
    }
  };
  if (typeof engine.addEventListener === 'function') engine.addEventListener('voiceschanged', changed);
  else if ('onvoiceschanged' in engine) /** @type {any} */ (engine).onvoiceschanged = changed;
}

/** @returns {SpeechSynthesisVoice[]} the voices known right now (empty until the browser has loaded them) */
function currentVoices() {
  const engine = synth();
  if (!engine) return [];
  watchVoices();
  try { return engine.getVoices() || []; } catch { return []; }
}

/**
 * The voice list, waiting for it to load when it is still empty (browsers load it asynchronously).
 * @param {number} [waitMs]
 * @returns {Promise<SpeechSynthesisVoice[]>} may still be empty: some platforms never list their voices
 */
export function loadVoices(waitMs = VOICES_WAIT_MS) {
  const now = currentVoices();
  if (now.length || !synth()) return Promise.resolve(now);
  return new Promise((resolve) => {
    /** @type {any} */
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      voiceListeners.delete(done);
      resolve(currentVoices());
    };
    voiceListeners.add(done);
    timer = setTimeout(done, waitMs);
  });
}

/**
 * Be told when the browser's voice list changes (it loads late, and changes when voices are installed).
 * @param {() => void} fn
 * @returns {() => void} unsubscribe
 */
export function onVoicesChanged(fn) {
  watchVoices();
  voiceListeners.add(fn);
  return () => { voiceListeners.delete(fn); };
}

/**
 * The voices for a language, best first (all voices when no language is given).
 * @param {string} [lang]  app language code
 * @param {{localOnly?: boolean}} [opts]
 * @returns {VoiceInfo[]}
 */
export function voices(lang, opts = {}) {
  const all = currentVoices();
  const list = lang ? rankVoices(all, speechLocale(lang), opts) : all.filter((voice) => !(opts.localOnly && voice.localService === false));
  return list.map((voice) => ({ voiceURI: voice.voiceURI, name: voice.name, lang: voice.lang, local: voice.localService !== false }));
}

// ---------------------------------------------------------------------------------------------
// Unlock
// ---------------------------------------------------------------------------------------------

let unlocked = false;
let unlockArmed = false;

/**
 * Allow programmatic speech later. Must run inside a user gesture (a click, a tap, a key press); it speaks an
 * empty utterance, which is inaudible. Safe to call any number of times.
 */
export function unlock() {
  if (unlocked) return;
  const engine = synth();
  const Utterance = /** @type {any} */ (globalThis).SpeechSynthesisUtterance;
  if (!engine || typeof Utterance !== 'function') return;
  unlocked = true;
  try {
    engine.resume();
    if (!engine.speaking && !engine.pending) engine.speak(new Utterance(''));
  } catch { /* nothing to unlock on this platform */ }
}

/** Unlock on the first user gesture, wherever it lands. */
function armUnlock() {
  if (unlockArmed || unlocked) return;
  const target = /** @type {any} */ (globalThis);
  if (!synth() || typeof target.addEventListener !== 'function') return;
  unlockArmed = true;
  // Events that count as a user gesture on every input type (a touch 'pointerdown' does not: the finger may scroll).
  const events = ['pointerup', 'touchend', 'keydown', 'click'];
  const once = () => {
    for (const type of events) target.removeEventListener(type, once, true);
    unlock();
  };
  for (const type of events) target.addEventListener(type, once, { capture: true, passive: true });
}

// ---------------------------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} Job
 * @property {string} text  @property {string} lang
 * @property {{rate?: number, voice?: string, signal?: AbortSignal}} opts
 * @property {import('./registry.js').StoreLike|undefined} store
 * @property {() => void} resolve  @property {(err: Error) => void} reject
 * @property {boolean} cancelled
 */

/** @type {Job[]} */
const queue = [];
/** @type {Job|null} */
let running = null;
/** Ends the utterance that is being spoken right now (set while one is). @type {(() => void)|null} */
let stopCurrent = null;
/** Utterances in flight, referenced so the browser cannot garbage-collect them before 'end'. */
const alive = new Set();
/** When speechSynthesis.cancel() was last called by this module (Date.now() scale). */
let cancelledAt = -Infinity;

/** @param {SpeechSynthesis|null} engine */
function cancelEngine(engine) {
  cancelledAt = Date.now();
  try { engine?.cancel(); } catch { /* ignore */ }
}

/** @param {Job} job */
function cancelJob(job) {
  if (job.cancelled) return;
  job.cancelled = true;
  const at = queue.indexOf(job);
  if (at >= 0) { queue.splice(at, 1); job.resolve(); return; }
  if (running === job && stopCurrent) stopCurrent();
}

async function pump() {
  if (running) return;
  while (queue.length) {
    const job = /** @type {Job} */ (queue.shift());
    running = job;
    try {
      await run(job);
      job.resolve();
    } catch (err) {
      job.reject(/** @type {Error} */ (err));
    }
    running = null;
  }
}

/** @param {Job} job */
async function run(job) {
  const engine = synth();
  const Utterance = /** @type {any} */ (globalThis).SpeechSynthesisUtterance;
  if (!engine || typeof Utterance !== 'function') throw new AppError('tts-failed', 'speech synthesis is not available', { reason: 'not-supported' });
  const all = await loadVoices();
  if (job.cancelled) return;

  const tag = speechLocale(job.lang);
  const localOnly = Boolean(job.store?.get('privacy.localOnly'));
  const preferred = job.opts.voice || job.store?.get('audio.voices')?.[job.lang] || '';
  const voice = chooseVoice(all, tag, { preferred, localOnly });
  // A known voice list without a voice for the language: another language's voice would read gibberish.
  // (An empty list is different: some platforms speak by tag without listing anything.)
  if (!voice && all.length) throw new AppError('no-voice', `no voice for ${tag}`, { lang: job.lang, tag, localOnly });

  const rate = clamp(Number(job.opts.rate ?? job.store?.get('audio.rate') ?? 1) || 1, 0.5, 2);
  // Slower speech takes longer per character: shorten the pieces to stay under the cut-off.
  const dense = DENSE_SCRIPT.test(job.text);
  const limit = Math.floor((dense ? MAX_CHARS_DENSE : MAX_CHARS) * Math.min(1, rate));
  for (const piece of splitForSpeech(job.text, tag, limit)) {
    const since = Date.now() - cancelledAt;
    // (`since` is negative only when the system clock was set back: no reason to wait then.)
    if (since >= 0 && since < AFTER_CANCEL_MS) await new Promise((resolve) => setTimeout(resolve, AFTER_CANCEL_MS - since));
    if (job.cancelled) return;
    await utter(engine, Utterance, piece, tag, voice, rate, job);
  }
}

/**
 * Speak one utterance and wait until it is over.
 * @param {SpeechSynthesis} engine @param {any} Utterance @param {string} text @param {string} tag
 * @param {SpeechSynthesisVoice|null} voice @param {number} rate @param {Job} job
 * @returns {Promise<void>}
 */
function utter(engine, Utterance, text, tag, voice, rate, job) {
  return new Promise((resolve, reject) => {
    /** @type {any} */
    let utterance;
    try {
      utterance = new Utterance(text);
      utterance.lang = voice?.lang ? voice.lang.replace(/_/g, '-') : tag;
      if (voice) utterance.voice = voice;
      utterance.rate = rate;
    } catch (err) {
      reject(new AppError('tts-failed', 'the utterance could not be prepared', { reason: String(/** @type {any} */ (err)?.name || err), lang: job.lang }));
      return;
    }
    alive.add(utterance);

    const android = isAndroid();
    let started = false;
    let settled = false;
    let idleTicks = 0;
    let elapsed = 0;

    /** @param {Error|null} [err] */
    const settle = (err = null) => {
      if (settled) return;
      settled = true;
      clearInterval(ticker);
      alive.delete(utterance);
      stopCurrent = null;
      utterance.onstart = utterance.onend = utterance.onerror = null;
      if (err) reject(err); else resolve();
    };

    const ticker = setInterval(() => {
      elapsed += TICK_MS;
      if (engine.speaking) { started = true; idleTicks = 0; } else if (!engine.pending) idleTicks += 1;
      // The 'end' event got lost (it happens): the engine has been idle for two checks in a row.
      if (started && idleTicks >= 2) { settle(); return; }
      if (!started && elapsed >= START_TIMEOUT_MS) {
        cancelEngine(engine);
        settle(new AppError('tts-failed', 'the utterance never started', { reason: 'no-start', lang: job.lang }));
        return;
      }
      // Desktop Chrome halts a long utterance after ~15 s unless nudged. The same nudge kills audio on Android.
      if (!android && started && elapsed % KEEPALIVE_MS === 0 && engine.speaking) {
        try { engine.pause(); engine.resume(); } catch { /* ignore */ }
      }
    }, TICK_MS);

    utterance.onstart = () => { started = true; };
    utterance.onend = () => settle();
    utterance.onerror = (event) => {
      const reason = String(event?.error || 'error');
      // Cut short by cancel() — ours or anybody's: that is an ending, not a failure.
      if (reason === 'interrupted' || reason === 'canceled') { settle(); return; }
      const code = reason === 'language-unavailable' || reason === 'voice-unavailable' ? 'no-voice' : 'tts-failed';
      settle(new AppError(code, `speech synthesis: ${reason}`, { reason, lang: job.lang, tag }));
    };

    stopCurrent = () => {
      cancelEngine(engine);
      settle();
    };

    try {
      engine.resume();              // Chrome can be stuck in a paused state, in which speak() does nothing
      engine.speak(utterance);
    } catch (err) {
      settle(new AppError('tts-failed', 'speech synthesis refused the utterance', { reason: String(/** @type {any} */ (err)?.name || err), lang: job.lang }));
    }
  });
}

/**
 * Speak `text` in `lang`. Utterances queue: a call made while another is speaking starts when that one is done.
 * @param {string} text
 * @param {string} lang   app language code
 * @param {{rate?: number, voice?: string, signal?: AbortSignal}} [opts]  rate 0.5–2 (default: settings `audio.rate`);
 *   voice: a voiceURI (default: settings `audio.voices[lang]`); an aborted signal stops this speech and resolves
 * @param {import('./registry.js').StoreLike} [store]
 * @returns {Promise<void>} resolves when the text has been spoken (or cancelled)
 * @throws {AppError} 'no-voice' (no voice for the language; with privacy.localOnly: none on the device),
 *   'tts-failed' (data.reason: the browser's error, e.g. 'not-allowed' before the first user gesture,
 *   'synthesis-failed', 'network', 'no-start')
 */
export function speak(text, lang, opts = {}, store) {
  const signal = opts.signal;
  if (!String(text ?? '').trim() || signal?.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    /** @type {Job} */
    const job = { text: String(text), lang, opts, store, cancelled: false, resolve: () => {}, reject: () => {} };
    const onAbort = () => cancelJob(job);
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    job.resolve = () => { cleanup(); resolve(); };
    job.reject = (err) => { cleanup(); reject(err); };
    signal?.addEventListener('abort', onAbort, { once: true });
    queue.push(job);
    void pump();
  });
}

/** Stop speaking and drop everything that is queued. Every pending speak() resolves. */
export function cancel() {
  for (const job of queue.splice(0)) { job.cancelled = true; job.resolve(); }
  if (running) {
    running.cancelled = true;
    if (stopCurrent) stopCurrent();
  } else {
    // Nothing of ours is speaking; still silence whatever the page may have queued directly.
    cancelEngine(synth());
  }
}

/** Whether something is being spoken or waiting to be. */
export function speaking() {
  return Boolean(running) || queue.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

/**
 * Where speech for `lang` is synthesised: the browser maker's cloud when the voice that would speak is a remote one
 * ('google' for Chrome and for voices named "Google …", 'vendor' otherwise).
 * @param {import('./registry.js').StoreLike|undefined} store @param {string|undefined} lang
 * @returns {'device'|'google'|'vendor'}
 */
function whereFor(store, lang) {
  if (!lang) return 'device';
  let localOnly = false;
  let preferred = '';
  try {
    localOnly = Boolean(store?.get('privacy.localOnly'));
    preferred = store?.get('audio.voices')?.[lang] || '';
  } catch { /* a store without these paths */ }
  const voice = chooseVoice(currentVoices(), speechLocale(lang), { preferred, localOnly });
  return voice && voice.localService === false ? (/^Google\b/.test(voice.name || '') ? 'google' : browserCloud()) : 'device';
}

/**
 * @param {Partial<import('./registry.js').EngineContext>} [ctx]
 */
export function createBrowserTts(ctx = {}) {
  const store = ctx.store;
  armUnlock();
  watchVoices();
  return {
    /** @param {string} text @param {string} lang @param {{rate?: number, voice?: string, signal?: AbortSignal}} [opts] */
    speak: (text, lang, opts) => speak(text, lang, opts, store),
    cancel,
    /** @param {string} [lang] @returns {VoiceInfo[]} */
    voices: (lang) => voices(lang, { localOnly: Boolean(store?.get('privacy.localOnly')) }),
    unlock,
    speaking,
  };
}

/** @type {import('./registry.js').EngineDescriptor[]} */
export const engines = [{
  id: 'browser',
  kind: 'tts',
  where: (store, opts) => whereFor(store, opts?.lang),
  available: () => Boolean(synth()) && typeof (/** @type {any} */ (globalThis).SpeechSynthesisUtterance) === 'function',
  supports: (lang) => {
    const all = currentVoices();
    // Until the list has loaded nothing can be ruled out; speak() waits for it and reports 'no-voice' if need be.
    return all.length === 0 || rankVoices(all, speechLocale(lang)).length > 0;
  },
  create: (ctx) => createBrowserTts(ctx),
}];
