/**
 * Transports for rooms (see protocol.js for the interface they implement):
 *
 *   LoopbackTransport  in-process, for tests and demos; optional artificial latency and loss
 *   PeerTransport      WebRTC data channels, signalled through PeerJS (public cloud by default, or your own PeerServer)
 *   HubTransport       WebSocket to the offline box: ws(s)://<host>/v1/rooms/<code>?role=host|guest
 *
 * Every transport carries the same JSON objects, reliably and in order. Frames that cannot be decoded are
 * delivered as `null`, so that the protocol can count them as malformed. Errors carry a machine code in
 * `error.code`: 'unavailable-id' (room code taken), 'peer-unavailable' (no such room), 'network',
 * 'browser-incompatible'.
 *
 * Nothing touches the network or the DOM at import time; the module loads under Node.
 */
import { Emitter } from '../core/bus.js';
import { loadScript, vendorUrl } from '../core/util.js';
import { roomError } from './protocol.js';

/** @typedef {import('./protocol.js').RoomPeer} RoomPeer */

/** Largest text frame accepted from the network, in UTF-16 units (a full 2000-code-point segment is far smaller). */
export const MAX_FRAME_CHARS = 32768;
/** Messages a link keeps for a listener that has not subscribed yet. */
const MAX_QUEUED = 64;

/** @param {object} message @returns {string} one JSON text frame */
export function encodeFrame(message) {
  return JSON.stringify(message);
}

/**
 * @param {unknown} data a received frame: JSON text, or an object some transports have already parsed
 * @returns {any} the decoded value, or null when the frame is not JSON text of acceptable size
 */
export function decodeFrame(data) {
  if (typeof data === 'string') {
    if (data.length > MAX_FRAME_CHARS) return null;
    try { return JSON.parse(data); } catch { return null; }
  }
  const plainObject = data !== null && typeof data === 'object' && Object.getPrototypeOf(data) === Object.prototype;
  return plainObject ? data : null;
}

/**
 * One end of a link, as the protocol sees it. Transports feed it with `deliver()` / `remoteClosed()`.
 * Messages that arrive before anyone listens are kept and handed to the first 'message' listener.
 * Implements RoomPeer of protocol.js.
 */
class Link extends Emitter {
  /**
   * @param {string} id
   * @param {(message: object) => void} sendRaw  puts one message on the wire
   * @param {() => void} closeRaw                releases the underlying channel
   */
  constructor(id, sendRaw, closeRaw) {
    super();
    this.id = id;
    this.closed = false;
    this._sendRaw = sendRaw;
    this._closeRaw = closeRaw;
    /** @type {any[]} */
    this._queue = [];
  }

  /** @param {string} type @param {(payload: any) => void} fn */
  on(type, fn) {
    const off = super.on(type, fn);
    if (type === 'message' && this._queue.length) {
      for (const message of this._queue.splice(0)) this.emit('message', message);
    }
    return off;
  }

  /** @param {object} message */
  send(message) {
    if (this.closed) throw roomError('closed', 'link is closed');
    this._sendRaw(message);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this._closeRaw(); } finally { this.emit('close'); }
  }

  /** @param {any} message a decoded frame (null when undecodable) */
  deliver(message) {
    if (this.closed) return;
    if (this._handlers.get('message')?.size) this.emit('message', message);
    else if (this._queue.length < MAX_QUEUED) this._queue.push(message);
  }

  /** The other end, or the network, closed the link. */
  remoteClosed() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Loopback
// ---------------------------------------------------------------------------------------------------------------

/**
 * The "network" loopback transports meet on. Share one hub between a host transport and its guest transports.
 */
export class LoopbackHub {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.latencyMs=0]  delay of every message and close notification (0 = next microtask)
   * @param {number} [opts.loss=0]       probability 0..1 that a message is silently lost
   * @param {() => number} [opts.random] source for the loss decision
   */
  constructor(opts = {}) {
    this.latencyMs = opts.latencyMs ?? 0;
    this.loss = opts.loss ?? 0;
    this._random = opts.random || Math.random;
    /** @type {Map<string, LoopbackTransport>} listening hosts by room code */
    this._rooms = new Map();
    /** @type {Set<{host: Link, guest: Link, owner: LoopbackTransport}>} */
    this._links = new Set();
    /** While true, connect() and listen() fail with 'network' (existing links stay up). */
    this.offline = false;
    this._nextId = 1;
  }

  /** Number of links currently up. */
  get linkCount() { return this._links.size; }

  /** Cut every link at once, as a network drop would; rooms keep listening, so guests can reconnect. */
  sever() {
    for (const link of [...this._links]) {
      this._links.delete(link);
      link.host.remoteClosed();
      link.guest.remoteClosed();
    }
  }

  /** @param {() => void} fn run after the configured latency, preserving order */
  _later(fn) {
    if (this.latencyMs > 0) setTimeout(fn, this.latencyMs);
    else queueMicrotask(fn);
  }

  /** @param {LoopbackTransport} owner the listening transport @returns {{host: Link, guest: Link}} */
  _connect(owner) {
    const id = `loop-${this._nextId++}`;
    /** @type {any} */
    const link = { owner };
    const unlink = () => this._links.delete(link);
    /** @param {() => Link} target */
    const pipe = (target) => (message) => {
      const frame = encodeFrame(message);                    // what really travels is JSON text
      if (this.loss > 0 && this._random() < this.loss) return;
      this._later(() => target().deliver(frame === undefined ? null : decodeFrame(frame)));
    };
    link.host = new Link(id, pipe(() => link.guest), () => { unlink(); this._later(() => link.guest.remoteClosed()); });
    link.guest = new Link(id, pipe(() => link.host), () => { unlink(); this._later(() => link.host.remoteClosed()); });
    this._links.add(link);
    return link;
  }
}

/** Hub used by `new LoopbackTransport()` without arguments: everything in the page (or process) shares it. */
const SHARED_HUB = new LoopbackHub();

/**
 * In-process transport. One instance is one endpoint: a host that listens, or a guest that connects.
 * Implements both HostTransport and GuestTransport of protocol.js.
 */
export class LoopbackTransport extends Emitter {
  /** @param {LoopbackHub} [hub] */
  constructor(hub = SHARED_HUB) {
    super();
    this.hub = hub;
    /** @type {string|null} */
    this._code = null;
  }

  /** @param {string} code */
  async listen(code) {
    if (this.hub.offline) throw roomError('network', 'loopback hub is offline');
    if (this.hub._rooms.has(code)) throw roomError('unavailable-id', code);
    this.close();
    this._code = code;
    this.hub._rooms.set(code, this);
  }

  /** @param {string} code @returns {Promise<RoomPeer>} */
  async connect(code) {
    if (this.hub.offline) throw roomError('network', 'loopback hub is offline');
    const host = this.hub._rooms.get(code);
    if (!host) throw roomError('peer-unavailable', code);
    const link = this.hub._connect(host);
    host.emit('connection', link.host);
    return link.guest;
  }

  /** Stop listening and drop the links of this host. */
  close() {
    if (this._code === null) return;
    if (this.hub._rooms.get(this._code) === this) this.hub._rooms.delete(this._code);
    this._code = null;
    for (const link of [...this.hub._links]) if (link.owner === this) link.host.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PeerJS (WebRTC data channels)
// ---------------------------------------------------------------------------------------------------------------

/** Room code → PeerJS id of the host. */
export const PEER_ID_PREFIX = 'l10n-';

/** PeerJS `error.type` → our code. Everything not listed is 'network'. */
const PEER_ERROR_CODES = {
  'unavailable-id': 'unavailable-id',
  'peer-unavailable': 'peer-unavailable',
  'browser-incompatible': 'browser-incompatible',
};

/** @param {any} err a PeerJS error (`type`) or anything else @returns {Error & {code: string}} */
function fromPeerError(err) {
  const type = typeof err?.type === 'string' ? err.type : '';
  return roomError(PEER_ERROR_CODES[type] || 'network', [type, err?.message].filter(Boolean).join(' '));
}

/**
 * @typedef {Object} PeerTransportOptions
 * @property {string} [host]       PeerServer host; default: the public PeerJS cloud (0.peerjs.com)
 * @property {number} [port]
 * @property {string} [path]
 * @property {boolean} [secure]
 * @property {string} [key]
 * @property {RTCConfiguration} [config]   e.g. { iceServers: [...] }; default: PeerJS's STUN/TURN servers
 * @property {number} [timeoutMs=20000]    limit for reaching the signalling server / opening the channel
 * @property {any} [Peer]                  PeerJS constructor; default `globalThis.Peer`, loaded from web/vendor on demand
 */

const SIGNAL_RETRY_MIN_MS = 1000;
const SIGNAL_RETRY_MAX_MS = 30000;

/**
 * WebRTC transport. The host registers with the signalling server as `l10n-<code>`; each guest opens one reliable,
 * ordered data channel to it. Signalling only brokers the connection: segments travel peer to peer.
 * Emits 'connection' (RoomPeer) and 'error' (Error with .code; `.recoverable` when signalling is being re-established).
 * Implements both HostTransport and GuestTransport of protocol.js.
 */
export class PeerTransport extends Emitter {
  /** @param {PeerTransportOptions} [opts] */
  constructor(opts = {}) {
    super();
    this._opts = opts;
    this._timeoutMs = opts.timeoutMs ?? 20000;
    /** @type {any} the host's PeerJS peer */
    this._hostPeer = null;
    /** @type {Set<any>} PeerJS peers created for guest links */
    this._guestPeers = new Set();
    this._closed = false;
    this._signalRetry = { timer: null, delayMs: SIGNAL_RETRY_MIN_MS };
  }

  /** @returns {Promise<any>} the PeerJS constructor */
  async _peerClass() {
    if (this._opts.Peer) return this._opts.Peer;
    const scope = /** @type {any} */ (globalThis);
    if (typeof scope.Peer !== 'function') {
      if (typeof document === 'undefined' || typeof scope.RTCPeerConnection === 'undefined') {
        throw roomError('browser-incompatible', 'WebRTC is not available here');
      }
      try {
        await loadScript(vendorUrl('peerjs.min.js'));
      } catch (err) {
        throw roomError('network', `could not load PeerJS: ${err?.message || err}`);
      }
    }
    if (typeof scope.Peer !== 'function') throw roomError('browser-incompatible', 'PeerJS did not load');
    return scope.Peer;
  }

  /** Options handed to PeerJS: only what the caller set, so PeerJS's own defaults (public cloud, STUN/TURN) apply. */
  _peerOptions() {
    /** @type {Record<string, any>} */
    const options = { debug: 0 };
    for (const key of ['host', 'port', 'path', 'secure', 'key', 'config']) {
      if (this._opts[key] !== undefined && this._opts[key] !== null) options[key] = this._opts[key];
    }
    return options;
  }

  /**
   * Register as the host of `code`.
   * @param {string} code
   * @returns {Promise<void>} rejects with code 'unavailable-id' when another host holds the code
   */
  async listen(code) {
    const Peer = await this._peerClass();
    this._closed = false;
    await new Promise((resolve, reject) => {
      const peer = new Peer(PEER_ID_PREFIX + code, this._peerOptions());
      let opened = false;
      const giveUp = (error) => {
        clearTimeout(timer);
        try { peer.destroy(); } catch { /* never started */ }
        reject(error);
      };
      const timer = setTimeout(() => giveUp(roomError('network', 'signalling server did not answer')), this._timeoutMs);
      peer.on('open', () => {
        clearTimeout(timer);
        this._signalRetry.delayMs = SIGNAL_RETRY_MIN_MS;
        if (opened) return;                     // a later 'open' is signalling coming back
        opened = true;
        this._hostPeer = peer;
        resolve(undefined);
      });
      peer.on('connection', (conn) => this._accept(conn));
      peer.on('error', (err) => {
        const error = fromPeerError(err);
        if (!opened) { giveUp(error); return; }
        this.emit('error', Object.assign(error, { recoverable: error.code === 'network' }));
      });
      peer.on('disconnected', () => { if (opened) this._resignal(peer); });
    });
  }

  /**
   * Signalling dropped: guests already connected are unaffected, but nobody new can join until it is back.
   * @param {any} peer
   */
  _resignal(peer) {
    const retry = this._signalRetry;
    if (this._closed || peer !== this._hostPeer || peer.destroyed || retry.timer !== null) return;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      retry.delayMs = Math.min(retry.delayMs * 2, SIGNAL_RETRY_MAX_MS);
      if (this._closed || peer !== this._hostPeer || peer.destroyed) return;
      if (peer.disconnected) peer.reconnect();
    }, retry.delayMs);
  }

  /** A guest's data channel arrived at the host. @param {any} conn PeerJS DataConnection */
  _accept(conn) {
    const link = this._wrap(conn, String(conn.peer), () => {});
    const announce = () => { if (!link.closed) this.emit('connection', link); };
    if (conn.open) announce(); else conn.on('open', announce);
  }

  /**
   * @param {any} conn PeerJS DataConnection @param {string} id @param {() => void} release called once when the link is over
   * @returns {Link}
   */
  _wrap(conn, id, release) {
    let released = false;
    const done = () => { if (!released) { released = true; release(); } };
    const link = new Link(
      id,
      (message) => {
        if (!conn.open) throw roomError('closed', 'data channel is not open');
        conn.send(encodeFrame(message));
      },
      () => { try { conn.close(); } finally { done(); } },
    );
    conn.on('data', (data) => link.deliver(decodeFrame(data)));
    conn.on('close', () => { link.remoteClosed(); done(); });
    conn.on('error', () => { link.remoteClosed(); try { conn.close(); } catch { /* gone */ } done(); });
    return link;
  }

  /**
   * Open a link to the host of `code`.
   * @param {string} code
   * @returns {Promise<RoomPeer>} rejects with code 'peer-unavailable' when nobody hosts that code
   */
  async connect(code) {
    const Peer = await this._peerClass();
    return new Promise((resolve, reject) => {
      const peer = new Peer(this._peerOptions());
      this._guestPeers.add(peer);
      let settled = false;
      const release = () => {
        this._guestPeers.delete(peer);
        try { peer.destroy(); } catch { /* already destroyed */ }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        release();
        reject(error);
      };
      const timer = setTimeout(() => fail(roomError('network', 'could not reach the room in time')), this._timeoutMs);
      peer.on('error', (err) => fail(fromPeerError(err)));      // after the link is up, signalling errors no longer matter
      peer.on('open', () => {
        if (settled) return;
        // Raw channel + our own JSON framing: PeerJS's json mode would parse untrusted frames for us, uncaught.
        const conn = peer.connect(PEER_ID_PREFIX + code, { reliable: true, serialization: 'raw' });
        const link = this._wrap(conn, String(peer.id), release);
        link.on('close', () => fail(roomError('network', 'channel closed while opening')));
        conn.on('open', () => {
          if (settled) { link.close(); return; }
          settled = true;
          clearTimeout(timer);
          resolve(link);
        });
      });
    });
  }

  /** Stop hosting and drop every link made through this transport. */
  close() {
    this._closed = true;
    clearTimeout(this._signalRetry.timer);
    this._signalRetry.timer = null;
    const peers = [this._hostPeer, ...this._guestPeers].filter(Boolean);
    this._hostPeer = null;
    this._guestPeers.clear();
    for (const peer of peers) { try { peer.destroy(); } catch { /* already destroyed */ } }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Hub (WebSocket to the offline box)
// ---------------------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} HubTransportOptions
 * @property {string | ((code: string, role: 'host'|'guest', lang?: string) => string)} [url]
 *           base URL of the box ('ws://box.local:8080', http(s) is mapped to ws(s)), or a function that builds the
 *           room URL (e.g. `box.rooms.url` from engines/local.js)
 * @property {string} [host]       alternative to `url`: 'box.local:8080'
 * @property {boolean} [secure]    with `host`: wss instead of ws (default: whether the page itself is https)
 * @property {string} [lang]       sent as ?lang= so the hub knows the listener's (or speaker's) language from the start
 * @property {number} [timeoutMs=10000]
 * @property {any} [WebSocket]     constructor; default `globalThis.WebSocket`
 */

/** Close code the hub uses when a room already has a host. */
const HUB_ROOM_TAKEN = 4409;
/** Peer id for guests of a hub that does not say who a frame is from: the host then sees one anonymous listener. */
const HUB_EVERYONE = 'hub';
/** How long a host socket must stay open before the room counts as ours. */
const HUB_SETTLE_MS = 250;
const HUB_RETRY_MIN_MS = 1000;
const HUB_RETRY_MAX_MS = 15000;
const WS_OPEN = 1;

/**
 * WebSocket transport to the box's rooms hub. The hub relays host frames to every guest and guest frames to the
 * host. Where the hub tags relayed frames with `from` and honours `to` (the reference hub does), the host sees
 * each guest as its own peer; otherwise all guests appear as one peer and host frames are broadcast.
 * A host that loses the hub keeps trying to get back (guests are told to rejoin by the hub's replayed joins);
 * guests reconnect through RoomGuest. Emits 'connection' (RoomPeer) and 'error' (Error with .code).
 * Implements both HostTransport and GuestTransport of protocol.js.
 */
export class HubTransport extends Emitter {
  /** @param {HubTransportOptions} [opts] */
  constructor(opts = {}) {
    super();
    this._opts = opts;
    this._timeoutMs = opts.timeoutMs ?? 10000;
    /** @type {any} host socket */
    this._socket = null;
    /** @type {Map<string, Link>} host side: one virtual link per guest */
    this._guests = new Map();
    /** @type {Set<any>} guest sockets opened through connect() */
    this._guestSockets = new Set();
    this._closed = false;
    this._retry = { timer: null, delayMs: HUB_RETRY_MIN_MS };
  }

  /** @param {string} code @param {'host'|'guest'} role @returns {string} */
  urlFor(code, role) {
    const { url, host, lang } = this._opts;
    if (typeof url === 'function') return url(code, role, lang);
    const pageIsSecure = typeof location !== 'undefined' && location.protocol === 'https:';
    const pageHost = typeof location !== 'undefined' ? location.host : '';
    const base = typeof url === 'string' && url
      ? url.replace(/^http/i, 'ws').replace(/\/+$/, '')
      : `${(this._opts.secure ?? pageIsSecure) ? 'wss' : 'ws'}://${host || pageHost}`;
    const query = `role=${role}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`;
    return `${base}/v1/rooms/${encodeURIComponent(code)}?${query}`;
  }

  /**
   * @param {string} code @param {'host'|'guest'} role
   * @returns {Promise<{socket: any, early: any[]}>} an open WebSocket and the frames it has already received;
   *          rejects with 'unavailable-id' (room has a host), 'network' or 'browser-incompatible'
   */
  _open(code, role) {
    const Socket = this._opts.WebSocket || /** @type {any} */ (globalThis).WebSocket;
    if (typeof Socket !== 'function') return Promise.reject(roomError('browser-incompatible', 'no WebSocket'));
    return new Promise((resolve, reject) => {
      let socket;
      try { socket = new Socket(this.urlFor(code, role)); } catch (err) { reject(roomError('network', String(err?.message || err))); return; }
      const fail = (error) => {
        clearTimeout(timer);
        socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
        try { socket.close(); } catch { /* never opened */ }
        reject(error);
      };
      let timer = setTimeout(() => fail(roomError('network', 'the box did not answer')), this._timeoutMs);
      /** @type {any[]} frames that arrive before the socket is handed over (the hub replays waiting guests at once) */
      const early = [];
      const accept = () => {
        clearTimeout(timer);
        socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
        resolve({ socket, early });
      };
      socket.onmessage = (event) => early.push(event.data);
      // The hub completes the handshake before it refuses a second host (close 4409), so a host socket only
      // counts as ours once it has stayed open for a moment.
      socket.onopen = () => {
        if (role !== 'host') { accept(); return; }
        clearTimeout(timer);
        timer = setTimeout(accept, HUB_SETTLE_MS);
      };
      socket.onclose = (event) => fail(roomError(event?.code === HUB_ROOM_TAKEN ? 'unavailable-id' : 'network', `closed ${event?.code ?? ''} ${event?.reason ?? ''}`.trim()));
      socket.onerror = () => { /* a close event with the details follows */ };
    });
  }

  /** @param {string} code */
  async listen(code) {
    this._closed = false;
    this._code = code;
    this._adopt(await this._open(code, 'host'));
  }

  /** Start serving guests over a freshly opened host socket. @param {{socket: any, early: any[]}} opened */
  _adopt({ socket, early }) {
    if (this._closed) { socket.close(); return; }
    this._socket = socket;
    this._retry.delayMs = HUB_RETRY_MIN_MS;
    socket.onmessage = (event) => this._fromGuest(decodeFrame(event.data));
    for (const data of early) this._fromGuest(decodeFrame(data));
    socket.onclose = () => {
      if (socket !== this._socket) return;
      this._socket = null;
      for (const link of [...this._guests.values()]) link.remoteClosed();
      this._guests.clear();
      if (this._closed) return;
      this.emit('error', Object.assign(roomError('network', 'lost the box'), { recoverable: true }));
      this._reopen();
    };
  }

  /** Get the host socket back after a drop, with backoff. */
  _reopen() {
    const retry = this._retry;
    if (this._closed || retry.timer !== null) return;
    retry.timer = setTimeout(async () => {
      retry.timer = null;
      retry.delayMs = Math.min(retry.delayMs * 2, HUB_RETRY_MAX_MS);
      if (this._closed) return;
      try {
        this._adopt(await this._open(this._code, 'host'));
      } catch (err) {
        if (err?.code === 'unavailable-id') this.emit('error', err);      // someone else took the room meanwhile
        else this._reopen();
      }
    }, retry.delayMs);
  }

  /** A frame relayed by the hub to the host. @param {any} frame decoded, or null */
  _fromGuest(frame) {
    const tagged = frame !== null && typeof frame === 'object' && typeof frame.from === 'string' && frame.from;
    const id = tagged ? frame.from : HUB_EVERYONE;
    let link = this._guests.get(id);
    if (!link) {
      link = new Link(
        id,
        (message) => {
          if (this._socket?.readyState !== WS_OPEN) throw roomError('closed', 'no connection to the box');
          this._socket.send(encodeFrame(id === HUB_EVERYONE ? message : { ...message, to: id }));
        },
        () => { if (this._guests.get(id) === link) this._guests.delete(id); },
      );
      this._guests.set(id, link);
      this.emit('connection', link);
    }
    if (tagged) {
      const { from, ...message } = frame;
      link.deliver(message);
    } else {
      link.deliver(frame);
    }
  }

  /** @param {string} code @returns {Promise<RoomPeer>} */
  async connect(code) {
    const { socket, early } = await this._open(code, 'guest');
    this._guestSockets.add(socket);
    const link = new Link(
      'hub',
      (message) => {
        if (socket.readyState !== WS_OPEN) throw roomError('closed', 'no connection to the box');
        socket.send(encodeFrame(message));
      },
      () => { this._guestSockets.delete(socket); socket.close(1000); },
    );
    socket.onmessage = (event) => link.deliver(decodeFrame(event.data));
    socket.onclose = () => { this._guestSockets.delete(socket); link.remoteClosed(); };
    for (const data of early) link.deliver(decodeFrame(data));
    return link;
  }

  /** Stop hosting and close every socket opened through this transport. */
  close() {
    this._closed = true;
    clearTimeout(this._retry.timer);
    this._retry.timer = null;
    const socket = this._socket;
    this._socket = null;
    for (const link of [...this._guests.values()]) link.remoteClosed();
    this._guests.clear();
    for (const open of [socket, ...this._guestSockets].filter(Boolean)) { try { open.close(1000); } catch { /* gone */ } }
    this._guestSockets.clear();
  }
}
