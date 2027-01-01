/**
 * Inbox: content handed to the app from outside — the system share sheet (manifest share_target, stashed by sw.js),
 * "Open with" on desktop (manifest file_handlers → launchQueue), or a link with ?text=.
 * Views call inbox.take() once; whatever they take is gone.
 */
import { Emitter } from './bus.js';

/**
 * @typedef {Object} InboxItem
 * @property {string} [text]     shared or linked text (title/url folded in when there is no text)
 * @property {File[]} [files]    shared or opened audio/video/text files
 * @property {'share'|'open'|'link'} via
 */

class Inbox extends Emitter {
  constructor() {
    super();
    /** @type {InboxItem|null} */
    this.item = null;
  }

  /** The waiting item's target screen: media → listen, text → text. @returns {'listen'|'text'|null} */
  get route() {
    if (!this.item) return null;
    return this.item.files?.some((file) => /^(audio|video)\//.test(file.type) || /\.(mp3|wav|m4a|ogg|oga|opus|flac|mp4|webm|mov|mkv)$/i.test(file.name)) ? 'listen' : 'text';
  }

  /** @param {InboxItem} item */
  put(item) {
    this.item = item;
    this.emit('item', item);
  }

  /** Take the waiting item (and clear it). @returns {InboxItem|null} */
  take() {
    const item = this.item;
    this.item = null;
    return item;
  }

  /**
   * Collect whatever is waiting at start-up.
   * @param {URLSearchParams} query
   * @param {{cachesImpl?: CacheStorage, scope?: string}} [deps]
   */
  async load(query, deps = {}) {
    const cachesImpl = deps.cachesImpl || (typeof caches !== 'undefined' ? caches : null);
    if (query.has('shared') && cachesImpl) {
      try {
        const scope = deps.scope || new URL('./', document.baseURI).href;
        const cache = await cachesImpl.open('l10n-share');
        const metaResponse = await cache.match(new URL('__share__/meta', scope).href);
        if (metaResponse) {
          const meta = await metaResponse.json();
          const files = [];
          for (const entry of meta.files || []) {
            const response = await cache.match(entry.key);
            if (response) files.push(new File([await response.blob()], entry.name || 'shared', { type: entry.type || '' }));
          }
          for (const key of await cache.keys()) await cache.delete(key);
          const text = [meta.text, !meta.text && meta.title, meta.url && !String(meta.text).includes(meta.url) ? meta.url : '']
            .filter(Boolean).join('\n').trim();
          if (text || files.length) this.put({ text, files, via: 'share' });
        }
      } catch (err) {
        console.warn('[inbox] shared content could not be read', err);
      }
    } else if (query.has('text')) {
      const text = (query.get('text') || '').slice(0, 20000).trim();
      if (text) this.put({ text, via: 'link' });
    }

    // Desktop "Open with l10n" (and files dropped on the app icon).
    const queue = /** @type {any} */ (globalThis).launchQueue;
    if (queue?.setConsumer) {
      queue.setConsumer(async (params) => {
        if (!params?.files?.length) return;
        try {
          const files = await Promise.all(params.files.map((handle) => handle.getFile()));
          this.put({ files, via: 'open' });
        } catch (err) {
          console.warn('[inbox] opened files could not be read', err);
        }
      });
    }
    return this.item;
  }
}

export const inbox = new Inbox();
