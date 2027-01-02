/**
 * Audio capture — any Web Audio source (a <video>/<audio> element, a shared tab, a microphone stream) becomes 16 kHz
 * mono PCM, delivered two ways at once:
 *
 *   onSamples(batch, {t0, t1})   every 100 ms batch as it is captured (streaming engines: Gemini Live, the box)
 *   onChunk(chunk, {t0, t1})     whole utterances, cut at pauses by an energy VAD (chunk engines: Whisper, Bhashini…)
 *
 * plus `onLevel(rms)` for meters. Times are milliseconds of captured audio since the session was opened, counted in
 * samples — not wall-clock time — so they stay exact when the main thread is busy and batches arrive in bursts.
 *
 *   source ─┬─▶ AudioWorklet 'pcm-capture' (mono, 16 kHz, 100 ms batches) ─▶ main thread ─┬─▶ onSamples
 *           │                                                                            ├─▶ onLevel (≤ 15/s)
 *           └─▶ monitor gain ─▶ destination   (media elements only: the original sound)   └─▶ SpeechChunker ─▶ onChunk
 *
 * The chunker and the WAV/base64 helpers are pure and run under Node; everything else needs a browser.
 */
import { AppError, clamp } from '../core/util.js';

/** Sample rate of everything this module hands out. */
export const SAMPLE_RATE = 16000;
/** Samples per batch posted by the worklet (100 ms). */
export const BATCH_SAMPLES = 1600;
/**
 * getUserMedia constraints that suit speech capture; pass to `navigator.mediaDevices.getUserMedia`.
 * Echo cancellation asks for 'all' (Chrome 141+: also removes sound the system itself plays, such as the app's own
 * browser voice on a loudspeaker); browsers that only know the boolean form read the string as `true`.
 * @type {MediaStreamConstraints}
 */
export const MIC_CONSTRAINTS = Object.freeze({
  audio: Object.freeze({
    echoCancellation: /** @type {any} */ (Object.freeze({ ideal: 'all' })),
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  }),
});

const WORKLET_URL = new URL('./worklets/pcm-worklet.js', import.meta.url);
/** A flush() never waits longer than this for the worklet's acknowledgement. */
const FLUSH_TIMEOUT_MS = 250;
/** Minimum spacing of onLevel calls: at most ~15 per second. */
const LEVEL_INTERVAL_MS = 66;
/** A chunk shorter than this is noise (a click, a cough), not an utterance. */
const MIN_CHUNK_SEC = 0.3;
/** When speech runs into `maxSec`, the cut is placed at the quietest batch of this many trailing seconds. */
const CUT_WINDOW_SEC = 2;
/** How many (audio time → media time) marks an element session keeps: 40 s, several chunks' worth. */
const MAX_MARKS = 400;

// ---------------------------------------------------------------------------------------------
// Shared context and worklet
// ---------------------------------------------------------------------------------------------

/** @type {AudioContext|null} */
let sharedContext = null;

/**
 * The app's one AudioContext (capture, playback and routing share it so their nodes can be connected).
 * Created on first use; browsers start it suspended until a user gesture, so call `resume()` from one.
 * @returns {AudioContext}
 */
export function getAudioContext() {
  if (sharedContext && sharedContext.state !== 'closed') return sharedContext;
  const Ctor = globalThis.AudioContext || /** @type {any} */ (globalThis).webkitAudioContext;
  if (!Ctor) throw new AppError('not-supported', 'Web Audio is not available', { feature: 'audio-context' });
  sharedContext = new Ctor();
  return sharedContext;
}

/** @type {WeakMap<BaseAudioContext, Promise<void>>} */
const workletLoads = new WeakMap();

/**
 * Load the capture worklet into `ctx` (once per context; concurrent callers share the load).
 * @param {BaseAudioContext} ctx
 * @returns {Promise<void>}
 */
export function ensureWorklet(ctx) {
  let ready = workletLoads.get(ctx);
  if (!ready) {
    if (!ctx.audioWorklet) {
      // AudioWorklet only exists in secure contexts (https, localhost).
      return Promise.reject(new AppError('not-supported', 'AudioWorklet is not available', { feature: 'audio-worklet' }));
    }
    ready = ctx.audioWorklet.addModule(WORKLET_URL.href).catch((err) => {
      workletLoads.delete(ctx); // allow a retry
      throw new AppError('capture-failed', `capture worklet did not load: ${err?.message || err}`, { stage: 'worklet' });
    });
    workletLoads.set(ctx, ready);
  }
  return ready;
}

// ---------------------------------------------------------------------------------------------
// Chunker: 16 kHz PCM in → utterance-sized chunks out, cut at pauses (energy VAD)
// ---------------------------------------------------------------------------------------------

/** Root mean square of a block of samples (0 for an empty block). @param {Float32Array} samples */
export function rmsOf(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/**
 * @typedef {Object} ChunkTimes
 * @property {number} t0   ms of captured audio before the chunk's first sample, since the session (or chunker) started
 * @property {number} t1   ms of captured audio up to the chunk's last sample; t1 − t0 is the chunk's duration
 * @property {{t0: number, t1: number}} [media]  element sessions only: the same two instants on the media element's
 *                         own timeline (ms of `currentTime`), which is what subtitles of a file must be timed against
 *
 * @typedef {Object} ChunkerOptions
 * @property {(chunk: Float32Array, times: ChunkTimes) => void} onChunk
 * @property {(rms: number) => void} [onLevel]   every pushed batch, not throttled
 * @property {number} [minSec=1]         a pause only ends a chunk that is at least this long
 * @property {number} [maxSec=8]         continuous speech is cut at this length
 * @property {number} [silenceMs=600]    how long a pause must last to end a chunk
 * @property {number} [threshold=0.012]  RMS below this is silence
 * @property {number} [sampleRate=16000]
 */

export class SpeechChunker {
  /** @param {ChunkerOptions} opts */
  constructor({ onChunk, onLevel, minSec = 1.0, maxSec = 8, silenceMs = 600, threshold = 0.012, sampleRate = SAMPLE_RATE }) {
    this.onChunk = onChunk;
    this.onLevel = onLevel;
    this.minSec = minSec;
    this.maxSec = maxSec;
    this.silenceMs = silenceMs;
    this.threshold = threshold;
    this.sampleRate = sampleRate;
    /** Samples seen since the start, pushed or skipped: the clock behind t0/t1. */
    this.position = 0;
    this.reset();
  }

  /** Discard the audio collected so far. The clock keeps running. */
  reset() {
    /** @type {Float32Array[]} */
    this.parts = [];
    /** @type {number[]} RMS of each part */
    this.levels = [];
    this.length = 0;
    this.silentSamples = 0;
    this.hasSpeech = false;
    /** Clock position of the first sample in `parts`. */
    this.startPos = this.position;
  }

  /**
   * Advance the clock over audio that is not analysed (capture was muted). Audio collected so far is discarded,
   * because a chunk must be one continuous stretch of sound.
   * @param {number} sampleCount
   */
  skip(sampleCount) {
    this.position += sampleCount;
    this.reset();
  }

  /**
   * @param {Float32Array} samples  the next batch (any length; the capture worklet sends 100 ms)
   * @param {number} [rms]          its RMS when the caller has already computed it
   */
  push(samples, rms = rmsOf(samples)) {
    const at = this.position;
    this.position += samples.length;
    if (this.onLevel) this.onLevel(rms);
    this.#accept(samples, rms, at);
  }

  /**
   * Emit what has been collected as a chunk now (end of input, a manual cut). Nothing is emitted when there was no
   * speech or less than 0.3 s of audio.
   * @returns {boolean} whether a chunk was emitted
   */
  flush() {
    if (!this.hasSpeech || this.length < this.sampleRate * MIN_CHUNK_SEC) { this.reset(); return false; }
    const parts = this.parts;
    const start = this.startPos;
    const length = this.length;
    this.reset();
    this.#emit(parts, length, start);
    return true;
  }

  /** @param {Float32Array} samples @param {number} rms @param {number} at  clock position of the batch's first sample */
  #accept(samples, rms, at) {
    if (rms < this.threshold) {
      this.silentSamples += samples.length;
    } else {
      this.silentSamples = 0;
      this.hasSpeech = true;
    }

    // Leading silence is not accumulated (it would only delay the first chunk); the latest quiet batch is kept as
    // pre-roll so that a soft word onset is not clipped.
    if (!this.hasSpeech) {
      this.parts = [samples];
      this.levels = [rms];
      this.length = samples.length;
      this.startPos = at;
      return;
    }

    this.parts.push(samples);
    this.levels.push(rms);
    this.length += samples.length;

    const seconds = this.length / this.sampleRate;
    const pauseReached = this.silentSamples >= (this.silenceMs / 1000) * this.sampleRate;
    if (seconds >= this.minSec && pauseReached) this.flush();
    else if (seconds >= this.maxSec) this.#cut();
  }

  /**
   * Speech ran into `maxSec` without a pause. Cutting right here would usually split a word, so the cut goes after
   * the quietest batch of the last two seconds (the nearest thing to a gap between words) and the audio after it
   * starts the next chunk.
   */
  #cut() {
    const parts = this.parts;
    const levels = this.levels;
    const start = this.startPos;
    const floor = this.minSec * this.sampleRate;            // the emitted chunk keeps at least minSec
    const window = CUT_WINDOW_SEC * this.sampleRate;

    let cut = parts.length - 1;       // index of the last part that stays in this chunk
    let kept = this.length;           // samples in parts[0..cut]
    let quietest = levels[cut];
    let before = this.length;         // samples in parts[0..i]
    for (let i = parts.length - 1; i > 0; i--) {
      if (this.length - before >= window || before < floor) break;
      if (levels[i] < quietest) { quietest = levels[i]; cut = i; kept = before; }
      before -= parts[i].length;
    }

    const rest = parts.slice(cut + 1);
    const restLevels = levels.slice(cut + 1);
    this.reset();
    this.startPos = start + kept;
    this.#emit(parts.slice(0, cut + 1), kept, start);

    let at = start + kept;
    for (let i = 0; i < rest.length; i++) {
      this.#accept(rest[i], restLevels[i], at);
      at += rest[i].length;
    }
  }

  /** @param {Float32Array[]} parts @param {number} length @param {number} start */
  #emit(parts, length, start) {
    const chunk = new Float32Array(length);
    let offset = 0;
    for (const part of parts) { chunk.set(part, offset); offset += part.length; }
    const toMs = 1000 / this.sampleRate;
    this.onChunk(chunk, { t0: Math.round(start * toMs), t1: Math.round((start + length) * toMs) });
  }
}

// ---------------------------------------------------------------------------------------------
// Sessions: source node → worklet → onSamples / onLevel / chunker
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} CaptureOptions
 * @property {(chunk: Float32Array, times: ChunkTimes) => void} [onChunk]   utterances cut at pauses (chunk engines)
 * @property {(samples: Float32Array, times: {t0: number, t1: number}) => void} [onSamples]  every 100 ms batch (streaming engines)
 * @property {(rms: number) => void} [onLevel]   input level, at most ~15 times a second; 0 once when capture is muted
 * @property {number} [minSec]  @property {number} [maxSec]  @property {number} [silenceMs]  @property {number} [threshold]
 *                                      chunker tuning, see ChunkerOptions
 * @property {AudioContext} [context]   defaults to getAudioContext()
 * @property {AudioNode} [destination]  element sessions: where the original sound plays (default: the context's output),
 *                                      e.g. the output router's 'main' node
 * @property {number} [originalVolume=1]  element sessions: initial volume of the original sound, 0..1
 *
 * @typedef {Object} CaptureSession
 * @property {AudioContext} context
 * @property {SpeechChunker|null} chunker        present when `onChunk` was given
 * @property {number} elapsedMs                  ms of audio captured since the session opened (muted audio included)
 * @property {boolean} muted
 * @property {() => Promise<void>} resume        resume the audio context (call from a user gesture)
 * @property {(volume: number) => void} setOriginalVolume   element sessions; no-op for streams
 * @property {(muted: boolean) => void} setMuted  drop captured audio (while the app itself is speaking); muting also
 *                                               discards the utterance being collected
 * @property {() => Promise<void>} flush         deliver everything captured so far: the worklet's partial batch, then
 *                                               the chunker's pending utterance. Resolves when both have been handed over.
 * @property {() => void} close                  emit the pending utterance and disconnect. For the last < 100 ms of a
 *                                               file, `await flush()` first.
 */

/**
 * @param {AudioContext} ctx
 * @param {AudioNode} source
 * @param {CaptureOptions} opts
 * @param {{mediaTime?: () => number, monitor?: GainNode|null, release?: () => void}} extra
 * @returns {Promise<CaptureSession>}
 */
async function openSession(ctx, source, opts, extra) {
  await ensureWorklet(ctx);

  /** @type {[number, number][]} (audio ms at the end of a batch, media ms at that moment), element sessions only */
  const marks = [];
  /** Media time at an instant of the audio clock: read off the nearest mark (they are 100 ms apart). */
  const mediaAt = (ms) => {
    let best = null;
    for (let i = marks.length - 1; i >= 0; i--) {
      if (best && Math.abs(marks[i][0] - ms) > Math.abs(best[0] - ms)) break; // marks are in order: now moving away
      best = marks[i];
    }
    return best ? Math.max(0, Math.round(best[1] + (ms - best[0]))) : 0;
  };

  const chunker = opts.onChunk
    ? new SpeechChunker({
      onChunk(chunk, times) {
        if (extra.mediaTime) {
          const end = mediaAt(times.t1);
          const begin = mediaAt(times.t0);
          // A seek in the middle of an utterance puts the two instants out of order; trust the end.
          times.media = begin <= end ? { t0: begin, t1: end } : { t0: Math.max(0, end - (times.t1 - times.t0)), t1: end };
        }
        opts.onChunk(chunk, times);
      },
      minSec: opts.minSec, maxSec: opts.maxSec, silenceMs: opts.silenceMs, threshold: opts.threshold,
    })
    : null;

  const capture = new AudioWorkletNode(ctx, 'pcm-capture');
  // The worklet writes nothing to its output. It is still connected (through a closed gain) to the context's
  // output, because some browsers only run nodes that lead to the destination.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  capture.connect(sink);
  sink.connect(ctx.destination);

  let muted = false;
  let closed = false;
  let received = 0;               // samples delivered by the worklet, muted or not
  let lastLevelAt = -Infinity;
  /** @type {(() => void)[]} */
  let flushWaiters = [];
  const toMs = 1000 / SAMPLE_RATE;
  const now = () => (globalThis.performance ? performance.now() : Date.now());

  capture.port.onmessage = (event) => {
    const data = event.data;
    if (data && data.type === 'flushed') {
      const waiters = flushWaiters;
      flushWaiters = [];
      waiters.forEach((done) => done());
      return;
    }
    if (!(data instanceof Float32Array) || closed) return;
    const t0 = Math.round(received * toMs);
    received += data.length;
    const t1 = Math.round(received * toMs);
    if (muted) {
      if (chunker) chunker.skip(data.length);
      return;
    }
    if (extra.mediaTime) {
      marks.push([t1, extra.mediaTime()]);
      if (marks.length > MAX_MARKS) marks.splice(0, marks.length - MAX_MARKS);
    }
    const rms = rmsOf(data);
    if (opts.onLevel) {
      const at = now();
      if (at - lastLevelAt >= LEVEL_INTERVAL_MS) { lastLevelAt = at; opts.onLevel(rms); }
    }
    if (opts.onSamples) opts.onSamples(data, { t0, t1 });
    if (chunker) chunker.push(data, rms);
  };
  source.connect(capture);

  return {
    context: ctx,
    chunker,
    get elapsedMs() { return Math.round(received * toMs); },
    get muted() { return muted; },
    resume: () => ctx.resume(),
    setOriginalVolume(volume) {
      if (extra.monitor) extra.monitor.gain.value = clamp(Number(volume) || 0, 0, 1);
    },
    setMuted(value) {
      const next = Boolean(value);
      if (next === muted) return;
      muted = next;
      if (muted) {
        if (chunker) chunker.reset();
        if (opts.onLevel) { lastLevelAt = -Infinity; opts.onLevel(0); }
      }
    },
    flush() {
      if (closed) return Promise.resolve();
      return new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (chunker && !closed) chunker.flush();
          resolve();
        };
        flushWaiters.push(done);
        const timer = setTimeout(done, FLUSH_TIMEOUT_MS); // never block a caller on a worklet that is not running
        capture.port.postMessage('flush');
      });
    },
    close() {
      if (closed) return;
      if (chunker) chunker.flush();
      closed = true;
      try { source.disconnect(capture); } catch { /* already disconnected */ }
      capture.port.onmessage = null;
      try { capture.disconnect(); sink.disconnect(); } catch { /* already disconnected */ }
      if (extra.release) extra.release();
      const waiters = flushWaiters;
      flushWaiters = [];
      waiters.forEach((done) => done());
    },
  };
}

/**
 * A media element can be wired into one audio graph only, once (createMediaElementSource), and from then on it is
 * heard only through that graph. The source and its monitor gain are therefore kept for the element's lifetime.
 * @type {WeakMap<HTMLMediaElement, {ctx: AudioContext, source: MediaElementAudioSourceNode, monitor: GainNode}>}
 */
const elementTaps = new WeakMap();

/**
 * Capture the sound of a <video>/<audio> element. The element keeps playing through a monitor gain whose volume is
 * `setOriginalVolume()`; after `close()` it plays at full volume on the context's output again.
 * Chunk times carry `media: {t0, t1}`, the element's own timeline (ms), correct across pauses and seeks.
 * @param {HTMLMediaElement} mediaEl
 * @param {CaptureOptions} [opts]
 * @returns {Promise<CaptureSession>}
 */
export async function openElementSession(mediaEl, opts = {}) {
  const ctx = opts.context || getAudioContext();
  let tap = elementTaps.get(mediaEl);
  if (!tap || tap.ctx !== ctx) {
    let source;
    try {
      source = ctx.createMediaElementSource(mediaEl);
    } catch (err) {
      throw new AppError('capture-failed', `cannot capture this media element: ${err?.message || err}`, { stage: 'element' });
    }
    tap = { ctx, source, monitor: ctx.createGain() };
    tap.source.connect(tap.monitor);
    elementTaps.set(mediaEl, tap);
  }
  const { source, monitor } = tap;
  const route = (node) => {
    try { monitor.disconnect(); } catch { /* not connected yet */ }
    monitor.connect(node);
  };
  route(opts.destination || ctx.destination);
  monitor.gain.value = clamp(opts.originalVolume ?? 1, 0, 1);

  return openSession(ctx, source, opts, {
    monitor,
    mediaTime: () => mediaEl.currentTime * 1000,
    // Leave the element audible, at its own volume, once nobody is listening to it any more.
    release: () => { monitor.gain.value = 1; route(ctx.destination); },
  });
}

/**
 * Capture a MediaStream: a microphone, a shared tab or screen, a WebRTC track.
 * The stream's tracks stay the caller's to stop.
 * @param {MediaStream} stream
 * @param {CaptureOptions} [opts]
 * @returns {Promise<CaptureSession>}
 */
export async function openStreamSession(stream, opts = {}) {
  const ctx = opts.context || getAudioContext();
  if (!stream || stream.getAudioTracks().length === 0) {
    // e.g. a tab was shared without ticking "Also share tab audio"
    throw new AppError('no-audio-track', 'the stream has no audio track');
  }
  let source;
  try {
    source = ctx.createMediaStreamSource(stream);
  } catch (err) {
    throw new AppError('capture-failed', `cannot capture this stream: ${err?.message || err}`, { stage: 'stream' });
  }
  return openSession(ctx, source, opts, {});
}

// ---------------------------------------------------------------------------------------------
// PCM, WAV and base64 helpers (pure)
// ---------------------------------------------------------------------------------------------

/**
 * Float samples (−1…1) → 16-bit little-endian PCM bytes, clipping out-of-range values.
 * @param {Float32Array} samples
 * @param {DataView} [view]   write into this view instead of a new buffer
 * @param {number} [offset=0] byte offset in `view`
 * @returns {Uint8Array} the PCM bytes (a view on the written region)
 */
export function floatToPcm16(samples, view, offset = 0) {
  const target = view || new DataView(new ArrayBuffer(samples.length * 2));
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    target.setInt16(offset + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(target.buffer, target.byteOffset + offset, samples.length * 2);
}

/**
 * 16-bit little-endian PCM bytes → float samples. A trailing odd byte is ignored.
 * @param {Uint8Array} bytes
 * @returns {Float32Array}
 */
export function pcm16ToFloat(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(bytes.byteLength >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 0x8000;
  return samples;
}

/**
 * Mono 16-bit PCM WAV file (44-byte header).
 * @param {Float32Array} samples
 * @param {number} [rate=16000]
 * @returns {ArrayBuffer}
 */
export function encodeWav(samples, rate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);          // fmt chunk size
  view.setUint16(20, 1, true);           // PCM
  view.setUint16(22, 1, true);           // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);    // byte rate
  view.setUint16(32, 2, true);           // block align
  view.setUint16(34, 16, true);          // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  floatToPcm16(samples, view, 44);
  return buffer;
}

/** @param {Float32Array} samples @param {number} [rate=16000] @returns {string} a WAV file as base64 */
export function encodeWavBase64(samples, rate = SAMPLE_RATE) {
  return bytesToBase64(encodeWav(samples, rate));
}

/** @param {ArrayBuffer|Uint8Array} bytes @returns {string} */
export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, /** @type {any} */ (view.subarray(i, i + 0x8000)));
  }
  return btoa(binary);
}

/** @param {string} base64  standard or URL-safe alphabet, padding optional @returns {Uint8Array} */
export function base64ToBytes(base64) {
  const binary = atob(String(base64).replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
