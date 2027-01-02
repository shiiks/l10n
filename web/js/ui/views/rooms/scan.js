/** "Scan a code": read a room's QR code with the camera, where the browser can (BarcodeDetector). */
import { h, mount } from '../../../core/dom.js';
import { t } from '../../../core/i18n.js';
import { icon } from '../../icons.js';
import { readCode } from './shared.js';

/** True when this browser can detect QR codes and the device has a camera. */
export async function canScan() {
  const Detector = /** @type {any} */ (globalThis).BarcodeDetector;
  if (typeof Detector !== 'function' || !navigator.mediaDevices?.getUserMedia) return false;
  try {
    if (typeof Detector.getSupportedFormats === 'function' && !(await Detector.getSupportedFormats()).includes('qr_code')) return false;
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.some((device) => device.kind === 'videoinput');
  } catch {
    return false;
  }
}

/**
 * Open the camera in a sheet and wait for a room code. The camera is released when the sheet closes, however it closes.
 * @param {typeof import('../../../app.js').app} app
 * @returns {Promise<string|null>} the room code, or null when the sheet was dismissed
 */
export function openScanner(app) {
  /** @type {MediaStream|null} */ let stream = null;
  let timer = null;
  let open = true;
  const video = /** @type {HTMLVideoElement} */ (h('video.rooms-scan-video', { playsInline: true, muted: true, 'aria-label': t('rooms.scan.view') }));
  const status = h('p.muted.rooms-scan-status', { role: 'status' }, t('rooms.scan.starting'));
  const frame = h('div.rooms-scan-frame', [video, h('div.rooms-scan-target', { 'aria-hidden': 'true' })]);
  const body = h('div.stack.rooms-scan', [frame, status]);

  const release = () => {
    open = false;
    clearTimeout(timer);
    for (const track of stream?.getTracks() || []) track.stop();
    stream = null;
    video.srcObject = null;
  };
  const sheet = app.openSheet({
    title: t('rooms.scan.title'),
    body,
    foot: [h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close(null) }, t('rooms.scan.type'))],
    onClose: release,
  });

  const fail = (denied) => {
    mount(body, h('div.empty', [
      h('div.empty-art', [icon('alert')]),
      h('div.empty-title', t(denied ? 'rooms.scan.denied' : 'rooms.scan.failed')),
      h('p', t(denied ? 'rooms.scan.deniedBody' : 'rooms.scan.failedBody')),
    ]));
  };

  (async () => {
    try {
      const got = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (!open) { for (const track of got.getTracks()) track.stop(); return; }
      stream = got;
      video.srcObject = stream;
      await video.play();
      status.textContent = t('rooms.scan.hint');
      const detector = new (/** @type {any} */ (globalThis).BarcodeDetector)({ formats: ['qr_code'] });
      let sawOther = false;
      const look = async () => {
        if (!open) return;
        try {
          for (const found of await detector.detect(video)) {
            const code = await readCode(found.rawValue);
            if (code) { sheet.close(code); return; }
            sawOther = true;
          }
          if (sawOther) status.textContent = t('rooms.scan.other');
        } catch { /* a frame that could not be read: keep looking */ }
        timer = setTimeout(look, 220);
      };
      look();
    } catch (err) {
      if (!open) return;
      console.warn('[rooms] camera unavailable', err);
      fail(err?.name === 'NotAllowedError' || err?.name === 'SecurityError');
    }
  })();

  return sheet.closed.then((code) => code || null);
}
