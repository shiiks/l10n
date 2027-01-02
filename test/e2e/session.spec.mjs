#!/usr/bin/env node
// The Session orchestrator in a real browser, with the real engines against the protocol mocks.
//
//   node test/e2e/session.spec.mjs           exits 0 when every line is PASS, 1 otherwise
//
// What is real: Chromium, getUserMedia (a fake microphone that plays a generated WAV), the capture worklet and
// chunker, Web Audio playback through the OutputRouter, WebSocket/fetch, the Bhashini and Gemini Live engines.
// What is mocked: the two services (test/e2e/mocks/mock-bhashini.mjs, mock-live.mjs). No internet.
//
// The fixture is generated here (test/e2e/fixtures/speech.generated.wav, ignored by git, removed afterwards):
// four "utterances" of 1.4 s — a voiced, amplitude-modulated tone — separated by a second of silence.
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';
import { start as startLive } from './mocks/mock-live.mjs';
import { start as startBhashini, MOCK_USER, MOCK_KEY } from './mocks/mock-bhashini.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const WAV = path.join(FIXTURES, 'speech.generated.wav');
const WAV_URL = '/test/e2e/fixtures/speech.generated.wav';
const PAGE = '/test/e2e/pages/harness.html';

// ---- fixture ------------------------------------------------------------------------------------
const RATE = 48000;
const LEAD = 0.5;       // silence before the first utterance
const BURST = 1.4;      // one utterance
const GAP = 1.0;        // silence between utterances
const BURSTS = 4;
/** Start of utterance n (0-based) in seconds. */
const burstStart = (n) => LEAD + n * (BURST + GAP);

function speechWav() {
  const seconds = LEAD + BURSTS * (BURST + GAP);
  const samples = Math.round(seconds * RATE);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = i / RATE;
    let value = 0;
    for (let n = 0; n < BURSTS; n++) {
      const at = t - burstStart(n);
      if (at < 0 || at >= BURST) continue;
      const edge = Math.min(1, at / 0.02, (BURST - at) / 0.02);            // no clicks
      const syllables = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * at);       // a voice is not a steady tone
      const pitch = 180 + 40 * n;
      value = edge * syllables * 0.3 * (Math.sin(2 * Math.PI * pitch * at) + 0.5 * Math.sin(2 * Math.PI * pitch * 2 * at) + 0.25 * Math.sin(2 * Math.PI * pitch * 3 * at));
    }
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 0x7fff), 44 + i * 2);
  }
  return buf;
}

// ---- reporting ----------------------------------------------------------------------------------
let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Poll a Node-side condition. */
async function until(condition, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return true;
    await sleep(100);
  }
  return false;
}

await mkdir(FIXTURES, { recursive: true });
await writeFile(WAV, speechWav());

const server = await serve({ root: ROOT, port: 0, quiet: true });
const live = await startLive({ port: 0, recycleAt: 0, idleMs: 0, quiet: true });
const bhashini = await startBhashini({ port: 0 });
const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    `--use-file-for-fake-audio-capture=${WAV}`,
  ],
});
const problems = [];

/** A fresh page (fresh store, router, database and engine instances). */
async function openHarness() {
  const page = await browser.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  const query = `?rtEndpoint=${encodeURIComponent(live.url)}&bhashini=${encodeURIComponent(bhashini.configUrl)}`;
  await page.goto(server.url + PAGE + query, { waitUntil: 'load' });
  await page.waitForFunction(() => window.harnessReady === true, null, { timeout: 15000 });
  return page;
}
/** Wait for something in the page. */
const waitFor = (page, fn, arg, timeout = 20000) => page.waitForFunction(fn, arg, { timeout }).then(() => true, () => false);
const BHASHINI = { 'engines.stt': 'bhashini', 'engines.mt': 'bhashini', 'engines.tts': 'bhashini', 'keys.bhashiniUser': MOCK_USER, 'keys.bhashiniKey': MOCK_KEY };
const phasesOf = (states) => states.map((state) => (state.side ? `${state.phase}:${state.side}` : state.phase));
/** Does `needle` occur in `list` as a subsequence? */
const inOrder = (list, needle) => { let at = 0; for (const item of list) if (item === needle[at]) at += 1; return at === needle.length; };

try {
  // ===========================================================================================
  // 1. Conversation, chunked, manual turns — Bhashini speech-to-text, translation and voice
  // ===========================================================================================
  {
    const page = await openHarness();
    const before = bhashini.stats();
    await page.evaluate(async (settings) => {
      const { l10n } = window;
      l10n.create({ kind: 'converse', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'mic' }, mode: 'chunked', turn: 'manual' }, { settings, rawMic: true });
      await l10n.session.start();
    }, BHASHINI);
    const idle = await page.evaluate(() => window.l10n.session.state);
    check('chunked converse: started, waiting for a side to be tapped', idle.phase === 'idle' && idle.detail === 'manual', JSON.stringify(idle));
    const route = await page.evaluate(() => window.l10n.of('route')[0]);
    check('chunked converse: the privacy route names Bhashini for every stage', route?.stt?.where === 'bhashini' && route?.mt?.where === 'bhashini' && route?.tts?.where === 'bhashini', JSON.stringify(route));

    await page.evaluate(() => { window.l10n.resetPeaks(); window.l10n.session.setActiveSide('a'); });
    const first = await waitFor(page, () => window.l10n.finals().length >= 1 && window.l10n.peaks.b > 0.01);
    const a = await page.evaluate(() => ({ seg: window.l10n.finals()[0], peaks: { ...window.l10n.peaks }, counts: { ...window.l10n.counts }, states: window.l10n.of('state') }));
    check('chunked converse: the fake microphone is heard (level events)', a.counts.level > 5 && a.counts.loud > 0, JSON.stringify(a.counts));
    check('chunked converse: side a utterance transcribed by the Bhashini mock', first && a.seg?.side === 'a' && /^mock transcript \d+B$/.test(a.seg.source.text) && a.seg.source.lang === 'en', JSON.stringify(a.seg?.source));
    check('chunked converse: translated into the other language', a.seg?.target.text === `[hi] ${a.seg?.source.text}` && a.seg.target.engine === 'bhashini' && a.seg.target.lang === 'hi', JSON.stringify(a.seg?.target));
    check('chunked converse: utterance times come from the captured audio', a.seg && a.seg.t1 - a.seg.t0 >= 1000 && a.seg.t1 - a.seg.t0 <= 3000, a.seg ? `${a.seg.t0}–${a.seg.t1}` : '');
    check('chunked converse: per-stage latency recorded', a.seg && a.seg.ms.stt >= 0 && a.seg.ms.mt >= 0 && a.seg.ms.total === a.seg.ms.stt + a.seg.ms.mt, JSON.stringify(a.seg?.ms));
    check('chunked converse: the voice is heard on listener b\'s lane, not on a\'s', a.peaks.b > 0.01 && a.peaks.a < 0.001, `a ${a.peaks.a.toFixed(4)}, b ${a.peaks.b.toFixed(4)}`);
    check('chunked converse: phases go listening → thinking → speaking, without falling back in between', phasesOf(a.states).join(' ').includes('listening:a thinking:a speaking:a'), phasesOf(a.states).join(' '));

    const count = await page.evaluate(() => { const { l10n } = window; l10n.resetPeaks(); l10n.session.setActiveSide('b'); return l10n.finals().length; });
    const second = await waitFor(page, (n) => window.l10n.finals().some((seg) => seg.side === 'b') && window.l10n.peaks.a > 0.01 && window.l10n.finals().length > n, count);
    const b = await page.evaluate(() => ({ seg: window.l10n.finals().find((seg) => seg.side === 'b'), peaks: { ...window.l10n.peaks } }));
    check('chunked converse: side b is heard in Hindi and translated for me', second && b.seg?.source.lang === 'hi' && b.seg.target.lang === 'en' && b.seg.target.text === `[en] ${b.seg.source.text}`, JSON.stringify(b.seg?.target));
    check('chunked converse: my translation is heard on my lane', b.peaks.a > 0.01, `a ${b.peaks.a.toFixed(4)}, b ${b.peaks.b.toFixed(4)}`);

    await page.evaluate(() => window.l10n.session.stop({ drain: true }));
    const after = await page.evaluate(async () => {
      const { l10n } = window;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { state: l10n.session.state, sessions: await l10n.db.all('sessions'), segments: await l10n.db.count('segments'), finals: l10n.finals().length, errors: l10n.of('error') };
    });
    check('chunked converse: stop({drain}) ends idle, without errors', after.state.phase === 'idle' && after.errors.length === 0, JSON.stringify(after.errors));
    check('chunked converse: history holds the session and its final segments', after.sessions.length === 1 && after.sessions[0].endedAt > 0 && after.sessions[0].count === after.finals && after.segments === after.finals, `${JSON.stringify(after.sessions[0])}, ${after.segments} segments`);
    const stats = bhashini.stats();
    const lines = stats.log.slice(before.log.length).join('\n');
    check('chunked converse: the mock saw 16 kHz WAV speech in both languages', /asr: lang=en .*wav16k=true/.test(lines) && /asr: lang=hi .*wav16k=true/.test(lines), `${stats.asr - before.asr} asr calls`);
    check('chunked converse: …translation both ways and a voice for each listener', /translation: en→hi/.test(lines) && /translation: hi→en/.test(lines) && /tts: lang=hi/.test(lines) && /tts: lang=en/.test(lines), `${stats.translation - before.translation} translations, ${stats.tts - before.tts} voices`);
    check('chunked converse: no request was refused by the mock', stats.unauthorized === before.unauthorized && stats.badRequests === before.badRequests);
    await page.close();
  }

  // ===========================================================================================
  // 2. Conversation, realtime — two live sessions on one microphone
  // ===========================================================================================
  {
    const page = await openHarness();
    const known = live.stats().connections.length;
    await page.evaluate(async () => {
      const { l10n } = window;
      l10n.resetPeaks();
      l10n.create({ kind: 'converse', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'mic' }, mode: 'realtime', turn: 'auto' }, { settings: { 'keys.gemini': 'test-key' } });
      await l10n.session.start();
    });
    const state = await page.evaluate(() => ({ state: window.l10n.session.state, flow: window.l10n.session.flow }));
    check('realtime converse: live with one open microphone', state.flow === 'realtime' && state.state.phase !== 'error' && state.state.phase !== 'idle', JSON.stringify(state));
    const mine = () => live.stats().connections.slice(known);
    const both = await until(() => mine().length === 2 && mine().every((rec) => rec.setupAt && rec.chunks >= 10));
    check('realtime converse: two sessions, one per target language, neither echoing', both && mine().map((rec) => rec.target).sort().join() === 'en,hi' && mine().every((rec) => rec.echo === false), JSON.stringify(mine().map((rec) => [rec.target, rec.echo, rec.chunks])));
    check('realtime converse: the same microphone feeds both', Math.abs(mine()[0].chunks - mine()[1].chunks) <= 5 && mine().every((rec) => rec.badChunks === 0), mine().map((rec) => rec.chunks).join(' / '));

    const turns = await waitFor(page, () => ['a', 'b'].every((side) => window.l10n.finals().some((seg) => seg.side === side)) && window.l10n.peaks.a > 0.01 && window.l10n.peaks.b > 0.01);
    const seen = await page.evaluate(() => ({ finals: window.l10n.finals(), segments: window.l10n.of('segment'), peaks: { ...window.l10n.peaks }, usage: window.l10n.of('usage'), states: window.l10n.of('state'), errors: window.l10n.of('error') }));
    const fromMe = seen.finals.find((seg) => seg.side === 'a');
    const fromThem = seen.finals.find((seg) => seg.side === 'b');
    check('realtime converse: the session targeting Hindi makes side-a segments', turns && fromMe?.target.lang === 'hi' && /^translated turn \d+$/.test(fromMe.target.text) && fromMe.target.engine === 'gemini-live', JSON.stringify(fromMe?.target));
    check('realtime converse: the session targeting English makes side-b segments', fromThem?.target.lang === 'en' && /^translated turn \d+$/.test(fromThem.target.text), JSON.stringify(fromThem?.target));
    check('realtime converse: the source transcript travels with the turn', /^heard \d+B/.test(fromMe?.source.text || '') && fromMe.source.final === true, fromMe?.source.text);
    check('realtime converse: a segment appears with the first translated words, then becomes final', seen.segments.some((seg) => seg.id === fromMe?.id && !seg.target.final && seg.target.text), `${seen.segments.filter((seg) => seg.id === fromMe?.id).length} emissions`);
    check('realtime converse: each translation plays on its listener\'s lane', seen.peaks.a > 0.01 && seen.peaks.b > 0.01 && seen.peaks.main < 0.001, `a ${seen.peaks.a.toFixed(4)}, b ${seen.peaks.b.toFixed(4)}, main ${seen.peaks.main.toFixed(4)}`);
    check('realtime converse: usage of both sessions is reported together', seen.usage.length > 0 && seen.usage.at(-1).secondsIn > 0 && seen.usage.at(-1).secondsOut > 0, JSON.stringify(seen.usage.at(-1)));
    check('realtime converse: "speaking" while the interpreter talks', phasesOf(seen.states).some((phase) => phase.startsWith('speaking')), phasesOf(seen.states).slice(0, 8).join(' '));

    await page.evaluate(() => window.l10n.session.stop({ drain: true }));
    const closed = await until(() => mine().every((rec) => rec.closedAt), 12000);
    const end = await page.evaluate(() => ({ state: window.l10n.session.state, errors: window.l10n.of('error'), states: window.l10n.of('state') }));
    check('realtime converse: drain ends the audio on both sessions, then closes them', closed && mine().every((rec) => rec.audioStreamEnds >= 1), JSON.stringify(mine().map((rec) => [rec.target, rec.audioStreamEnds, rec.closeCode])));
    check('realtime converse: draining → idle, without errors', inOrder(phasesOf(end.states), ['draining', 'idle']) && end.state.phase === 'idle' && end.errors.length === 0, JSON.stringify(end.errors));
    await page.close();
  }

  // ===========================================================================================
  // 3. Listening to a media file, realtime — pause sends audioStreamEnd, segments carry media time
  // ===========================================================================================
  {
    const page = await openHarness();
    const known = live.stats().connections.length;
    await page.evaluate(async (url) => {
      const { l10n } = window;
      l10n.media.src = url;
      await new Promise((resolve) => { l10n.media.addEventListener('canplaythrough', resolve, { once: true }); l10n.media.load(); });
      l10n.resetPeaks();
      l10n.create({ kind: 'listen', a: { lang: 'en' }, b: { lang: 'auto' }, input: { type: 'file', element: 'media' }, mode: 'realtime', turn: 'auto' }, { settings: { 'keys.gemini': 'test-key', 'audio.originalVolume': 0.2 } });
      await l10n.session.start();
    }, WAV_URL);
    const rec = () => live.stats().connections[known];
    const connected = await until(() => live.stats().connections.length === known + 1 && rec().setupAt);
    check('realtime listen: one live session targeting my language', connected && rec().target === 'en' && live.stats().connections.length === known + 1, JSON.stringify([rec()?.target, live.stats().connections.length - known]));
    await sleep(700);
    const idle = await page.evaluate(() => window.l10n.session.state);
    check('realtime listen: nothing is streamed while the file is paused', rec().chunks - rec().silentChunks === 0 && idle.detail === 'paused', `${rec().chunks} chunks, state ${JSON.stringify(idle)}`);

    await page.evaluate(() => window.l10n.media.play());
    const turn = await waitFor(page, () => window.l10n.finals().length >= 2);
    const heard = await page.evaluate(() => ({ finals: window.l10n.finals(), now: window.l10n.media.currentTime * 1000, peaks: { ...window.l10n.peaks } }));
    const [one, two] = heard.finals;
    check('realtime listen: turns become side-b segments in my language', turn && one?.side === 'b' && one.target.lang === 'en' && /^translated turn 1$/.test(one.target.text), JSON.stringify(one?.target));
    check('realtime listen: segments are stamped with the file\'s own time', one && one.t0 >= 500 && one.t1 >= one.t0 && one.t1 <= 2000 && two.t1 > one.t1 && two.t1 <= heard.now + 50, `#1 ${one?.t0}–${one?.t1}, #2 ${two?.t0}–${two?.t1}, file at ${Math.round(heard.now)}`);
    check('realtime listen: the original stays audible under the translation (centre lane)', heard.peaks.main > 0.005 && heard.peaks.a < 0.001 && heard.peaks.b < 0.001, `main ${heard.peaks.main.toFixed(4)}`);

    const endsBefore = rec().audioStreamEnds;
    await page.evaluate(() => window.l10n.media.pause());
    const ended = await until(() => rec().audioStreamEnds > endsBefore, 5000);
    check('realtime listen: pausing the file sends audioStreamEnd', ended, `${rec().audioStreamEnds - endsBefore} sent`);
    await sleep(300);
    const paused = { chunks: rec().chunks - rec().silentChunks };
    // The interpreter may still be finishing its sentence ("speaking"); after that the session rests as paused.
    const resting = await waitFor(page, () => window.l10n.session.state.detail === 'paused', null, 8000);
    await sleep(500);
    check('realtime listen: capture stops while paused', rec().chunks - rec().silentChunks === paused.chunks, `${paused.chunks} → ${rec().chunks - rec().silentChunks}`);
    check('realtime listen: the session rests as paused once the interpreter has finished', resting, JSON.stringify(await page.evaluate(() => window.l10n.session.state)));

    await page.evaluate(() => window.l10n.media.play());
    const resumed = await until(() => rec().chunks - rec().silentChunks >= paused.chunks + 5, 5000);
    const back = await page.evaluate(() => window.l10n.session.state);
    check('realtime listen: playing again resumes the stream', resumed && back.detail !== 'paused', `${paused.chunks} → ${rec().chunks - rec().silentChunks}`);
    await page.evaluate(() => window.l10n.session.stop({ drain: false }));
    const closed = await until(() => rec().closedAt, 5000);
    const errors = await page.evaluate(() => window.l10n.of('error'));
    check('realtime listen: stop closes the session, without errors', closed && errors.length === 0, JSON.stringify(errors));
    await page.close();
  }

  // ===========================================================================================
  // 4. Listening to a media file, chunked — media-time stamps for subtitles, pause hands over the tail
  // ===========================================================================================
  {
    const page = await openHarness();
    const before = bhashini.stats();
    await page.evaluate(async ({ url, settings }) => {
      const { l10n } = window;
      l10n.media.src = url;
      await new Promise((resolve) => { l10n.media.addEventListener('canplaythrough', resolve, { once: true }); l10n.media.load(); });
      l10n.create({ kind: 'listen', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'file', element: 'media' }, mode: 'chunked', turn: 'auto' }, { settings: { ...settings, 'audio.speak': false } });
      await l10n.session.start();
      await l10n.media.play();
    }, { url: WAV_URL, settings: BHASHINI });

    // Pause in the middle of the second utterance: its first half must arrive without waiting for a pause in speech.
    const middle = burstStart(1) + BURST / 2;
    const pausedAt = await page.evaluate((at) => new Promise((resolve) => {
      const { media } = window.l10n;
      const timer = setInterval(() => {
        if (media.currentTime < at) return;
        clearInterval(timer);
        media.pause();
        resolve(media.currentTime * 1000);
      }, 10);
    }), middle);
    const tail = await waitFor(page, () => window.l10n.finals().length >= 2, null, 8000);
    const got = await page.evaluate(() => ({ finals: window.l10n.finals(), state: window.l10n.session.state, errors: window.l10n.of('error') }));
    const [one, two] = got.finals;
    const ms = (seconds) => Math.round(seconds * 1000);
    check('file listen: the first utterance is transcribed and translated by the Bhashini mock', one?.side === 'b' && /^mock transcript \d+B$/.test(one.source.text) && one.target.text === `[en] ${one.source.text}`, JSON.stringify(one?.target));
    check('file listen: its times are the file\'s (utterance 1 starts at 0.5 s, ends at 1.9 s + the pause that cut it)',
      one && Math.abs(one.t0 - ms(burstStart(0))) <= 250 && one.t1 >= ms(burstStart(0) + BURST) - 100 && one.t1 <= ms(burstStart(0) + BURST) + 900, `${one?.t0}–${one?.t1}`);
    check('file listen: pausing hands over the unfinished utterance at once', tail && two && Math.abs(two.t0 - ms(burstStart(1))) <= 250 && Math.abs(two.t1 - pausedAt) <= 300, `${two?.t0}–${two?.t1}, paused at ${Math.round(pausedAt)}`);
    check('file listen: paused state, no errors', got.state.detail === 'paused' && got.errors.length === 0, `${JSON.stringify(got.state)} ${JSON.stringify(got.errors)}`);

    await page.evaluate(() => window.l10n.media.play());
    const rest = await waitFor(page, () => window.l10n.finals().length >= 3, null, 12000);
    const three = await page.evaluate(() => window.l10n.finals()[2]);
    check('file listen: playing again continues with later media times', rest && three.t0 >= pausedAt - 200 && three.t1 > three.t0, `${three?.t0}–${three?.t1}`);
    await page.evaluate(() => window.l10n.session.stop({ drain: true }));
    const stats = bhashini.stats();
    const lines = stats.log.slice(before.log.length).join('\n');
    check('file listen: speech went to the mock as Hindi and came back as English; no voice was asked for', /asr: lang=hi .*wav16k=true/.test(lines) && /translation: hi→en/.test(lines) && stats.tts === before.tts, `${stats.asr - before.asr} asr, ${stats.translation - before.translation} translations, ${stats.tts - before.tts} voices`);
    await page.close();
  }

  check('no page errors', problems.length === 0, problems.join(' | '));
} catch (err) {
  check('spec ran to the end', false, String(err?.stack || err));
} finally {
  await browser.close().catch(() => {});
  await Promise.allSettled([server.close(), live.close(), bhashini.close()]);
  await rm(WAV, { force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
