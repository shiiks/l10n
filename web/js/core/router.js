/** Hash router: #/converse, #/listen, #/text, #/rooms, #/join/<code>, #/library/<tab>, #/settings/<section>. */
import { Emitter } from './bus.js';

export const ROUTES = ['converse', 'listen', 'text', 'rooms', 'join', 'library', 'settings'];

/**
 * @typedef {{name: string, params: string[], query: URLSearchParams}} Route
 */

/** @param {string} hash @returns {Route} */
export function parseHash(hash) {
  const raw = (hash || '').replace(/^#\/?/, '');
  const [path, queryString = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const name = ROUTES.includes(parts[0]) ? parts[0] : 'converse';
  return { name, params: ROUTES.includes(parts[0]) ? parts.slice(1) : [], query: new URLSearchParams(queryString) };
}

class Router extends Emitter {
  constructor() {
    super();
    /** @type {Route} */
    this.route = { name: 'converse', params: [], query: new URLSearchParams() };
  }

  start() {
    window.addEventListener('hashchange', () => this._read());
    this._read();
  }

  _read() {
    this.route = parseHash(location.hash);
    this.emit('change', this.route);
  }

  /** @param {string} path  e.g. 'library/glossary' */
  go(path) {
    const target = `#/${path.replace(/^#?\/?/, '')}`;
    if (location.hash === target) this._read();
    else location.hash = target;
  }

  /** Replace the current entry (no history step). @param {string} path */
  replace(path) {
    history.replaceState(null, '', `#/${path.replace(/^#?\/?/, '')}`);
    this._read();
  }
}

export const router = new Router();
