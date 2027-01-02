/**
 * Rooms: one speaker, many listeners, every listener in their own language — with no backend of ours.
 *
 * The host broadcasts SOURCE-language text segments; each guest translates and speaks on their own device.
 * This module is the protocol only: it is pure (no DOM, no network) and runs over any transport that can carry
 * JSON objects reliably and in order (see transports.js: loopback, WebRTC through PeerJS, WebSocket to the box).
 *
 * Wire messages (JSON objects, `t` is the type, everything validated on receipt):
 *   host → guest  {t:'hello', v:1, room:{name, lang, startedAt}}
 *                 {t:'seg', id, seq, lang, text, final, ts, backlog?}     backlog: replayed to a (re)joining guest
 *                 {t:'ping', ts}   {t:'pong', ts}   {t:'end', reason?}
 *   guest → host  {t:'join', v:1, lang, name?}   {t:'lang', lang}   {t:'pong', ts}   {t:'ping', ts}   {t:'bye'}
 *
 * Nothing here is user-visible text: errors carry machine codes (`error.code`) for the UI to translate.
 */
import { Emitter } from '../core/bus.js';

export const PROTOCOL_VERSION = 1;

/** Hard limits applied to everything that arrives from the network. */
export const LIMITS = Object.freeze({
  /** Longest segment text, in Unicode code points; longer text is cut. */
  textCodePoints: 2000,
  /** Longest room or guest name, in code points. */
  nameCodePoints: 80,
  /** Longest segment id, in UTF-16 units. */
  idLength: 64,
  /** Messages a single guest may send per second; the rest are dropped and counted. */
  messagesPerSecond: 20,
  /** Final segments replayed to a late joiner. */
  backlog: 20,
  /** Minimum gap between two interim updates of the same segment, ms. */
  interimMs: 250,
});

/**
 * One end of a reliable, ordered link that carries JSON-serialisable objects.
 * @typedef {Object} RoomPeer
 * @property {string} id                                   unique among the peers of one transport
 * @property {(message: object) => void} send               may throw when the link is gone
 * @property {() => void} close                             idempotent; fires 'close' on both ends
 * @property {(type: 'message'|'close', fn: (payload?: any) => void) => (() => void) | void} on
 *
 * What a host needs from a transport.
 * @typedef {Object} HostTransport
 * @property {(code: string) => Promise<void>} listen       rejects with Error.code 'unavailable-id' when the code is taken
 * @property {(type: 'connection'|'error', fn: (payload: any) => void) => (() => void) | void} on
 *           'connection' → RoomPeer (one per guest), 'error' → Error with .code (signalling trouble after listen())
 * @property {() => void} [close]                           stop listening and drop every link
 *
 * What a guest needs from a transport.
 * @typedef {Object} GuestTransport
 * @property {(code: string) => Promise<RoomPeer>} connect  rejects with Error.code ('peer-unavailable', 'network', …)
 *
 * Injectable time source; tests pass a fake.
 * @typedef {Object} Clock
 * @property {() => number} now                             epoch milliseconds
 * @property {(fn: () => void, ms: number) => any} setTimeout
 * @property {(handle: any) => void} clearTimeout
 *
 * @typedef {{name: string, lang: string, startedAt: number, hub?: boolean}} RoomInfo
 * @typedef {{id: string, lang: string, name?: string, joinedAt: number, lastSeen: number}} AudienceMember
 * @typedef {{total: number, byLang: Record<string, number>, guests: AudienceMember[]}} AudienceSummary
 *
 * A segment as guests receive it. `tr` is only present behind an offline box, whose hub translates for the guest.
 * @typedef {Object} RoomSegment
 * @property {string} id       @property {number} seq     room-wide order of first appearance; stable across updates
 * @property {string} lang     @property {string} text    source language and text
 * @property {boolean} final   @property {number} ts      host clock when it was published
 * @property {boolean} [backlog]                           replayed history: show it, do not speak it
 * @property {{lang: string, text: string}} [tr]
 *
 * @typedef {'idle'|'connecting'|'live'|'reconnecting'|'ended'|'error'} GuestState
 */

/** @type {Clock} */
const SYSTEM_CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    /** @type {any} */
    const handle = setTimeout(fn, ms);
    // Under Node a forgotten room must not keep the process alive; browsers return a number (no unref).
    if (typeof handle?.unref === 'function') handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle),
};

/**
 * @param {string} code machine code the UI maps to a message @param {string} [detail] developer-facing detail
 * @param {Record<string, any>} [extra]
 * @returns {Error & {code: string}}
 */
export function roomError(code, detail, extra) {
  return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code }, extra);
}

// ---------------------------------------------------------------------------------------------------------------
// Room codes
// ---------------------------------------------------------------------------------------------------------------

/** 31 symbols that survive being read aloud or copied by hand: no 0/O, no 1/I/L. */
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;

/** Either letter case of every alphabet symbol → the canonical symbol (a table, so no locale-dependent case mapping). */
const CANONICAL_SYMBOL = new Map(Array.from(ROOM_CODE_ALPHABET, (symbol) => [symbol, symbol]));
for (const symbol of ROOM_CODE_ALPHABET) {
  const code = symbol.charCodeAt(0);
  if (code >= 65 && code <= 90) CANONICAL_SYMBOL.set(String.fromCharCode(code + 32), symbol);
}

/** Characters people put between the two halves: any whitespace, any dash, dots, underscores, middle dots. */
const CODE_SEPARATORS = /[\s\p{Pd}\u2212._\u00B7]/gu;
/** The part of a share link that carries the code. */
const JOIN_ROUTE = /\/join\/([^/?#&]*)/iu;

/** @param {string} symbols eight canonical symbols */
const groupCode = (symbols) => `${symbols.slice(0, 4)}-${symbols.slice(4)}`;

/**
 * A fresh room code like `K7QF-3MXD`: 8 symbols (≈ 39.6 bits) from the unambiguous alphabet.
 * @param {(bytes: Uint8Array) => Uint8Array} [fill] source of random bytes; defaults to `crypto.getRandomValues`
 * @returns {string}
 */
export function makeRoomCode(fill = (bytes) => globalThis.crypto.getRandomValues(bytes)) {
  const size = ROOM_CODE_ALPHABET.length;
  const unbiased = 256 - (256 % size);       // bytes at or above this would favour the first symbols
  const bytes = new Uint8Array(CODE_LENGTH * 2);
  let symbols = '';
  while (symbols.length < CODE_LENGTH) {
    fill(bytes);
    for (const byte of bytes) {
      if (byte < unbiased && symbols.length < CODE_LENGTH) symbols += ROOM_CODE_ALPHABET[byte % size];
    }
  }
  return groupCode(symbols);
}

/**
 * Read a room code typed, pasted or scanned by a person: tolerant of letter case, spaces, a missing or odd dash,
 * full-width characters and complete share links (`https://…/#/join/k7qf3mxd`).
 * @param {unknown} input
 * @returns {string|null} canonical `XXXX-XXXX`, or null when the input holds no valid code
 */
export function parseRoomCode(input) {
  if (typeof input !== 'string') return null;
  let text = input.normalize('NFKC');
  const link = JOIN_ROUTE.exec(text);
  if (link) {
    text = link[1];
    try { text = decodeURIComponent(text); } catch { /* keep the raw text: it fails the symbol check below */ }
  }
  let symbols = '';
  for (const char of text.replace(CODE_SEPARATORS, '')) {
    const symbol = CANONICAL_SYMBOL.get(char);
    if (!symbol) return null;
    symbols += symbol;
  }
  return symbols.length === CODE_LENGTH ? groupCode(symbols) : null;
}

/**
 * The link (and QR payload) that opens the app straight in a room.
 * @param {string} code @param {string} [base] app URL; defaults to the current page
 * @returns {string} base + '#/join/' + code
 */
export function roomUrl(code, base) {
  const page = typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : '';
  const root = String(base ?? page).split('#')[0];
  return `${root}#/join/${parseRoomCode(code) || code}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Message validation
// ---------------------------------------------------------------------------------------------------------------

/** BCP-47 shaped tag ('hi', 'zh-Hans', 'pt-BR', 'sr-Latn-RS'); the registry decides whether it is a known language. */
const LANG_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/;
const END_REASONS = new Set(['closed', 'full', 'version']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLang = (value) => typeof value === 'string' && LANG_TAG.test(value);
const isVersion = (value) => Number.isSafeInteger(value) && value > 0;
const isTime = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Cut text to at most `max` Unicode code points (never through a surrogate pair).
 * @param {string} text @param {number} max
 * @returns {string}
 */
export function capCodePoints(text, max) {
  if (text.length <= max) return text;        // UTF-16 length is an upper bound on the code point count
  let units = 0;
  let points = 0;
  for (const char of text) {
    if (points === max) break;
    units += char.length;
    points += 1;
  }
  return text.slice(0, units);
}

/** @param {any} raw @returns {{lang: string, text: string}|undefined} hub-side translation, when well formed */
function readTranslation(raw) {
  if (!isRecord(raw) || typeof raw.text !== 'string' || !isLang(raw.lang)) return undefined;
  return { lang: raw.lang, text: capCodePoints(raw.text, LIMITS.textCodePoints) };
}

/** Per type: raw object → clean message, or null when a required field is missing or of the wrong type. */
const READERS = {
  /** @param {any} raw */
  hello(raw) {
    if (!isVersion(raw.v) || !isRecord(raw.room)) return null;
    const { name, lang, startedAt } = raw.room;
    /** @type {RoomInfo} */
    const room = {
      name: typeof name === 'string' ? capCodePoints(name, LIMITS.nameCodePoints) : '',
      lang: isLang(lang) ? lang : '',
      startedAt: isTime(startedAt) ? startedAt : 0,
    };
    if (raw.hub === true) room.hub = true;
    return { t: 'hello', v: raw.v, room };
  },
  /** @param {any} raw */
  seg(raw) {
    const idOk = typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= LIMITS.idLength;
    const seqOk = Number.isSafeInteger(raw.seq) && raw.seq >= 0;
    if (!idOk || !seqOk || typeof raw.text !== 'string' || typeof raw.final !== 'boolean') return null;
    /** @type {RoomSegment & {t: 'seg'}} */
    const message = {
      t: 'seg', id: raw.id, seq: raw.seq,
      lang: isLang(raw.lang) ? raw.lang : '',
      text: capCodePoints(raw.text, LIMITS.textCodePoints),
      final: raw.final,
      ts: isTime(raw.ts) ? raw.ts : 0,
    };
    if (raw.backlog === true) message.backlog = true;
    const tr = readTranslation(raw.tr);
    if (tr) message.tr = tr;
    return message;
  },
  /** @param {any} raw */
  join(raw) {
    if (!isVersion(raw.v) || !isLang(raw.lang)) return null;
    const message = { t: 'join', v: raw.v, lang: raw.lang };
    if (typeof raw.name === 'string' && raw.name.trim()) message.name = capCodePoints(raw.name.trim(), LIMITS.nameCodePoints);
    return message;
  },
  /** @param {any} raw */
  lang: (raw) => (isLang(raw.lang) ? { t: 'lang', lang: raw.lang } : null),
  /** @param {any} raw */
  ping: (raw) => (isTime(raw.ts) ? { t: 'ping', ts: raw.ts } : null),
  /** @param {any} raw */
  pong: (raw) => (isTime(raw.ts) ? { t: 'pong', ts: raw.ts } : null),
  bye: () => ({ t: 'bye' }),
  /** @param {any} raw */
  end: (raw) => (END_REASONS.has(raw.reason) ? { t: 'end', reason: raw.reason } : { t: 'end' }),
};

/** Which message types each side may send. Anything else from that side is ignored. */
const ALLOWED = {
  host: new Set(['hello', 'seg', 'ping', 'pong', 'end']),
  guest: new Set(['join', 'lang', 'ping', 'pong', 'bye']),
};

/**
 * Validate one received object.
 * @param {unknown} raw what the transport delivered
 * @param {'host'|'guest'} sender who sent it
 * @returns {{kind: 'ok', message: any} | {kind: 'unknown'} | {kind: 'malformed'}}
 *          'unknown' = a well-formed message of a type this version does not know (ignore it: forward compatibility);
 *          'malformed' = not a message, or a known type with bad fields (drop it)
 */
export function readMessage(raw, sender) {
  if (!isRecord(raw) || typeof (/** @type {any} */ (raw).t) !== 'string') return { kind: 'malformed' };
  const type = /** @type {any} */ (raw).t;
  if (!ALLOWED[sender].has(type)) return { kind: 'unknown' };
  const message = READERS[type](raw);
  return message ? { kind: 'ok', message } : { kind: 'malformed' };
}

/** @param {HostTransport|GuestTransport|RoomPeer} source @param {string} type @param {(payload?: any) => void} fn */
function listen(source, type, fn) {
  const off = /** @type {any} */ (source).on(type, fn);
  return typeof off === 'function' ? off : () => {};
}

// ---------------------------------------------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} RoomHostOptions
 * @property {Clock} [clock]
 * @property {number} [pingMs=5000]        keep-alive interval
 * @property {number} [timeoutMs=20000]    a guest silent for this long is dropped
 * @property {number} [joinTimeoutMs=10000] a link that never sends `join` is closed after this long
 * @property {number} [interimMs=250]      minimum gap between interim updates of one segment
 * @property {number} [backlog=20]         final segments replayed to late joiners
 * @property {number} [maxGuests=250]      further guests are turned away with {t:'end', reason:'full'}
 * @property {number} [graceMs=500]        how long a goodbye may take to reach a guest before its link is cut
 * @property {() => string} [makeCode]
 *
 * @typedef {Object} GuestLink             host-side state of one connected peer
 * @property {RoomPeer} peer
 * @property {AudienceMember|null} member  null until a valid `join` arrives
 * @property {number} connectedAt
 * @property {number} lastSeen
 * @property {number[]} recent             receive times inside the current rate-limit window
 * @property {number} dropped              messages over the rate limit
 *
 * @typedef {Object} Outgoing              what the host remembers about a segment it has published
 * @property {number} seq
 * @property {string} text                 last text put on the wire
 * @property {boolean} final
 * @property {number} sentAt               when the last update went out (−Infinity: never)
 * @property {object|null} pending         newest interim held back by the throttle
 * @property {any} timer
 */

const HOST_DEFAULTS = {
  pingMs: 5000, timeoutMs: 20000, joinTimeoutMs: 10000, interimMs: LIMITS.interimMs,
  backlog: LIMITS.backlog, maxGuests: 250, graceMs: 500,
};
/** Segments whose wire state the host remembers (for stable seq and duplicate suppression). */
const HOST_MEMORY = 256;
/** Fresh codes tried when the transport reports that a code is already taken. */
const CODE_ATTEMPTS = 5;

/**
 * The speaker's side of a room.
 *
 * Events: 'audience' AudienceSummary (someone joined, left or changed language) · 'error' {code, message, guest?}
 * (code 'version' when a guest speaks another protocol version; transport codes otherwise) · 'close'.
 */
export class RoomHost extends Emitter {
  /** @param {HostTransport} transport @param {RoomHostOptions} [opts] */
  constructor(transport, opts = {}) {
    super();
    this._transport = transport;
    this._clock = opts.clock || SYSTEM_CLOCK;
    this._makeCode = opts.makeCode || makeRoomCode;
    this._opts = { ...HOST_DEFAULTS };
    for (const key of Object.keys(HOST_DEFAULTS)) if (Number.isFinite(opts[key])) this._opts[key] = opts[key];
    /** @type {Map<string, GuestLink>} */
    this._links = new Map();
    /** @type {Map<string, Outgoing>} */
    this._outgoing = new Map();
    /** @type {object[]} last final segments, oldest first */
    this._backlog = [];
    this._nextSeq = 1;
    /** @type {RoomInfo|null} */
    this._room = null;
    /** @type {string|null} */
    this._code = null;
    this._open = false;
    this._opening = false;
    this._pingTimer = null;
    /** @type {Array<() => void>} */
    this._offs = [];
    /** @type {(() => void)|null} */
    this._allGone = null;
    /** Counters for diagnostics and tests. */
    this.stats = { sent: 0, received: 0, malformed: 0, ignored: 0, rateLimited: 0 };
  }

  /** @returns {string|null} the room code while open */
  get code() { return this._code; }
  /** @returns {RoomInfo|null} */
  get room() { return this._room ? { ...this._room } : null; }
  get isOpen() { return this._open; }

  /** @returns {AudienceMember[]} everyone who has joined, in join order (copies) */
  get audience() {
    const members = [];
    for (const link of this._links.values()) if (link.member) members.push({ ...link.member, lastSeen: link.lastSeen });
    return members;
  }

  /** @returns {AudienceSummary} */
  get totals() {
    const guests = this.audience;
    /** @type {Record<string, number>} */
    const byLang = {};
    for (const guest of guests) byLang[guest.lang] = (byLang[guest.lang] || 0) + 1;
    return { total: guests.length, byLang, guests };
  }

  /**
   * Open the room and start accepting guests.
   * @param {{name?: string, lang: string, code?: string}} info  `code` re-opens a specific room (e.g. after a reload)
   * @returns {Promise<string>} the room code
   */
  async open(info) {
    if (this._open || this._opening) throw roomError('already-open');
    if (!isLang(info?.lang)) throw roomError('bad-lang');
    this._opening = true;
    // The room exists from here on: a hub replays guests that were already waiting while listen() is still pending.
    this._room = {
      name: capCodePoints(String(info.name ?? '').trim(), LIMITS.nameCodePoints),
      lang: info.lang,
      startedAt: this._clock.now(),
    };
    try {
      this._offs.push(
        listen(this._transport, 'connection', (peer) => this._onConnection(peer)),
        listen(this._transport, 'error', (err) => this.emit('error', {
          code: err?.code || 'network', message: String(err?.message || ''), recoverable: err?.recoverable === true,
        })),
      );
      this._code = await this._claimCode(info.code);
    } catch (err) {
      this._unlisten();
      for (const link of [...this._links.values()]) this._drop(link, false);
      this._room = null;
      throw err;
    } finally {
      this._opening = false;
    }
    this._open = true;
    this._schedulePing();
    return this._code;
  }

  /** @param {string} [wanted] @returns {Promise<string>} */
  async _claimCode(wanted) {
    if (wanted) {
      await this._transport.listen(wanted);
      return wanted;
    }
    for (let attempt = 1; ; attempt += 1) {
      const code = this._makeCode();
      try {
        await this._transport.listen(code);
        return code;
      } catch (err) {
        if (err?.code !== 'unavailable-id' || attempt >= CODE_ATTEMPTS) throw err;
      }
    }
  }

  /**
   * Send a segment to everyone. Accepts a pipeline `Segment` (its `source` is sent) or a flat
   * `{id?, lang?, text, final?}`. Interim updates of one segment go out at most once per `interimMs` (the newest
   * one is sent when the gap has passed); finals always go out at once and enter the backlog. Re-publishing
   * unchanged text sends nothing, so the host may forward every 'segment' event of a session.
   * @param {import('../types.js').Segment | {id?: string, lang?: string, text: string, final?: boolean}} segment
   * @returns {RoomSegment|null} what was (or, for a throttled interim, will be) sent; null when nothing needed sending
   */
  publish(segment) {
    if (!this._open || !segment) return null;
    const source = /** @type {any} */ (segment).source ?? segment;
    const text = capCodePoints(String(source.text ?? ''), LIMITS.textCodePoints);
    if (!text.trim()) return null;
    const final = source.final !== false;
    const now = this._clock.now();
    const state = this._outgoingFor(segment.id);
    if (state.final && !final) return null;                                // a stale interim of a finished segment
    if (state.text === text && state.final === final) {                    // guests already have exactly this
      this._cancelPending(state);                                           // …so a held-back older wording is moot
      return null;
    }
    const lang = isLang(source.lang) ? source.lang : this._room.lang;
    const message = { t: 'seg', id: state.id, seq: state.seq, lang, text, final, ts: now };

    if (final) {
      this._cancelPending(state);
      this._sendSegment(state, message, now);
      this._remember(message);
    } else if (now - state.sentAt >= this._opts.interimMs) {
      this._cancelPending(state);
      this._sendSegment(state, message, now);
    } else {
      state.pending = message;
      state.timer ??= this._clock.setTimeout(() => this._flushPending(state), state.sentAt + this._opts.interimMs - now);
    }
    const { t, ...sent } = message;
    return sent;
  }

  /**
   * End the room: tells every guest `{t:'end'}`, gives the message a moment to arrive, then drops all links.
   * @returns {Promise<void>} resolved when the transport has been released
   */
  async close() {
    if (!this._open) return;
    this._open = false;
    this._clock.clearTimeout(this._pingTimer);
    for (const state of this._outgoing.values()) this._cancelPending(state);
    for (const link of this._links.values()) this._send(link, { t: 'end', reason: 'closed' });
    if (this._links.size) {
      // Guests hang up when they read `end`; wait for that, but not for long.
      await new Promise((resolve) => {
        const timer = this._clock.setTimeout(() => resolve(undefined), this._opts.graceMs);
        this._allGone = () => { this._clock.clearTimeout(timer); resolve(undefined); };
      });
      this._allGone = null;
    }
    for (const link of [...this._links.values()]) this._drop(link, false);
    this._unlisten();
    this._transport.close?.();
    this._outgoing.clear();
    this._backlog = [];
    this._code = null;
    this._room = null;
    this.emit('audience', this.totals);
    this.emit('close');
  }

  // ---- segments -------------------------------------------------------------------------------------------------

  /** @param {unknown} id @returns {Outgoing & {id: string}} the remembered wire state of a segment (created on first use) */
  _outgoingFor(id) {
    const known = id === undefined || id === null || id === '' ? null : String(id).slice(0, LIMITS.idLength);
    let state = /** @type {any} */ (known && this._outgoing.get(known));
    if (!state) {
      const seq = this._nextSeq++;
      state = { id: known || `s${seq}`, seq, text: '', final: false, sentAt: -Infinity, pending: null, timer: null };
      this._outgoing.set(state.id, state);
      if (this._outgoing.size > HOST_MEMORY) this._forgetOldest();
    }
    return state;
  }

  _forgetOldest() {
    const [id, state] = this._outgoing.entries().next().value;
    this._cancelPending(state);
    this._outgoing.delete(id);
  }

  /** @param {Outgoing} state */
  _cancelPending(state) {
    if (state.timer !== null) this._clock.clearTimeout(state.timer);
    state.timer = null;
    state.pending = null;
  }

  /** @param {Outgoing} state */
  _flushPending(state) {
    const message = state.pending;
    state.timer = null;
    state.pending = null;
    if (message && this._open) this._sendSegment(state, message, this._clock.now());
  }

  /** @param {Outgoing} state @param {any} message @param {number} now */
  _sendSegment(state, message, now) {
    state.text = message.text;
    state.final = message.final;
    state.sentAt = now;
    for (const link of [...this._links.values()]) if (link.member) this._send(link, message);
  }

  /** Keep a final segment for late joiners (a corrected final replaces its earlier version). @param {any} message */
  _remember(message) {
    const index = this._backlog.findIndex((/** @type {any} */ kept) => kept.id === message.id);
    if (index >= 0) this._backlog[index] = message; else this._backlog.push(message);
    if (this._backlog.length > this._opts.backlog) this._backlog.splice(0, this._backlog.length - this._opts.backlog);
  }

  // ---- guests ---------------------------------------------------------------------------------------------------

  /** @param {RoomPeer} peer */
  _onConnection(peer) {
    if (!this._open && !this._opening) { peer.close(); return; }
    const earlier = this._links.get(peer.id);
    if (earlier) this._drop(earlier, true);
    const now = this._clock.now();
    /** @type {GuestLink} */
    const link = { peer, member: null, connectedAt: now, lastSeen: now, recent: [], dropped: 0 };
    this._links.set(peer.id, link);
    listen(peer, 'message', (raw) => this._onMessage(link, raw));
    listen(peer, 'close', () => this._drop(link, true));
  }

  /** @param {GuestLink} link @param {unknown} raw */
  _onMessage(link, raw) {
    if (this._links.get(link.peer.id) !== link) return;
    const now = this._clock.now();
    if (!this._withinRate(link, now)) {
      link.dropped += 1;
      this.stats.rateLimited += 1;
      return;
    }
    const read = readMessage(raw, 'guest');
    if (read.kind !== 'ok') {
      this.stats[read.kind === 'malformed' ? 'malformed' : 'ignored'] += 1;
      return;
    }
    const { message } = read;
    this.stats.received += 1;
    link.lastSeen = now;
    if (message.t === 'join') this._onJoin(link, message, now);
    else if (message.t === 'bye') this._drop(link, true);
    else if (!link.member) this.stats.ignored += 1;   // not joined (or dropped): staying silent makes the guest rejoin
    else if (message.t === 'ping') this._send(link, { t: 'pong', ts: message.ts });
    else if (message.t === 'lang') {
      if (link.member.lang !== message.lang) {
        link.member.lang = message.lang;
        this.emit('audience', this.totals);
      }
    }
  }

  /** At most `messagesPerSecond` in any one-second window. @param {GuestLink} link @param {number} now */
  _withinRate(link, now) {
    while (link.recent.length && now - link.recent[0] >= 1000) link.recent.shift();
    if (link.recent.length >= LIMITS.messagesPerSecond) return false;
    link.recent.push(now);
    return true;
  }

  /** @param {GuestLink} link @param {{v: number, lang: string, name?: string}} join @param {number} now */
  _onJoin(link, join, now) {
    this._send(link, { t: 'hello', v: PROTOCOL_VERSION, room: this._room });   // also tells a mismatched guest our version
    if (join.v !== PROTOCOL_VERSION) {
      this.emit('error', { code: 'version', message: `guest speaks v${join.v}, host v${PROTOCOL_VERSION}`, guest: link.peer.id });
      this._dismiss(link, 'version');
      return;
    }
    const joined = this.audience.length;
    if (!link.member && joined >= this._opts.maxGuests) {
      this._dismiss(link, 'full');
      return;
    }
    link.member = { id: link.peer.id, lang: join.lang, joinedAt: link.member?.joinedAt ?? now, lastSeen: now };
    if (join.name) link.member.name = join.name;
    // Also on a repeated join: behind a hub that does not tell guests apart, it is a new listener on a shared link.
    for (const kept of this._backlog) this._send(link, { ...kept, backlog: true });
    this.emit('audience', this.totals);
  }

  /** Say goodbye to one guest and cut the link once the message has had time to arrive. */
  _dismiss(link, reason) {
    link.member = null;
    this._send(link, { t: 'end', reason });
    this._clock.setTimeout(() => this._drop(link, false), this._opts.graceMs);
  }

  /** @param {GuestLink} link @param {object} message */
  _send(link, message) {
    try {
      link.peer.send(message);
      this.stats.sent += 1;
    } catch {
      this._drop(link, true);
    }
  }

  /** Forget a guest and close its link. @param {GuestLink} link @param {boolean} announce emit 'audience' if it had joined */
  _drop(link, announce) {
    if (this._links.get(link.peer.id) !== link) return;
    this._links.delete(link.peer.id);
    try { link.peer.close(); } catch { /* already gone */ }
    if (announce && link.member && this._open) this.emit('audience', this.totals);
    if (!this._links.size) this._allGone?.();
  }

  _schedulePing() {
    this._pingTimer = this._clock.setTimeout(() => {
      if (!this._open) return;
      this._ping();
      this._schedulePing();
    }, this._opts.pingMs);
  }

  /** Keep-alive round: ping those who joined, drop the silent and those who never joined. */
  _ping() {
    const now = this._clock.now();
    for (const link of [...this._links.values()]) {
      const limit = link.member ? this._opts.timeoutMs : this._opts.joinTimeoutMs;
      const since = link.member ? link.lastSeen : link.connectedAt;
      if (now - since >= limit) this._drop(link, true);
      else if (link.member) this._send(link, { t: 'ping', ts: now });
    }
  }

  _unlisten() {
    for (const off of this._offs.splice(0)) off();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Guest
// ---------------------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} RoomGuestOptions
 * @property {Clock} [clock]
 * @property {number[]} [backoff=[1000,2000,4000,8000,8000]]  wait before each reconnection try; its length is the number of tries
 * @property {number} [helloTimeoutMs=10000]  how long the host may take to answer `join`
 * @property {number} [silenceMs=20000]       no message for this long means the link is dead (a ping is sent at half of it)
 */

const GUEST_DEFAULTS = { helloTimeoutMs: 10000, silenceMs: 20000 };
const DEFAULT_BACKOFF = Object.freeze([1000, 2000, 4000, 8000, 8000]);
/** Segments a guest remembers for de-duplication. */
const GUEST_MEMORY = 500;
/** Failures that trying again cannot fix. */
const FATAL_CODES = new Set(['version', 'browser-incompatible']);

/**
 * A listener's side of a room.
 *
 * Events: 'state' GuestState (as a string) · 'hello' RoomInfo · 'seg' RoomSegment · 'end' {reason}
 * ('closed' by the host, 'full', 'version') · 'retry' {attempt, of, delayMs} · 'error' {code, message}
 * (emitted together with state 'error'; codes: 'version', 'peer-unavailable', 'network', 'timeout', …).
 */
export class RoomGuest extends Emitter {
  /** @param {GuestTransport} transport @param {RoomGuestOptions} [opts] */
  constructor(transport, opts = {}) {
    super();
    this._transport = transport;
    this._clock = opts.clock || SYSTEM_CLOCK;
    this._backoff = Array.isArray(opts.backoff) && opts.backoff.length ? [...opts.backoff] : [...DEFAULT_BACKOFF];
    this._opts = { ...GUEST_DEFAULTS };
    for (const key of Object.keys(GUEST_DEFAULTS)) if (Number.isFinite(opts[key])) this._opts[key] = opts[key];
    /** @type {GuestState} */
    this._state = 'idle';
    this._code = '';
    this._lang = '';
    this._name = '';
    /** @type {RoomInfo|null} */
    this._room = null;
    /** @type {RoomPeer|null} */
    this._peer = null;
    /** Bumped whenever the current connection attempt is abandoned, so late callbacks can tell they are stale. */
    this._epoch = 0;
    this._tries = 0;
    this._retryTimer = null;
    this._watchTimer = null;
    this._lastHeard = 0;
    /** @type {Map<string, {seq: number, text: string, final: boolean}>} */
    this._seen = new Map();
    /** Highest seq that has fallen out of `_seen`: finals at or below it were delivered long ago. */
    this._forgottenSeq = -1;
    /** Settles the attempt in flight (join or reconnect). @type {{resolve: (room: RoomInfo) => void, reject: (err: Error) => void}|null} */
    this._pending = null;
  }

  /** @returns {GuestState} */
  get state() { return this._state; }
  /** @returns {RoomInfo|null} */
  get room() { return this._room ? { ...this._room } : null; }
  get code() { return this._code; }
  get lang() { return this._lang; }

  /**
   * Join a room. Resolves with the room info once the host has said hello; rejects with `error.code`
   * ('bad-code', 'peer-unavailable' = no such room, 'version', 'network', 'timeout', 'left').
   * After that the guest keeps itself connected: see the 'state' event.
   * @param {string} code as typed or scanned (see parseRoomCode)
   * @param {{lang: string, name?: string}} who
   * @returns {Promise<RoomInfo>}
   */
  async join(code, who) {
    const canonical = parseRoomCode(code) || String(code ?? '').trim();
    if (!canonical) throw roomError('bad-code');
    if (!isLang(who?.lang)) throw roomError('bad-lang');
    this._abandon(roomError('left'));
    this._code = canonical;
    this._lang = who.lang;
    this._name = typeof who.name === 'string' ? who.name : '';
    this._room = null;
    this._tries = 0;
    this._seen.clear();
    this._forgottenSeq = -1;
    this._setState('connecting');
    try {
      return await this._attempt();
    } catch (err) {
      if (err?.code !== 'left') this._fail(err);
      throw err;
    }
  }

  /** Tell the host which language this listener now wants (it is also sent again after a reconnect). @param {string} lang */
  setLang(lang) {
    if (!isLang(lang) || lang === this._lang) return;
    this._lang = lang;
    if (this._state === 'live') this._send({ t: 'lang', lang });
  }

  /** Leave the room: says bye, stops reconnecting. State becomes 'ended' (no 'end' event: that is the host's doing). */
  leave() {
    if (this._state === 'idle') return;
    if (this._peer) this._send({ t: 'bye' });
    this._abandon(roomError('left'));
    if (this._state !== 'error') this._setState('ended');
  }

  // ---- connection -----------------------------------------------------------------------------------------------

  /** One connection attempt: connect, join, wait for hello. @returns {Promise<RoomInfo>} */
  async _attempt() {
    const epoch = ++this._epoch;
    const peer = await this._transport.connect(this._code);
    if (epoch !== this._epoch) {
      try { peer.close(); } catch { /* already gone */ }
      throw roomError('left');
    }
    this._peer = peer;
    return new Promise((resolve, reject) => {
      const timer = this._clock.setTimeout(() => this._settle(roomError('timeout', 'no hello from the host')), this._opts.helloTimeoutMs);
      this._pending = {
        resolve: (room) => { this._clock.clearTimeout(timer); resolve(room); },
        reject: (err) => { this._clock.clearTimeout(timer); reject(err); },
      };
      listen(peer, 'message', (raw) => this._onMessage(peer, raw));
      listen(peer, 'close', () => this._onPeerClose(peer));
      /** @type {{t: 'join', v: number, lang: string, name?: string}} */
      const join = { t: 'join', v: PROTOCOL_VERSION, lang: this._lang };
      if (this._name) join.name = this._name;
      this._send(join);
    });
  }

  /** Finish the attempt in flight with an error: hang up and reject whoever waits for it. @param {Error} err */
  _settle(err) {
    const pending = this._pending;
    this._pending = null;
    this._hangUp();
    pending?.reject(err);
  }

  /** @param {RoomPeer} peer @param {unknown} raw */
  _onMessage(peer, raw) {
    if (peer !== this._peer) return;
    const read = readMessage(raw, 'host');
    if (read.kind !== 'ok') return;
    const { message } = read;
    this._lastHeard = this._clock.now();
    if (message.t === 'hello') this._onHello(message);
    else if (message.t === 'end') this._onEnd(message.reason || 'closed');
    else if (message.t === 'ping') this._send({ t: 'pong', ts: message.ts });
    else if (message.t === 'seg' && this._state === 'live') this._onSegment(message);
  }

  /** @param {{v: number, room: RoomInfo}} hello */
  _onHello(hello) {
    if (hello.v !== PROTOCOL_VERSION) {
      this._settleOrFail(roomError('version', `host speaks v${hello.v}, this app v${PROTOCOL_VERSION}`));
      return;
    }
    if (this._room && this._room.startedAt !== hello.room.startedAt) {
      this._seen.clear();                    // the host started over: its ids and sequence numbers did too
      this._forgottenSeq = -1;
    }
    this._room = hello.room;
    this._tries = 0;
    const pending = this._pending;
    this._pending = null;
    this._setState('live');
    this._watch();
    this.emit('hello', this.room);
    pending?.resolve(this.room);
  }

  /** @param {string} reason */
  _onEnd(reason) {
    if (reason === 'version') {
      this._settleOrFail(roomError('version', 'the host turned this app version away'));
      return;
    }
    this._abandon(roomError('ended', reason));
    this._setState('ended');
    this.emit('end', { reason });
  }

  /** A failure that is final whether it happens during join() or later. @param {Error} err */
  _settleOrFail(err) {
    if (this._pending) this._settle(err);          // join() / the reconnect loop reports it
    else { this._abandon(err); this._fail(err); }
  }

  /** @param {RoomSegment & {t?: string}} message */
  _onSegment(message) {
    const { t, ...segment } = message;
    if (this._isDuplicate(segment)) return;
    this._seen.delete(segment.id);            // re-insert so the map stays ordered by recency
    this._seen.set(segment.id, { seq: segment.seq, text: segment.text, final: segment.final });
    if (this._seen.size > GUEST_MEMORY) {
      const [oldest, entry] = this._seen.entries().next().value;
      this._seen.delete(oldest);
      this._forgottenSeq = Math.max(this._forgottenSeq, entry.seq);
    }
    this.emit('seg', segment);
  }

  /**
   * Replayed backlog and repeated updates must not be shown (or spoken) twice.
   * @param {RoomSegment} segment
   */
  _isDuplicate(segment) {
    const seen = this._seen.get(segment.id);
    if (!seen) return segment.seq <= this._forgottenSeq;
    if (seen.final) return !segment.final || segment.text === seen.text;   // only a corrected final may follow a final
    return !segment.final && segment.text === seen.text;
  }

  /** @param {RoomPeer} peer */
  _onPeerClose(peer) {
    if (peer !== this._peer) return;
    this._peer = null;
    this._clock.clearTimeout(this._watchTimer);
    if (this._pending) this._settle(roomError('network', 'link closed before hello'));
    else if (this._state === 'live') this._reconnect(roomError('network', 'link lost'));
  }

  /** Wait, then try again; give up after the last backoff step. @param {Error} cause why the link is down */
  _reconnect(cause) {
    if (this._tries >= this._backoff.length) { this._fail(cause); return; }
    this._setState('reconnecting');
    const delayMs = this._backoff[this._tries];
    this._tries += 1;
    this.emit('retry', { attempt: this._tries, of: this._backoff.length, delayMs });
    const epoch = this._epoch;
    this._retryTimer = this._clock.setTimeout(() => {
      if (epoch !== this._epoch) return;
      this._attempt().catch((err) => {
        if (err?.code === 'left' || this._state !== 'reconnecting') return;
        if (FATAL_CODES.has(err?.code)) this._fail(err); else this._reconnect(err);
      });
    }, delayMs);
  }

  /** Notice a dead link even when the transport does not: ping after half the silence limit, reconnect at the limit. */
  _watch() {
    this._clock.clearTimeout(this._watchTimer);
    const step = this._opts.silenceMs / 4;
    this._watchTimer = this._clock.setTimeout(() => {
      if (this._state !== 'live' || !this._peer) return;
      const silent = this._clock.now() - this._lastHeard;
      if (silent >= this._opts.silenceMs) {
        this._hangUp();
        this._reconnect(roomError('network', 'host went silent'));
        return;
      }
      if (silent >= this._opts.silenceMs / 2) this._send({ t: 'ping', ts: this._clock.now() });
      this._watch();
    }, step);
  }

  /** @param {object} message */
  _send(message) {
    try { this._peer?.send(message); } catch { /* the close handler deals with a dead link */ }
  }

  /** Close the current link without reacting to its 'close' event. */
  _hangUp() {
    const peer = this._peer;
    this._peer = null;
    this._clock.clearTimeout(this._watchTimer);
    if (peer) { try { peer.close(); } catch { /* already gone */ } }
  }

  /** Stop everything in flight: timers, the link, a pending attempt. @param {Error} reason given to a pending join() */
  _abandon(reason) {
    this._epoch += 1;
    this._clock.clearTimeout(this._retryTimer);
    const pending = this._pending;
    this._pending = null;
    this._hangUp();
    pending?.reject(reason);
  }

  /** @param {any} err */
  _fail(err) {
    this._epoch += 1;
    this._clock.clearTimeout(this._retryTimer);
    this._hangUp();
    this._setState('error');
    this.emit('error', { code: err?.code || 'network', message: String(err?.message || '') });
  }

  /** @param {GuestState} state */
  _setState(state) {
    if (state === this._state) return;
    this._state = state;
    this.emit('state', state);
  }
}
