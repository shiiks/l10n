/** Small shared helpers. Pure unless noted. */

/** Short unique id (time-ordered prefix + random suffix). */
export function uid(prefix = '') {
  const time = Date.now().toString(36);
  const bytes = new Uint8Array(6);
  (globalThis.crypto || /** @type {any} */ ({ getRandomValues: (a) => a.map(() => Math.floor(Math.random() * 256)) })).getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
  return `${prefix}${time}${rand}`;
}

/** @param {number} value @param {number} min @param {number} max */
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** @param {number} ms @returns {Promise<void>} */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @template {(...args: any[]) => void} F
 * @param {F} fn @param {number} ms
 * @returns {F & {cancel: () => void, flush: () => void}}
 */
export function debounce(fn, ms) {
  let timer = null;
  let pending = null;
  const wrapped = /** @type {any} */ ((...args) => {
    pending = args;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; const a = pending; pending = null; fn(...a); }, ms);
  });
  wrapped.cancel = () => { if (timer) clearTimeout(timer); timer = null; pending = null; };
  wrapped.flush = () => { if (timer) { clearTimeout(timer); timer = null; const a = pending; pending = null; fn(...a); } };
  return wrapped;
}

/** @param {string} text */
export const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Region subtag of a locale, inferring a likely one when absent ('hi' → 'IN'). @param {string} locale */
export function regionOf(locale) {
  try {
    const loc = new Intl.Locale(locale);
    return loc.region || loc.maximize().region || '';
  } catch {
    return '';
  }
}

/** The device's IANA time zone. */
export function deviceTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/**
 * Race a promise against a timeout.
 * @template T @param {Promise<T>} promise @param {number} ms @param {string} [code]
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, code = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Error with a machine-readable code the UI can map to a message key. */
export class AppError extends Error {
  /** @param {string} code @param {string} [message] @param {Record<string, any>} [data] */
  constructor(code, message, data) {
    super(message || code);
    this.name = 'AppError';
    this.code = code;
    this.data = data || {};
  }
}

// ---------------------------------------------------------------------------------------------
// Browser-only helpers
// ---------------------------------------------------------------------------------------------

/** @param {string} text @returns {Promise<boolean>} */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** Save text as a file. @param {string} filename @param {string} mime @param {string|Blob} content */
export function downloadFile(filename, mime, content) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Native share sheet when available. @param {{title?: string, text?: string, url?: string}} data @returns {Promise<boolean>} */
export async function share(data) {
  if (!navigator.share) return false;
  try { await navigator.share(data); return true; } catch { return false; }
}

/** True on coarse-pointer (touch-first) devices. */
export const isTouch = () => typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

/** File-name-safe timestamp like 2027-01-02_1530. */
export function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

const scriptLoads = new Map();

/**
 * Load a classic (non-module) script once, e.g. a vendored UMD library that defines a global.
 * @param {string} url  resolved against the document
 * @returns {Promise<void>}
 */
export function loadScript(url) {
  const href = new URL(url, document.baseURI).href;
  let pending = scriptLoads.get(href);
  if (!pending) {
    pending = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = href;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => { scriptLoads.delete(href); el.remove(); reject(new AppError('script-load', `could not load ${href}`)); };
      document.head.appendChild(el);
    });
    scriptLoads.set(href, pending);
  }
  return pending;
}

/** URL of a file under web/vendor/, independent of the page that asks. @param {string} file */
export function vendorUrl(file) {
  return new URL(`../../vendor/${file}`, import.meta.url).href;
}

/**
 * Whose servers the browser's own speech services use when they do not run on the device. Chrome sends speech
 * to Google; other browsers use their maker's service, which this app cannot name with certainty.
 * @returns {'google'|'vendor'}
 */
export function browserCloud() {
  const nav = typeof navigator === 'undefined' ? null : /** @type {any} */ (navigator);
  if (!nav) return 'vendor';
  const brands = nav.userAgentData?.brands;
  if (Array.isArray(brands) && brands.length) return brands.some((entry) => entry.brand === 'Google Chrome') ? 'google' : 'vendor';
  const agent = String(nav.userAgent || '');
  return /Chrome\//.test(agent) && !/Edg\/|OPR\/|SamsungBrowser|YaBrowser|Brave/.test(agent) ? 'google' : 'vendor';
}
