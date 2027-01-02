/**
 * Settings: a control room, not a form. Side navigation (a scrolling strip on phones) + one lazily loaded module per
 * section under ./settings/. Every change applies at once through the store; there is no Save button.
 *
 * Deep links: #/settings/<section>, optionally with ?focus=<store path> to scroll to and focus one control
 * (e.g. #/settings/engines?focus=keys.gemini). On phones #/settings shows the list of sections first.
 */
import { h, mount, Scope } from '../../core/dom.js';
import { t } from '../../core/i18n.js';
import { icon } from '../icons.js';

/** Section ids are part of the contract: other screens link to them. */
export const SECTIONS = Object.freeze([
  { id: 'general', icon: 'globe' },
  { id: 'engines', icon: 'cpu' },
  { id: 'audio', icon: 'volume' },
  { id: 'features', icon: 'sparkles' },
  { id: 'appearance', icon: 'sun' },
  { id: 'privacy', icon: 'shield' },
  { id: 'diagnostics', icon: 'gauge' },
  { id: 'about', icon: 'info' },
]);

const LOADERS = {
  general: () => import('./settings/general.js'),
  engines: () => import('./settings/engines.js'),
  audio: () => import('./settings/audio.js'),
  features: () => import('./settings/features.js'),
  appearance: () => import('./settings/appearance.js'),
  privacy: () => import('./settings/privacy.js'),
  diagnostics: () => import('./settings/diagnostics.js'),
  about: () => import('./settings/about.js'),
};

const PHONE = '(max-width: 860px)';

/**
 * The shell re-mounts the whole view when the interface language, region or digits change. What the person was
 * doing (which control had focus, how far they had scrolled) is remembered here so the remount is invisible.
 * @type {{section: string, sid: string, scroll: number, at: number}|null}
 */
let resume = null;

/** @param {ParentNode} root @param {string} sid */
function focusControl(root, sid) {
  if (!sid) return false;
  const el = /** @type {HTMLElement|null} */ (root.querySelector(`[data-sid="${CSS.escape(sid)}"]`));
  if (!el) return false;
  const target = el.getAttribute('role') === 'radiogroup'
    ? /** @type {HTMLElement|null} */ (el.querySelector('[aria-checked="true"]') || el.querySelector('[role="radio"]'))
    : el;
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}

/** The store path of the focused control, if any. @param {ParentNode} root */
function focusedSid(root) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !(/** @type {Node} */ (root)).contains(active)) return '';
  return /** @type {HTMLElement|null} */ (active.closest('[data-sid]'))?.dataset.sid || '';
}

export default {
  /** @param {HTMLElement} root @param {import('../shell.js').ViewContext} ctx */
  async mount(root, ctx) {
    const { app, scope, route } = ctx;
    root.classList.add('settings');

    const wanted = route.params[0] || '';
    const known = SECTIONS.find((section) => section.id === wanted);
    const phone = matchMedia(PHONE);
    // A phone gets the list of sections first; a wide screen has room for the list and the first section together.
    const current = known ? known.id : phone.matches ? '' : 'general';
    scope.on(phone, 'change', () => { if (!known) app.router.go('settings'); });

    if (!current) {
      mount(root, [renderIndex()]);
      window.scrollTo(0, 0);
      return undefined;
    }

    ctx.setTitle(t(`settings.${current}.title`));
    const nav = h('nav.settings-nav', { 'aria-label': t('settings.nav.label') }, SECTIONS.map((section) => h('a', {
      href: `#/settings/${section.id}`,
      'aria-current': section.id === current ? 'true' : null,
      dataset: { section: section.id },
    }, [icon(section.icon), h('span', t(`settings.${section.id}.title`))])));

    const host = h('div.settings-body');
    const pane = h('div.settings-pane', { dataset: { section: current } }, [
      h('header.settings-head', [
        h('a.btn.btn-ghost.btn-sm.settings-back', { href: '#/settings' }, [icon('chevron-left', { class: 'icon-sm flip-rtl' }), t('settings.nav.all')]),
        h('h2.h-page', t(`settings.${current}.title`)),
        h('p.lead.settings-lead', t(`settings.${current}.lead`)),
      ]),
      host,
    ]);
    mount(root, [h('div.page', [h('div.settings-layout', [nav, pane])])]);
    // Phones: keep the current section's tab in view inside the scrolling strip.
    nav.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });

    let sectionScope = new Scope();
    let token = 0;
    let alive = true;

    /** @param {{sid?: string, scroll?: number}} [keep] */
    async function render(keep = {}) {
      const mine = ++token;
      sectionScope.dispose();
      sectionScope = new Scope();
      const own = sectionScope;
      // A skeleton only when loading is slow enough to notice: nothing flashes for a module that is already cached.
      const slow = setTimeout(() => {
        if (mine === token && !host.firstChild) mount(host, [skeleton()]);
      }, 200);
      try {
        const mod = await LOADERS[current]();
        if (mine !== token || !alive) return;
        const body = h('div.settings-sections');
        await mod.default.render(body, {
          app, route, scope: own,
          rerender: () => render({ sid: focusedSid(root), scroll: window.scrollY }),
        });
        if (mine !== token || !alive) { own.dispose(); return; }
        mount(host, [body]);
      } catch (err) {
        console.error(`[settings] section "${current}" failed`, err);
        if (mine !== token || !alive) return;
        mount(host, [h('div.banner.banner-bad', { role: 'alert' }, [
          icon('alert'),
          h('div.grow', [h('div.strong', t('settings.section.failed')), h('div.small.muted', t('settings.section.failedHint'))]),
          h('button.btn.btn-sm', { type: 'button', onclick: () => render() }, t('common.retry')),
        ])]);
      } finally {
        clearTimeout(slow);
      }
      if (keep.scroll != null) window.scrollTo(0, keep.scroll);
      if (keep.sid) focusControl(root, keep.sid);
    }

    const returning = resume && resume.section === current && Date.now() - resume.at < 2500 ? resume : null;
    resume = null;
    const focus = route.query.get('focus') || '';
    if (!returning) window.scrollTo(0, 0);
    await render(returning ? { sid: returning.sid, scroll: returning.scroll } : {});
    if (!returning && focus) {
      const el = root.querySelector(`[data-sid="${CSS.escape(focus)}"]`);
      if (el) {
        // Collapsed groups (Advanced) open before the control they hold is shown.
        const details = el.closest('details');
        if (details) details.open = true;
        el.scrollIntoView({ block: 'center' });
        focusControl(root, focus);
      }
    }

    return () => {
      alive = false;
      resume = { section: current, sid: focusedSid(root), scroll: window.scrollY, at: Date.now() };
      sectionScope.dispose();
    };
  },
};

/** Phones: every section with one line about what lives there. */
function renderIndex() {
  return h('div.page', [
    h('header.page-head', [h('h2.h-page', t('settings.index.title')), h('p.lead', t('settings.index.lead'))]),
    h('nav.card.settings-index', { 'aria-label': t('settings.nav.label') }, [
      h('div.list', SECTIONS.map((section) => h('a.row', { href: `#/settings/${section.id}`, dataset: { section: section.id } }, [
        h('div.avatar-mark', [icon(section.icon)]),
        h('div.row-main', [
          h('div.row-title', t(`settings.${section.id}.title`)),
          h('div.row-sub', t(`settings.${section.id}.lead`)),
        ]),
        icon('chevron-right', { class: 'icon-sm flip-rtl settings-chevron' }),
      ]))),
    ]),
  ]);
}

function skeleton() {
  return h('div.settings-sections', { 'aria-busy': 'true', 'aria-label': t('common.loading') }, [
    h('div.card.settings-skeleton', [h('div.skeleton'), h('div.skeleton'), h('div.skeleton')]),
    h('div.card.settings-skeleton', [h('div.skeleton'), h('div.skeleton')]),
  ]);
}
