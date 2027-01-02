// End-to-end check of first-run onboarding and the "Say it yourself" coach, in demo mode (no microphone, keys or network).
// Run: node test/e2e/view-extras.spec.mjs   → prints PASS/FAIL lines, exit code 0/1.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from '../../scripts/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web');
let failed = 0;
const pass = (name) => console.log(`PASS ${name}`);
const fail = (name, detail) => { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); };
/** @param {string} name @param {() => Promise<void>} fn */
async function check(name, fn) {
  try { await fn(); pass(name); } catch (err) { fail(name, String(err?.message || err).split('\n')[0]); }
}
const expect = (ok, message) => { if (!ok) throw new Error(message); };

const server = await serve({ port: 0, root, quiet: true });
const browser = await chromium.launch();
/** Problems seen in any page: page errors, console errors, missing messages. */
const problems = [];

/** @param {{locale?: string, mobile?: boolean}} [opts] */
async function open(opts = {}) {
  const context = await browser.newContext({
    viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1100, height: 820 },
    hasTouch: Boolean(opts.mobile), locale: opts.locale || 'en-IN', timezoneId: 'Asia/Kolkata',
  });
  const page = await context.newPage();
  // Engine modules other units are still writing may be missing; their 404 is not this screen's error.
  const tolerated = new Set();
  page.on('response', (res) => { if (res.status() === 404 && /\/js\/engines\//.test(res.url())) tolerated.add(res.url()); });
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    const text = msg.text();
    if (/\[i18n\] missing message/.test(text)) problems.push(text);
    else if (msg.type() === 'error') {
      const where = msg.location()?.url || '';
      if (/Failed to load resource/.test(text) && (tolerated.has(where) || /\/js\/engines\//.test(where))) return;
      problems.push(`console error: ${text}`);
    }
  });
  return { context, page };
}
const onboarded = (page) => page.evaluate(async () => (await import('/js/core/store.js')).store.get('ui.onboarded'));
const stepName = (page) => page.getAttribute('.onboard', 'data-step');

try {
  // ---------------------------------------------------------------------------------------------
  // Onboarding: the whole flow, by mouse and keyboard
  // ---------------------------------------------------------------------------------------------
  const first = await open();
  const page = first.page;
  await page.goto(`${server.url}/?demo#/converse`);

  await check('onboarding opens on first run as a modal dialog', async () => {
    await page.waitForSelector('.onboard[role="dialog"][aria-modal="true"]', { timeout: 10000 });
    expect(await stepName(page) === 'welcome', 'first step is not the welcome step');
    expect(await page.getAttribute('#app', 'inert') !== null, 'the app behind is not inert');
    expect((await page.textContent('#onboard-title')).trim().length > 0, 'no title');
    expect(await page.locator('.onboard-hero .onboard-hello').count() >= 4, 'greetings missing');
    expect(await page.evaluate(() => document.activeElement?.id) === 'onboard-title', 'focus is not on the heading');
  });

  await check('welcome: the app-language list opens, and Escape closes only the list', async () => {
    await page.click('.onboard-langbtn');
    await page.waitForSelector('dialog[open] [role="listbox"]');
    expect(await page.locator('dialog[open] [role="option"]').count() >= 2, 'no language options');
    expect(await page.getAttribute('dialog[open] [role="option"][data-tag="auto"]', 'aria-selected') === 'true', 'device language is not the selected option');
    expect(await page.locator('dialog[open] .onboard-langmore').count() === 1, 'no way forward for a language that is not listed');
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[open]', { state: 'detached' });
    expect(await page.locator('.onboard').count() === 1, 'Escape in the list closed the onboarding');
    expect(await onboarded(page) === false, 'onboarded was set too early');
  });

  await check('welcome: choosing a language re-renders the flow in place', async () => {
    await page.click('.onboard-langbtn');
    await page.click('dialog[open] [role="option"][data-tag="en"]');
    await page.waitForSelector('dialog[open]', { state: 'detached' });
    expect(await stepName(page) === 'welcome', 'the step changed');
    expect(await page.evaluate(async () => (await import('/js/core/store.js')).store.get('ui.locale')) === 'en', 'ui.locale was not stored');
    expect((await page.textContent('.onboard-langbtn .langbtn-name')).trim() === 'English', 'current language is not shown in its own name');
  });

  await check('pair: both languages are shown and a suggestion is one tap', async () => {
    await page.click('.onboard-next');
    expect(await stepName(page) === 'pair', 'not on the pair step');
    expect(await page.locator('.onboard-pairbtn').count() === 2, 'two language buttons expected');
    const chips = page.locator('.onboard-chip');
    expect(await chips.count() === 3, `three suggestions expected, got ${await chips.count()}`);
    const mine = await page.getAttribute('.onboard-pairbtn[data-side="a"] .langbtn-name', 'lang');
    for (const code of await chips.evaluateAll((els) => els.map((el) => el.dataset.code))) expect(code !== mine, 'own language suggested');
    const target = chips.nth(1);
    const code = await target.getAttribute('data-code');
    await target.click();
    expect(await page.getAttribute(`.onboard-chip[data-code="${code}"]`, 'aria-pressed') === 'true', 'chip not pressed');
    expect(await page.getAttribute('.onboard-pairbtn[data-side="b"] .langbtn-name', 'lang') === code, 'the other language did not change');
    expect(await page.evaluate(async () => (await import('/js/core/store.js')).store.get('langs.b')) === code, 'langs.b not stored');
  });

  await check('pair: the language picker opens from the button and sets the language', async () => {
    await page.click('.onboard-pairbtn[data-side="b"]');
    await page.waitForSelector('dialog[open] .langopt[data-code="ta"]');
    await page.click('dialog[open] .langopt[data-code="ta"]');
    await page.waitForSelector('dialog[open]', { state: 'detached' });
    expect(await page.getAttribute('.onboard-pairbtn[data-side="b"] .langbtn-name', 'lang') === 'ta', 'picked language not shown');
    await page.click('.onboard-chip >> nth=0');
  });

  await check('a new interface language redraws the flow where it is, in its direction', async () => {
    await page.evaluate(async () => { const { i18n } = await import('/js/core/i18n.js'); await i18n.setLocale('ar-XB'); });
    expect(await page.getAttribute('.onboard', 'dir') === 'rtl', 'the flow did not switch direction');
    expect(await stepName(page) === 'pair', 'the step was lost');
    expect(await page.locator('.onboard-chip').count() === 3, 'the step was not redrawn');
    await page.evaluate(async () => { const { i18n } = await import('/js/core/i18n.js'); await i18n.setLocale('en'); });
    expect(await page.getAttribute('.onboard', 'dir') === 'ltr', 'the flow did not switch back');
    expect((await page.textContent('.onboard-next')).trim() === 'Continue', 'texts were not redrawn');
  });

  await check('localize: quantities are converted by the real engine', async () => {
    await page.keyboard.press('ArrowRight');
    expect(await stepName(page) === 'localize', 'ArrowRight did not go forward');
    const chips = await page.locator('.onboard-sample .adapt').count();
    expect(chips >= 2, `expected at least two adaptation chips, got ${chips}`);
    const to = await page.textContent('.onboard-sample .adapt >> nth=0 >> .adapt-to');
    expect(/km/.test(to), `5 miles should become kilometres in India, got "${to}"`);
    expect(await page.locator('.onboard-promise').count() === 2, 'two promises expected');
    await page.keyboard.press('ArrowLeft');
    expect(await stepName(page) === 'pair', 'ArrowLeft did not go back');
    await page.click('.onboard-next');
    await page.click('.onboard-next');
    expect(await stepName(page) === 'demo', 'not on the last step');
  });

  await check('demo: the sample conversation plays, can be stopped, and never asks for the microphone', async () => {
    await page.waitForFunction(() => document.querySelectorAll('.onboard-stream .bubble:not(.interim)').length >= 1, null, { timeout: 15000 });
    expect(await page.getAttribute('.onboard-stream .bubble .say', 'dir') === 'auto', 'translated line has no dir');
    expect(Boolean(await page.getAttribute('.onboard-stream .bubble .say', 'lang')), 'translated line has no lang');
    await page.click('.onboard-demo-toggle');
    expect(await page.locator('.onboard-stream .bubble.interim').count() === 0, 'a half-finished line was left behind');
    const count = await page.locator('.onboard-stream .bubble').count();
    await page.waitForTimeout(900);
    expect(await page.locator('.onboard-stream .bubble').count() === count, 'the sample went on after Stop');
    expect(await page.locator('.onboard-privacy').count() === 1, 'no microphone note');
    expect(await page.locator('.onboard-start').count() === 1 && await page.locator('.onboard-explore').count() === 1, 'two ways out expected');
  });

  await check('focus stays inside the flow', async () => {
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.onboard'))), `focus left the flow after ${i + 1} tabs`);
    }
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.onboard'))), 'focus left the flow backwards');
  });

  await check('"Start talking" finishes: flag set, overlay gone, conversation screen open', async () => {
    await page.click('.onboard-start');
    await page.waitForSelector('.onboard', { state: 'detached' });
    expect(await onboarded(page) === true, 'ui.onboarded is not true');
    expect(await page.getAttribute('#app', 'inert') === null, 'the app is still inert');
    expect(new URL(page.url()).hash.startsWith('#/converse'), 'not on the conversation screen');
    await page.waitForTimeout(700);   // the store saves after a short pause
    await page.reload();
    await page.waitForSelector('html[data-ready="1"]');
    await page.waitForTimeout(500);
    expect(await page.locator('.onboard').count() === 0, 'onboarding came back after a reload');
  });
  await first.context.close();

  // ---------------------------------------------------------------------------------------------
  // Skip, and the mirrored layout on a phone
  // ---------------------------------------------------------------------------------------------
  const second = await open({ mobile: true });
  await second.page.goto(`${server.url}/?demo&locale=ar-XB#/converse`);
  await check('right-to-left: mirrored, arrow keys follow the reading direction, swipe turns the page', async () => {
    const p = second.page;
    await p.waitForSelector('.onboard');
    expect(await p.getAttribute('.onboard', 'dir') === 'rtl', 'overlay is not rtl');
    await p.keyboard.press('ArrowLeft');
    expect(await stepName(p) === 'pair', 'ArrowLeft should go forward in rtl');
    await p.keyboard.press('ArrowRight');
    expect(await stepName(p) === 'welcome', 'ArrowRight should go back in rtl');
    // A drag towards the end edge (to the right in rtl) goes forward.
    await p.evaluate(() => {
      const el = document.querySelector('.onboard');
      const fire = (type, x) => el.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: 300, bubbles: true }));
      fire('pointerdown', 100);
      fire('pointerup', 260);
    });
    expect(await stepName(p) === 'pair', 'swipe did not turn the page');
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow <= 0, `page is ${overflow}px wider than the screen`);
  });
  await check('reduced motion: the sample waits for Play', async () => {
    const calm = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'America/New_York' });
    const p = await calm.newPage();
    p.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
    p.on('console', (msg) => { if (/\[i18n\] missing message/.test(msg.text())) problems.push(msg.text()); });
    await p.goto(`${server.url}/?demo#/converse`);
    await p.waitForSelector('.onboard');
    for (let i = 0; i < 2; i += 1) await p.click('.onboard-next');
    // In the United States the sample is metric and comes back in miles, dollars and Fahrenheit.
    expect(/mi/.test(await p.textContent('.onboard-sample .adapt >> nth=0 >> .adapt-to')), 'kilometres should become miles in the US');
    await p.click('.onboard-next');
    await p.waitForTimeout(1200);
    expect(await p.locator('.onboard-stream .bubble').count() === 0, 'the sample started by itself');
    expect(await p.locator('.onboard-demo-idle').count() === 1, 'no idle state');
    await p.click('.onboard-demo-toggle');
    await p.waitForSelector('.onboard-stream .bubble', { timeout: 8000 });
    await p.click('.onboard-explore');
    await p.waitForSelector('.onboard', { state: 'detached' });
    expect(await onboarded(p) === true, 'ui.onboarded is not true after "Explore on my own"');
    await calm.close();
  });

  await check('Escape skips and is remembered', async () => {
    const p = second.page;
    await p.keyboard.press('Escape');
    await p.waitForSelector('.onboard', { state: 'detached' });
    expect(await onboarded(p) === true, 'ui.onboarded is not true after skipping');
  });
  await second.context.close();

  // ---------------------------------------------------------------------------------------------
  // Practice: "Say it yourself"
  // ---------------------------------------------------------------------------------------------
  const third = await open({ mobile: true });
  const coach = third.page;
  await coach.goto(`${server.url}/?demo&skipOnboarding#/converse`);
  await coach.waitForSelector('html[data-ready="1"]');
  const phrase = { text: 'नमस्ते! यहाँ से रेलवे स्टेशन कितनी दूर है?', lang: 'hi', roman: 'namaste! yahaan se railway station kitni door hai?' };

  await check('practice opens in a sheet with the phrase, its reading and the voice buttons', async () => {
    expect(await coach.locator('.onboard').count() === 0, 'onboarding shown despite skipOnboarding');
    await coach.evaluate(async (sample) => {
      const { app } = await import('/js/app.js');
      const { openPractice } = await import('/js/ui/practice.js');
      window.__practice = openPractice(app, sample);
    }, phrase);
    await coach.waitForSelector('dialog[open] .practice');
    expect(await coach.getAttribute('.practice-phrase', 'lang') === 'hi', 'phrase has no lang');
    expect(await coach.getAttribute('.practice-phrase', 'dir') === 'auto', 'phrase has no dir');
    expect((await coach.textContent('.practice-phrase')) === phrase.text, 'phrase text changed');
    expect((await coach.textContent('.practice-roman')) === phrase.roman, 'reading missing');
    await coach.waitForSelector('.practice-voice [data-voice="normal"]:not([disabled])');
    expect(await coach.locator('.practice-voice [data-voice="slow"]').count() === 1, 'no "Slowly" button');
    expect(await coach.locator('.practice-result:not([hidden])').count() === 0, 'a result is shown before any attempt');
  });

  await check('practice: Listen plays and returns to rest', async () => {
    await coach.click('.practice-voice [data-voice="normal"]');
    await coach.waitForSelector('.practice-voice [data-voice="normal"][aria-pressed="true"]');
    await coach.waitForSelector('.practice-voice [data-voice="normal"][aria-pressed="false"]', { timeout: 6000 });
  });

  await check('practice: a first attempt is scored, words are marked, the heard text is shown', async () => {
    await coach.waitForSelector('.practice .mic:not([disabled])');
    await coach.click('.practice .mic');
    await coach.waitForSelector('.practice .mic[data-phase="listening"]');
    await coach.waitForSelector('.practice-result:not([hidden]) .practice-ring-number', { timeout: 12000 });
    const shown = await coach.textContent('.practice-ring-number');
    expect(/\d/.test(shown) && /%/.test(shown), `score is not a percentage: "${shown}"`);
    expect(await coach.locator('.practice-word.is-missed').count() === 1, 'one missed word expected on the first sample attempt');
    expect(await coach.locator('.practice-word.is-said').count() >= 5, 'said words are not marked');
    expect((await coach.textContent('.practice-phrase')) === phrase.text, 'marking changed the phrase text');
    expect(await coach.getAttribute('.practice-heard-text', 'lang') === 'hi', 'heard text has no lang');
    expect((await coach.textContent('.practice-cheer')).trim().length > 0, 'no encouragement');
    expect(await coach.locator('.practice-best').count() === 1, 'best score missing');
    expect(await coach.getAttribute('.practice .mic', 'data-phase') === 'idle', 'microphone still active');
  });

  await check('practice: "Try again" improves the score and the best score follows', async () => {
    const before = await coach.textContent('.practice-best');
    await coach.click('.practice-retry');
    await coach.waitForFunction(() => document.querySelectorAll('.practice-word.is-missed').length === 0 && document.querySelector('.practice .mic')?.dataset.phase === 'idle', null, { timeout: 12000 });
    expect(/100/.test(await coach.textContent('.practice-ring-number')), 'second sample attempt should be complete');
    const after = await coach.textContent('.practice-best');
    expect(after !== before && /100/.test(after), `best score did not follow: "${before}" → "${after}"`);
    expect(await coach.getAttribute('.practice-score', 'data-band') === 'great', 'wrong band');
  });

  await check('practice: closing the sheet stops everything', async () => {
    await coach.click('.practice .mic');
    await coach.waitForSelector('.practice .mic[data-phase="listening"]');
    await coach.keyboard.press('Escape');
    await coach.waitForSelector('dialog[open]', { state: 'detached' });
    expect(await coach.evaluate(() => window.__practice.closed.then(() => true)), 'sheet handle did not resolve');
  });

  await check('practice: without speech recognition for the language it says so and stays useful', async () => {
    await coach.evaluate(async () => {
      const { app } = await import('/js/app.js');
      const { openPractice } = await import('/js/ui/practice.js');
      app.demo = false;
      try { window.__practice = openPractice(app, { text: 'nuqneH', lang: 'tlh' }); } finally { app.demo = true; }
    });
    await coach.waitForSelector('dialog[open] .practice-only', { timeout: 10000 });
    expect(await coach.locator('.practice .mic').count() === 0, 'a microphone is offered although nothing can listen');
    expect((await coach.textContent('.practice-only')).trim().length > 20, 'no explanation');
    await coach.keyboard.press('Escape');
    await coach.waitForSelector('dialog[open]', { state: 'detached' });
  });
  await third.context.close();

  await check('no page errors, console errors or missing messages', async () => {
    expect(problems.length === 0, problems.slice(0, 5).join(' | '));
  });
} catch (err) {
  fail('run', String(err?.stack || err));
} finally {
  await browser.close();
  await server.close();
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
