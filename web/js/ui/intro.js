/**
 * The introduction card: held out to the other person, in THEIR language, so they know what is about to happen.
 * Uses the shipped UI translation for that language when there is one, otherwise translates the English card on the fly.
 */
import { h, mount } from '../core/dom.js';
import { t, i18n, RTL_LANGS } from '../core/i18n.js';
import { icon, logoMark } from './icons.js';

const KEYS = ['intro.hello', 'intro.body', 'intro.privacy', 'intro.ok'];
const cache = new Map();

/** @param {typeof import('../app.js').app} app @param {string} lang */
async function cardText(app, lang) {
  if (cache.has(lang)) return cache.get(lang);
  const bundle = await i18n.bundle(lang);
  let texts = bundle ? KEYS.map((key) => bundle(key)) : [];
  if (texts.length !== KEYS.length || texts.some((text) => !text)) {
    const english = KEYS.map((key) => i18n.fallback[key]);
    try {
      const engines = await import('../engines/registry.js');
      const mt = engines.resolveEngine('mt', app.store, { lang });
      const translated = await Promise.all(english.map((text) => mt.translate(text, 'en', lang).then((out) => out.text)));
      texts = translated;
    } catch {
      texts = english;
      lang = 'en';
    }
  }
  const result = { lang, hello: texts[0], body: texts[1], privacy: texts[2], ok: texts[3] };
  cache.set(lang, result);
  return result;
}

/**
 * @param {typeof import('../app.js').app} app
 * @param {string} lang  the other person's language
 */
export async function showIntro(app, lang) {
  const content = h('div.introcard-content', [h('div.spinner')]);
  const el = h('div.introcard', { role: 'dialog', 'aria-modal': 'true' }, [content]);
  const close = () => { removeEventListener('keydown', onKey); el.remove(); };
  const onKey = (event) => { if (event.key === 'Escape') close(); };
  addEventListener('keydown', onKey);
  document.body.appendChild(el);

  const card = await cardText(app, lang);
  const dir = RTL_LANGS.has(card.lang.split('-')[0]) ? 'rtl' : 'ltr';
  const speak = async () => {
    try {
      const engines = await import('../engines/registry.js');
      const tts = engines.resolveEngine('tts', app.store, { lang: card.lang });
      await tts.speak(`${card.hello} ${card.body} ${card.privacy}`, card.lang, {});
    } catch (err) {
      console.warn('[intro] could not speak', err);
    }
  };
  mount(content, [
    h('div.introcard-mark', [logoMark(56)]),
    h('div', { lang: card.lang, dir }, [
      h('h2.introcard-hello', card.hello),
      h('p.introcard-body.text', card.body),
      h('p.introcard-privacy', [icon('shield'), h('span', card.privacy)]),
    ]),
    h('div.cluster', { style: { justifyContent: 'center', '--gap': 'var(--s-3)' } }, [
      h('button.btn.btn-outline.btn-lg.btn-icon.btn-round', { type: 'button', 'aria-label': t('intro.listen'), onclick: speak }, [icon('volume')]),
      h('button.btn.btn-grad.btn-lg', { type: 'button', lang: card.lang, dir, onclick: close }, card.ok),
    ]),
  ]);
  /** @type {HTMLElement|null} */ (el.querySelector('.btn-grad'))?.focus();
}
