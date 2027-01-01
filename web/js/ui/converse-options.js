/** Options for a conversation: speak aloud, who hears what (earbud routing), table mode, clear, export. */
import { h, mount } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { store } from '../core/store.js';
import { icon } from './icons.js';

/**
 * @param {typeof import('../app.js').app} app
 * @param {{onClear: () => void, onExport: () => void, hasLines: () => boolean}} opts
 */
export async function openConverseOptions(app, opts) {
  const router = await app.audioRouter();
  const caps = router?.capabilities?.() || { split: false, devices: false };
  const body = h('div.stack');

  const switchRow = (label, hint, path) => h('label.row', [
    h('div.row-main', [h('div.row-title', label), hint ? h('div.row-sub', hint) : null]),
    h('input.switch', { type: 'checkbox', checked: !!store.get(path), onchange: (event) => store.set(path, event.target.checked) }),
  ]);

  const routing = h('div.stack.stack-2', { role: 'radiogroup', 'aria-label': t('converse.earbuds.title') });
  function renderRouting() {
    const current = store.get('audio.routing');
    const option = (value, label, hint, available) => h('button.row.route-option', {
      type: 'button', role: 'radio', 'aria-checked': String(current === value), disabled: !available,
      onclick: async () => {
        store.set('audio.routing', value);
        await router?.setMode(value, { sinkA: store.get('audio.sinkA'), sinkB: store.get('audio.sinkB') });
        renderRouting();
      },
    }, [
      h('div.avatar-mark', [icon(value === 'default' ? 'volume' : value === 'split' ? 'headphones' : 'phone')]),
      h('div.row-main', [h('div.row-title', label), h('div.row-sub', available ? hint : t('converse.earbuds.unavailable'))]),
      current === value ? icon('check-circle', { class: 'route-check' }) : null,
    ]);
    mount(routing, [
      option('default', t('converse.earbuds.default'), t('converse.earbuds.defaultHint'), true),
      option('split', t('converse.earbuds.split'), t('converse.earbuds.splitHint'), !!caps.split),
      option('devices', t('converse.earbuds.devices'), t('converse.earbuds.devicesHint'), !!caps.devices),
      current === 'split' && router ? h('button.btn.btn-outline.btn-sm', {
        type: 'button', style: { alignSelf: 'flex-start' },
        onclick: async () => {
          const { playTone } = await import('../audio/router.js');
          await playTone(router, 'a', { freq: 523, ms: 450 });
          await playTone(router, 'b', { freq: 784, ms: 450 });
        },
      }, [icon('volume', { class: 'icon-sm' }), t('converse.earbuds.test')]) : null,
    ]);
  }
  renderRouting();

  const sheet = app.openSheet({ title: t('converse.options.title'), body });
  mount(body, [
    h('div.list', [switchRow(t('converse.options.speak'), '', 'audio.speak')]),
    h('section.stack.stack-2', [h('div.h-label', t('converse.earbuds.title')), routing]),
    h('div.cluster', [
      h('button.btn.btn-outline', { type: 'button', disabled: !opts.hasLines(), onclick: () => { sheet.close(); opts.onExport(); } }, [icon('download', { class: 'icon-sm' }), t('converse.options.export')]),
      h('button.btn.btn-danger', { type: 'button', disabled: !opts.hasLines(), onclick: () => { sheet.close(); opts.onClear(); } }, [icon('trash', { class: 'icon-sm' }), t('converse.options.clear')]),
    ]),
  ]);
}
