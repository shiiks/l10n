/**
 * Playback of synthesised speech that arrives as audio bytes (WAV, MP3, anything the browser decodes): Bhashini
 * voices, the offline box, any engine that returns a file rather than speaking by itself.
 *
 * Not an engine: a helper engines share. Clips are decoded with Web Audio and played into a `destination` node, so
 * the output router can send a voice to one ear or to another device. Clips queue and play in order, one at a
 * time — two calls never talk over each other, whichever engine they come from. Decoding starts at once, so a clip
 * is usually ready by the time its turn comes.
 *
 * Failures are AppError 'tts-failed' with data.reason: 'suspended' (the audio context is still locked by the
 * autoplay policy — resume it from a user gesture), 'decode' (not audio the browser understands), 'empty',
 * 'not-supported' (no Web Audio).
 */
import { AppError, clamp } from '../core/util.js';
import { base64ToBytes, getAudioContext } from '../audio/capture.js';

/** How long a suspended context gets to resume before the clip is given up. */
const RESUME_WAIT_MS = 400;
/** A clip whose 'ended' event has not come this long after it should have is treated as over. */
const END_GRACE_MS = 1500;

/**
 * @typedef {Object} PlayOptions
 * @property {AudioContext} [context]      default: the destination's context, else the app's shared one
 *                                         (audio/capture.js getAudioContext)
 * @property {AudioNode} [destination]     where the clip plays (default: context.destination), e.g. OutputRouter.node(side)
 * @property {AbortSignal} [signal]        aborting stops this clip (or removes it from the queue); the promise resolves
 * @property {number} [rate=1]             playback speed 0.5–2. This is resampling: pitch moves with speed, so ask
 *                                         the synthesiser for the speaking rate where it has one and keep this near 1
 */

/**
 * @typedef {Object} Clip
 * @property {Promise<AudioBuffer>} buffer
 * @property {AudioContext} context
 * @property {PlayOptions} opts
 * @property {boolean} cancelled
 * @property {() => void} resolve  @property {(err: Error) => void} reject
 */

/** @type {Clip[]} */
const queue = [];
/** @type {Clip|null} */
let playing = null;
/** Stops the clip that is sounding right now. @type {(() => void)|null} */
let stopCurrent = null;

/**
 * Audio bytes in any of the forms engines produce them.
 * @param {ArrayBuffer|ArrayBufferView|string} data  bytes, or base64 (standard or URL-safe; a data: URL is accepted)
 * @returns {ArrayBuffer} a copy the decoder may take ownership of
 */
export function toArrayBuffer(data) {
  if (typeof data === 'string') {
    const comma = data.startsWith('data:') ? data.indexOf(',') : -1;
    let bytes;
    try {
      bytes = base64ToBytes(comma >= 0 ? data.slice(comma + 1) : data);
    } catch {
      throw new AppError('tts-failed', 'the audio is not valid base64', { reason: 'decode' });
    }
    return /** @type {ArrayBuffer} */ (bytes.buffer);
  }
  if (data instanceof ArrayBuffer) return data.slice(0);
  if (ArrayBuffer.isView(data)) {
    return /** @type {ArrayBuffer} */ (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  throw new AppError('tts-failed', 'audio must be an ArrayBuffer, a typed array or base64 text', { reason: 'decode' });
}

/**
 * @param {AudioContext} context @param {ArrayBuffer} bytes
 * @returns {Promise<AudioBuffer>}
 */
async function decode(context, bytes) {
  if (!bytes.byteLength) throw new AppError('tts-failed', 'the audio is empty', { reason: 'empty' });
  try {
    // The callback form as well as the promise: old Safari only has the former.
    return await new Promise((resolve, reject) => {
      const pending = context.decodeAudioData(bytes, resolve, reject);
      if (pending && typeof pending.then === 'function') pending.then(resolve, reject);
    });
  } catch {
    throw new AppError('tts-failed', 'the audio could not be decoded', { reason: 'decode' });
  }
}

/** @param {AudioContext} context */
async function ensureRunning(context) {
  if (context.state === 'running') return;
  if (typeof context.resume === 'function') {
    // Without a user gesture resume() stays pending: give it a moment, then report instead of hanging.
    await Promise.race([
      Promise.resolve().then(() => context.resume()).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS)),
    ]);
  }
  if (/** @type {string} */ (context.state) !== 'running') {
    throw new AppError('tts-failed', 'audio output is suspended until the user interacts with the page', { reason: 'suspended' });
  }
}

/**
 * @param {Clip} clip
 * @returns {Promise<void>}
 */
async function playClip(clip) {
  const buffer = await clip.buffer;
  if (clip.cancelled) return;
  const { context } = clip;
  await ensureRunning(context);
  if (clip.cancelled) return;

  const rate = clamp(Number(clip.opts.rate ?? 1) || 1, 0.5, 2);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  source.connect(clip.opts.destination || context.destination);

  await new Promise((resolve) => {
    let over = false;
    /** @type {any} */
    let timer = null;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      stopCurrent = null;
      source.onended = null;
      try { source.stop(); } catch { /* not started, or already stopped */ }
      try { source.disconnect(); } catch { /* already disconnected */ }
      resolve(undefined);
    };
    source.onended = end;
    stopCurrent = end;
    // 'ended' is not delivered when the context is closed or interrupted mid-clip: never wait for it forever.
    timer = setTimeout(end, (buffer.duration / rate) * 1000 + END_GRACE_MS);
    try { source.start(); } catch { end(); }
  });
}

async function pump() {
  if (playing) return;
  while (queue.length) {
    const clip = /** @type {Clip} */ (queue.shift());
    playing = clip;
    try {
      await playClip(clip);
      clip.resolve();
    } catch (err) {
      clip.reject(/** @type {Error} */ (err));
    }
    playing = null;
  }
}

/** @param {Clip} clip */
function cancelClip(clip) {
  if (clip.cancelled) return;
  clip.cancelled = true;
  const at = queue.indexOf(clip);
  if (at >= 0) { queue.splice(at, 1); clip.resolve(); return; }
  if (playing === clip && stopCurrent) stopCurrent();
}

/**
 * Play a clip of speech. Clips queue: one that arrives while another is sounding starts when that one has ended.
 * @param {ArrayBuffer|ArrayBufferView|string} data   audio file bytes, or the same as base64
 * @param {PlayOptions} [opts]
 * @returns {Promise<void>} resolves when the clip has played to its end, or was cancelled
 * @throws {AppError} 'tts-failed' (see the reasons at the top of this file)
 */
export function playAudio(data, opts = {}) {
  if (opts.signal?.aborted) return Promise.resolve();
  /** @type {AudioContext} */
  let context;
  /** @type {Promise<AudioBuffer>} */
  let buffer;
  try {
    try {
      // A destination node can only be fed from its own context.
      context = opts.context || /** @type {AudioContext|undefined} */ (opts.destination?.context) || getAudioContext();
    } catch {
      throw new AppError('tts-failed', 'Web Audio is not available', { reason: 'not-supported' });
    }
    buffer = decode(context, toArrayBuffer(data));
  } catch (err) {
    return Promise.reject(err);
  }
  buffer.catch(() => {});      // reported when the clip's turn comes; must not count as unhandled before that

  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    /** @type {Clip} */
    const clip = { buffer, context, opts, cancelled: false, resolve: () => {}, reject: () => {} };
    const onAbort = () => cancelClip(clip);
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    clip.resolve = () => { cleanup(); resolve(); };
    clip.reject = (err) => { cleanup(); reject(err); };
    signal?.addEventListener('abort', onAbort, { once: true });
    queue.push(clip);
    void pump();
  });
}

/** The same under the name the offline-box client looks for (its clips are WAV files). */
export const playWav = playAudio;

/** Stop the clip that is playing and drop every queued one. Each pending playAudio() resolves. */
export function cancelAudio() {
  for (const clip of queue.splice(0)) { clip.cancelled = true; clip.resolve(); }
  if (playing) {
    playing.cancelled = true;
    if (stopCurrent) stopCurrent();
  }
}

/** Whether a clip is playing or waiting to. */
export function audioPlaying() {
  return Boolean(playing) || queue.length > 0;
}
