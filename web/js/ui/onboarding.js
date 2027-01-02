/**
 * First-run onboarding: the first thirty seconds of the product.
 * Four steps — welcome + app language, who is talking, "it localizes", see it work — shown once, in the user's own
 * language and direction, without asking for anything (no microphone, no account, no keys).
 */
import { h, mount } from '../core/dom.js';
import { t, i18n, fmt } from '../core/i18n.js';
import { icon, logoMark } from './icons.js';
import { langBadge } from './langpicker.js';
import { createBubble, adaptationChip } from './components/segment.js';

/** @typedef {typeof import('../app.js').app} App */

const STEPS = /** @type {const} */ (['welcome', 'pair', 'localize', 'demo']);
/** Lines of the sample conversation shown on the last step. */
const DEMO_LINES = 4;
/** A horizontal drag this long (CSS px) turns the page. */
const SWIPE_PX = 56;

/**
 * "Hello" as content, each in its own language — decoration on the welcome step (never read out, never translated).
 * @type {Array<[code: string, greeting: string]>}
 */
const GREETINGS = [
  ['hi', 'नमस्ते'], ['en', 'Hello'], ['ta', 'வணக்கம்'], ['ar', 'مرحبا'], ['zh-Hans', '你好'], ['es', 'Hola'],
  ['bn', 'নমস্কার'], ['ja', 'こんにちは'], ['fr', 'Bonjour'], ['te', 'నమస్కారం'], ['ru', 'Привет'], ['sw', 'Jambo'],
];

/**
 * The languages a traveller or a neighbour most often needs in a region, most likely first. Regions that are not
 * listed use the languages whose home region it is, then the world's most spoken ones.
 * @type {Record<string, string[]>}
 */
const NEARBY = {
  IN: ['hi', 'en', 'ta', 'bn', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ur'],
  PK: ['ur', 'en', 'pa-Arab', 'ps', 'sd'], BD: ['bn', 'en', 'hi'], NP: ['ne', 'en', 'hi'], LK: ['si', 'ta', 'en'],
  US: ['es', 'zh-Hans', 'vi', 'fr', 'ko', 'hi'], CA: ['fr', 'en', 'zh-Hans', 'pa', 'es'], MX: ['es', 'en', 'fr'],
  GB: ['pl', 'ur', 'fr', 'es', 'pa', 'ar'], IE: ['ga', 'pl', 'fr'], AU: ['zh-Hans', 'ar', 'vi', 'hi'], NZ: ['mi', 'zh-Hans', 'hi'],
  DE: ['en', 'tr', 'ar', 'ru', 'pl'], AT: ['en', 'tr', 'sr'], CH: ['fr', 'it', 'en', 'de'], FR: ['en', 'ar', 'es', 'de'],
  ES: ['en', 'ca', 'fr', 'ar'], IT: ['en', 'ro', 'fr', 'de'], PT: ['en', 'es', 'fr'], NL: ['en', 'de', 'tr', 'ar'], BE: ['fr', 'nl', 'en', 'de'],
  BR: ['en', 'es', 'ja'], AR: ['en', 'pt-BR', 'it'], RU: ['en', 'tt', 'uk', 'kk'], UA: ['en', 'ru', 'pl'], TR: ['en', 'ar', 'ku', 'de'],
  AE: ['ar', 'en', 'hi', 'ur', 'ml'], SA: ['ar', 'en', 'ur', 'hi'], EG: ['ar', 'en', 'fr'], IL: ['he', 'ar', 'en', 'ru'], IR: ['fa', 'en', 'az'],
  CN: ['en', 'zh-Hans', 'ja', 'ko'], TW: ['en', 'zh-Hant', 'ja'], HK: ['en', 'zh-Hant', 'zh-Hans'], JP: ['en', 'zh-Hans', 'ko'], KR: ['en', 'zh-Hans', 'ja'],
  SG: ['zh-Hans', 'ms', 'ta', 'en'], MY: ['ms', 'zh-Hans', 'ta', 'en'], ID: ['en', 'jv', 'zh-Hans'], TH: ['en', 'zh-Hans', 'ms'], VN: ['en', 'zh-Hans', 'ko'], PH: ['en', 'fil', 'es'],
  ZA: ['zu', 'af', 'xh', 'en'], NG: ['ha', 'yo', 'ig', 'en'], KE: ['sw', 'en', 'so'], ET: ['am', 'om', 'en'],
};
const WORLD = ['en', 'es', 'zh-Hans', 'hi', 'ar', 'fr', 'pt-BR', 'ru', 'ja', 'de'];

/**
 * Three likely languages of "the other person" for a device in `region`, never the user's own.
 * @param {App} app @param {string} region @param {string} mine
 * @returns {string[]}
 */
export function suggestLanguages(app, region, mine) {
  const langs = app.langs;
  if (!langs) return [];
  const home = langs.LANGUAGES.filter((lang) => lang.region === region).map((lang) => lang.code);
  const seen = new Set([mine]);
  const out = [];
  for (const code of [...(NEARBY[region] || []), ...(NEARBY[region] ? [] : home), ...WORLD]) {
    if (seen.has(code) || !langs.getLang(code)) continue;
    seen.add(code);
    out.push(code);
    if (out.length === 3) break;
  }
  return out;
}

/** @type {Promise<void>|null} */
let running = null;

/**
 * Show the onboarding flow. Resolves when the user finishes or skips it (either way `ui.onboarded` becomes true).
 * @param {App} app
 * @returns {Promise<void>}
 */
export function startOnboarding(app) {
  if (running) return running;
  running = new Promise((resolve) => {
    run(app, () => { running = null; resolve(); });
  });
  return running;
}

/** @param {App} app @param {() => void} done */
function run(app, done) {
  const { store } = app;
  let index = 0;
  let closed = false;
  /** @type {Array<() => void>} */
  const undo = [];
  /** Teardown of whatever the current step started (the sample conversation). @type {Array<() => void>} */
  let stepUndo = [];
  const opener = /** @type {HTMLElement|null} */ (document.activeElement);

  const titleId = 'onboard-title';
  const stepEl = h('div.onboard-step');
  const bodyEl = h('div.onboard-body', [stepEl]);
  const topEl = h('header.onboard-top');
  const footEl = h('footer.onboard-foot');
  const card = h('div.onboard-card', [topEl, bodyEl, footEl]);
  const el = h('div.onboard', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, [
    h('div.onboard-glow', { 'aria-hidden': 'true' }),
    card,
  ]);

  const reducedMotion = () => store.get('ui.motion') === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sheetOpen = () => Boolean(document.querySelector('dialog[open]'));

  // ---- navigation ----------------------------------------------------------------------------
  /** @param {number} next @param {{focus?: boolean}} [opts] */
  function go(next, opts = {}) {
    if (closed) return;
    const target = Math.max(0, Math.min(STEPS.length - 1, next));
    const forward = target >= index;
    index = target;
    render(forward);
    if (opts.focus !== false) /** @type {HTMLElement|null} */ (el.querySelector(`#${titleId}`))?.focus();
  }

  /** @param {'start'|'explore'|'skip'} how */
  function finish(how) {
    if (closed) return;
    closed = true;
    for (const fn of stepUndo.splice(0)) fn();
    for (const fn of undo.splice(0)) fn();
    store.set('ui.onboarded', true);
    el.remove();
    if (how === 'start') app.router.go('converse');
    if (opener && opener !== document.body && opener.isConnected) opener.focus();
    done();
  }

  // ---- frame ---------------------------------------------------------------------------------
  /** @param {boolean} [forward] */
  function render(forward = true) {
    for (const fn of stepUndo.splice(0)) fn();
    const last = index === STEPS.length - 1;
    el.dir = i18n.dir;
    el.dataset.step = STEPS[index];

    mount(topEl, [
      index > 0
        ? h('button.btn.btn-ghost.btn-icon.onboard-back', { type: 'button', 'aria-label': t('onboard.back'), title: t('onboard.back'), onclick: () => go(index - 1) }, [icon('chevron-left', { class: 'flip-rtl' })])
        : h('span.onboard-back-space', { 'aria-hidden': 'true' }),
      h('button.btn.btn-ghost.onboard-skip', { type: 'button', onclick: () => finish('skip') }, t('onboard.skip')),
    ]);

    stepEl.className = `onboard-step ${forward ? 'from-end' : 'from-start'}`;
    // Restart the entrance animation for the new step.
    stepEl.style.animation = 'none';
    void stepEl.offsetWidth;
    stepEl.style.animation = '';
    mount(stepEl, step[STEPS[index]]());
    bodyEl.scrollTop = 0;

    mount(footEl, [
      h('div.onboard-dots', { role: 'img', 'aria-label': t('onboard.progress', { step: fmt.number(index + 1), total: fmt.number(STEPS.length) }) },
        STEPS.map((name, i) => h('i', { 'aria-current': i === index ? 'true' : null, 'data-step': name }))),
      last
        ? h('div.onboard-ways', [
          h('button.btn.btn-grad.btn-lg.btn-block.onboard-start', { type: 'button', onclick: () => finish('start') }, [icon('mic'), t('onboard.start')]),
          h('button.btn.btn-ghost.btn-block.onboard-explore', { type: 'button', onclick: () => finish('explore') }, t('onboard.explore')),
        ])
        : h('button.btn.btn-primary.btn-lg.btn-block.onboard-next', { type: 'button', onclick: () => go(index + 1) }, [t('onboard.next'), icon('arrow-right', { class: 'flip-rtl' })]),
    ]);
  }

  /** @param {string} key @param {string} [leadKey] */
  const heading = (key, leadKey) => h('div.onboard-head', [
    h('h2.onboard-title', { id: titleId, tabindex: '-1' }, t(key)),
    leadKey ? h('p.onboard-lead', t(leadKey)) : null,
  ]);

  // ---- steps ---------------------------------------------------------------------------------
  const step = {
    welcome() {
      const mine = store.get('langs.a');
      // The user's own greeting sits next to the logo; the rest float around it.
      const ordered = [...GREETINGS].sort((x, y) => Number(y[0] === mine) - Number(x[0] === mine)).slice(0, 6);
      const entry = i18n.available.find((known) => known.tag === i18n.locale);
      const current = entry?.name || i18n.langName(i18n.locale);
      return [
        h('div.onboard-hero', { 'aria-hidden': 'true' }, [
          // The direction sits on an inner element: on the positioned one it would flip which edge "inline-start" is.
          ...ordered.map(([code, word], i) => h(`span.onboard-hello.h${i + 1}`, [h('span', { lang: code, dir: 'auto' }, word)])),
          h('span.onboard-mark', [logoMark(64)]),
        ]),
        h('div.onboard-head.onboard-head-center', [
          h('h2.onboard-title.onboard-name', { id: titleId, tabindex: '-1' }, t('common.appName')),
          h('p.onboard-tagline', t('common.tagline')),
          h('p.onboard-lead', t('onboard.welcome.body')),
        ]),
        h('button.langbtn.onboard-langbtn', {
          type: 'button', 'aria-haspopup': 'dialog', 'aria-label': t('onboard.lang.change', { language: current }), onclick: chooseAppLanguage,
        }, [
          h('span.langdot', { 'aria-hidden': 'true' }, [icon('globe', { class: 'icon-sm' })]),
          h('span.langbtn-text', [
            h('span.langbtn-role', t('onboard.lang.label')),
            h('span.langbtn-name', { lang: i18n.locale.startsWith('en-X') || i18n.locale === 'ar-XB' ? null : i18n.locale }, current),
          ]),
          icon('chevron-down', { class: 'icon-sm' }),
        ]),
      ];
    },

    pair() {
      const a = store.get('langs.a');
      const b = store.get('langs.b');
      const suggestions = suggestLanguages(app, app.region(), a);
      const name = (/** @type {string} */ code) => app.langs?.getLang(code)?.autonym || i18n.langName(code);

      /** @param {'a'|'b'} side @param {string} code @param {string} role */
      const button = (side, code, role) => h(`button.langbtn.side-${side}.onboard-pairbtn`, {
        type: 'button', 'aria-haspopup': 'dialog', 'data-side': side, 'aria-label': t('onboard.pair.change', { role, language: i18n.langName(code) }),
        onclick: async () => {
          const picked = await app.pickLanguage({ value: code, side, title: role });
          if (closed || !picked) return;
          setLanguage(side, picked);
          rerender(`[data-side="${side}"]`);
        },
      }, [
        h(`span.langdot${side === 'b' ? '.b' : ''}`, { 'aria-hidden': 'true' }, langBadge(code)),
        h('span.langbtn-text', [
          h('span.langbtn-role', role),
          h('span.langbtn-name', { lang: code }, name(code)),
        ]),
        icon('chevron-down', { class: 'icon-sm' }),
      ]);

      return [
        heading('onboard.pair.title', 'onboard.pair.lead'),
        h('div.onboard-pair', [
          button('a', a, t('onboard.pair.me')),
          h('span.onboard-pair-link', { 'aria-hidden': 'true' }, [icon('swap')]),
          button('b', b, t('onboard.pair.them')),
        ]),
        suggestions.length ? h('div.onboard-suggest', { role: 'group', 'aria-labelledby': 'onboard-suggest-label' }, [
          h('p.h-label', { id: 'onboard-suggest-label' }, t('onboard.pair.suggest')),
          h('div.onboard-chips', suggestions.map((code) => h('button.onboard-chip', {
            type: 'button', 'aria-pressed': String(code === b), 'data-code': code, title: i18n.langName(code),
            onclick: () => { setLanguage('b', code); app.touchLanguage(code); rerender(`[data-code="${code}"]`); },
          }, [
            h('span.langdot.langdot-sm.b', { 'aria-hidden': 'true' }, langBadge(code)),
            h('span', { lang: code }, name(code)),
            code === b ? icon('check', { class: 'icon-sm' }) : null,
          ]))),
        ]) : null,
      ];
    },

    localize() {
      const sample = localizedSample();
      return [
        heading('onboard.localize.title', 'onboard.localize.lead'),
        sample ? h('article.bubble.b.onboard-sample', [
          h('div.bubble-meta', [h('span.who', t('onboard.localize.said'))]),
          h('p.onboard-sample-text.text', { lang: sample.lang, dir: 'auto' }, sample.text),
          h('p.onboard-sample-get', [icon('sparkles', { class: 'icon-sm' }), h('span', t('onboard.localize.get'))]),
          h('div.bubble-chips.onboard-sample-chips', sample.chips),
        ]) : promise('ruler', 'a', 'onboard.localize.units.title', 'onboard.localize.units.body'),
        h('div.onboard-promises', [
          promise('converse', 'a', 'onboard.localize.hands.title', 'onboard.localize.hands.body'),
          promise('users', 'b', 'onboard.localize.rooms.title', 'onboard.localize.rooms.body'),
        ]),
      ];
    },

    demo() {
      const stream = h('div.onboard-stream', { tabindex: '0', role: 'group', 'aria-label': t('onboard.demo.sample') });
      const spoken = h('p.sr-only', { 'aria-live': 'polite' });
      const control = h('button.btn.btn-ghost.btn-sm.onboard-demo-toggle', { type: 'button' });
      const state = h('span.onboard-demo-state');
      /** @type {any} */ let session = null;
      let playing = false;
      let run = 0;
      /** @type {ReturnType<typeof setTimeout>|null} */ let stopTimer = null;

      const paint = () => {
        mount(state, playing
          ? [h('span.eq', { 'aria-hidden': 'true' }, [h('i'), h('i'), h('i')]), t('onboard.demo.sample')]
          : [icon('converse', { class: 'icon-sm' }), t('onboard.demo.sample')]);
        mount(control, playing
          ? [icon('stop', { class: 'icon-sm' }), t('onboard.demo.stop')]
          : [icon('play', { class: 'icon-sm' }), t(stream.querySelector('.bubble') ? 'onboard.demo.again' : 'onboard.demo.play')]);
        control.onclick = playing ? stop : play;
      };

      function stop() {
        run += 1;
        if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
        const ending = session;
        session = null;
        playing = false;
        try { ending?.stop(); } catch { /* already stopped */ }
        // A line that was cut off mid-sentence is not worth keeping.
        for (const half of stream.querySelectorAll('.bubble.interim')) half.remove();
        if (!stream.querySelector('.bubble')) showIdle();
        paint();
      }

      function showIdle() {
        mount(stream, [h('div.onboard-demo-idle', [
          h('span.empty-art', { 'aria-hidden': 'true' }, [icon('converse')]),
          h('p', t('onboard.demo.idle')),
        ])]);
      }

      async function play() {
        if (closed) return;
        stop();
        const mine = ++run;
        mount(stream, []);
        playing = true;
        paint();
        /** @type {Map<string, ReturnType<typeof createBubble>>} */
        const bubbles = new Map();
        const finals = new Set();
        try {
          const { DemoSession } = await import('../pipeline/demo.js');
          if (closed || mine !== run) return;
          const other = DemoSession.languages().includes(store.get('langs.b')) ? store.get('langs.b') : 'hi';
          session = new DemoSession({ kind: 'converse', a: { lang: 'en' }, b: { lang: other }, input: { type: 'none' }, mode: 'chunked', turn: 'auto' },
            { prefs: () => app.prefs(), store, speed: 1.35 });
          session.on('segment', (/** @type {import('../types.js').Segment} */ seg) => {
            if (closed || mine !== run) return;
            let bubble = bubbles.get(seg.id);
            if (!bubble) {
              if (bubbles.size >= DEMO_LINES) return;
              bubble = createBubble(seg, { who: (s) => t(s.side === 'a' ? 'common.you' : 'common.them') });
              bubbles.set(seg.id, bubble);
              stream.appendChild(bubble.el);
            }
            bubble.update(seg);
            stream.scrollTop = stream.scrollHeight;
            if (seg.target.final && seg.target.text && !finals.has(seg.id)) {
              finals.add(seg.id);
              spoken.textContent = seg.target.text;
              spoken.lang = seg.target.lang;
              if (finals.size >= DEMO_LINES) stopTimer = setTimeout(() => { stopTimer = null; if (mine === run) stop(); }, 1400);
            }
          });
          session.on('state', (/** @type {{phase: string}} */ now) => {
            if (mine === run && now.phase === 'idle' && playing && finals.size) stop();
          });
          await session.start();
        } catch (err) {
          console.warn('[onboarding] sample conversation unavailable', err);
          if (mine === run) { stop(); mount(stream, [h('div.onboard-demo-idle', [h('p', t('onboard.demo.unavailable'))])]); }
        }
      }

      stepUndo.push(() => { run += 1; if (stopTimer) clearTimeout(stopTimer); try { session?.stop(); } catch { /* already stopped */ } session = null; });
      showIdle();
      paint();
      if (!reducedMotion()) play();

      return [
        heading('onboard.demo.title', 'onboard.demo.lead'),
        h('section.onboard-demo', [
          h('div.onboard-demo-bar', [state, control]),
          stream,
          spoken,
        ]),
        h('p.onboard-privacy', [icon('shield'), h('span', t('onboard.demo.privacy'))]),
      ];
    },
  };

  /** @param {string} iconName @param {'a'|'b'} side @param {string} titleKey @param {string} bodyKey */
  function promise(iconName, side, titleKey, bodyKey) {
    return h('div.onboard-promise', [
      h(`span.onboard-promise-art.side-${side}`, { 'aria-hidden': 'true' }, [icon(iconName)]),
      h('div.onboard-promise-text', [h('p.onboard-promise-title', t(titleKey)), h('p.onboard-promise-body', t(bodyKey))]),
    ]);
  }

  /**
   * A sentence with quantities that are foreign to this user, and what the real engine makes of them here.
   * The sentence comes from the catalogue (translators keep the quantities); when the engine cannot read the
   * translated wording it reads the English original, so the conversions shown are always computed, never canned.
   * @returns {{text: string, lang: string, chips: HTMLElement[]}|null}
   */
  function localizedSample() {
    const adapt = app.adapt;
    if (!adapt) return null;
    let prefs;
    try { prefs = app.prefs(); } catch { return null; }
    // Someone who thinks in miles gets a metric sentence, everyone else an American one.
    const key = prefs.measurement === 'us' ? 'onboard.localize.sample.metric' : 'onboard.localize.sample.imperial';
    const srcRegion = prefs.measurement === 'us' ? 'DE' : 'US';
    const ctx = { rates: app.rates || undefined, now: new Date(), srcRegion };
    const uiLang = i18n.locale === 'ar-XB' || i18n.locale === 'en-XA' ? 'en' : i18n.locale.split('-')[0];
    const shown = t(key);
    /** @param {string} textIn @param {string} lang */
    const chipsFor = (textIn, lang) => {
      try {
        return adapt.adapt(textIn, lang, prefs, ctx).filter((ad) => ad.status === 'converted' && ad.out).map(adaptationChip).filter(Boolean);
      } catch { return []; }
    };
    let chips = chipsFor(shown, uiLang);
    const english = i18n.fallback[key];
    if (chips.length < 2 && english && english !== shown) {
      const fromEnglish = chipsFor(english, 'en');
      if (fromEnglish.length > chips.length) chips = fromEnglish;
    }
    if (!chips.length) return null;
    return { text: shown, lang: document.documentElement.lang || uiLang, chips: /** @type {HTMLElement[]} */ (chips) };
  }

  /** @param {'a'|'b'} side @param {string} code */
  function setLanguage(side, code) {
    const path = side === 'a' ? 'langs.a' : 'langs.b';
    const otherPath = side === 'a' ? 'langs.b' : 'langs.a';
    const before = store.get(path);
    // Choosing the other side's language swaps the pair instead of making both the same.
    if (code === store.get(otherPath)) store.set(otherPath, before);
    store.set(path, code);
  }

  /** Redraw the current step and put the keyboard back on the control that was used. @param {string} [selector] */
  function rerender(selector) {
    if (closed) return;
    render();
    if (selector) /** @type {HTMLElement|null} */ (el.querySelector(selector))?.focus();
  }

  // ---- app language --------------------------------------------------------------------------
  function chooseAppLanguage() {
    const wanted = store.get('ui.locale');
    const device = i18n.negotiate(navigator.languages || [navigator.language]);
    const deviceEntry = i18n.available.find((known) => known.tag === device);
    /** @param {string} tag @param {boolean} selected @param {any[]} names @param {any} badge */
    const option = (tag, selected, names, badge) => h('button.langopt', {
      type: 'button', role: 'option', 'aria-selected': String(selected), 'data-tag': tag, onclick: () => sheet.close(tag),
    }, [
      h('span.langdot', { 'aria-hidden': 'true' }, badge),
      h('span.langopt-names', names),
      selected ? icon('check', { class: 'icon-sm' }) : null,
    ]);
    const list = h('div.langlist.onboard-langlist', { role: 'listbox', 'aria-label': t('onboard.lang.title') }, [
      option('auto', wanted === 'auto', [
        h('span.langopt-auto', t('onboard.lang.device')),
        h('span.langopt-en', { lang: device }, deviceEntry?.name || i18n.langName(device)),
      ], [icon('phone', { class: 'icon-sm' })]),
      ...i18n.available.map((known) => {
        const localized = i18n.langName(known.tag);
        return option(known.tag, wanted === known.tag, [
          h('span.langopt-auto', { lang: known.tag, dir: 'auto' }, known.name),
          localized && localized.toLocaleLowerCase() !== known.name.toLocaleLowerCase() ? h('span.langopt-en', localized) : null,
        ], langBadge(known.tag));
      }),
      h('button.langopt.onboard-langmore', { type: 'button', onclick: () => sheet.close('more') }, [
        h('span.langdot', { 'aria-hidden': 'true' }, [icon('sparkles', { class: 'icon-sm' })]),
        h('span.langopt-names', [
          h('span.langopt-auto', t('onboard.lang.more')),
          h('span.langopt-en', t('onboard.lang.moreHint')),
        ]),
        icon('chevron-right', { class: 'icon-sm flip-rtl' }),
      ]),
    ]);
    list.addEventListener('keydown', (event) => {
      const options = /** @type {HTMLElement[]} */ (Array.from(list.querySelectorAll('.langopt')));
      const at = options.indexOf(/** @type {any} */ (document.activeElement));
      const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      if (!move || at < 0) return;
      options[(at + move + options.length) % options.length].focus();
      event.preventDefault();
    });
    const sheet = app.openSheet({ title: t('onboard.lang.title'), body: list });
    /** @type {HTMLElement|null} */ (list.querySelector('[aria-selected="true"]'))?.focus();
    sheet.closed.then(async (tag) => {
      if (closed || !tag) return;
      if (tag === 'more') {
        try {
          const mod = await import('./selflocalize.js');
          await mod.openSelfLocalize(app);
        } catch (err) {
          console.warn('[onboarding] interface translation unavailable', err);
          app.toast(t('error.generic'), { tone: 'bad' });
        }
        return;
      }
      if (tag === wanted) return;
      // app.js follows ui.locale and loads the language; the flow redraws itself on i18n 'change'.
      store.set('ui.locale', tag);
    });
  }

  // ---- input ---------------------------------------------------------------------------------
  /** @param {KeyboardEvent} event */
  function onKey(event) {
    if (closed || sheetOpen()) return;
    if (event.key === 'Escape') { event.preventDefault(); finish('skip'); return; }
    if (event.key === 'Tab') { trapFocus(event); return; }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const forwardKey = i18n.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const backKey = i18n.dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    if (event.key === forwardKey || event.key === 'PageDown') { if (index < STEPS.length - 1) { event.preventDefault(); go(index + 1); } }
    else if (event.key === backKey || event.key === 'PageUp') { if (index > 0) { event.preventDefault(); go(index - 1); } }
  }

  /** Keep Tab inside the overlay. @param {KeyboardEvent} event */
  function trapFocus(event) {
    const focusable = /** @type {HTMLElement[]} */ (Array.from(el.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])')))
      .filter((node) => !node.hasAttribute('disabled') && node.offsetParent !== null);
    if (!focusable.length) { event.preventDefault(); return; }
    const first = focusable[0];
    const lastOne = focusable[focusable.length - 1];
    const active = /** @type {HTMLElement|null} */ (document.activeElement);
    if (!active || !el.contains(active)) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && (active === first || active.id === titleId)) { event.preventDefault(); lastOne.focus(); }
    else if (!event.shiftKey && active === lastOne) { event.preventDefault(); first.focus(); }
  }

  // Swipe: a mostly horizontal drag turns the page (mirrored in right-to-left layouts).
  /** @type {{x: number, y: number, id: number}|null} */
  let drag = null;
  /** @param {PointerEvent} event */
  const onDown = (event) => {
    if (event.pointerType === 'mouse' || /** @type {HTMLElement} */ (event.target).closest?.('.onboard-stream')) { drag = null; return; }
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
  };
  /** @param {PointerEvent} event */
  const onUp = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag = null;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(dy) * 1.5 || sheetOpen()) return;
    const forward = i18n.dir === 'rtl' ? dx > 0 : dx < 0;
    if (forward && index < STEPS.length - 1) go(index + 1, { focus: false });
    else if (!forward && index > 0) go(index - 1, { focus: false });
  };

  // ---- go ------------------------------------------------------------------------------------
  const shell = document.getElementById('app');
  shell?.setAttribute('inert', '');
  undo.push(() => shell?.removeAttribute('inert'));
  // The page behind neither scrolls nor widens the layout while the flow is open.
  document.documentElement.classList.add('onboard-open');
  undo.push(() => document.documentElement.classList.remove('onboard-open'));
  document.addEventListener('keydown', onKey);
  undo.push(() => document.removeEventListener('keydown', onKey));
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', () => { drag = null; });
  // A new interface language (or direction) redraws the flow where it is.
  undo.push(i18n.on('change', () => { if (!closed) { render(); /** @type {HTMLElement|null} */ (el.querySelector('.onboard-langbtn'))?.focus(); } }));

  document.body.appendChild(el);
  render();
  // Focus starts on the heading: a screen reader announces the step, and Tab reaches the first control next.
  /** @type {HTMLElement|null} */ (el.querySelector(`#${titleId}`))?.focus({ preventScroll: true });
}
