/** Minimal typed event emitter shared by sessions, rooms and the store. */
export class Emitter {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._handlers = new Map();
  }

  /**
   * @param {string} type
   * @param {(payload: any) => void} fn
   * @returns {() => void} unsubscribe
   */
  on(type, fn) {
    let set = this._handlers.get(type);
    if (!set) this._handlers.set(type, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  /** @param {string} type @param {(payload: any) => void} fn */
  once(type, fn) {
    const off = this.on(type, (payload) => { off(); fn(payload); });
    return off;
  }

  /** @param {string} type @param {any} [payload] */
  emit(type, payload) {
    const set = this._handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch (err) { console.error(`[emitter] handler for "${type}" threw`, err); }
    }
  }

  removeAll() { this._handlers.clear(); }
}

/** App-wide events that have no natural owner (e.g. 'engine:progress' while a model downloads). */
export const bus = new Emitter();
