#!/usr/bin/env node
// The Library screen (History · Phrasebook · Glossary · Memory) in a real browser, in demo mode.
//
//   node test/e2e/view-library.spec.mjs      exits 0 when every line is PASS, 1 otherwise
//
// Demo mode (?demo) gives an in-memory database that the Library fills with sample sessions, phrases, terms
// and translation-memory entries, so nothing here needs a microphone, keys or the internet.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const WEB = fileURLToPath(new URL('../../web', import.meta.url));

let failed = 0;
/** @param {string} name @param {boolean} ok @param {unknown} [detail] */
function check(name, ok, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== undefined ? `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

const server = await serve({ port: 0, root: WEB, quiet: true });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, locale: 'en-US', acceptDownloads: true });
const page = await context.newPage();
page.setDefaultTimeout(8000);

/** @type {string[]} */ const pageErrors = [];
/** @type {string[]} */ const consoleErrors = [];
/** @type {string[]} */ const missing = [];
/** Files that are not there yet and are not the Library's (other units are still landing their modules). */
/** @type {string[]} */ const foreign404 = [];
/** @type {string[]} */ const own404 = [];
page.on('pageerror', (err) => pageErrors.push(err.message));
page.on('response', (res) => {
  if (res.status() < 400) return;
  (/\/views\/library|view-library|locales\//.test(res.url()) ? own404 : foreign404).push(`${res.status()} ${res.url()}`);
});
page.on('console', (msg) => {
  const text = msg.text();
  if (text.includes('[i18n] missing message')) { missing.push(text); return; }
  if (msg.type() !== 'error') return;
  if (/Failed to load resource/.test(text)) return;   // judged by URL through the response listener above
  consoleErrors.push(text);
});

const base = `${server.url.replace(/\/$/, '')}/?demo&skipOnboarding`;
const panel = '#library-panel';
const sheet = 'dialog.sheet[open]';
const count = (selector) => page.locator(selector).count();
/** Wait until a selector matches exactly n elements. */
async function waitCount(selector, n) {
  try {
    await page.waitForFunction(([sel, want]) => document.querySelectorAll(sel).length === want, [selector, n]);
    return true;
  } catch {
    return false;
  }
}
const confirm = async () => { await page.click(`${sheet} .sheet-foot .btn-danger`); await page.waitForSelector(sheet, { state: 'detached' }); };
const undo = async () => { await page.click('.toast button'); };

try {
  // ---- History -------------------------------------------------------------------------------------
  await page.goto(`${base}#/library`);
  await page.waitForSelector(`${panel} .library-session`);
  check('history: opens on the History tab', await page.getAttribute('#library-tab-history', 'aria-selected') === 'true');
  check('history: six sample sessions under day headings', await waitCount('.library-session', 6) && await count('.library-day') >= 3, await count('.library-session'));
  check('history: first day is Today', (await page.textContent('.library-day'))?.trim() === 'Today');
  await page.waitForFunction(() => !document.querySelector('.library-session-preview .skeleton'));
  check('history: previews carry the language of the line', await page.getAttribute('.library-session[data-id="demo-s-talk"] .library-session-preview span', 'lang') === 'es');
  check('history: line count and duration are shown', /5 lines/.test(await page.textContent('.library-session[data-id="demo-s-station"]') || '')
    && /3 min/.test(await page.textContent('.library-session[data-id="demo-s-station"]') || ''));

  await page.fill('.library-search input', 'PAISES');   // no accent, other case → "países"
  check('history: search ignores case and accents', await waitCount('.library-session', 1) && await count('.library-session[data-id="demo-s-talk"]') === 1);
  check('history: the matching line becomes the preview', /países/.test(await page.textContent('.library-session .library-session-preview') || ''));
  await page.fill('.library-search input', 'स्टेशन');
  const foundHindi = await page.waitForSelector('.library-session[data-id="demo-s-station"]').then(() => true, () => false);
  check('history: search finds translated text in another script', foundHindi && await waitCount('.library-session', 1));
  await page.fill('.library-search input', 'zzzz-nothing');
  await page.waitForSelector(`${panel} .empty`);
  check('history: no result → a way back', await count('.library-session') === 0 && await count(`${panel} .empty button`) === 1);
  await page.click(`${panel} .empty button`);
  check('history: clearing the search restores the list', await waitCount('.library-session', 6));

  await page.click('.library-session[data-id="demo-s-station"]');
  await page.waitForSelector('.library-transcript .bubble');
  check('history: a session opens as a transcript', page.url().endsWith('#/library/history/demo-s-station') && await count('.library-transcript .bubble') === 5);
  check('history: transcript lines carry lang and dir', await page.getAttribute('.library-transcript .bubble .say', 'lang') === 'hi'
    && await page.getAttribute('.library-transcript .bubble .say', 'dir') === 'auto');
  await page.click('.library-detail-actions .btn-primary');
  await page.waitForSelector(sheet);
  check('history: Export opens the export sheet', await count(`${sheet} button`) > 3);
  await page.keyboard.press('Escape');
  await page.waitForSelector(sheet, { state: 'detached' });
  await page.click('.library-transcript .bubble [aria-pressed="false"]');   // star the first line
  await page.waitForSelector('.library-transcript .bubble [aria-pressed="true"]');
  check('history: a line can be starred from the transcript', true);

  await page.click('.library-detail-actions .library-danger');
  await page.waitForSelector(sheet);
  await confirm();
  await page.waitForSelector(`${panel} .library-session`);
  check('history: deleting a session asks first, then returns to the list', await waitCount('.library-session', 5) && page.url().endsWith('#/library/history'));
  await undo();
  check('history: Undo brings the session back', await waitCount('.library-session', 6));

  // ---- tabs ----------------------------------------------------------------------------------------
  await page.focus('#library-tab-history');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector(`${panel} .library-phrase`);
  check('tabs: arrow keys switch tabs and keep the focus', page.url().endsWith('#/library/phrases')
    && await page.getAttribute('#library-tab-phrases', 'aria-selected') === 'true'
    && await page.evaluate(() => document.activeElement?.id) === 'library-tab-phrases');
  check('tabs: only the selected tab is in the tab order', await page.getAttribute('#library-tab-history', 'tabindex') === '-1'
    && await page.getAttribute('#library-tab-phrases', 'tabindex') === '0');

  // ---- Phrasebook ----------------------------------------------------------------------------------
  check('phrases: seven samples plus the line starred a moment ago', await waitCount('.library-phrase', 8), await count('.library-phrase'));
  check('phrases: every card offers Hear it / Say it yourself / Copy / Remove where the device can', await count('.library-phrase .library-phrase-actions button') >= 8 * 2
    && await count('.library-phrase .library-practice') === 8, await count('.library-phrase .library-practice'));
  await page.click('.library-phrase >> nth=0 >> .library-practice');
  await page.waitForSelector(sheet);
  check('phrases: "Say it yourself" opens the practice sheet', true);
  await page.keyboard.press('Escape');
  await page.waitForSelector(sheet, { state: 'detached' });
  await page.click('.library-filter >> nth=-1');   // English → Español
  check('phrases: a language-pair chip filters', await waitCount('.library-phrase', 2) && await page.getAttribute('.library-filter >> nth=-1', 'aria-pressed') === 'true');
  await page.click('.library-filter >> nth=0');
  await waitCount('.library-phrase', 8);
  await page.fill('.library-search input', 'cuenta');
  check('phrases: search filters', await waitCount('.library-phrase', 1));
  await page.fill('.library-search input', '');
  await waitCount('.library-phrase', 8);

  await page.click('.library-toolbar .btn-primary');
  await page.waitForSelector(`${sheet} textarea`);
  const typed = await page.inputValue(`${sheet} textarea`);
  await page.click(`${sheet} .sheet-foot .btn-primary`);
  await page.waitForSelector(sheet, { state: 'detached' });
  check('phrases: a typed phrase is translated and saved first in the list', await waitCount('.library-phrase', 9)
    && (await page.textContent('.library-phrase >> nth=0 >> .library-phrase-src'))?.trim() === typed.trim());

  await page.click('.library-phrase >> nth=0 >> .library-quiet');
  await page.waitForSelector(sheet);
  await confirm();
  check('phrases: removing asks first', await waitCount('.library-phrase', 8));
  await undo();
  check('phrases: Undo brings the phrase back', await waitCount('.library-phrase', 9));

  // ---- Glossary ------------------------------------------------------------------------------------
  await page.click('#library-tab-glossary');
  await page.waitForSelector(`${panel} .library-term`);
  check('glossary: six sample terms, one of them a do-not-translate brand', await waitCount('.library-termlist .library-term', 6)
    && await count('.library-term[data-id="demo-term-brand"] .chip') === 1);
  check('glossary: "Try it" highlights the terms of the sample sentence', await count('.library-try-sentence mark.term') === 4);
  await page.fill('#library-try', 'Is my CARRY-ON allowed? saffron air says yes.');
  await page.waitForFunction(() => document.querySelectorAll('.library-try-sentence mark.term').length === 1);
  check('glossary: "Try it" is instant, ignores case, respects exact-case terms', (await page.textContent('.library-try-sentence mark.term'))?.trim() === 'CARRY-ON');
  await page.fill('#library-try', 'nothing special here');
  await page.waitForSelector('.library-try-out .hint');
  check('glossary: "Try it" says when nothing applies', await count('.library-try-sentence mark.term') === 0);

  await page.click('.library-toolbar .btn-primary');
  await page.waitForSelector(`${sheet} #library-term-source`);
  await page.click(`${sheet} .sheet-foot .btn-primary`);
  check('glossary: an empty term is refused', await page.isVisible(`${sheet} .library-problem`) && await page.getAttribute('#library-term-source', 'aria-invalid') === 'true');
  await page.fill('#library-term-source', 'wi-fi');
  check('glossary: a duplicate is flagged while typing', await page.isVisible(`${sheet} .library-problem`));
  await page.fill('#library-term-source', 'Mumbai Central');
  await page.click(`${sheet} .seg button[data-keep="true"]`);
  check('glossary: "Keep as is" hides the translation field', await page.isHidden('#library-term-target'));
  await page.click(`${sheet} .sheet-foot .btn-primary`);
  await page.waitForSelector(sheet, { state: 'detached' });
  check('glossary: the new term is listed', await waitCount('.library-termlist .library-term', 7));

  const csv = '\uFEFFsource;target;srcLang;tgtLang;note\r\nplatform;प्लेटफ़ॉर्म;en;hi;\r\nWi-Fi;;;;\r\n;orphan;;;\r\n';
  await page.setInputFiles('.library-io input[type=file]', { name: 'terms.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
  await page.waitForSelector(`${sheet} .library-import-go`);
  const stats = await page.locator(`${sheet} .stat-value`).allTextContents();
  check('glossary: CSV preview counts new, replaced and left-out rows (BOM, semicolons)', stats.join(',') === '1,1,1', stats);
  await page.click(`${sheet} .library-import-go`);
  await page.waitForSelector(sheet, { state: 'detached' });
  check('glossary: import adds the new term and replaces the known one', await waitCount('.library-termlist .library-term', 8));

  const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.click('.library-io > button')]);
  check('glossary: export saves a CSV file', /\.csv$/.test(csvDownload.suggestedFilename()));

  await page.click('.library-hero .switch');
  check('glossary: the switch is bound to the setting', await page.evaluate(async () => (await import('/js/core/store.js')).store.get('features.glossary')) === false
    && await count('.library-glossary-body.library-off') === 1);
  await page.click('.library-hero .switch');

  await page.click('.library-term >> nth=0 >> .library-quiet');
  await page.waitForSelector(sheet);
  await confirm();
  check('glossary: deleting a term asks first', await waitCount('.library-termlist .library-term', 7));

  // ---- Memory --------------------------------------------------------------------------------------
  await page.click('#library-tab-memory');
  await page.waitForSelector(`${panel} .library-entry`);
  check('memory: eight sample sentences with statistics', await waitCount('.library-entry', 8)
    && (await page.locator('.library-stat .stat-value').allTextContents()).join(',') === '8,6,20', await page.locator('.library-stat .stat-value').allTextContents());
  await page.fill('.library-search input', 'boarding');
  check('memory: search filters', await waitCount('.library-entry', 1));
  await page.fill('.library-search input', '');
  await waitCount('.library-entry', 8);

  const tmx = `<?xml version="1.0" encoding="UTF-8"?>
<tmx version="1.4"><header srclang="en" datatype="plaintext" segtype="sentence" adminlang="en" o-tmf="x" creationtool="x" creationtoolversion="1"/><body>
<tu><tuv xml:lang="en-US"><seg>Where is the exit?</seg></tuv><tuv xml:lang="hi-IN"><seg>निकास कहाँ है?</seg></tuv></tu>
<tu><tuv xml:lang="en"><seg>Good night.</seg></tuv><tuv xml:lang="es"><seg>Buenas noches.</seg></tuv></tu>
<tu><tuv xml:lang="en"><seg>Only one language here.</seg></tuv></tu>
</body></tmx>`;
  await page.setInputFiles('.library-drop input[type=file]', { name: 'memory.tmx', mimeType: 'application/xml', buffer: Buffer.from(tmx, 'utf8') });
  check('memory: TMX import adds the usable units', await waitCount('.library-entry', 10));
  check('memory: the import reports what was imported and left out', /2 translations imported/.test(await page.textContent('.library-drop [role=status]') || '')
    && /1 left out/.test(await page.textContent('.library-drop [role=status]') || ''), await page.textContent('.library-drop [role=status]'));

  const [tmxDownload] = await Promise.all([page.waitForEvent('download'), page.click('.library-toolbar .btn-outline')]);
  check('memory: export saves a TMX file', /\.tmx$/.test(tmxDownload.suggestedFilename()));

  await page.click('.library-toolbar .library-danger');
  await page.waitForSelector(sheet);
  await confirm();
  await page.waitForSelector(`${panel} .empty`);
  check('memory: Clear asks first and leaves a designed empty state', await count('.library-entry') === 0 && await count('.library-drop') === 1);
  await undo();
  check('memory: Undo restores the memory', await waitCount('.library-entry', 10));

  // ---- privacy notice and empty states --------------------------------------------------------------
  await page.evaluate(async () => (await import('/js/core/store.js')).store.set('privacy.history', false));
  await page.click('#library-tab-history');
  await page.waitForSelector('.library-banner');
  check('history: a calm notice explains that nothing is kept, with a link to the privacy settings',
    await page.getAttribute('.library-banner a', 'href') === '#/settings/privacy');
  await page.click('.library-foot .library-danger');
  await page.waitForSelector(sheet);
  await confirm();
  await page.waitForSelector(`${panel} .empty`);
  check('history: Clear history asks first and leaves a designed empty state', await count('.library-session') === 0 && await count(`${panel} .empty a[href="#/converse"]`) === 1);
  await page.evaluate(async () => (await import('/js/core/store.js')).store.set('privacy.history', true));

  await page.goto(`${base}#/library/history/no-such-session`);
  await page.waitForSelector(`${panel} .empty`);
  check('history: an unknown session is explained, with a way back', await count(`${panel} a[href="#/library/history"]`) >= 1);

  // Touch targets on a phone.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${base}#/library/glossary`);
  await page.waitForSelector(`${panel} .library-term`);
  const small = await page.evaluate(() => [...document.querySelectorAll('#library-panel button, #library-panel a[href], .library-tabs button, #library-panel input:not(.sr-only):not(.switch)')]
    .filter((el) => el.getClientRects().length && !el.closest('[hidden]'))
    .map((el) => ({ el: el.className || el.tagName, h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) }))
    .filter((box) => box.h < 44 || box.w < 44));
  check('phone: every control is at least 44 px', small.length === 0, small);
  check('phone: nothing overflows sideways', await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
} catch (err) {
  check('the script ran to the end', false, String(err?.stack || err));
}

check('no page errors', pageErrors.length === 0, pageErrors);
check('no console errors', consoleErrors.length === 0, consoleErrors);
check('no failed requests for the Library\'s own files', own404.length === 0, own404);
check('no "[i18n] missing message" warnings', missing.length === 0, missing.slice(0, 5));
if (foreign404.length) console.log(`note  ${[...new Set(foreign404)].length} file(s) of other units are not on disk yet: ${[...new Set(foreign404)].join(', ')}`);

await browser.close();
await server.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
