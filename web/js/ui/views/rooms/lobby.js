/** Rooms lobby: two clear choices — host a room, or join one. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';
import { langBadge } from '../../langpicker.js';
import { autonym, banner, readCode, roomErrorText } from './shared.js';
import { startRoom, lastSummary, forgetSummary, summarySegments } from './host.js';

/**
 * @param {HTMLElement} root
 * @param {import('../../shell.js').ViewContext} ctx
 * @param {{onStarted: () => void}} hooks
 */
export async function mountLobby(root, ctx, hooks) {
  const { app, scope } = ctx;
  let alive = true;
  scope.add(() => { alive = false; });

  const boxUrl = () => String(store.get('engines.boxUrl') || '').trim();
  const via = () => (boxUrl() && store.get('rooms.transport') === 'hub' ? 'hub' : 'peer');
  const hostLang = () => store.get('rooms.lang') || store.get('langs.a') || 'en';
  let starting = false;
  /** @type {any} */ let startError = null;

  // ---- host a room ----------------------------------------------------------------------------
  const nameInput = /** @type {HTMLInputElement} */ (h('input.input', {
    id: 'rooms-name', type: 'text', maxLength: 80, autocomplete: 'off', dir: 'auto', enterkeyhint: 'go',
    placeholder: t('rooms.host.namePlaceholder'), value: store.get('rooms.name') || '',
    oninput: () => store.set('rooms.name', nameInput.value),
  }));
  const langSlot = h('div');
  const viaSlot = h('div.rooms-slot');
  const hostNotice = h('div.stack.stack-2.rooms-slot', { 'aria-live': 'polite' });
  const startButton = h('button.btn.btn-grad.btn-lg.btn-block', { type: 'submit' });

  function renderLang() {
    const code = hostLang();
    mount(langSlot, h('button.langbtn.side-a.rooms-langbtn', {
      type: 'button', 'aria-label': t('rooms.host.langLabel', { language: i18n.langName(code) }),
      onclick: async () => {
        const picked = await app.pickLanguage({ value: code, side: 'a', title: t('rooms.host.langTitle') });
        if (!picked || !alive) return;
        store.set('rooms.lang', picked);
        renderLang();
      },
    }, [
      h('span.langdot', { 'aria-hidden': 'true' }, langBadge(code)),
      h('span.langbtn-text', [h('span.langbtn-role', t('rooms.host.lang')), h('span.langbtn-name', { lang: code }, autonym(app, code))]),
      icon('chevron-down', { class: 'icon-sm' }),
    ]));
  }

  function renderVia() {
    if (!boxUrl()) { mount(viaSlot, []); return; }
    const choice = (value, label, iconName) => h('button', {
      type: 'button', 'aria-pressed': String(via() === value),
      onclick: () => { store.set('rooms.transport', value); renderVia(); renderNotice(); },
    }, [icon(iconName, { class: 'icon-sm' }), label]);
    mount(viaSlot, h('div.field', [
      h('span.label', { id: 'rooms-via-label' }, t('rooms.host.via')),
      h('div.seg.seg-block', { role: 'group', 'aria-labelledby': 'rooms-via-label' }, [
        choice('peer', t('rooms.host.via.internet'), 'globe'),
        choice('hub', t('rooms.host.via.box'), 'box'),
      ]),
      h('p.hint', t(via() === 'hub' ? 'rooms.host.via.boxHint' : 'rooms.host.via.internetHint')),
    ]));
  }

  function renderNotice() {
    const offline = !navigator.onLine && via() === 'peer' && !app.demo;
    mount(hostNotice, [
      offline ? banner('warn', t(boxUrl() ? 'rooms.host.offlineBox' : 'rooms.host.offline')) : null,
      startError ? banner('bad', roomErrorText(startError)) : null,
    ]);
    mount(startButton, starting
      ? [h('span.spinner', { 'aria-hidden': 'true' }), t('rooms.host.starting')]
      : [icon('broadcast'), t(startError ? 'rooms.host.startAgain' : 'rooms.host.start')]);
    startButton.toggleAttribute('disabled', starting);
    startButton.setAttribute('aria-busy', String(starting));
  }

  async function start(event) {
    event.preventDefault();
    if (starting) return;
    starting = true;
    startError = null;
    renderNotice();
    try {
      const audience = ctx.route.query.get('audience');
      await startRoom(app, { name: nameInput.value.trim(), lang: hostLang(), via: via(), audience: audience == null ? undefined : Number(audience) });
      forgetSummary();
      if (alive) hooks.onStarted();
    } catch (err) {
      console.warn('[rooms] could not open the room', err);
      startError = via() === 'hub' && err?.code === 'network' ? { code: 'box' } : err;
      starting = false;
      if (alive) renderNotice();
    }
  }

  const hostCard = h('section.card.rooms-card', { 'aria-labelledby': 'rooms-host-title' }, [
    h('div.rooms-card-head', [
      h('div.avatar-mark.rooms-mark-a', [icon('broadcast')]),
      h('div', [h('h3.card-title', { id: 'rooms-host-title' }, t('rooms.host.title')), h('p.card-sub', t('rooms.host.lead'))]),
    ]),
    h('form.stack', { onsubmit: start, novalidate: true }, [
      h('div.field', [
        h('label.label', { for: 'rooms-name' }, [t('rooms.host.name'), ' ', h('span.faint', t('rooms.host.nameOptional'))]),
        nameInput,
      ]),
      langSlot,
      viaSlot,
      hostNotice,
      startButton,
      h('p.hint.rooms-assure', [icon('shield', { class: 'icon-sm' }), h('span', t('rooms.host.privacy'))]),
    ]),
  ]);

  // ---- join a room ----------------------------------------------------------------------------
  const codeError = h('p.hint.rooms-field-error', { id: 'rooms-code-error', role: 'alert', hidden: true });
  const codeInput = /** @type {HTMLInputElement} */ (h('input.input.rooms-codefield', {
    id: 'rooms-code', type: 'text', lang: 'en', dir: 'ltr', inputMode: 'text', autocomplete: 'off', autocapitalize: 'characters',
    spellcheck: false, enterkeyhint: 'go', placeholder: t('rooms.join.placeholder'), 'aria-describedby': 'rooms-code-hint rooms-code-error',
    oninput: () => { codeError.hidden = true; codeInput.removeAttribute('aria-invalid'); },
  }));
  const scanSlot = h('div.rooms-slot');

  async function join(event) {
    event.preventDefault();
    const code = await readCode(codeInput.value);
    if (!alive) return;
    if (!code) {
      codeError.textContent = t(codeInput.value.trim() ? 'rooms.join.invalid' : 'rooms.join.empty');
      codeError.hidden = false;
      codeInput.setAttribute('aria-invalid', 'true');
      codeInput.focus();
      return;
    }
    app.router.go(`join/${code}`);
  }

  const joinCard = h('section.card.rooms-card', { 'aria-labelledby': 'rooms-join-title' }, [
    h('div.rooms-card-head', [
      h('div.avatar-mark.rooms-mark-b', [icon('ear')]),
      h('div', [h('h3.card-title', { id: 'rooms-join-title' }, t('rooms.join.title')), h('p.card-sub', t('rooms.join.lead'))]),
    ]),
    h('form.stack', { onsubmit: join, novalidate: true }, [
      h('div.field', [
        h('label.label', { for: 'rooms-code' }, t('rooms.join.code')),
        codeInput,
        h('p.hint', { id: 'rooms-code-hint' }, t('rooms.join.hint')),
        codeError,
      ]),
      h('button.btn.btn-primary.btn-lg.btn-block', { type: 'submit' }, [t('rooms.join.go'), icon('arrow-right', { class: 'flip-rtl' })]),
      scanSlot,
    ]),
  ]);

  // "Scan a code" only where the browser can read QR codes and the device has a camera.
  import('./scan.js').then(async (scan) => {
    if (!alive || !(await scan.canScan()) || !alive) return;
    mount(scanSlot, h('button.btn.btn-outline.btn-lg.btn-block', {
      type: 'button',
      onclick: async () => {
        const code = await scan.openScanner(app);
        if (code && alive) app.router.go(`join/${code}`);
      },
    }, [icon('qr'), t('rooms.join.scan')]));
  }).catch((err) => console.warn('[rooms] scanner unavailable', err));

  // ---- the room that just ended ---------------------------------------------------------------
  const summarySlot = h('div.rooms-slot');
  function renderSummary() {
    const summary = lastSummary();
    if (!summary) { mount(summarySlot, []); return; }
    const facts = fmt.list([
      t('common.count.segments', { count: summary.lines }),
      t('rooms.ended.peak', { count: summary.peak }),
      fmt.duration(summary.durationMs),
    ], 'unit');
    mount(summarySlot, h('section.card.card-tint.rooms-summary', { role: 'status' }, [
      h('div.avatar-mark', [icon('check-circle')]),
      h('div.rooms-summary-main', [
        h('div.card-title', t('rooms.ended.hostTitle')),
        h('p.card-sub', facts),
      ]),
      h('div.cluster', [
        summary.lines ? h('button.btn.btn-outline', {
          type: 'button',
          onclick: async () => {
            const { openExportSheet } = await import('../../components/exportsheet.js');
            openExportSheet(app, { segments: summarySegments(summary), title: summary.name || t('rooms.export.title'), name: summary.name || summary.code });
          },
        }, [icon('download', { class: 'icon-sm' }), t('rooms.ended.export')]) : null,
        h('button.btn.btn-ghost', { type: 'button', onclick: () => { forgetSummary(); renderSummary(); } }, t('common.close')),
      ]),
    ]));
  }

  const step = (n, iconName, title, body) => h('li.rooms-step', [
    h('div.rooms-step-art', { 'aria-hidden': 'true' }, [icon(iconName)]),
    h('div', [h('div.strong', `${fmt.number(n)}. ${title}`), h('p.small.muted', body)]),
  ]);

  mount(root, h('div.page.rooms-lobby', [
    h('header.page-head', [
      app.demo ? h('div', [h('span.chip.chip-grad', [icon('sparkles'), t('rooms.demoBadge')])]) : null,
      h('h2.h-page', t('rooms.lobby.title')),
      h('p.lead', t('rooms.lobby.lead')),
    ]),
    summarySlot,
    h('div.rooms-choices', [hostCard, joinCard]),
    h('section.section', { 'aria-labelledby': 'rooms-how-title' }, [
      h('h3.h-label', { id: 'rooms-how-title' }, t('rooms.how.title')),
      h('ol.rooms-steps', [
        step(1, 'qr', t('rooms.how.one'), t('rooms.how.oneBody')),
        step(2, 'mic', t('rooms.how.two'), t('rooms.how.twoBody')),
        step(3, 'languages', t('rooms.how.three'), t('rooms.how.threeBody')),
      ]),
    ]),
  ]));

  renderLang();
  renderVia();
  renderNotice();
  renderSummary();
  scope.on(window, 'online', renderNotice);
  scope.on(window, 'offline', renderNotice);
  scope.add(store.subscribe('engines.boxUrl', () => { renderVia(); renderNotice(); }));
}
