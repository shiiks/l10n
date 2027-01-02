/**
 * AudioWorklet processor 'pcm-capture'.
 *
 * Mixes whatever reaches its input to mono, resamples it to 16 kHz (what speech models expect) and posts Float32Array
 * batches of exactly 1600 samples (100 ms) to the main thread.
 *
 * Messages in:   'flush'            post the pending partial batch (end of a file, a pause), then acknowledge
 * Messages out:  Float32Array       one batch (1600 samples; shorter only as the answer to 'flush')
 *                {type:'flushed'}   everything captured before the 'flush' has been posted
 *
 * Loaded by web/js/audio/capture.js. This file runs in the AudioWorkletGlobalScope: no imports, no DOM.
 */
const TARGET_RATE = 16000;
const BATCH = 1600; // 100 ms at 16 kHz

class PCMCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    /** Input samples per output sample (3 at 48 kHz, 2.75625 at 44.1 kHz). */
    this.ratio = sampleRate / TARGET_RATE;
    this.acc = 0;
    this.sum = 0;
    this.count = 0;
    this.out = new Float32Array(BATCH);
    this.outLen = 0;
    this.port.onmessage = (event) => {
      if (event.data !== 'flush') return;
      if (this.outLen > 0) {
        this.port.postMessage(this.out.slice(0, this.outLen));
        this.outLen = 0;
      }
      this.port.postMessage({ type: 'flushed' });
    };
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true; // nothing connected, or the source is not running
    const frames = channels[0].length;
    const scale = 1 / channels.length;

    for (let i = 0; i < frames; i++) {
      let mono = 0;
      for (let c = 0; c < channels.length; c++) mono += channels[c][i];

      // Box-filter decimation: average `ratio` input samples into one output sample. The average is the
      // anti-aliasing filter; it is cheap and good enough for speech (energy above 8 kHz is already small).
      this.sum += mono * scale;
      this.count++;
      this.acc += 1;
      if (this.acc >= this.ratio) {
        this.out[this.outLen++] = this.sum / this.count;
        this.sum = 0;
        this.count = 0;
        this.acc -= this.ratio;
        if (this.outLen === BATCH) {
          this.port.postMessage(this.out.slice(0));
          this.outLen = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PCMCapture);
