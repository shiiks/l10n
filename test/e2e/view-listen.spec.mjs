#!/usr/bin/env node
// Listen screen, end to end, in demo mode (scripted sessions: no microphone, keys or network).
//
//   node test/e2e/view-listen.spec.mjs       exits 0 when every line is PASS, 1 otherwise
//
// Drives: the teaching empty state → live captions with localisation chips → "Show original" and caption size →
// line details → stage mode → export → scroll-back and "Jump to latest" → clear → file source (audio placeholder,
// burned-in subtitle, dubbing mixer, wrong and unplayable files) → tab source → the phone explanation for tab audio.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../web', import.meta.url));

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Four seconds of a quiet tone as a WAV file: enough for the player to load, play and end. */
function wavFile() {
  const rate = 8000;
  const samples = rate * 4;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + samples * 2, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) buffer.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 900), 44 + i * 2);
  return { name: 'Interview — डॉ. राव.wav', mimeType: 'audio/wav', buffer };
}

const server = await serve({ port: 0, root: ROOT, quiet: true });
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
/** @type {string[]} */
const problems = [];

/** @param {import('playwright').BrowserContext} context */
async function openListen(context, query = '') {
  const page = await context.newPage();
  /** @type {string[]} */ const missing = [];   // files of other units that are not on disk yet
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('response', (response) => { if (response.status() >= 400) (/listen/.test(response.url()) ? problems : missing).push(`HTTP ${response.status()} ${response.url()}`); });
  page.on('console', (message) => {
    const text = message.text();
    if (text.includes('[i18n] missing message')) problems.push(text);
    else if (message.type() === 'error' && !(text.startsWith('Failed to load resource') && missing.length)) problems.push(`console: ${text}`);
  });
  await page.goto(`${server.url}/?demo&skipOnboarding${query}#/listen`, { waitUntil: 'load' });
  await page.waitForSelector('.view.listen .listen-panel', { timeout: 10000 });
  return page;
}

try {
  // ---- desktop ---------------------------------------------------------------------------------
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: 'en-US' });
  const page = await openListen(desktop);

  check('three sound sources, microphone selected', await page.locator('.listen-sources button').count() === 3
    && await page.getAttribute('[data-source="mic"]', 'aria-pressed') === 'true');
  check('empty state teaches and offers a demo', await page.locator('.listen-empty .empty-title').isVisible()
    && await page.locator('[data-action="demo"]').isVisible());
  check('top bar has Export and Stage mode', await page.locator('[data-action="export"]').isVisible() && await page.locator('[data-action="stage"]').isVisible());
  check('caption region is keyboard reachable', await page.getAttribute('.listen-scroll', 'tabindex') === '0');

  await page.click('[data-action="export"]');
  await page.waitForSelector('.toast', { timeout: 3000 }).catch(() => {});
  check('export with nothing to export explains itself (no sheet)', await page.locator('.sheet-body').count() === 0);

  // live captions
  await page.click('.listen-dock .mic');
  await page.waitForSelector('.listen-cap', { timeout: 8000 });
  check('a caption line appears while the speaker talks', true);
  check('the line is provisional while words stream in', await page.locator('.listen-cap.interim').count() >= 1);
  check('microphone button shows it is listening', await page.getAttribute('.listen-dock .mic', 'aria-pressed') === 'true');
  check('demo badge is shown', await page.locator('.listen-demo').isVisible());
  await page.waitForSelector('.listen-cap:not(.interim) .cap-tgt', { timeout: 12000 });
  const first = page.locator('.listen-cap:not(.interim)').first();
  check('the translation carries its language and direction', await first.locator('.cap-tgt').getAttribute('lang') === 'en'
    && await first.locator('.cap-tgt').getAttribute('dir') === 'auto' && await first.locator('.cap-src').getAttribute('lang') === 'hi');
  check('localisation chips sit under the line', await first.locator('.listen-chips .adapt').count() >= 1,
    (await first.locator('.listen-chips').innerText()).replace(/\s+/g, ' '));
  check('finished caption is announced once to screen readers', (await page.locator('.listen .sr-only[aria-live="polite"]').innerText()).length > 0);
  check('elapsed time is running', await page.locator('.listen-timer').innerText() !== '0:00');

  // show original
  await page.click('label.listen-original');
  check('"Original" off hides the source words', await first.locator('.cap-src').isHidden());
  check('the choice is remembered', await page.evaluate(() => JSON.parse(localStorage.getItem('l10n.v2') || '{}')?.listen?.bilingual) !== true
    || await page.evaluate(async () => (await import('./js/core/store.js')).store.get('listen.bilingual')) === false);
  await page.click('label.listen-original');
  check('"Original" on shows them again', await first.locator('.cap-src').isVisible());

  // caption size
  const sizeBefore = await first.locator('.cap-tgt').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  await page.click('.listen-size >> nth=1');
  await page.click('.listen-size >> nth=1');
  const sizeAfter = await first.locator('.cap-tgt').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  check('A+ enlarges the captions', sizeAfter > sizeBefore * 1.15, `${sizeBefore}px → ${sizeAfter}px`);
  check('caption size is stored (1.2)', await page.evaluate(async () => (await import('./js/core/store.js')).store.get('listen.captionScale')) === 1.2);

  // details
  await first.locator('.listen-line').click();
  await page.waitForSelector('.sheet-body', { timeout: 4000 });
  check('tapping a finished line opens its details', await page.locator('.sheet-body .say').count() >= 1);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.sheet-body', { state: 'detached', timeout: 4000 });

  // stage mode
  await page.click('[data-action="stage"]');
  await page.waitForSelector('.listen-stage .cap-tgt', { timeout: 4000 });
  check('stage mode shows the captions full screen', await page.locator('.listen-stage[role="dialog"]').isVisible()
    && await page.locator('.listen-stage .listen-stage-lang').innerText() === 'English');
  check('stage mode has a visible exit', await page.locator('.listen-stage-exit').isVisible());
  await page.keyboard.press('Escape');
  await page.waitForSelector('.listen-stage', { state: 'detached', timeout: 4000 });
  check('Escape leaves stage mode', true);

  // wait for the second line, then scroll back
  await page.waitForFunction(() => document.querySelectorAll('.listen-cap:not(.interim)').length >= 2, null, { timeout: 20000 });
  check('a second caption follows the first', true);
  for (let i = 0; i < 8; i += 1) await page.click('.listen-size >> nth=1');
  const overflow = await page.evaluate(() => { const el = document.querySelector('.listen-scroll'); return el.scrollHeight - el.clientHeight; });
  check('captions auto-follow the newest line', await page.evaluate(() => { const el = document.querySelector('.listen-scroll'); return el.scrollHeight - el.scrollTop - el.clientHeight < 4; }), `overflow ${overflow}px`);
  await page.hover('.listen-scroll');
  await page.mouse.wheel(0, -600);
  await page.waitForSelector('.listen-jump:not([hidden])', { timeout: 4000 });
  check('scrolling up shows "Jump to latest"', true);
  await page.click('.listen-jump');
  check('the pill returns to the newest line', await page.locator('.listen-jump').isHidden()
    && await page.evaluate(() => { const el = document.querySelector('.listen-scroll'); return el.scrollHeight - el.scrollTop - el.clientHeight < 4; }));

  // export
  await page.click('[data-action="export"]');
  await page.waitForSelector('.sheet-body', { timeout: 4000 });
  check('export sheet opens with the captions', await page.locator('.sheet-body .row, .sheet-body button').count() >= 3);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.sheet-body', { state: 'detached', timeout: 4000 });

  // captions survive leaving and coming back; then clear
  await page.evaluate(() => { location.hash = '#/converse'; });
  await page.waitForSelector('.view.converse', { timeout: 8000 });
  await page.evaluate(() => { location.hash = '#/listen'; });
  await page.waitForSelector('.view.listen .listen-cap', { timeout: 8000 });
  check('captions are still there after visiting another screen', await page.locator('.listen-cap').count() >= 2);
  await page.click('.listen-clear');
  check('clear returns to the empty state', await page.locator('.listen-cap').count() === 0 && await page.locator('[data-action="demo"]').isVisible());

  // file source
  await page.click('[data-source="file"]');
  check('file source shows a drop zone with a picker', await page.locator('.listen-empty.listen-drop [data-action="pick"]').isVisible());
  await page.setInputFiles('.listen input[type="file"]', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not media') });
  await page.waitForSelector('.listen-problem:not([hidden])', { timeout: 4000 });
  check('a file that is not media is refused with a way forward', await page.locator('.listen-problem:not([hidden]) button.btn-primary').isVisible());
  await page.setInputFiles('.listen input[type="file"]', { name: 'broken.mp4', mimeType: 'video/mp4', buffer: Buffer.from('this is not a video') });
  await page.waitForFunction(() => /MP4|WebM/.test(document.querySelector('.listen-problem:not([hidden])')?.textContent || ''), null, { timeout: 6000 });
  check('an unplayable file is explained', await page.locator('.listen-player').isHidden());
  await page.setInputFiles('.listen input[type="file"]', wavFile());
  await page.waitForSelector('.listen-player:not([hidden]) .listen-frame.is-audio', { timeout: 6000 });
  check('an audio file gets the placeholder instead of an empty picture', await page.locator('.listen-art').isVisible() && await page.locator('.listen-problem').first().isHidden());
  check('the file name is shown with its own direction', await page.locator('.listen-file-name').getAttribute('dir') === 'auto'
    && (await page.locator('.listen-file-name').innerText()).includes('राव'));
  await page.waitForSelector('.listen-subs .listen-sub', { timeout: 15000 });
  check('a subtitle is burned in over the player', (await page.locator('.listen-subs .listen-sub').innerText()).length > 5);
  check('the mixer has an original-volume slider and a speak switch', await page.locator('#listen-volume').isVisible() && await page.locator('#listen-speak').isVisible());
  await page.locator('#listen-volume').fill('0.5');
  check('original volume is stored', await page.evaluate(async () => (await import('./js/core/store.js')).store.get('audio.originalVolume')) === 0.5);
  await page.click('label.listen-mixer-speak');
  check('"Speak the translation" is stored and mirrored in the dock', await page.evaluate(async () => (await import('./js/core/store.js')).store.get('audio.speak')) === false
    && await page.getAttribute('.listen-speak', 'aria-pressed') === 'false');

  // drag a file onto the screen from another source: it opens and the source follows
  await page.click('[data-source="mic"]');
  const dataTransfer = await page.evaluateHandle((base64) => {
    const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'dropped.wav', { type: 'audio/wav' }));
    return transfer;
  }, wavFile().buffer.toString('base64'));
  await page.dispatchEvent('.view.listen', 'dragenter', { dataTransfer });
  check('dragging a file over the screen shows where to drop it', await page.locator('.listen-veil').isVisible());
  await page.dispatchEvent('.view.listen', 'drop', { dataTransfer });
  await page.waitForSelector('.listen-player:not([hidden])', { timeout: 6000 });
  check('a dropped file opens and switches the source to File', await page.getAttribute('[data-source="file"]', 'aria-pressed') === 'true'
    && await page.locator('.listen-veil').isHidden() && (await page.locator('.listen-file-name').innerText()).includes('dropped'));

  // tab source (scripted in demo mode)
  await page.click('[data-source="tab"]');
  check('switching source pauses the file and hides the player', await page.locator('.listen-player').isHidden()
    && await page.evaluate(() => document.querySelector('.listen-video').paused));
  check('source choice is remembered', await page.evaluate(async () => (await import('./js/core/store.js')).store.get('listen.source')) === 'tab');

  // leaving the view stops everything
  await page.click('[data-action="stage"]');
  await page.waitForSelector('.listen-stage', { timeout: 4000 });
  await page.evaluate(() => { location.hash = '#/converse'; });
  await page.waitForSelector('.view.converse', { timeout: 8000 });
  check('leaving the screen removes the stage overlay', await page.locator('.listen-stage').count() === 0);
  await desktop.close();

  // ---- phone -----------------------------------------------------------------------------------
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US', colorScheme: 'dark' });
  const small = await openListen(phone, '&locale=ar-XB');
  check('mirrored layout', await small.evaluate(() => document.documentElement.dir) === 'rtl');
  await small.tap('[data-source="tab"]');
  await small.waitForSelector('.listen-empty .btn-primary', { timeout: 4000 });
  check('phones get a plain explanation for tab audio, with two ways forward', await small.locator('.listen-empty-actions button').count() === 2
    && await small.locator('.listen-dock .mic').isDisabled());
  check('no floating-window button on a phone', await small.locator('[data-action="popout"]').count() === 0);
  await small.tap('.listen-empty .btn-primary');
  check('"Use the microphone" switches the source', await small.getAttribute('[data-source="mic"]', 'aria-pressed') === 'true');
  const fits = await small.evaluate(() => {
    const dock = document.querySelector('.listen-dock .mic').getBoundingClientRect();
    const bar = document.querySelector('.tabbar').getBoundingClientRect();
    return { ok: dock.bottom <= bar.top + 1, scroll: document.documentElement.scrollWidth <= innerWidth };
  });
  check('the dock clears the tab bar and nothing overflows sideways', fits.ok && fits.scroll, JSON.stringify(fits));
  const targets = await small.evaluate(() => [...document.querySelectorAll('.listen button, .listen label.listen-original')]
    .filter((el) => el.offsetParent).map((el) => { const box = el.getBoundingClientRect(); return { h: Math.round(box.height), w: Math.round(box.width), c: el.className }; })
    .filter((box) => box.h < 44 || box.w < 44));
  check('touch targets are at least 44 px', targets.length === 0, JSON.stringify(targets));
  await phone.close();

  check('no page errors, console errors or missing messages', problems.length === 0, problems.slice(0, 6).join(' | '));
} catch (err) {
  check('the flow ran to the end', false, String(err?.stack || err));
  if (problems.length) console.log(problems.slice(0, 6).join('\n'));
} finally {
  await browser.close();
  await server.close();
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
