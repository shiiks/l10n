#!/usr/bin/env node
/**
 * End-to-end check of the Text screen (#/text) in demo mode: examples, translation through a session, localisation
 * chips, copy with conversions, phrasebook, details, recent translations, superseded requests, swap, the
 * "Localize quantities" switch, shared text (?text=), history off, phone layout and the mirrored pseudo-locale.
 *
 *   node test/e2e/view-text.spec.mjs        exit code 0 = all passed
 *
 * No internet: every request that is not for the local server is answered with an empty JSON object.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SETTINGS = { langs: { a: 'en', b: 'hi', recent: [] } };

let failures = 0;
/** @param {string} name @param {any} ok @param {string} [detail] */
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ` — ${detail}` : ''}`);
}

const server = await serve({ port: 0, root: path.join(repo, 'web'), quiet: true });
const browser = await chromium.launch();

/** Problems seen on any page: page errors, console errors, missing messages. */
const problems = [];
/** Modules of other units that are not on disk yet (their 404 is reported, not counted against this screen). */
const foreign = new Set();
let foreignErrors = 0;

/**
 * @param {{settings?: any, query?: string, mobile?: boolean, locale?: string}} [opts]
 */
async function open(opts = {}) {
  const context = await browser.newContext({
    viewport: opts.mobile ? { width: 360, height: 740 } : { width: 1280, height: 900 },
    isMobile: Boolean(opts.mobile), hasTouch: Boolean(opts.mobile), locale: 'en-US', timezoneId: 'Asia/Kolkata',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.addInitScript((value) => {
    try { if (!localStorage.getItem('l10n.v2')) localStorage.setItem('l10n.v2', value); } catch { /* storage blocked */ }
  }, JSON.stringify(opts.settings || SETTINGS));
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  page.on('response', (response) => {
    const url = response.url();
    if (response.status() === 404 && /\/js\/(engines|audio|rooms|l10n)\//.test(url)) foreign.add(url.replace(server.url, ''));
  });
  page.on('console', (message) => {
    const text = message.text();
    if (text.includes('[i18n] missing message')) { problems.push(`console: ${text}`); return; }
    if (message.type() !== 'error') return;
    if (/Failed to load resource.*404/.test(text) && /\/js\/(engines|audio|rooms|l10n)\//.test(message.location()?.url || '')) { foreignErrors += 1; return; }
    problems.push(`console error: ${text}`);
  });
  const query = ['demo', 'skipOnboarding', opts.locale ? `locale=${opts.locale}` : '', opts.query || ''].filter(Boolean).join('&');
  await page.goto(`${server.url}/?${query}#/text`, { waitUntil: 'load' });
  await page.waitForSelector('.textview .textview-input');
  return { page, context };
}

const sayText = (page) => page.locator('.textview-say').first().textContent();
/** Wait until the result card shows a settled translation. */
const settled = (page, timeout = 6000) => page.waitForSelector('.textview-outcard:not(.is-busy):not(.is-stale) .textview-say', { timeout });

try {
  // ---- 1. empty state → example → localized result ------------------------------------------------------
  {
    const { page, context } = await open();
    check('empty state: four tappable examples', (await page.locator('.textview-example').count()) === 4);
    check('empty state: placeholder in the result card, no actions', (await page.locator('.textview-placeholder').count()) === 1 && !(await page.locator('.textview-actions').isVisible()));
    check('empty state: the "Localized for" strip names the reader\'s region', /India/.test(await page.locator('.textview-locale-text').textContent()));

    await page.click('[data-example="1"]');
    await settled(page);
    const say = page.locator('.textview-say').first();
    check('example: the translation is the hero, tagged with its language', (await say.getAttribute('lang')) === 'hi' && (await say.getAttribute('dir')) === 'auto' && /बैठक/.test(await say.textContent()));
    check('example: the input holds the message', /3 PM EST/.test(await page.inputValue('.textview-input')));
    check('example: Latin-letter reading under a non-Latin translation', /baithak/.test(await page.locator('.textview-roman .bubble-roman').textContent()));
    check('example: quantities are localised (distance, money, time)', (await page.locator('.textview-chips .adapt').count()) >= 3, `${await page.locator('.textview-chips .adapt').count()} chips`);
    check('example: the ambiguous date is flagged', (await page.locator('.textview-chips .chip-warn').count()) === 1);
    check('example: the detected language is shown on the source button', /English/.test(await page.locator('.textview-in .langbtn-role').textContent()));
    check('example: examples step aside once there is a result', !(await page.locator('.textview-examples').isVisible()));

    await page.click('.textview-copy');
    check('copy: the translation is on the clipboard', (await page.evaluate(() => navigator.clipboard.readText())) === (await sayText(page)));
    await page.click('.textview-convcopy');
    const withConversions = await page.evaluate(() => navigator.clipboard.readText());
    check('copy with conversions: translation plus converted values', withConversions.startsWith((await sayText(page)).slice(0, 20)) && /8\s*कि/.test(withConversions) && /₹/.test(withConversions), withConversions);

    await page.click('[data-action="star"]');
    await page.waitForSelector('[data-action="star"][aria-pressed="true"]');
    const phrases = await page.evaluate(async () => {
      const { app } = await import('/js/app.js');
      const db = await app.db;
      return db.all('phrases');
    });
    check('phrasebook: saved with both languages and the reading', phrases.length === 1 && phrases[0].target.lang === 'hi' && phrases[0].source.lang === 'en' && Boolean(phrases[0].target.roman), JSON.stringify(phrases[0] || null));

    await page.click('[data-action="details"]');
    await page.waitForSelector('dialog.sheet[open]');
    check('details: the sheet opens', true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog.sheet[open]', { state: 'detached', timeout: 3000 }).catch(() => {});
    check('details: Escape closes it', (await page.locator('dialog.sheet[open]').count()) === 0);

    await page.waitForSelector('.textview-recent-item', { timeout: 6000 });
    check('recent: the translation is remembered', (await page.locator('.textview-recent-item').count()) === 1);

    // ---- 2. typing: a newer request supersedes an older one ---------------------------------------------
    await page.fill('.textview-input', 'First thought');
    await page.waitForTimeout(650);                       // the pause passes: the first request is on its way
    await page.fill('.textview-input', 'Second thought entirely');
    check('typing: the previous translation stays, dimmed, while a new one is made', (await page.locator('.textview-outcard.is-stale .textview-say').count()) === 1);
    await page.waitForFunction(() => document.querySelector('.textview-outcard:not(.is-busy):not(.is-stale) .textview-say')?.textContent === 'Second thought entirely', null, { timeout: 6000 });
    check('typing: only the latest request is shown', (await sayText(page)) === 'Second thought entirely');

    await page.fill('.textview-input', 'Right now please');
    const started = Date.now();
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => document.querySelector('.textview-outcard:not(.is-stale) .textview-say')?.textContent === 'Right now please', null, { timeout: 6000 });
    check('Ctrl+Enter translates without waiting for the pause', Date.now() - started < 950, `${Date.now() - started} ms`);

    await page.fill('.textview-input', 'Line one\nLine two');
    await page.waitForFunction(() => document.querySelector('.textview-outcard:not(.is-stale) .textview-say')?.textContent === 'Line one\nLine two', null, { timeout: 6000 });
    check('line breaks are kept', (await page.locator('.textview-say').evaluate((el) => getComputedStyle(el).whiteSpace)) === 'pre-wrap');

    // ---- 3. clear, restore from recent, swap ------------------------------------------------------------
    await page.click('.textview-clear');
    check('clear: empty input, examples are back', (await page.inputValue('.textview-input')) === '' && (await page.locator('.textview-examples').isVisible()) && (await page.locator('.textview-say').count()) === 0);

    const recentCount = await page.locator('.textview-recent-item').count();
    check('recent: typed translations were added', recentCount >= 2, `${recentCount} entries`);
    await page.locator('.textview-recent-item').last().click();
    await settled(page);
    check('recent: tapping an entry restores text and translation', /3 PM EST/.test(await page.inputValue('.textview-input')) && /बैठक/.test(await sayText(page)));

    const translation = await sayText(page);
    await page.click('.textview-swap');
    check('swap: the translation moves into the input', (await page.inputValue('.textview-input')) === translation);
    check('swap: the languages change places', (await page.locator('.textview-in .langbtn-name').getAttribute('lang')) === 'hi' && (await page.locator('.textview-outcard .langbtn-name').getAttribute('lang')) === 'en');
    await page.click('.textview-swap');
    await page.click('.textview-clear');

    // ---- 4. the switch, the idiom, cleanup --------------------------------------------------------------
    await page.click('[data-example="4"]');
    await page.waitForSelector('.textview-chips .chip-ok', { timeout: 6000 });
    check('idiom: meaning check and interpreter\'s note arrive after the translation', (await page.locator('.textview-out .bubble-note').count()) === 1);

    await page.click('.textview-clear');
    await page.click('[data-example="2"]');
    await settled(page);
    check('recipe: temperature and weight are converted', (await page.locator('.textview-chips .adapt').count()) === 2);
    await page.locator('.textview-switch .switch').click();
    await page.waitForFunction(() => !document.querySelector('.textview-chips .adapt') && document.querySelector('.textview-outcard:not(.is-busy):not(.is-stale) .textview-say'), null, { timeout: 6000 });
    check('switch off: quantities stay as written, and the setting is stored', (await page.evaluate(async () => (await import('/js/core/store.js')).store.get('features.adapt'))) === false && (await page.locator('.textview-locale.is-off').count()) === 1);
    await page.locator('.textview-switch .switch').click();
    await page.waitForSelector('.textview-chips .adapt', { timeout: 6000 });
    check('switch on: conversions come back', true);

    const unnamed = await page.evaluate(() => [...document.querySelectorAll('.textview button, .textview a, .textview textarea, .textview input')]
      .filter((el) => el.getClientRects().length && !(el.textContent.trim() || el.getAttribute('aria-label') || el.closest('label')?.textContent.trim()))
      .map((el) => el.outerHTML.slice(0, 80)));
    check('every control has an accessible name', unnamed.length === 0, unnamed.join(' | '));

    await page.goto(`${server.url}/?demo&skipOnboarding#/converse`);
    await page.waitForSelector('.converse');
    await page.goto(`${server.url}/?demo&skipOnboarding#/text`);
    check('leaving and coming back works', Boolean(await page.waitForSelector('.textview .textview-input')));
    await context.close();
  }

  // ---- 5. text handed over by another app (?text=) ------------------------------------------------------
  {
    const { page, context } = await open({ query: `text=${encodeURIComponent('Shared from another app')}` });
    await settled(page);
    check('shared text lands in the input and is translated', (await page.inputValue('.textview-input')) === 'Shared from another app' && (await sayText(page)) === 'Shared from another app');
    await context.close();
  }

  // ---- 6. history off: nothing is kept ------------------------------------------------------------------
  {
    const { page, context } = await open({ settings: { ...SETTINGS, privacy: { history: false, rememberKeys: true, localOnly: false } } });
    await page.click('[data-example="3"]');
    await settled(page);
    await page.click('.textview-copy');                 // an action that would otherwise remember at once
    await page.waitForTimeout(400);
    const kept = await page.evaluate(async () => {
      const { app } = await import('/js/app.js');
      const db = await app.db;
      return db.get('kv', 'text.recent');
    });
    check('history off: no recent list on screen, nothing stored', !(await page.locator('.textview-recent').isVisible()) && !kept);
    await context.close();
  }

  // ---- 7. phone: touch targets, no sideways scroll; mirrored pseudo-locale ------------------------------
  for (const locale of ['', 'ar-XB', 'en-XA']) {
    const { page, context } = await open({ mobile: true, locale });
    await page.click('[data-example="1"]');
    await settled(page);
    await page.waitForSelector('.textview-recent-item', { timeout: 6000 });
    const layout = await page.evaluate(() => {
      const small = [...document.querySelectorAll('.textview .btn, .textview .langbtn, .textview-example, .textview-recent-item, .textview-switch, .textview-link')]
        .filter((el) => el.getClientRects().length)
        .filter((el) => { const box = el.getBoundingClientRect(); return box.height < 43.5 || box.width < 43.5; })
        .map((el) => `${el.className} ${Math.round(el.getBoundingClientRect().width)}×${Math.round(el.getBoundingClientRect().height)}`);
      return { small, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, dir: document.documentElement.dir };
    });
    const label = locale || 'en';
    check(`phone (${label}): touch targets are at least 44 px`, layout.small.length === 0, layout.small.join(' | '));
    check(`phone (${label}): nothing scrolls sideways`, layout.overflow <= 0, `${layout.overflow}px`);
    if (locale === 'ar-XB') check('mirrored pseudo-locale: the page is right-to-left', layout.dir === 'rtl');
    await context.close();
  }

  check('no page errors, console errors or missing messages', problems.length === 0, problems.slice(0, 6).join(' || '));
  if (foreign.size) console.log(`NOTE  modules of other units not on disk yet (ignored): ${[...foreign].join(', ')} (${foreignErrors} console message(s))`);
} catch (err) {
  failures += 1;
  console.log(`FAIL  unexpected error — ${err?.stack || err}`);
  if (problems.length) console.log(`      seen before it: ${problems.slice(0, 6).join(' || ')}`);
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
