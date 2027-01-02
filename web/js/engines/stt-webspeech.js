/**
 * Speech-to-text through the browser's own recogniser (Web Speech API).
 *
 * What the wrapper adds to a bare `SpeechRecognition`:
 *
 *   - It keeps listening. Browsers end a recognition session whenever they like (Chrome's service after about a
 *     minute or on a network hiccup; Chrome on Android after every utterance and whenever the page is hidden), so a
 *     new session is started while the caller wants to listen: after 250 ms when the last one was healthy, with a
 *     doubling back-off (up to 8 s) while sessions keep failing.
 *   - pause() / resume() for ducking: the recogniser is released while the app itself speaks, and nothing that was
 *     in flight at that moment is delivered afterwards.
 *   - A final is delivered once. Results are tracked per session by index, and the Android habit of flagging
 *     growing interim results as final (with confidence 0) is recognised.
 *   - Errors are AppError codes. Listening ends with 'mic-denied', 'mic-unavailable', 'unsupported-language',
 *     'local-only', 'not-supported' or 'no-audio-track'; it carries on, retrying, after 'network' and 'stt-failed'
 *     (err.data.retrying is true). 'no-speech' and 'aborted' are part of normal operation and are never reported;
 *     neither is 'phrases-not-supported'.
 *
 * Platform features, each feature-detected (state of January 2027):
 *
 *   - start(track): Chrome/Edge desktop 135+ and Firefox 160+ recognise a MediaStreamTrack — tab or file audio, or
 *     a getUserMedia track with echo cancellation and a chosen device. See canRecognizeTracks().
 *   - On-device recognition (Chrome desktop 139+, Firefox 160+): used automatically when the language pack is
 *     installed, required when the `privacy.localOnly` setting is on. See onDevice() / installOnDevice().
 *   - Contextual biasing: `phrases` (glossary terms, names) are handed to the recogniser where it takes them, which
 *     is on-device recognition only.
 *
 * `where` is truthful: 'device' only while on-device recognition is known to be available for the language (then
 * listen() uses it); otherwise the browser maker's cloud recogniser: 'google' in Chrome, 'vendor' elsewhere.
 */
import { AppError, browserCloud } from '../core/util.js';
import * as languages from '../core/languages.js';

/** Pause between two healthy recognition sessions (v1 value: long enough for the browser to release the mic). */
export const RESTART_MS = 250;
/** Ceiling of the restart back-off while sessions keep failing. */
export const BACKOFF_MAX_MS = 8000;
/** A session that lasted this long, or produced a result, was healthy: the back-off starts over. */
const HEALTHY_MS = 2000;
/** Delay before listening again after resume() — lets the audio session switch back from playback (Android). */
export const RESUME_MS = 200;
/** After stop(): how long the recogniser gets to deliver its last final before it is cut off. */
const STOP_GRACE_MS = 1500;
/** How long an aborted recogniser gets to report 'end' before a new one is started regardless. */
const WIND_DOWN_MS = 1000;
/** listen() never waits longer than this for the on-device availability answer. */
const PROBE_TIMEOUT_MS = 1500;
/** Boost of a biasing phrase (range 0–10; 1 is neutral). */
const PHRASE_BOOST = 3;
/** Precaution: no more than this many biasing phrases are handed to the recogniser. */
const MAX_PHRASES = 100;

/** @typedef {'available'|'downloadable'|'downloading'|'unavailable'} OnDeviceStatus */
const STATUSES = ['available', 'downloadable', 'downloading', 'unavailable'];

const noop = () => {};

/** The recogniser constructor of this browser, or null. Read at call time so that tests can install a fake. */
function recognitionCtor() {
  const scope = /** @type {any} */ (globalThis);
  return scope.SpeechRecognition || scope.webkitSpeechRecognition || null;
}

/**
 * The Web Speech tag to recognise a language with, or null when the language registry has none for it.
 * 'hi' → 'hi-IN'. A tag with a region asks for that regional variant where the recogniser has one
 * ('en-IN' → 'en-IN'), and falls back to the language's default tag otherwise.
 * @param {string} lang  app code, or a tag the registry can resolve
 * @returns {string|null}
 */
export function speechTag(lang) {
  if (!lang || typeof lang !== 'string' || lang === 'auto') return null;
  const registry = /** @type {any} */ (languages);
  try {
    if (typeof registry.speechTag === 'function') {
      let region = '';
      try { region = new Intl.Locale(lang.replace(/_/g, '-')).region || ''; } catch { region = ''; }
      return registry.speechTag(lang, region) || null;
    }
    let known = registry.getLang(lang) || null;
    if (!known) {
      const resolved = registry.resolveLang(lang);
      known = typeof resolved === 'string' ? registry.getLang(resolved) : resolved;
    }
    return known?.s?.ws || null;
  } catch {
    return null;
  }
}

/**
 * Whether start() takes a MediaStreamTrack here.
 *
 * There is no direct probe: on a browser without the overload the argument is ignored and start(track) would
 * quietly listen to the microphone instead. The test is therefore a conservative proxy: the unprefixed constructor
 * with the `phrases` attribute, which Chromium exposes on exactly the platforms where track input is enabled
 * (Windows, macOS, Linux; 142+) and which Firefox has had since it gained track input (160).
 * @returns {boolean}
 */
export function canRecognizeTracks() {
  const Ctor = /** @type {any} */ (globalThis).SpeechRecognition;
  try { return typeof Ctor === 'function' && 'phrases' in Ctor.prototype; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// On-device recognition
// ---------------------------------------------------------------------------------------------

/** What the browser last said about on-device recognition, per Web Speech tag. @type {Map<string, OnDeviceStatus>} */
const onDeviceKnown = new Map();
/** Availability questions in flight, per tag. @type {Map<string, Promise<OnDeviceStatus>>} */
const probes = new Map();
/** @type {Set<(lang: string, status: OnDeviceStatus) => void>} */
const onDeviceListeners = new Set();

/** @param {string|null} tag @param {OnDeviceStatus} status */
function remember(tag, status) {
  if (!tag) return status;
  const before = onDeviceKnown.get(tag);
  onDeviceKnown.set(tag, status);
  // The first answer being 'unavailable' changes nothing for anybody: that was the assumption.
  if (before !== status && !(before === undefined && status === 'unavailable')) {
    for (const fn of [...onDeviceListeners]) {
      try { fn(tag, status); } catch (err) { console.error('[webspeech] on-device listener threw', err); }
    }
  }
  return status;
}

/**
 * Whether asking the browser about on-device recognition is safe. The headless Chromium shell (automated tests,
 * crawlers, link previews) has no speech service behind `SpeechRecognition.available()`: the call takes the whole
 * page down instead of answering (measured on Chromium 159). There is no speech on such a browser anyway.
 * @returns {boolean}
 */
function canProbeOnDevice() {
  try { return !/HeadlessChrome/i.test(String(globalThis.navigator?.userAgent || '')); } catch { return true; }
}

/**
 * Can this browser recognise `lang` on the device itself, with no audio leaving it?
 *
 *   'available'     the language pack is installed: listen() uses it
 *   'downloadable'  a pack exists; installOnDevice() fetches it. Browsers also answer this for an installed pack
 *                   until the site has asked to install it once (a privacy measure) — call installOnDevice() then
 *   'downloading'   a download is in progress
 *   'unavailable'   not on this browser, or not for this language
 *
 * The answer is remembered; the engine's `where` reads it. Never rejects.
 * @param {string} lang
 * @returns {Promise<OnDeviceStatus>}
 */
export async function onDevice(lang) {
  const tag = speechTag(lang);
  const Ctor = recognitionCtor();
  if (!tag) return 'unavailable';
  if (typeof Ctor?.available !== 'function' || !canProbeOnDevice()) return remember(tag, 'unavailable');
  let pending = probes.get(tag);
  if (!pending) {
    pending = Promise.resolve()
      .then(() => Ctor.available({ langs: [tag], processLocally: true }))
      .then((status) => (STATUSES.includes(status) ? status : 'unavailable'), () => 'unavailable')
      .then((status) => {
        probes.delete(tag);
        return remember(tag, /** @type {OnDeviceStatus} */ (status));
      });
    probes.set(tag, pending);
  }
  return pending;
}

/**
 * Download (or unlock) the on-device language pack. Call it from a click or tap: browsers refuse to start a
 * download without a user gesture.
 * @param {string} lang
 * @returns {Promise<OnDeviceStatus>} the status afterwards; 'available' when the pack can be used now
 * @throws {AppError} 'unsupported-language' (no Web Speech tag), 'not-supported' (no on-device recognition in this
 *   browser), 'needs-gesture' (not called from a user gesture), 'network' (the download failed)
 */
export async function installOnDevice(lang) {
  const tag = speechTag(lang);
  const Ctor = recognitionCtor();
  if (!tag) throw new AppError('unsupported-language', `no Web Speech tag for ${lang}`, { lang, engine: 'webspeech' });
  if (typeof Ctor?.install !== 'function' || typeof Ctor?.available !== 'function' || !canProbeOnDevice()) {
    throw new AppError('not-supported', 'this browser has no on-device speech recognition', { feature: 'on-device-speech' });
  }
  // install() goes first, with nothing awaited before it, so that the user gesture is still fresh.
  let installing;
  try {
    // `processLocally: true` is required: Chrome resolves false and installs nothing without it.
    installing = Ctor.install({ langs: [tag], processLocally: true });
  } catch (err) {
    installing = Promise.reject(err);
  }
  if (onDeviceKnown.get(tag) !== 'available') remember(tag, 'downloading');
  try {
    await installing;
  } catch (err) {
    await onDevice(lang);
    if (err?.name === 'NotAllowedError') {
      throw new AppError('needs-gesture', 'installing a language pack needs a user gesture', { lang, feature: 'on-device-speech' });
    }
    throw new AppError('network', `the language pack for ${tag} could not be installed`, { lang, stage: 'install', reason: String(err?.name || err) });
  }
  return onDevice(lang);
}

/**
 * The remembered answer of onDevice() for a language, without asking the browser (undefined: never asked).
 * @param {string} lang
 * @returns {OnDeviceStatus|undefined}
 */
export function onDeviceCached(lang) {
  const tag = speechTag(lang);
  return tag ? onDeviceKnown.get(tag) : undefined;
}

/**
 * Be told when the on-device status of a language changes (and with it the engine's `where`).
 * @param {(tag: string, status: OnDeviceStatus) => void} fn   tag: the Web Speech tag, e.g. 'hi-IN'
 * @returns {() => void} unsubscribe
 */
export function watchOnDevice(fn) {
  onDeviceListeners.add(fn);
  return () => { onDeviceListeners.delete(fn); };
}

/** Forget every remembered on-device answer (tests; after the user changed browser settings). */
export function resetOnDevice() {
  onDeviceKnown.clear();
  probes.clear();
}

/**
 * Where the audio of `lang` is recognised. Truthful by construction: 'device' is only claimed for an answer the
 * browser has actually given, and listen() then uses on-device recognition. The first question about a language
 * starts the probe and answers with the cloud; watchOnDevice() reports when that changes.
 * @param {string|undefined} lang
 * @returns {'device'|'google'|'vendor'}
 */
function whereFor(lang) {
  const tag = lang ? speechTag(lang) : null;
  if (!tag) return browserCloud();
  const status = onDeviceKnown.get(tag);
  if (status === undefined) { void onDevice(/** @type {string} */ (lang)); return browserCloud(); }
  return status === 'available' ? 'device' : browserCloud();
}

// ---------------------------------------------------------------------------------------------
// listen()
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} FinalMeta
 * @property {string} lang                 the Web Speech tag that was recognised, e.g. 'hi-IN'
 * @property {'device'|'google'|'vendor'} where     where this utterance was recognised
 * @property {number} [confidence]         0..1 when the recogniser reports one (0 = not reported)
 * @property {number} [t0]                 wall-clock ms (Date.now() scale) of the start of the speech, where the
 * @property {number} [t1]                 browser reports timestamps (Chrome desktop 159+); t1 = its end
 *
 * @typedef {'starting'|'listening'|'reconnecting'|'paused'|'stopped'} ListenState
 *   starting      waiting for the recogniser to open the audio
 *   listening     recognising (brief gaps between sessions are not reported)
 *   reconnecting  the last session failed; trying again with a back-off
 *   paused        pause() was called
 *   stopped       over: stop(), abort(), the track ended, or a fatal error (reported through onError first)
 *
 * @typedef {Object} ListenOptions
 * @property {string} lang                         app language code
 * @property {MediaStreamTrack} [track]            recognise this audio track instead of the default microphone
 *                                                 (see canRecognizeTracks). Where the browser cannot, the default
 *                                                 microphone is used — unless requireTrack is set
 * @property {boolean} [requireTrack]              fail with 'not-supported' rather than fall back to the microphone
 *                                                 (set it for tab and file audio, where the microphone would be wrong)
 * @property {string[]} [phrases]                  words to bias recognition towards (glossary terms, names)
 * @property {(text: string) => void} [onInterim]  the words being recognised, revised freely; '' clears them
 * @property {(text: string, meta: FinalMeta) => void} [onFinal]   a finished utterance, delivered once
 * @property {(state: ListenState) => void} [onState]
 * @property {(err: AppError) => void} [onError]   err.data.retrying === true: still listening, will recover by
 *                                                 itself; otherwise listening has stopped
 *
 * @typedef {Object} ListenHandle
 * @property {() => void} stop     finish: what was being said is still delivered, then 'stopped'
 * @property {() => void} abort    end now; nothing is delivered any more
 * @property {() => void} pause    release the recogniser (while the app speaks); nothing in flight is delivered
 * @property {() => void} resume   listen again after pause()
 * @property {ListenState} state
 * @property {'device'|'google'|'vendor'} where   where audio is being recognised right now
 */

/** @param {unknown} phrases @returns {string[]} trimmed, de-duplicated, capped */
function cleanPhrases(phrases) {
  if (!Array.isArray(phrases)) return [];
  const seen = new Set();
  for (const phrase of phrases) {
    const text = typeof phrase === 'string' ? phrase.normalize('NFC').trim() : '';
    if (text) seen.add(text);
    if (seen.size >= MAX_PHRASES) break;
  }
  return [...seen];
}

/** Chrome on Android flags interim results as final (confidence 0) while the utterance is still growing. */
function isAndroid() {
  const nav = /** @type {any} */ (globalThis).navigator;
  return Boolean(nav && (nav.userAgentData?.platform === 'Android' || /Android/i.test(nav.userAgent || '')));
}

/**
 * @param {import('./registry.js').StoreLike|undefined} store
 * @param {ListenOptions} opts
 * @returns {ListenHandle}
 */
function listen(store, opts) {
  const { lang, track = null } = opts;
  const onInterim = opts.onInterim || noop;
  const onFinal = opts.onFinal || noop;
  const onState = opts.onState || noop;
  const onError = opts.onError || noop;
  const tag = speechTag(lang);
  const phrases = cleanPhrases(opts.phrases);
  const android = isAndroid();

  let active = true;            // until stop() has finished, abort(), or a fatal error
  let ready = false;            // the start-up checks are done
  let paused = false;
  let stopping = false;         // stop() was called: waiting for the last final
  /** @type {any} the recogniser whose events count */
  let rec = null;
  /** @type {any} an aborted recogniser that has not reported 'end' yet */
  let winding = null;
  let startWanted = false;      // start as soon as `winding` has ended
  /** @type {any} */ let restartTimer = null;
  /** @type {any} */ let windTimer = null;
  /** @type {any} */ let stopTimer = null;
  let local = false;            // on-device recognition in effect
  let useTrack = false;
  let usePhrases = phrases.length > 0;
  let backoff = RESTART_MS;
  let outage = '';              // error code reported for the current run of failing sessions
  let shownInterim = '';
  /** @type {ListenState|''} */
  let state = '';

  /** A callback of the caller must not break the state machine. */
  const call = (fn, ...args) => {
    try { fn(...args); } catch (err) { console.error('[webspeech] callback threw', err); }
  };
  /** @param {ListenState} next */
  const setState = (next) => {
    if (state === next) return;
    state = next;
    call(onState, next);
  };
  const showInterim = (text) => {
    if (text === shownInterim) return;
    shownInterim = text;
    call(onInterim, text);
  };
  const localOnly = () => Boolean(store?.get('privacy.localOnly'));

  const onTrackEnded = () => handle.stop();
  const onVisibility = () => {
    // Chrome on Android aborts recognition when the page is hidden; do not sit out a long back-off once it is back.
    if (globalThis.document?.visibilityState === 'visible' && active && !paused && !stopping && !rec && restartTimer) {
      backoff = RESTART_MS;
      schedule(RESTART_MS);
    }
  };

  /** Let go of everything; after this no event of any recogniser has an effect. */
  function release() {
    active = false;
    clearTimeout(restartTimer); restartTimer = null;
    clearTimeout(windTimer); windTimer = null;
    clearTimeout(stopTimer); stopTimer = null;
    const current = rec;
    rec = null;
    winding = null;
    startWanted = false;
    if (current) { try { current.abort(); } catch { /* not started */ } }
    if (track && typeof track.removeEventListener === 'function') track.removeEventListener('ended', onTrackEnded);
    if (typeof globalThis.document?.removeEventListener === 'function') globalThis.document.removeEventListener('visibilitychange', onVisibility);
  }

  function finish() {
    if (!active) return;
    release();
    showInterim('');
    setState('stopped');
  }

  /** A failure that ends listening. @param {AppError} err */
  function fail(err) {
    if (!active) return;
    release();
    showInterim('');
    call(onError, err);
    setState('stopped');
  }

  /** @param {number} delay */
  function schedule(delay) {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { restartTimer = null; startEngine(); }, delay);
  }

  /** Abort a recogniser and wait (briefly) for its 'end', so that two never hold the microphone at once. */
  function wind(old) {
    winding = old;
    try { old.abort(); } catch { /* not started */ }
    clearTimeout(windTimer);
    windTimer = setTimeout(() => windDone(old), WIND_DOWN_MS);
  }

  function windDone(old) {
    if (winding !== old) return;
    winding = null;
    clearTimeout(windTimer); windTimer = null;
    if (startWanted) { startWanted = false; startEngine(); }
  }

  function startEngine() {
    if (!active || !ready || paused || stopping || rec) return;
    if (winding) { startWanted = true; return; }
    const Ctor = recognitionCtor();
    if (!Ctor) { fail(new AppError('not-supported', 'speech recognition is not available', { feature: 'speech-recognition' })); return; }

    /** @type {any} */
    const mine = new Ctor();
    const startedAt = Date.now();
    let audioAt = startedAt;      // when the session's audio timeline began (for result timestamps)
    let firstOpen = 0;            // every result below this index has been delivered as a final
    const done = new Set();       // delivered indexes at or above firstOpen
    let gotResult = false;
    let failed = false;           // the session reported an error that counts as a failure
    let quiet = false;            // the session was ended on purpose to change its settings: no back-off
    /** Android: the latest "final" that was really an interim. @type {{index: number, text: string}|null} */
    let held = null;

    /** @param {string} text @param {any} [result] @param {any} [alternative] */
    const deliver = (text, result, alternative) => {
      /** @type {FinalMeta} */
      const meta = { lang: /** @type {string} */ (tag), where: local ? 'device' : browserCloud() };
      if (typeof alternative?.confidence === 'number') meta.confidence = alternative.confidence;
      if (typeof result?.speechStartTime === 'number' && typeof result?.speechEndTime === 'number') {
        meta.t0 = Math.round(audioAt + result.speechStartTime * 1000);
        meta.t1 = Math.round(audioAt + result.speechEndTime * 1000);
      }
      call(onFinal, text, meta);
    };

    mine.lang = tag;
    mine.continuous = true;
    mine.interimResults = true;
    try { mine.maxAlternatives = 1; } catch { /* optional */ }
    if (local) {
      mine.processLocally = true;
      // On-device output is unpunctuated unless asked for; translation is better with sentence marks.
      if ('unspokenPunctuation' in mine) { try { mine.unspokenPunctuation = true; } catch { /* optional */ } }
      const Phrase = /** @type {any} */ (globalThis).SpeechRecognitionPhrase;
      if (usePhrases && typeof Phrase === 'function' && 'phrases' in mine) {
        // Biasing is an extra: a recogniser that refuses the phrases must still listen.
        try { mine.phrases = phrases.map((phrase) => new Phrase(phrase, PHRASE_BOOST)); } catch { usePhrases = false; }
      }
    }

    mine.onstart = () => { if (rec === mine) setState('listening'); };
    mine.onaudiostart = () => { if (rec === mine) audioAt = Date.now(); };

    mine.onresult = (event) => {
      if (rec !== mine) return;
      gotResult = true;
      outage = '';
      const results = event?.results;
      if (!results) return;
      let interim = '';
      for (let i = firstOpen; i < results.length; i++) {
        if (done.has(i)) continue;
        const result = results[i];
        const alternative = result?.[0];
        const text = String(alternative?.transcript || '');
        if (result?.isFinal && !(android && alternative?.confidence === 0)) {
          done.add(i);
          if (held?.index === i) held = null;
          const trimmed = text.trim();
          if (trimmed) deliver(trimmed, result, alternative);
          if (rec !== mine) return;       // the caller paused or stopped from inside onFinal
        } else {
          if (result?.isFinal) held = { index: i, text };
          interim += text;
        }
      }
      while (done.has(firstOpen)) { done.delete(firstOpen); firstOpen += 1; }
      showInterim(interim);
    };

    mine.onerror = (event) => {
      if (rec !== mine) return;
      const code = String(event?.error || '');
      if (code === 'no-speech' || code === 'aborted') return;     // silence, or our own abort(): normal operation
      if (code === 'phrases-not-supported') {
        // Biasing is not possible in this configuration: carry on without it, and never tell the user.
        usePhrases = false;
        quiet = true;
        try { mine.abort(); } catch { /* already over */ }
        return;
      }
      if (local && (code === 'language-not-supported' || code === 'service-not-allowed')) {
        // The language pack turned out not to be usable (removed, or blocked by policy).
        local = false;
        remember(tag, 'unavailable');
        if (localOnly()) {
          fail(new AppError('local-only', `no on-device speech recognition for ${tag}`, { lang, engine: 'webspeech', status: 'unavailable' }));
          return;
        }
        quiet = true;                     // the next session uses the cloud recogniser
        return;
      }
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        fail(new AppError('mic-denied', 'the microphone or speech recognition is not allowed', { reason: code, engine: 'webspeech' }));
        return;
      }
      if (code === 'language-not-supported') {
        fail(new AppError('unsupported-language', `the recogniser does not support ${tag}`, { lang, tag, engine: 'webspeech' }));
        return;
      }
      if (code === 'audio-capture') {
        fail(new AppError('mic-unavailable', 'no microphone could be opened', { reason: code, engine: 'webspeech' }));
        return;
      }
      // Everything else may pass (the network comes back, the service recovers): report it once per outage and
      // keep trying.
      failed = true;
      const mapped = code === 'network' ? 'network' : 'stt-failed';
      if (outage !== mapped && !stopping) {
        outage = mapped;
        call(onError, new AppError(mapped, `speech recognition: ${code || 'error'}`, { reason: code, engine: 'webspeech', retrying: true }));
      }
    };

    mine.onend = () => {
      if (winding === mine) { windDone(mine); return; }
      if (rec !== mine) return;
      rec = null;
      if (held && !done.has(held.index)) {
        // Android ended the utterance without ever sending a real final: what it had is the final.
        const text = held.text.trim();
        held = null;
        if (text) deliver(text, null, null);
      }
      showInterim('');
      if (!active) return;
      if (stopping) { finish(); return; }
      if (paused) return;
      const healthy = !failed && (quiet || gotResult || Date.now() - startedAt >= HEALTHY_MS);
      if (healthy) {
        backoff = RESTART_MS;
        schedule(RESTART_MS);
      } else {
        setState('reconnecting');
        schedule(backoff);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    };

    rec = mine;
    try {
      if (useTrack) mine.start(track); else mine.start();
    } catch (err) {
      rec = null;
      if (useTrack && track.readyState !== 'live') { finish(); return; }   // the shared tab or file is gone
      // InvalidStateError and friends: the browser is not ready for another session yet.
      setState('reconnecting');
      schedule(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }

  /** @type {ListenHandle} */
  const handle = {
    stop() {
      if (!active || stopping) return;
      stopping = true;
      clearTimeout(restartTimer); restartTimer = null;
      if (!rec) { finish(); return; }
      try { rec.stop(); } catch { finish(); return; }
      stopTimer = setTimeout(finish, STOP_GRACE_MS);
    },
    abort() {
      finish();
    },
    pause() {
      if (!active || paused || stopping) return;
      paused = true;
      clearTimeout(restartTimer); restartTimer = null;
      startWanted = false;
      const current = rec;
      rec = null;                         // from here on its results and errors are ignored
      if (current) wind(current);
      showInterim('');
      setState('paused');
    },
    resume() {
      if (!active || !paused || stopping) return;
      paused = false;
      backoff = RESTART_MS;
      setState('starting');
      schedule(RESUME_MS);
    },
    get state() { return state || 'starting'; },
    get where() { return local ? 'device' : browserCloud(); },
  };

  // Start-up. Nothing is reported before the caller holds the handle.
  (async () => {
    await Promise.resolve();
    if (!active) return;
    setState('starting');
    if (!recognitionCtor()) {
      fail(new AppError('not-supported', 'speech recognition is not available', { feature: 'speech-recognition' }));
      return;
    }
    if (!tag) {
      fail(new AppError('unsupported-language', `no Web Speech tag for ${lang}`, { lang, engine: 'webspeech' }));
      return;
    }
    if (track) {
      if (canRecognizeTracks()) {
        if (track.kind !== 'audio' || track.readyState !== 'live') {
          fail(new AppError('no-audio-track', 'the track is not a live audio track', { engine: 'webspeech' }));
          return;
        }
        useTrack = true;
        if (typeof track.addEventListener === 'function') track.addEventListener('ended', onTrackEnded);
      } else if (opts.requireTrack) {
        fail(new AppError('not-supported', 'this browser cannot recognise an audio track', { feature: 'speech-track' }));
        return;
      }
    }
    // Ask afresh (packs get installed and removed), but do not hang on a browser that never answers.
    /** @type {any} */
    let timer = null;
    const status = await Promise.race([
      onDevice(lang),
      new Promise((resolve) => { timer = setTimeout(() => resolve(onDeviceKnown.get(tag) || 'unavailable'), PROBE_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    if (!active) return;
    local = status === 'available';
    if (!local && localOnly()) {
      fail(new AppError('local-only', `no on-device speech recognition for ${tag}`, { lang, engine: 'webspeech', status }));
      return;
    }
    if (typeof globalThis.document?.addEventListener === 'function') globalThis.document.addEventListener('visibilitychange', onVisibility);
    ready = true;
    startEngine();
  })();

  return handle;
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

/**
 * @param {Partial<import('./registry.js').EngineContext>} [ctx]
 * @returns {{listen: (opts: ListenOptions) => ListenHandle, onDevice: typeof onDevice, installOnDevice: typeof installOnDevice}}
 */
export function createWebSpeechStt(ctx = {}) {
  const store = ctx.store;
  return {
    listen: (opts) => listen(store, opts),
    onDevice,
    installOnDevice,
  };
}

/** @type {import('./registry.js').EngineDescriptor[]} */
export const engines = [{
  id: 'webspeech',
  kind: 'stt',
  where: (store, opts) => whereFor(opts?.lang),
  modes: {
    listen: true,
    /** A media track (tab or file audio) can be recognised only where start(track) exists. */
    get track() { return canRecognizeTracks(); },
  },
  available: () => Boolean(recognitionCtor()),
  supports: (lang) => Boolean(speechTag(lang)),
  create: (ctx) => createWebSpeechStt(ctx),
}];
