/**
 * Settings › Diagnostics: a host for the self-test written in ui/diagnostics.js (renderDiagnostics(container, app)).
 * When that module is not part of the build, or fails, the section says so and offers the way forward.
 */
import { h, mount } from '../../../core/dom.js';
import { t } from '../../../core/i18n.js';
import { icon } from '../../icons.js';

/** Built by another unit and optional here: named indirectly so this screen loads (and type-checks) without it. */
const DIAGNOSTICS_MODULE = '../../diagnostics.js';

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope, rerender } = sctx;
    const container = h('div.settings-diagnostics');
    const placeholder = (title, hint) => h('div.card.settings-group', [h('div.empty', [
      h('div.empty-art', [icon('gauge')]),
      h('div.empty-title', title),
      h('p', hint),
      h('div.cluster', [
        h('button.btn.btn-primary', { type: 'button', onclick: () => rerender() }, [icon('refresh', { class: 'icon-sm' }), h('span', t('common.retry'))]),
        h('a.btn.btn-outline', { href: '#/settings/engines' }, t('settings.diagnostics.engines')),
      ]),
    ])]);

    let mod = null;
    try { mod = await import(DIAGNOSTICS_MODULE); } catch { mod = null; }
    if (typeof mod?.renderDiagnostics !== 'function') {
      mount(host, [placeholder(t('settings.diagnostics.missing'), t('settings.diagnostics.missingHint'))]);
      return;
    }
    try {
      const cleanup = await mod.renderDiagnostics(container, app);
      if (typeof cleanup === 'function') scope.add(cleanup);
      mount(host, [container]);
    } catch (err) {
      console.error('[settings] diagnostics failed', err);
      mount(host, [placeholder(t('settings.diagnostics.failed'), t('settings.diagnostics.failedHint'))]);
    }
  },
};
