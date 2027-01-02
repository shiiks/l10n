/**
 * Library: what was said (History), what is worth keeping (Phrasebook), how my words must be translated
 * (Glossary) and what has already been translated (Translation memory).
 *
 * Route: #/library/<tab>[/<id>] with tabs history | phrases | glossary | memory. Switching a tab replaces the
 * route, so the shell mounts this view again and only the tab that is shown is ever loaded and rendered.
 */
import { h, mount } from '../../core/dom.js';
import { t, i18n } from '../../core/i18n.js';
import { icon } from '../icons.js';
import { skeletonRows, errorState } from './library/common.js';
import { seedDemo } from './library/seed.js';

const TABS = [
  { id: 'history', icon: 'history', load: () => import('./library/history.js') },
  { id: 'phrases', icon: 'bookmark', load: () => import('./library/phrases.js') },
  { id: 'glossary', icon: 'tag', load: () => import('./library/glossary.js') },
  { id: 'memory', icon: 'database', load: () => import('./library/memory.js') },
];

/** Set when a tab was chosen from the keyboard: the new mount gives the focus back to the tab list. */
let focusTabAfterMount = false;

export default {
  /**
   * @param {HTMLElement} root
   * @param {import('../shell.js').ViewContext} ctx
   */
  async mount(root, ctx) {
    const { app, scope, route } = ctx;
    root.classList.add('library');
    const current = TABS.find((tab) => tab.id === route.params[0]) || TABS[0];
    let gone = false;
    scope.add(() => { gone = true; });

    /** @param {typeof TABS[number]} tab @param {boolean} [keyboard] */
    function select(tab, keyboard) {
      if (tab.id === current.id && !route.params[1]) return;
      focusTabAfterMount = Boolean(keyboard);
      app.router.replace(`library/${tab.id}`);
    }

    const buttons = TABS.map((tab) => h('button.tab', {
      type: 'button', role: 'tab', id: `library-tab-${tab.id}`,
      'aria-selected': String(tab.id === current.id), 'aria-controls': 'library-panel',
      tabindex: tab.id === current.id ? '0' : '-1',
      onclick: () => select(tab),
    }, [icon(tab.icon, { class: 'icon-sm' }), t(`library.tab.${tab.id}`)]));

    const tabs = h('div.tabs.library-tabs', {
      role: 'tablist', 'aria-label': t('library.tabs.label'),
      onkeydown: (/** @type {KeyboardEvent} */ ev) => {
        const index = TABS.indexOf(current);
        const forward = i18n.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
        const backward = i18n.dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
        let next = -1;
        if (ev.key === forward) next = (index + 1) % TABS.length;
        else if (ev.key === backward) next = (index - 1 + TABS.length) % TABS.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = TABS.length - 1;
        if (next < 0) return;
        ev.preventDefault();
        select(TABS[next], true);
      },
    }, buttons);

    const panel = h('section.library-panel', {
      id: 'library-panel', role: 'tabpanel', 'aria-labelledby': `library-tab-${current.id}`,
      dataset: { tab: current.id },
    });
    mount(root, [h('div.page.library-page', [tabs, panel])]);

    if (focusTabAfterMount) {
      focusTabAfterMount = false;
      buttons[TABS.indexOf(current)].focus();
    }
    buttons[TABS.indexOf(current)].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

    async function load() {
      mount(panel, [skeletonRows(4)]);
      panel.setAttribute('aria-busy', 'true');
      try {
        const db = await app.db;
        await seedDemo(app, db);
        const mod = await current.load();
        if (gone) return;
        await mod.default(panel, { ...ctx, db, reload: load });
      } catch (err) {
        if (gone) return;
        mount(panel, [errorState(app, err, load)]);
      } finally {
        panel.removeAttribute('aria-busy');
      }
    }
    await load();
  },
};

/**
 * @typedef {import('../shell.js').ViewContext & {db: import('../../core/db.js').Db, reload: () => Promise<void>}} TabContext
 */
