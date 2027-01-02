#!/usr/bin/env node
// The Gemini Live engine in a real browser, against the protocol mock (no internet, no key).
//
//   node test/e2e/engines-realtime.spec.mjs       exits 0 when every line is PASS, 1 otherwise
//
// Chromium's fake microphone feeds real getUserMedia → AudioWorklet → 16 kHz PCM → WebSocket; the mock answers every
// second of audio with a 440 Hz tone and transcripts, which the engine plays through Web Audio into a metered node.
// The page (test/e2e/pages/engines-realtime.html) doubles as a bench for trying the engine by hand.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';
import { start as startMock } from './mocks/mock-live.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = '/test/e2e/pages/engines-realtime.html';

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = await serve({ root: ROOT, port: 0, quiet: true });
/** A long-lived session service, and one that recycles its connections every 2.5 s of audio. */
const mock = await startMock({ recycleAt: 0 });
const recycling = await startMock({ recycleAt: 25, closeDelayMs: 1500 });
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const problems = [];

/** @param {string} [query] */
async function openBench(query = '') {
  const page = await browser.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console.error: ${message.text()}`); });
  await page.goto(server.url + PAGE + query, { waitUntil: 'load' });
  await page.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  return page;
}

/** Poll a session's snapshot until `condition(snapshot)` holds. */
async function until(page, name, condition, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = null;
  for (;;) {
    snapshot = await page.evaluate((session) => window.bench.snapshot(session), name);
    if (snapshot && condition(snapshot)) return snapshot;
    if (Date.now() > deadline) return snapshot;
    await sleep(100);
  }
}
const stateNames = (snapshot) => snapshot.states.map((entry) => entry.state).join(' ');
const connectionsOf = (service, filter = () => true) => service.stats().connections.filter(filter);

try {
  // ===========================================================================================
  // Through the engine descriptor and the ?rtEndpoint= hook: audio both ways, turns, routing
  // ===========================================================================================
  const page = await openBench(`?rtEndpoint=${encodeURIComponent(mock.url)}`);
  const audio = await page.evaluate(() => window.bench.start());
  check('the browser can run the engine (WebSocket + AudioContext) and has a microphone',
    (await page.evaluate(() => window.bench.available())) === true && audio.state === 'running' && audio.tracks === 1,
    `context ${audio.state} at ${audio.sampleRate} Hz`);

  // Session a: opened the way the app does it, playing into ear "left". Session b: same service, ear "right", no input.
  await page.evaluate(() => window.bench.openViaEngine('a', { 'keys.gemini': 'bench-key', 'features.echoTarget': true }, { ear: 'left', source: 'en' }));
  await page.evaluate((endpoint) => window.bench.open('b', { apiKey: 'bench-key', endpoint, target: 'ta', ear: 'right', mic: false }), mock.url);
  let a = await until(page, 'a', (snapshot) => snapshot.turns.length >= 3);
  const b = await page.evaluate(() => window.bench.snapshot('b'));
  const [first, second] = connectionsOf(mock);

  check('engine.open() honours the ?rtEndpoint= hook and the settings (key, model, echo)',
    first.auth === 'key' && first.key === 'bench-key' && first.model === 'models/gemini-4-live-translate' && first.target === 'hi' && first.echo === true,
    `${first.model} → ${first.target}, fields ${first.fields.join(',')}`);
  check('the current model gets no manual session resumption or context compression',
    !first.fields.includes('sessionResumption') && !first.fields.includes('contextWindowCompression'));
  check('audio up: the microphone arrives as 100 ms chunks of 16 kHz PCM',
    first.chunks >= 30 && first.badChunks === 0 && first.partialChunks === 0 && a.stats.chunksSent >= 30 && a.maxLevel > 0,
    `${first.chunks} chunks, ${first.partialChunks} partial, ${first.badChunks} bad, input level up to ${a.maxLevel.toFixed(3)}`);
  check('audio down: translated speech is received and scheduled',
    a.stats.audioChunksReceived >= 3 && a.usage && a.usage.secondsOut >= 0.3 && a.usage.secondsIn >= 1,
    a.usage ? `${a.usage.secondsIn.toFixed(1)} s in, ${a.usage.secondsOut.toFixed(1)} s out, ≈ $${a.usage.estCostUsd.toFixed(5)}` : 'no usage report');

  const paired = a.turns.every((turn, index) => turn.input === `heard 3200B x10 (turn ${index + 1})` && turn.output === `translated turn ${index + 1}`
    && turn.seq === index + 1 && turn.by === 'generationComplete' && turn.inLang === 'en' && turn.outLang === 'hi' && turn.id === 'a');
  check('onTurn: once per turn, what was heard and what was said together', paired,
    a.turns.slice(0, 3).map((turn) => `#${turn.seq} "${turn.input}" ⇒ "${turn.output}" (${turn.by})`).join('; '));
  check('transcripts stream while a turn is in progress', a.transcripts >= a.turns.length * 4, `${a.transcripts} updates for ${a.turns.length} turns`);

  const left = await page.evaluate(() => window.bench.hear('left'));
  const right = await page.evaluate(() => window.bench.hear('right'));
  check('playback goes into the provided node: the 440 Hz answer is heard in session a’s ear',
    left.peak > 0.05 && Math.abs(left.freq - 440) < 40, `peak RMS ${left.peak.toFixed(3)} at ${left.freq.toFixed(0)} Hz`);
  check('…and not in the other session’s ear', right.peak < 1e-4 && b.ready && second.target === 'ta' && b.stats.audioChunksReceived === 0,
    `peak RMS ${right.peak.toExponential(1)}`);
  check('a live session reports connecting → live and no errors', stateNames(a) === 'connecting live' && a.errors.length === 0 && b.errors.length === 0, stateNames(a));

  // ===========================================================================================
  // Pausing: input stops, the stream is ended, silence keeps the session alive
  // ===========================================================================================
  await page.evaluate(() => { window.bench.close('a'); window.bench.close('b'); });
  // The service now closes sessions that are quiet for 3 s; this session sends silence after 0.5 s of quiet.
  mock.configure({ idleMs: 3000 });
  await page.evaluate((endpoint) => window.bench.open('k', { apiKey: 'bench-key', endpoint, keepAliveMs: 500 }), mock.url);
  await until(page, 'k', (snapshot) => snapshot.turns.length >= 1);
  await page.evaluate(() => window.bench.call('k', 'setPaused', true));
  await sleep(300);
  const atPause = connectionsOf(mock).at(-1);
  await sleep(7000);
  let k = await page.evaluate(() => window.bench.snapshot('k'));
  const afterPause = connectionsOf(mock).at(-1);
  const sentWhilePaused = afterPause.chunks - atPause.chunks;
  const silentWhilePaused = afterPause.silentChunks - atPause.silentChunks;
  check('paused: the microphone is dropped and the stream is ended',
    atPause.audioStreamEnds >= 1 && sentWhilePaused === silentWhilePaused && k.turns.length <= atPause.turns,
    `${sentWhilePaused} chunks in 7 s of pause, all silent; ${afterPause.audioStreamEnds} audioStreamEnd`);
  check('paused: PCM silence keeps the session open past the service’s idle timeout',
    silentWhilePaused >= 3 && k.stats.keepAlives >= 3 && afterPause.id === atPause.id && afterPause.closeCode === null
      && k.ready && stateNames(k) === 'connecting live' && k.errors.length === 0 && k.stats.reconnects === 0,
    `${k.stats.keepAlives} keep-alives over 7 s against a 3 s timeout; states: ${stateNames(k)}`);
  await page.evaluate(() => window.bench.call('k', 'setPaused', false));
  const turnsBefore = k.turns.length;
  k = await until(page, 'k', (snapshot) => snapshot.turns.length >= turnsBefore + 2);
  check('resumed: translation continues on the same session', k.turns.length >= turnsBefore + 2 && connectionsOf(mock).at(-1).id === atPause.id && k.stats.keepAlives < 20,
    `${k.turns.length - turnsBefore} more turns`);
  await page.evaluate(() => window.bench.close('k'));

  // ===========================================================================================
  // Idle timeout without the keep-alive: 1008, then a clean reconnect
  // ===========================================================================================
  mock.configure({ idleMs: 1500, idleLimit: 1 });
  await page.evaluate((endpoint) => window.bench.open('i', { apiKey: 'bench-key', endpoint, keepAliveMs: 0 }), mock.url);
  await until(page, 'i', (snapshot) => snapshot.turns.length >= 1);
  const idleConnection = connectionsOf(mock).at(-1).id;
  await page.evaluate(() => window.bench.call('i', 'setPaused', true));
  let idle = await until(page, 'i', (snapshot) => snapshot.states.filter((entry) => entry.state === 'live').length >= 2, 12000);
  const dropped = connectionsOf(mock, (connection) => connection.id === idleConnection)[0];
  const reconnecting = idle.states.find((entry) => entry.state === 'reconnecting');
  check('idle for too long: the service closes the session with 1008',
    dropped.closeCode === 1008 && dropped.closedBy === 'server' && /inactivity/.test(dropped.closeReason), `${dropped.closeCode} "${dropped.closeReason}"`);
  check('…which is a clean reconnect, not an error',
    stateNames(idle) === 'connecting live reconnecting live' && reconnecting?.reason === 'idle' && idle.errors.length === 0
      && idle.stats.idleCloses === 1 && idle.stats.reconnects === 1 && connectionsOf(mock).at(-1).id !== idleConnection,
    `states: ${stateNames(idle)}; reason ${reconnecting?.reason}, after ${reconnecting?.delayMs} ms`);
  await page.evaluate(() => window.bench.call('i', 'setPaused', false));
  const idleTurns = idle.turns.length;
  idle = await until(page, 'i', (snapshot) => snapshot.turns.length >= idleTurns + 2);
  check('…and the new session translates', idle.turns.length >= idleTurns + 2 && connectionsOf(mock).at(-1).chunks >= 20,
    `${idle.turns.length - idleTurns} turns on connection #${connectionsOf(mock).at(-1).id}`);
  await page.evaluate(() => window.bench.close('i'));
  mock.configure({ idleMs: 0 });

  // ===========================================================================================
  // restart(): a changed glossary is a new session; token endpoint; drain
  // ===========================================================================================
  await page.evaluate((endpoint) => window.bench.open('g', { apiKey: 'bench-key', endpoint, systemInstruction: 'Glossary A' }), mock.url);
  await until(page, 'g', (snapshot) => snapshot.turns.length >= 1);
  const before = connectionsOf(mock).at(-1);
  await page.evaluate(() => window.bench.call('g', 'restart', { systemInstruction: 'Cloud Run (keep unchanged)', voice: 'Kore' }));
  const after = connectionsOf(mock).at(-1);
  const turnsAtRestart = (await page.evaluate(() => window.bench.snapshot('g'))).turns.length;
  const g = await until(page, 'g', (snapshot) => snapshot.turns.length >= turnsAtRestart + 2);
  check('restart(): the new glossary instruction and voice start a new session',
    before.systemInstruction === 'Glossary A' && after.id !== before.id && after.systemInstruction === 'Cloud Run (keep unchanged)' && after.voice === 'Kore'
      && g.stats.rollovers === 1 && g.stats.reconnects === 0 && g.errors.length === 0 && g.turns.length >= turnsAtRestart + 2,
    `connection #${before.id} "${before.systemInstruction}" → #${after.id} "${after.systemInstruction}", voice ${after.voice}; states: ${stateNames(g)}`);
  await page.evaluate(() => window.bench.close('g'));

  await page.evaluate(({ endpoint, tokenEndpoint }) => window.bench.open('t', { tokenEndpoint, endpoint }), { endpoint: mock.constrainedUrl, tokenEndpoint: mock.tokenUrl });
  const t = await until(page, 't', (snapshot) => snapshot.turns.length >= 1);
  const tokenConnection = connectionsOf(mock).at(-1);
  check('an ephemeral token from the token endpoint opens a session on the constrained endpoint',
    tokenConnection.auth === 'token' && /^auth_tokens\//.test(tokenConnection.token) && tokenConnection.key === null && t.turns.length >= 1 && t.errors.length === 0,
    `${tokenConnection.path.split('.').pop()} with ${tokenConnection.token}`);
  await page.evaluate(() => window.bench.close('t'));

  // 'slow-key': after the input ends, the service finishes the sentence late, with 2 s of audio and no completion flag.
  await page.evaluate((endpoint) => window.bench.open('d', { apiKey: 'slow-key', endpoint }), mock.url);
  await until(page, 'd', (snapshot) => snapshot.stats.chunksSent >= 5);
  const drained = await page.evaluate(async () => {
    const started = performance.now();
    window.bench.call('d', 'setPaused', true);
    const outcome = await window.bench.call('d', 'drain');
    return { outcome, ms: performance.now() - started, snapshot: window.bench.snapshot('d') };
  });
  const lateTurn = drained.snapshot.turns.find((turn) => turn.input.includes('late final sentence'));
  check('drain(): waits for the last sentence to arrive and finish playing',
    drained.outcome === 'done' && drained.ms >= 3000 && drained.ms < 8000 && lateTurn?.output === 'late final translation' && lateTurn.by === 'silence',
    `"${drained.outcome}" after ${(drained.ms / 1000).toFixed(1)} s; last turn ended by ${lateTurn?.by}`);
  await page.evaluate(() => window.bench.close('d'));
  await page.close();

  // ===========================================================================================
  // goAway: make-before-break
  // ===========================================================================================
  const page2 = await openBench();
  await page2.evaluate(() => window.bench.start());
  await page2.evaluate((endpoint) => window.bench.open('r', { apiKey: 'bench-key', endpoint, ear: 'left' }), recycling.url);
  const r = await until(page2, 'r', (snapshot) => snapshot.stats.rollovers >= 2 && snapshot.turns.length >= 6, 20000);
  await sleep(1700); // let the service close the first retired connections
  const [one, two, three] = connectionsOf(recycling);
  check('goAway: the replacement session is set up before the old connection goes away',
    one.goAwayAt !== null && two && two.openedAt >= one.goAwayAt && two.setupAt !== null && two.setupAt < one.closedAt,
    two ? `goAway → new setup in ${two.setupAt - one.goAwayAt} ms; old connection closed ${one.closedAt - two.setupAt} ms after that (${one.closeCode})` : 'no second connection');
  check('goAway: handled again and again without a reconnect or an error',
    r.stats.rollovers >= 2 && r.stats.reconnects === 0 && r.errors.length === 0 && Boolean(three)
      && r.states.every((entry) => ['connecting', 'live', 'switching'].includes(entry.state))
      && r.states.filter((entry) => entry.state === 'switching').every((entry) => entry.reason === 'go-away'),
    `${r.stats.rollovers} rollovers; states: ${stateNames(r)}`);
  const seqs = r.turns.map((turn) => turn.seq);
  const perConnection = connectionsOf(recycling).map((connection) => connection.chunks);
  check('goAway: no audio is lost or sent twice across the swap, and turns keep coming',
    seqs.every((seq, index) => seq === index + 1) && r.turns.every((turn) => turn.input && turn.output)
      && perConnection.slice(0, 2).every((chunks) => chunks >= 25 && chunks <= 45),
    `${r.turns.length} turns; chunks per connection: ${perConnection.join(', ')}`);
  const heard = await page2.evaluate(() => window.bench.hear('left'));
  check('goAway: the translated speech keeps playing', heard.peak > 0.05 && Math.abs(heard.freq - 440) < 40, `peak RMS ${heard.peak.toFixed(3)} at ${heard.freq.toFixed(0)} Hz`);
  await page2.evaluate(() => window.bench.close('r'));

  // The preview model recycles its connection every ~10 minutes and the client resumes the session by hand.
  const earlier = connectionsOf(recycling).length;
  await page2.evaluate((endpoint) => window.bench.open('p', { apiKey: 'bench-key', endpoint, model: 'gemini-3.5-live-translate-preview' }), recycling.url);
  const p = await until(page2, 'p', (snapshot) => snapshot.stats.rollovers >= 1 && snapshot.turns.length >= 3, 15000);
  const [original, replacement] = connectionsOf(recycling).slice(earlier);
  const handleKey = 'l10n.rt.handle.gemini-3.5-live-translate-preview.p';
  const storedHandle = await page2.evaluate((key) => JSON.parse(sessionStorage.getItem(key) || 'null')?.handle, handleKey);
  check('preview model: the replacement resumes the session with the handle the service gave',
    original.model === 'models/gemini-3.5-live-translate-preview' && original.fields.includes('sessionResumption') && original.fields.includes('contextWindowCompression')
      && original.resumed === false && replacement?.resumed === true && storedHandle === 'resume-handle-1' && p.errors.length === 0 && p.stats.reconnects === 0,
    `fields ${original.fields.join(',')}; replacement resumed: ${replacement?.resumed}`);
  await page2.evaluate(() => window.bench.close('p'));
  check('close() ends the session for good: the resume handle is forgotten',
    (await page2.evaluate((key) => sessionStorage.getItem(key), handleKey)) === null);
  await sleep(300);
  const open = connectionsOf(recycling, (connection) => connection.closedAt === null).length + connectionsOf(mock, (connection) => connection.closedAt === null).length;
  check('close(): no connection is left open', open === 0, `${open} open`);
  await page2.close();

  check('no page errors', problems.length === 0, problems.slice(0, 3).join(' | '));
} catch (err) {
  failed += 1;
  console.log(`FAIL the run did not complete — ${err?.stack || err}`);
} finally {
  await browser.close();
  await mock.close();
  await recycling.close();
  await server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
