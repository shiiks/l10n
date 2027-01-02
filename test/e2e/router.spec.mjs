#!/usr/bin/env node
// OutputRouter in a real browser: what actually comes out of each ear.
//
//   node test/e2e/router.spec.mjs            exits 0 when every line is PASS, 1 otherwise
//
// Offline checks render tones through the router on a 2-channel OfflineAudioContext and measure each channel.
// Live checks use Chromium's fake audio devices: real MediaStreams, real <audio>.setSinkId(), nothing audible.
// The page (test/e2e/pages/router.html) doubles as a bench for listening by hand with real earbuds.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = '/test/e2e/pages/router.html';

/** RMS of the 0.5-amplitude test sine, and of the same tone at half and quarter level. */
const FULL = 0.5 / Math.SQRT2;
const SILENT = 1e-6;

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const near = (value, expected, tolerance) => Math.abs(value - expected) <= tolerance;
const fmt = (value) => (Math.abs(value) < 1e-4 && value !== 0 ? value.toExponential(1) : value.toFixed(4));
const ears = ([left, right]) => `L ${fmt(left.rms)}, R ${fmt(right.rms)}`;

const server = await serve({ root: ROOT, port: 0, quiet: true });
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const problems = [];

async function openBench() {
  const page = await browser.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console.error: ${message.text()}`); });
  await page.goto(server.url + PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  return page;
}

try {
  // ===========================================================================================
  // Offline: channel energy in each mode
  // ===========================================================================================
  const page = await openBench();

  /** Render a sine into node(side) with the router in `mode` and measure both ears once the routing has settled. */
  const hear = (mode, opts, side) => page.evaluate(async ({ mode, opts, side }) => {
    const { offline, sine } = window.bench;
    const run = await offline({}, async (ctx, router) => {
      const result = await router.setMode(mode, opts);
      sine(ctx, router.node(side));
      return result;
    });
    return { result: run.built, ears: run.measure(0.25, 0.75) };
  }, { mode, opts, side });

  for (const side of ['a', 'b', 'main']) {
    const { ears: [left, right], result } = await hear('default', {}, side);
    check(`default: what ${side} hears is in both ears, at unity gain`,
      result.mode === 'default' && near(left.rms, FULL, 0.002) && near(right.rms, FULL, 0.002), ears([left, right]));
  }

  {
    const a = await hear('split', {}, 'a');
    check('split: A is in the left ear only', a.result.mode === 'split' && near(a.ears[0].rms, FULL, 0.002) && a.ears[1].rms < SILENT, ears(a.ears));
    const b = await hear('split', {}, 'b');
    check('split: B is in the right ear only', near(b.ears[1].rms, FULL, 0.002) && b.ears[0].rms < SILENT, ears(b.ears));
    const main = await hear('split', {}, 'main');
    check('split: main stays centred', near(main.ears[0].rms, FULL, 0.002) && near(main.ears[0].rms, main.ears[1].rms, 1e-6), ears(main.ears));
  }

  {
    const a = await hear('split', { swap: true }, 'a');
    check('split + swap: A moves to the right ear only', a.result.swap === true && near(a.ears[1].rms, FULL, 0.002) && a.ears[0].rms < SILENT, ears(a.ears));
    const b = await hear('split', { swap: true }, 'b');
    check('split + swap: B moves to the left ear only', near(b.ears[0].rms, FULL, 0.002) && b.ears[1].rms < SILENT, ears(b.ears));
    const main = await hear('split', { swap: true }, 'main');
    check('split + swap: main stays centred', near(main.ears[0].rms, FULL, 0.002) && near(main.ears[0].rms, main.ears[1].rms, 1e-6), ears(main.ears));
  }

  {
    const both = await page.evaluate(async () => {
      const { offline, sine } = window.bench;
      const run = await offline({}, async (ctx, router) => {
        await router.setMode('split');
        sine(ctx, router.node('a'), { freq: 440 });
        sine(ctx, router.node('b'), { freq: 1000 });
      });
      return run.measure(0.25, 0.75);
    });
    check('split: A and B talking at once stay apart (440 Hz left, 1000 Hz right)',
      near(both[0].hz, 440, 4) && near(both[1].hz, 1000, 4) && near(both[0].rms, FULL, 0.002) && near(both[1].rms, FULL, 0.002),
      `L ${both[0].hz.toFixed(0)} Hz, R ${both[1].hz.toFixed(0)} Hz`);
  }

  {
    const stereo = await page.evaluate(async () => {
      const { offline, rightOnly } = window.bench;
      const inMode = async (mode) => (await offline({}, async (ctx, router) => {
        await router.setMode(mode);
        rightOnly(ctx, router.node('a'));
      })).measure(0.25, 0.75);
      return { split: await inMode('split'), plain: await inMode('default') };
    });
    check("split: a stereo voice for A leaves nothing in B's ear (summed to mono, then panned)",
      near(stereo.split[0].rms, FULL / 2, 0.002) && stereo.split[1].rms < SILENT, ears(stereo.split));
    check('default: a stereo voice passes through untouched', stereo.plain[0].rms < SILENT && near(stereo.plain[1].rms, FULL, 0.002), ears(stereo.plain));
  }

  // ===========================================================================================
  // Offline: changing the routing while audio plays
  // ===========================================================================================
  {
    const run = await page.evaluate(async () => {
      const { offline, steady } = window.bench;
      const run = await offline({ seconds: 0.8 }, (ctx, router, at) => {
        steady(ctx, router.node('a'), 1);
        at(0.2, () => router.setMode('split'));
        at(0.4, () => router.setMode('split', { swap: true }));
        at(0.6, () => router.setMode('default'));
      });
      return {
        whole: run.measure(0, 0.8),
        toSplit: run.measure(0.2, 0.4),
        settled: [run.measure(0.19, 0.2), run.measure(0.39, 0.4), run.measure(0.59, 0.6), run.measure(0.79, 0.8)].map((pair) => pair.map((channel) => channel.peak)),
      };
    });
    const step = Math.max(run.whole[0].step, run.whole[1].step);
    check('a steady signal survives default → split → swap → default without a click', step < 0.01,
      `largest sample-to-sample jump ${step.toFixed(4)} of a full-scale signal`);
    check('default → split: the ear that keeps the voice does not dip', run.toSplit[0].min > 0.999, `left minimum ${run.toSplit[0].min.toFixed(6)}`);
    const [first, split, swapped, last] = run.settled;
    check('each routing is fully in effect within 200 ms',
      near(first[0], 1, 1e-4) && near(first[1], 1, 1e-4) && near(split[0], 1, 1e-4) && split[1] < SILENT
        && swapped[0] < SILENT && near(swapped[1], 1, 1e-4) && near(last[0], 1, 1e-4) && near(last[1], 1, 1e-4),
      JSON.stringify(run.settled.map((pair) => pair.map((value) => Number(value.toFixed(4))))));
  }

  {
    const run = await page.evaluate(async () => {
      const { offline, sine } = window.bench;
      const run = await offline({ seconds: 0.9 }, (ctx, router, at) => {
        sine(ctx, router.node('b'));
        at(0.15, () => { router.setMode('split'); router.setMode('default'); }); // changed my mind at once
        at(0.25, () => router.setMode('split'));
        at(0.254, () => router.setMode('split', { swap: true }));               // 4 ms later: interrupts the glide
        at(0.262, () => router.setMode('default'));                             // and again
        at(0.35, () => router.setMode('split', { swap: true }));
        at(0.36, () => router.setMode('split'));                                // interrupts the pan sweep half way
        at(0.45, () => router.setVolume('b', 0.3));
        at(0.6, () => router.mute('b', true));
        at(0.75, () => { router.mute('b', false); router.setVolume('b', 1); });
      });
      return run.measure(0.001, 0.9);
    });
    const ownStep = 0.5 * 2 * Math.PI * 440 / 48000; // the steepest slope of the test tone itself
    const step = Math.max(run[0].step, run[1].step);
    check('a voice survives rapid, interrupted re-routing, volume and mute changes without a click', step < ownStep * 1.15,
      `largest jump ${step.toFixed(4)}; the tone alone makes ${ownStep.toFixed(4)}`);
  }

  // ===========================================================================================
  // Offline: volume, mute
  // ===========================================================================================
  {
    const run = await page.evaluate(async () => {
      const { offline, sine } = window.bench;
      const run = await offline({ seconds: 0.9 }, async (ctx, router, at) => {
        await router.setMode('split');
        sine(ctx, router.node('a'));
        sine(ctx, router.node('b'));
        router.setVolume('a', 0.5);
        at(0.3, () => router.mute('b', true));
        at(0.6, () => router.mute('b', false));
      });
      return { before: run.measure(0.15, 0.3), muted: run.measure(0.45, 0.6), after: run.measure(0.75, 0.9) };
    });
    check('setVolume(a, 0.5) halves A and leaves B alone', near(run.before[0].rms, FULL / 2, 0.002) && near(run.before[1].rms, FULL, 0.002), ears(run.before));
    check('mute(b) silences B only; unmute brings it back at its old level',
      run.muted[1].rms < SILENT && near(run.muted[0].rms, FULL / 2, 0.002) && near(run.after[1].rms, FULL, 0.002),
      `muted: ${ears(run.muted)}; after: ${ears(run.after)}`);
  }

  // ===========================================================================================
  // Offline: what cannot be done falls back
  // ===========================================================================================
  {
    const mono = await page.evaluate(async () => {
      const { offline, sine } = window.bench;
      const run = await offline({ channels: 1 }, async (ctx, router) => {
        const caps = router.capabilities();
        const result = await router.setMode('split');
        sine(ctx, router.node('a'));
        return { caps, result, mode: router.mode };
      });
      return { ...run.built, heard: run.measure(0.25, 0.75) };
    });
    check('a mono output cannot split: reported, and split falls back to default with the reason',
      mono.caps.split === false && mono.caps.reasons.split === 'mono-output' && mono.result.mode === 'default'
        && mono.result.requested === 'split' && mono.result.reason === 'mono-output' && near(mono.heard[0].rms, FULL, 0.002),
      JSON.stringify(mono.result));

    const offline = await page.evaluate(async () => {
      const { offline, sine } = window.bench;
      const run = await offline({}, async (ctx, router) => {
        const caps = router.capabilities();
        const result = await router.setMode('devices', { sinkA: 'some-device', sinkB: 'another' });
        sine(ctx, router.node('a'));
        return { caps, result };
      });
      return { ...run.built, heard: run.measure(0.25, 0.75) };
    });
    check('an OfflineAudioContext can split but cannot do devices; devices falls back to default',
      offline.caps.split === true && offline.caps.devices === false && offline.caps.reason === 'no-stream-destination'
        && offline.result.mode === 'default' && offline.result.reason === 'no-stream-destination'
        && near(offline.heard[0].rms, FULL, 0.002) && near(offline.heard[1].rms, FULL, 0.002),
      JSON.stringify(offline.result));
  }

  // ===========================================================================================
  // Offline: the test tone
  // ===========================================================================================
  {
    const tone = await page.evaluate(async () => {
      const { offline, playTone, sleep } = window.bench;
      // The tone is asked for 200 ms into the render and scheduled 50 ms ahead: it sounds from 0.250 s to 0.453 s.
      // 203 ms of 880 Hz ends in the middle of a cycle, so a missing fade-out would show as a jump.
      const ear = async (side) => {
        let ended = 'pending';
        let started = 0;
        const run = await offline({ seconds: 0.7 }, async (ctx, router, at) => {
          await router.setMode('split');
          at(0.2, () => {
            started = performance.now();
            playTone(router, side, { freq: 880, ms: 203 }).then(() => { ended = performance.now() - started; });
          });
        });
        await sleep(100);
        return {
          ended,
          body: run.measure(0.27, 0.39),
          before: run.measure(0, 0.2499),
          fadeIn: run.measure(0.25, 0.256),
          fadeOut: run.measure(0.44, 0.453),
          after: run.measure(0.4535, 0.7),
          whole: run.measure(0, 0.7),
        };
      };
      return { a: await ear('a'), b: await ear('b'), main: await ear('main') };
    });
    const level = 0.25 / Math.SQRT2;
    const ownStep = 0.25 * 2 * Math.PI * 880 / 48000;
    const quiet = (pair) => pair[0].peak < SILENT && pair[1].peak < SILENT;
    check('playTone(a) in split: 880 Hz in the left ear only',
      near(tone.a.body[0].rms, level, 0.002) && tone.a.body[1].rms < SILENT && near(tone.a.body[0].hz, 880, 15),
      `${ears(tone.a.body)}, ${tone.a.body[0].hz.toFixed(0)} Hz`);
    check('playTone(b) in split: the right ear only', near(tone.b.body[1].rms, level, 0.002) && tone.b.body[0].rms < SILENT, ears(tone.b.body));
    check('playTone(main) in split: both ears', near(tone.main.body[0].rms, level, 0.002) && near(tone.main.body[1].rms, level, 0.002), ears(tone.main.body));
    check('the tone lasts as long as asked (203 ms): silent before, still sounding near the end, silent after',
      quiet(tone.a.before) && tone.a.fadeOut[0].peak > 0.01 && quiet(tone.a.after),
      `peak before ${fmt(tone.a.before[0].peak)}, in the last 13 ms ${fmt(tone.a.fadeOut[0].peak)}, after ${fmt(tone.a.after[0].peak)}`);
    check('the tone fades in and out instead of clicking',
      tone.a.whole[0].step < ownStep * 1.15 && tone.a.fadeIn[0].rms < level / 2 && tone.a.fadeOut[0].rms < level / 2,
      `largest jump ${tone.a.whole[0].step.toFixed(4)} (the tone alone makes ${ownStep.toFixed(4)}); level in the first 6 ms ${fmt(tone.a.fadeIn[0].rms)}, in the last 13 ms ${fmt(tone.a.fadeOut[0].rms)}, steady ${fmt(level)}`);
    check('playTone resolves when the tone has ended', typeof tone.a.ended === 'number' && tone.a.ended < 1200, `after ${Math.round(tone.a.ended)} ms of offline rendering`);
  }
  await page.close();

  // ===========================================================================================
  // Live AudioContext with Chromium's fake output devices
  // ===========================================================================================
  {
    const live = await openBench();
    const run = await live.evaluate(async () => {
      const { OutputRouter, playTone, watchAudioElements, streamMeter, sine, sleep } = window.bench;
      const made = watchAudioElements();
      const ctx = new AudioContext();
      const router = new OutputRouter(ctx);
      const announced = [];
      router.on('mode', (result) => announced.push(result.mode));
      const out = { contextState: ctx.state, caps: router.capabilities(), errors: [] };
      const attempt = async (name, fn) => { try { return await fn(); } catch (err) { out.errors.push(`${name}: ${err.name}: ${err.message}`); return null; } };

      out.default = await attempt('default', () => router.setMode('default'));
      out.split = await attempt('split', () => router.setMode('split'));
      out.swap = await attempt('swap', () => router.setMode('split', { swap: true }));
      out.modeAfterSplit = router.mode;
      out.elementsBeforeDevices = made.length;

      out.headphonesBeforeListing = router.headphonesLikely();
      out.outputs = await router.listOutputs();
      out.headphones = router.headphonesLikely();
      const [idA, idB] = out.outputs.filter((device) => device.deviceId && !device.isDefault).map((device) => device.deviceId);

      out.devices = await attempt('devices', () => router.setMode('devices', { sinkA: idA, sinkB: idB }));
      out.modeAfterDevices = router.mode;
      out.elements = made.map((element) => ({
        rightSink: element.sinkId === (element === made[0] ? idA : idB),
        playing: !element.paused,
        stream: element.srcObject instanceof MediaStream,
        inDocument: element.isConnected,
      }));

      if (made.length === 2) {
        // Listen to the two device feeds from inside the context: what is sent to A's device, what to B's.
        const meters = made.map((element) => streamMeter(ctx, element.srcObject));
        const feed = async (side) => {
          const oscillator = sine(ctx, router.node(side));
          await sleep(350);
          const levels = meters.map((meter) => meter());
          oscillator.stop();
          oscillator.disconnect();
          await sleep(150);
          return levels;
        };
        out.feedA = await feed('a');
        out.feedB = await feed('b');
        out.feedMain = await feed('main');
      }

      const started = performance.now();
      await attempt('tone', () => playTone(router, 'a', { freq: 660, ms: 200 }));
      out.toneMs = performance.now() - started;

      out.bogus = await attempt('bogus', () => router.setMode('devices', { sinkA: idA, sinkB: 'no-such-device' }));
      out.modeAfterBogus = router.mode;
      await sleep(250);
      out.releasedAfterBogus = made.map((element) => element.paused && element.srcObject === null);

      out.again = await attempt('again', () => router.setMode('devices', { sinkA: idA, sinkB: idB }));
      out.elementsAfterAgain = made.length;
      out.backToSplit = await attempt('back', () => router.setMode('split'));
      await sleep(250);
      out.releasedAfterSplit = made.map((element) => element.paused && element.srcObject === null);

      out.announced = announced;
      await attempt('dispose', () => router.dispose());
      out.afterDispose = await attempt('after dispose', () => router.setMode('default'));
      await ctx.close();
      return out;
    });

    check('live: setMode(default | split | split+swap) does not throw and takes effect',
      run.errors.length === 0 && run.default?.mode === 'default' && run.split?.mode === 'split' && run.swap?.swap === true && run.modeAfterSplit === 'split',
      run.errors.join('; ') || `context ${run.contextState}`);
    check('live: desktop Chromium can split and can use devices', run.caps.split === true && run.caps.devices === true && !run.caps.reason, JSON.stringify(run.caps));
    check('live: default and split create no media elements', run.elementsBeforeDevices === 0, `${run.elementsBeforeDevices} created`);
    check('live: listOutputs() returns the outputs with ids and labels, default first',
      run.outputs.length >= 3 && run.outputs[0].isDefault === true && run.outputs.filter((device) => device.isDefault).length === 1
        && run.outputs.every((device) => device.label && device.deviceId && ['headphones', 'speaker', 'unknown'].includes(device.kind)),
      run.outputs.map((device) => `${device.label} [${device.kind}]`).join(', '));
    check('live: headphonesLikely() is null before listing and for labels that say nothing', run.headphonesBeforeListing === null && run.headphones === null,
      `${run.headphonesBeforeListing} → ${run.headphones}`);
    check('live: devices mode opens one hidden, playing <audio> per side on the requested sink',
      run.devices?.mode === 'devices' && run.modeAfterDevices === 'devices' && run.elements.length === 2
        && run.elements.every((element) => element.rightSink && element.playing && element.stream && !element.inDocument),
      JSON.stringify(run.elements));
    if (run.feedA) {
      const level = (value) => value.toFixed(4);
      check("live: A's voice reaches A's device only", run.feedA[0] > 0.2 && run.feedA[1] < 1e-4, `A's device ${level(run.feedA[0])}, B's device ${level(run.feedA[1])}`);
      check("live: B's voice reaches B's device only", run.feedB[1] > 0.2 && run.feedB[0] < 1e-4, `A's device ${level(run.feedB[0])}, B's device ${level(run.feedB[1])}`);
      check('live: main goes to neither device (it stays on the default output)', run.feedMain[0] < 1e-4 && run.feedMain[1] < 1e-4,
        `A's device ${level(run.feedMain[0])}, B's device ${level(run.feedMain[1])}`);
    } else {
      check('live: device feeds could be measured', false, 'the two elements were not created');
    }
    check('live: playTone resolves when the tone ends', run.toneMs > 150 && run.toneMs < 1500, `${Math.round(run.toneMs)} ms for a 200 ms tone`);
    check('live: an unknown device id falls back to default with sink-not-found and releases the elements',
      run.bogus?.mode === 'default' && run.bogus?.requested === 'devices' && run.bogus?.reason === 'sink-not-found' && run.bogus?.side === 'b'
        && run.modeAfterBogus === 'default' && run.releasedAfterBogus.every(Boolean),
      JSON.stringify(run.bogus));
    check('live: devices can be entered again, and leaving for split releases the elements',
      run.again?.mode === 'devices' && run.backToSplit?.mode === 'split' && run.releasedAfterSplit.length === run.elementsAfterAgain && run.releasedAfterSplit.every(Boolean),
      `${run.elementsAfterAgain} elements over the whole run`);
    check("live: every change was announced with a 'mode' event",
      run.announced.join(',') === 'default,split,split,devices,default,devices,split', run.announced.join(','));
    check('live: dispose() does not throw, and a late setMode() is harmless', run.afterDispose?.reason === 'disposed' && run.errors.length === 0, JSON.stringify(run.afterDispose));
    await live.close();
  }

  // ===========================================================================================
  // Live: a browser without setSinkId (Chrome on Android) — simulated by deleting it
  // ===========================================================================================
  {
    const phone = await openBench();
    const run = await phone.evaluate(async () => {
      const { OutputRouter, watchAudioElements } = window.bench;
      delete HTMLMediaElement.prototype.setSinkId;
      const made = watchAudioElements();
      const ctx = new AudioContext();
      const router = new OutputRouter(ctx);
      const out = { hasSetSinkId: 'setSinkId' in HTMLMediaElement.prototype, caps: router.capabilities(), error: null };
      try {
        out.devices = await router.setMode('devices', { sinkA: 'earbuds', sinkB: 'speaker' });
        out.mode = router.mode;
        out.split = await router.setMode('split');
      } catch (err) {
        out.error = `${err.name}: ${err.message}`;
      }
      out.elements = made.length;
      router.dispose();
      await ctx.close();
      return out;
    });
    check("without setSinkId: capabilities() says devices is unavailable, and why",
      run.hasSetSinkId === false && run.caps.devices === false && run.caps.reason === 'no-sink-selection' && run.caps.split === true, JSON.stringify(run.caps));
    check("without setSinkId: setMode('devices') falls back to default gracefully",
      run.error === null && run.devices?.mode === 'default' && run.devices?.requested === 'devices' && run.devices?.reason === 'no-sink-selection'
        && run.mode === 'default' && run.elements === 0,
      run.error || JSON.stringify(run.devices));
    check('without setSinkId: split — shared earbuds — still works', run.split?.mode === 'split', JSON.stringify(run.split));
    await phone.close();
  }

  // ===========================================================================================
  // The bench's own controls (so the page stays usable for listening tests with real earbuds)
  // ===========================================================================================
  {
    const bench = await openBench();
    const log = () => bench.textContent('#log');
    await bench.click('#start');
    await bench.waitForFunction(() => document.getElementById('log').textContent.includes('mode in effect: default'), null, { timeout: 5000 });
    await bench.check('input[name="mode"][value="split"]');
    await bench.waitForFunction(() => document.getElementById('log').textContent.includes('mode in effect: split'), null, { timeout: 5000 });
    await bench.check('#swap');
    await bench.waitForFunction(() => document.getElementById('log').textContent.includes('ears swapped'), null, { timeout: 5000 });
    await bench.click('[data-tone="a"]');
    await bench.click('#sequence');
    const options = await bench.locator('#sinkA option').count();
    await bench.selectOption('#sinkA', { index: 1 });
    await bench.check('input[name="mode"][value="devices"]');
    await bench.waitForFunction(() => document.getElementById('log').textContent.includes('mode in effect: devices'), null, { timeout: 5000 });
    const state = await bench.evaluate(() => window.bench.manualRouter.state());
    check('bench page: start, split, swap, tones and device selection work by hand',
      options >= 3 && state.mode === 'devices' && state.sinkA !== '' && state.sinkB === '', `${options} choices for A; ${(await log()).split('\n')[0]}`);
    await bench.close();
  }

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
