#!/usr/bin/env node
// Rooms over real WebRTC data channels: one host page, listener pages in other languages, a local PeerServer for
// signalling (no internet, no ICE servers: host candidates are enough on loopback).
//
//   node test/e2e/rooms-peer.spec.mjs        exits 0 when every line is PASS, 1 otherwise
//
// The pages (test/e2e/pages/rooms.html) run the real RoomHost / RoomGuest / PeerTransport and the vendored PeerJS
// and QR libraries; the same page is a bench for trying a room by hand between two devices.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PeerServer } from 'peer';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = '/test/e2e/pages/rooms.html';
const SIGNAL_PATH = '/rooms';
const CODE_SHAPE = /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/;

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {unknown} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  const shown = detail === '' ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : shown}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Listener counts by language, in a fixed order (guests join in parallel, so the host's order varies). */
const counts = (byLang) => JSON.stringify(Object.entries(byLang || {}).sort(([a], [b]) => (a < b ? -1 : 1)));
const sameCounts = (a, b) => counts(a) === counts(b);

/** Signalling server on a free port; unknown peers expire quickly so "no such room" is answered within a second. */
const signal = await new Promise((resolve) => {
  const app = PeerServer({ port: 0, host: '127.0.0.1', path: SIGNAL_PATH, expire_timeout: 1000 }, (server) => resolve({ app, server }));
});
const signalPort = /** @type {import('node:net').AddressInfo} */ (signal.server.address()).port;
const peer = { host: '127.0.0.1', port: signalPort, path: SIGNAL_PATH, secure: false, config: { iceServers: [] } };

const server = await serve({ root: ROOT, port: 0, quiet: true });
const browser = await chromium.launch({ headless: true });
const problems = [];

/** @param {string} label */
async function openBench(label) {
  const page = await browser.newPage();
  page.on('pageerror', (err) => problems.push(`${label} pageerror: ${err.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${label} console.error: ${message.text()}`); });
  await page.goto(server.url + PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  return page;
}

/** @param {import('playwright').Page} page @param {string} code @param {string} lang */
const join = (page, code, lang) => page.evaluate(({ code, lang, peer }) => window.bench.join(code, lang, peer), { code, lang, peer });
/** @param {import('playwright').Page} page */
const seen = (page) => page.evaluate(() => window.bench.seen);
/** Wait until the page has `count` final segments. @param {import('playwright').Page} page @param {number} count */
const finals = async (page, count) => {
  await page.waitForFunction((n) => window.bench.seen.segs.filter((seg) => seg.final).length >= n, count, { timeout: 15000 }).catch(() => {});
  return (await seen(page)).segs.filter((seg) => seg.final);
};
/** Wait for the host to count listeners by language. @param {import('playwright').Page} page @param {Record<string, number>} byLang */
const audience = async (page, byLang, timeout = 15000) => {
  await page.waitForFunction(
    (want) => JSON.stringify(Object.entries(window.bench.totals().byLang).sort(([a], [b]) => (a < b ? -1 : 1))) === want,
    counts(byLang), { timeout },
  ).catch(() => {});
  return page.evaluate(() => window.bench.totals());
};

/** What the speaker says: Latin, Devanagari, right-to-left, unsegmented script, emoji, a long line. */
const SPEECH = [
  { id: 'u1', text: 'Good morning, everyone.' },
  { id: 'u2', text: 'आज की बैठक में आपका स्वागत है।', lang: 'hi' },
  { id: 'u3', text: 'مرحبا بكم جميعا، نبدأ بعد 5 دقائق.', lang: 'ar' },
  { id: 'u4', text: '今天我们讨论三个议题。', lang: 'zh-Hans' },
  { id: 'u5', text: 'Thanks 🙏🏽 — see you at 3 PM.' },
  { id: 'u6', text: `${'The quarterly numbers, in full. '.repeat(40)}End.` },
];

try {
  const hostPage = await openBench('host');
  const guestA = await openBench('guest-a');
  const guestB = await openBench('guest-b');

  // ---- opening ----------------------------------------------------------------------------------------------
  check('PeerJS is not loaded until a room is used', !(await hostPage.evaluate(() => window.bench.hasPeerJs())));
  const opened = await hostPage.evaluate((peer) => window.bench.open({ name: 'सभा · Town hall', lang: 'en', peer }), peer);
  check('host opens a room', opened.ok === true, opened);
  check('PeerJS came from web/vendor (window.Peer)', await hostPage.evaluate(() => window.bench.hasPeerJs()));
  check('room code is XXXX-XXXX from the unambiguous alphabet', CODE_SHAPE.test(opened.code || ''), opened.code);
  check('share link is page + #/join/ + code', opened.url === `${server.url}${PAGE}#/join/${opened.code}`, opened.url);

  const qr = await hostPage.evaluate((url) => window.bench.qr(url), opened.url);
  const drawn = await hostPage.evaluate(() => document.querySelector('#qr svg path')?.getAttribute('d')?.length || 0);
  check('the share link fits a QR code at level M and is drawn as SVG from the module matrix',
    qr.modules >= 29 && qr.modules <= 45 && qr.dark > 200 && same(qr.finder, [true, false, true, false]) && drawn > 1000, { qr, drawn, length: opened.url.length });

  // ---- joining ----------------------------------------------------------------------------------------------
  const [joinedA, joinedB] = await Promise.all([join(guestA, opened.code, 'hi'), join(guestB, opened.code.replace('-', ' ').toLowerCase(), 'ar')]);
  check('guest A joins and is greeted with the room info', joinedA.ok && joinedA.room.name === 'सभा · Town hall' && joinedA.room.lang === 'en', joinedA);
  check('guest B joins with a sloppily typed code', joinedB.ok === true, joinedB);
  const twoListeners = await audience(hostPage, { hi: 1, ar: 1 });
  check('host counts two listeners by language', twoListeners.total === 2 && sameCounts(twoListeners.byLang, { hi: 1, ar: 1 }), twoListeners);
  check('audience entries carry id, lang, joinedAt, lastSeen',
    twoListeners.guests.every((guest) => typeof guest.id === 'string' && guest.id && guest.joinedAt > 0 && guest.lastSeen >= guest.joinedAt), twoListeners.guests);

  // ---- publishing -------------------------------------------------------------------------------------------
  await hostPage.evaluate((speech) => {
    window.bench.publish({ id: 'u1', text: 'Good', final: false });
    window.bench.publish({ id: 'u1', text: 'Good morn', final: false });       // inside the 250 ms window: held back
    for (const line of speech) window.bench.publish({ ...line, final: true });
  }, SPEECH);
  for (const [label, page] of [['A', guestA], ['B', guestB]]) {
    const got = await finals(page, SPEECH.length);
    check(`guest ${label} receives every final segment, in order, text intact`, same(got.map((seg) => seg.text), SPEECH.map((line) => line.text)), got.map((seg) => seg.id));
    check(`guest ${label} sees ids, sequence numbers and languages`,
      same(got.map((seg) => [seg.id, seg.seq, seg.lang]), SPEECH.map((line, i) => [line.id, i + 1, line.lang || 'en'])), got.map((seg) => [seg.id, seg.seq, seg.lang]));
    const all = (await seen(page)).segs;
    const interims = all.filter((seg) => !seg.final);
    check(`guest ${label} got one interim before the first final (the second was throttled)`,
      interims.length === 1 && interims[0].text === 'Good' && all[0].final === false, interims);
    check(`guest ${label}: live segments are not marked as backlog`, all.every((seg) => seg.backlog === undefined));
  }

  // ---- language change --------------------------------------------------------------------------------------
  await guestA.evaluate(() => window.bench.setLang('ta'));
  const switched = await audience(hostPage, { ta: 1, ar: 1 });
  check('a listener switching language updates the host totals', sameCounts(switched.byLang, { ta: 1, ar: 1 }), switched.byLang);

  // ---- errors a person can cause ------------------------------------------------------------------------------
  const stranger = await openBench('stranger');
  const wrongCode = opened.code.startsWith('2222') ? '3333-3333' : '2222-2222';
  const noRoom = await join(stranger, wrongCode, 'fr');
  check('joining a code nobody hosts fails with peer-unavailable', noRoom.ok === false && noRoom.code === 'peer-unavailable', noRoom);
  check('…and leaves the guest in state "error"', (await stranger.evaluate(() => window.bench.guestState())) === 'error');
  const taken = await stranger.evaluate(({ code, peer }) => window.bench.open({ name: 'Impostor', lang: 'en', code, peer }), { code: opened.code, peer });
  check('hosting a code that is in use fails with unavailable-id', taken.ok === false && taken.code === 'unavailable-id', taken);
  await stranger.close();

  // ---- a guest reloads ----------------------------------------------------------------------------------------
  await guestB.reload({ waitUntil: 'load' });
  await guestB.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  const rejoined = await join(guestB, opened.code, 'ar');
  check('guest B rejoins after a reload', rejoined.ok === true, rejoined);
  const replayed = await finals(guestB, SPEECH.length);
  check('the reloaded guest gets the backlog: every final so far, in order',
    same(replayed.map((seg) => [seg.id, seg.text]), SPEECH.map((line) => [line.id, line.text])), replayed.map((seg) => seg.id));
  check('backlog segments are marked so that they are shown, not spoken', replayed.length > 0 && replayed.every((seg) => seg.backlog === true));
  const afterReload = await audience(hostPage, { ta: 1, ar: 1 }, 30000);
  check('the reloaded guest is counted once', afterReload.total === 2 && sameCounts(afterReload.byLang, { ta: 1, ar: 1 }), afterReload.byLang);

  await hostPage.evaluate(() => window.bench.publish({ id: 'u7', text: 'שלום וברוכים השבים', lang: 'he', final: true }));
  const liveA = await finals(guestA, SPEECH.length + 1);
  const liveB = await finals(guestB, SPEECH.length + 1);
  check('a segment published after the reload reaches both guests once',
    liveA.filter((seg) => seg.id === 'u7').length === 1 && liveB.filter((seg) => seg.id === 'u7').length === 1 && liveB[liveB.length - 1].backlog === undefined,
    { a: liveA.map((seg) => seg.id), b: liveB.map((seg) => seg.id) });
  check('guest A never saw a duplicate', new Set(liveA.map((seg) => seg.id)).size === liveA.length, liveA.map((seg) => seg.id));

  // ---- the host reloads (or its phone went to sleep): same code, guests find their way back -------------------------
  await hostPage.reload({ waitUntil: 'load' });
  await hostPage.waitForFunction(() => window.benchReady === true, null, { timeout: 15000 });
  for (const page of [guestA, guestB]) {
    await page.waitForFunction(() => window.bench.seen.states.includes('reconnecting'), null, { timeout: 30000 }).catch(() => {});
  }
  check('guests notice that the host is gone and start reconnecting',
    (await seen(guestA)).states.includes('reconnecting') && (await seen(guestB)).states.includes('reconnecting'), (await seen(guestA)).states);
  const reopened = await hostPage.evaluate(({ code, peer }) => window.bench.open({ name: 'सभा · Town hall', lang: 'en', code, peer }), { code: opened.code, peer });
  check('the host re-opens the room under the same code', reopened.ok === true && reopened.code === opened.code, reopened);
  const back = await audience(hostPage, { ta: 1, ar: 1 }, 30000);
  check('both guests reconnect by themselves, with the languages they had', sameCounts(back.byLang, { ta: 1, ar: 1 }), back.byLang);
  await hostPage.evaluate(() => window.bench.publish({ id: 'again', text: 'ہم واپس آ گئے ہیں۔', lang: 'ur', final: true }));
  for (const [label, page] of [['A', guestA], ['B', guestB]]) {
    await page.waitForFunction(() => window.bench.seen.segs.some((seg) => seg.id === 'again'), null, { timeout: 15000 }).catch(() => {});
    const after = await seen(page);
    const again = after.segs.filter((seg) => seg.id === 'again');
    check(`guest ${label} is live again and hears the restarted room`,
      after.states[after.states.length - 1] === 'live' && again.length === 1 && again[0].text === 'ہم واپس آ گئے ہیں۔' && after.hellos.length === 2,
      { states: after.states, again, hellos: after.hellos.length });
  }

  // ---- the host closes ----------------------------------------------------------------------------------------
  await hostPage.evaluate(() => window.bench.close());
  for (const [label, page] of [['A', guestA], ['B', guestB]]) {
    await page.waitForFunction(() => window.bench.guestState() === 'ended', null, { timeout: 15000 }).catch(() => {});
    const after = await seen(page);
    check(`guest ${label} is told the room has ended`, after.states[after.states.length - 1] === 'ended' && same(after.ends, [{ reason: 'closed' }]), { states: after.states, ends: after.ends });
    check(`guest ${label} saw no error and does not try to come back`, after.guestErrors.length === 0 && !after.states.slice(after.states.lastIndexOf('ended')).includes('reconnecting'), { states: after.states, errors: after.guestErrors });
  }
  const hostSeen = await seen(hostPage);
  check('the host saw no errors', hostSeen.hostErrors.length === 0, hostSeen.hostErrors);
  const late = await join(guestA, opened.code, 'hi');
  check('the code is free again after closing: joining fails with peer-unavailable', late.ok === false && late.code === 'peer-unavailable', late);

  check('no page errors', problems.length === 0, problems);
} catch (err) {
  check('spec ran to the end', false, String(err?.stack || err));
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
  signal.server.closeAllConnections?.();
  await new Promise((resolve) => signal.server.close(() => resolve(undefined)));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
