#!/usr/bin/env node
// Settings screen, end to end, in demo mode (no microphone, no keys, no internet).
//
//   node test/e2e/view-settings.spec.mjs      exits 0 when every line is PASS, 1 otherwise
//
// Every request that leaves the test server is answered locally: the two key tests get a scripted provider answer,
// everything else an empty JSON object.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const ROOT = fileURLToPath(new URL('../../web', import.meta.url));
/** Modules other units are still writing: a 404 for one of these is the "not part of this build" path, not a bug. */
const OPTIONAL = /\/js\/(engines\/mt-device|ui\/diagnostics|ui\/selflocalize|l10n\/adapt|l10n\/romanize)\.js$/;

let passed = 0;
let failed = 0;
/** @param {string} name @param {unknown} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? ` — ${detail}` : ''}`);
}

const server = await serve({ port: 0, root: ROOT, quiet: true });
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const problems = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l10n-settings-'));

/** @param {import('playwright').BrowserContextOptions} [options] */
async function openContext(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'Asia/Kolkata', acceptDownloads: true, ...options });
  await context.route((url) => !url.href.startsWith(server.url), (route) => {
    const url = route.request().url();
    if (url.includes('generativelanguage.googleapis.com')) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"models":[{"name":"models/test"}]}' });
    if (url.includes('api.anthropic.com')) {
      return route.fulfill({ status: 401, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' });
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error' && msg.type() !== 'warning') return;
    const from = msg.location()?.url || '';
    if (OPTIONAL.test(from)) return;
    if (from.startsWith('https://api.anthropic.com/') && /\b401\b/.test(msg.text())) return;   // the scripted "wrong key" answer
    problems.push(`console ${msg.type()}: ${msg.text()} (${from})`);
  });
  return { context, page };
}

/** @param {import('playwright').Page} page @param {string} route @param {string} [query] */
async function go(page, route, query = '') {
  await page.goto(`${server.url}/?demo&skipOnboarding${query}#/${route}`);
  await page.waitForSelector('.settings-sections .settings-group, .settings-index, .settings-sections .settings-about, .settings-sections .empty, .settings-diagnostics', { timeout: 15000 });
}
/** Saved settings as the store wrote them. @param {import('playwright').Page} page */
const saved = async (page) => {
  await page.waitForTimeout(220);   // the store saves 120 ms after the last change
  return page.evaluate(() => JSON.parse(localStorage.getItem('l10n.v2') || '{}'));
};
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

try {
  // ---- desktop: shell, general, pickers, preview ------------------------------------------------------------
  const { context, page } = await openContext();
  await go(page, 'settings');
  check('desktop #/settings shows the first section', await page.locator('.settings-pane[data-section="general"]').count() === 1);
  check('navigation lists eight sections', await page.locator('.settings-nav a').count() === 8);
  check('current section is marked', await page.locator('.settings-nav a[aria-current="true"]').getAttribute('data-section') === 'general');
  check('live preview shows six samples', await page.locator('.settings-tile').count() === 6);
  check('app language list offers "same as device" and English', await page.locator('[data-sid="ui.locale"] [role="radio"]').count() >= 2);

  await page.locator('[data-sid="locale.measurement"] [role="radio"]', { hasText: 'Metric' }).click();
  check('choosing Metric is saved', (await saved(page)).locale?.measurement === 'metric');
  check('preview follows the measurement system', /km/.test(await page.locator('.settings-tile[data-tile="distance"]').innerText()));
  check('radio state is exposed', await page.locator('[data-sid="locale.measurement"] [aria-checked="true"]').innerText() === 'Metric');
  await page.keyboard.press('ArrowRight');
  check('arrow keys move between choices', (await saved(page)).locale?.measurement === 'us');

  await page.locator('[data-sid="locale.region"]').click();
  await page.waitForSelector('dialog.settings-picker[open]');
  const allRegions = await page.locator('.settings-picker-opt').count();
  await page.keyboard.type('ind');
  const filtered = await page.locator('.settings-picker-opt').count();
  check('region list renders a page at a time and filters', allRegions > 20 && allRegions <= 61 && filtered > 0 && filtered < 12, `${allRegions} → ${filtered}`);
  await page.locator('.settings-picker-opt', { hasText: /^India/ }).first().click();
  await page.waitForSelector('dialog.settings-picker', { state: 'detached' });
  await page.waitForFunction(() => /India/.test(document.querySelector('[data-sid="locale.region"]')?.textContent || ''));
  check('region is saved', (await saved(page)).locale?.region === 'IN');
  check('focus returns to the control after the screen re-renders', await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.dataset?.sid === 'locale.region'));
  check('price follows the region', /₹/.test(await page.locator('.settings-tile[data-tile="price"]').innerText()), await page.locator('.settings-tile[data-tile="price"]').innerText());

  const started = Date.now();
  await page.locator('[data-sid="locale.timeZone"]').click();
  await page.waitForSelector('dialog.settings-picker[open] .settings-picker-opt');
  const opened = Date.now() - started;
  check('time-zone picker opens quickly', opened < 1500, `${opened} ms`);
  await page.keyboard.type('tokyo');
  check('time zones filter by city', await page.locator('.settings-picker-opt').count() === 1);
  await page.keyboard.press('Enter');
  await page.waitForSelector('dialog.settings-picker', { state: 'detached' });
  check('time zone is saved', (await saved(page)).locale?.timeZone === 'Asia/Tokyo');
  await page.locator('[data-sid="locale.timeZone"]').click();
  await page.keyboard.type('zzzz');
  check('picker has an empty state', await page.locator('.settings-picker-none').isVisible());
  await page.keyboard.press('Escape');   // in a search field the first Escape clears the text, the next one closes
  if (await page.locator('dialog.settings-picker[open]').count()) await page.keyboard.press('Escape');
  await page.waitForSelector('dialog.settings-picker', { state: 'detached' });

  // ---- features --------------------------------------------------------------------------------------------
  await go(page, 'settings/features');
  check('notes say they need a key, with a way forward', await page.locator('[data-needs="key"] a[href="#/settings/engines?focus=keys.gemini"]').count() === 1);
  await page.locator('[data-sid="features.verify"]').check();
  check('meaning check switch is saved', (await saved(page)).features?.verify === true);
  check('glossary and memory link to the library', await page.locator('a[href="#/library/glossary"]').count() === 1 && await page.locator('a[href="#/library/memory"]').count() === 1);

  // ---- engines & keys --------------------------------------------------------------------------------------
  await page.locator('[data-needs="key"] a').click();
  await page.waitForSelector('.settings-pane[data-section="engines"] .settings-provider');
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.activeElement)?.dataset?.sid === 'keys.gemini');
  check('deep link focuses the key field', true);
  check('summary shows three stages', await page.locator('.settings-stage').count() === 3);
  check('three engine tabs', await page.locator('.settings-engine-tabs [role="tab"]').count() === 3);
  await page.locator('[role="tab"][data-kind="mt"]').click();
  check('translation engines are listed, the saved one checked', await page.locator('[data-sid="engines.mt"] [role="radio"][aria-checked="true"]').count() === 1
    && await page.locator('[data-sid="engines.mt"] [role="radio"]').count() >= 3);
  await page.locator('[data-fix="keys.anthropic"]').first().click();
  check('"Add key" jumps to the key field', await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.dataset?.sid === 'keys.anthropic'));

  check('test is disabled without a key', await page.locator('[data-test="gemini"]').isDisabled());
  await page.locator('[data-sid="keys.gemini"]').fill('AIza-test-key');
  check('key is saved as typed', (await saved(page)).keys?.gemini === 'AIza-test-key');
  await page.locator('[data-test="gemini"]').click();
  await page.waitForSelector('[data-provider="gemini"] [data-verdict]');
  check('a working key is reported with its round-trip time', await page.locator('[data-provider="gemini"] [data-verdict="ok"]').count() === 1
    && /\d/.test(await page.locator('[data-provider="gemini"] [data-verdict]').innerText()));
  await page.locator('[data-sid="keys.anthropic"]').fill('sk-ant-wrong');
  await page.locator('[data-test="anthropic"]').click();
  await page.waitForSelector('[data-provider="anthropic"] [data-verdict]');
  check('a rejected key shows the provider\'s words', await page.locator('[data-provider="anthropic"] [data-verdict="invalid"]').count() === 1
    && /invalid x-api-key/.test(await page.locator('[data-provider="anthropic"] .settings-provider-msg').innerText()));
  check('one provider\'s verdict survives typing another provider\'s key', await page.locator('[data-provider="gemini"] [data-verdict="ok"]').count() === 1);
  check('key fields are hidden until shown', await page.locator('[data-sid="keys.gemini"]').getAttribute('type') === 'password');
  await page.locator('[data-provider="gemini"] button[aria-pressed]').click();
  check('show/hide reveals the key', await page.locator('[data-sid="keys.gemini"]').getAttribute('type') === 'text');

  await page.locator('[data-sid="privacy.localOnly"]').check();
  await page.waitForSelector('[data-sid="engines.mt"] [role="radio"][aria-disabled="true"]');
  check('the lock disables cloud engines with a reason', /device/i.test(await page.locator('[data-sid="engines.mt"] [role="radio"][aria-disabled="true"]').first().innerText()));
  await page.locator('[data-sid="privacy.localOnly"]').uncheck();
  await page.locator('[data-sid="engines.mode"] [role="radio"]', { hasText: 'Live' }).click();
  check('default mode is saved', (await saved(page)).engines?.mode === 'realtime');
  await page.locator('[data-sid="engines.mode"] [role="radio"]', { hasText: 'Standard' }).click();

  await page.locator('[data-sid="engines.boxUrl"]').fill('not an address');
  await page.locator('[data-action="box-connect"]').click();
  await page.waitForSelector('[data-box="failed"]');
  check('a bad box address gets a helpful failure', await page.locator('[data-box="failed"] li').count() >= 1);
  await page.locator('[data-sid="engines.boxUrl"]').fill('');
  await page.locator('[data-sid="engines.boxUrl"]').blur();
  await page.locator('#settings-advanced summary').click();
  check('advanced options open', await page.locator('[data-sid="engines.tokenEndpoint"]').isVisible());

  // ---- audio -----------------------------------------------------------------------------------------------
  await go(page, 'settings/audio');
  await page.locator('[data-sid="audio.rate"]').focus();
  await page.keyboard.press('ArrowRight');
  check('speaking speed is saved while moving', Math.abs((await saved(page)).audio?.rate - 1.05) < 0.001);
  check('speed is announced as text', /1\.05/.test(await page.locator('[data-sid="audio.rate"]').getAttribute('aria-valuetext')));
  check('three audio routes', await page.locator('[data-sid="audio.routing"] [role="radio"]').count() === 3);
  await page.locator('[data-sid="audio.duck"] [role="radio"]', { hasText: 'On' }).click();
  check('ducking is saved', (await saved(page)).audio?.duck === 'on');
  await page.waitForSelector('[data-voice]');
  check('a voice row per language', await page.locator('[data-voice]').count() === 2);

  // ---- appearance ------------------------------------------------------------------------------------------
  await go(page, 'settings/appearance');
  await page.locator('[data-sid="ui.theme"] [role="radio"]', { hasText: 'Dark' }).click();
  check('dark theme applies at once', await page.evaluate(() => document.documentElement.dataset.theme === 'dark'));
  await page.locator('[data-sid="ui.theme"] [role="radio"]', { hasText: 'Light' }).click();
  await page.locator('[data-sid="ui.textScale"]').focus();
  await page.keyboard.press('ArrowRight');
  check('text size applies at once', await page.evaluate(() => document.documentElement.style.getPropertyValue('--scale') === '1.05'));
  await page.locator('[data-sid="ui.contrast"] [role="radio"]', { hasText: 'High' }).click();
  check('high contrast applies at once', await page.evaluate(() => document.documentElement.dataset.contrast === 'high'));
  await page.locator('[data-sid="ui.contrast"] [role="radio"]', { hasText: 'Normal' }).click();

  // ---- privacy: export, import, delete ---------------------------------------------------------------------
  await go(page, 'settings/privacy');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-action="export"]').click()]);
  const exported = path.join(tmp, 'export.json');
  await download.saveAs(exported);
  const backup = JSON.parse(fs.readFileSync(exported, 'utf8'));
  check('export is one backup file with settings and every store', backup.kind === 'l10n-backup' && backup.settings?.locale?.region === 'IN'
    && ['sessions', 'segments', 'phrases', 'terms', 'tm', 'kv'].every((name) => Array.isArray(backup.data?.[name])));
  check('export leaves API keys out', !JSON.stringify(backup).includes('AIza-test-key') && backup.settings.keys === undefined);

  const incoming = path.join(tmp, 'import.json');
  fs.writeFileSync(incoming, JSON.stringify({
    kind: 'l10n-backup', version: 1, exportedAt: '2026-12-24T10:00:00.000Z',
    settings: { features: { verify: false }, keys: { gemini: 'stolen' } },
    data: {
      phrases: [{ id: 'p1', createdAt: 1, source: { lang: 'en', text: 'Hello' }, target: { lang: 'hi', text: 'नमस्ते' } }, { broken: true }],
      terms: [{ id: 't1', source: 'Acme', target: null }],
    },
  }));
  await page.locator('[data-action="import-file"]').setInputFiles(incoming);
  await page.waitForSelector('dialog[open] [data-action="import-confirm"]');
  check('import previews what the file holds', /damaged/.test(await page.locator('dialog[open]').innerText()));
  await page.locator('[data-action="import-confirm"]').click();
  await page.waitForFunction(() => /1 phrase,/.test(document.querySelector('.settings-where')?.textContent || ''));
  const after = await saved(page);
  check('import merges data and settings, never keys', after.features?.verify === false && after.keys?.gemini === 'AIza-test-key');

  const badFile = path.join(tmp, 'bad.json');
  fs.writeFileSync(badFile, '{"hello": "world"}');
  await page.locator('[data-action="import-file"]').setInputFiles(badFile);
  await page.waitForSelector('.toast');
  check('a file that is not a backup is refused', await page.locator('dialog[open]').count() === 0);

  await page.locator('[data-action="delete-all"]').click();
  await page.waitForSelector('dialog[open] .btn-danger');
  await page.locator('dialog[open] .btn-ghost', { hasText: 'Cancel' }).click();
  check('delete asks first and can be cancelled', (await saved(page)).keys?.gemini === 'AIza-test-key');
  await page.locator('[data-action="delete-all"]').click();
  await Promise.all([page.waitForEvent('load'), page.locator('dialog[open] .btn-danger').click()]);
  await page.waitForSelector('.view');
  const wiped = await saved(page);
  check('delete everything erases settings and keys, then restarts', !wiped.keys?.gemini && (wiped.locale?.region || '') === '');

  // ---- about + diagnostics ---------------------------------------------------------------------------------
  await go(page, 'settings/about');
  check('about shows the version and the credits', /\d+\.\d+\.\d+/.test(await page.locator('.settings-about-name').innerText()) && await page.locator('.settings-credits li').count() === 7);
  check('external links are safe', await page.locator('.settings-credits a:not([rel="noopener noreferrer"]), .settings-credits a:not([target="_blank"])').count() === 0);
  check('install row is present', await page.locator('[data-install]').count() === 1);
  await go(page, 'settings/diagnostics');
  check('diagnostics renders or explains itself', await page.locator('.settings-diagnostics, .settings-sections .empty').count() >= 1);
  await go(page, 'settings/nonsense');
  check('an unknown section falls back to the first one', await page.locator('.settings-pane[data-section="general"]').count() === 1);
  await context.close();

  // ---- phone: list first, then a section; long strings and mirrored layout must not overflow -----------------
  const phone = await openContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  await go(phone.page, 'settings');
  check('phone #/settings lists the sections', await phone.page.locator('.settings-index a.row').count() === 8);
  await phone.page.locator('.settings-index a[data-section="engines"]').click();
  await phone.page.waitForSelector('.settings-pane[data-section="engines"] .settings-provider');
  check('phone section opens from the list', await phone.page.locator('.settings-nav a[aria-current="true"]').getAttribute('data-section') === 'engines');
  for (const section of ['general', 'engines', 'audio', 'features', 'appearance', 'privacy', 'about']) {
    await go(phone.page, `settings/${section}`, '&locale=en-XA');
    check(`long strings fit on a phone: ${section}`, await noOverflow(phone.page));
  }
  await go(phone.page, 'settings/general', '&locale=ar-XB');
  check('mirrored layout', await phone.page.evaluate(() => document.documentElement.dir === 'rtl') && await noOverflow(phone.page));
  check('test languages are listed while one is active', await phone.page.locator('[data-sid="ui.locale"] [role="radio"][aria-checked="true"]').count() === 1
    && await phone.page.locator('[data-sid="ui.locale"] [role="radio"]').count() >= 4);
  await phone.context.close();
} catch (err) {
  check('the run completes', false, String(err?.stack || err));
}

check('no page errors, console errors or missing messages', problems.length === 0, problems.slice(0, 8).join(' | '));

await browser.close();
await server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
