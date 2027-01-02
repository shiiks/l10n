// OutputRouter: device-label heuristic, the routing state machine (on a minimal fake AudioContext), device loss,
// and the test tone. Real audio is checked in the browser by test/e2e/router.spec.mjs.
//   node --test test/unit/router.test.js
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { OutputRouter, classifyOutput, playTone } from '../../web/js/audio/router.js';
import { AppError } from '../../web/js/core/util.js';

// ---------------------------------------------------------------------------------------------
// A minimal fake Web Audio: nodes remember their connections, parameters remember how they were driven
// ---------------------------------------------------------------------------------------------

class FakeParam {
  constructor(value) {
    this._value = value;
    this.target = value; // where the automation leaves the parameter
    this.jumps = 0;      // hard sets through `.value` (a click if the node is audible)
    this.calls = [];
  }
  get value() { return this._value; }
  set value(value) { this._value = value; this.target = value; this.jumps += 1; this.calls.push(['value', value]); }
  setValueAtTime(value, time) { this.calls.push(['setValueAtTime', value, time]); this.target = value; return this; }
  linearRampToValueAtTime(value, time) { this.calls.push(['linearRampToValueAtTime', value, time]); this.target = value; return this; }
  setTargetAtTime(value, time, tau) { this.calls.push(['setTargetAtTime', value, time, tau]); this.target = value; return this; }
  cancelScheduledValues(time) { this.calls.push(['cancelScheduledValues', time]); return this; }
}

class FakeNode {
  constructor(ctx, kind) {
    this.context = ctx;
    this.kind = kind;
    this.outputs = new Set();
    this.channelCount = 2;
    this.channelCountMode = 'max';
    this.channelInterpretation = 'speakers';
    ctx.nodes.push(this);
  }
  connect(node) { this.outputs.add(node); return node; }
  disconnect(node) { if (node) this.outputs.delete(node); else this.outputs.clear(); }
}

class FakeTrack {
  constructor() { this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; }
}

class FakeContext {
  /** @param {{channels?: number, panner?: boolean, streams?: boolean}} [opts] */
  constructor({ channels = 2, panner = true, streams = true } = {}) {
    this.nodes = [];
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.state = 'running';
    this.destination = new FakeNode(this, 'destination');
    this.destination.maxChannelCount = channels;
    if (!panner) this.createStereoPanner = undefined;
    if (!streams) this.createMediaStreamDestination = undefined; // what an OfflineAudioContext looks like
  }
  createGain() {
    const node = new FakeNode(this, 'gain');
    node.gain = new FakeParam(1);
    return node;
  }
  createStereoPanner() {
    const node = new FakeNode(this, 'panner');
    node.pan = new FakeParam(0);
    return node;
  }
  createMediaStreamDestination() {
    const node = new FakeNode(this, 'tap');
    const tracks = [new FakeTrack()];
    node.stream = { getTracks: () => tracks };
    return node;
  }
  createOscillator() {
    const node = new FakeNode(this, 'oscillator');
    node.frequency = new FakeParam(440);
    node.type = 'sine';
    node.onended = null;
    node.started = null;
    node.stopped = null;
    node.start = (time) => { node.started = time; };
    node.stop = (time) => { node.stopped = time; };
    return node;
  }
  resume() { this.resumed = true; this.state = 'running'; return Promise.resolve(); }
}

/** A stand-in for the hidden <audio> element; `behaviour` can make setSinkId()/play() fail or wait. */
class FakeAudioElement {
  constructor(behaviour = {}) {
    this.behaviour = behaviour;
    this.sinkId = '';
    this.srcObject = null;
    this.paused = true;
    this.calls = [];
  }
  async setSinkId(id) {
    this.calls.push(`setSinkId:${id}`);
    await this.behaviour.setSinkId?.(id, this);
    this.sinkId = id;
  }
  async play() {
    this.calls.push('play');
    await this.behaviour.play?.(this);
    this.paused = false;
  }
  pause() { this.calls.push('pause'); this.paused = true; }
}

class FakeMediaDevices {
  constructor(devices = []) {
    this.devices = devices;
    this.listeners = new Set();
  }
  async enumerateDevices() { return this.devices; }
  addEventListener(type, fn) { if (type === 'devicechange') this.listeners.add(fn); }
  removeEventListener(type, fn) { if (type === 'devicechange') this.listeners.delete(fn); }
  /** Plug or unplug: replace the device list and fire 'devicechange'. */
  async change(devices) {
    this.devices = devices;
    for (const fn of this.listeners) fn({ type: 'devicechange' });
    await flush();
  }
}

const output = (deviceId, label, groupId = '') => ({ kind: 'audiooutput', deviceId, label, groupId });
const input = (deviceId, label, groupId = '') => ({ kind: 'audioinput', deviceId, label, groupId });

/** Let every pending promise callback run (the fakes never wait on anything but microtasks). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Every place audio put into `node` ends up, with the gain the automation is heading for.
 * @returns {{to: 'output'|object, gain: number, pan: number|null, mono: boolean}[]}
 */
function trace(node, acc = { gain: 1, pan: null, mono: false }, found = []) {
  const here = { ...acc };
  if (node.kind === 'gain') {
    here.gain *= node.gain.target;
    if (node.channelCountMode === 'explicit' && node.channelCount === 1) here.mono = true;
  }
  if (node.kind === 'panner') here.pan = node.pan.target;
  if (node.kind === 'destination') found.push({ to: 'output', ...here });
  if (node.kind === 'tap') found.push({ to: node.stream, ...here });
  for (const next of node.outputs) trace(next, here, found);
  return found;
}

/**
 * @param {{ctx?: ConstructorParameters<typeof FakeContext>[0], element?: object, elements?: boolean, devices?: object[]|null}} [opts]
 */
function setup(opts = {}) {
  const ctx = new FakeContext(opts.ctx);
  /** @type {FakeAudioElement[]} */
  const elements = [];
  const mediaDevices = opts.devices === null ? null : new FakeMediaDevices(opts.devices || []);
  const env = { mediaDevices };
  if (opts.elements !== false) {
    env.createAudioElement = () => {
      const element = new FakeAudioElement(opts.element);
      elements.push(element);
      return element;
    };
  }
  const router = new OutputRouter(/** @type {any} */ (ctx), /** @type {any} */ (env));
  const events = [];
  router.on('mode', (result) => events.push(result));

  const open = (side) => trace(router.node(side)).filter((path) => path.gain > 0);
  /** Where a listener's audio is heard: 'both' | 'left' | 'right' | 'device:<sinkId>' | 'silent'. */
  const where = (side) => open(side).map((path) => {
    if (path.to === 'output') return path.pan === null ? 'both' : path.pan === -1 ? 'left' : path.pan === 1 ? 'right' : `pan:${path.pan}`;
    const element = elements.find((candidate) => candidate.srcObject === path.to && !candidate.paused);
    return element ? `device:${element.sinkId}` : 'unplayed-stream';
  }).sort().join('+') || 'silent';
  const level = (side) => open(side).reduce((sum, path) => sum + path.gain, 0);

  return { ctx, router, elements, mediaDevices, events, open, where, level };
}

const notFound = () => new DOMException('Requested device not found', 'NotFoundError');

// ---------------------------------------------------------------------------------------------
// classifyOutput
// ---------------------------------------------------------------------------------------------

describe('classifyOutput', () => {
  const cases = {
    headphones: [
      'Headphones (WH-1000XM4 Stereo)',                    // Windows, Bluetooth A2DP
      'Headset (WH-1000XM4 Hands-Free AG Audio)',          // Windows, Bluetooth HFP
      'Default - Headphones (2- Realtek(R) Audio)',        // Chrome's default alias
      'Communications - Headset Earphone (Jabra Evolve 65)',
      'External Headphones (Built-in)',                    // macOS headphone jack: "headphones" beats "built-in"
      'AirPods Pro (Bluetooth)',
      'AirPods Max',
      'Galaxy Buds2 Pro',
      'Pixel Buds Pro',
      'OnePlus Nord Buds 2r',
      'boAt Airdopes 141 (Bluetooth)',                     // no form-factor word: the transport decides
      'Sony WF-1000XM5 (Bluetooth)',
      'EarPods',
      'Wired headset',                                     // Chrome on Android
      'Bluetooth headset',
      'bcm2835 Headphones',                                // Raspberry Pi analogue jack
      'HEADPHONES',
      'Ｈｅａｄｐｈｏｎｅｓ',                                 // full-width
      'hands-free', 'Handsfree', 'Hands Free AG Audio',
      'Kopfhörer (Realtek(R) Audio)',                      // de
      'KOPFHÖRER',
      'Casque (Realtek)', 'Écouteurs (WH-1000XM4 Stereo)', 'ECOUTEURS', // fr
      'Auriculares (Realtek)', 'Audífonos Bluetooth',      // es
      'Cuffie (Realtek)', 'Cuffie auricolari',             // it
      'Fones de ouvido (Realtek)', 'Fone Bluetooth', 'Auscultadores (Realtek)', // pt
      'Hoofdtelefoon (Realtek)', 'Koptelefoon',            // nl
      'Hörlurar', 'Hodetelefoner', 'Hovedtelefoner', 'Kuulokkeet', // sv, nb, da, fi
      'Słuchawki (Realtek)', 'Zestaw słuchawkowy', 'Sluchátka', // pl, cs
      'Kulaklık (Realtek)', 'KULAKLIK',                    // tr (dotless ı survives, capital I folds to i)
      'Наушники (WH-1000XM4 Stereo)', 'Головной телефон (WH-1000XM4 Hands-Free AG Audio)', 'Навушники', // ru, uk
      'Ακουστικά',                                         // el
      'אוזניות',                                           // he
      'سماعات الرأس', 'سماعة الرأس (Realtek)',             // ar
      'هدفون',                                             // fa
      'हेडफ़ोन', 'हेडफोन (Realtek)', 'ब्लूटूथ हेडसेट', 'ईयरबड',      // hi — with and without nukta
      'হেডফোন',                                            // bn
      'ヘッドホン (Realtek)', 'ヘッドフォン', 'ﾍｯﾄﾞﾎﾝ', 'イヤホン', 'ヘッドセット', // ja, incl. half-width kana
      '耳机 (Realtek)', '耳機', '头戴式耳机',                 // zh
      '헤드폰', '이어폰',                                    // ko
      'หูฟัง', 'Tai nghe (Realtek)',                       // th, vi
    ],
    speaker: [
      'Speakers (Realtek(R) Audio)',
      'Default - MacBook Pro Speakers (Built-in)',
      'MacBook Air Speakers',
      'Speakers (JBL Flip 5 Stereo)',                      // Windows names Bluetooth loudspeakers "Speakers"
      'Bluetooth Speaker',                                 // "speaker" beats the transport
      'Speakerphone',                                      // Chrome on Android
      'Echo Cancelling Speakerphone (Jabra Speak 710)',
      'Built-in Audio Analog Stereo',                      // Linux
      'Speaker (internal)',                                // ChromeOS
      'Internal Speakers',
      'LG HDR 4K (HDMI)', 'DELL U2720Q (DisplayPort)',
      'Lautsprecher (Realtek(R) Audio)',                   // de
      'Haut-parleurs (Realtek)', 'Enceinte Bluetooth',     // fr
      'Altavoces (Realtek)', 'Altavoz', 'Parlantes', 'Bocinas', // es
      'Altoparlanti (Realtek)',                            // it
      'Alto-falantes (Realtek)', 'Altifalantes',           // pt
      'Luidsprekers', 'Högtalare', 'Høyttalere', 'Højttalere', 'Kaiuttimet', // nl, sv, nb, da, fi
      'Głośniki (Realtek)', 'Reproduktory', 'Hangszórók', 'Difuzoare', // pl, cs, hu, ro
      'Hoparlör (Realtek)',                                // tr
      'Динамики (Realtek)', 'Колонки', 'Динаміки',         // ru, uk
      'Ηχεία', 'ΗΧΕΙΑ',                                    // el
      'רמקולים',                                           // he
      'مكبرات الصوت', 'بلندگو',                            // ar, fa
      'स्पीकर (Realtek)', 'স্পিকার',                          // hi, bn
      'スピーカー (Realtek)', 'ｽﾋﾟｰｶｰ',                     // ja
      '扬声器 (Realtek)', '揚聲器', '喇叭',                  // zh
      '스피커',                                             // ko
      'ลำโพง', 'Loa (Realtek High Definition Audio)',      // th, vi
    ],
    unknown: [
      '', '   ', null, undefined,
      'Default',                                           // Linux / Android default alias
      'Fake Audio Output 1',
      'Speakers/Headphones (Realtek(R) Audio)',            // one jack: either may be plugged in
      'Lautsprecher/Kopfhörer (Realtek(R) Audio)',
      'Headset earpiece',                                  // Android: the phone's own receiver
      'Digital Output (S/PDIF)',
      'USB audio',
      'Line Out',
      'WH-1000XM4',                                        // a bare product name says nothing
      'Download Loader',                                   // 'loa' only counts as a whole word
      'Telefone',                                          // 'fone' only counts as a whole word
    ],
  };

  for (const [kind, labels] of Object.entries(cases)) {
    test(`recognises ${kind} labels`, () => {
      for (const label of labels) assert.equal(classifyOutput(label), kind, `label: ${JSON.stringify(label)}`);
    });
  }

  test('is stable across Unicode normalisation forms', () => {
    for (const label of ['Kopfhörer', 'Écouteurs', 'हेडफ़ोन', 'ヘッドホン', '헤드폰', 'Głośniki']) {
      assert.equal(classifyOutput(label.normalize('NFD')), classifyOutput(label.normalize('NFC')), label);
      assert.notEqual(classifyOutput(label.normalize('NFD')), 'unknown', label);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------------------------

describe('OutputRouter modes', () => {
  test('starts in default: every listener on the context output, both ears, unity gain', () => {
    const { router, where, level } = setup();
    assert.equal(router.mode, 'default');
    assert.equal(router.swap, false);
    for (const side of ['a', 'b', 'main']) {
      assert.equal(where(side), 'both');
      assert.equal(level(side), 1);
    }
  });

  test('node(side) is one stable GainNode per listener and rejects unknown listeners', () => {
    const { router, ctx } = setup();
    const a = router.node('a');
    assert.equal(a.kind, 'gain');
    assert.equal(a.context, ctx);
    assert.equal(router.node('a'), a);
    assert.notEqual(router.node('b'), a);
    assert.notEqual(router.node('main'), router.node('b'));
    for (const bad of ['A', 'left', '', undefined, 'constructor', '__proto__']) {
      assert.throws(() => router.node(/** @type {any} */ (bad)), (err) => err instanceof AppError && err.code === 'invalid-argument');
    }
  });

  test('node(side) stays the same object and is never re-automated through every mode change', async () => {
    const { router } = setup();
    const nodes = ['a', 'b', 'main'].map((side) => router.node(side));
    await router.setMode('split');
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    await router.setMode('default');
    assert.deepEqual(['a', 'b', 'main'].map((side) => router.node(side)), nodes);
    for (const node of nodes) assert.deepEqual(node.gain.calls, [], 'the input gain belongs to the caller');
  });

  test('split: A hard left, B hard right, main centred — in effect before setMode returns', async () => {
    const { router, where, level, open } = setup();
    const pending = router.setMode('split');
    assert.equal(router.mode, 'split', 'applied synchronously');
    assert.equal(where('a'), 'left');
    assert.equal(where('b'), 'right');
    assert.equal(where('main'), 'both');
    for (const side of ['a', 'b', 'main']) assert.equal(level(side), 1);
    assert.equal(open('a')[0].mono, true, 'summed to mono before panning: no stereo residue in the other ear');
    assert.equal(open('b')[0].mono, true);
    assert.deepEqual(await pending, { mode: 'split', requested: 'split', swap: false, sinkA: '', sinkB: '' });
  });

  test('split with swap: A right, B left; toggling swap re-pans in place', async () => {
    const { router, where } = setup();
    const result = await router.setMode('split', { swap: true });
    assert.equal(result.swap, true);
    assert.equal(router.swap, true);
    assert.equal(where('a'), 'right');
    assert.equal(where('b'), 'left');
    assert.equal(where('main'), 'both');

    await router.setMode('split', { swap: false });
    assert.equal(where('a'), 'left');
    assert.equal(where('b'), 'right');
    assert.equal(router.swap, false);
  });

  test('back to default: both ears again; swap is a split-only notion', async () => {
    const { router, where } = setup();
    await router.setMode('split', { swap: true });
    const result = await router.setMode('default', { swap: true });
    assert.deepEqual(result, { mode: 'default', requested: 'default', swap: false, sinkA: '', sinkB: '' });
    for (const side of ['a', 'b', 'main']) assert.equal(where(side), 'both');
  });

  test('rewiring never jumps a parameter: every change is a cancel + setTargetAtTime glide', async () => {
    const { router, ctx } = setup();
    await router.setMode('split'); // builds the split path (new nodes may be initialised while silent)
    const params = ctx.nodes.flatMap((node) => [node.gain, node.pan].filter(Boolean));
    const jumpsBefore = params.map((param) => param.jumps);
    const callsBefore = params.map((param) => param.calls.length);

    ctx.currentTime = 1.5;
    await router.setMode('split', { swap: true });
    ctx.currentTime = 2.5;
    await router.setMode('default');
    ctx.currentTime = 3.5;
    await router.setMode('split');
    router.setVolume('a', 0.4);
    router.mute('b', true);

    assert.deepEqual(params.map((param) => param.jumps), jumpsBefore, 'no hard .value sets on existing nodes');
    let glides = 0;
    params.forEach((param, index) => {
      const calls = param.calls.slice(callsBefore[index]);
      for (let i = 0; i < calls.length; i += 2) {
        assert.equal(calls[i][0], 'cancelScheduledValues');
        assert.equal(calls[i + 1]?.[0], 'setTargetAtTime');
        assert.equal(calls[i][1], calls[i + 1][2], 'cancelled and re-targeted at the same instant');
        assert.ok(calls[i + 1][3] > 0 && calls[i + 1][3] <= 0.03, 'a short, non-zero time constant');
        glides += 1;
      }
    });
    assert.ok(glides >= 10, `expected many glides, saw ${glides}`);
  });

  test('glides are scheduled at the context time of the change', async () => {
    const { router, ctx } = setup();
    ctx.currentTime = 12.25;
    await router.setMode('split');
    const times = ctx.nodes.flatMap((node) => (node.gain ? node.gain.calls : [])).filter((call) => call[0] === 'setTargetAtTime').map((call) => call[2]);
    assert.ok(times.length > 0);
    assert.ok(times.every((time) => time === 12.25));
  });

  test('asking for the mode already in effect changes nothing in the graph', async () => {
    const { router, ctx } = setup();
    await router.setMode('default');
    assert.equal(ctx.nodes.reduce((count, node) => count + (node.gain ? node.gain.calls.length : 0), 0), 0);
  });

  test('an unknown mode rejects with invalid-argument and leaves the routing alone', async () => {
    const { router, where } = setup();
    await router.setMode('split');
    await assert.rejects(router.setMode(/** @type {any} */ ('surround')), (err) => err instanceof AppError && err.code === 'invalid-argument');
    assert.equal(router.mode, 'split');
    assert.equal(where('a'), 'left');
  });

  test('emits a mode event for every change, with the result setMode resolves to', async () => {
    const { router, events } = setup();
    const result = await router.setMode('split', { swap: true });
    await router.setMode('default');
    assert.deepEqual(events[0], result);
    assert.deepEqual(events.map((event) => event.mode), ['split', 'default']);
  });

  test('state() is a plain snapshot', async () => {
    const { router } = setup();
    await router.setMode('split', { swap: true });
    router.setVolume('b', 0.5);
    router.mute('main');
    assert.deepEqual(router.state(), {
      mode: 'split', requested: 'split', swap: true, sinkA: '', sinkB: '', reason: null,
      volume: { a: 1, b: 0.5, main: 1 }, muted: { a: false, b: false, main: true },
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Volume and mute
// ---------------------------------------------------------------------------------------------

describe('OutputRouter volume and mute', () => {
  test('setVolume scales one listener only, in every mode', async () => {
    const { router, level } = setup();
    router.setVolume('a', 0.25);
    assert.equal(level('a'), 0.25);
    assert.equal(level('b'), 1);
    assert.equal(level('main'), 1);
    await router.setMode('split');
    assert.equal(level('a'), 0.25);
    await router.setMode('devices', { sinkA: 'x' });
    assert.equal(level('a'), 0.25);
  });

  test('setVolume clamps to 0..1 and refuses non-numbers', () => {
    const { router, level } = setup();
    router.setVolume('b', 7);
    assert.equal(level('b'), 1);
    router.setVolume('b', -3);
    assert.equal(level('b'), 0);
    for (const bad of [NaN, Infinity, '0.5', undefined, null]) {
      assert.throws(() => router.setVolume('b', /** @type {any} */ (bad)), (err) => err instanceof AppError && err.code === 'invalid-argument');
    }
    assert.throws(() => router.setVolume(/** @type {any} */ ('c'), 1), (err) => err.code === 'invalid-argument');
  });

  test('mute silences without forgetting the volume; unmute restores it', () => {
    const { router, level, where } = setup();
    router.setVolume('a', 0.6);
    router.mute('a', true);
    assert.equal(where('a'), 'silent');
    assert.equal(where('b'), 'both');
    router.setVolume('a', 0.3); // changing volume while muted stays silent
    assert.equal(where('a'), 'silent');
    router.mute('a', false);
    assert.equal(level('a'), 0.3);
    router.mute('a'); // the flag defaults to true
    assert.equal(where('a'), 'silent');
  });
});

// ---------------------------------------------------------------------------------------------
// Capabilities and fallbacks
// ---------------------------------------------------------------------------------------------

describe('OutputRouter capabilities', () => {
  test('a stereo realtime context with sink selection can do everything', () => {
    const { router } = setup();
    assert.deepEqual(router.capabilities(), { split: true, devices: true, reasons: {} });
  });

  test('no StereoPannerNode: split is unavailable and setMode falls back to default, saying why', async () => {
    const { router, where, events } = setup({ ctx: { panner: false } });
    const caps = router.capabilities();
    assert.equal(caps.split, false);
    assert.equal(caps.reasons.split, 'no-stereo-panner');
    assert.equal(caps.reason, 'no-stereo-panner');
    const result = await router.setMode('split');
    assert.deepEqual(result, { mode: 'default', requested: 'split', swap: false, sinkA: '', sinkB: '', reason: 'no-stereo-panner' });
    assert.equal(router.mode, 'default');
    assert.equal(where('a'), 'both');
    assert.equal(events.at(-1).reason, 'no-stereo-panner');
    assert.equal(router.state().reason, 'no-stereo-panner');
  });

  test('a mono output cannot separate two ears', async () => {
    const { router, where } = setup({ ctx: { channels: 1 } });
    assert.equal(router.capabilities().reasons.split, 'mono-output');
    const result = await router.setMode('split', { swap: true });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'mono-output');
    assert.equal(result.swap, false);
    assert.equal(where('b'), 'both');
  });

  test('an unknown channel count is given the benefit of the doubt', () => {
    const { router } = setup({ ctx: { channels: 0 } });
    assert.equal(router.capabilities().split, true);
  });

  test('a context that cannot produce a MediaStream (offline) cannot do devices', async () => {
    const { router, elements } = setup({ ctx: { streams: false } });
    const caps = router.capabilities();
    assert.deepEqual({ split: caps.split, devices: caps.devices, reason: caps.reason }, { split: true, devices: false, reason: 'no-stream-destination' });
    const result = await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    assert.deepEqual(result, { mode: 'default', requested: 'devices', swap: false, sinkA: '', sinkB: '', reason: 'no-stream-destination' });
    assert.equal(elements.length, 0);
  });

  test('without HTMLMediaElement.setSinkId (Node here; Chrome on Android in the field) devices is unavailable', async () => {
    const { router, where } = setup({ elements: false });
    assert.equal(router.capabilities().devices, false);
    assert.equal(router.capabilities().reason, 'no-sink-selection');
    const result = await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'no-sink-selection');
    assert.equal(where('a'), 'both');
  });

  test('`reason` names the devices problem first, `reasons` carries both', () => {
    const { router } = setup({ ctx: { channels: 1, streams: false } });
    assert.deepEqual(router.capabilities(), {
      split: false, devices: false, reason: 'no-stream-destination',
      reasons: { split: 'mono-output', devices: 'no-stream-destination' },
    });
  });

  test('capabilities are read live (an output that turns mono is noticed)', () => {
    const { router, ctx } = setup();
    assert.equal(router.capabilities().split, true);
    ctx.destination.maxChannelCount = 1;
    assert.equal(router.capabilities().split, false);
  });
});

// ---------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------

describe('OutputRouter devices mode', () => {
  test('each side plays through its own hidden element on its own device; main stays on the default output', async () => {
    const { router, elements, where, level } = setup();
    const result = await router.setMode('devices', { sinkA: 'headset-1', sinkB: 'room-speaker' });
    assert.deepEqual(result, { mode: 'devices', requested: 'devices', swap: false, sinkA: 'headset-1', sinkB: 'room-speaker' });
    assert.equal(router.mode, 'devices');
    assert.equal(elements.length, 2);
    assert.deepEqual(elements[0].calls, ['setSinkId:headset-1', 'play'], 'the device is chosen before anything plays');
    assert.deepEqual(elements[1].calls, ['setSinkId:room-speaker', 'play']);
    assert.equal(where('a'), 'device:headset-1');
    assert.equal(where('b'), 'device:room-speaker');
    assert.equal(where('main'), 'both');
    assert.equal(level('a'), 1);
    assert.notEqual(elements[0].srcObject, elements[1].srcObject, 'separate streams: no bleed between the devices');
  });

  test('nothing is audible on a device until it is ready', async () => {
    const wait = deferred();
    const { router, where } = setup({ element: { setSinkId: () => wait.promise } });
    const pending = router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    await flush();
    assert.equal(router.mode, 'default', 'still the old routing while the device opens');
    assert.equal(where('a'), 'both');
    wait.resolve();
    await pending;
    assert.equal(where('a'), 'device:x');
  });

  test("a side without a device of its own stays on the system default — no element for it", async () => {
    const { router, elements, where } = setup();
    const result = await router.setMode('devices', { sinkA: 'headset-1' });
    assert.equal(result.mode, 'devices');
    assert.equal(result.sinkB, '');
    assert.equal(elements.length, 1);
    assert.equal(where('a'), 'device:headset-1');
    assert.equal(where('b'), 'both');
  });

  test("Chrome's 'default' alias and the empty id both mean the system default", async () => {
    const { router, elements, where } = setup();
    const result = await router.setMode('devices', { sinkA: 'default', sinkB: '' });
    assert.deepEqual(result, { mode: 'devices', requested: 'devices', swap: false, sinkA: '', sinkB: '' });
    assert.equal(elements.length, 0);
    assert.equal(where('a'), 'both');
    assert.equal(where('b'), 'both');
  });

  test('swap is ignored outside split', async () => {
    const { router, where } = setup();
    const result = await router.setMode('devices', { sinkA: 'x', sinkB: 'y', swap: true });
    assert.equal(result.swap, false);
    assert.equal(where('a'), 'device:x');
    assert.equal(where('b'), 'device:y');
  });

  for (const [name, reason] of [['NotFoundError', 'sink-not-found'], ['NotAllowedError', 'sink-denied'], ['SecurityError', 'sink-denied'], ['AbortError', 'sink-failed']]) {
    test(`setSinkId rejecting with ${name} falls back to default with reason ${reason}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { router, elements, where, events } = setup({
        element: { setSinkId: (id) => { if (id === 'bad') throw new DOMException('nope', name); } },
      });
      const result = await router.setMode('devices', { sinkA: 'good', sinkB: 'bad' });
      assert.deepEqual(result, { mode: 'default', requested: 'devices', swap: false, sinkA: '', sinkB: '', reason, side: 'b' });
      assert.equal(router.mode, 'default');
      assert.equal(where('a'), 'both', 'A is not left alone on a device: the whole routing falls back');
      assert.equal(where('b'), 'both');
      assert.deepEqual(events.at(-1), result);
      assert.equal(router.state().requested, 'devices');

      t.mock.timers.tick(100);
      assert.ok(elements.every((element) => element.paused && element.srcObject === null), 'opened elements are released');
    });
  }

  test('a non-DOM failure of setSinkId is reported as sink-failed', async () => {
    const { router } = setup({ element: { setSinkId: () => { throw new TypeError('boom'); } } });
    const result = await router.setMode('devices', { sinkA: 'x' });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'sink-failed');
    assert.equal(result.side, 'a');
  });

  test('play() blocked by the autoplay policy falls back with autoplay-blocked', async () => {
    const { router, where } = setup({ element: { play: () => { throw new DOMException('no gesture', 'NotAllowedError'); } } });
    const result = await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'autoplay-blocked');
    assert.equal(result.side, 'a');
    assert.equal(where('a'), 'both');
  });

  test('an element without setSinkId (factory returned an old browser\'s element) falls back with no-sink-selection', async () => {
    const ctx = new FakeContext();
    const router = new OutputRouter(/** @type {any} */ (ctx), /** @type {any} */ ({
      mediaDevices: null,
      createAudioElement: () => ({ srcObject: null, paused: true, pause() {}, play: async () => {} }),
    }));
    const result = await router.setMode('devices', { sinkA: 'x' });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'no-sink-selection');
  });

  test('a device that never answers does not leave setMode pending', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, where } = setup({ element: { setSinkId: () => new Promise(() => {}) } });
    const pending = router.setMode('devices', { sinkA: 'x' });
    await flush();
    t.mock.timers.tick(4000);
    const result = await pending;
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'sink-failed');
    assert.equal(where('a'), 'both');
  });

  test('leaving devices mode fades first, then stops the hidden elements', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, elements, where } = setup();
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    await router.setMode('split');
    assert.equal(where('a'), 'left');
    assert.ok(elements.every((element) => !element.paused), 'still playing while the gate fades out');
    t.mock.timers.tick(79);
    assert.ok(elements.every((element) => !element.paused));
    t.mock.timers.tick(1);
    assert.ok(elements.every((element) => element.paused && element.srcObject === null));
  });

  test('returning to devices before the fade-out ends keeps the elements playing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, elements, where } = setup();
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    await router.setMode('default');
    t.mock.timers.tick(40);
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    t.mock.timers.tick(500);
    assert.equal(elements.length, 2, 'the same elements are reused');
    assert.ok(elements.every((element) => !element.paused));
    assert.deepEqual(elements[0].calls, ['setSinkId:x', 'play', 'play'], 'the device was not re-selected');
    assert.equal(where('a'), 'device:x');
    assert.equal(where('b'), 'device:y');
  });

  test('re-entering devices after the elements were released opens fresh ones', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, elements, where } = setup();
    await router.setMode('devices', { sinkA: 'x' });
    await router.setMode('default');
    t.mock.timers.tick(80);
    await router.setMode('devices', { sinkA: 'x' });
    assert.equal(elements.length, 2);
    assert.equal(elements[0].paused, true);
    assert.equal(where('a'), 'device:x');
  });

  test('changing a device while it is audible: fade out, switch, fade in', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, elements, where } = setup();
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    const pending = router.setMode('devices', { sinkA: 'z', sinkB: 'y' });
    await flush();
    assert.equal(where('a'), 'silent', 'A is faded out before the hardware switch');
    assert.equal(where('b'), 'device:y', 'B keeps playing');
    assert.deepEqual(elements[0].calls, ['setSinkId:x', 'play'], 'the switch waits for the fade');
    t.mock.timers.tick(80);
    const result = await pending;
    assert.equal(result.sinkA, 'z');
    assert.equal(elements.length, 2, 'same element, new device');
    assert.equal(where('a'), 'device:z');
    assert.equal(where('b'), 'device:y');
  });

  test('a later setMode wins over a devices switch still in flight', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const wait = deferred();
    const { router, elements, where, events } = setup({ element: { setSinkId: () => wait.promise } });
    const first = router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    await flush();
    assert.deepEqual(elements.map((element) => element.calls), [['setSinkId:x']], 'the switch is waiting for the device');
    const second = router.setMode('split');
    wait.resolve();
    assert.deepEqual(await first, { mode: 'split', requested: 'devices', swap: false, sinkA: '', sinkB: '', superseded: true });
    assert.equal((await second).mode, 'split');
    assert.equal(router.mode, 'split');
    assert.equal(where('a'), 'left');
    assert.equal(where('b'), 'right');
    assert.deepEqual(events.map((event) => event.mode), ['split'], 'the abandoned switch announces nothing');
    assert.equal(elements.length, 1, "it gave up before opening B's device");
    assert.deepEqual(elements[0].calls, ['setSinkId:x'], 'and never started playing');
    t.mock.timers.tick(100);
    assert.ok(elements[0].paused && elements[0].srcObject === null, 'what it had opened is released');
  });

  test('a switch superseded before it started opens nothing at all', async () => {
    const { router, elements, events } = setup();
    const first = router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    const second = router.setMode('default');
    assert.equal((await first).superseded, true);
    assert.equal((await second).mode, 'default');
    assert.equal(elements.length, 0);
    assert.deepEqual(events.map((event) => event.mode), ['default']);
  });

  test('a failure in an abandoned switch does not disturb the routing that replaced it', async () => {
    const wait = deferred();
    const { router, elements, where } = setup({ element: { setSinkId: () => wait.promise } });
    const first = router.setMode('devices', { sinkA: 'x' });
    await flush();
    assert.deepEqual(elements[0].calls, ['setSinkId:x']);
    await router.setMode('split', { swap: true });
    wait.reject(notFound());
    const result = await first;
    assert.equal(result.superseded, true);
    assert.equal(result.reason, undefined);
    assert.equal(router.mode, 'split');
    assert.equal(where('a'), 'right');
  });

  test('two devices switches in a row never overlap on an element: the last one decides the device', async () => {
    const waits = { x: deferred(), z: deferred() };
    const { router, elements, where } = setup({ element: { setSinkId: (id) => waits[id].promise } });
    const first = router.setMode('devices', { sinkA: 'x' });
    await flush();
    const second = router.setMode('devices', { sinkA: 'z' });
    await flush();
    assert.deepEqual(elements[0].calls, ['setSinkId:x'], 'the second switch waits for the first to let go of the element');
    waits.z.resolve(); // even if the later device would answer first…
    waits.x.resolve();
    assert.equal((await first).superseded, true);
    const result = await second;
    assert.equal(result.mode, 'devices');
    assert.equal(result.sinkA, 'z');
    assert.deepEqual(elements[0].calls, ['setSinkId:x', 'setSinkId:z', 'play']);
    assert.equal(elements.length, 1);
    assert.equal(where('a'), 'device:z');
  });
});

// ---------------------------------------------------------------------------------------------
// Devices come and go
// ---------------------------------------------------------------------------------------------

describe('OutputRouter and devicechange', () => {
  const speakers = output('default', 'Default - Speakers (Realtek(R) Audio)', 'g1');
  const realSpeakers = output('spk', 'Speakers (Realtek(R) Audio)', 'g1');
  const headset = output('hs', 'Headphones (WH-1000XM4 Stereo)', 'g2');
  const second = output('hs2', 'Headset (Jabra Evolve 65)', 'g3');

  test('a device that disappears sends both sides back to the default output, and returns when it is back', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, mediaDevices, where, events, elements } = setup({ devices: [speakers, realSpeakers, headset, second] });
    await router.setMode('devices', { sinkA: 'hs', sinkB: 'hs2' });
    assert.equal(where('a'), 'device:hs');

    await mediaDevices.change([speakers, realSpeakers, second]); // A's headset is unplugged
    assert.equal(router.mode, 'default');
    assert.equal(where('a'), 'both');
    assert.equal(where('b'), 'both');
    assert.deepEqual(events.at(-1), { mode: 'default', requested: 'devices', swap: false, sinkA: '', sinkB: '', reason: 'sink-lost', side: 'a' });
    t.mock.timers.tick(100);
    assert.ok(elements.every((element) => element.paused), 'the orphaned elements are stopped');

    await mediaDevices.change([speakers, realSpeakers, second]); // some unrelated change: still missing
    assert.equal(router.mode, 'default');

    await mediaDevices.change([speakers, realSpeakers, headset, second]); // plugged back in
    assert.equal(router.mode, 'devices');
    assert.equal(where('a'), 'device:hs');
    assert.equal(where('b'), 'device:hs2');
    assert.deepEqual(events.at(-1), { mode: 'devices', requested: 'devices', swap: false, sinkA: 'hs', sinkB: 'hs2' });
  });

  test('a choice the user made after the loss is not overridden when the device returns', async () => {
    const { router, mediaDevices, where } = setup({ devices: [speakers, headset] });
    await router.setMode('devices', { sinkA: 'hs' });
    await mediaDevices.change([speakers]);
    assert.equal(router.mode, 'default');
    await router.setMode('split');
    await mediaDevices.change([speakers, headset]);
    assert.equal(router.mode, 'split');
    assert.equal(where('a'), 'left');
  });

  test('a device that was not connected when devices was asked for is picked up when it appears', async () => {
    let connected = false;
    let attempts = 0;
    const { router, mediaDevices, where, events } = setup({
      devices: [speakers, realSpeakers],
      element: { setSinkId: () => { attempts += 1; if (!connected) throw notFound(); } },
    });
    const result = await router.setMode('devices', { sinkA: 'hs' });
    assert.equal(result.mode, 'default');
    assert.equal(result.reason, 'sink-not-found');

    await mediaDevices.change([speakers, realSpeakers, second]); // something was plugged in, but not A's headset
    assert.equal(router.mode, 'default');
    assert.equal(attempts, 1, 'no attempt while the device is still missing');

    connected = true;
    await mediaDevices.change([speakers, realSpeakers, second, headset]);
    assert.equal(router.mode, 'devices');
    assert.equal(where('a'), 'device:hs');
    assert.equal(where('b'), 'both');
    assert.deepEqual(events.map((event) => [event.mode, event.reason]), [['default', 'sink-not-found'], ['devices', undefined]]);
  });

  test('a fallback that a new device cannot cure is not retried on devicechange', async () => {
    let attempts = 0;
    const { router, mediaDevices, events } = setup({
      devices: [speakers, headset],
      element: { setSinkId: () => { attempts += 1; throw new DOMException('no permission', 'NotAllowedError'); } },
    });
    const result = await router.setMode('devices', { sinkA: 'hs' });
    assert.equal(result.reason, 'sink-denied');
    await mediaDevices.change([speakers, headset, second]);
    assert.equal(router.mode, 'default');
    assert.equal(attempts, 1);
    assert.equal(events.length, 1);
  });

  test('a device list without ids (permission not granted) proves nothing: the routing is kept', async () => {
    const { router, mediaDevices, where } = setup({ devices: [speakers, headset] });
    await router.setMode('devices', { sinkA: 'hs' });
    await mediaDevices.change([output('', ''), input('', '')]);
    assert.equal(router.mode, 'devices');
    assert.equal(where('a'), 'device:hs');
  });

  test('unrelated changes do not touch default or split routing', async () => {
    const { router, mediaDevices, events } = setup({ devices: [speakers] });
    await router.setMode('split');
    await mediaDevices.change([speakers, headset]);
    assert.equal(router.mode, 'split');
    assert.equal(events.length, 1);
  });

  test("emits 'outputs' with the new list and the headphones guess", async () => {
    const { router, mediaDevices } = setup({ devices: [speakers, realSpeakers] });
    const seen = [];
    router.on('outputs', (payload) => seen.push(payload));
    await mediaDevices.change([output('default', 'Default - Headphones (WH-1000XM4 Stereo)', 'g2'), realSpeakers, headset]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headphones, true);
    assert.deepEqual(seen[0].outputs.map((device) => device.deviceId), ['default', 'spk', 'hs']);
    assert.equal(router.headphonesLikely(), true);
  });

  test('an enumeration that fails during devicechange is swallowed', async () => {
    const { router, mediaDevices } = setup({ devices: [speakers] });
    mediaDevices.enumerateDevices = async () => { throw new DOMException('blocked', 'NotAllowedError'); };
    await mediaDevices.change([]);
    assert.equal(router.mode, 'default');
    assert.deepEqual(await router.listOutputs(), []);
  });
});

// ---------------------------------------------------------------------------------------------
// retry
// ---------------------------------------------------------------------------------------------

describe('OutputRouter.retry', () => {
  test('after autoplay-blocked: retrying from a user gesture gets the devices', async () => {
    let gesture = false;
    const { router, where } = setup({ element: { play: () => { if (!gesture) throw new DOMException('no gesture', 'NotAllowedError'); } } });
    const blocked = await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    assert.equal(blocked.reason, 'autoplay-blocked');
    gesture = true;
    const result = await router.retry();
    assert.deepEqual(result, { mode: 'devices', requested: 'devices', swap: false, sinkA: 'x', sinkB: 'y' });
    assert.equal(where('a'), 'device:x');
    assert.equal(where('b'), 'device:y');
  });

  test('after sink-denied: retrying once permission exists gets the devices', async () => {
    let permitted = false;
    const { router } = setup({ element: { setSinkId: () => { if (!permitted) throw new DOMException('no permission', 'NotAllowedError'); } } });
    assert.equal((await router.setMode('devices', { sinkA: 'x' })).reason, 'sink-denied');
    assert.equal((await router.retry()).reason, 'sink-denied', 'still refused: still on default, still saying why');
    permitted = true;
    assert.equal((await router.retry()).mode, 'devices');
  });

  test('restores split with its swap once the output can do it', async () => {
    const { router, ctx, where } = setup({ ctx: { channels: 1 } });
    assert.equal((await router.setMode('split', { swap: true })).reason, 'mono-output');
    ctx.destination.maxChannelCount = 2; // the output became stereo (Bluetooth left the hands-free profile)
    const result = await router.retry();
    assert.deepEqual(result, { mode: 'split', requested: 'split', swap: true, sinkA: '', sinkB: '' });
    assert.equal(where('a'), 'right');
  });

  test('with nothing to retry: reports the routing in effect, touches nothing, announces nothing', async () => {
    const { router, ctx, events } = setup();
    assert.deepEqual(await router.retry(), { mode: 'default', requested: 'default', swap: false, sinkA: '', sinkB: '' });
    await router.setMode('split', { swap: true });
    const calls = () => ctx.nodes.reduce((count, node) => count + (node.gain?.calls.length ?? 0) + (node.pan?.calls.length ?? 0), 0);
    const before = calls();
    assert.deepEqual(await router.retry(), { mode: 'split', requested: 'split', swap: true, sinkA: '', sinkB: '' });
    assert.equal(calls(), before);
    assert.equal(events.length, 1);
  });

  test('after dispose: harmless', async () => {
    const { router } = setup({ ctx: { channels: 1 } });
    await router.setMode('split');
    router.dispose();
    assert.equal((await router.retry()).reason, 'disposed');
  });
});

// ---------------------------------------------------------------------------------------------
// listOutputs / headphonesLikely
// ---------------------------------------------------------------------------------------------

describe('OutputRouter.listOutputs', () => {
  test('lists audio outputs only, classified, with the default marked and the communications alias dropped', async () => {
    const { router } = setup({
      devices: [
        input('default', 'Default - Microphone (Realtek)', 'g1'),
        output('default', 'Default - Speakers (Realtek(R) Audio)', 'g1'),
        output('communications', 'Communications - Headset Earphone (Jabra)', 'g3'),
        output('spk', 'Speakers (Realtek(R) Audio)', 'g1'),
        output('hs', 'Headphones (WH-1000XM4 Stereo)', 'g2'),
        output('hdmi', 'DELL U2720Q (HDMI)', 'g4'),
        output('odd', 'Digital Output (S/PDIF)', 'g5'),
        { kind: 'videoinput', deviceId: 'cam', label: 'FaceTime HD Camera', groupId: 'g9' },
      ],
    });
    assert.deepEqual(await router.listOutputs(), [
      { deviceId: 'default', label: 'Default - Speakers (Realtek(R) Audio)', kind: 'speaker', isDefault: true, groupId: 'g1' },
      { deviceId: 'spk', label: 'Speakers (Realtek(R) Audio)', kind: 'speaker', isDefault: false, groupId: 'g1' },
      { deviceId: 'hs', label: 'Headphones (WH-1000XM4 Stereo)', kind: 'headphones', isDefault: false, groupId: 'g2' },
      { deviceId: 'hdmi', label: 'DELL U2720Q (HDMI)', kind: 'speaker', isDefault: false, groupId: 'g4' },
      { deviceId: 'odd', label: 'Digital Output (S/PDIF)', kind: 'unknown', isDefault: false, groupId: 'g5' },
    ]);
  });

  test('without a default alias the first output is the system default (Firefox, Safari)', async () => {
    const { router } = setup({ devices: [output('a1', 'AirPods Pro'), output('a2', 'MacBook Pro Speakers')] });
    assert.deepEqual((await router.listOutputs()).map((device) => device.isDefault), [true, false]);
  });

  test('before permission: one entry with empty id and label, kind unknown', async () => {
    const { router } = setup({ devices: [input('', ''), output('', '')] });
    assert.deepEqual(await router.listOutputs(), [{ deviceId: '', label: '', kind: 'unknown', isDefault: true, groupId: '' }]);
  });

  test('no mediaDevices (insecure context, Node): an empty list, no throw', async () => {
    const { router } = setup({ devices: null });
    assert.deepEqual(await router.listOutputs(), []);
    assert.equal(router.headphonesLikely(), null);
  });
});

describe('OutputRouter.headphonesLikely', () => {
  const guess = async (devices, prepare) => {
    const { router } = setup({ devices });
    if (prepare) await prepare(router);
    await router.listOutputs();
    return router.headphonesLikely();
  };

  test('null until the outputs have been listed', () => {
    const { router } = setup({ devices: [output('default', 'Default - Headphones (AirPods)')] });
    assert.equal(router.headphonesLikely(), null);
  });

  test('true when the default output is headphones', async () => {
    assert.equal(await guess([output('default', 'Default - Headphones (WH-1000XM4 Stereo)'), output('spk', 'Speakers (Realtek)'), output('hs', 'Headphones (WH-1000XM4 Stereo)')]), true);
    assert.equal(await guess([output('a1', 'AirPods Pro'), output('a2', 'MacBook Pro Speakers')]), true);
  });

  test('false when the default output is a loudspeaker, even with headphones connected', async () => {
    assert.equal(await guess([output('default', 'Default - Speakers (Realtek)'), output('spk', 'Speakers (Realtek)'), output('hs', 'Headphones (WH-1000XM4 Stereo)')]), false);
  });

  test('null when labels are missing or say nothing', async () => {
    assert.equal(await guess([output('', '')]), null);
    assert.equal(await guess([]), null);
    assert.equal(await guess([output('default', 'Default - Digital Output (S/PDIF)'), output('x', 'Digital Output (S/PDIF)'), output('y', 'Line Out')]), null);
  });

  test('an uninformative default alias with a single real output takes that output\'s kind (Linux, Raspberry Pi)', async () => {
    assert.equal(await guess([output('default', 'Default'), output('jack', 'bcm2835 Headphones')]), true);
    assert.equal(await guess([output('default', 'Default'), output('card', 'Built-in Audio Analog Stereo')]), false);
    assert.equal(await guess([output('default', 'Default'), output('jack', 'bcm2835 Headphones'), output('hdmi', 'vc4-hdmi-0')]), null);
  });

  test('Chrome on Android lists no real outputs: a connected headset shows among the microphones', async () => {
    const phone = [input('default', 'Default'), input('1', 'Speakerphone'), input('2', 'Headset earpiece')];
    assert.equal(await guess([...phone, output('default', 'Default')]), null, 'the phone alone: unknown, not "headphones"');
    assert.equal(await guess([...phone, input('3', 'Bluetooth headset'), output('default', 'Default')]), true);
    assert.equal(await guess([...phone, input('3', 'Wired headset')]), true, 'even with no output entry at all');
  });

  test('a headset microphone does not outvote labelled outputs on desktop', async () => {
    assert.equal(await guess([input('m', 'Headset Microphone (Jabra)'), output('default', 'Default - Digital Output'), output('x', 'Digital Output'), output('y', 'Line Out')]), null);
    assert.equal(await guess([input('m', 'Headset Microphone (Jabra)'), output('default', 'Default - Speakers (Realtek)'), output('x', 'Speakers (Realtek)')]), false);
  });

  test('in devices mode both devices in use must be headphones', async () => {
    const devices = [output('default', 'Default - Speakers (Realtek)'), output('spk', 'Speakers (Realtek)'), output('hs', 'Headphones (WH-1000XM4)'), output('hs2', 'Headset (Jabra)'), output('odd', 'Line Out')];
    assert.equal(await guess(devices, (router) => router.setMode('devices', { sinkA: 'hs', sinkB: 'hs2' })), true);
    assert.equal(await guess(devices, (router) => router.setMode('devices', { sinkA: 'hs', sinkB: 'spk' })), false);
    assert.equal(await guess(devices, (router) => router.setMode('devices', { sinkA: 'hs' })), false, 'B is on the default speakers');
    assert.equal(await guess(devices, (router) => router.setMode('devices', { sinkA: 'hs', sinkB: 'odd' })), null);
    assert.equal(await guess(devices, (router) => router.setMode('devices', { sinkA: 'hs', sinkB: 'gone' })), null);
  });

  test("a context playing on a chosen sink (AudioContext.sinkId) is judged by that device", async () => {
    const devices = [output('default', 'Default - Speakers (Realtek)'), output('spk', 'Speakers (Realtek)'), output('hs', 'Headphones (WH-1000XM4)')];
    const { router, ctx } = setup({ devices });
    await router.listOutputs();
    assert.equal(router.headphonesLikely(), false);
    ctx.sinkId = 'hs';
    assert.equal(router.headphonesLikely(), true);
    ctx.sinkId = { type: 'none' }; // an AudioSinkInfo: not a device
    assert.equal(router.headphonesLikely(), false);
  });
});

// ---------------------------------------------------------------------------------------------
// dispose
// ---------------------------------------------------------------------------------------------

describe('OutputRouter.dispose', () => {
  test('disconnects the graph, stops elements and streams, and stops listening for devices', async () => {
    const { router, ctx, elements, mediaDevices, where, events } = setup();
    await router.setMode('split');
    await router.setMode('devices', { sinkA: 'x', sinkB: 'y' });
    const taps = ctx.nodes.filter((node) => node.kind === 'tap');
    assert.equal(mediaDevices.listeners.size, 1);

    router.dispose();
    for (const side of ['a', 'b', 'main']) assert.equal(where(side), 'silent');
    assert.ok(ctx.nodes.every((node) => node.outputs.size === 0), 'every node is disconnected');
    assert.ok(elements.every((element) => element.paused && element.srcObject === null));
    assert.ok(taps.every((tap) => tap.stream.getTracks().every((track) => track.readyState === 'ended')));
    assert.equal(mediaDevices.listeners.size, 0);

    const announced = events.length;
    router.dispose(); // idempotent
    const result = await router.setMode('split');
    assert.deepEqual(result, { mode: 'devices', requested: 'split', swap: false, sinkA: 'x', sinkB: 'y', reason: 'disposed' });
    router.setVolume('a', 0.5);
    router.mute('b');
    assert.equal(router.node('a').kind, 'gain', 'late callers still get a node; it just leads nowhere');
    assert.equal(where('a'), 'silent');
    assert.equal(events.length, announced, 'no events after dispose');
  });

  test('a devices switch in flight is abandoned', async () => {
    const wait = deferred();
    const { router, elements } = setup({ element: { setSinkId: () => wait.promise } });
    const pending = router.setMode('devices', { sinkA: 'x' });
    await flush();
    assert.equal(elements.length, 1);
    router.dispose();
    assert.equal(elements[0].srcObject, null, 'released at once');
    wait.resolve();
    const result = await pending;
    assert.equal(result.superseded, true);
    assert.deepEqual(elements[0].calls, ['setSinkId:x', 'pause'], 'never played');
  });

  test('a pending release timer is cancelled', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, elements } = setup();
    await router.setMode('devices', { sinkA: 'x' });
    await router.setMode('default');
    router.dispose();
    const calls = elements[0].calls.length;
    t.mock.timers.tick(500);
    assert.equal(elements[0].calls.length, calls, 'nothing touches the element after dispose');
  });
});

// ---------------------------------------------------------------------------------------------
// playTone
// ---------------------------------------------------------------------------------------------

describe('playTone', () => {
  const oscillators = (ctx) => ctx.nodes.filter((node) => node.kind === 'oscillator');

  test('plays a faded sine into the chosen listener and resolves when it ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, ctx } = setup();
    await router.setMode('split');
    ctx.currentTime = 3;
    let done = false;
    const pending = playTone(router, 'b', { freq: 784, ms: 450 }).then(() => { done = true; });

    const [oscillator] = oscillators(ctx);
    assert.equal(oscillator.type, 'sine');
    assert.equal(oscillator.frequency.value, 784);
    assert.ok(oscillator.started >= 3 && oscillator.started < 3.2, 'starts now (a short lead is allowed)');
    assert.ok(Math.abs(oscillator.stopped - oscillator.started - 0.45) < 1e-9, 'lasts 450 ms');

    const [envelope] = [...oscillator.outputs];
    assert.equal(envelope.kind, 'gain');
    assert.deepEqual([...envelope.outputs], [router.node('b')], 'into B — the router decides which ear that is');
    assert.equal(envelope.gain.value, 0, 'silent until the fade-in');
    const [first, attack, hold, release] = envelope.gain.calls.filter((call) => call[0] !== 'value');
    assert.deepEqual(first.slice(0, 2), ['setValueAtTime', 0]);
    assert.equal(attack[0], 'linearRampToValueAtTime');
    assert.ok(attack[1] > 0 && attack[1] <= 1);
    assert.ok(attack[2] > oscillator.started && attack[2] - oscillator.started <= 0.05, 'a short fade-in');
    assert.deepEqual(hold.slice(0, 2), ['setValueAtTime', attack[1]]);
    assert.deepEqual(release.slice(0, 2), ['linearRampToValueAtTime', 0]);
    assert.ok(Math.abs(release[2] - oscillator.stopped) < 1e-9, 'fades to zero exactly when it stops');
    assert.ok(hold[2] > attack[2] && hold[2] < release[2]);

    await flush();
    assert.equal(done, false, 'still playing');
    oscillator.onended();
    await pending;
    assert.equal(envelope.outputs.size, 0, 'cleaned up');
    assert.equal(oscillator.outputs.size, 0);
  });

  test('tones for A then B can be awaited in sequence', async () => {
    const { router, ctx } = setup();
    const order = [];
    const sequence = (async () => {
      await playTone(router, 'a', { freq: 523, ms: 100 });
      order.push('a done');
      await playTone(router, 'b', { freq: 784, ms: 100 });
      order.push('b done');
    })();
    await flush();
    assert.equal(oscillators(ctx).length, 1, 'B has not started while A plays');
    oscillators(ctx)[0].onended();
    await flush();
    assert.equal(oscillators(ctx).length, 2);
    oscillators(ctx)[1].onended();
    await sequence;
    assert.deepEqual(order, ['a done', 'b done']);
  });

  test('defaults and clamps: a sane tone whatever the caller passes', () => {
    const { router, ctx } = setup();
    playTone(router, 'main');
    playTone(router, 'main', { freq: 1e9, ms: -5, gain: 40 });
    playTone(router, 'main', { freq: NaN, ms: Infinity, gain: /** @type {any} */ ('loud') });
    const [plain, wild, junk] = oscillators(ctx);
    const peak = (oscillator) => [...oscillator.outputs][0].gain.calls.find((call) => call[0] === 'linearRampToValueAtTime')[1];
    assert.equal(plain.frequency.value, 660);
    assert.ok(Math.abs(plain.stopped - plain.started - 0.4) < 1e-9);
    assert.equal(peak(plain), 0.25);
    assert.ok(wild.frequency.value <= ctx.sampleRate / 2, 'never above Nyquist');
    assert.ok(wild.stopped - wild.started >= 0.04 - 1e-9, 'never shorter than its own fades');
    assert.equal(peak(wild), 1);
    assert.equal(junk.frequency.value, 660);
    assert.ok(Math.abs(junk.stopped - junk.started - 0.4) < 1e-9);
    assert.equal(peak(junk), 0.25);
    for (const oscillator of oscillators(ctx)) oscillator.onended(); // settle the pending promises
  });

  test('an unknown listener throws before anything is created', () => {
    const { router, ctx } = setup();
    assert.throws(() => playTone(router, /** @type {any} */ ('c')), (err) => err instanceof AppError && err.code === 'invalid-argument');
    assert.equal(oscillators(ctx).length, 0);
  });

  test('a suspended live context is resumed; one that never runs still lets the caller go', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { router, ctx } = setup();
    ctx.state = 'suspended';
    let done = false;
    const pending = playTone(router, 'a', { ms: 200 }).then(() => { done = true; });
    assert.equal(ctx.resumed, true);
    await flush();
    assert.equal(done, false);
    t.mock.timers.tick(5000);
    await pending;
    const [oscillator] = oscillators(ctx);
    assert.equal(oscillator.outputs.size, 0, 'disconnected: it will not beep later, out of the blue');
  });

  test('an offline context (not started yet) is not "resumed"', () => {
    const { router, ctx } = setup();
    ctx.state = 'suspended';
    ctx.startRendering = () => {};
    playTone(router, 'a', { ms: 100 });
    assert.equal(ctx.resumed, undefined);
    oscillators(ctx)[0].onended();
  });
});
