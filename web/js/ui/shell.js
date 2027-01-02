/** App frame: navigation rail (desktop) / tab bar (phones), top bar with the privacy route, and the view host. */
import { h, mount, clear, Scope } from '../core/dom.js';
import { t, i18n, fmt } from '../core/i18n.js';
import { store } from '../core/store.js';
import { router } from '../core/router.js';
import { icon, logoMark } from './icons.js';

const NAV = [
  { id: 'converse', icon: 'converse' },
  { id: 'listen', icon: 'ear' },
  { id: 'text', icon: 'type' },
  { id: 'rooms', icon: 'broadcast' },
  { id: 'library', icon: 'library' },
];

const LOADERS = {
  converse: () => import('./views/converse.js'),
  listen: () => import('./views/listen.js'),
  text: () => import('./views/text.js'),
  rooms: () => import('./views/rooms.js'),
  join: () => import('./views/rooms.js'),
  library: () => import('./views/library.js'),
  settings: () => import('./views/settings.js'),
};

/**
 * @typedef {Object} ViewContext
 * @property {typeof import('../app.js').app} app
 * @property {import('../core/router.js').Route} route
 * @property {Scope} scope                       teardown collector: everything added here is undone when the view leaves
 * @property {(nodes: any) => void} setActions   fill the top bar's action slot
 * @property {(title: string) => void} setTitle  override the top bar title
 */

/**
 * @param {HTMLElement} root
 * @param {typeof import('../app.js').app} app
 */
export function createShell(root, app) {
  let scope = new Scope();
  let current = '';
  let renderToken = 0;

  const title = h('h1.topbar-title.truncate');
  const actions = h('div.cluster.topbar-actions', { style: { '--gap': 'var(--s-1)' } });
  const routeChip = h('button.route', { type: 'button', hidden: true });
  const offline = h('div.banner.banner-warn', { hidden: navigator.onLine, role: 'status', style: { margin: '0 var(--s-4)' } });
  const view = h('main.view#view', { tabindex: '-1' });
  const rail = h('nav.rail');
  const tabbar = h('nav.tabbar');

  /** @param {typeof NAV[number]} item */
  const navLink = (item) => h('a.navitem', { href: `#/${item.id}`, 'data-nav': item.id }, [icon(item.icon), h('span', t(`nav.${item.id}`))]);

  function renderChrome() {
    mount(rail, [
      h('a.brand', { href: '#/converse', 'aria-label': t('common.appName') }, [logoMark(40)]),
      ...NAV.map(navLink),
      h('div.rail-spacer'),
      h('a.navitem', { href: '#/settings', 'data-nav': 'settings' }, [icon('settings'), h('span', t('nav.settings'))]),
    ]);
    rail.setAttribute('aria-label', t('nav.main'));
    mount(tabbar, NAV.map(navLink));
    tabbar.setAttribute('aria-label', t('nav.main'));
    mount(offline, [icon('wifi-off'), h('div', [h('div.strong', t('common.offline')), h('div.small.muted', t('common.offlineHint'))])]);
    markCurrent();
    refreshRoute();
  }

  function markCurrent() {
    const name = current === 'join' ? 'rooms' : current;
    for (const link of root.querySelectorAll('[data-nav]')) {
      if (link.getAttribute('data-nav') === name) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  }

  async function refreshRoute() {
    const route = await app.privacyRoute();
    if (!route) { routeChip.hidden = true; return; }
    const stages = [route.stt, route.mt, route.tts].filter(Boolean);
    const places = [...new Set(stages.map((stage) => stage.where))];
    const local = places.every((where) => where === 'device' || where === 'box');
    routeChip.hidden = false;
    routeChip.dataset.level = local ? 'device' : 'cloud';
    const label = local
      ? t(places.includes('box') ? 'privacy.where.box' : 'privacy.route.device')
      : fmt.list(places.filter((where) => where !== 'device').map((where) => t(i18n.has(`privacy.short.${where}`) ? `privacy.short.${where}` : `privacy.where.${where}`)), 'unit');
    mount(routeChip, [icon(local ? 'shield' : 'cloud'), h('span.route-label.truncate', label)]);
    routeChip.title = label;
    routeChip.setAttribute('aria-label', `${t('privacy.route.title')}: ${label}`);
    routeChip.onclick = () => openRouteSheet(app, route);
  }

  const settingsBtn = h('a.btn.btn-ghost.btn-icon.btn-sm.topbar-settings', { href: '#/settings' }, [icon('settings')]);

  mount(root, [
    h('a.sr-only', { href: '#view', onclick: (event) => { event.preventDefault(); view.focus(); } }, t('nav.skipToContent')),
    rail,
    h('div.app-main', [
      h('header.topbar', [
        h('a.topbar-brand', { href: '#/converse', 'aria-hidden': 'true', tabindex: '-1' }, [logoMark(30)]),
        title,
        h('div.grow'),
        actions,
        routeChip,
        settingsBtn,
      ]),
      offline,
      view,
    ]),
    tabbar,
  ]);

  /** @param {import('../core/router.js').Route} route */
  async function show(route) {
    const token = ++renderToken;
    scope.dispose();
    scope = new Scope();
    current = route.name;
    markCurrent();
    clear(actions);
    const label = t(`nav.${route.name === 'join' ? 'rooms' : route.name}`);
    title.textContent = label;
    document.title = `${label} · l10n`;
    settingsBtn.setAttribute('aria-label', t('nav.settings'));
    mount(view, [h('div.center', { style: { flex: '1', minHeight: '40vh' } }, [h('div.spinner', { style: { color: 'var(--a)' } })])]);
    let mod;
    try {
      mod = await LOADERS[route.name]();
    } catch (err) {
      console.error(`[shell] view "${route.name}" failed to load`, err);
      if (token !== renderToken) return;
      mount(view, [h('div.empty', [h('div.empty-art', [icon('alert')]), h('div.empty-title', t('error.generic')), h('button.btn.btn-primary', { type: 'button', onclick: () => location.reload() }, t('common.retry'))])]);
      return;
    }
    if (token !== renderToken) return;
    clear(view);
    view.className = 'view';
    /** @type {ViewContext} */
    const ctx = {
      app,
      route,
      scope,
      setActions: (nodes) => mount(actions, nodes),
      setTitle: (text) => { title.textContent = text; document.title = `${text} · l10n`; },
    };
    try {
      const cleanup = await mod.default.mount(view, ctx);
      if (typeof cleanup === 'function') scope.add(cleanup);
    } catch (err) {
      console.error(`[shell] view "${route.name}" failed to mount`, err);
      mount(view, [h('div.empty', [h('div.empty-art', [icon('alert')]), h('div.empty-title', t('error.generic')), h('p', String(err?.message || err))])]);
    }
    if (token !== renderToken) scope.dispose();
    store.set('ui.nav', route.name);
  }

  renderChrome();
  router.on('change', show);
  i18n.on('change', () => { renderChrome(); show(router.route); });
  store.subscribe('engines', refreshRoute);
  store.subscribe('keys', refreshRoute);
  store.subscribe('langs', refreshRoute);
  addEventListener('online', () => { offline.hidden = true; });
  addEventListener('offline', () => { offline.hidden = false; });

  return { show, refreshRoute };
}

/** The privacy panel: one row per pipeline stage, saying where it runs. */
function openRouteSheet(app, route) {
  const rows = [];
  const live = route.stt && route.mt && route.tts && route.stt.id === route.mt.id && route.mt.id === route.tts.id;
  const stageRow = (stageKey, stage) => {
    const where = stage.where;
    const note = where === 'device' ? t('privacy.note.device')
      : where === 'box' ? t('privacy.note.box')
        : where === 'vendor' ? t('privacy.note.vendor')
          : t('privacy.note.cloud', { provider: t(`privacy.where.${where}`) });
    return h('div.row', [
      h('div.avatar-mark', { style: where === 'device' || where === 'box' ? { color: 'var(--ok)', background: 'var(--ok-soft)' } : {} }, [icon(where === 'device' ? 'cpu' : where === 'box' ? 'box' : 'cloud')]),
      h('div.row-main', [
        h('div.row-title', t(`privacy.stage.${stageKey}`)),
        h('div.row-sub', `${t(`privacy.where.${where}`)} — ${note}`),
        stage.also ? h('div.row-sub', t('privacy.note.also', { provider: t(`privacy.where.${where}`), other: t(`privacy.where.${stage.also}`) })) : null,
      ]),
    ]);
  };
  if (live) rows.push(stageRow('live', route.stt));
  else {
    if (route.stt) rows.push(stageRow('stt', route.stt));
    if (route.mt) rows.push(stageRow('mt', route.mt));
    if (route.tts) rows.push(stageRow('tts', route.tts));
  }
  const sheet = app.openSheet({
    title: t('privacy.route.title'),
    body: h('div.stack', [
      h('p.muted', { style: { lineHeight: '1.55' } }, t('privacy.route.lead')),
      h('div.list', rows),
      h('p.small.faint', t('privacy.history.note')),
    ]),
    foot: [
      h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close() }, t('common.close')),
      h('button.btn.btn-primary', { type: 'button', onclick: () => { sheet.close(); router.go('settings/engines'); } }, t('privacy.change')),
    ],
  });
}
