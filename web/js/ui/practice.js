/**
 * "Say it yourself": the pronunciation coach behind any translated line.
 * Hear the phrase (normally and slowly), say it, and see which words a phone listening in that language understood.
 *
 * Honest by design: the recogniser is NOT given the phrase as a hint (that would make it hear what we hope for),
 * the score says how much was understood rather than how "good" an accent is, and when speech recognition does not
 * exist for the language or the browser the sheet says so and stays useful for listening.
 */
import { h, mount } from '../core/dom.js';
import { t, i18n, fmt } from '../core/i18n.js';
import { icon } from './icons.js';
import { micButton } from './components/controls.js';
import { scoreAttempt, phraseRuns, simulateHeard, tokenise } from './practice-score.js';

/** Listening stops by itself after this long. */
export const LISTEN_MS = 8000;
/** How long a stopped recogniser gets to deliver its last words. */
const GRACE_MS = 1200;
/** Speaking rate of "Slowly", relative to the user's usual rate. */
export const SLOW_RATE = 0.7;

/** @typedef {typeof import('../app.js').app} App */
/** @typedef {import('./practice-score.js').Attempt} Attempt */

/**
 * A voice straight from the browser, for when the engine registry cannot be loaded.
 * @param {App} app
 * @returns {{speak: (text: string, lang: string, opts?: {rate?: number}) => Promise<void>, cancel: () => void}|null}
 */
function directVoice(app) {
  const synth = /** @type {SpeechSynthesis|undefined} */ (globalThis.speechSynthesis);
  const Utterance = /** @type {typeof SpeechSynthesisUtterance|undefined} */ (/** @type {any} */ (globalThis).SpeechSynthesisUtterance);
  if (!synth || !Utterance) return null;
  return {
    speak(text, lang, opts = {}) {
      return new Promise((resolve, reject) => {
        const tag = app.langs?.speechTag?.(lang, app.region()) || app.langs?.localeFor?.(lang) || lang;
        const base = tag.split('-')[0].toLowerCase();
        const voices = synth.getVoices();
        const voice = voices.find((candidate) => candidate.lang.toLowerCase() === tag.toLowerCase())
          || voices.find((candidate) => candidate.lang.toLowerCase().split(/[-_]/)[0] === base);
        if (voices.length && !voice) { reject(Object.assign(new Error('no voice'), { code: 'no-voice', data: { lang } })); return; }
        const utterance = new Utterance(text);
        utterance.lang = tag;
        if (voice) utterance.voice = voice;
        utterance.rate = opts.rate || 1;
        utterance.onend = () => resolve();
        utterance.onerror = (event) => {
          if (event.error === 'interrupted' || event.error === 'canceled') resolve();
          else reject(Object.assign(new Error(event.error), { code: event.error === 'language-unavailable' || event.error === 'voice-unavailable' ? 'no-voice' : 'tts-failed', data: { lang } }));
        };
        synth.cancel();
        synth.speak(utterance);
      });
    },
    cancel() { synth.cancel(); },
  };
}

/**
 * Open the coach for one phrase.
 * @param {App} app
 * @param {{text: string, lang: string, roman?: string}} phrase   the line to practise, its language, its Latin-letter reading
 * @returns {import('./sheet.js').SheetHandle}
 */
export function openPractice(app, { text, lang, roman }) {
  const phrase = String(text ?? '').trim();
  const language = i18n.langName(lang);
  const demo = Boolean(app.demo);

  // ---- state ---------------------------------------------------------------------------------
  let closed = false;
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const timers = new Set();
  /** @param {() => void} fn @param {number} ms */
  const later = (fn, ms) => {
    const id = setTimeout(() => { timers.delete(id); if (!closed) fn(); }, ms);
    timers.add(id);
    return id;
  };
  /** @param {ReturnType<typeof setTimeout>|null} id */
  const cancelTimer = (id) => { if (id != null) { clearTimeout(id); timers.delete(id); } };

  /** @type {any} */ let voice = null;            // tts engine, or { demo: true }
  /** @type {'checking'|'ready'|'none'} */ let voiceState = 'checking';
  /** @type {'normal'|'slow'|null} */ let playing = null;
  let playRun = 0;
  /** Why the last attempt to play the phrase failed (shown under the buttons; a toast would sit behind the sheet). */
  let voiceProblem = '';

  /** @type {any} */ let stt = null;
  /** The recogniser runs on this device (or the user's own box): no connection needed. */
  let sttLocal = false;
  /** @type {'checking'|'ready'|'browser'|'language'|'local'|'key'} */ let sttState = 'checking';
  /** @type {{stop: () => void, abort: () => void}|null} */ let listening = null;
  let listenRun = 0;
  /** @type {null|'denied'|'nomic'|'offline'|'failed'} */ let problem = null;
  let problemText = '';
  /** @type {Attempt|null} */ let last = null;
  /** @type {number|null} */ let best = null;
  let attempts = 0;
  /** @type {((a: string, b: string) => number)|undefined} */ let chrF;

  // ---- elements ------------------------------------------------------------------------------
  const phraseEl = h('p.say.practice-phrase', { lang, dir: 'auto' }, phrase);
  const legendEl = h('div.practice-legend', { hidden: true });
  const voiceEl = h('div.practice-voice');
  const turnEl = h('section.practice-turn', { 'aria-labelledby': 'practice-turn-title' });
  const resultEl = h('section.practice-result', { hidden: true, 'aria-live': 'polite' });
  const statusEl = h('p.practice-status', { role: 'status', 'aria-live': 'polite' });
  const interimEl = h('p.practice-interim.text', { lang, dir: 'auto', 'aria-hidden': 'true' });
  const mic = micButton({ label: t('practice.mic.start'), side: 'a', onClick: () => toggleListening() });

  const body = h('div.practice', [
    h('section.practice-card', [
      phraseEl,
      roman ? h('p.practice-roman', { lang: `${lang}-Latn`, dir: 'ltr' }, roman) : null,
      legendEl,
      voiceEl,
    ]),
    turnEl,
    resultEl,
  ]);

  const sheet = app.openSheet({
    title: t('practice.title'),
    body,
    class: 'practice-sheet',
    onClose: cleanup,
  });

  /** Nothing can listen to the user (see sttState); practice is by ear — or by eye when there is no voice either. */
  const listenOnly = () => sttState === 'browser' || sttState === 'language' || sttState === 'local' || sttState === 'key';
  /** Whether the "no voice" note is what the voice area shows right now (null before the first render). @type {boolean|null} */
  let shownSilent = null;

  // ---- voice ---------------------------------------------------------------------------------
  function renderVoice() {
    if (voiceState === 'none') {
      mount(voiceEl, [h('p.practice-note', [icon('volume-x'), h('span', t('practice.voice.none', { language }))])]);
      if (shownSilent !== true) { shownSilent = true; if (listenOnly()) renderTurn(); }
      return;
    }
    if (shownSilent !== false) { shownSilent = false; if (listenOnly()) renderTurn(); }
    const button = (/** @type {'normal'|'slow'} */ kind, /** @type {string} */ label, /** @type {string} */ iconName, /** @type {string} */ cls) => h(`button.btn.${cls}`, {
      type: 'button', 'data-voice': kind, 'aria-pressed': String(playing === kind), disabled: voiceState === 'checking',
      onclick: () => play(kind),
    }, [playing === kind ? h('span.eq', { 'aria-hidden': 'true' }, [h('i'), h('i'), h('i')]) : icon(iconName), label]);
    mount(voiceEl, [
      button('normal', t('practice.voice.listen'), 'volume', 'btn-primary'),
      button('slow', t('practice.voice.slow'), 'gauge', 'btn-outline'),
      voiceProblem ? h('p.practice-note.practice-voice-problem', { role: 'alert' }, [icon('alert'), h('span', voiceProblem)]) : null,
    ]);
  }

  /** @param {'normal'|'slow'} kind */
  async function play(kind) {
    const run = ++playRun;
    const wasPlaying = playing;
    try { voice?.cancel?.(); } catch { /* nothing was playing */ }
    if (wasPlaying === kind) { playing = null; renderVoice(); focusVoice(kind); return; }
    playing = kind;
    voiceProblem = '';
    renderVoice();
    focusVoice(kind);
    const rate = (Number(app.store.get('audio.rate')) || 1) * (kind === 'slow' ? SLOW_RATE : 1);
    try {
      if (voice?.demo) await new Promise((resolve) => later(() => resolve(undefined), kind === 'slow' ? 2200 : 1500));
      else await voice.speak(phrase, lang, { rate });
    } catch (err) {
      if (closed || run !== playRun) return;
      if (/** @type {any} */ (err)?.code === 'no-voice') voiceState = 'none';
      else if (/** @type {any} */ (err)?.name !== 'AbortError') voiceProblem = t('practice.voice.failed');
    }
    if (closed || run !== playRun) return;
    const hadFocus = voiceEl.contains(document.activeElement);
    playing = null;
    renderVoice();
    if (hadFocus && voiceState !== 'none') focusVoice(kind);
  }

  /** Re-rendering replaces the buttons; keep the keyboard where it was. @param {string} kind */
  function focusVoice(kind) {
    /** @type {HTMLElement|null} */ (voiceEl.querySelector(`[data-voice="${kind}"]`))?.focus();
  }

  /** The browser's voice list arrives late; look again when it does. */
  function checkVoices() {
    if (closed || !voice || voice.demo || typeof voice.voices !== 'function') return;
    const synth = /** @type {SpeechSynthesis|undefined} */ (globalThis.speechSynthesis);
    if (!synth || !synth.getVoices().length) return;
    let known = [];
    try { known = voice.voices(lang); } catch { return; }
    const next = known.length ? 'ready' : 'none';
    if (next !== voiceState && !playing) { voiceState = next; renderVoice(); }
  }

  async function findVoice() {
    if (demo) { voice = { demo: true }; voiceState = 'ready'; renderVoice(); return; }
    try {
      const registry = await app.engines();
      voice = registry.resolveEngine('tts', app.store, { lang });
    } catch { voice = null; }
    if (!voice) voice = directVoice(app);
    if (closed) return;
    voiceState = voice ? 'ready' : 'none';
    renderVoice();
    checkVoices();
    globalThis.speechSynthesis?.addEventListener?.('voiceschanged', checkVoices);
  }

  // ---- your turn -----------------------------------------------------------------------------
  function renderTurn() {
    if (listenOnly()) {
      const silent = voiceState === 'none';
      mount(turnEl, [
        h('h3.h-label', { id: 'practice-turn-title' }, t(silent ? 'practice.only.readTitle' : 'practice.only.title')),
        h('div.practice-only', [
          h('span.practice-only-art', { 'aria-hidden': 'true' }, [icon(silent ? 'speech' : 'ear')]),
          h('div.practice-only-text', [
            h('p', t(silent && sttState !== 'key' ? 'practice.only.nothing' : `practice.only.${sttState}`, { language })),
            sttState === 'key' ? h('button.btn.btn-outline.btn-sm', {
              type: 'button', onclick: () => { sheet.close(); app.router.go('settings/engines'); },
            }, [icon('settings', { class: 'icon-sm' }), t('practice.only.settings')]) : null,
          ]),
        ]),
      ]);
      return;
    }
    mount(turnEl, [
      h('h3.h-label', { id: 'practice-turn-title' }, t('practice.turn.title')),
      problemBanner(),
      h('div.practice-stage', [mic.el, h('div.practice-live', [statusEl, interimEl])]),
    ]);
    if (sttState === 'checking') mic.el.setAttribute('disabled', ''); else mic.el.removeAttribute('disabled');
  }

  function problemBanner() {
    if (!problem) return null;
    if (problem === 'offline') return h('div.banner.banner-warn', { role: 'alert' }, [icon('wifi-off'), h('span', t('practice.problem.offline'))]);
    if (problem === 'denied') return h('div.banner.banner-warn', { role: 'alert' }, [icon('mic-off'), h('span', t('practice.problem.denied'))]);
    if (problem === 'nomic') return h('div.banner.banner-warn', { role: 'alert' }, [icon('mic-off'), h('span', t('practice.problem.nomic'))]);
    return h('div.banner.banner-bad', { role: 'alert' }, [icon('alert'), h('span', problemText || t('error.generic'))]);
  }

  /** @param {string} textNow */
  function setStatus(textNow) { statusEl.textContent = textNow; }
  /** @param {string} heard */
  function setInterim(heard) { interimEl.textContent = heard; }

  function idleStatus() {
    if (sttState === 'checking') return t('practice.status.checking');
    return attempts ? t('practice.status.again') : t('practice.status.idle', { language });
  }

  function toggleListening() {
    if (sttState !== 'ready') return;
    if (listening) { listening.stop(); return; }
    startListening();
  }

  function startListening() {
    if (closed || sttState !== 'ready' || listening) return;
    try { voice?.cancel?.(); } catch { /* not speaking */ }
    if (playing) { playRun += 1; playing = null; renderVoice(); }
    const run = ++listenRun;
    const hadProblem = problem;
    problem = null;
    problemText = '';
    if (hadProblem) renderTurn();
    attempts += 1;
    setInterim('');
    setStatus(t('practice.status.listening'));
    mic.setPhase('listening');
    mic.setLabel(t('practice.mic.stop'));

    let heardSoFar = '';
    let done = false;
    /** @type {ReturnType<typeof setTimeout>|null} */ let limit = null;
    /** @type {ReturnType<typeof setTimeout>|null} */ let grace = null;
    /** @type {{stop: () => void, abort: () => void}|null} */ let engineHandle = null;

    const release = () => {
      done = true;
      cancelTimer(limit);
      cancelTimer(grace);
      if (listening === handle) listening = null;
      try { engineHandle?.abort(); } catch { /* already ended */ }
      mic.setPhase('idle');
      mic.setLevel(0);
      mic.setLabel(t('practice.mic.start'));
    };
    /** @param {string} heard */
    const finish = (heard) => {
      if (done || closed || run !== listenRun) return;
      release();
      showAttempt(heard || heardSoFar);
    };
    /** @param {any} err */
    const fail = (err) => {
      if (done || closed || run !== listenRun) return;
      release();
      attempts -= 1;
      setInterim('');
      const code = err?.code;
      if (code === 'unsupported-language' || code === 'not-supported' || code === 'local-only') {
        sttState = code === 'unsupported-language' ? 'language' : code === 'local-only' ? 'local' : 'browser';
        renderTurn();
        return;
      }
      problem = code === 'mic-denied' ? 'denied' : code === 'mic-unavailable' ? 'nomic' : code === 'network' || (navigator.onLine === false && !sttLocal) ? 'offline' : 'failed';
      problemText = problem === 'failed' ? app.errorText(err) : '';
      renderTurn();
      setStatus(idleStatus());
    };
    // Tapping the microphone again, or running out of time, ends the attempt with whatever was heard.
    const handle = {
      stop() {
        if (done) return;
        cancelTimer(limit);
        mic.setPhase('thinking');
        setStatus(t('practice.status.checking'));
        try { engineHandle?.stop(); } catch { /* already ended */ }
        grace = later(() => finish(heardSoFar), demo ? 300 : GRACE_MS);
      },
      abort() { release(); },
    };
    listening = handle;
    limit = later(() => handle.stop(), LISTEN_MS);

    if (demo) {
      // A scripted attempt, so the screen can be shown without a microphone: words arrive one by one.
      const heard = simulateHeard(phrase, lang, attempts);
      const words = tokenise(heard, lang).map((word) => word.text);
      const glue = /\s/u.test(heard) ? ' ' : '';
      words.forEach((_, index) => later(() => {
        if (done) return;
        heardSoFar = words.slice(0, index + 1).join(glue);
        setInterim(heardSoFar);
        mic.setLevel(0.03 + 0.09 * Math.abs(Math.sin(index * 1.7)));
      }, 350 + index * 230));
      later(() => finish(heard), 350 + words.length * 230 + 350);
      return;
    }

    try {
      engineHandle = stt.listen({
        lang,
        onInterim: (/** @type {string} */ heard) => { if (done) return; if (heard) heardSoFar = heard; setInterim(heard || heardSoFar); },
        onFinal: (/** @type {string} */ heard) => finish(heard),
        onError: (/** @type {any} */ err) => { if (!err?.data?.retrying) fail(err); },
      });
    } catch (err) {
      fail(err);
    }
  }

  /** @param {string} heard */
  function showAttempt(heard) {
    const attempt = scoreAttempt(phrase, heard, lang, { chrF });
    setInterim('');
    if (attempt.band === 'silent') {
      attempts -= 1;
      setStatus(t('practice.status.silent'));
      return;
    }
    last = attempt;
    best = best == null ? attempt.score : Math.max(best, attempt.score);
    renderPhrase();
    renderResult();
    setStatus(idleStatus());
  }

  function renderPhrase() {
    if (!last) { mount(phraseEl, phrase); legendEl.hidden = true; return; }
    const runs = phraseRuns(phrase, last.words);
    mount(phraseEl, runs.map((run) => (run.kind === 'gap'
      ? run.text
      : h(`span.practice-word.is-${run.kind}`, { 'data-mark': run.kind }, run.text))));
    const missed = last.words.filter((word) => !word.said);
    legendEl.hidden = false;
    mount(legendEl, [
      h('span.practice-key', { 'aria-hidden': 'true' }, [h('i.is-said'), t('practice.legend.said')]),
      missed.length ? h('span.practice-key', { 'aria-hidden': 'true' }, [h('i.is-missed'), t('practice.legend.missed')]) : null,
      h('span.sr-only', t('practice.summary', { said: fmt.number(last.words.length - missed.length), total: last.words.length })),
      missed.length ? h('span.sr-only', [t('practice.missedWords'), ' ', h('span', { lang }, fmt.list(missed.map((word) => word.text)))]) : null,
    ]);
  }

  function renderResult() {
    if (!last || best == null) { resultEl.hidden = true; return; }
    const tone = last.band;
    resultEl.hidden = false;
    mount(resultEl, [
      h('div.practice-score', { 'data-band': tone }, [
        ring(last.score),
        h('div.practice-verdict', [
          h('p.practice-cheer', t(`practice.cheer.${tone}`)),
          h('p.practice-heard', [
            h('span.practice-heard-label', t('practice.heard')),
            h('span.practice-heard-text.text', { lang, dir: 'auto' }, last.heard),
          ]),
        ]),
      ]),
      h('div.practice-after', [
        h('span.chip.chip-a.chip-lg.practice-best', [icon('star', { class: 'icon-fill' }), t('practice.best', { score: fmt.percent(best / 100) })]),
        h('button.btn.btn-outline.practice-retry', { type: 'button', onclick: () => { startListening(); mic.el.focus(); } }, [icon('refresh'), t('practice.retry')]),
      ]),
    ]);
  }

  /** The score as a ring; the number is the information, the arc and its colour only repeat it. @param {number} score */
  function ring(score) {
    const label = fmt.percent(score / 100);
    return h('div.practice-ring', { role: 'img', 'aria-label': t('practice.score', { score: label }) }, [
      h('svg', { viewBox: '0 0 64 64', 'aria-hidden': 'true', focusable: 'false' }, [
        h('circle.practice-ring-track', { cx: 32, cy: 32, r: 27, pathLength: 100 }),
        h('circle.practice-ring-value', { cx: 32, cy: 32, r: 27, pathLength: 100, 'stroke-dasharray': `${Math.max(score, 0.01)} 100` }),
      ]),
      h('span.practice-ring-number.tnum', { 'aria-hidden': 'true' }, label),
    ]);
  }

  async function findSpeech() {
    if (demo) { sttState = 'ready'; return; }
    try {
      const registry = await app.engines();
      const opts = /** @type {const} */ ({ lang, need: 'listen' });
      for (const descriptor of registry.candidates('stt', app.store, opts)) {
        if (!descriptor.modes?.listen) continue;
        try {
          const engine = registry.instanceOf(descriptor, app.store);
          if (typeof engine?.listen === 'function') {
            stt = engine;
            try { sttLocal = registry.isLocal(registry.whereOf(descriptor, app.store, opts)); } catch { sttLocal = false; }
            break;
          }
        } catch { /* try the next engine */ }
      }
      if (stt) { sttState = 'ready'; return; }
      const reasons = registry.listEngines('stt').filter((descriptor) => descriptor.modes?.listen)
        .map((descriptor) => registry.unusableReason(descriptor, app.store, opts));
      sttState = reasons.includes('unsupported-language') ? 'language'
        : reasons.includes('local-only') ? 'local'
          : reasons.includes('key-missing') ? 'key' : 'browser';
    } catch {
      sttState = 'browser';
    }
  }

  function onConnection() {
    if (closed || sttState !== 'ready' || listening) return;
    if (navigator.onLine === false && !problem && !demo && !sttLocal) { problem = 'offline'; renderTurn(); }
    else if (navigator.onLine !== false && problem === 'offline') { problem = null; renderTurn(); }
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    listenRun += 1;
    playRun += 1;
    for (const id of timers) clearTimeout(id);
    timers.clear();
    try { listening?.abort(); } catch { /* already ended */ }
    listening = null;
    try { voice?.cancel?.(); } catch { /* not speaking */ }
    globalThis.speechSynthesis?.removeEventListener?.('voiceschanged', checkVoices);
    removeEventListener('online', onConnection);
    removeEventListener('offline', onConnection);
  }

  // ---- go ------------------------------------------------------------------------------------
  renderVoice();
  renderTurn();
  setStatus(idleStatus());
  addEventListener('online', onConnection);
  addEventListener('offline', onConnection);
  findVoice().then(() => { if (!closed) focusVoice('normal'); });
  Promise.all([
    findSpeech(),
    import('../l10n/verify.js').then((mod) => { chrF = mod.chrF; }).catch(() => { /* scored without it */ }),
  ]).then(() => {
    if (closed) return;
    renderTurn();
    setStatus(idleStatus());
    onConnection();
  });

  return sheet;
}
