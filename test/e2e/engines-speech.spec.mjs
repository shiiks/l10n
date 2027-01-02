#!/usr/bin/env node
// The browser speech engines and audio capture in a real browser.
//
//   node test/e2e/engines-speech.spec.mjs      exits 0 when every line is PASS, 1 otherwise (about 25 s, no internet)
//
// What is real: Chromium's audio stack (AudioContext, AudioWorklet, getUserMedia with the fake microphone, a media
// element playing a WAV, decodeAudioData), the modules as the app loads them, the engine registry.
// What is scripted: the recogniser and the synthesiser. Headless Chromium has neither a speech service nor voices,
// so the page (test/e2e/pages/engines-speech.html) puts fakes in their place whose events the checks fire.
// The same page is a bench for trying the real recogniser and voices by hand.
//
// Headless Chromium crashes the page when its own SpeechRecognition.available() is called, so the engine never asks
// a headless browser. The recogniser scenarios therefore run on a second page that presents itself as desktop
// Chrome, where the engine does ask — and meets the scripted recogniser, which is installed before any question.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = '/test/e2e/pages/engines-speech.html';

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const info = (text) => console.log(`INFO ${text}`);
const between = (value, min, max) => typeof value === 'number' && value >= min && value <= max;
const ms = (value) => `${Math.round(value)} ms`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const server = await serve({ root: ROOT, port: 0, quiet: true });
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const problems = [];
const DESKTOP_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

/** @param {{userAgent?: string}} [options] */
async function openBench(options = {}) {
  const page = await browser.newPage(options);
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('crash', () => problems.push('the page crashed'));
  page.on('console', (message) => {
    // Engine modules that are not written yet answer 404 when the registry tries them; it tolerates that.
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) problems.push(`console.error: ${message.text()}`);
  });
  await page.goto(server.url + PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  return page;
}

try {
  const page = await openBench();

  // ===========================================================================================
  // The real browser: API shape, registry
  // ===========================================================================================
  const platform = await page.evaluate(async () => {
    const { stt, ttsBrowser, registry, real, fakeStore } = window.bench;
    const store = fakeStore({ 'engines.stt': 'auto', 'engines.tts': 'browser' });
    const out = {
      recognition: typeof real.SpeechRecognition,
      prefixed: typeof real.webkitSpeechRecognition,
      tracks: stt.canRecognizeTracks(),
      sttAvailable: stt.engines[0].available(),
      ttsAvailable: ttsBrowser.engines[0].available(),
      onDevice: await stt.onDevice('en'),
      whereEn: stt.engines[0].where(store, { lang: 'en' }),
      voices: real.speechSynthesis ? real.speechSynthesis.getVoices().length : -1,
      registry: null,
    };
    if (registry.failed) {
      out.registry = { failed: registry.failed };
    } else {
      const resolved = registry.resolveEngine('stt', store, { lang: 'hi' });
      const voice = registry.resolveEngine('tts', store, { lang: 'hi' });
      out.registry = {
        stt: registry.getEngine('stt', 'webspeech')?.id,
        tts: registry.getEngine('tts', 'browser')?.id,
        loadErrors: registry.loadErrors.filter((entry) => /stt-webspeech|tts-browser/.test(entry.module)),
        resolved: resolved?.id,
        listen: typeof resolved?.listen,
        speak: typeof voice?.speak,
        route: registry.privacyRoute(store, { a: 'en', b: 'hi' }),
      };
    }
    return out;
  });
  check('Chromium has speech recognition and synthesis; both engines report available',
    platform.sttAvailable === true && platform.ttsAvailable === true,
    `SpeechRecognition ${platform.recognition}, webkitSpeechRecognition ${platform.prefixed}`);
  check('headless Chromium: onDevice() answers "unavailable" without asking the browser, and `where` stays google',
    platform.onDevice === 'unavailable' && platform.whereEn === 'google' && !problems.includes('the page crashed'),
    `en: ${platform.onDevice}, where ${platform.whereEn}`);
  info(`this Chromium: start(track) detected ${platform.tracks}; ${platform.voices} voices`);
  check('the engine registry loads both engines and resolves them',
    platform.registry && !platform.registry.failed && platform.registry.stt === 'webspeech' && platform.registry.tts === 'browser'
      && platform.registry.loadErrors.length === 0 && platform.registry.resolved === 'webspeech'
      && platform.registry.listen === 'function' && platform.registry.speak === 'function',
    JSON.stringify(platform.registry.failed || { resolved: platform.registry.resolved, route: platform.registry.route }));

  // ===========================================================================================
  // capture.js: the fake microphone
  // ===========================================================================================
  const mic = await page.evaluate(async () => {
    const { capture, sleep } = window.bench;
    const stream = await navigator.mediaDevices.getUserMedia(capture.MIC_CONSTRAINTS);
    const batches = [];
    const levels = [];
    const session = await capture.openStreamSession(stream, {
      onSamples: (samples, times) => batches.push({ n: samples.length, float: samples instanceof Float32Array, ...times }),
      onLevel: (rms) => levels.push(rms),
    });
    await session.resume();
    const started = performance.now();
    const elapsedAtStart = session.elapsedMs;
    await sleep(2200);
    const live = { batches: batches.length, levels: levels.length, elapsed: session.elapsedMs - elapsedAtStart, wall: performance.now() - started };

    session.setMuted(true);
    const levelAtMute = levels.at(-1);
    await sleep(500);
    const muted = { batches: batches.length - live.batches, isMuted: session.muted };
    session.setMuted(false);
    await sleep(400);
    const resumedAt = live.batches + muted.batches;
    const resumed = { batches: batches.length - resumedAt, first: batches[resumedAt], lastBefore: batches[live.batches - 1] };

    await session.flush();
    const flushed = batches.length;
    session.close();
    await sleep(300);
    const afterClose = batches.length - flushed;
    const echo = stream.getAudioTracks()[0].getSettings().echoCancellation;
    stream.getTracks().forEach((track) => track.stop());
    return {
      live, muted, resumed, afterClose, levelAtMute, echo,
      sizes: [...new Set(batches.slice(0, live.batches).map((batch) => batch.n))],
      allFloat: batches.every((batch) => batch.float),
      contiguous: batches.slice(0, live.batches).every((batch, i, all) => batch.t1 - batch.t0 === 100 && (i === 0 || batch.t0 === all[i - 1].t1)),
      firstT0: batches[0]?.t0,
      maxLevel: Math.max(0, ...levels),
      contextRate: session.context.sampleRate,
    };
  });
  check('microphone: onSamples delivers Float32Array batches of exactly 1600 samples (100 ms at 16 kHz)',
    mic.allFloat && same(mic.sizes, [1600]) && between(mic.live.batches, 17, 26),
    `${mic.live.batches} batches in ${ms(mic.live.wall)} from a ${mic.contextRate} Hz context`);
  check('microphone: batch times are contiguous and counted in samples',
    mic.contiguous && between(mic.live.elapsed, mic.live.wall - 400, mic.live.wall + 400),
    `first t0 ${mic.firstT0} ms; ${mic.live.elapsed} ms of audio in ${ms(mic.live.wall)}`);
  check('microphone: onLevel reports the input level, at most ~15 times a second',
    between(mic.live.levels, 10, 40) && mic.maxLevel > 0.001, `${mic.live.levels} calls, peak RMS ${mic.maxLevel.toFixed(4)}`);
  check('microphone: muted capture delivers nothing, reports level 0, and the clock keeps running',
    mic.muted.isMuted && mic.muted.batches === 0 && mic.levelAtMute === 0 && mic.resumed.batches >= 2
      && mic.resumed.first.t0 - mic.resumed.lastBefore.t1 >= 300,
    `gap ${mic.resumed.first.t0 - mic.resumed.lastBefore.t1} ms across a 500 ms mute`);
  check('microphone: nothing is delivered after close()', mic.afterClose === 0);
  check('microphone: MIC_CONSTRAINTS are accepted and echo cancellation is on', mic.echo === true || mic.echo === 'all', `echoCancellation: ${JSON.stringify(mic.echo)}`);

  // ===========================================================================================
  // capture.js: a generated WAV through an <audio> element
  // ===========================================================================================
  const file = await page.evaluate(async () => {
    const { capture, toneWav, sleep } = window.bench;
    // 0.4 s silence · 1.3 s tone · 1.0 s silence · 1.1 s tone · 0.5 s silence
    const wav = toneWav([[0.4, 0], [1.3, 300], [1.0, 0], [1.1, 500], [0.5, 0]]);
    const audio = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })));
    const chunks = [];
    let samples = 0;
    const session = await capture.openElementSession(audio, {
      originalVolume: 0.1,
      onChunk: (chunk, times) => chunks.push({ seconds: chunk.length / capture.SAMPLE_RATE, rms: capture.rmsOf(chunk), ...times }),
      onSamples: (batch) => { samples += batch.length; },
    });
    await session.resume();
    await audio.play();
    await new Promise((resolve) => audio.addEventListener('ended', resolve, { once: true }));
    await sleep(200);
    await session.flush();
    session.close();
    return { chunks, duration: audio.duration, samples };
  });
  const [one, two] = file.chunks;
  const describe = (chunk) => (chunk
    ? `${chunk.seconds.toFixed(2)} s, audio ${chunk.t0}–${chunk.t1} ms, media ${chunk.media?.t0}–${chunk.media?.t1} ms, RMS ${chunk.rms.toFixed(2)}`
    : 'missing');
  check('media element: the two bursts of the file become two chunks', file.chunks.length === 2, `${file.chunks.length} chunks from a ${file.duration.toFixed(2)} s file`);
  check('media element: chunk 1 covers the first burst (tone, then the pause that ended it)',
    one && between(one.seconds, 1.6, 2.5) && one.rms > 0.1 && one.t1 - one.t0 === Math.round(one.seconds * 1000)
      && one.media && between(one.media.t0, 100, 600) && between(one.media.t1, 1800, 2700),
    describe(one));
  check('media element: chunk 2 covers the second burst, later on both clocks',
    one && two && between(two.seconds, 1.1, 2.4) && two.rms > 0.1 && two.t0 >= one.t1
      && two.media && between(two.media.t0, 2300, 3000) && two.media.t1 > two.media.t0 && two.media.t1 <= file.duration * 1000 + 400,
    describe(two));
  check('media element: media time follows the audio clock at a constant offset',
    one?.media && two?.media && Math.abs((one.t0 - one.media.t0) - (two.t0 - two.media.t0)) <= 250,
    one?.media && two?.media ? `offsets ${one.t0 - one.media.t0} and ${two.t0 - two.media.t0} ms` : '');

  // ===========================================================================================
  // stt-webspeech against a scripted recogniser: interim, final, restart, pause/resume, stop
  // ===========================================================================================
  const desktop = await openBench({ userAgent: DESKTOP_CHROME });
  const basic = await desktop.evaluate(async () => {
    const { stt, makeRecognition, installRecognition, until, sleep, fakeStore } = window.bench;
    const Recognition = installRecognition(makeRecognition({ legacy: true }));
    const log = { interim: [], finals: [], metas: [], states: [], errors: [] };
    const handle = stt.createWebSpeechStt({ store: fakeStore() }).listen({
      lang: 'hi',
      onInterim: (text) => log.interim.push(text),
      onFinal: (text, meta) => { log.finals.push(text); log.metas.push(meta); },
      onState: (state) => log.states.push(state),
      onError: (err) => log.errors.push(err.code),
    });
    await until(() => Recognition.instances.length === 1, 2000, 'the first recogniser');
    const first = Recognition.last;
    const config = { lang: first.lang, continuous: first.continuous, interimResults: first.interimResults, args: first.startArgs.length, local: first.processLocally };
    first.emitStart();
    first.emitResult([['नमस्ते', false]]);
    first.emitResult([['नमस्ते दुनिया', true, 0.8]]);
    first.emitResult([['नमस्ते दुनिया', true, 0.8]]);            // the same result again
    const afterFirst = { interim: [...log.interim], finals: [...log.finals] };

    let at = performance.now();
    first.emitEnd();                                              // the browser ends the session
    await until(() => Recognition.instances.length === 2, 2000, 'the restart');
    const restartMs = performance.now() - at;
    const second = Recognition.last;
    second.emitStart();

    second.emitResult([['आधा वा', false]]);
    handle.pause();                                               // the app starts speaking
    second.emitResult([['आधा वाक्य', true]]);                     // a stray final from the released recogniser
    second.emitEnd();
    await sleep(600);
    const whilePaused = Recognition.instances.length;
    at = performance.now();
    handle.resume();
    await until(() => Recognition.instances.length === 3, 2000, 'the recogniser after resume()');
    const resumeMs = performance.now() - at;
    const third = Recognition.last;
    third.emitStart();
    third.emitResult([['फिर से', false]]);
    handle.stop();
    third.emitResult([['फिर से सुनो', true]]);                    // the recogniser finalises what was being said
    third.emitEnd();
    await sleep(500);
    return {
      config, afterFirst, log, restartMs, resumeMs, whilePaused,
      secondCalls: second.calls, thirdCalls: third.calls, total: Recognition.instances.length, state: handle.state,
    };
  });
  check('stt: the recogniser is configured for continuous Hindi with interim results',
    same(basic.config, { lang: 'hi-IN', continuous: true, interimResults: true, args: 0 }), JSON.stringify(basic.config));
  check('stt: interim text, then the final — delivered once',
    same(basic.afterFirst, { interim: ['नमस्ते', ''], finals: ['नमस्ते दुनिया'] }) && basic.log.metas[0].where === 'google' && basic.log.metas[0].lang === 'hi-IN',
    JSON.stringify(basic.afterFirst));
  check('stt: restarts by itself when the browser ends the session', between(basic.restartMs, 200, 900), ms(basic.restartMs));
  check('stt: pause() releases the recogniser; a stray final is dropped; nothing restarts while paused',
    basic.secondCalls.includes('abort') && basic.whilePaused === 2 && !basic.log.finals.includes('आधा वाक्य'), basic.secondCalls.join(','));
  check('stt: resume() listens again', between(basic.resumeMs, 150, 900), ms(basic.resumeMs));
  check('stt: stop() delivers the last utterance and ends without a restart',
    basic.thirdCalls.includes('stop') && same(basic.log.finals, ['नमस्ते दुनिया', 'फिर से सुनो']) && basic.total === 3 && basic.state === 'stopped',
    basic.log.finals.join(' | '));
  check('stt: states are reported in order, with no errors',
    same(basic.log.states, ['starting', 'listening', 'paused', 'starting', 'listening', 'stopped']) && basic.log.errors.length === 0,
    `${basic.log.states.join(' → ')}${basic.log.errors.length ? `; errors ${basic.log.errors}` : ''}`);

  // ===========================================================================================
  // stt-webspeech: a MediaStreamTrack, on-device recognition, phrases, local-only
  // ===========================================================================================
  const modern = await desktop.evaluate(async () => {
    const { stt, makeRecognition, installRecognition, until, sleep, fakeStore } = window.bench;
    const Recognition = installRecognition(makeRecognition({ availability: { 'hi-IN': 'available', 'en-US': 'downloadable' } }));
    const [descriptor] = stt.engines;
    const store = fakeStore({ 'privacy.localOnly': true });
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const [track] = stream.getAudioTracks();
    const listenTo = (lang, extra = {}, settings = store) => {
      const log = { finals: [], metas: [], states: [], errors: [] };
      const handle = stt.createWebSpeechStt({ store: settings }).listen({
        lang, ...extra,
        onFinal: (text, meta) => { log.finals.push(text); log.metas.push(meta); },
        onState: (state) => log.states.push(state),
        onError: (err) => log.errors.push({ code: err.code, data: err.data }),
      });
      return { handle, log };
    };

    const out = { trackMode: descriptor.modes.track, whereBefore: descriptor.where(store, { lang: 'hi' }) };
    const hindi = listenTo('hi', { track, phrases: ['Bhashini', 'Kozhikode'] });
    await until(() => Recognition.instances.length === 1, 2000, 'the recogniser');
    const rec = Recognition.last;
    out.trackPassed = rec.startArgs.length === 1 && rec.startArgs[0] === track;
    out.processLocally = rec.processLocally;
    out.phrases = rec.phrases.map((phrase) => [phrase.phrase, phrase.boost]);
    out.probe = Recognition.availableCalls[0];
    out.handleWhere = hindi.handle.where;
    out.whereAfter = descriptor.where(store, { lang: 'hi' });
    rec.emitStart();
    rec.emitResult([['स्थानीय पहचान', true]]);
    out.metaWhere = hindi.log.metas[0]?.where;

    rec.emitError('phrases-not-supported');                       // must never reach the user
    rec.emitEnd();
    await until(() => Recognition.instances.length === 2, 2000, 'the restart without phrases');
    out.phrasesAfterRefusal = Recognition.last.phrases.length;
    out.stillLocal = Recognition.last.processLocally;
    out.errorsAfterRefusal = hindi.log.errors.length;

    Recognition.last.emitStart();
    track.dispatchEvent(new Event('ended'));                      // the shared tab or file went away
    out.stoppedOnTrackEnd = Recognition.last.calls.includes('stop');
    Recognition.last.emitEnd();
    out.stateAfterTrackEnd = hindi.handle.state;

    // Local-only and the pack is not installed: no audio may reach the cloud recogniser.
    const english = listenTo('en');
    await until(() => english.log.errors.length > 0, 2000, 'the local-only refusal');
    out.localOnly = { error: english.log.errors[0], recognisers: Recognition.instances.length, where: descriptor.where(store, { lang: 'en' }) };
    out.installed = await stt.installOnDevice('en');
    out.installCall = Recognition.installCalls[0];
    out.whereInstalled = descriptor.where(store, { lang: 'en' });
    const local = listenTo('en');
    await until(() => Recognition.instances.length === 3, 2000, 'the on-device recogniser');
    out.englishLocal = Recognition.last.processLocally === true && Recognition.last.lang === 'en-US';
    local.handle.abort();

    // A browser without track input (old Chrome, Android, Safari).
    const Legacy = installRecognition(makeRecognition({ legacy: true }));
    out.legacyTrackMode = descriptor.modes.track;
    const required = listenTo('hi', { track, requireTrack: true }, fakeStore());
    await until(() => required.log.errors.length > 0, 2000, 'the refusal');
    out.required = { error: required.log.errors[0], recognisers: Legacy.instances.length };
    const fallback = listenTo('hi', { track }, fakeStore());
    await until(() => Legacy.instances.length === 1, 2000, 'the microphone fallback');
    out.fallbackArgs = Legacy.last.startArgs.length;
    out.fallbackWhere = fallback.handle.where;
    fallback.handle.abort();
    await sleep(50);

    stream.getTracks().forEach((t) => t.stop());
    installRecognition(null);
    return out;
  });
  check('stt: a real MediaStreamTrack is passed to start() where the browser takes one',
    modern.trackMode === true && modern.trackPassed === true, `modes.track ${modern.trackMode}`);
  check('stt: on-device recognition is used when the pack is available, and `where` says so',
    modern.processLocally === true && same(modern.probe, { langs: ['hi-IN'], processLocally: true })
      && modern.handleWhere === 'device' && modern.whereAfter === 'device' && modern.metaWhere === 'device',
    `where before the first answer: ${modern.whereBefore}, after: ${modern.whereAfter}`);
  check('stt: phrases bias on-device recognition; a refusal is handled silently',
    same(modern.phrases, [['Bhashini', 3], ['Kozhikode', 3]]) && modern.phrasesAfterRefusal === 0 && modern.stillLocal === true && modern.errorsAfterRefusal === 0,
    JSON.stringify(modern.phrases));
  check('stt: listening stops when the track ends', modern.stoppedOnTrackEnd && modern.stateAfterTrackEnd === 'stopped', modern.stateAfterTrackEnd);
  check('stt: local-only refuses a language without an installed pack and never starts the cloud recogniser',
    modern.localOnly.error.code === 'local-only' && modern.localOnly.recognisers === 2 && modern.localOnly.where === 'google',
    JSON.stringify(modern.localOnly.error));
  check('stt: installOnDevice() installs the pack and the route becomes local',
    modern.installed === 'available' && same(modern.installCall, { langs: ['en-US'], processLocally: true }) && modern.whereInstalled === 'device' && modern.englishLocal,
    `${modern.installed}, where ${modern.whereInstalled}`);
  await desktop.close();
  check('stt: without track input a required track fails with a code; otherwise the microphone is used',
    modern.legacyTrackMode === false && modern.required.error.code === 'not-supported' && modern.required.recognisers === 0
      && modern.fallbackArgs === 0 && modern.fallbackWhere === 'google',
    JSON.stringify(modern.required.error));

  // ===========================================================================================
  // tts-browser against a scripted synthesiser
  // ===========================================================================================
  const spoken = await page.evaluate(async () => {
    const { ttsBrowser, FakeSynth, fakeVoice, installSynth, fakeStore, sleep } = window.bench;
    const synth = installSynth(new FakeSynth([
      fakeVoice('Samantha', 'en-US', { default: true }),
      fakeVoice('Lekha', 'hi-IN'),
      fakeVoice('Google español', 'es-ES', { localService: false }),
    ]));
    const store = fakeStore({ 'audio.rate': 1.1 });
    const engine = ttsBrowser.createBrowserTts({ store });
    const [descriptor] = ttsBrowser.engines;
    const long = Array.from({ length: 8 }, (_, i) => `This is sentence number ${i + 1} of a long reply.`).join(' ');
    const order = [];
    await Promise.all([
      engine.speak('नमस्ते दुनिया', 'hi').then(() => order.push('hi')),
      engine.speak('Hello world', 'en').then(() => order.push('en')),
      engine.speak(long, 'en').then(() => order.push('long')),
    ]);
    const out = { order, long, spoken: synth.spoken.map((entry) => ({ ...entry })), maxActive: synth.maxActive, calls: [...synth.calls] };

    synth.speakMs = 5000;
    const controller = new AbortController();
    const at = performance.now();
    const cut = engine.speak('This sentence will be cut off.', 'en', { signal: controller.signal });
    await sleep(150);
    controller.abort();
    await cut;
    out.abortMs = performance.now() - at;
    out.cancelled = synth.calls.includes('cancel');
    synth.speakMs = 60;
    await engine.speak('And speech works again.', 'en');
    out.afterAbort = synth.spoken.at(-1).text;

    try { await engine.speak('مرحبا', 'ar'); out.noVoice = 'spoken'; } catch (err) { out.noVoice = { name: err.name, code: err.code }; }
    out.where = { hi: descriptor.where(store, { lang: 'hi' }), es: descriptor.where(store, { lang: 'es' }) };
    out.supports = { hi: descriptor.supports('hi'), ar: descriptor.supports('ar') };
    out.voices = engine.voices('es');
    installSynth(null);
    return out;
  });
  const longParts = spoken.spoken.slice(2);
  check('tts: speaks with the voice, tag and rate for the language',
    same({ ...spoken.spoken[0], startedAt: 0, endedAt: 0 }, { text: 'नमस्ते दुनिया', lang: 'hi-IN', voice: 'Lekha', rate: 1.1, startedAt: 0, endedAt: 0 })
      && spoken.spoken[1].voice === 'Samantha' && spoken.spoken[1].lang === 'en-US',
    `${spoken.spoken[0].voice} (${spoken.spoken[0].lang}), ${spoken.spoken[1].voice} (${spoken.spoken[1].lang})`);
  check('tts: utterances queue in order and never overlap',
    same(spoken.order, ['hi', 'en', 'long']) && spoken.maxActive === 1
      && spoken.spoken.every((entry, i, all) => i === 0 || entry.startedAt >= all[i - 1].endedAt),
    `${spoken.spoken.length} utterances, at most ${spoken.maxActive} at a time`);
  check('tts: long text is split at sentence boundaries into short utterances',
    longParts.length >= 2 && longParts.every((entry) => entry.text.length <= 160 && /\.$/.test(entry.text)) && longParts.map((entry) => entry.text).join(' ') === spoken.long,
    `${spoken.long.length} characters as ${longParts.map((entry) => entry.text.length).join(' + ')}`);
  check('tts: resume() precedes every speak()',
    spoken.calls.every((call, i, all) => call !== 'speak' || all[i - 1] === 'resume'), spoken.calls.join(','));
  check('tts: an aborted signal cancels the speech and resolves; the next speak() works',
    spoken.cancelled && between(spoken.abortMs, 100, 1500) && spoken.afterAbort === 'And speech works again.', ms(spoken.abortMs));
  check('tts: no voice for a language is an AppError code, not a wrong-language voice',
    spoken.noVoice.name === 'AppError' && spoken.noVoice.code === 'no-voice' && spoken.supports.ar === false && spoken.supports.hi === true,
    JSON.stringify(spoken.noVoice));
  check('tts: `where` is the device for a local voice and google for a remote one',
    spoken.where.hi === 'device' && spoken.where.es === 'google' && same(spoken.voices, [{ voiceURI: 'urn:Google español', name: 'Google español', lang: 'es-ES', local: false }]),
    JSON.stringify(spoken.where));

  // ===========================================================================================
  // tts-audio: generated WAVs into an AnalyserNode destination
  // ===========================================================================================
  const played = await page.evaluate(async () => {
    const { capture, ttsAudio, toneWav, hear, sleep } = window.bench;
    const context = capture.getAudioContext();
    await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    const closed = context.createGain();                        // keeps the analyser in the rendered graph, inaudibly
    closed.gain.value = 0;
    analyser.connect(closed);
    closed.connect(context.destination);

    const heard = [];
    const started = performance.now();
    const timer = setInterval(() => heard.push({ at: performance.now() - started, ...hear(analyser) }), 20);
    const first = ttsAudio.playAudio(toneWav([[0.5, 440]]), { context, destination: analyser }).then(() => performance.now() - started);
    const second = ttsAudio.playAudio(capture.bytesToBase64(toneWav([[0.4, 1320]], 22050)), { context, destination: analyser })
      .then(() => performance.now() - started);
    const [firstMs, secondMs] = await Promise.all([first, second]);
    clearInterval(timer);
    await sleep(200);
    const out = { firstMs, secondMs, heard, silentAfter: hear(analyser).rms, state: context.state };

    const at = performance.now();
    const long = ttsAudio.playAudio(toneWav([[5, 440]]), { context, destination: analyser });
    const queued = ttsAudio.playAudio(toneWav([[5, 880]]), { context, destination: analyser });
    await sleep(250);
    out.duringLong = hear(analyser).rms;
    ttsAudio.cancelAudio();
    await Promise.all([long, queued]);
    out.cancelMs = performance.now() - at;
    await sleep(200);
    out.afterCancel = hear(analyser).rms;

    try { await ttsAudio.playAudio(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { context }); out.bad = 'played'; } catch (err) {
      out.bad = { name: err.name, code: err.code, reason: err.data?.reason };
    }
    return out;
  });
  const loud = played.heard.filter((sample) => sample.rms > 0.2);
  const low = loud.filter((sample) => Math.abs(sample.hz - 440) < 60);
  const high = loud.filter((sample) => Math.abs(sample.hz - 1320) < 80);
  check('tts-audio: a WAV plays into the destination node and the promise resolves at its end',
    low.length >= 5 && between(played.firstMs, 450, 1300) && played.state === 'running',
    `0.5 s clip done after ${ms(played.firstMs)}; ${low.length} loud 440 Hz readings at the analyser`);
  check('tts-audio: a second clip (base64, another sample rate) waits for the first and plays after it',
    high.length >= 4 && low.length && high.length && low.at(-1).at < high[0].at + 40 && between(played.secondMs - played.firstMs, 350, 1100)
      && loud.length === low.length + high.length,
    `0.4 s clip done ${ms(played.secondMs - played.firstMs)} after the first; ${high.length} readings at 1320 Hz`);
  check('tts-audio: silence after the clips', played.silentAfter < 0.01, `RMS ${played.silentAfter.toFixed(4)}`);
  check('tts-audio: cancelAudio() stops the clip, drops the queue and resolves both',
    played.duringLong > 0.2 && between(played.cancelMs, 200, 1500) && played.afterCancel < 0.01,
    `5 s clips ended after ${ms(played.cancelMs)}; RMS ${played.duringLong.toFixed(2)} → ${played.afterCancel.toFixed(4)}`);
  check('tts-audio: bytes that are not audio fail with tts-failed / decode',
    played.bad.name === 'AppError' && played.bad.code === 'tts-failed' && played.bad.reason === 'decode', JSON.stringify(played.bad));

  check('no page errors and no console errors during the run', problems.length === 0, problems.join(' | '));
} catch (err) {
  failed += 1;
  console.log(`FAIL the run was interrupted — ${err?.stack || err}`);
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
