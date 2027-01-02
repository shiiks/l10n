/**
 * Output routing — where each translated voice is heard.
 *
 * Every voice the app produces is played into `router.node(side)`, where `side` names the LISTENER the audio is meant
 * for: 'a' (the device owner), 'b' (the other person) or 'main' (everyone: a one-listener session, original audio,
 * cues). The router decides where that listener's audio physically goes:
 *
 *   default   everything to the context's output, both ears
 *   split     two people share ONE pair of earbuds: what A should hear is panned hard left, what B should hear hard
 *             right, 'main' stays centred; `swap` exchanges the ears
 *   devices   A and B each get their own output device (my headset + the room speaker, two headsets, …)
 *
 * Per listener:
 *
 *   node(side) ─▶ level ─┬─▶ direct ─────────────────────────────▶ ctx.destination
 *    (stable)   (volume, ├─▶ split (sums to mono) ─▶ StereoPanner ▶ ctx.destination
 *                 mute)  └─▶ device ─▶ MediaStreamDestination ───▶ hidden <audio>.setSinkId(deviceId)
 *
 * `direct`, `split` and `device` are gates. One is open at a time and every change is a short gain glide, so changing
 * the routing in the middle of a sentence does not click.
 *
 * Only audio that passes through a Web Audio graph can be routed. `speechSynthesis` has no sink and no node: the
 * browser's own voices always play on the system output, in both ears.
 *
 * Importable under Node (nothing touches `window` at import time); tests pass a fake context and platform hooks.
 */
import { Emitter } from '../core/bus.js';
import { AppError, clamp, sleep, withTimeout } from '../core/util.js';

/**
 * @typedef {'a'|'b'|'main'} RouterSide   the listener a sound is meant for
 * @typedef {'default'|'split'|'devices'} RouterMode
 * @typedef {'headphones'|'speaker'|'unknown'} OutputKind
 */

/**
 * Why a mode is unavailable, or why the router fell back to 'default'. Machine codes — the UI localises them.
 * After sink-lost and sink-not-found the router takes up the wanted routing by itself once the device shows up.
 *
 *   no-stereo-panner       the browser has no StereoPannerNode
 *   mono-output            the output has a single channel, so there are no two ears to separate
 *   no-stream-destination  this context cannot feed a media element (an OfflineAudioContext)
 *   no-sink-selection      the browser cannot choose an output device per element (Chrome on Android, older Safari)
 *   sink-denied            permission or policy refused the device (`speaker-selection`, no microphone grant yet)
 *   sink-not-found         the device id is not known to the browser (not connected, or the id is stale)
 *   sink-failed            the device could not be opened for any other reason, or did not answer in time
 *   autoplay-blocked       the element may not start without a user gesture; call retry() from one
 *   sink-lost              a device in use was disconnected
 *   disposed               the router was disposed
 *
 * @typedef {'no-stereo-panner'|'mono-output'|'no-stream-destination'|'no-sink-selection'|'sink-denied'|'sink-not-found'|'sink-failed'|'autoplay-blocked'|'sink-lost'|'disposed'} RouterReason
 */

/**
 * @typedef {Object} OutputDevice
 * @property {string} deviceId    pass as sinkA/sinkB; '' while the browser withholds ids (no permission yet)
 * @property {string} label       as the operating system names it; '' before microphone permission
 * @property {OutputKind} kind    guessed from the label, see classifyOutput()
 * @property {boolean} isDefault  the system default output
 * @property {string} groupId     shared by the output and the microphone of one physical device (a headset)
 *
 * @typedef {Object} RouterCapabilities
 * @property {boolean} split      two listeners can be separated left/right on this output
 * @property {boolean} devices    each listener can be sent to a different output device
 * @property {RouterReason} [reason]   why a mode is unavailable (`devices` first: it is the one most often missing)
 * @property {{split?: RouterReason, devices?: RouterReason}} reasons   the same, per mode
 *
 * @typedef {Object} RouteResult
 * @property {RouterMode} mode        the mode now in effect
 * @property {RouterMode} requested   the mode that was asked for
 * @property {boolean} swap           split only: A is on the right, B on the left
 * @property {string} sinkA           devices only: A's output device ('' = the system default)
 * @property {string} sinkB           devices only: B's output device
 * @property {RouterReason} [reason]  present when `mode` is not `requested`: why the router fell back to 'default'
 * @property {'a'|'b'} [side]         whose device could not be used
 * @property {boolean} [superseded]   a later setMode() took over before this one finished; `mode` is what is in effect
 *
 * @typedef {Object} RouterEnv        platform hooks; the defaults wrap the browser, tests inject fakes
 * @property {Pick<MediaDevices, 'enumerateDevices'|'addEventListener'|'removeEventListener'>|null} [mediaDevices]
 * @property {() => HTMLAudioElement} [createAudioElement]
 */

/**
 * The nodes that carry one listener's audio.
 * @typedef {Object} Lane
 * @property {GainNode} input                       what node(side) hands out; the router never automates it
 * @property {GainNode} level                       volume × mute
 * @property {GainNode} direct                      gate → ctx.destination
 * @property {GainNode|null} split                  gate (sums its input to mono) → panner; created on first use
 * @property {StereoPannerNode|null} panner
 * @property {GainNode|null} device                 gate → tap; created on first use
 * @property {MediaStreamAudioDestinationNode|null} tap
 * @property {HTMLAudioElement|null} element        plays `tap.stream` on the chosen device
 * @property {'direct'|'split'|'device'|null} path  the gate that is open (null: silent while a device is switched)
 * @property {string} sink                          the device this lane plays on in 'devices' mode, '' = system default
 * @property {number} volume
 * @property {boolean} muted
 *
 * What the last setMode() call asked for.
 * @typedef {{mode: RouterMode, swap: boolean, sinkA: string, sinkB: string}} Wanted
 */

const MODES = ['default', 'split', 'devices'];
/** The two lanes that modes move around; 'main' always plays straight to the context's output. */
const PEOPLE = /** @type {const} */ (['a', 'b']);

/** Time constant (s) of every gain and pan glide: 95 % of the move is done after 3τ ≈ 25 ms. */
const GLIDE_TAU = 0.008;
/** After this long (ms) a closed gate is silent (e⁻¹⁰, −87 dB): what it fed can be stopped or pointed elsewhere. */
const SETTLE_MS = 80;
/** A device that has not opened after this long (ms) is treated as failed rather than leaving setMode() pending. */
const OPEN_TIMEOUT_MS = 4000;

/** Chrome lists aliases next to the real devices; `setSinkId('')` and `'default'` both mean "follow the system". */
const DEFAULT_ID = 'default';
const COMMUNICATIONS_ID = 'communications';

/** A fallback for one of these reasons is undone by the router itself when the missing device shows up. */
const ABSENT = new Set(['sink-lost', 'sink-not-found']);

/**
 * @param {any} err  what setSinkId() rejected with
 * @returns {RouterReason}
 */
function sinkFailure(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'sink-denied';
    case 'NotFoundError':
      return 'sink-not-found';
    default:
      return 'sink-failed';
  }
}

/**
 * Move an AudioParam to `value` without a step: an exponential approach that starts from wherever the parameter is
 * at `now`, so it is continuous even when it interrupts an earlier glide.
 * @param {AudioParam} param @param {number} value @param {number} now
 */
function glide(param, value, now) {
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, GLIDE_TAU);
}

/** @param {unknown} id @returns {string} the device id to open, '' for the system default */
const sinkOf = (id) => (typeof id === 'string' && id !== DEFAULT_ID ? id : '');

/** @param {Lane} lane */
function releaseElement(lane) {
  const element = lane.element;
  if (!element) return;
  lane.element = null;
  try {
    element.pause();
    element.srcObject = null;
  } catch { /* the element is already gone */ }
}

export class OutputRouter extends Emitter {
  /**
   * Events: 'mode' (RouteResult) whenever the routing in effect changes, including fallbacks the router decides on
   * its own; 'outputs' ({outputs: OutputDevice[], headphones: boolean|null}) when devices are plugged in or removed.
   *
   * @param {BaseAudioContext} ctx  the context every voice is rendered in. The router does not own it. An
   *   OfflineAudioContext works (tests render through one); it supports 'default' and 'split'.
   * @param {RouterEnv} [env]
   */
  constructor(ctx, env = {}) {
    super();
    this._ctx = ctx;
    this._env = env;
    this._mediaDevices = env.mediaDevices !== undefined ? env.mediaDevices : globalThis.navigator?.mediaDevices ?? null;
    /** @type {Record<RouterSide, Lane>} */
    this._lanes = { a: this._createLane(), b: this._createLane(), main: this._createLane() };
    /** @type {RouterMode} */
    this._mode = 'default';
    this._swap = false;
    /** @type {RouterReason|null} why the mode in effect is not the one asked for */
    this._reason = null;
    /** @type {Wanted} */
    this._wanted = { mode: 'default', swap: false, sinkA: '', sinkB: '' };
    /** Bumped by every routing change; asynchronous work that belongs to an older generation is abandoned. */
    this._gen = 0;
    /** @type {ReturnType<typeof setTimeout>|null} */
    this._releaseTimer = null;
    /** @type {Promise<unknown>} device switches run one after another, see _openSinks() */
    this._sinkQueue = Promise.resolve();
    /** @type {MediaDeviceInfo[]|null} the last enumerateDevices() answer, for headphonesLikely() */
    this._seen = null;
    this._disposed = false;
    this._onDeviceChange = () => { this._devicesChanged().catch(() => { /* enumeration failed: keep the routing */ }); };
    this._mediaDevices?.addEventListener?.('devicechange', this._onDeviceChange);
  }

  /** The AudioContext this router lives in. */
  get context() { return this._ctx; }

  /** @returns {RouterMode} the mode in effect — 'default' after a fallback, whatever was asked for */
  get mode() { return this._mode; }

  /** True while 'split' has A on the right and B on the left. */
  get swap() { return this._swap; }

  /**
   * The input for audio meant for one listener: what person A should HEAR goes into node('a') — in a conversation
   * that is the translation of what B said. A session with a single listener plays into node('main'), which no mode
   * pans or diverts.
   *
   * The same GainNode for the router's whole life: connect sources to it (and disconnect them again), but never
   * call disconnect() on the node itself.
   * @param {RouterSide} side
   * @returns {GainNode}
   */
  node(side) {
    return this._lane(side).input;
  }

  /**
   * Choose where A and B hear their audio. 'default' and 'split' are in effect when this returns; 'devices' waits
   * for the browser to open the devices. What the platform cannot do is not an error: the router falls back to
   * 'default' and the result says why.
   *
   * @param {RouterMode} mode
   * @param {{sinkA?: string, sinkB?: string, swap?: boolean}} [opts]  `sinkA`/`sinkB`: device ids from listOutputs()
   *   for 'devices' ('' or absent = the system default); `swap`: exchange the ears in 'split'
   * @returns {Promise<RouteResult>}
   */
  async setMode(mode, opts = {}) {
    if (!MODES.includes(mode)) throw new AppError('invalid-argument', `unknown routing mode: ${String(mode)}`);
    /** @type {Wanted} */
    const want = { mode, swap: mode === 'split' && Boolean(opts.swap), sinkA: sinkOf(opts.sinkA), sinkB: sinkOf(opts.sinkB) };
    if (this._disposed) return this._result(want, { reason: 'disposed' });

    const gen = ++this._gen;
    this._wanted = want;
    const unavailable = this.capabilities().reasons;
    if (mode === 'split' && unavailable.split) return this._settle('default', want, { reason: unavailable.split });
    if (mode === 'devices') {
      if (unavailable.devices) return this._settle('default', want, { reason: unavailable.devices });
      const failure = await this._openSinks(want, gen);
      if (gen !== this._gen) return this._result(want, { superseded: true });
      if (failure) return this._settle('default', want, failure);
    }
    return this._settle(mode, want);
  }

  /**
   * Ask again for the routing the last setMode() wanted, when the router had to fall back from it. Worth calling
   * when the cause may be gone: from a user gesture after 'autoplay-blocked', after the microphone was granted for
   * 'sink-denied'. (A device that was missing is picked up without this, as soon as it appears.)
   * @returns {Promise<RouteResult>} the routing in effect — unchanged when there was nothing to retry
   */
  async retry() {
    const want = this._wanted;
    if (this._disposed) return this._result(want, { reason: 'disposed' });
    return this._mode === want.mode ? this._result(want) : this.setMode(want.mode, want);
  }

  /**
   * How loud one listener hears their audio.
   * @param {RouterSide} side
   * @param {number} value  linear gain from 0 (silent) to 1 (as produced); values outside are clamped
   */
  setVolume(side, value) {
    const lane = this._lane(side);
    if (!Number.isFinite(value)) throw new AppError('invalid-argument', `volume must be a number from 0 to 1, got ${String(value)}`);
    lane.volume = clamp(value, 0, 1);
    this._applyLevel(lane);
  }

  /**
   * Silence one listener's audio without forgetting their volume.
   * @param {RouterSide} side
   * @param {boolean} [muted]
   */
  mute(side, muted = true) {
    const lane = this._lane(side);
    lane.muted = Boolean(muted);
    this._applyLevel(lane);
  }

  /** A plain snapshot of the routing, for settings screens and diagnostics. */
  state() {
    const { a, b, main } = this._lanes;
    return {
      mode: this._mode,
      requested: this._wanted.mode,
      swap: this._swap,
      sinkA: a.sink,
      sinkB: b.sink,
      reason: this._reason,
      volume: { a: a.volume, b: b.volume, main: main.volume },
      muted: { a: a.muted, b: b.muted, main: main.muted },
    };
  }

  /**
   * What this browser, this context and the current output can do. Cheap; ask again after an 'outputs' event.
   * @returns {RouterCapabilities}
   */
  capabilities() {
    const ctx = /** @type {AudioContext} */ (this._ctx);
    /** @type {{split?: RouterReason, devices?: RouterReason}} */
    const reasons = {};
    const channels = ctx.destination.maxChannelCount;
    if (typeof ctx.createStereoPanner !== 'function') reasons.split = 'no-stereo-panner';
    else if (channels > 0 && channels < 2) reasons.split = 'mono-output';
    if (typeof ctx.createMediaStreamDestination !== 'function') reasons.devices = 'no-stream-destination';
    else if (!this._canSelectSink()) reasons.devices = 'no-sink-selection';
    const reason = reasons.devices || reasons.split;
    return { split: !reasons.split, devices: !reasons.devices, ...(reason ? { reason } : {}), reasons };
  }

  /**
   * The audio outputs the browser lets the page see. Never prompts. Before microphone permission most browsers
   * answer with a single entry whose id and label are empty; list again once permission has been granted.
   * Chrome's "communications" alias is left out (it duplicates a real device).
   * @returns {Promise<OutputDevice[]>}
   */
  async listOutputs() {
    const devices = this._mediaDevices;
    /** @type {MediaDeviceInfo[]} */
    let seen = [];
    if (devices && typeof devices.enumerateDevices === 'function') {
      try { seen = await devices.enumerateDevices(); } catch { /* blocked by policy: nothing to list */ }
    }
    this._seen = seen;
    return describeOutputs(seen);
  }

  /**
   * Does the audio for A and B come out of headphones — so the microphone will not hear it?
   * Judged from the device labels of the last listOutputs() (refreshed on every 'outputs' event):
   * true = every output in use looks like headphones, false = one of them looks like a loudspeaker,
   * null = not known (never listed, no permission to read labels, or labels that say nothing).
   * A guess: treat null like false when deciding whether the microphone may stay open while the app speaks.
   * @returns {boolean|null}
   */
  headphonesLikely() {
    const seen = this._seen;
    if (!seen) return null;
    const outputs = describeOutputs(seen);
    const ownSink = /** @type {{sinkId?: unknown}} */ (this._ctx).sinkId;
    const contextSink = sinkOf(ownSink);
    const sinks = new Set(PEOPLE.map((side) => this._lanes[side].sink || contextSink));
    const kinds = [...sinks].map((sink) => kindOfSink(sink, outputs, seen));
    if (kinds.includes('speaker')) return false;
    return kinds.every((kind) => kind === 'headphones') ? true : null;
  }

  /** Silence and dismantle the graph. The AudioContext belongs to the caller and is left open. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._gen += 1;
    clearTimeout(this._releaseTimer);
    this._mediaDevices?.removeEventListener?.('devicechange', this._onDeviceChange);
    for (const lane of Object.values(this._lanes)) {
      releaseElement(lane);
      for (const node of [lane.input, lane.level, lane.direct, lane.split, lane.panner, lane.device, lane.tap]) {
        try { node?.disconnect(); } catch { /* never connected */ }
      }
      lane.tap?.stream.getTracks().forEach((track) => track.stop());
    }
    this.removeAll();
  }

  // ---------------------------------------------------------------------------------------------
  // Graph
  // ---------------------------------------------------------------------------------------------

  /** @param {RouterSide} side @returns {Lane} */
  _lane(side) {
    if (!Object.hasOwn(this._lanes, side)) throw new AppError('invalid-argument', `unknown listener: ${String(side)}`);
    return this._lanes[side];
  }

  /** @returns {Lane} a lane in the 'default' state: straight to the context's output */
  _createLane() {
    const ctx = this._ctx;
    const input = ctx.createGain();
    const level = ctx.createGain();
    const direct = ctx.createGain();
    input.connect(level);
    level.connect(direct);
    direct.connect(ctx.destination);
    return { input, level, direct, split: null, panner: null, device: null, tap: null, element: null, path: 'direct', sink: '', volume: 1, muted: false };
  }

  /** @param {Lane} lane */
  _applyLevel(lane) {
    if (this._disposed) return;
    glide(lane.level.gain, lane.muted ? 0 : lane.volume, this._ctx.currentTime);
  }

  /**
   * Open one gate of a lane and close the others (`null` closes them all).
   * @param {Lane} lane @param {Lane['path']} path
   */
  _open(lane, path) {
    if (lane.path === path) return;
    const now = this._ctx.currentTime;
    glide(lane.direct.gain, path === 'direct' ? 1 : 0, now);
    if (lane.split) glide(lane.split.gain, path === 'split' ? 1 : 0, now);
    if (lane.device) glide(lane.device.gain, path === 'device' ? 1 : 0, now);
    lane.path = path;
  }

  /**
   * Put a lane's split path in one ear (−1 left, +1 right), building the path the first time.
   * @param {Lane} lane @param {-1|1} pan
   */
  _pan(lane, pan) {
    const ctx = this._ctx;
    if (lane.panner) {
      glide(lane.panner.pan, pan, ctx.currentTime);
      return;
    }
    const gate = ctx.createGain();
    gate.gain.value = 0;
    // Sum to one channel before panning: a stereo voice must not leave half of itself in the other person's ear.
    gate.channelCount = 1;
    gate.channelCountMode = 'explicit';
    gate.channelInterpretation = 'speakers';
    const panner = ctx.createStereoPanner();
    panner.pan.value = pan;
    lane.level.connect(gate);
    gate.connect(panner);
    panner.connect(ctx.destination);
    lane.split = gate;
    lane.panner = panner;
  }

  /**
   * Make `mode` the routing in effect: open the matching gate of each lane, remember why when it is not what was
   * asked for, let go of device outputs that fell out of use, and tell listeners.
   * @param {RouterMode} mode
   * @param {Wanted} want
   * @param {{reason?: RouterReason, side?: 'a'|'b'}} [why]
   * @returns {RouteResult}
   */
  _settle(mode, want, why = {}) {
    const swap = mode === 'split' && want.swap;
    for (const side of PEOPLE) {
      const lane = this._lanes[side];
      const sink = mode === 'devices' ? (side === 'a' ? want.sinkA : want.sinkB) : '';
      if (mode === 'split') this._pan(lane, (side === 'a') === swap ? 1 : -1);
      this._open(lane, mode === 'split' ? 'split' : sink ? 'device' : 'direct');
      lane.sink = sink;
    }
    this._mode = mode;
    this._swap = swap;
    this._reason = why.reason ?? null;
    this._releaseUnusedSinks();
    const result = this._result(want, why);
    this.emit('mode', result);
    return result;
  }

  /**
   * @param {Wanted} want
   * @param {Partial<RouteResult>} [extra]
   * @returns {RouteResult}
   */
  _result(want, extra = {}) {
    return { mode: this._mode, requested: want.mode, swap: this._swap, sinkA: this._lanes.a.sink, sinkB: this._lanes.b.sink, ...extra };
  }

  // ---------------------------------------------------------------------------------------------
  // Output devices
  // ---------------------------------------------------------------------------------------------

  _canSelectSink() {
    if (this._env.createAudioElement) return true;
    return typeof document !== 'undefined' && typeof HTMLMediaElement !== 'undefined'
      && typeof HTMLMediaElement.prototype.setSinkId === 'function';
  }

  /**
   * Point each side's hidden <audio> element at its device and start it. The gates stay closed until every device is
   * ready, so nothing is heard on a device that was not asked for.
   *
   * Switches are queued: two setSinkId() calls in flight on one element may finish in either order, so a switch
   * starts only when the one before it has finished (or noticed that it was superseded and given up).
   * @param {Wanted} want
   * @param {number} gen
   * @returns {Promise<{reason: RouterReason, side: 'a'|'b'}|null>} null when every device is ready; never rejects
   */
  _openSinks(want, gen) {
    const run = async () => {
      for (const side of PEOPLE) {
        const sink = side === 'a' ? want.sinkA : want.sinkB;
        if (!sink) continue;
        if (gen !== this._gen) return null;
        try {
          await this._openSink(this._lanes[side], sink, gen);
        } catch (err) {
          return { reason: err instanceof AppError ? /** @type {RouterReason} */ (err.code) : 'sink-failed', side };
        }
      }
      return null;
    };
    const turn = this._sinkQueue.then(run);
    this._sinkQueue = turn;
    return turn;
  }

  /**
   * @param {Lane} lane
   * @param {string} sink
   * @param {number} gen
   * @returns {Promise<void>} rejects with an AppError whose code is a RouterReason
   */
  async _openSink(lane, sink, gen) {
    const ctx = /** @type {AudioContext} */ (this._ctx);
    if (!lane.tap) {
      const gate = ctx.createGain();
      gate.gain.value = 0;
      const tap = ctx.createMediaStreamDestination();
      lane.level.connect(gate);
      gate.connect(tap);
      lane.device = gate;
      lane.tap = tap;
    }
    if (lane.path === 'device' && lane.sink !== sink) {
      // This lane is audible on another device and the hardware switch is a hard cut: fade out first.
      this._open(lane, null);
      await sleep(SETTLE_MS);
      if (gen !== this._gen) return;
    }
    const element = lane.element || (lane.element = this._env.createAudioElement ? this._env.createAudioElement() : document.createElement('audio'));
    if (typeof element.setSinkId !== 'function') throw new AppError('no-sink-selection');
    if (element.srcObject !== lane.tap.stream) element.srcObject = lane.tap.stream;
    if (element.sinkId !== sink) {
      await withTimeout(element.setSinkId(sink), OPEN_TIMEOUT_MS).catch((err) => {
        throw new AppError(sinkFailure(err), err?.message);
      });
      if (gen !== this._gen) return;
    }
    await withTimeout(Promise.resolve(element.play()), OPEN_TIMEOUT_MS).catch((err) => {
      throw new AppError(err?.name === 'NotAllowedError' ? 'autoplay-blocked' : 'sink-failed', err?.message);
    });
  }

  /** Stop the hidden <audio> elements no lane plays through any more — once their gates have faded out. */
  _releaseUnusedSinks() {
    clearTimeout(this._releaseTimer);
    const idle = PEOPLE.map((side) => this._lanes[side]).filter((lane) => lane.element && lane.path !== 'device');
    if (!idle.length) return;
    const gen = this._gen;
    this._releaseTimer = setTimeout(() => {
      if (gen !== this._gen) return; // the routing changed again; that change owns the elements now
      idle.forEach(releaseElement);
    }, SETTLE_MS);
  }

  /**
   * 'devicechange': refresh what is known about the outputs. A media element whose device disappears keeps
   * "playing" into nothing, so a lost device sends both lanes back to the default output — and the routing that was
   * asked for is taken up (again) when the missing device shows up.
   */
  async _devicesChanged() {
    const outputs = await this.listOutputs();
    if (this._disposed) return;
    this.emit('outputs', { outputs, headphones: this.headphonesLikely() });

    const known = new Set(outputs.map((output) => output.deviceId).filter(Boolean));
    if (!known.size) return; // the browser is not showing device ids: nothing can be concluded
    const present = (/** @type {string} */ sink) => !sink || known.has(sink);
    const want = this._wanted;
    if (this._mode === 'devices') {
      const lost = PEOPLE.find((side) => !present(this._lanes[side].sink));
      if (!lost) return;
      this._gen += 1;
      this._settle('default', want, { reason: 'sink-lost', side: lost });
    } else if (want.mode === 'devices' && ABSENT.has(this._reason) && present(want.sinkA) && present(want.sinkB)) {
      await this.retry();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Device labels
// ---------------------------------------------------------------------------------------------

/**
 * Device labels come from the operating system, in the operating system's language — not the app's. These are the
 * words systems use for "worn on the ear" and "plays into the room": lower case, single spaces between words; a
 * space at either end anchors a short word at a word boundary. Stems are deliberate ('słuchawk' finds 'Słuchawki').
 */
const WORN = table([
  'headphone', 'headset', 'earbud', 'earphone', 'earpod', 'airpods', 'buds', 'hands free', 'handsfree',
  'kopfhörer', 'ohrhörer',                                                    // de
  'casque', 'écouteur', 'ecouteur', 'oreillette',                             // fr
  'auricular', 'audífono', 'audifono',                                        // es (and pt 'auriculares')
  'cuffie', 'auricolar',                                                      // it
  'de ouvido', ' fone ', ' fones ', 'auscultador',                            // pt
  'koptelefoon', 'hoofdtelefoon', 'oortje',                                   // nl
  'hörlur', 'hodetelefon', 'hodesett', 'hovedtelefon', 'øretelefon', 'kuulok', // sv, nb, da, fi
  'słuchawk', 'sluchátk', 'náhlavní', 'slúchadl',                             // pl, cs, sk
  'fejhallgató', 'fülhallgató', 'căști', 'căşti',                             // hu, ro
  'kulaklık', 'kulaklik',                                                     // tr
  'наушник', 'гарнитур', 'головной телефон', 'головные телефоны',             // ru
  'навушник', 'гарнітур', 'слушалк',                                          // uk, bg
  'ακουστικ',                                                                 // el
  'אוזני',                                                                    // he
  'سماعات الرأس', 'سماعة الرأس', 'سماعات رأس', 'سماعة رأس', 'سماعات الأذن', 'سماعة الأذن', // ar
  'هدفون', 'هدست', 'هندزفری',                                                 // fa
  'हेडफ़ोन', 'हेडफोन', 'हेडसेट', 'ईयरफ़ोन', 'ईयरफोन', 'ईयरबड', 'इयरफ़ोन', 'इयरफोन', 'इयरबड', // hi, mr
  'হেডফোন', 'হেডসেট', 'ইয়ারফোন',                                              // bn
  'ヘッドホン', 'ヘッドフォン', 'ヘッドセット', 'イヤホン', 'イヤフォン',             // ja
  '耳机', '耳機', '耳麦', '耳麥', '耳塞',                                       // zh
  '헤드폰', '헤드셋', '이어폰', '이어버드',                                      // ko
  'หูฟัง', 'tai nghe',                                                        // th, vi
]);

const LOUD = table([
  'speaker',
  'lautsprecher',                                                             // de
  'haut parleur', 'hautparleur', 'enceinte',                                  // fr
  'altavo', 'parlante', 'bocina', 'altoparlant',                              // es ('altavoz', 'altavoces'), it
  'alto falante', 'altofalante', 'altifalante',                               // pt
  'luidspreker',                                                              // nl
  'högtalare', 'høyttaler', 'højttaler', 'kaiutin', 'kaiuttim',               // sv, nb, da, fi
  'głośnik', 'reproduktor', 'hangszóró', 'difuzo',                            // pl, cs/sk, hu, ro ('difuzor', 'difuzoare')
  'hoparlör', 'hoparlor',                                                     // tr
  'динамик', 'колонк', 'громкоговорител',                                     // ru
  'динамік', 'гучномов', 'високоговорител',                                   // uk, bg
  'ηχεί', 'ηχει',                                                             // el
  'רמקול',                                                                    // he
  'مكبر', 'بلندگو',                                                           // ar, fa
  'स्पीकर', 'স্পিকার',                                                          // hi/mr, bn
  'スピーカ', '扬声器', '揚聲器', '喇叭', '音箱', '스피커',                       // ja, zh, ko
  'ลำโพง', ' loa ', 'pengeras suara', 'pembesar suara',                       // th, vi, id, ms
]);

/** "Headset earpiece" is Android's name for the phone's own receiver: neither headphones nor a loudspeaker. */
const NEITHER = table(['earpiece']);
/** Weaker evidence, used only when no word above matched: how the device is attached. */
const WORN_HINTS = table(['bluetooth']);
const LOUD_HINTS = table(['built in', 'builtin', 'internal', 'hdmi', 'displayport', 'display port']);

/** @param {string[]} entries */
function table(entries) {
  return entries.map((entry) => entry.normalize('NFKC'));
}

/**
 * A label without case, width or punctuation differences, padded so ' word ' entries can match whole words.
 * @param {unknown} label
 */
function foldLabel(label) {
  const text = String(label ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  return text ? ` ${text} ` : '';
}

/** @param {string} text @param {string[]} entries */
const includesAny = (text, entries) => entries.some((entry) => text.includes(entry));

/**
 * Guess from its label whether an audio device is worn on the ear or plays into the room. Labels are written by the
 * operating system in its own language, so the common desktop and phone languages are recognised, not only English.
 *
 *   'Headphones (WH-1000XM4 Stereo)', 'AirPods Pro', 'Kopfhörer (Realtek)', 'ヘッドホン'   → 'headphones'
 *   'MacBook Pro Speakers (Built-in)', 'Lautsprecher (Realtek)', 'スピーカー', 'LG TV (HDMI)' → 'speaker'
 *   'Speakers/Headphones (Realtek)' (one jack, either may be plugged in), 'Digital Output', '' → 'unknown'
 *
 * A bare "(Bluetooth)" counts as headphones — a Bluetooth loudspeaker that does not say "speaker" is misread.
 * @param {string|null|undefined} label
 * @returns {OutputKind}
 */
export function classifyOutput(label) {
  const text = foldLabel(label);
  if (!text || includesAny(text, NEITHER)) return 'unknown';
  const worn = includesAny(text, WORN);
  const loud = includesAny(text, LOUD);
  if (worn !== loud) return worn ? 'headphones' : 'speaker';
  if (worn) return 'unknown';
  if (includesAny(text, WORN_HINTS)) return 'headphones';
  if (includesAny(text, LOUD_HINTS)) return 'speaker';
  return 'unknown';
}

/**
 * @param {MediaDeviceInfo[]} devices
 * @returns {OutputDevice[]}
 */
function describeOutputs(devices) {
  const outputs = devices.filter((device) => device.kind === 'audiooutput' && device.deviceId !== COMMUNICATIONS_ID);
  // Chrome lists a 'default' alias; everywhere else the specification puts the system default first.
  const defaultIndex = Math.max(0, outputs.findIndex((device) => device.deviceId === DEFAULT_ID));
  return outputs.map((device, index) => ({
    deviceId: device.deviceId,
    label: device.label || '',
    kind: classifyOutput(device.label),
    isDefault: index === defaultIndex,
    groupId: device.groupId || '',
  }));
}

/**
 * What kind of device a sink is ('' = the system default).
 * @param {string} sink
 * @param {OutputDevice[]} outputs
 * @param {MediaDeviceInfo[]} devices
 * @returns {OutputKind}
 */
function kindOfSink(sink, outputs, devices) {
  if (sink) return outputs.find((output) => output.deviceId === sink)?.kind ?? 'unknown';
  const fallback = outputs.find((output) => output.isDefault);
  if (fallback && fallback.kind !== 'unknown') return fallback.kind;
  // The default entry says nothing ("Default" on Linux and Android). With one real output, that is the default…
  const real = outputs.filter((output) => output.label && output.deviceId && output.deviceId !== DEFAULT_ID);
  if (real.length === 1) return real[0].kind;
  // …and where outputs are not listed at all (Chrome on Android), a connected headset shows among the microphones
  // ("Bluetooth headset", "Wired headset") and the system plays through it.
  const headset = !real.length && devices.some((device) => device.kind === 'audioinput' && classifyOutput(device.label) === 'headphones');
  return headset ? 'headphones' : 'unknown';
}

// ---------------------------------------------------------------------------------------------
// Test tone
// ---------------------------------------------------------------------------------------------

/** Scheduling ahead by this much (s) keeps the fade-in intact on outputs with large buffers (Bluetooth, Android). */
const TONE_LEAD = 0.05;

/** @param {unknown} value @param {number} fallback */
const finite = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/**
 * Play a short test tone to one listener — the settings screen uses it so each person can check their ear
 * ("left ear — you", "right ear — them"). Fades in and out, so it does not click.
 * @param {OutputRouter} router
 * @param {RouterSide} side
 * @param {{freq?: number, ms?: number, gain?: number}} [opts]  pitch in Hz (660), length in ms (400), peak level 0..1 (0.25)
 * @returns {Promise<void>} resolves when the tone is over (also when the context never got to play it)
 */
export function playTone(router, side, opts = {}) {
  const ctx = router.context;
  const target = router.node(side);
  const freq = clamp(finite(opts.freq, 660), 40, Math.min(12000, ctx.sampleRate / 2));
  const seconds = clamp(finite(opts.ms, 400), 40, 10000) / 1000;
  const peak = clamp(finite(opts.gain, 0.25), 0, 1);
  const attack = Math.min(0.012, seconds / 4);
  const release = Math.min(0.05, seconds / 2);

  // A context created before any user gesture is suspended; the tap that asked for the tone may start it.
  const live = /** @type {AudioContext} */ (ctx);
  if (live.state === 'suspended' && typeof live.resume === 'function' && !('startRendering' in live)) {
    live.resume().catch(() => { /* still no gesture: the timer below ends the wait */ });
  }

  const start = ctx.currentTime + TONE_LEAD;
  const end = start + seconds;
  const oscillator = ctx.createOscillator();
  const envelope = ctx.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = freq;
  envelope.gain.value = 0;
  envelope.gain.setValueAtTime(0, start);
  envelope.gain.linearRampToValueAtTime(peak, start + attack);
  envelope.gain.setValueAtTime(peak, end - release);
  envelope.gain.linearRampToValueAtTime(0, end);
  oscillator.connect(envelope);
  envelope.connect(target);
  oscillator.start(start);
  oscillator.stop(end);

  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      oscillator.onended = null;
      try {
        oscillator.disconnect();
        envelope.disconnect();
      } catch { /* the context was closed */ }
      resolve();
    };
    // A context that never runs must not leave the caller waiting — and must not beep later, out of the blue.
    const timer = setTimeout(done, (TONE_LEAD + seconds) * 1000 + 1500);
    oscillator.onended = done;
  });
}
