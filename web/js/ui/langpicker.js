/** Language picker: searchable by name in the UI language, by autonym, by English name or by code. */
import { h, mount } from '../core/dom.js';
import { t, i18n } from '../core/i18n.js';
import { icon } from './icons.js';
import { openSheet } from './sheet.js';

/** Two or three letters for the round language badge. @param {string} code */
export function langBadge(code) {
  if (!code || code === 'auto') return '··';
  if (code === 'zh-Hans') return '简';
  if (code === 'zh-Hant') return '繁';
  return code.split('-')[0].slice(0, 3);
}

/**
 * @param {typeof import('../app.js').app} app
 * @param {{title?: string, value?: string, side?: 'a'|'b', allowAuto?: boolean, engine?: string, exclude?: string[]}} opts
 *   engine: only offer languages the given registry engine key supports (e.g. 'live')
 * @returns {Promise<string|null>}
 */
export function pickLanguage(app, opts = {}) {
  const langs = app.langs;
  const all = (langs?.LANGUAGES || []).filter((lang) => (!opts.engine || langs.supports(lang.code, opts.engine)) && !(opts.exclude || []).includes(lang.code));
  const byCode = new Map(all.map((lang) => [lang.code, lang]));
  const collator = new Intl.Collator(i18n.fmtLocale.split('-u-')[0], { sensitivity: 'base' });
  const displayName = (lang) => i18n.langName(lang.code);
  const sorted = [...all].sort((x, y) => collator.compare(displayName(x), displayName(y)));

  const list = h('div.langlist', { role: 'listbox', 'aria-label': t('lang.pick.title') });
  const search = /** @type {HTMLInputElement} */ (h('input.input', {
    type: 'search', placeholder: t('lang.pick.search'), 'aria-label': t('common.search'),
    autocomplete: 'off', autocapitalize: 'off', spellcheck: false, enterkeyhint: 'search',
  }));

  const sheet = openSheet({
    title: opts.title || t('lang.pick.title'),
    body: h('div.stack.stack-2', [h('div.input-group', { style: { position: 'sticky', top: '0', zIndex: '1', background: 'var(--surface)', paddingBlock: '.25rem' } }, [icon('search'), search]), list]),
  });

  /** @param {import('../core/languages.js').Lang|{code: 'auto'}} lang */
  const option = (lang) => {
    const code = lang.code;
    const isAuto = code === 'auto';
    const autonym = isAuto ? t('common.lang.auto') : /** @type {any} */ (lang).autonym || /** @type {any} */ (lang).name;
    const localized = isAuto ? '' : displayName(/** @type {any} */ (lang));
    const tags = [];
    if (!isAuto && langs.supports(code, 'live')) tags.push(h('span.chip.chip-grad', { title: t('lang.tag.liveHint') }, [icon('zap'), t('lang.tag.live')]));
    return h('button.langopt', {
      type: 'button', role: 'option', 'aria-selected': String(code === opts.value), 'data-code': code,
      onclick: () => sheet.close(code),
    }, [
      h(`span.langdot${opts.side === 'b' ? '.b' : ''}`, { 'aria-hidden': 'true' }, isAuto ? [icon('sparkles', { class: 'icon-sm' })] : langBadge(code)),
      h('span.langopt-names', [
        h('span.langopt-auto', isAuto ? {} : { lang: code, dir: 'auto' }, autonym),
        localized && localized.toLocaleLowerCase() !== String(autonym).toLocaleLowerCase() ? h('span.langopt-en', localized) : null,
      ]),
      h('span.langopt-tags', tags),
      code === opts.value ? icon('check', { class: 'icon-sm' }) : null,
    ]);
  };

  const group = (label, items) => (items.length ? [h('div.h-label.langgroup', label), ...items.map(option)] : []);

  function render() {
    const query = search.value.trim();
    if (query) {
      const found = (langs.searchLanguages ? langs.searchLanguages(query, i18n.fmtLocale.split('-u-')[0]) : sorted.filter((lang) => `${lang.name} ${lang.autonym} ${lang.code}`.toLowerCase().includes(query.toLowerCase())))
        .filter((lang) => byCode.has(lang.code));
      mount(list, found.length ? found.map(option) : [h('div.empty', [h('div.empty-art', [icon('search')]), h('p', t('lang.pick.none', { query }))])]);
      return;
    }
    const recent = (app.store.get('langs.recent') || []).map((code) => byCode.get(code)).filter(Boolean);
    const indian = sorted.filter((lang) => lang.group === 'indian');
    mount(list, [
      opts.allowAuto ? option({ code: 'auto' }) : null,
      ...group(t('lang.pick.recent'), recent),
      ...group(t('lang.pick.india'), indian),
      ...group(t('lang.pick.all'), sorted),
    ]);
  }

  search.addEventListener('input', render);
  search.addEventListener('keydown', (event) => {
    const first = /** @type {HTMLElement|null} */ (list.querySelector('.langopt'));
    if (event.key === 'Enter') { first?.click(); event.preventDefault(); }
    if (event.key === 'ArrowDown') { first?.focus(); event.preventDefault(); }
  });
  list.addEventListener('keydown', (event) => {
    const options = /** @type {HTMLElement[]} */ (Array.from(list.querySelectorAll('.langopt')));
    const index = options.indexOf(/** @type {any} */ (document.activeElement));
    if (event.key === 'ArrowDown' && index < options.length - 1) { options[index + 1].focus(); event.preventDefault(); }
    if (event.key === 'ArrowUp') { (index > 0 ? options[index - 1] : search).focus(); event.preventDefault(); }
  });

  render();
  // Phones pop the keyboard on focus, which hides the list; focus the field only with a fine pointer.
  if (matchMedia('(pointer: fine)').matches) search.focus();
  else list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' });

  return sheet.closed.then((code) => code || null);
}
