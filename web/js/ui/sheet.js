/** Sheets (modal dialogs): bottom sheet on phones, centred dialog on larger screens. Built on <dialog>. */
import { h, append } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from './icons.js';

/**
 * @typedef {Object} SheetHandle
 * @property {HTMLDialogElement} el
 * @property {HTMLElement} body
 * @property {(value?: any) => void} close     resolves `closed` with value
 * @property {Promise<any>} closed
 * @property {(children: any) => void} setFoot
 */

/**
 * Open a sheet.
 * @param {{title: string, body?: any, foot?: any, wide?: boolean, dismissible?: boolean, class?: string, onClose?: (value: any) => void}} opts
 * @returns {SheetHandle}
 */
export function openSheet(opts) {
  const dismissible = opts.dismissible !== false;
  const body = h('div.sheet-body');
  append(body, opts.body);
  const foot = h('div.sheet-foot', { hidden: !opts.foot });
  append(foot, opts.foot);
  const titleId = `sheet-${Math.random().toString(36).slice(2, 8)}`;

  /** @type {(value?: any) => void} */
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  let result;

  const dialog = /** @type {HTMLDialogElement} */ (h('dialog.sheet', { class: [opts.wide && 'sheet-wide', opts.class], 'aria-labelledby': titleId }, [
    h('div.sheet-grip', { 'aria-hidden': 'true' }),
    h('div.sheet-head', [
      h('h2.sheet-title', { id: titleId }, opts.title),
      dismissible ? h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('common.close'), onclick: () => close() }, [icon('x')]) : null,
    ]),
    body,
    foot,
  ]));

  function close(value) {
    result = value;
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('close', () => {
    dialog.remove();
    opts.onClose?.(result);
    resolveClosed(result);
  });
  dialog.addEventListener('cancel', (event) => { if (!dismissible) event.preventDefault(); });
  // Click on the backdrop closes (the dialog element itself is the backdrop hit target).
  dialog.addEventListener('mousedown', (event) => {
    if (dismissible && event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      if (!inside) close();
    }
  });

  document.body.appendChild(dialog);
  dialog.showModal();
  return {
    el: dialog,
    body,
    close,
    closed,
    setFoot(children) { foot.hidden = !children; foot.replaceChildren(); append(foot, children); },
  };
}

/**
 * Ask for confirmation. Resolves true/false.
 * @param {{title: string, message: string, confirm?: string, cancel?: string, danger?: boolean}} opts
 * @returns {Promise<boolean>}
 */
export function confirmSheet(opts) {
  const sheet = openSheet({
    title: opts.title,
    body: h('p.muted', { style: { lineHeight: '1.55' } }, opts.message),
    foot: [
      h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close(false) }, opts.cancel || t('common.cancel')),
      h(`button.btn.${opts.danger ? 'btn-danger' : 'btn-primary'}`, { type: 'button', onclick: () => sheet.close(true) }, opts.confirm || t('common.confirm')),
    ],
  });
  return sheet.closed.then(Boolean);
}
