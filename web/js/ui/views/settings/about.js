/**
 * Settings › About: what l10n is and what makes it different, installing it, the keyboard shortcuts it really has,
 * the open-source work it stands on, and where the code lives.
 */
import { h, mount } from '../../../core/dom.js';
import { t } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { VERSION, REPO_URL } from '../../../version.js';
import { icon, logoMark } from '../../icons.js';
import { group, pickerRow, statusChip } from './rows.js';

/** Open-source components and models the app uses. Names and licences are proper nouns: not translated. */
const CREDITS = [
  { name: 'PeerJS', licence: 'MIT', url: 'https://peerjs.com/' },
  { name: 'qrcode-generator', licence: 'MIT', url: 'https://github.com/kazuhikoarase/qrcode-generator' },
  { name: 'transformers.js', licence: 'Apache-2.0', url: 'https://github.com/huggingface/transformers.js' },
  { name: 'Whisper', licence: 'MIT', url: 'https://github.com/openai/whisper', what: 'models' },
  { name: 'Opus-MT', licence: 'CC-BY-4.0', url: 'https://github.com/Helsinki-NLP/Opus-MT', what: 'models' },
  { name: 'Firefox Translations', licence: 'MPL-2.0', url: 'https://github.com/mozilla/firefox-translations-models', what: 'models' },
  { name: 'Lucide', licence: 'ISC', url: 'https://lucide.dev/', what: 'icons' },
];

/** The shortcuts the app really has (sheets, pickers, radio groups, table mode). Key names are symbols, not words. */
const SHORTCUTS = [
  { keys: ['Esc'], what: 'escape' },
  { keys: ['↑', '↓'], what: 'arrows' },
  { keys: ['←', '→'], what: 'options' },
  { keys: ['Enter'], what: 'enter' },
  { keys: ['Tab'], what: 'tab' },
];

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope } = sctx;

    const hero = h('section.card.card-tint.settings-about', [
      h('div.settings-about-logo', [logoMark(64)]),
      h('div.settings-about-text', [
        h('div.settings-about-name', [
          h('span.settings-about-title', t('common.appName')),
          h('span.chip.tnum', { dir: 'ltr' }, t('settings.about.version', { version: VERSION })),
        ]),
        h('p.settings-about-tagline', t('common.tagline')),
      ]),
    ]);

    const point = (iconName, key) => h('li.settings-point', [
      h('div.avatar-mark', [icon(iconName)]),
      h('div', [h('div.row-title', t(`settings.about.point.${key}.title`)), h('div.row-sub', t(`settings.about.point.${key}.body`))]),
    ]);
    const different = group({ title: t('settings.about.different') }, [
      h('ul.settings-points', [point('ruler', 'localizes'), point('shield', 'private'), point('broadcast', 'rooms'), point('languages', 'selfloc')]),
    ]);

    // ---- install -----------------------------------------------------------------------------
    const installHost = h('div.list');
    function renderInstall() {
      const state = store.get('rt.install');
      const prompt = /** @type {any} */ (app).installPrompt;
      let action;
      let hint = t('pwa.install.body');
      if (state === 'installed') action = statusChip('ok', 'check', t('pwa.install.done'));
      else if (state === 'available' && prompt?.prompt) {
        action = h('button.btn.btn-primary.btn-sm', {
          type: 'button', dataset: { action: 'install' },
          onclick: async () => {
            try { await prompt.prompt(); } catch { /* the offer can be used once; the browser will make another */ }
          },
        }, [icon('download', { class: 'icon-sm' }), h('span', t('pwa.install.button'))]);
      } else if (isIos()) hint = t('pwa.install.ios');
      else hint = t('settings.about.install.manual');
      mount(installHost, [h('div.row.settings-row', { dataset: { install: state || 'unavailable' } }, [
        h('div.avatar-mark', [icon('phone')]),
        h('div.row-main', [h('div.row-title', t('pwa.install.title')), h('div.row-sub', hint)]),
        action || null,
      ])]);
    }
    renderInstall();
    scope.add(store.subscribe('rt.install', renderInstall));
    const install = group({ title: t('settings.about.install.group') }, [installHost]);

    // ---- shortcuts ---------------------------------------------------------------------------
    const shortcuts = group({ title: t('settings.about.shortcuts.title'), hint: t('settings.about.shortcuts.hint') }, [
      h('dl.settings-shortcuts', SHORTCUTS.map((shortcut) => h('div', [
        h('dt', shortcut.keys.map((key) => h('kbd.kbd', { dir: 'ltr' }, key))),
        h('dd', t(`settings.about.shortcuts.${shortcut.what}`)),
      ]))),
    ]);

    // ---- credits -----------------------------------------------------------------------------
    const credits = group({ title: t('settings.about.credits.title'), hint: t('settings.about.credits.hint') }, [
      h('ul.settings-credits', CREDITS.map((credit) => h('li', [
        h('a.settings-link', { href: credit.url, target: '_blank', rel: 'noopener noreferrer', lang: 'en' }, [
          h('span', credit.name), icon('external', { class: 'icon-sm' }), h('span.sr-only', t('settings.link.newTab')),
        ]),
        credit.what ? h('span.small.muted', t(`settings.about.credits.${credit.what}`)) : null,
        h('span.chip.mono', { dir: 'ltr', lang: 'en' }, credit.licence),
      ]))),
      h('div.list', [
        pickerRow({
          title: t('settings.about.repo.title'), hint: t('settings.about.repo.hint'), icon: 'link', href: REPO_URL, external: true,
        }),
      ]),
    ]);

    mount(host, [hero, different, install, shortcuts, credits]);
  },
};
