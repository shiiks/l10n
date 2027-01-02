#!/usr/bin/env node
// Rooms screens in a real browser: lobby, hosting and listening in demo mode (scripted speaker and audience over the
// in-page loopback transport), then a real host + listener pair in two pages over WebRTC against a local PeerServer.
//
//   node test/e2e/view-rooms.spec.mjs        exits 0 when every line is PASS, 1 otherwise. No internet needed.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../web', import.meta.url));
const CODE = /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/;

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const server = await serve({ port: 0, root: ROOT, quiet: true });
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
/** @type {string[]} */
const problems = [];

/** Open the app. @param {string} route @param {{query?: string, mobile?: boolean, init?: () => void}} [opts] */
async function open(route, opts = {}) {
  const context = await browser.newContext({
    viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    locale: 'en-US', isMobile: Boolean(opts.mobile), hasTouch: Boolean(opts.mobile),
  });
  if (opts.init) await context.addInitScript(opts.init);
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror (${route}): ${err.message}`));
  page.on('console', (msg) => {
    const text = msg.text();
    if (text.includes('[i18n] missing message')) problems.push(`i18n (${route}): ${text}`);
    // A file that another unit has not delivered yet, or a service that is unreachable without internet, is not
    // this screen's error; everything else on the console's error channel is.
    else if (msg.type() === 'error' && !/Failed to load resource|net::ERR_/.test(text)) problems.push(`console (${route}): ${text}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && /\/(js\/ui\/views\/rooms|js\/rooms|vendor|locales|css)\//.test(res.url())) problems.push(`missing file: ${res.url()}`);
  });
  await page.goto(`${server.url}/?${opts.query ?? 'demo&skipOnboarding'}#/${route}`, { waitUntil: 'load' });
  return page;
}

/** @param {() => Promise<void>} fn @param {string} name */
async function group(name, fn) {
  try { await fn(); } catch (err) { check(`${name}: ran to the end`, false, String(err?.message || err).split('\n')[0]); }
}

// ---- host, demo mode -------------------------------------------------------------------------------------------
const hostFlow = group('host', async () => {
  const page = await open('rooms?audience=3');
  await page.waitForSelector('.rooms-lobby');
  check('lobby: offers hosting and joining', await page.locator('.rooms-card').count() === 2);

  await page.fill('#rooms-code', 'hello');
  await page.click('.rooms-card form button.btn-primary');
  await page.waitForSelector('#rooms-code[aria-invalid="true"]', { timeout: 5000 }).catch(() => {});
  check('lobby: a bad code is refused in place', await page.getAttribute('#rooms-code', 'aria-invalid') === 'true' && await page.isVisible('#rooms-code-error'));
  check('lobby: still on the lobby after a bad code', new URL(page.url()).hash.startsWith('#/rooms'));

  await page.fill('#rooms-name', 'Harbour tour');
  await page.click('form button.btn-grad');
  await page.waitForSelector('.rooms-invite');
  const code = (await page.textContent('.rooms-code-hero'))?.trim() || '';
  check('host: room code shown in the invitation', CODE.test(code), code);
  await page.waitForSelector('.rooms-qr svg path');
  const qr = await page.evaluate(() => {
    const svg = document.querySelector('.rooms-qr svg');
    const size = Number(svg.getAttribute('viewBox').split(' ')[2]);
    return { size, plate: svg.querySelector('rect').getAttribute('fill'), ink: svg.querySelector('path').getAttribute('fill'), cells: svg.querySelector('path').getAttribute('d').length };
  });
  check('host: QR code drawn dark on a white plate with a quiet zone', qr.plate === '#fff' && qr.ink === '#000' && qr.size >= 29 && qr.cells > 500, JSON.stringify(qr));
  check('host: room name on the invitation', (await page.textContent('.rooms-invite-name'))?.includes('Harbour tour'));

  await page.waitForFunction(() => document.querySelectorAll('.rooms-langchip').length >= 2, null, { timeout: 15000 });
  await page.waitForFunction(() => /3/.test(document.querySelector('.rooms-audience-count')?.textContent || ''), null, { timeout: 15000 });
  check('host: audience counted by language', await page.locator('.rooms-langchip').count() === 2, await page.locator('.rooms-audience-langs').getAttribute('aria-label') || '');
  check('host: invitation folds away once someone joined', await page.locator('.rooms-invite.is-compact').count() === 1);

  await page.waitForFunction(() => document.querySelectorAll('.rooms-line:not(.is-interim)').length >= 1, null, { timeout: 15000 });
  check('host: my words appear as a transcript', true);

  const small = await page.evaluate(() => Array.from(document.querySelectorAll('.rooms-host button, .rooms-host input')).filter((el) => el.offsetParent).map((el) => el.getBoundingClientRect()).filter((r) => r.height < 44 || r.width < 44).length);
  check('host: every control is a comfortable touch target', small === 0, `${small} too small`);
  check('host: focus moved into the room after Start', await page.evaluate(() => document.activeElement?.classList.contains('rooms-invite')));

  await page.fill('.rooms-announce input', 'We meet again at 3 PM.');
  await page.press('.rooms-announce input', 'Enter');
  check('host: typed announcement joins the transcript', await page.locator('.rooms-line:has(.rooms-line-tag)').filter({ hasText: 'We meet again at 3 PM.' }).count() === 1);

  await page.click('.rooms-invite-tools button[aria-label="Big screen"]');
  await page.waitForSelector('dialog.rooms-projector[open]');
  check('host: big-screen view shows only code and QR', (await page.textContent('.rooms-projector-code'))?.trim() === code && await page.locator('.rooms-projector-qr svg').count() === 1);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.rooms-projector'));
  check('host: Escape closes the big-screen view', true);

  await page.click('a[data-nav="listen"] >> visible=true');
  await page.waitForSelector('dialog.sheet[open]');
  check('host: leaving the screen asks first and stays put', new URL(page.url()).hash === '#/rooms' && await page.locator('.rooms-host').count() === 1);
  await page.click('dialog.sheet .btn-ghost >> text=Keep it open');
  await page.waitForFunction(() => !document.querySelector('dialog.sheet'));
  check('host: the room survives a cancelled departure', await page.locator('.rooms-host').count() === 1 && /3/.test(await page.textContent('.rooms-audience-count') || ''));

  await page.click('.rooms-end-btn');
  await page.click('dialog.sheet .btn-danger');
  await page.waitForSelector('.rooms-summary');
  check('host: ending the room returns to the lobby with a summary', await page.locator('.rooms-lobby').count() === 1);
  await page.click('.rooms-summary .btn-outline');
  await page.waitForSelector('dialog.sheet[open]');
  check('host: transcript of the finished room can be exported', await page.locator('dialog.sheet button.row:not([disabled])').count() >= 4);
  await page.context().close();
});

// ---- listener, demo mode ---------------------------------------------------------------------------------------
const listenFlow = group('listener', async () => {
  const page = await open('join/k7qf%203mxd?lang=hi', { mobile: true });
  await page.waitForSelector('.rooms-join-card');
  check('join: code from the link is shown, normalised', (await page.textContent('.rooms-join-code .rooms-code'))?.trim() === 'K7QF-3MXD');
  check('join: language preselected from the link', (await page.getAttribute('.rooms-join-card .langbtn-name', 'lang')) === 'hi');
  await page.click('.rooms-join-card .btn-grad');
  await page.waitForSelector('.rooms-live', { timeout: 10000 });
  check('listen: connected and live', true);
  check('listen: waits for the speaker before the first words', await page.locator('.rooms-waiting').count() === 1 || await page.locator('.rooms-cap, .rooms-now:not([hidden])').count() > 0);
  await page.waitForSelector('.rooms-now:not([hidden])', { timeout: 10000 });
  check('listen: words being spoken are shown as provisional text', (await page.getAttribute('.rooms-now-text', 'lang')) === 'en');
  await page.waitForFunction(() => document.querySelectorAll('.rooms-cap:not(.is-pending) .cap-tgt[lang="hi"]').length >= 2, null, { timeout: 25000 });
  check('listen: finished lines appear translated into my language', /[\u0900-\u097F]/.test(await page.textContent('.rooms-cap .cap-tgt') || ''));
  check('listen: captions carry lang and dir', await page.locator('.rooms-cap .cap-tgt[lang="hi"][dir="auto"]').count() >= 2);
  await page.waitForSelector('.rooms-cap .adapt', { timeout: 10000 });
  check('listen: quantities are localised for the listener', /37/.test(await page.textContent('.rooms-cap .adapt') || ''), (await page.textContent('.rooms-cap .adapt'))?.trim());

  check('listen: original hidden by default', await page.locator('.rooms-cap .cap-src').count() === 0);
  await page.click('.rooms-tool >> nth=1');
  check('listen: original shown on request', await page.locator('.rooms-cap .cap-src[lang="en"]').count() >= 2 && await page.getAttribute('.rooms-tool >> nth=1', 'aria-pressed') === 'true');
  await page.click('.rooms-size button >> nth=1');
  check('listen: caption size follows the control', await page.evaluate(() => document.querySelector('.rooms-captions').style.getPropertyValue('--rooms-cap-scale') === '1.25'));
  await page.click('.rooms-tool >> nth=0');
  check('listen: read-aloud is switched on by a tap', await page.getAttribute('.rooms-tool >> nth=0', 'aria-pressed') === 'true');
  const touch = await page.evaluate(() => Array.from(document.querySelectorAll('.rooms-listen button')).filter((el) => el.offsetParent).map((el) => el.getBoundingClientRect()).filter((r) => r.height < 40 || r.width < 40).length);
  check('listen: every control is a comfortable touch target', touch === 0, `${touch} too small`);

  const before = await page.locator('.rooms-cap').count();
  await page.click('.rooms-listen-tools .rooms-langbtn');
  await page.click('dialog.sheet .langopt[data-code="ta"]');
  await page.waitForFunction(() => document.querySelector('.rooms-listen-tools .langbtn-name')?.getAttribute('lang') === 'ta');
  await page.waitForFunction(() => document.querySelectorAll('.rooms-cap .cap-tgt[lang="ta"]').length >= 1, null, { timeout: 20000 });
  check('listen: language can change mid-stream; earlier lines stay as they were', await page.locator('.rooms-cap .cap-tgt[lang="hi"]').count() >= Math.min(before, 2));

  await page.click('.rooms-listen-title button');
  await page.waitForSelector('.rooms-end');
  check('listen: leaving offers the transcript and a way back', await page.locator('.rooms-end .btn-primary').count() === 1 && await page.locator('.rooms-end a[href="#/rooms"]').count() === 1);
  await page.context().close();
});

// ---- listener states: ended by the host, no such room, lost connection, bad link ------------------------------
const stateFlow = group('states', async () => {
  const [ended, missing, dropped, bad] = await Promise.all([
    open('join/K7QF-3MXD?demo=ended&lang=es'), open('join/K7QF-3MXD?demo=notfound'),
    open('join/K7QF-3MXD?demo=reconnecting&lang=es'), open('join/not-a-code'),
  ]);
  await Promise.all([ended, missing, dropped].map((page) => page.click('.rooms-join-card .btn-grad')));

  await missing.waitForSelector('.rooms-end[role="alert"]');
  check('error: a room that is not open says so and offers a retry', await missing.locator('.rooms-end .btn-primary').count() === 1 && await missing.locator('.rooms-end a[href="#/rooms"]').count() === 1);

  await bad.waitForSelector('.rooms-join .empty');
  check('error: a link without a valid code leads back to the code field', await bad.locator('.empty a[href="#/rooms"]').count() === 1);

  await dropped.waitForSelector('.rooms-listen-notice .banner-warn', { timeout: 20000 });
  check('reconnecting: says so and keeps the captions', await dropped.locator('.rooms-cap').count() >= 1 && await dropped.locator('.rooms-listen-id .chip-warn').count() === 1);

  await ended.waitForSelector('.rooms-end[role="status"]', { timeout: 20000 });
  check('ended: the listener is told and keeps the captions', await ended.locator('.rooms-cap').count() >= 1 && await ended.locator('.rooms-listen-tools').isHidden());
  await ended.click('.rooms-end .btn-primary');
  await ended.waitForSelector('dialog.sheet[open] button.row');
  check('ended: export is offered', await ended.locator('dialog.sheet button.row:not([disabled])').count() >= 4);
  await Promise.all([ended, missing, dropped, bad].map((page) => page.context().close()));

  // Scanning: a stand-in QR reader that "sees" an invitation link in the (fake) camera picture.
  const scan = await open('rooms', {
    mobile: true,
    init: () => {
      /** @type {any} */ (window).BarcodeDetector = class {
        static async getSupportedFormats() { return ['qr_code']; }
        async detect() { return [{ rawValue: 'https://example.org/app/#/join/k7qf-3mxd' }]; }
      };
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      /** @type {any} */ (window).cameraTracks = [];
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await real(constraints);
        /** @type {any} */ (window).cameraTracks.push(...stream.getTracks());
        return stream;
      };
    },
  });
  await scan.click('.rooms-card button:has-text("Scan a code")');
  await scan.waitForSelector('.rooms-join-card', { timeout: 15000 });
  check('scan: a scanned invitation opens the room', (await scan.textContent('.rooms-join-code .rooms-code'))?.trim() === 'K7QF-3MXD');
  const tracks = await scan.evaluate(() => /** @type {any} */ (window).cameraTracks.map((track) => track.readyState));
  check('scan: the camera is released afterwards', tracks.length > 0 && tracks.every((state) => state === 'ended'), tracks.join(','));
  await scan.context().close();
});

// ---- a real pair: two pages, WebRTC data channel, local signalling ---------------------------------------------
const pairFlow = group('pair', async () => {
  let peerServer = null;
  try {
    const { PeerServer } = await import('peer');
    peerServer = await new Promise((resolve, reject) => {
      const instance = PeerServer({ port: 0, host: '127.0.0.1', path: '/' }, (httpServer) => resolve({ port: httpServer.address().port, close: () => httpServer.close() }));
      instance.on?.('error', reject);
      setTimeout(() => reject(new Error('PeerServer did not start')), 5000);
    });
  } catch (err) {
    console.log(`SKIP pair: no local PeerServer (${String(err?.message || err).split('\n')[0]})`);
    return;
  }
  try {
    const query = `skipOnboarding&peer=127.0.0.1:${peerServer.port}`;
    const host = await open('rooms', { query });
    await host.waitForSelector('.rooms-lobby');
    await host.click('form button.btn-grad');
    await host.waitForSelector('.rooms-code-hero', { timeout: 15000 });
    const code = (await host.textContent('.rooms-code-hero'))?.trim() || '';
    check('pair: host opened a room through the signalling server', CODE.test(code), code);

    const guest = await open(`join/${code}?lang=en`, { query, mobile: true });
    await guest.click('.rooms-join-card .btn-grad');
    await guest.waitForSelector('.rooms-live', { timeout: 20000 });
    await host.waitForFunction(() => document.querySelectorAll('.rooms-langchip').length === 1, null, { timeout: 10000 });
    check('pair: the listener is connected and counted by the host', (await host.textContent('.rooms-langchip'))?.includes('English'));

    await host.fill('.rooms-announce input', 'The tour starts in 5 minutes.');
    await host.press('.rooms-announce input', 'Enter');
    await guest.waitForFunction(() => document.querySelector('.rooms-cap .cap-tgt')?.textContent === 'The tour starts in 5 minutes.', null, { timeout: 10000 });
    check('pair: a sentence from the host reaches the listener peer to peer', true);

    await host.click('.rooms-end-btn');
    await host.click('dialog.sheet .btn-danger');
    await guest.waitForSelector('.rooms-end[role="status"]', { timeout: 10000 });
    check('pair: ending the room tells the listener', await guest.locator('.rooms-cap').count() === 1);
    await Promise.all([host.context().close(), guest.context().close()]);
  } finally {
    peerServer.close();
  }
});

await Promise.all([hostFlow, listenFlow, stateFlow, pairFlow]);

check('no page errors, console errors or missing messages', problems.length === 0, problems.slice(0, 5).join(' | '));
await browser.close();
await server.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
