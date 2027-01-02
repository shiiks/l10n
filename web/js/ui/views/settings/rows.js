/**
 * Row helpers shared by every Settings section, so all options look and behave alike:
 * a group card, switch row, choice row (segmented radio group), radio cards, range row, picker row and a searchable
 * picker sheet. Controls write to the store at once (no Save button) and carry data-sid="<store path>" so the view
 * can restore focus after a re-render and other screens can deep-link to one control.
 */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';

let seq = 0;
/** @param {string} prefix */
export const nextId = (prefix) => `${prefix}-${++seq}`;

/**
 * A titled card that holds related options.
 * @param {{title: string, hint?: string, id?: string, aside?: any, class?: string}} opts
 * @param {any} children
 */
export function group(opts, children) {
  const headId = nextId('sg');
  return h('section.card.settings-group', { id: opts.id || null, class: opts.class, 'aria-labelledby': headId }, [
    h('div.settings-group-head', [
      h('div.grow', [
        h('h3.h-section', { id: headId }, opts.title),
        opts.hint ? h('p.settings-group-hint', opts.hint) : null,
      ]),
      opts.aside || null,
    ]),
    children,
  ]);
}

/**
 * On/off option. The whole row is the label, so the touch target is the row.
 * @param {{title: string, hint?: string, path?: string, value?: boolean, icon?: string, disabled?: boolean,
 *   onChange?: (on: boolean) => void, extra?: any}} opts  `extra`: links or an example shown under the row
 */
export function switchRow(opts) {
  const id = nextId('sw');
  const input = /** @type {HTMLInputElement} */ (h('input.switch', {
    type: 'checkbox', id, role: 'switch',
    checked: opts.value ?? Boolean(opts.path && store.get(opts.path)),
    disabled: Boolean(opts.disabled),
    'aria-describedby': opts.hint ? `${id}-hint` : null,
    dataset: opts.path ? { sid: opts.path } : {},
    onchange: () => {
      if (opts.path) store.set(opts.path, input.checked);
      opts.onChange?.(input.checked);
    },
  }));
  const row = h('label.row.settings-row', { for: id, class: { 'is-disabled': Boolean(opts.disabled) } }, [
    opts.icon ? h('div.avatar-mark', [icon(opts.icon)]) : null,
    h('div.row-main', [
      h('div.row-title', opts.title),
      opts.hint ? h('div.row-sub', { id: `${id}-hint` }, opts.hint) : null,
    ]),
    input,
  ]);
  if (!opts.extra) return row;
  return h('div.settings-item', [row, h('div.settings-extra', { class: { 'has-icon': Boolean(opts.icon) } }, opts.extra)]);
}

/**
 * Keyboard behaviour of a radio group: one tab stop, arrows move and select (mirrored in right-to-left layouts).
 * @param {HTMLElement} groupEl @param {(button: HTMLElement) => void} select
 */
function rovingRadios(groupEl, select) {
  const radios = () => /** @type {HTMLElement[]} */ (Array.from(groupEl.querySelectorAll('[role="radio"]')));
  const sync = () => {
    const list = radios();
    const checked = list.find((radio) => radio.getAttribute('aria-checked') === 'true' && !radio.hasAttribute('aria-disabled'));
    const stop = checked || list.find((radio) => !radio.hasAttribute('aria-disabled')) || list[0];
    for (const radio of list) radio.tabIndex = radio === stop ? 0 : -1;
  };
  groupEl.addEventListener('keydown', (event) => {
    const list = radios().filter((radio) => !radio.hasAttribute('aria-disabled'));
    const index = list.indexOf(/** @type {HTMLElement} */ (event.target));
    if (index < 0) return;
    const rtl = getComputedStyle(groupEl).direction === 'rtl';
    let next = -1;
    if (event.key === 'ArrowDown' || event.key === (rtl ? 'ArrowLeft' : 'ArrowRight')) next = (index + 1) % list.length;
    else if (event.key === 'ArrowUp' || event.key === (rtl ? 'ArrowRight' : 'ArrowLeft')) next = (index - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    if (next < 0) return;
    event.preventDefault();
    list[next].focus();
    select(list[next]);
  });
  sync();
  return sync;
}

/**
 * A few mutually exclusive options as a segmented control, with the consequence of the chosen one spelled out below.
 * @template T
 * @param {{title: string, hint?: string, path?: string, value?: T, disabled?: boolean,
 *   options: Array<{value: T, label: string, hint?: string, icon?: string}>, onChange?: (value: T) => void}} opts
 */
export function choiceRow(opts) {
  const id = nextId('ch');
  let value = opts.value !== undefined ? opts.value : store.get(opts.path);
  const consequence = h('div.settings-consequence', { 'aria-live': 'polite' });
  const seg = h('div.seg.seg-block.settings-seg', {
    role: 'radiogroup', 'aria-labelledby': `${id}-title`, 'aria-describedby': opts.hint ? `${id}-hint` : null,
    dataset: opts.path ? { sid: opts.path } : {},
  }, opts.options.map((option, index) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': String(option.value === value),
    'aria-disabled': opts.disabled ? 'true' : null,
    dataset: { index: String(index) },
    onclick: (event) => choose(/** @type {HTMLElement} */ (event.currentTarget)),
  }, [option.icon ? icon(option.icon, { class: 'icon-sm' }) : null, h('span', option.label)])));

  /** @param {HTMLElement} button */
  function choose(button) {
    if (opts.disabled) return;
    const option = opts.options[Number(button.dataset.index)];
    if (!option || option.value === value) return;
    value = option.value;
    paint();
    if (opts.path) store.set(opts.path, value);
    opts.onChange?.(value);
  }
  function paint() {
    for (const button of seg.children) {
      button.setAttribute('aria-checked', String(opts.options[Number(/** @type {HTMLElement} */ (button).dataset.index)].value === value));
    }
    const chosen = opts.options.find((option) => option.value === value);
    consequence.textContent = chosen?.hint || '';
    consequence.hidden = !chosen?.hint;
    sync();
  }
  const sync = rovingRadios(seg, choose);
  paint();

  return h('div.settings-item.settings-choice', { class: { 'is-disabled': Boolean(opts.disabled) } }, [
    h('div.settings-choice-head', [
      h('div.row-title', { id: `${id}-title` }, opts.title),
      opts.hint ? h('div.row-sub', { id: `${id}-hint` }, opts.hint) : null,
    ]),
    seg,
    consequence,
  ]);
}

/**
 * Mutually exclusive options as a list or grid of cards (engines, interface languages, themes, audio routes).
 * @template T
 * @param {{label: string, value: T, sid?: string, class?: string,
 *   options: Array<{value: T, content: any, after?: any, disabled?: boolean, class?: string, label?: string}>,
 *   onChange: (value: T) => void}} opts  `content` is the inside of the card; `after` holds controls that belong to
 *   the card but must not nest inside the radio; `label` an aria-label when the card's text is not a good name
 */
export function radioCards(opts) {
  const el = h('div.settings-cards', {
    role: 'radiogroup', 'aria-label': opts.label, class: opts.class, dataset: opts.sid ? { sid: opts.sid } : {},
  }, opts.options.map((option, index) => {
    const button = h('button.settings-card', {
      type: 'button', role: 'radio', class: option.class,
      'aria-checked': String(option.value === opts.value),
      'aria-disabled': option.disabled ? 'true' : null,
      'aria-label': option.label || null,
      dataset: { index: String(index) },
      onclick: (event) => choose(/** @type {HTMLElement} */ (event.currentTarget)),
    }, [
      h('span.settings-card-body', option.content),
      h('span.settings-card-mark', { 'aria-hidden': 'true' }, [icon('check', { class: 'icon-sm' })]),
    ]);
    // Controls that belong to a card (a "fix this" button, a sub-choice) sit beside the radio, never inside it.
    return option.after ? h('div.settings-card-wrap', [button, h('div.settings-card-after', option.after)]) : button;
  }));
  const radios = () => /** @type {HTMLElement[]} */ (Array.from(el.querySelectorAll('[role="radio"]')));
  /** @param {HTMLElement} button */
  function choose(button) {
    const option = opts.options[Number(button.dataset.index)];
    if (!option || option.disabled || button.getAttribute('aria-checked') === 'true') return;
    for (const other of radios()) other.setAttribute('aria-checked', String(other === button));
    sync();
    opts.onChange(option.value);
  }
  const sync = rovingRadios(el, choose);
  return el;
}

/**
 * A value on a scale. Writes on every movement, so the effect is seen (or heard) while dragging.
 * @param {{title: string, hint?: string, path: string, min: number, max: number, step: number,
 *   format: (value: number) => string, onInput?: (value: number) => void, after?: any, minLabel?: string, maxLabel?: string}} opts
 */
export function rangeRow(opts) {
  const id = nextId('rg');
  const initial = Number(store.get(opts.path));
  const start = Number.isFinite(initial) ? Math.min(opts.max, Math.max(opts.min, initial)) : opts.min;
  const output = h('output.settings-range-value.tnum', { for: id }, opts.format(start));
  const input = /** @type {HTMLInputElement} */ (h('input.range', {
    type: 'range', id, min: String(opts.min), max: String(opts.max), step: String(opts.step), value: String(start),
    'aria-valuetext': opts.format(start),
    'aria-describedby': opts.hint ? `${id}-hint` : null,
    dataset: { sid: opts.path },
    oninput: () => {
      const value = Number(input.value);
      output.textContent = opts.format(value);
      input.setAttribute('aria-valuetext', opts.format(value));
      store.set(opts.path, value);
      opts.onInput?.(value);
    },
  }));
  return h('div.settings-item.settings-range', [
    h('div.settings-range-head', [
      h('div.grow', [
        h('label.row-title', { for: id }, opts.title),
        opts.hint ? h('div.row-sub', { id: `${id}-hint` }, opts.hint) : null,
      ]),
      output,
    ]),
    h('div.settings-range-track', [
      opts.minLabel ? h('span.settings-range-end', { 'aria-hidden': 'true' }, opts.minLabel) : null,
      input,
      opts.maxLabel ? h('span.settings-range-end', { 'aria-hidden': 'true' }, opts.maxLabel) : null,
    ]),
    opts.after || null,
  ]);
}

/**
 * A row that shows the current value and opens something to change it (a picker sheet, another screen).
 * @param {{title: string, hint?: string, value?: string, valueLang?: string, icon?: string, sid?: string,
 *   onClick?: () => void, href?: string, external?: boolean}} opts
 */
export function pickerRow(opts) {
  const inside = [
    opts.icon ? h('div.avatar-mark', [icon(opts.icon)]) : null,
    h('div.row-main', [
      h('div.row-title', opts.title),
      opts.hint ? h('div.row-sub', opts.hint) : null,
    ]),
    opts.value ? h('span.settings-value', opts.valueLang ? { lang: opts.valueLang, dir: 'auto' } : {}, opts.value) : null,
    icon(opts.external ? 'external' : 'chevron-right', { class: `icon-sm settings-chevron${opts.external ? '' : ' flip-rtl'}` }),
  ];
  const data = opts.sid ? { sid: opts.sid } : {};
  if (opts.href) {
    return h('a.row.settings-row', {
      href: opts.href, dataset: data,
      target: opts.external ? '_blank' : null, rel: opts.external ? 'noopener noreferrer' : null,
    }, inside);
  }
  return h('button.row.settings-row', { type: 'button', dataset: data, onclick: opts.onClick }, inside);
}

/**
 * An option whose value comes from a long list: title and hint like every other option, then a field-like button
 * that shows the current value and opens the list.
 * @param {{title: string, hint?: string, value: string, sid?: string, onClick: () => void}} opts
 */
export function pickerField(opts) {
  const id = nextId('pf');
  return h('div.settings-item.settings-choice', [
    h('div.settings-choice-head', [
      h('div.row-title', { id: `${id}-title` }, opts.title),
      opts.hint ? h('div.row-sub', { id: `${id}-hint` }, opts.hint) : null,
    ]),
    h('button.input.settings-pickbtn', {
      type: 'button', 'aria-haspopup': 'dialog', 'aria-labelledby': `${id}-title ${id}-value`,
      'aria-describedby': opts.hint ? `${id}-hint` : null,
      dataset: opts.sid ? { sid: opts.sid } : {}, onclick: opts.onClick,
    }, [
      h('span.settings-pickbtn-value', { id: `${id}-value` }, opts.value),
      icon('chevron-down', { class: 'icon-sm settings-chevron' }),
    ]),
  ]);
}

/** Accent- and case-insensitive key for searching names in any script. @param {string} text */
export function fold(text) {
  return String(text || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLocaleLowerCase().replace(/[_/,.()\-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * @typedef {Object} PickerItem
 * @property {string} value
 * @property {string} label            the name people look for, in the interface language
 * @property {string} [sub]            secondary line
 * @property {string} [code]           a code shown at the end of the row (ISO code, UTC offset)
 * @property {string} [search]         extra words to match (names in other languages, aliases)
 * @property {boolean} [pinned]        always listed first while nothing is typed (e.g. "Automatic")
 */

/**
 * A searchable single-choice list in a sheet. Fast with hundreds of rows: search keys are folded once, and rows are
 * created a page at a time as the list is scrolled.
 * @param {typeof import('../../../app.js').app} app
 * @param {{title: string, placeholder: string, items: PickerItem[], value: string, lead?: string}} opts
 * @returns {Promise<string|undefined>} the chosen value, or undefined when dismissed
 */
export function openPicker(app, opts) {
  const PAGE = 60;
  const indexed = opts.items.map((item) => ({ item, key: fold(`${item.label} ${item.sub || ''} ${item.code || ''} ${item.value} ${item.search || ''}`) }));
  // The current choice sits right under the pinned rows, so it is visible without scrolling.
  const pinned = indexed.filter((entry) => entry.item.pinned);
  const chosen = indexed.filter((entry) => !entry.item.pinned && entry.item.value === opts.value);
  const rest = indexed.filter((entry) => !entry.item.pinned && entry.item.value !== opts.value);
  const ordered = [...pinned, ...chosen, ...rest];

  const listId = nextId('pk');
  const search = /** @type {HTMLInputElement} */ (h('input.input', {
    type: 'search', placeholder: opts.placeholder, 'aria-label': opts.placeholder, autocomplete: 'off', spellcheck: false,
    enterKeyHint: 'search', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': listId,
  }));
  const list = h('div.settings-picker-list', { role: 'listbox', id: listId, 'aria-label': opts.title });
  const sentinel = h('div.settings-picker-more', { 'aria-hidden': 'true' });
  const none = h('div.empty.settings-picker-none', { hidden: true }, [h('div.empty-art', [icon('search')]), h('p', { role: 'status' })]);
  const count = h('div.sr-only', { role: 'status', 'aria-live': 'polite' });

  /** @type {typeof ordered} */
  let shown = ordered;
  let rendered = 0;

  /** @param {PickerItem} item */
  const optionEl = (item) => h('button.settings-picker-opt', {
    type: 'button', role: 'option', 'aria-selected': String(item.value === opts.value), tabindex: '-1',
    onclick: () => sheet.close(item.value),
  }, [
    h('span.settings-picker-names', [
      h('span.settings-picker-label', item.label),
      item.sub ? h('span.settings-picker-sub', item.sub) : null,
    ]),
    item.code ? h('span.settings-picker-code.tnum', { dir: 'ltr' }, item.code) : null,
    item.value === opts.value ? icon('check', { class: 'icon-sm settings-picker-check' }) : null,
  ]);

  function renderMore() {
    const end = Math.min(shown.length, rendered + PAGE);
    const fragment = document.createDocumentFragment();
    for (; rendered < end; rendered += 1) fragment.appendChild(optionEl(shown[rendered].item));
    list.appendChild(fragment);
    sentinel.hidden = rendered >= shown.length;
  }

  function applyFilter() {
    const terms = fold(search.value).split(' ').filter(Boolean);
    if (!terms.length) shown = ordered;
    else {
      const first = terms[0];
      const hits = indexed.filter((entry) => terms.every((term) => entry.key.includes(term)));
      // Names that start with what was typed come before names that merely contain it.
      const rank = (entry) => (entry.key.startsWith(first) ? 0 : entry.key.includes(` ${first}`) ? 1 : 2);
      shown = hits.map((entry, index) => ({ entry, index, rank: rank(entry) }))
        .sort((x, y) => x.rank - y.rank || x.index - y.index).map((hit) => hit.entry);
    }
    list.replaceChildren();
    rendered = 0;
    renderMore();
    none.hidden = shown.length > 0;
    /** @type {HTMLElement} */ (none.querySelector('p')).textContent = shown.length ? '' : t('settings.picker.none', { query: search.value.trim() });
    count.textContent = shown.length ? t('settings.picker.count', { count: shown.length }) : '';
    sheet?.body.scrollTo?.(0, 0);
  }

  const options = () => /** @type {HTMLElement[]} */ (Array.from(list.children));
  search.addEventListener('input', applyFilter);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { options()[0]?.click(); event.preventDefault(); }
    if (event.key === 'ArrowDown') { options()[0]?.focus(); event.preventDefault(); }
  });
  list.addEventListener('keydown', (event) => {
    const all = options();
    const index = all.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (index < 0) return;
    if (event.key === 'ArrowDown') {
      if (index === all.length - 1 && rendered < shown.length) renderMore();
      options()[index + 1]?.focus();
      event.preventDefault();
    } else if (event.key === 'ArrowUp') { (index > 0 ? all[index - 1] : search).focus(); event.preventDefault(); }
    else if (event.key === 'Home') { all[0]?.focus(); event.preventDefault(); }
    else if (event.key === 'End') { all[all.length - 1]?.focus(); event.preventDefault(); }
  });

  /** @type {IntersectionObserver|null} */
  let observer = null;
  const sheet = app.openSheet({
    title: opts.title,
    class: 'settings-picker',
    body: [
      opts.lead ? h('p.muted.small.settings-picker-lead', opts.lead) : null,
      h('div.settings-picker-search', [h('div.input-group', [icon('search'), search])]),
      count, list, sentinel, none,
    ],
    onClose: () => observer?.disconnect(),
  });
  applyFilter();
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && rendered < shown.length) renderMore();
    }, { root: sheet.body, rootMargin: '400px' });
    observer.observe(sentinel);
  } else {
    while (rendered < shown.length) renderMore();
  }
  search.focus();
  return sheet.closed;
}

/** A small status chip: icon + words, never colour alone. @param {'ok'|'warn'|'bad'|'info'|'plain'} tone @param {string} iconName @param {string} text */
export function statusChip(tone, iconName, text) {
  return h(`span.chip${tone === 'plain' ? '' : `.chip-${tone}`}`, [icon(iconName), h('span', text)]);
}

/** "Where it runs" badge for an engine or a stage. @param {string} where */
export function whereChip(where) {
  const local = where === 'device' || where === 'box';
  const name = i18n.has(`privacy.where.${where}`) ? t(`privacy.where.${where}`) : where;
  return statusChip(local ? 'ok' : 'plain', where === 'device' ? 'cpu' : where === 'box' ? 'box' : 'cloud', name);
}

/** External link that opens in a new tab and says so. @param {string} href @param {string} label */
export function externalLink(href, label) {
  return h('a.settings-link', { href, target: '_blank', rel: 'noopener noreferrer' }, [
    h('span', label), icon('external', { class: 'icon-sm' }), h('span.sr-only', t('settings.link.newTab')),
  ]);
}

/** Replace a host's children. Re-exported so sections need one import for the common cases. */
export { mount, fmt };
