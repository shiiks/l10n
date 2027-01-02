/**
 * Settings › Appearance: theme (three small previews), contrast, motion and text size with a live sample.
 * app.js applies every one of these to <html> as soon as the store changes.
 */
import { h, mount } from '../../../core/dom.js';
import { t, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';
import { group, choiceRow, rangeRow, radioCards } from './rows.js';

/** A miniature of the conversation screen in one colour scheme. @param {'light'|'dark'|'auto'} theme */
function themePreview(theme) {
  const pane = (scheme) => h('span.settings-theme-pane', { dataset: { scheme } }, [
    h('span.settings-theme-bubble.is-a'),
    h('span.settings-theme-bubble.is-b'),
    h('span.settings-theme-dot'),
  ]);
  return h('span.settings-theme-art', { 'aria-hidden': 'true' }, theme === 'auto' ? [pane('light'), pane('dark')] : [pane(theme)]);
}

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const option = (value, iconName) => ({
      value,
      content: [
        themePreview(value),
        h('span.settings-theme-name', [icon(iconName, { class: 'icon-sm' }), h('span', t(`settings.appearance.theme.${value}`))]),
        h('span.settings-engine-hint', t(`settings.appearance.theme.${value}Hint`)),
      ],
    });
    const theme = group({ title: t('settings.appearance.theme.title'), hint: t('settings.appearance.theme.hint') }, [
      radioCards({
        label: t('settings.appearance.theme.title'), value: store.get('ui.theme'), sid: 'ui.theme', class: 'settings-cards-grid settings-themes',
        options: [option('auto', 'monitor'), option('light', 'sun'), option('dark', 'moon')],
        onChange: (value) => store.set('ui.theme', value),
      }),
    ]);

    const percent = (value) => fmt.percent(value);
    const reset = /** @type {HTMLButtonElement} */ (h('button.btn.btn-ghost.btn-sm', {
      type: 'button', onclick: () => { store.set('ui.textScale', 1); sctx.rerender(); },
    }, [icon('replay', { class: 'icon-sm' }), h('span', t('settings.appearance.text.reset'))]));
    const paintReset = () => { reset.hidden = Math.abs(Number(store.get('ui.textScale')) - 1) < 0.001; };
    paintReset();

    const reading = group({ title: t('settings.appearance.text.group'), hint: t('settings.appearance.text.groupHint') }, [
      rangeRow({
        title: t('settings.appearance.text.title'), hint: t('settings.appearance.text.hint'), path: 'ui.textScale', min: 0.85, max: 1.5, step: 0.05,
        format: percent, onInput: paintReset,
        minLabel: t('settings.appearance.text.small'), maxLabel: t('settings.appearance.text.large'),
        after: h('div.settings-sample', [
          h('div.settings-sample-bubble', [
            h('div.settings-sample-src', t('settings.appearance.text.sampleSource')),
            h('div.say', t('settings.appearance.text.sample')),
          ]),
          reset,
        ]),
      }),
      choiceRow({
        title: t('settings.appearance.contrast.title'), hint: t('settings.appearance.contrast.hint'), path: 'ui.contrast',
        options: [
          { value: 'normal', label: t('settings.appearance.contrast.normal'), hint: t('settings.appearance.contrast.normalHint') },
          { value: 'high', label: t('settings.appearance.contrast.high'), icon: 'contrast', hint: t('settings.appearance.contrast.highHint') },
        ],
      }),
      choiceRow({
        title: t('settings.appearance.motion.title'), hint: t('settings.appearance.motion.hint'), path: 'ui.motion',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.appearance.motion.autoHint') },
          { value: 'reduced', label: t('settings.appearance.motion.reduced'), hint: t('settings.appearance.motion.reducedHint') },
        ],
      }),
    ]);

    mount(host, [theme, reading]);
  },
};
