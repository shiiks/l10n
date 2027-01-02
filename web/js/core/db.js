/**
 * Persistence for sessions, transcripts, the phrasebook, the glossary, translation memory and small settings
 * blobs: a promise API over IndexedDB, and MemoryDb — the same API over Maps — for private browsing, blocked
 * storage and unit tests.
 *
 * Callers cannot know which backend they hold, so both follow IndexedDB's rules exactly:
 *   - records are structured clones: what you put is a snapshot, what you get back is your own copy;
 *   - results come in IndexedDB key order (number < Date < string < binary < array; strings by UTF-16 code
 *     unit). Text is stored and compared unit for unit — no normalisation, no locale rules — so a module
 *     that wants "the same text" to mean "the same key" normalises before it builds the key (see l10n/tm.js);
 *   - every write call is one transaction: it resolves once committed, and a failed batch leaves nothing behind;
 *   - calls on a store take effect in the order they were made, even when nobody awaits in between.
 * No method throws synchronously: failures are DbError rejections with a machine-readable `code`.
 *
 * Pure at import time: nothing touches `indexedDB` until openDb() runs, so the module loads under Node.
 */
import { Emitter } from './bus.js';

/** Default database name. */
export const DB_NAME = 'l10n';

/** How long openDb() waits for the browser before it reports the database as unavailable. */
export const OPEN_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {string | string[]} KeyPath   where a key lives inside a record ('a.b' reaches into objects); an array makes a compound key
 *
 * @typedef {Object} StoreSpec
 * @property {string} [keyPath]                   the primary key's path; required by the step that creates the store
 * @property {Record<string, KeyPath>} [indexes]  index name → key path (records without a valid key there are simply not indexed)
 *
 * @typedef {{stores: Record<string, StoreSpec>}} Migration   what one database version adds
 */

/**
 * Schema history, one step per database version. Opening a database applies every step it has not seen
 * yet, inside one transaction.
 *
 * Shipped steps are history — never edit one. To change the schema, append a step that names what is new:
 * a store (with its keyPath), or new indexes for an existing store, e.g.
 * `{ stores: { media: { keyPath: 'id' }, segments: { indexes: { starred: 'starred' } } } }`.
 * @type {ReadonlyArray<Migration>}
 */
export const MIGRATIONS = Object.freeze([
  { // v1
    stores: {
      sessions: { keyPath: 'id', indexes: { startedAt: 'startedAt' } },           // one saved conversation or listening session
      segments: { keyPath: 'id', indexes: { bySession: ['sessionId', 'seq'] } },  // its utterances: a Segment plus `sessionId`
      phrases: { keyPath: 'id', indexes: { createdAt: 'createdAt' } },            // the phrasebook
      terms: { keyPath: 'id' },                                                   // the glossary (a Term from l10n/glossary.js)
      tm: { keyPath: 'key', indexes: { pair: 'pair' } },                          // translation memory (see tmStorage)
      kv: { keyPath: 'key' },                                                     // anything small: { key, value }
    },
  },
]);

/** The version openDb() opens: one per schema step. */
export const DB_VERSION = MIGRATIONS.length;

/**
 * Bring a database up to date. Runs inside the upgrade transaction, so a failure anywhere leaves the
 * database exactly as it was.
 * @param {IDBDatabase} idb
 * @param {IDBTransaction} tx   the upgrade (versionchange) transaction
 * @param {number} oldVersion   0 when the database is being created
 * @param {ReadonlyArray<Migration>} migrations
 */
function upgrade(idb, tx, oldVersion, migrations) {
  for (const step of migrations.slice(oldVersion)) {
    for (const [name, spec] of Object.entries(step.stores)) ensureStore(idb, tx, name, spec);
  }
}

/** @param {IDBDatabase} idb @param {IDBTransaction} tx @param {string} name @param {StoreSpec} spec */
function ensureStore(idb, tx, name, spec) {
  const exists = idb.objectStoreNames.contains(name);
  if (!exists) requireKeyPath(name, spec);
  const store = exists ? tx.objectStore(name) : idb.createObjectStore(name, { keyPath: spec.keyPath });
  for (const [indexName, keyPath] of Object.entries(spec.indexes ?? {})) {
    if (!store.indexNames.contains(indexName)) store.createIndex(indexName, keyPath);
  }
}

/** @param {string} name @param {StoreSpec} spec */
function requireKeyPath(name, spec) {
  if (!spec.keyPath) throw new Error(`schema: the step that creates store "${name}" must give it a keyPath`);
}

/**
 * The schema once every step has been applied — what ensureStore() builds step by step, as data for MemoryDb.
 * @param {ReadonlyArray<Migration>} migrations
 * @returns {Map<string, {keyPath: string, indexes: Map<string, KeyPath>}>}
 */
function currentSchema(migrations) {
  const schema = new Map();
  for (const step of migrations) {
    for (const [name, spec] of Object.entries(step.stores)) {
      if (!schema.has(name)) {
        requireKeyPath(name, spec);
        schema.set(name, { keyPath: spec.keyPath, indexes: new Map() });
      }
      const { indexes } = schema.get(name);
      for (const [indexName, keyPath] of Object.entries(spec.indexes ?? {})) {
        if (!indexes.has(indexName)) indexes.set(indexName, keyPath);
      }
    }
  }
  return schema;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {'unavailable'|'closed'|'invalid'|'not-found'|'quota'|'failed'} DbErrorCode
 *   unavailable  openDb() has no database to give — carry on with MemoryDb; `reason` says why
 *   closed       the handle is closed: by close(), for an upgrade in another tab, or by the browser
 *   invalid      not a usable key, query or value (no key at the store's key path, or not storable)
 *   not-found    no such store or index
 *   quota        the device has no room left for this site
 *   failed       anything else; see `cause`
 *
 * @typedef {'missing'|'failed'|'blocked'|'timeout'|'newer'} UnavailableReason
 *   missing      there is no IndexedDB here
 *   failed       the browser refused (private mode, storage switched off, damaged profile) or the upgrade broke
 *   blocked      another tab keeps an older version of the database open
 *   timeout      the browser never answered
 *   newer        the stored database was written by a newer build of the app
 */

/** The one error type this module rejects with. The UI maps `code` (and `reason`) to its own strings. */
export class DbError extends Error {
  /**
   * @param {DbErrorCode} code
   * @param {string} message  for logs, not for users
   * @param {{cause?: unknown, reason?: UnavailableReason}} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'DbError';
    /** @type {DbErrorCode} */
    this.code = code;
    /** @type {UnavailableReason|undefined}  set when code is 'unavailable' */
    this.reason = details.reason;
  }
}

/**
 * What the browser's exception names mean to callers; any other failure is 'failed'.
 * @type {Map<string|undefined, DbErrorCode>}
 */
const CODE_BY_EXCEPTION = new Map([
  ['DataError', 'invalid'],          // not a valid key, or the value has none at the store's key path
  ['DataCloneError', 'invalid'],     // the value cannot be stored (functions, DOM nodes, …)
  ['NotFoundError', 'not-found'],    // no such store or index
  ['InvalidStateError', 'closed'],   // the connection was closed under us
  ['QuotaExceededError', 'quota'],
]);

/**
 * @param {unknown} err
 * @param {string} what  the call that failed, e.g. 'put(segments)'
 * @returns {DbError}
 */
function toDbError(err, what) {
  if (err instanceof DbError) return err;
  const { name, message } = /** @type {{name?: string, message?: string}} */ (err ?? {});
  return new DbError(CODE_BY_EXCEPTION.get(name) ?? 'failed', `${what}: ${message || name || 'failed'}`, { cause: err });
}

/** @param {UnavailableReason} reason @param {unknown} [cause] */
function unavailable(reason, cause) {
  return new DbError('unavailable', `IndexedDB is unavailable (${reason})`, { reason, cause });
}

// ---------------------------------------------------------------------------------------------
// Keys: validity, order and identity, as IndexedDB defines them
// ---------------------------------------------------------------------------------------------

/** IndexedDB sorts keys of different types in this order. */
const KEY_TYPES = ['number', 'date', 'string', 'binary', 'array'];

/** @param {unknown} value @returns {value is ArrayBuffer | ArrayBufferView} */
const isBinary = (value) => value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/** @param {ArrayBuffer | ArrayBufferView} binary @returns {Uint8Array} */
const bytesOf = (binary) => (binary instanceof ArrayBuffer
  ? new Uint8Array(binary)
  : new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength));

/**
 * @param {unknown} value
 * @returns {string|null} one of KEY_TYPES, or null when the value can never be (part of) a key
 */
function keyType(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? null : 'number';
  if (typeof value === 'string') return 'string';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : 'date';
  if (isBinary(value)) return 'binary';
  if (Array.isArray(value)) return 'array';
  return null;
}

/**
 * @param {unknown} value
 * @param {unknown[]} [enclosing]  the arrays this value sits inside — a key may not contain itself
 * @returns {value is IDBValidKey}
 */
function isValidKey(value, enclosing = []) {
  const type = keyType(value);
  if (type !== 'array') return type !== null;
  const items = /** @type {unknown[]} */ (value);
  if (enclosing.includes(items)) return false;
  const inside = [...enclosing, items];
  for (let i = 0; i < items.length; i += 1) {   // by index: a hole makes the key invalid, and every() would skip it
    if (!Object.hasOwn(items, i) || !isValidKey(items[i], inside)) return false;
  }
  return true;
}

/** @param {unknown} key @param {string} what @returns {IDBValidKey} */
function checkedKey(key, what) {
  if (!isValidKey(key)) throw new DbError('invalid', `${what}: not a valid key`);
  return key;
}

/**
 * The items of a batch. A bare string is refused although it is iterable: deleteMany(store, 'seg-1') would
 * otherwise quietly go looking for 's', 'e', 'g', '-' and '1'.
 * @param {unknown} items @param {string} what
 * @returns {any[]}
 */
function listOf(items, what) {
  if (items == null || typeof items === 'string' || typeof items[Symbol.iterator] !== 'function') {
    throw new DbError('invalid', `${what}: expected a list`);
  }
  return [.../** @type {Iterable<any>} */ (items)];
}

/** @param {any} a @param {any} b @returns {-1|0|1} */
const compareScalars = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {ArrayLike<any>} a @param {ArrayLike<any>} b @param {(x: any, y: any) => number} compareItems
 * @returns {number} the first difference decides; otherwise the shorter sequence sorts first
 */
function compareSequences(a, b, compareItems) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const order = compareItems(a[i], b[i]);
    if (order !== 0) return order;
  }
  return compareScalars(a.length, b.length);
}

/**
 * IndexedDB's key order for two valid keys.
 * @param {any} a @param {any} b
 * @returns {number} negative, zero or positive
 */
function compareKeys(a, b) {
  const type = keyType(a);
  const otherType = keyType(b);
  if (type !== otherType) return compareScalars(KEY_TYPES.indexOf(type), KEY_TYPES.indexOf(otherType));
  if (type === 'array') return compareSequences(a, b, compareKeys);
  if (type === 'binary') return compareSequences(bytesOf(a), bytesOf(b), compareScalars);
  if (type === 'date') return compareScalars(a.getTime(), b.getTime());
  return compareScalars(a, b);   // numbers by value; strings by UTF-16 code unit, which is the order IndexedDB specifies
}

/**
 * A key as text: keys IndexedDB treats as equal give the same token, different keys give different ones.
 * @param {any} key  a valid key
 * @returns {string}
 */
function keyToken(key) {
  switch (keyType(key)) {
    case 'number': return `n${key}`;   // -0 prints as 0: the same key
    case 'date': return `d${key.getTime()}`;
    case 'string': return JSON.stringify(key);
    case 'binary': return `b${Array.from(bytesOf(key), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    default: return `[${key.map(keyToken).join(',')}]`;
  }
}

/**
 * A key the way IndexedDB hands one back: a fresh value, binary keys as ArrayBuffer.
 * @param {any} key  a valid key
 * @returns {IDBValidKey}
 */
function keyCopy(key) {
  switch (keyType(key)) {
    case 'date': return new Date(key.getTime());
    case 'binary': return /** @type {ArrayBuffer} */ (bytesOf(key).slice().buffer);
    case 'array': return key.map(keyCopy);
    default: return key;
  }
}

/**
 * Read a key path off a record as IndexedDB does: own properties only, dots reach into objects, an array
 * of paths builds a compound key. (Not emulated: the empty path and Blob/File attributes.)
 * @param {unknown} record
 * @param {KeyPath} keyPath
 * @returns {unknown} the value there; where a path leads nowhere, undefined (as an entry, for a compound key)
 */
function valueAt(record, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map((path) => valueAt(record, path));
  let value = /** @type {any} */ (record);
  for (const name of keyPath.split('.')) {
    const reachable = (typeof value === 'object' && value !== null && Object.hasOwn(value, name))
      || (typeof value === 'string' && name === 'length');
    if (!reachable) return undefined;
    value = value[name];
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} KeyBounds        a key range as plain data — the four fields of an IDBKeyRange
 * @property {IDBValidKey} [lower]    absent: unbounded below
 * @property {IDBValidKey} [upper]    absent: unbounded above
 * @property {boolean} [lowerOpen]    true leaves `lower` itself out
 * @property {boolean} [upperOpen]    true leaves `upper` itself out
 *
 * @typedef {IDBValidKey | KeyBounds | IDBKeyRange} Query   a bare key means "exactly this key"
 *
 * @typedef {Object} AllOptions
 * @property {string} [index]     read through this index: its key is what `query` selects on and what orders the result
 * @property {Query} [query]      the keys to include (default: all of them)
 * @property {number} [limit]     at most this many records (default: no limit)
 * @property {boolean} [reverse]  descending key order
 */

/**
 * Key ranges for all({ query }), named after the IDBKeyRange factories. They are plain data, so neither
 * callers nor tests need an IDBKeyRange global, and MemoryDb understands them too. A range that contains
 * nothing (lower above upper) is not an error: it selects no records.
 */
export const range = Object.freeze({
  /** Exactly `key`. @param {IDBValidKey} key @returns {KeyBounds} */
  only: (key) => ({ lower: key, upper: key, lowerOpen: false, upperOpen: false }),

  /** `lower` and everything above it (`open`: only what is above). @param {IDBValidKey} lower @param {boolean} [open] @returns {KeyBounds} */
  lowerBound: (lower, open = false) => ({ lower, upper: undefined, lowerOpen: open, upperOpen: false }),

  /** `upper` and everything below it (`open`: only what is below). @param {IDBValidKey} upper @param {boolean} [open] @returns {KeyBounds} */
  upperBound: (upper, open = false) => ({ lower: undefined, upper, lowerOpen: false, upperOpen: open }),

  /** From `lower` to `upper`; the flags leave the respective end out. @param {IDBValidKey} lower @param {IDBValidKey} upper @param {boolean} [lowerOpen] @param {boolean} [upperOpen] @returns {KeyBounds} */
  bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),

  /**
   * Every compound key that starts with `parts` — prefix([sessionId]) selects one session on the
   * [sessionId, seq] index. The components that follow may be numbers, dates, strings or binary; an array
   * in the next position sorts above the range.
   * @param {IDBValidKey[]} parts @returns {KeyBounds}
   */
  prefix: (parts) => ({ lower: [...parts], upper: [...parts, []], lowerOpen: false, upperOpen: true }),
});

/** @type {Readonly<KeyBounds>} */
const EVERYTHING = Object.freeze({ lower: undefined, upper: undefined, lowerOpen: false, upperOpen: false });

/**
 * Read a query — nothing, a key, a `range.*` value or a native IDBKeyRange — as bounds.
 * @param {unknown} query
 * @returns {Readonly<KeyBounds>}
 */
function boundsOf(query) {
  if (query == null) return EVERYTHING;
  if (isValidKey(query)) return range.only(query);
  const { lower, upper, lowerOpen, upperOpen } = /** @type {KeyBounds} */ (query);
  const bounded = lower !== undefined || upper !== undefined;
  const usable = [lower, upper].every((bound) => bound === undefined || isValidKey(bound));
  if (typeof query !== 'object' || !bounded || !usable) throw new DbError('invalid', 'query: neither a key nor a key range');
  return { lower, upper, lowerOpen: Boolean(lowerOpen), upperOpen: Boolean(upperOpen) };
}

/** @param {unknown} key @param {Readonly<KeyBounds>} bounds */
function within(key, bounds) {
  if (bounds.lower !== undefined) {
    const order = compareKeys(key, bounds.lower);
    if (order < 0 || (order === 0 && bounds.lowerOpen)) return false;
  }
  if (bounds.upper !== undefined) {
    const order = compareKeys(key, bounds.upper);
    if (order > 0 || (order === 0 && bounds.upperOpen)) return false;
  }
  return true;
}

/** @param {number|undefined|null} limit @returns {number} how many records to return at most */
function maxRecords(limit) {
  if (limit == null) return Infinity;
  return limit > 0 ? Math.floor(limit) : 0;
}

/**
 * Walk a store or index with a cursor and collect the records inside `bounds`, in key order (descending
 * when `reverse`). The bounds are applied here rather than by an IDBKeyRange, so the module needs nothing
 * beyond the factory it was handed: the cursor jumps to the near end of the range and stops at the far end.
 * @param {IDBObjectStore | IDBIndex} source
 * @param {Readonly<KeyBounds>} bounds
 * @param {boolean} reverse
 * @param {number} max
 * @param {any[]} records  filled as the cursor advances
 */
function collect(source, bounds, reverse, max, records) {
  if (max <= 0) return;
  const near = reverse ? bounds.upper : bounds.lower;   // where the range begins in walking order
  /** @param {unknown} key @returns {number} negative while the cursor has not reached `near` yet */
  const fromNear = (key) => (reverse ? compareKeys(near, key) : compareKeys(key, near));
  const request = source.openCursor(null, reverse ? 'prev' : 'next');
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const position = near === undefined ? 1 : fromNear(cursor.key);
    if (position < 0) {
      cursor.continue(near);                        // before the range: jump to where it starts
    } else if (within(cursor.key, bounds)) {
      records.push(cursor.value);
      if (records.length < max) cursor.continue();
    } else if (position === 0) {
      cursor.continue();                            // on a near bound that is excluded: step past it
    }                                               // otherwise past the far end: done
  };
}

// ---------------------------------------------------------------------------------------------
// The handle
// ---------------------------------------------------------------------------------------------

/**
 * What openDb() resolves to, and what MemoryDb is. Store and index names are those of MIGRATIONS.
 * @typedef {Object} Db
 * @property {boolean} persistent
 *   false when records live in memory only and go when the page does
 * @property {(store: string, value: any) => Promise<IDBValidKey>} put
 *   insert or replace one record (its key is read from the store's key path); resolves with the key
 * @property {(store: string, values: Iterable<any>) => Promise<IDBValidKey[]>} putMany
 *   put them all or none: one item without a key, or one that cannot be stored, rejects the whole batch
 * @property {(store: string, key: IDBValidKey) => Promise<any>} get
 *   the record, or undefined
 * @property {(store: string, key: IDBValidKey) => Promise<void>} delete
 *   resolves whether or not the record existed
 * @property {(store: string, keys: Iterable<IDBValidKey>) => Promise<void>} deleteMany
 *   delete them all or none
 * @property {(store: string, options?: AllOptions) => Promise<any[]>} all
 *   records in key order: by primary key, or by `index` key and then primary key
 * @property {(store: string) => Promise<number>} count
 * @property {(store: string) => Promise<void>} clear
 * @property {(type: DbEventType, fn: (payload: any) => void) => () => void} on
 *   subscribe to a DbEventType; returns the unsubscribe function
 * @property {() => void} close
 *   calls already made still finish; later ones reject with code 'closed'
 *
 * @typedef {'versionchange'|'close'} DbEventType
 *   versionchange  { oldVersion: number, newVersion: number|null }  Another tab — usually a newer build of the
 *                  app — needs to upgrade the database (or delete it: newVersion null). The handle has already
 *                  closed itself so that tab is not kept waiting; this one should ask for a reload.
 *   close          The browser closed the database under us (site data cleared, storage failure).
 *
 * @typedef {Object} OpenOptions
 * @property {ReadonlyArray<Migration>} [migrations]
 *   the schema history to open with (default MIGRATIONS) — how tests exercise a future upgrade
 * @property {number} [timeoutMs]
 *   how long to wait for the browser (default OPEN_TIMEOUT_MS; Infinity: for as long as it takes)
 * @property {(versions: {oldVersion: number, newVersion: number|null}) => void} [onBlocked]
 *   called when the upgrade has to wait because another tab keeps the old version open and is not letting go;
 *   openDb() keeps waiting (up to timeoutMs) — the moment to ask the user to close the app's other tabs
 */

/** The platform's IndexedDB; undefined when there is none or when merely reading it is forbidden (sandboxed frames). */
function ambientIndexedDb() {
  try {
    return globalThis.indexedDB;
  } catch {
    return undefined;
  }
}

/**
 * Open (creating or upgrading as needed) the app's database.
 *
 * Rejects with a DbError whose code is 'unavailable' whenever there is no usable database — no IndexedDB,
 * the browser refusing (private mode, disabled storage), another tab blocking the upgrade, no answer in
 * time — so the caller can always fall back: `openDb().catch(() => new MemoryDb())`.
 * @param {string} [name]
 * @param {IDBFactory} [indexedDBImpl]
 * @param {OpenOptions} [options]
 * @returns {Promise<Db>}
 */
export async function openDb(name = DB_NAME, indexedDBImpl = ambientIndexedDb(), options = {}) {
  if (typeof indexedDBImpl?.open !== 'function') throw unavailable('missing');
  return new IndexedDb(await connect(indexedDBImpl, name, options));
}

/** The longest delay a timer can hold (about 25 days); anything above it would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * @param {IDBFactory} factory @param {string} name @param {OpenOptions} options
 * @returns {Promise<IDBDatabase>} rejects with DbError 'unavailable' only
 */
function connect(factory, name, { migrations = MIGRATIONS, timeoutMs = OPEN_TIMEOUT_MS, onBlocked }) {
  return new Promise((resolve, reject) => {
    /** @type {IDBOpenDBRequest} */
    let request;
    try {
      request = factory.open(name, migrations.length);
    } catch (err) {   // storage is forbidden for this origin or frame
      reject(unavailable('failed', err));
      return;
    }

    let wanted = true;   // false once the caller has been told there is no database
    let blocked = false;
    let upgradeError = null;
    const patience = timeoutMs >= 0 ? Math.min(timeoutMs, MAX_TIMER_MS) : OPEN_TIMEOUT_MS;
    const timer = setTimeout(() => {
      wanted = false;
      reject(unavailable(blocked ? 'blocked' : 'timeout'));
    }, patience);

    request.onupgradeneeded = (event) => {
      try {
        upgrade(request.result, request.transaction, event.oldVersion, migrations);
      } catch (err) {
        upgradeError = err;
        request.transaction.abort();   // the open now fails, and the database stays as it was
      }
    };
    // Another connection holds an older version and has not let go: all we can do is wait for it, or for the timeout.
    request.onblocked = (event) => {
      blocked = true;
      if (wanted) onBlocked?.({ oldVersion: event.oldVersion, newVersion: event.newVersion });
    };
    request.onerror = (event) => {
      event.preventDefault();   // reported through the rejection; keep it out of window.onerror
      clearTimeout(timer);
      const cause = upgradeError ?? request.error;
      reject(unavailable(cause?.name === 'VersionError' ? 'newer' : 'failed', cause));
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      if (wanted) resolve(request.result);
      else request.result.close();   // too late: the caller has moved on, so do not keep the database open
    };
  });
}

/**
 * The IndexedDB-backed handle.
 * @implements {Db}
 */
class IndexedDb {
  /** @param {IDBDatabase} idb */
  constructor(idb) {
    this.persistent = true;
    /** @type {IDBDatabase|null}  null once closed */
    this._idb = idb;
    this._events = new Emitter();
    idb.onversionchange = (event) => {
      this.close();   // first: the other tab's upgrade waits on this
      this._events.emit('versionchange', { oldVersion: event.oldVersion, newVersion: event.newVersion });
    };
    idb.onclose = () => {
      this._idb = null;
      this._events.emit('close');
    };
  }

  /**
   * One transaction on one store. `work` issues its requests synchronously and may return a function that
   * reads their results. The promise settles when the transaction has committed or rolled back — not when
   * a request succeeds — so a resolved write has really happened and a rejected batch has left nothing behind.
   * @template T
   * @param {string} what  the call, for error messages
   * @param {string} store
   * @param {IDBTransactionMode} mode
   * @param {(objectStore: IDBObjectStore) => (void | (() => T))} work
   * @returns {Promise<T>}
   */
  _run(what, store, mode, work) {
    return new Promise((resolve, reject) => {
      const fail = (err) => reject(toDbError(err, what));
      if (!this._idb) {
        fail(new DbError('closed', `${what}: the database is closed`));
        return;
      }
      /** @type {IDBTransaction} */
      let tx;
      try {
        tx = this._idb.transaction(store, mode);
      } catch (err) {   // unknown store, or a connection the browser has already closed
        fail(err);
        return;
      }
      let readResult;
      let thrown = null;
      tx.oncomplete = () => resolve(typeof readResult === 'function' ? readResult() : undefined);
      tx.onabort = () => fail(thrown ?? tx.error ?? new DbError('failed', `${what}: transaction aborted`));
      try {
        readResult = work(tx.objectStore(store));
      } catch (err) {   // a bad key or value: undo whatever this call had already queued
        thrown = err;
        tx.abort();
      }
    });
  }

  /** @param {string} store @param {any} value @returns {Promise<IDBValidKey>} */
  put(store, value) {
    return this._run(`put(${store})`, store, 'readwrite', (objectStore) => {
      const request = objectStore.put(value);
      return () => request.result;
    });
  }

  /** @param {string} store @param {Iterable<any>} values @returns {Promise<IDBValidKey[]>} */
  putMany(store, values) {
    const what = `put(${store})`;
    return this._run(what, store, 'readwrite', (objectStore) => {
      const requests = listOf(values, what).map((value) => objectStore.put(value));
      return () => requests.map((request) => request.result);
    });
  }

  /** @param {string} store @param {IDBValidKey} key @returns {Promise<any>} */
  get(store, key) {
    const what = `get(${store})`;
    return this._run(what, store, 'readonly', (objectStore) => {
      const request = objectStore.get(checkedKey(key, what));
      return () => request.result;
    });
  }

  /** @param {string} store @param {IDBValidKey} key @returns {Promise<void>} */
  delete(store, key) {
    return this.deleteMany(store, [key]);
  }

  /** @param {string} store @param {Iterable<IDBValidKey>} keys @returns {Promise<void>} */
  deleteMany(store, keys) {
    const what = `delete(${store})`;
    return this._run(what, store, 'readwrite', (objectStore) => {
      for (const key of listOf(keys, what)) objectStore.delete(checkedKey(key, what));
    });
  }

  /** @param {string} store @param {AllOptions} [options] @returns {Promise<any[]>} */
  all(store, options = {}) {
    return this._run(`all(${store})`, store, 'readonly', (objectStore) => {
      const source = options.index === undefined ? objectStore : objectStore.index(options.index);
      const records = [];
      collect(source, boundsOf(options.query), Boolean(options.reverse), maxRecords(options.limit), records);
      return () => records;
    });
  }

  /** @param {string} store @returns {Promise<number>} */
  count(store) {
    return this._run(`count(${store})`, store, 'readonly', (objectStore) => {
      const request = objectStore.count();
      return () => request.result;
    });
  }

  /** @param {string} store @returns {Promise<void>} */
  clear(store) {
    return this._run(`clear(${store})`, store, 'readwrite', (objectStore) => {
      objectStore.clear();
    });
  }

  /** @param {DbEventType} type @param {(payload: any) => void} fn @returns {() => void} unsubscribe */
  on(type, fn) {
    return this._events.on(type, fn);
  }

  close() {
    if (!this._idb) return;
    this._idb.close();
    this._idb = null;
  }
}

// ---------------------------------------------------------------------------------------------
// MemoryDb
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{key: IDBValidKey, value: any}} MemoryRow
 * @typedef {{keyPath: string, indexes: Map<string, KeyPath>, rows: Map<string, MemoryRow>}} MemoryStore   rows by keyToken
 */

/**
 * Run a synchronous body now, and report its outcome the way IndexedDB would: through a promise, with
 * failures as DbError. Running it at once is what keeps back-to-back calls in order.
 * @template T
 * @param {string} what
 * @param {() => T} body
 * @returns {Promise<T>}
 */
function settle(what, body) {
  try {
    return Promise.resolve(body());
  } catch (err) {
    return Promise.reject(toDbError(err, what));
  }
}

/**
 * The record as it will be stored: a snapshot of the value with the key its store's key path yields.
 * @param {MemoryStore} store @param {any} value @param {string} what
 * @returns {MemoryRow}
 */
function toRow(store, value, what) {
  const snapshot = structuredClone(value);   // throws DataCloneError for what cannot be stored
  const key = valueAt(snapshot, store.keyPath);
  if (!isValidKey(key)) throw new DbError('invalid', `${what}: the value has no valid key at "${store.keyPath}"`);
  return { key, value: snapshot };
}

/**
 * The Db interface over Maps, for when IndexedDB is unavailable (private browsing, blocked storage) and for
 * unit tests. Same keys, same ordering, same cloning, same all-or-nothing writes, same error codes — only
 * nothing outlives the page, and it never emits events.
 * @implements {Db}
 */
export class MemoryDb {
  /** @param {ReadonlyArray<Migration>} [migrations]  the schema to offer (default: the app's) */
  constructor(migrations = MIGRATIONS) {
    this.persistent = false;
    /** @type {Map<string, MemoryStore>|null}  null once closed */
    this._stores = new Map();
    for (const [name, spec] of currentSchema(migrations)) this._stores.set(name, { ...spec, rows: new Map() });
  }

  /** @param {string} name @param {string} what @returns {MemoryStore} */
  _store(name, what) {
    if (!this._stores) throw new DbError('closed', `${what}: the database is closed`);
    const store = this._stores.get(name);
    if (!store) throw new DbError('not-found', `${what}: no such store`);
    return store;
  }

  /** @param {string} store @param {any} value @returns {Promise<IDBValidKey>} */
  put(store, value) {
    return this.putMany(store, [value]).then(([key]) => key);
  }

  /** @param {string} store @param {Iterable<any>} values @returns {Promise<IDBValidKey[]>} */
  putMany(store, values) {
    const what = `put(${store})`;
    return settle(what, () => {
      const target = this._store(store, what);
      const rows = listOf(values, what).map((value) => toRow(target, value, what));   // all of them, before any is written
      for (const row of rows) target.rows.set(keyToken(row.key), row);
      return rows.map((row) => keyCopy(row.key));
    });
  }

  /** @param {string} store @param {IDBValidKey} key @returns {Promise<any>} */
  get(store, key) {
    const what = `get(${store})`;
    return settle(what, () => {
      const row = this._store(store, what).rows.get(keyToken(checkedKey(key, what)));
      return row && structuredClone(row.value);
    });
  }

  /** @param {string} store @param {IDBValidKey} key @returns {Promise<void>} */
  delete(store, key) {
    return this.deleteMany(store, [key]);
  }

  /** @param {string} store @param {Iterable<IDBValidKey>} keys @returns {Promise<void>} */
  deleteMany(store, keys) {
    const what = `delete(${store})`;
    return settle(what, () => {
      const target = this._store(store, what);
      const tokens = listOf(keys, what).map((key) => keyToken(checkedKey(key, what)));   // all of them, before any is deleted
      for (const token of tokens) target.rows.delete(token);
    });
  }

  /** @param {string} store @param {AllOptions} [options] @returns {Promise<any[]>} */
  all(store, options = {}) {
    const what = `all(${store})`;
    return settle(what, () => {
      const target = this._store(store, what);
      const indexPath = options.index === undefined ? null : target.indexes.get(options.index);
      if (indexPath === undefined) throw new DbError('not-found', `${what}: no such index`);
      const bounds = boundsOf(options.query);

      const matches = [];
      for (const row of target.rows.values()) {
        const key = indexPath === null ? row.key : valueAt(row.value, indexPath);
        if (isValidKey(key) && within(key, bounds)) matches.push({ key, row });
      }
      matches.sort((a, b) => compareKeys(a.key, b.key) || compareKeys(a.row.key, b.row.key));
      if (options.reverse) matches.reverse();
      return matches.slice(0, maxRecords(options.limit)).map(({ row }) => structuredClone(row.value));
    });
  }

  /** @param {string} store @returns {Promise<number>} */
  count(store) {
    const what = `count(${store})`;
    return settle(what, () => this._store(store, what).rows.size);
  }

  /** @param {string} store @returns {Promise<void>} */
  clear(store) {
    const what = `clear(${store})`;
    return settle(what, () => this._store(store, what).rows.clear());
  }

  /**
   * Nothing ever closes a MemoryDb from outside, so these subscriptions never fire.
   * @param {DbEventType} _type @param {(payload: any) => void} _fn @returns {() => void} unsubscribe
   */
  on(_type, _fn) {
    return () => {};
  }

  close() {
    this._stores = null;
  }
}

// ---------------------------------------------------------------------------------------------
// Translation-memory storage
// ---------------------------------------------------------------------------------------------

/**
 * The storage interface of l10n/tm.js (TranslationMemory), over the 'tm' store.
 * @typedef {Object} TmStorage
 * @property {(key: string) => Promise<any>} get                    the entry, or undefined
 * @property {(key: string, value: Object) => Promise<void>} put
 * @property {(key: string) => Promise<void>} delete
 * @property {() => Promise<any[]>} all                             every entry, in key order
 * @property {() => Promise<void>} clear
 * @property {(entries: Iterable<Object>) => Promise<void>} putMany
 *   beyond what TranslationMemory requires: many entries, each under its own `key`, in one transaction —
 *   all or none, and several times faster than one put() per entry when importing thousands
 */

/**
 * Keep a TranslationMemory in the database. Entries are stored as they are, with `key` written into the
 * record (that is the store's primary key); entries that carry a `pair` ('en|hi') can be read by language
 * pair through the 'pair' index.
 * @param {Db} db
 * @returns {TmStorage}
 */
export function tmStorage(db) {
  const STORE = 'tm';
  return {
    get: (key) => db.get(STORE, key),
    put(key, value) {
      if (value === null || typeof value !== 'object') {
        return Promise.reject(new DbError('invalid', `put(${STORE}): a translation-memory entry must be an object`));
      }
      return db.put(STORE, { ...value, key }).then(() => undefined);
    },
    putMany: (entries) => db.putMany(STORE, entries).then(() => undefined),
    delete: (key) => db.delete(STORE, key),
    all: () => db.all(STORE),
    clear: () => db.clear(STORE),
  };
}
