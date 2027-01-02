/**
 * Correct the wording where you see it.
 *
 * While this mode is on, every text the app shows carries an invisible mark naming its message
 * (core/i18n.js). Pressing and holding a text — or right-clicking it, or the menu key on a focused control —
 * opens that message for correction instead of doing what the control does. Ordinary taps keep working, so
 * people can walk through the whole app and fix what they find. Corrections are saved on this device
 * (ui/selflocalize.js) and can be exported to contribute.
 */
import { h } from '../core/dom.js';
import { i18n, t, stripMarks } from '../core/i18n.js';
import { icon } from './icons.js';
import { openLocaleEditor, exportLocale } from './selflocalize.js';

/** @typedef {typeof import('../app.js').app} App */

const HOLD_MS = 550;
const MOVE_TOLERANCE = 12;
const ATTRIBUTES = ['aria-label', 'placeholder', 'title', 'alt'];
const MAX_KEYS = 6;

/** The mode in progress, so that it cannot be started twice. @type {{stop: () => void}|null} */
let active = null;

const CONTROLS = 'button, a, label, summary, option, [role="button"], [role="tab"], [role="option"], [role="radio"], [role="switch"], [role="menuitem"]';

/**
 * The messages behind what was pressed. The element's own words and labels come first, then those of its
 * nearest ancestors (an icon inside a button leads to the button's text). The text of a whole container is
 * never used: pressing the empty part of a screen corrects nothing.
 * @param {Element|null} target
 * @returns {string[]}
 */
export function keysAt(target) {
  let element = target;
  for (let depth = 0; element && depth < 5; depth += 1, element = element.parentElement) {
    const texts = Array.from(element.childNodes).filter((node) => node.nodeType === 3).map((node) => node.nodeValue || '');
    if (element.matches(CONTROLS)) texts.push(element.textContent || '');   // a control is one thing, whatever it wraps
    for (const name of ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value) texts.push(value);
    }
    const keys = i18n.keysIn(texts.join(' '));
    if (keys.length) return keys.slice(0, MAX_KEYS);
  }
  return [];
}

/**
 * Start correcting in place. Does nothing for English or when the mode is already on.
 * @param {App} app
 * @returns {Promise<{stop: () => void}|null>}
 */
export async function startCorrecting(app) {
  if (active) return active;
  const tag = i18n.locale;
  const editor = await openLocaleEditor(app, tag);
  if (!editor) return null;

  const root = document.documentElement;
  let corrections = 0;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let holdTimer;
  let holdStart = { x: 0, y: 0 };
  let swallowClick = false;
  let openedAt = 0;
  /** @type {Element|null} */
  let hot = null;

  const ours = (/** @type {EventTarget|null} */ node) => node instanceof Element && Boolean(node.closest('.incontext-ui'));

  /** @param {Element|null} target */
  function open(target) {
    const keys = keysAt(target);
    if (!keys.length) return false;
    if (Date.now() - openedAt < 400) return true;   // a long press and its context-menu event arrive together
    openedAt = Date.now();
    const before = editor.locale.edited.length;
    const sheet = app.openSheet({
      title: stripMarks(t('selfloc.incontext.title')),
      class: 'incontext-ui',
      body: h('div.stack.selfloc-rows', keys.map(editor.row)),
      foot: [h('button.btn.btn-primary', { type: 'button', onclick: () => sheet.close() }, t('common.done'))],
      onClose: async () => {
        await editor.flush();
        corrections += Math.max(0, editor.locale.edited.length - before);
        // Redraw so that every place this message appears shows the correction.
        i18n.emit('change', { locale: i18n.locale, dir: i18n.dir });
        updateBar();
      },
    });
    return true;
  }

  const onContextMenu = (/** @type {MouseEvent} */ event) => {
    if (ours(event.target)) return;
    if (open(/** @type {Element} */ (event.target))) { event.preventDefault(); event.stopPropagation(); }
  };
  const cancelHold = () => { clearTimeout(holdTimer); holdTimer = undefined; };
  const onPointerDown = (/** @type {PointerEvent} */ event) => {
    cancelHold();
    if (event.pointerType === 'mouse' || ours(event.target)) return;   // the mouse has its right button
    holdStart = { x: event.clientX, y: event.clientY };
    const target = /** @type {Element} */ (event.target);
    holdTimer = setTimeout(() => { holdTimer = undefined; if (open(target)) swallowClick = true; }, HOLD_MS);
  };
  const onPointerMove = (/** @type {PointerEvent} */ event) => {
    if (holdTimer && Math.hypot(event.clientX - holdStart.x, event.clientY - holdStart.y) > MOVE_TOLERANCE) cancelHold();
  };
  const onClick = (/** @type {MouseEvent} */ event) => {
    if (!swallowClick) return;
    swallowClick = false;
    if (!ours(event.target)) { event.preventDefault(); event.stopPropagation(); }   // the press that opened the editor
  };
  const onOver = (/** @type {PointerEvent} */ event) => {
    const target = /** @type {Element} */ (event.target);
    if (hot === target) return;
    hot?.classList.remove('incontext-hot');
    hot = !ours(target) && keysAt(target).length ? target : null;
    hot?.classList.add('incontext-hot');
  };

  const label = h('span.incontext-label');
  const exportButton = h('button.btn.btn-ghost.btn-sm', { type: 'button', hidden: true, onclick: () => exportLocale(app, editor) }, [icon('download', { class: 'icon-sm' }), h('span')]);
  const doneButton = h('button.btn.btn-primary.btn-sm', { type: 'button', onclick: () => stop() });
  const bar = h('div.incontext-bar.incontext-ui', { role: 'region' }, [icon('edit'), label, exportButton, doneButton]);

  function updateBar() {
    // The bar's own texts are taken without marks: pressing them must never open the editor.
    const touch = matchMedia('(pointer: coarse)').matches;
    label.textContent = stripMarks(corrections
      ? t('selfloc.incontext.count', { count: corrections })
      : t(touch ? 'selfloc.incontext.bar.touch' : 'selfloc.incontext.bar.mouse'));
    bar.setAttribute('aria-label', stripMarks(t('selfloc.incontext.start')));
    exportButton.hidden = editor.locale.edited.length === 0;
    /** @type {HTMLElement} */ (exportButton.lastElementChild).textContent = stripMarks(t('selfloc.export'));
    doneButton.textContent = stripMarks(t('common.done'));
  }

  const listen = /** @type {Array<[string, (event: any) => void, boolean|AddEventListenerOptions]>} */ ([
    ['contextmenu', onContextMenu, true],
    ['pointerdown', onPointerDown, { capture: true, passive: true }],
    ['pointermove', onPointerMove, { capture: true, passive: true }],
    ['pointerup', cancelHold, true],
    ['pointercancel', cancelHold, true],
    ['scroll', cancelHold, true],
    ['click', onClick, true],
    ['pointerover', onOver, { capture: true, passive: true }],
  ]);

  function stop() {
    if (!active) return;
    active = null;
    cancelHold();
    for (const [type, handler, options] of listen) document.removeEventListener(type, handler, options);
    offChange();
    hot?.classList.remove('incontext-hot');
    bar.remove();
    delete root.dataset.correcting;
    i18n.setMarking(false);
    if (corrections) app.toast(t('selfloc.incontext.saved', { count: corrections }), { tone: 'ok' });
  }

  for (const [type, handler, options] of listen) document.addEventListener(type, handler, options);
  const offChange = i18n.on('change', () => {
    if (i18n.locale !== tag) stop(); else updateBar();   // the interface language changed under us
  });
  root.dataset.correcting = '1';
  // The bar takes its own room above the page instead of covering a control someone may want to reach.
  const main = document.querySelector('.app-main');
  if (main) main.prepend(bar); else { bar.classList.add('is-floating'); document.body.appendChild(bar); }
  active = { stop };
  i18n.setMarking(true);
  updateBar();
  return active;
}
