// Living reference for the design system: every component in one page, in the current theme and locale.
// Open /dev/kit.html?locale=hi or ?locale=ar to see scripts and right-to-left mirroring; toggle the theme at the top.
import { initApp, app } from '../js/app.js';
import { h, mount } from '../js/core/dom.js';
import { t } from '../js/core/i18n.js';
import { store } from '../js/core/store.js';
import { icon, ICON_NAMES, logoMark } from '../js/ui/icons.js';
import { toast } from '../js/ui/toast.js';
import { openSheet, confirmSheet } from '../js/ui/sheet.js';
import { createBubble } from '../js/ui/components/segment.js';
import { micButton, pairBar } from '../js/ui/components/controls.js';
import { DemoSession } from '../js/pipeline/demo.js';

await initApp();
const root = document.getElementById('kit');
const section = (title, ...children) => h('section.stack', [h('h2.h-section', title), ...children]);
const row = (...children) => h('div.kit-row', children);
const swatch = (name, varName, fg = 'var(--text)') => h('div.swatch', { style: { background: `var(${varName})`, color: fg } }, name);

const phases = ['idle', 'connecting', 'listening', 'thinking', 'speaking', 'error'];
const mics = phases.map((phase) => {
  const mic = micButton({ label: phase, onClick: () => {} });
  mic.setPhase(/** @type {any} */ (phase));
  if (phase === 'listening') setInterval(() => mic.setLevel(0.02 + Math.random() * 0.12), 110);
  return h('div.iconcell', [mic.el, h('span', phase)]);
});
const micA = micButton({ label: 'a', side: 'a', size: 'sm', onClick: () => {} });
const micB = micButton({ label: 'b', side: 'b', size: 'sm', onClick: () => {} });

const stream = h('div.stream', { style: { padding: '0' } });
const demo = new DemoSession({ kind: 'converse', a: { lang: 'en' }, b: { lang: app.query.get('demoLang') || 'hi' }, input: { type: 'none' }, mode: 'chunked', turn: 'auto' }, { prefs: () => app.prefs(), store, speed: app.query.has('fast') ? 40 : 1 });
const bubbles = new Map();
demo.on('segment', (seg) => {
  const existing = bubbles.get(seg.id);
  if (existing) existing.update(seg);
  else {
    const bubble = createBubble(seg, { onReplay: () => {}, onStar: (s) => { s.starred = !s.starred; bubbles.get(s.id).update(s); }, onPractice: () => {}, onDetails: () => {} });
    bubbles.set(seg.id, bubble);
    stream.appendChild(bubble.el);
  }
});

mount(root, [
  h('header.between', [
    h('div.cluster', { style: { '--gap': 'var(--s-3)' } }, [logoMark(48), h('div', [h('div.h-page', 'l10n design kit'), h('div.muted', t('common.tagline'))])]),
    h('div.seg', [
      ...['light', 'dark', 'auto'].map((theme) => h('button', { type: 'button', 'aria-pressed': String(store.get('ui.theme') === theme), onclick: () => { store.set('ui.theme', theme); location.reload(); } }, theme)),
    ]),
  ]),
  section('Colour', row(
    swatch('a', '--a-fill', '#fff'), swatch('a-soft', '--a-soft', 'var(--a-ink)'), swatch('b', '--b-fill', '#fff'), swatch('b-soft', '--b-soft', 'var(--b-ink)'),
    h('div.swatch', { style: { background: 'var(--grad)', color: '#fff', width: '9rem' } }, 'grad'), h('div.swatch', { style: { background: 'var(--grad-soft)', width: '9rem' } }, 'grad-soft'),
  ), row(
    swatch('bg', '--bg'), swatch('surface', '--surface'), swatch('surface-2', '--surface-2'), swatch('surface-3', '--surface-3'),
    swatch('ok', '--ok-soft', 'var(--ok)'), swatch('warn', '--warn-soft', 'var(--warn)'), swatch('bad', '--bad-soft', 'var(--bad)'), swatch('info', '--info-soft', 'var(--info)'),
  )),
  section('Type', h('div.stack.stack-2', [
    h('div.h-page', 'The live interpreter'), h('div.h-section', 'Section heading'), h('div.lead', 'Lead paragraph for introductions.'),
    h('p', 'Body text. '), h('p.muted', 'Muted text.'), h('p.faint.small', 'Faint small text.'), h('div.h-label', 'Label'),
    h('p.say', { lang: 'hi' }, 'नमस्ते! यहाँ से रेलवे स्टेशन कितनी दूर है?'),
    h('p.say', { lang: 'ta' }, 'வணக்கம்! இங்கிருந்து ரயில் நிலையம் எவ்வளவு தூரம்?'),
    h('p.say', { lang: 'ur', dir: 'rtl' }, 'السلام علیکم! یہاں سے ریلوے اسٹیشن کتنی دور ہے؟'),
    h('p.say', { lang: 'ja' }, 'こんにちは！ここから駅までどのくらいですか？'),
  ])),
  section('Buttons', row(
    h('button.btn', 'Default'), h('button.btn.btn-primary', [icon('check'), 'Primary']), h('button.btn.btn-grad', [icon('sparkles'), 'Gradient']),
    h('button.btn.btn-outline', 'Outline'), h('button.btn.btn-ghost', 'Ghost'), h('button.btn.btn-danger', [icon('trash'), 'Danger']),
    h('button.btn.btn-a', 'Side A'), h('button.btn.btn-b', 'Side B'), h('button.btn.btn-primary', { disabled: true }, 'Disabled'),
  ), row(
    h('button.btn.btn-sm', 'Small'), h('button.btn.btn-lg.btn-primary', 'Large'), h('button.btn.btn-icon', { 'aria-label': 'copy' }, [icon('copy')]),
    h('button.btn.btn-icon.btn-round.btn-primary', { 'aria-label': 'play' }, [icon('play')]), h('button.btn', [h('span.spinner'), 'Working']),
  )),
  section('Chips', row(
    h('span.chip', 'Neutral'), h('span.chip.chip-a', [icon('tag'), 'Side A']), h('span.chip.chip-b', 'Side B'), h('span.chip.chip-ok', [icon('shield'), 'Meaning kept']),
    h('span.chip.chip-warn', [icon('alert'), 'Worth a look']), h('span.chip.chip-bad', 'May have changed'), h('span.chip.chip-info', [icon('zap'), 'From memory']), h('span.chip.chip-grad', [icon('zap'), 'Live']),
    h('span.adapt', [h('span.adapt-from', '5 miles'), icon('arrow-right', { class: 'icon-sm adapt-arrow flip-rtl' }), h('span.adapt-to', '≈ 8 km')]),
    h('span.route', { 'data-level': 'device' }, [icon('shield'), 'On this device']), h('span.route', [icon('cloud'), 'Google']),
  )),
  section('Controls', row(
    h('div.seg', [h('button', { 'aria-pressed': 'true' }, 'Standard'), h('button', { 'aria-pressed': 'false' }, [icon('zap', { class: 'icon-sm' }), 'Live'])]),
    h('input.switch', { type: 'checkbox', checked: true, 'aria-label': 'switch on' }), h('input.switch', { type: 'checkbox', 'aria-label': 'switch off' }),
    h('input.range', { type: 'range', style: { width: '12rem' }, 'aria-label': 'range' }),
  ), h('div.grid-2', [
    h('label.field', [h('span.label', 'Label'), h('input.input', { placeholder: 'Placeholder' }), h('span.hint', 'A hint that explains the field.')]),
    h('label.field', [h('span.label', 'Select'), h('select.select', [h('option', 'One'), h('option', 'Two')])]),
  ]), pairBar(app, { roleA: t('lang.pick.mine'), roleB: t('lang.pick.theirs') }).el),
  section('Microphone', row(...mics, h('div.iconcell', [micA.el, h('span', 'side a')]), h('div.iconcell', [micB.el, h('span', 'side b')]),
    h('span.meter', [0.2, 0.7, 1, 0.5, 0.3].map((l) => h('i', { style: { '--l': l } }))), h('span.eq', { style: { color: 'var(--b)' } }, [h('i'), h('i'), h('i'), h('i')]))),
  section('Conversation', stream),
  section('Surfaces', h('div.grid-2', [
    h('div.card', [h('div.card-title', 'Card title'), h('div.card-sub', 'Supporting text for the card.'), h('div.list', { style: { marginTop: 'var(--s-3)' } }, [
      h('div.row', [h('div.avatar-mark', [icon('cpu')]), h('div.row-main', [h('div.row-title', 'Row title'), h('div.row-sub', 'Row subtitle')]), h('input.switch', { type: 'checkbox', checked: true, 'aria-label': 'row switch' })]),
      h('div.row', [h('div.avatar-mark', [icon('cloud')]), h('div.row-main', [h('div.row-title', 'Another row'), h('div.row-sub', 'With a chevron')]), icon('chevron-right', { class: 'flip-rtl' })]),
    ])]),
    h('div.stack.stack-3', [
      h('div.banner', [icon('info'), h('span', 'Informational banner.')]), h('div.banner.banner-ok', [icon('check-circle'), h('span', 'Success banner.')]),
      h('div.banner.banner-warn', [icon('alert'), h('span', 'Warning banner.')]), h('div.banner.banner-bad', [icon('alert'), h('span', 'Error banner.')]),
      h('div.progress', { style: { '--value': 0.62 } }, [h('i')]), h('div.skeleton', { style: { height: '1.2rem', width: '60%' } }, '.'),
    ]),
  ]), h('div.tabs', [h('button.tab', { 'aria-selected': 'true' }, 'History'), h('button.tab', 'Phrasebook'), h('button.tab', 'Glossary'), h('button.tab', 'Memory')]),
  h('div.empty', [h('div.empty-art', [icon('library')]), h('div.empty-title', 'Nothing here yet'), h('p', 'Empty states explain what will appear and how to start.'), h('button.btn.btn-primary', 'Primary action')])),
  section('Overlays', row(
    h('button.btn', { onclick: () => toast('Plain toast') }, 'Toast'), h('button.btn', { onclick: () => toast.ok('Saved to your phrasebook') }, 'Toast ok'),
    h('button.btn', { onclick: () => toast.bad('The API key was rejected.', { action: { label: 'Settings', run: () => {} } }) }, 'Toast error'),
    h('button.btn', { onclick: () => openSheet({ title: 'Sheet title', body: h('p.muted', 'Sheet body content.'), foot: [h('button.btn.btn-primary', 'Done')] }) }, 'Sheet'),
    h('button.btn', { onclick: () => confirmSheet({ title: 'Clear conversation?', message: 'This removes every line from the screen.', danger: true }) }, 'Confirm'),
  )),
  section(`Icons (${ICON_NAMES.length})`, row(...ICON_NAMES.map((name) => h('div.iconcell', [icon(name, { class: 'icon-lg' }), h('span', name)])))),
]);

demo.start();
