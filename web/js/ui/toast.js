/** Toasts: brief, non-blocking confirmations and errors. Announced politely to screen readers. */
import { h } from '../core/dom.js';
import { icon } from './icons.js';

let host = null;

function ensureHost() {
  if (host && host.isConnected) return host;
  host = h('div.toasts', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'false' });
  document.body.appendChild(host);
  return host;
}

const ICONS = { ok: 'check-circle', bad: 'alert', warn: 'alert', info: 'info' };

/**
 * @param {string} message  already localised
 * @param {{tone?: 'ok'|'bad'|'warn'|'info', duration?: number, action?: {label: string, run: () => void}}} [opts]
 * @returns {() => void} dismiss
 */
export function toast(message, opts = {}) {
  if (!message) return () => {};   // nothing to say (a request the person cancelled has no message)
  const tone = opts.tone || 'info';
  const el = h(`div.toast.toast-${tone}`, [icon(ICONS[tone]), h('span.grow', message)]);
  let timer = null;
  const dismiss = () => {
    if (!el.isConnected) return;
    clearTimeout(timer);
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  };
  if (opts.action) {
    el.appendChild(h('button', { type: 'button', onclick: () => { dismiss(); opts.action.run(); } }, opts.action.label));
  }
  const container = ensureHost();
  while (container.children.length >= 3) container.firstElementChild.remove();
  container.appendChild(el);
  const duration = opts.duration ?? (tone === 'bad' ? 6500 : opts.action ? 6000 : 3200);
  if (duration > 0) timer = setTimeout(dismiss, duration);
  return dismiss;
}

toast.ok = (message, opts) => toast(message, { ...opts, tone: 'ok' });
toast.bad = (message, opts) => toast(message, { ...opts, tone: 'bad' });
toast.warn = (message, opts) => toast(message, { ...opts, tone: 'warn' });
