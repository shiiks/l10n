/**
 * Tiny DOM toolkit. Everything dynamic goes through text nodes and attributes —
 * there is deliberately no way to inject an HTML string here.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g', 'use', 'defs', 'clipPath', 'linearGradient', 'stop', 'ellipse', 'text']);

/**
 * Hyperscript: h('button.btn.btn-primary#go', { onclick, 'aria-label': 'Go' }, ['Go'])
 * @param {string} selector  tag with optional .classes and #id
 * @param {Record<string, any>|Array<any>|string|Node|null} [props]
 * @param {Array<any>|string|number|Node|null} [children]
 * @returns {HTMLElement}
 */
export function h(selector, props, children) {
  if (props != null && (Array.isArray(props) || typeof props === 'string' || typeof props === 'number' || props instanceof Node)) {
    children = /** @type {any} */ (props);
    props = null;
  }
  const match = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+)*)$/.exec(selector);
  if (!match) throw new Error(`h(): bad selector "${selector}"`);
  const tag = match[1] || 'div';
  const el = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const part of match[2].match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (props) setProps(/** @type {any} */ (el), /** @type {Record<string, any>} */ (props));
  append(el, children);
  return /** @type {HTMLElement} */ (/** @type {unknown} */ (el));
}

/** @param {HTMLElement} el @param {Record<string, any>} props */
export function setProps(el, props) {
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) {
      if (key === 'class') continue;   // `class: cond && 'x'` adds nothing; the selector's classes stay
      if (key in el && typeof el[key] === 'boolean') el[key] = false;
      else if (!key.startsWith('on')) el.removeAttribute(key);
      continue;
    }
    if (key === 'class') {
      for (const c of classList(value)) el.classList.add(c);
    } else if (key === 'style' && typeof value === 'object') {
      for (const [prop, v] of Object.entries(value)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, String(v));
        else el.style[prop] = v;
      }
    } else if (key === 'dataset') {
      Object.assign(el.dataset, value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'text') {
      el.textContent = String(value);
    } else if (key in el && !key.startsWith('aria-') && !(el instanceof SVGElement) && key !== 'list' && key !== 'form') {
      el[key] = value;
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
}

/** @param {any} value @returns {string[]} */
function classList(value) {
  if (typeof value === 'string') return value.split(/\s+/).filter(Boolean);
  if (Array.isArray(value)) return value.flatMap(classList);
  if (value && typeof value === 'object') return Object.entries(value).filter(([, on]) => on).map(([name]) => name);
  return [];
}

/** @param {Node} parent @param {any} children */
export function append(parent, children) {
  if (children == null || children === false) return parent;
  if (Array.isArray(children)) { for (const child of children) append(parent, child); return parent; }
  parent.appendChild(children instanceof Node ? children : document.createTextNode(String(children)));
  return parent;
}

/** Remove all children. @param {Node} node */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Replace the children of `parent` with `children`. @param {Node} parent @param {any} children */
export function mount(parent, children) {
  clear(parent);
  append(parent, children);
  return parent;
}

/** @param {any} [children] */
export function frag(children) {
  return append(document.createDocumentFragment(), children);
}

/**
 * addEventListener that returns its own undo.
 * @param {EventTarget} target @param {string} type @param {(ev: any) => void} fn @param {AddEventListenerOptions|boolean} [opts]
 */
export function on(target, type, fn, opts) {
  target.addEventListener(type, fn, opts);
  return () => target.removeEventListener(type, fn, opts);
}

/** @param {string} sel @param {ParentNode} [root] @returns {HTMLElement|null} */
export const $ = (sel, root = document) => root.querySelector(sel);
/** @param {string} sel @param {ParentNode} [root] @returns {HTMLElement[]} */
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/**
 * Collects teardown callbacks for a view so leaving it removes listeners, timers and subscriptions.
 */
export class Scope {
  constructor() { /** @type {Array<() => void>} */ this._undo = []; }
  /** @param {() => void} fn */
  add(fn) { if (typeof fn === 'function') this._undo.push(fn); return fn; }
  /** @param {EventTarget} target @param {string} type @param {(ev: any) => void} fn @param {AddEventListenerOptions|boolean} [opts] */
  on(target, type, fn, opts) { return this.add(on(target, type, fn, opts)); }
  dispose() {
    for (const fn of this._undo.splice(0).reverse()) {
      try { fn(); } catch (err) { console.error('[scope] teardown failed', err); }
    }
  }
}
