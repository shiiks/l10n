/**
 * core/db.js — the persistence contract.
 *
 * The same suite runs against both backends (IndexedDB through fake-indexeddb, and MemoryDb): the rest of
 * the app must not be able to tell them apart. What only IndexedDB can do — outlive a handle, upgrade,
 * be unavailable, be taken over by another tab — is covered separately below.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBCursor, IDBFactory, IDBKeyRange, forceCloseDatabase } from 'fake-indexeddb';

import {
  DB_NAME, DB_VERSION, DbError, MIGRATIONS, MemoryDb, openDb, range, tmStorage,
} from '../../web/js/core/db.js';

// ---------------------------------------------------------------------------------------------
// Helpers and fixtures
// ---------------------------------------------------------------------------------------------

/** Each backend opens a fresh, empty database with the given schema history (default: the app's). */
const BACKENDS = {
  IndexedDB: (migrations) => openDb('contract', new IDBFactory(), { migrations }),
  MemoryDb: async (migrations) => new MemoryDb(migrations),
};

/** @param {Promise<unknown>} promise @param {string} code @param {string} [reason] */
async function rejectsWith(promise, code, reason) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof DbError, `expected a DbError, got ${err}`);
    assert.ok(err instanceof Error);
    assert.equal(err.code, code);
    if (reason !== undefined) assert.equal(err.reason, reason);
    return true;
  });
}

/** Await a raw IndexedDB request. */
const settled = (request) => new Promise((resolve, reject) => {
  request.addEventListener('success', () => resolve(request.result));
  request.addEventListener('error', () => reject(request.error));
});

/** A factory that remembers the connections it hands out, the way only the browser could reach them. */
function spyFactory() {
  const factory = new IDBFactory();
  const connections = [];
  const open = factory.open.bind(factory);
  factory.open = (...args) => {
    const request = open(...args);
    request.addEventListener('success', () => connections.push(request.result));
    return request;
  };
  return { factory, connections };
}

/**
 * Close these however the test ends. A connection left open by a failed assertion would keep a blocked
 * open or delete request — and with it the whole test run — waiting.
 * @param {import('node:test').TestContext} t @param {...{close(): void}} handles
 */
const closeAfter = (t, ...handles) => t.after(() => handles.forEach((handle) => handle.close()));

const ids = (records) => records.map((record) => record.id);
const keys = (records) => records.map((record) => record.key);

/** Text the app really stores: several scripts, both directions, digits that are not ASCII, and sequences that must not be "tidied". */
const TEXT = {
  hindi: 'कृपया धीरे बोलिए, दाम ₹१,२५,००० है',
  bengali: 'আপনার সাথে দেখা হয়ে ভালো লাগলো',
  tamil: 'உங்களை சந்தித்ததில் மகிழ்ச்சி',
  arabic: 'السعر ٣٫٥ دولار — شكراً جزيلاً',
  hebrew: 'שלום עולם (v2.0) \u200F— תודה',
  urdu: 'آپ سے مل کر خوشی ہوئی',
  bidi: 'He said "مرحبا بالعالم" at 3 PM',
  chinese: '你好，世界',
  japanese: 'こんにちは、世界',
  thai: 'สวัสดีชาวโลก',
  emoji: '👩🏽‍💻 🇮🇳 👨‍👩‍👧‍👦',
  astral: '𠮷野家 𝒜',
  decomposed: 'e\u0301 क\u093C',   // é and क़ as base + combining mark: storage must not compose them
};

/** @param {string} sessionId @param {number} seq @param {string} id @param {Record<string, any>} [extra] */
const segment = (sessionId, seq, id, extra = {}) => ({
  id,
  sessionId,
  seq,
  side: seq % 2 ? 'a' : 'b',
  t0: seq * 1000,
  t1: seq * 1000 + 800,
  source: { lang: 'hi', text: TEXT.hindi, final: true },
  target: { lang: 'ar', text: TEXT.arabic, final: true, roman: 'kripaya dhire boliye' },
  adaptations: [],
  terms: null,
  tm: null,
  verify: null,
  notes: [{ type: 'idiom', text: TEXT.urdu }],
  ms: { stt: 120, mt: 80 },
  ...extra,
});

/** One representative record per store, with the property its key lives in. */
const SAMPLES = {
  sessions: { keyProp: 'id', record: { id: 'ses-1', startedAt: 1_800_000_000_000, kind: 'converse', title: TEXT.hebrew, a: { lang: 'he' }, b: { lang: 'hi' } } },
  segments: { keyProp: 'id', record: segment('ses-1', 1, 'seg-1') },
  phrases: { keyProp: 'id', record: { id: 'phr-1', createdAt: 1_800_000_000_500, source: TEXT.chinese, target: TEXT.tamil, srcLang: 'zh-Hans', tgtLang: 'ta' } },
  terms: { keyProp: 'id', record: { id: 'trm-1', source: 'Raspberry Pi', target: null, note: TEXT.bengali } },
  tm: { keyProp: 'key', record: { key: `ar|hi|${TEXT.arabic}`, pair: 'ar|hi', source: TEXT.arabic, target: TEXT.hindi, uses: 3 } },
  kv: { keyProp: 'key', record: { key: 'rates', value: { base: 'USD', date: '2027-01-02', rates: { INR: 83.1 } } } },
};

// ---------------------------------------------------------------------------------------------
// The contract, on every backend
// ---------------------------------------------------------------------------------------------

for (const [backend, open] of Object.entries(BACKENDS)) {
  /** @param {import('node:test').TestContext} t @param {any} [migrations] */
  const fresh = async (t, migrations) => {
    const db = await open(migrations);
    t.after(() => db.close());
    return db;
  };

  describe(`Db contract · ${backend}`, () => {
    describe('records', () => {
      for (const [store, { keyProp, record }] of Object.entries(SAMPLES)) {
        test(`${store}: put, get, replace, count and delete`, async (t) => {
          const db = await fresh(t);
          const key = record[keyProp];

          assert.equal(await db.get(store, key), undefined);
          assert.equal(await db.count(store), 0);

          assert.equal(await db.put(store, record), key, 'put resolves with the key');
          assert.deepEqual(await db.get(store, key), record);
          assert.equal(await db.count(store), 1);

          const edited = { ...record, edited: TEXT.thai };
          await db.put(store, edited);
          assert.deepEqual(await db.get(store, key), edited);
          assert.equal(await db.count(store), 1, 'same key replaces, it does not add');

          await db.delete(store, key);
          assert.equal(await db.get(store, key), undefined);
          assert.equal(await db.count(store), 0);
          await db.delete(store, key);   // deleting what is not there is not an error
        });
      }

      test('text comes back exactly as stored, in every script and direction', async (t) => {
        const db = await fresh(t);
        const stored = Object.entries(TEXT).map(([name, text], i) => segment('ses-text', i, `seg-${name}`, {
          source: { lang: 'und', text, final: true },
          target: { lang: 'und', text: [...text].reverse().join(''), final: true },
        }));
        await db.putMany('segments', stored);

        for (const original of stored) {
          assert.deepEqual(await db.get('segments', original.id), original);
        }
        const decomposed = await db.get('segments', 'seg-decomposed');
        assert.notEqual(TEXT.decomposed, TEXT.decomposed.normalize('NFC'), 'the fixture really is decomposed');
        assert.equal(decomposed.source.text, TEXT.decomposed, 'no normalisation on the way in or out');
      });

      test('non-Latin and right-to-left strings work as keys, and differently-encoded look-alikes stay distinct', async (t) => {
        const db = await fresh(t);
        const composed = '\u00E9';        // é as one code point
        const combining = 'e\u0301';      // é as e + combining acute
        await db.putMany('kv', [
          { key: TEXT.arabic, value: 'ar' },
          { key: TEXT.hindi, value: 'hi' },
          { key: TEXT.emoji, value: 'emoji' },
          { key: composed, value: 'composed' },
          { key: combining, value: 'combining' },
          { key: '\uD800', value: 'a lone surrogate is still a key' },
        ]);

        assert.equal((await db.get('kv', TEXT.arabic)).value, 'ar');
        assert.equal((await db.get('kv', TEXT.hindi)).value, 'hi');
        assert.equal((await db.get('kv', TEXT.emoji)).value, 'emoji');
        assert.equal((await db.get('kv', composed)).value, 'composed');
        assert.equal((await db.get('kv', combining)).value, 'combining');
        assert.equal((await db.get('kv', '\uD800')).value, 'a lone surrogate is still a key');
        assert.equal(await db.count('kv'), 6);
      });

      test('values keep their types: dates, nested data, typed arrays, undefined and null', async (t) => {
        const db = await fresh(t);
        const record = {
          key: 'typed',
          value: {
            when: new Date('2027-01-02T03:04:05.678Z'),
            nested: { list: [1, 'two', { three: 3 }], nothing: null, missing: undefined },
            pcm: new Float32Array([0.25, -0.5, 1]),
            tags: new Set(['a', 'b']),
            byLang: new Map([['hi', TEXT.hindi]]),
            big: 2 ** 53,
            negativeZero: -0,
          },
        };
        await db.put('kv', record);
        assert.deepEqual(await db.get('kv', 'typed'), record);
      });

      test('what is stored is a snapshot: later changes to the object do not reach the database', async (t) => {
        const db = await fresh(t);
        const live = segment('ses-1', 1, 'seg-live');
        await db.put('segments', live);

        live.target.text = 'changed after put';
        live.notes.push({ type: 'warning', text: 'added after put' });

        const stored = await db.get('segments', 'seg-live');
        assert.equal(stored.target.text, TEXT.arabic);
        assert.equal(stored.notes.length, 1);
      });

      test('what is read is a private copy: changing it does not change the database', async (t) => {
        const db = await fresh(t);
        await db.put('segments', segment('ses-1', 1, 'seg-copy'));

        const first = await db.get('segments', 'seg-copy');
        first.target.text = 'scribbled on';
        const [listed] = await db.all('segments');
        listed.source.text = 'scribbled on';

        const again = await db.get('segments', 'seg-copy');
        assert.equal(again.target.text, TEXT.arabic);
        assert.equal(again.source.text, TEXT.hindi);
        assert.notEqual(again, first);
      });

      test('clear empties one store and leaves the others alone', async (t) => {
        const db = await fresh(t);
        await db.put('terms', SAMPLES.terms.record);
        await db.put('phrases', SAMPLES.phrases.record);

        await db.clear('terms');

        assert.equal(await db.count('terms'), 0);
        assert.equal(await db.count('phrases'), 1);
      });

      test('calls take effect in the order they were made, even when nothing is awaited in between', async (t) => {
        const db = await fresh(t);
        const pending = [
          db.put('kv', { key: 'draft', value: 1 }),
          db.put('kv', { key: 'draft', value: 2 }),
          db.delete('kv', 'draft'),
          db.put('kv', { key: 'draft', value: 3 }),
          db.get('kv', 'draft'),
          db.put('kv', { key: 'other', value: 'x' }),
          db.count('kv'),
          db.clear('kv'),
          db.count('kv'),
        ];
        const results = await Promise.all(pending);

        assert.deepEqual(results[4], { key: 'draft', value: 3 });
        assert.equal(results[6], 2);
        assert.equal(results[8], 0);
      });
    });

    describe('order', () => {
      test('all() returns records in key order, whatever order they were written in', async (t) => {
        const db = await fresh(t);
        await db.putMany('terms', ['m', 'c', 'x', 'a'].map((id) => ({ id, source: id })));

        assert.deepEqual(ids(await db.all('terms')), ['a', 'c', 'm', 'x']);
        assert.deepEqual(ids(await db.all('terms', { reverse: true })), ['x', 'm', 'c', 'a']);
        assert.deepEqual(ids(await db.all('terms', { limit: 2 })), ['a', 'c']);
        assert.deepEqual(ids(await db.all('terms', { reverse: true, limit: 3 })), ['x', 'm', 'c']);
        assert.deepEqual(await db.all('terms', { limit: 0 }), []);
        assert.deepEqual(await db.all('phrases'), [], 'an empty store gives an empty list');
      });

      test('string keys sort by UTF-16 code unit — the IndexedDB order — not by code point or locale', async (t) => {
        const db = await fresh(t);
        // U+1F600 is written as the units D83D DE00, so it sorts BEFORE U+E000 and U+FF5E although its code point is higher.
        const expected = ['', 'A', 'Z', 'a', 'z', 'é', 'א', 'ب', 'अ', 'あ', '中', '😀', '\uE000', '～'];
        const shuffled = ['中', 'a', '～', 'अ', '', '😀', 'Z', 'é', '\uE000', 'ب', 'z', 'א', 'A', 'あ'];
        await db.putMany('kv', shuffled.map((key) => ({ key })));

        assert.deepEqual(keys(await db.all('kv')), expected);
        assert.deepEqual(keys(await db.all('kv', { reverse: true })), [...expected].reverse());
      });

      test('keys of different types sort number < date < string < binary < array', async (t) => {
        const db = await fresh(t);
        const epoch = new Date(0);
        const pair = [1, 0];
        const expected = [
          -Infinity, -1, 0, 3.5, 1e21, Infinity,
          new Date(-1), epoch, new Date('2027-01-02'),
          '', '10', '9', 'a',
          new Uint8Array([0]), new Uint8Array([0, 0]), new Uint8Array([1]), new Uint8Array([255]),
          [], [-1], [1], pair, [1, 'a'], [2], [new Date(5)], ['a'], [[]], [[1]],
        ];
        const shuffled = expected.map((key, i) => ({ key, i })).sort((a, b) => ((a.i * 7) % 27) - ((b.i * 7) % 27));
        assert.notDeepEqual(shuffled.map(({ key }) => key), expected, 'the fixture really is out of order');
        await db.putMany('kv', shuffled.map(({ key }) => ({ key })));

        assert.deepEqual(keys(await db.all('kv')), expected);
        assert.deepEqual(keys(await db.all('kv', { reverse: true })), [...expected].reverse());
        assert.deepEqual(keys(await db.all('kv', { query: range.bound(epoch, 'a') })), expected.slice(expected.indexOf(epoch), expected.indexOf('a') + 1));
        assert.deepEqual(keys(await db.all('kv', { query: range.lowerBound(pair) })), expected.slice(expected.indexOf(pair)));
        assert.deepEqual(keys(await db.all('kv', { query: range.upperBound(epoch, true), reverse: true, limit: 2 })), [new Date(-1), Infinity]);
      });

      test('keys that IndexedDB treats as equal name the same record', async (t) => {
        const db = await fresh(t);
        await db.put('kv', { key: 0, value: 'zero' });
        await db.put('kv', { key: -0, value: 'negative zero' });
        await db.put('kv', { key: ['s', new Date(5)], value: 'first' });
        await db.put('kv', { key: ['s', new Date(5)], value: 'second' });
        await db.put('kv', { key: new Uint8Array([1, 2]), value: 'bytes' });

        assert.equal(await db.count('kv'), 3);
        assert.equal((await db.get('kv', 0)).value, 'negative zero');
        assert.equal((await db.get('kv', ['s', new Date(5)])).value, 'second');
        assert.equal((await db.get('kv', new Uint8Array([1, 2]).buffer)).value, 'bytes', 'binary keys compare by their bytes');
      });

      test('put resolves with the key as IndexedDB reports it', async (t) => {
        const db = await fresh(t);
        assert.deepEqual(await db.put('kv', { key: ['ses', 7] }), ['ses', 7]);
        assert.deepEqual(await db.put('kv', { key: new Date(99) }), new Date(99));
        assert.deepEqual(await db.put('kv', { key: new Uint8Array([7, 8]) }), new Uint8Array([7, 8]).buffer);
      });
    });

    describe('indexes', () => {
      /** Two interleaved sessions written out of order; ids deliberately disagree with the speaking order. */
      const transcript = [
        segment('s1', 10, 'a'), segment('s10', 1, 'b'), segment('s1', 2, 'z'), segment('s2', 1, 'c'),
        segment('s1', 1, 'm'), segment('s10', 2, 'd'), segment('s1', 3, 'k'),
      ];

      test('segments of one session come back in speaking order', async (t) => {
        const db = await fresh(t);
        await db.putMany('segments', transcript);

        const session = await db.all('segments', { index: 'bySession', query: range.prefix(['s1']) });

        assert.deepEqual(session.map((s) => s.seq), [1, 2, 3, 10], 'numeric order: 10 comes after 3');
        assert.deepEqual(ids(session), ['m', 'z', 'k', 'a']);
        assert.ok(session.every((s) => s.sessionId === 's1'), 'no segment of s10 or s2 leaks in');
      });

      test('a session can be read backwards, in part, or from a given point', async (t) => {
        const db = await fresh(t);
        await db.putMany('segments', transcript);
        const inSession = (options) => db.all('segments', { index: 'bySession', ...options }).then((list) => list.map((s) => s.seq));

        assert.deepEqual(await inSession({ query: range.prefix(['s1']), reverse: true }), [10, 3, 2, 1]);
        assert.deepEqual(await inSession({ query: range.prefix(['s1']), limit: 2 }), [1, 2]);
        assert.deepEqual(await inSession({ query: range.prefix(['s1']), reverse: true, limit: 1 }), [10], 'the latest utterance');
        assert.deepEqual(await inSession({ query: range.bound(['s1', 2], ['s1', 3]) }), [2, 3]);
        assert.deepEqual(await inSession({ query: range.bound(['s1', 2], ['s1', Infinity], true) }), [3, 10], 'everything after seq 2');
        assert.deepEqual(await inSession({ query: ['s1', 3] }), [3], 'a bare compound key is an exact match');
        assert.deepEqual(await inSession({ query: range.prefix(['s3']) }), [], 'an unknown session is empty, not an error');
      });

      test('without a query an index lists every indexed record, grouped and ordered by its key', async (t) => {
        const db = await fresh(t);
        await db.putMany('segments', transcript);

        const listed = await db.all('segments', { index: 'bySession' });

        assert.deepEqual(listed.map((s) => `${s.sessionId}#${s.seq}`), ['s1#1', 's1#2', 's1#3', 's1#10', 's10#1', 's10#2', 's2#1']);
      });

      test('sessions are listed newest first, with a limit', async (t) => {
        const db = await fresh(t);
        const day = 86_400_000;
        const start = Date.UTC(2027, 0, 1);
        await db.putMany('sessions', [
          { id: 'x-oldest', startedAt: start },
          { id: 'a-newest', startedAt: start + 4 * day },
          { id: 'm-middle', startedAt: start + 2 * day },
          { id: 'b-second', startedAt: start + 3 * day },
          { id: 'k-third-oldest', startedAt: start + day },
        ]);

        const recent = await db.all('sessions', { index: 'startedAt', reverse: true, limit: 3 });
        assert.deepEqual(ids(recent), ['a-newest', 'b-second', 'm-middle']);

        const sinceDayTwo = await db.all('sessions', { index: 'startedAt', query: range.lowerBound(start + 2 * day), reverse: true });
        assert.deepEqual(ids(sinceDayTwo), ['a-newest', 'b-second', 'm-middle']);

        const oldestFirst = await db.all('sessions', { index: 'startedAt' });
        assert.deepEqual(ids(oldestFirst), ['x-oldest', 'k-third-oldest', 'm-middle', 'b-second', 'a-newest']);
      });

      test('records that share an index key are ordered by primary key, and reverse is the exact mirror', async (t) => {
        const db = await fresh(t);
        const entries = [
          { key: 'k5', pair: 'en|hi' }, { key: 'k1', pair: 'hi|en' }, { key: 'k3', pair: 'en|hi' },
          { key: 'k4', pair: 'ar|he' }, { key: 'k2', pair: 'en|hi' }, { key: 'k6', pair: 'hi|en' },
        ];
        await db.putMany('tm', entries);

        assert.deepEqual(keys(await db.all('tm', { index: 'pair' })), ['k4', 'k2', 'k3', 'k5', 'k1', 'k6']);
        assert.deepEqual(keys(await db.all('tm', { index: 'pair', reverse: true })), ['k6', 'k1', 'k5', 'k3', 'k2', 'k4']);
        assert.deepEqual(keys(await db.all('tm', { index: 'pair', query: 'en|hi' })), ['k2', 'k3', 'k5']);
        assert.deepEqual(keys(await db.all('tm', { index: 'pair', query: 'en|hi', reverse: true, limit: 2 })), ['k5', 'k3']);
        assert.deepEqual(keys(await db.all('tm', { index: 'pair', query: range.lowerBound('en|hi', true) })), ['k1', 'k6']);
        assert.deepEqual(keys(await db.all('tm', { index: 'pair', query: range.upperBound('en|hi', true), reverse: true })), ['k4']);
      });

      test('a record without a usable index key is stored but not listed by that index', async (t) => {
        const db = await fresh(t);
        await db.putMany('phrases', [
          { id: 'dated', createdAt: 5 },
          { id: 'undated' },
          { id: 'flagged', createdAt: true },          // booleans are not keys
          { id: 'nulled', createdAt: null },
          { id: 'by-date', createdAt: new Date(3) },   // dates are: they sort after every number
        ]);
        await db.put('segments', { id: 'orphan', seq: 4 });   // half a compound key is no key

        assert.equal(await db.count('phrases'), 5);
        assert.deepEqual(ids(await db.all('phrases', { index: 'createdAt' })), ['dated', 'by-date']);
        assert.deepEqual(await db.all('segments', { index: 'bySession' }), []);
        assert.deepEqual(ids(await db.all('segments')), ['orphan']);
      });

      test('an index follows its records through replacement and deletion', async (t) => {
        const db = await fresh(t);
        await db.putMany('segments', [segment('s1', 1, 'a'), segment('s1', 2, 'b')]);
        const inS1 = () => db.all('segments', { index: 'bySession', query: range.prefix(['s1']) }).then(ids);

        await db.put('segments', segment('s2', 1, 'a'));   // same id, now in another session
        assert.deepEqual(await inS1(), ['b']);

        await db.delete('segments', 'b');
        assert.deepEqual(await inS1(), []);
      });
    });

    describe('ranges', () => {
      /** createdAt has gaps and duplicates; one phrase is not indexed at all. */
      const phrases = [
        { id: 'p1', createdAt: 10 }, { id: 'p2', createdAt: 20 }, { id: 'p3', createdAt: 20 }, { id: 'p4', createdAt: 20 },
        { id: 'p5', createdAt: 30 }, { id: 'p6', createdAt: 40 }, { id: 'p7', createdAt: 40 }, { id: 'p8', createdAt: 50 },
        { id: 'p9' },
      ];
      const QUERIES = {
        'no query': undefined,
        'a bare key': 20,
        'a bare key nobody has': 25,
        'only(40)': range.only(40),
        'lowerBound(20)': range.lowerBound(20),
        'lowerBound(20, open)': range.lowerBound(20, true),
        'lowerBound(25)': range.lowerBound(25),
        'upperBound(40)': range.upperBound(40),
        'upperBound(40, open)': range.upperBound(40, true),
        'upperBound(35)': range.upperBound(35),
        'bound(20, 40)': range.bound(20, 40),
        'bound(20, 40, open, closed)': range.bound(20, 40, true, false),
        'bound(20, 40, closed, open)': range.bound(20, 40, false, true),
        'bound(20, 40, open, open)': range.bound(20, 40, true, true),
        'bound(15, 45)': range.bound(15, 45),
        'bound(10, 50)': range.bound(10, 50),
        'below every key': range.upperBound(5),
        'above every key': range.lowerBound(60),
        'the empty range [20, 20)': range.bound(20, 20, false, true),
        'an inverted range': range.bound(40, 20),
        'plain data shaped like a range': { lower: 30 },
      };

      /** The answer worked out the long way, with plain number comparisons. */
      function expectedIds(query, reverse, limit) {
        const bounds = typeof query === 'number' ? { lower: query, upper: query } : (query ?? {});
        const inside = ({ createdAt }) => createdAt !== undefined
          && (bounds.lower === undefined || createdAt > bounds.lower || (createdAt === bounds.lower && !bounds.lowerOpen))
          && (bounds.upper === undefined || createdAt < bounds.upper || (createdAt === bounds.upper && !bounds.upperOpen));
        const ordered = phrases.filter(inside).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, 'en'));
        if (reverse) ordered.reverse();
        return ids(ordered).slice(0, limit ?? Infinity);
      }

      test('every kind of range selects exactly its keys — forwards, backwards and limited', async (t) => {
        const db = await fresh(t);
        await db.putMany('phrases', [...phrases].reverse());

        for (const [name, query] of Object.entries(QUERIES)) {
          for (const reverse of [false, true]) {
            for (const limit of [undefined, 1, 3, 100]) {
              const found = await db.all('phrases', { index: 'createdAt', query, reverse, limit });
              assert.deepEqual(ids(found), expectedIds(query, reverse, limit), `${name}, reverse=${reverse}, limit=${limit}`);
            }
          }
        }
      });

      test('ranges work on primary keys too', async (t) => {
        const db = await fresh(t);
        await db.putMany('terms', ['e', 'b', 'd', 'a', 'c'].map((id) => ({ id })));
        const found = (options) => db.all('terms', options).then(ids);

        assert.deepEqual(await found({ query: 'c' }), ['c']);
        assert.deepEqual(await found({ query: 'bb' }), []);
        assert.deepEqual(await found({ query: range.bound('b', 'd') }), ['b', 'c', 'd']);
        assert.deepEqual(await found({ query: range.bound('b', 'd', true, true) }), ['c']);
        assert.deepEqual(await found({ query: range.lowerBound('c'), reverse: true }), ['e', 'd', 'c']);
        assert.deepEqual(await found({ query: range.upperBound('c', true), reverse: true }), ['b', 'a']);
        assert.deepEqual(await found({ query: range.bound('a', 'z'), reverse: true, limit: 2 }), ['e', 'd']);
        assert.deepEqual(await found({ query: range.lowerBound('bb'), limit: 2 }), ['c', 'd']);
      });

      test('a native IDBKeyRange is accepted wherever a range is', async (t) => {
        const db = await fresh(t);
        await db.putMany('phrases', phrases);
        const found = (query, reverse = false) => db.all('phrases', { index: 'createdAt', query, reverse }).then(ids);

        assert.deepEqual(await found(IDBKeyRange.only(20)), ['p2', 'p3', 'p4']);
        assert.deepEqual(await found(IDBKeyRange.lowerBound(40)), ['p6', 'p7', 'p8']);
        assert.deepEqual(await found(IDBKeyRange.upperBound(20, true)), ['p1']);
        assert.deepEqual(await found(IDBKeyRange.bound(20, 40, true, true)), ['p5']);
        assert.deepEqual(await found(IDBKeyRange.bound(20, 30), true), ['p5', 'p4', 'p3', 'p2']);
      });

      test('prefix() selects a whole group of compound keys and nothing beside it', async (t) => {
        const db = await fresh(t);
        await db.putMany('kv', [
          ['a'], ['a', 1], ['a', 2, 'x'], ['a', 'b'], ['a', new Date(0)], ['aa', 1], ['b', 1], 'a', ['A', 1], [TEXT.arabic, 1], [TEXT.arabic, 2],
        ].map((key) => ({ key })));

        assert.deepEqual(keys(await db.all('kv', { query: range.prefix(['a']) })), [['a'], ['a', 1], ['a', 2, 'x'], ['a', new Date(0)], ['a', 'b']]);
        assert.deepEqual(keys(await db.all('kv', { query: range.prefix(['a', 2]) })), [['a', 2, 'x']]);
        assert.deepEqual(keys(await db.all('kv', { query: range.prefix([TEXT.arabic]), reverse: true })), [[TEXT.arabic, 2], [TEXT.arabic, 1]]);
        assert.deepEqual(keys(await db.all('kv', { query: range.prefix(['zz']) })), []);
      });
    });

    describe('batches', () => {
      test('putMany writes every record and resolves with their keys, in order', async (t) => {
        const db = await fresh(t);
        const batch = [segment('s1', 2, 'seg-b'), segment('s1', 1, 'seg-a'), segment('s1', 3, 'seg-c')];

        assert.deepEqual(await db.putMany('segments', batch), ['seg-b', 'seg-a', 'seg-c']);
        assert.equal(await db.count('segments'), 3);
        assert.deepEqual(await db.putMany('segments', []), [], 'an empty batch is fine');
      });

      test('putMany accepts any iterable, and a later item with the same key wins', async (t) => {
        const db = await fresh(t);
        function* generated() {
          yield { id: 't1', source: 'first' };
          yield { id: 't2', source: TEXT.japanese };
          yield { id: 't1', source: 'last' };
        }
        await db.putMany('terms', generated());

        assert.equal(await db.count('terms'), 2);
        assert.equal((await db.get('terms', 't1')).source, 'last');
      });

      test('putMany is all or nothing: one record without a key aborts the whole batch', async (t) => {
        const db = await fresh(t);
        await db.put('terms', { id: 'kept', source: 'original' });

        const batch = [
          { id: 'new-1', source: 'x' },
          { id: 'kept', source: 'overwritten' },
          { source: 'no id' },
          { id: 'new-2', source: 'y' },
        ];
        await rejectsWith(db.putMany('terms', batch), 'invalid');

        assert.deepEqual(await db.all('terms'), [{ id: 'kept', source: 'original' }], 'nothing added, nothing overwritten');
      });

      test('putMany is all or nothing when a record cannot be stored', async (t) => {
        const db = await fresh(t);
        const batch = [{ id: 'fine' }, { id: 'callback', run() {} }, { id: 'also-fine' }];

        await rejectsWith(db.putMany('terms', batch), 'invalid');
        await rejectsWith(db.put('terms', { id: 'alone', run: () => {} }), 'invalid');

        assert.equal(await db.count('terms'), 0);
      });

      test('a failed batch does not disturb the calls around it', async (t) => {
        const db = await fresh(t);
        const before = db.put('terms', { id: 'before' });
        const failing = db.putMany('terms', [{ id: 'lost' }, { nope: true }]);
        const after = db.put('terms', { id: 'after' });

        await rejectsWith(failing, 'invalid');
        await Promise.all([before, after]);
        assert.deepEqual(ids(await db.all('terms')), ['after', 'before']);
      });

      test('deleteMany removes the keys it is given and ignores the ones that are not there', async (t) => {
        const db = await fresh(t);
        await db.putMany('segments', [segment('s1', 1, 'a'), segment('s1', 2, 'b'), segment('s1', 3, 'c')]);

        await db.deleteMany('segments', new Set(['a', 'c', 'never-existed']));

        assert.deepEqual(ids(await db.all('segments')), ['b']);
        await db.deleteMany('segments', []);
        assert.equal(await db.count('segments'), 1);
      });

      test('deleteMany is all or nothing: one invalid key and nothing is deleted', async (t) => {
        const db = await fresh(t);
        await db.putMany('terms', [{ id: 'a' }, { id: 'b' }]);

        await rejectsWith(db.deleteMany('terms', ['a', undefined, 'b']), 'invalid');

        assert.equal(await db.count('terms'), 2);
      });
    });

    describe('misuse is reported, never thrown', () => {
      test('an unknown store or index rejects with not-found', async (t) => {
        const db = await fresh(t);
        await rejectsWith(db.put('nowhere', { id: 1 }), 'not-found');
        await rejectsWith(db.putMany('nowhere', [{ id: 1 }]), 'not-found');
        await rejectsWith(db.get('nowhere', 1), 'not-found');
        await rejectsWith(db.delete('nowhere', 1), 'not-found');
        await rejectsWith(db.deleteMany('nowhere', [1]), 'not-found');
        await rejectsWith(db.all('nowhere'), 'not-found');
        await rejectsWith(db.count('nowhere'), 'not-found');
        await rejectsWith(db.clear('nowhere'), 'not-found');
        await rejectsWith(db.all('segments', { index: 'byNothing' }), 'not-found');
        await rejectsWith(db.all('terms', { index: 'bySession' }), 'not-found', undefined);
      });

      test('a record whose key is missing or not a key rejects with invalid', async (t) => {
        const db = await fresh(t);
        const unusable = [
          {}, { id: undefined }, { id: null }, { id: true }, { id: NaN }, { id: {} }, { id: new Date(NaN) },
          { id: [1, undefined] }, { id: [1, , 3] }, 'a string', 7, null, undefined,   // eslint-disable-line no-sparse-arrays
        ];
        for (const value of unusable) await rejectsWith(db.put('terms', value), 'invalid');

        const inherited = Object.create({ id: 'from-prototype' });
        await rejectsWith(db.put('terms', inherited), 'invalid');

        const cyclic = [];
        cyclic.push(cyclic);
        await db.put('terms', { id: 'a value may contain itself', loop: cyclic });
        await rejectsWith(db.put('kv', { key: cyclic }), 'invalid');   // a key may not

        assert.equal(await db.count('terms'), 1, 'only the record with a real key was stored');
        assert.equal(await db.count('kv'), 0);
      });

      test('a batch must be a list — and a bare string is not one', async (t) => {
        const db = await fresh(t);
        await db.putMany('terms', [{ id: 's' }, { id: 'seg-1' }]);

        for (const notAList of [undefined, null, 5, 'seg-1', { 0: 's', length: 1 }]) {
          await rejectsWith(db.deleteMany('terms', notAList), 'invalid');
          await rejectsWith(db.putMany('terms', notAList), 'invalid');
        }
        assert.deepEqual(ids(await db.all('terms')), ['s', 'seg-1'], 'deleteMany(store, "seg-1") did not delete the record called "s"');
      });

      test('get and delete take keys only, and say so', async (t) => {
        const db = await fresh(t);
        await db.put('terms', { id: 'a' });
        for (const notAKey of [undefined, null, true, NaN, {}, new Date(NaN), [undefined], range.lowerBound('a'), IDBKeyRange.lowerBound('a')]) {
          await rejectsWith(db.get('terms', notAKey), 'invalid');
          await rejectsWith(db.delete('terms', notAKey), 'invalid');
        }
        assert.equal(await db.count('terms'), 1);
      });

      test('a query that is neither a key nor a range rejects with invalid', async (t) => {
        const db = await fresh(t);
        for (const query of [true, NaN, {}, { lower: undefined, upper: undefined }, { lower: {} }, { upper: NaN }, [undefined], () => 1, Symbol('q')]) {
          await rejectsWith(db.all('terms', { query }), 'invalid');
          await rejectsWith(db.all('segments', { index: 'bySession', query }), 'invalid');
        }
      });

      test('every failure arrives as a rejected promise with a DbError', async (t) => {
        const db = await fresh(t);
        const calls = [
          () => db.put('terms', {}),
          () => db.putMany('terms', null),
          () => db.get('terms'),
          () => db.delete('nowhere', 1),
          () => db.deleteMany('terms', 5),
          () => db.all('terms', { query: {} }),
          () => db.count(undefined),
          () => db.clear(null),
        ];
        for (const call of calls) {
          let promise;
          assert.doesNotThrow(() => { promise = call(); });
          await assert.rejects(promise, (err) => err instanceof DbError && err.name === 'DbError' && typeof err.message === 'string');
        }
      });
    });

    describe('closing', () => {
      test('after close() every call rejects with closed; closing twice is harmless', async (t) => {
        const db = await fresh(t);
        await db.put('terms', { id: 'a' });

        db.close();
        db.close();

        await rejectsWith(db.put('terms', { id: 'b' }), 'closed');
        await rejectsWith(db.putMany('terms', [{ id: 'b' }]), 'closed');
        await rejectsWith(db.get('terms', 'a'), 'closed');
        await rejectsWith(db.delete('terms', 'a'), 'closed');
        await rejectsWith(db.deleteMany('terms', ['a']), 'closed');
        await rejectsWith(db.all('terms'), 'closed');
        await rejectsWith(db.count('terms'), 'closed');
        await rejectsWith(db.clear('terms'), 'closed');
      });

      test('calls made before close() still finish', async (t) => {
        const db = await fresh(t);
        const write = db.put('terms', { id: 'just-in-time' });
        const read = db.get('terms', 'just-in-time');
        db.close();

        assert.equal(await write, 'just-in-time');
        assert.deepEqual(await read, { id: 'just-in-time' });
      });

      test('on() hands back an unsubscribe function', async (t) => {
        const db = await fresh(t);
        const off = db.on('versionchange', () => {});
        assert.equal(typeof off, 'function');
        off();
      });
    });

    describe('tmStorage', () => {
      const entry = (source, target, extra = {}) => ({ pair: 'en|hi', source, target, uses: 1, engine: 'google', ...extra });

      test('implements the tm.js storage interface: get, put, delete, all, clear', async (t) => {
        const storage = tmStorage(await fresh(t));

        assert.equal(await storage.get('en|hi|hello'), undefined);
        assert.deepEqual(await storage.all(), []);

        assert.equal(await storage.put('en|hi|hello', entry('Hello', 'नमस्ते')), undefined);
        await storage.put('en|hi|thanks', entry('Thanks', 'धन्यवाद'));

        assert.deepEqual(await storage.get('en|hi|hello'), { key: 'en|hi|hello', ...entry('Hello', 'नमस्ते') });
        assert.deepEqual((await storage.all()).map((e) => e.target), ['नमस्ते', 'धन्यवाद']);

        await storage.put('en|hi|hello', entry('Hello', 'नमस्कार', { uses: 2 }));
        assert.equal((await storage.get('en|hi|hello')).target, 'नमस्कार', 'put replaces the entry under that key');
        assert.equal((await storage.all()).length, 2);

        assert.equal(await storage.delete('en|hi|thanks'), undefined);
        assert.equal(await storage.get('en|hi|thanks'), undefined);
        await storage.delete('en|hi|thanks');

        assert.equal(await storage.clear(), undefined);
        assert.deepEqual(await storage.all(), []);
      });

      test('the key passed to put decides where the entry lives, and the caller’s object is left alone', async (t) => {
        const storage = tmStorage(await fresh(t));
        const mine = { key: 'stale-key', ...entry('Good morning', 'सुप्रभात') };

        await storage.put('en|hi|good morning', mine);

        assert.equal(await storage.get('stale-key'), undefined);
        assert.equal((await storage.get('en|hi|good morning')).key, 'en|hi|good morning');
        assert.equal(mine.key, 'stale-key');
      });

      test('keys and entries may be in any script or direction', async (t) => {
        const storage = tmStorage(await fresh(t));
        const key = `ar|he|${TEXT.arabic}`;
        await storage.put(key, { pair: 'ar|he', source: TEXT.arabic, target: TEXT.hebrew });
        await storage.put(`ja|th|${TEXT.japanese}`, { pair: 'ja|th', source: TEXT.japanese, target: TEXT.thai });

        assert.deepEqual(await storage.get(key), { key, pair: 'ar|he', source: TEXT.arabic, target: TEXT.hebrew });
        assert.equal((await storage.all()).length, 2);
      });

      test('entries land in the tm store, readable by language pair', async (t) => {
        const db = await fresh(t);
        const storage = tmStorage(db);
        await storage.put('en|hi|one', entry('one', 'एक'));
        await storage.put('hi|en|एक', entry('एक', 'one', { pair: 'hi|en' }));
        await storage.put('en|hi|two', entry('two', 'दो'));
        await storage.put('no-pair', { source: 'x', target: 'y' });

        assert.equal(await db.count('tm'), 4);
        assert.deepEqual((await db.all('tm', { index: 'pair', query: 'en|hi' })).map((e) => e.source), ['one', 'two']);
        assert.equal(await db.count('kv'), 0, 'nothing is written anywhere else');
      });

      test('an entry that is not an object is refused', async (t) => {
        const storage = tmStorage(await fresh(t));
        for (const value of ['just a string', 42, null, undefined]) await rejectsWith(storage.put('k', value), 'invalid');
        assert.deepEqual(await storage.all(), []);
      });

      test('putMany stores many entries under their own keys, all or none', async (t) => {
        const storage = tmStorage(await fresh(t));
        const entries = [
          { key: 'en|hi|one', ...entry('one', 'एक') },
          { key: 'en|ar|one', ...entry('one', 'واحد', { pair: 'en|ar' }) },
          { key: 'en|hi|two', ...entry('two', 'दो') },
        ];

        assert.equal(await storage.putMany(entries), undefined);
        assert.deepEqual((await storage.all()).map((e) => e.target), ['واحد', 'एक', 'दो']);
        assert.deepEqual(await storage.get('en|ar|one'), entries[1]);

        await rejectsWith(storage.putMany([{ key: 'en|hi|three', ...entry('three', 'तीन') }, entry('keyless', 'x')]), 'invalid');
        assert.equal((await storage.all()).length, 3, 'the batch with a keyless entry wrote nothing');
      });

      test('a real TranslationMemory (l10n/tm.js) runs on it', async (t) => {
        const tm = await import('../../web/js/l10n/tm.js').catch(() => null);
        if (!tm?.TranslationMemory) {
          t.skip('l10n/tm.js is not there to try');
          return;
        }
        const db = await fresh(t);
        const memory = new tm.TranslationMemory(tmStorage(db));

        await memory.store('en', 'hi', 'Good morning', 'सुप्रभात', { engine: 'google' });
        await memory.store('ar', 'he', 'صباح الخير', 'בוקר טוב');
        await memory.store('en', 'hi', 'Good morning', 'शुभ प्रभात');

        const found = await memory.lookup('en', 'hi', 'Good morning');
        assert.equal(found.kind, 'exact');
        assert.equal(found.target, 'शुभ प्रभात', 'the latest translation');
        assert.deepEqual(await memory.stats(), { entries: 2, pairs: { 'ar|he': 1, 'en|hi': 1 }, uses: 3 });

        // Nothing lives only in the first memory object: a second one over the same database finds it all.
        const reopened = new tm.TranslationMemory(tmStorage(db));
        assert.equal((await reopened.lookup('ar', 'he', 'صباح الخير')).target, 'בוקר טוב');
        assert.deepEqual((await db.all('tm', { index: 'pair', query: 'ar|he' })).map((e) => e.target), ['בוקר טוב']);

        await reopened.clear();
        assert.equal(await db.count('tm'), 0);
        assert.equal(await memory.lookup('en', 'hi', 'Good morning'), null);
      });
    });

    describe('schema', () => {
      const NEXT = [...MIGRATIONS, { stores: { media: { keyPath: 'id', indexes: { bySession: 'sessionId' } }, segments: { indexes: { bySide: 'side' } } } }];

      test('offers exactly the stores and indexes of the contract', async (t) => {
        const db = await fresh(t);
        const indexes = { sessions: ['startedAt'], segments: ['bySession'], phrases: ['createdAt'], terms: [], tm: ['pair'], kv: [] };

        for (const [store, names] of Object.entries(indexes)) {
          assert.deepEqual(await db.all(store), []);
          for (const index of names) assert.deepEqual(await db.all(store, { index }), []);
        }
      });

      test('a later schema step adds stores and indexes', async (t) => {
        const db = await fresh(t, NEXT);
        await db.put('media', { id: 'clip-1', sessionId: 's1' });
        await db.putMany('segments', [segment('s1', 1, 'odd'), segment('s1', 2, 'even')]);

        assert.deepEqual(ids(await db.all('media', { index: 'bySession', query: 's1' })), ['clip-1']);
        assert.deepEqual(ids(await db.all('segments', { index: 'bySide', query: 'b' })), ['even']);
        assert.deepEqual(ids(await db.all('segments', { index: 'bySession', query: range.prefix(['s1']) })), ['odd', 'even']);
      });

      test('key paths may reach into nested objects — through own properties only', async (t) => {
        const indexes = { byLang: 'meta.lang', byTitleLength: 'title.length', byTagCount: 'tags.size', byLangAndTitle: ['meta.lang', 'title'] };
        const db = await fresh(t, [{ stores: { docs: { keyPath: 'meta.id', indexes } } }]);
        await db.putMany('docs', [
          { meta: { id: 2, lang: 'hi' }, title: TEXT.hindi, tags: new Set(['x']) },
          { meta: { id: 1, lang: 'ar' }, title: 'abc', tags: new Set() },
          { meta: { id: 3 }, title: 'no language' },
        ]);

        assert.deepEqual((await db.all('docs')).map((d) => d.meta.id), [1, 2, 3]);
        assert.deepEqual((await db.all('docs', { index: 'byLang', query: 'hi' })).map((d) => d.meta.id), [2]);
        assert.deepEqual((await db.all('docs', { index: 'byTitleLength' })).map((d) => d.title.length), [3, 'no language'.length, TEXT.hindi.length]);
        assert.deepEqual((await db.all('docs', { index: 'byLangAndTitle' })).map((d) => d.meta.id), [1, 2], 'a compound key needs every part');
        assert.deepEqual(await db.all('docs', { index: 'byTagCount' }), [], 'Set.size is inherited, so it is not a key');
        await rejectsWith(db.put('docs', { meta: {}, title: 'no id' }), 'invalid');
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The two backends agree with each other
// ---------------------------------------------------------------------------------------------

describe('IndexedDB and MemoryDb give the same answers', () => {
  test('to a mixed workload of writes, deletes and queries', async (t) => {
    const idb = await BACKENDS.IndexedDB();
    const memory = await BACKENDS.MemoryDb();
    t.after(() => { idb.close(); memory.close(); });

    // A deterministic pseudo-random workload (Park–Miller generator), identical for both.
    let state = 20270102;
    const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
    const sessions = ['s1', 's10', 's2', TEXT.arabic, TEXT.hindi];
    const texts = Object.values(TEXT);
    const operations = [];
    for (let i = 0; i < 400; i += 1) {
      const id = `seg-${random(60)}`;
      const roll = random(10);
      if (roll < 7) {
        const record = segment(sessions[random(sessions.length)], random(25), id, { source: { lang: 'und', text: texts[random(texts.length)], final: true } });
        operations.push((db) => db.put('segments', record));
      } else if (roll < 9) {
        operations.push((db) => db.delete('segments', id));
      } else {
        const doomed = [id, `seg-${random(60)}`, `seg-${random(60)}`];
        operations.push((db) => db.deleteMany('segments', doomed));
      }
    }
    for (const db of [idb, memory]) await Promise.all(operations.map((operation) => operation(db)));

    const queries = [
      {},
      { reverse: true, limit: 7 },
      { index: 'bySession' },
      { index: 'bySession', reverse: true },
      { index: 'bySession', limit: 5 },
      ...sessions.flatMap((id) => [
        { index: 'bySession', query: range.prefix([id]) },
        { index: 'bySession', query: range.prefix([id]), reverse: true, limit: 3 },
        { index: 'bySession', query: range.bound([id, 5], [id, 15], true, false) },
        { index: 'bySession', query: range.lowerBound([id, 10]), limit: 4 },
        { index: 'bySession', query: range.upperBound([id, 10], true), reverse: true, limit: 4 },
      ]),
      { query: range.bound('seg-2', 'seg-4') },
      { query: range.lowerBound('seg-5', true), reverse: true },
      { query: 'seg-17' },
    ];
    assert.ok((await memory.count('segments')) > 20, 'the workload left something to query');
    assert.equal(await idb.count('segments'), await memory.count('segments'));
    for (const options of queries) {
      assert.deepEqual(await idb.all('segments', options), await memory.all('segments', options), JSON.stringify(options));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// MemoryDb on its own
// ---------------------------------------------------------------------------------------------

describe('MemoryDb', () => {
  test('is ready at once, says it is not persistent, and shares nothing between instances', async () => {
    const first = new MemoryDb();
    const second = new MemoryDb();
    await first.put('kv', { key: 'mine' });

    assert.equal(first.persistent, false);
    assert.equal(await first.count('kv'), 1);
    assert.equal(await second.count('kv'), 0);
  });

  test('refuses a schema whose new store has no key path, like IndexedDB does', () => {
    assert.throws(() => new MemoryDb([{ stores: { broken: { indexes: { byX: 'x' } } } }]), /keyPath/);
  });
});

// ---------------------------------------------------------------------------------------------
// IndexedDB: opening, persistence, upgrades, other tabs
// ---------------------------------------------------------------------------------------------

describe('openDb', { timeout: 10_000 }, () => {
  test('creates the schema of the contract: stores, key paths and indexes', async () => {
    const factory = new IDBFactory();
    (await openDb('app', factory)).close();

    const raw = await settled(factory.open('app'));
    const tx = raw.transaction([...raw.objectStoreNames]);
    const described = Object.fromEntries([...raw.objectStoreNames].map((name) => {
      const store = tx.objectStore(name);
      const indexes = Object.fromEntries([...store.indexNames].map((index) => [index, store.index(index).keyPath]));
      return [name, { keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes }];
    }));
    raw.close();

    assert.equal(DB_VERSION, 1);
    assert.equal(raw.version, DB_VERSION);
    assert.deepEqual(described, {
      kv: { keyPath: 'key', autoIncrement: false, indexes: {} },
      phrases: { keyPath: 'id', autoIncrement: false, indexes: { createdAt: 'createdAt' } },
      segments: { keyPath: 'id', autoIncrement: false, indexes: { bySession: ['sessionId', 'seq'] } },
      sessions: { keyPath: 'id', autoIncrement: false, indexes: { startedAt: 'startedAt' } },
      terms: { keyPath: 'id', autoIncrement: false, indexes: {} },
      tm: { keyPath: 'key', autoIncrement: false, indexes: { pair: 'pair' } },
    });
  });

  test('says it is persistent', async (t) => {
    const db = await openDb('app', new IDBFactory());
    t.after(() => db.close());
    assert.equal(db.persistent, true);
  });

  test('what was written is there again after closing and reopening', async () => {
    const factory = new IDBFactory();
    const first = await openDb('app', factory);
    await first.putMany('segments', [segment('s1', 2, 'b'), segment('s1', 1, 'a')]);
    await first.put('kv', { key: 'greeting', value: TEXT.urdu });
    first.close();

    const second = await openDb('app', factory);
    assert.deepEqual(ids(await second.all('segments', { index: 'bySession', query: range.prefix(['s1']) })), ['a', 'b']);
    assert.deepEqual(await second.get('kv', 'greeting'), { key: 'greeting', value: TEXT.urdu });
    second.close();
  });

  test('reading one session out of many does not walk the whole store', async (t) => {
    const db = await openDb('app', new IDBFactory());
    const transcript = [];
    for (let session = 0; session < 50; session += 1) {
      for (let seq = 0; seq < 10; seq += 1) transcript.push(segment(`ses-${String(session).padStart(2, '0')}`, seq, `seg-${session}-${seq}`));
    }
    await db.putMany('segments', transcript);

    let steps = 0;
    const advance = IDBCursor.prototype.continue;
    IDBCursor.prototype.continue = function counted(...args) { steps += 1; return advance.apply(this, args); };
    t.after(() => { IDBCursor.prototype.continue = advance; db.close(); });

    for (const reverse of [false, true]) {
      for (const session of ['ses-00', 'ses-27', 'ses-49']) {
        steps = 0;
        const found = await db.all('segments', { index: 'bySession', query: range.prefix([session]), reverse });
        assert.equal(found.length, 10);
        assert.ok(steps <= 12, `${session} reverse=${reverse}: ${steps} cursor steps for 10 records out of ${transcript.length}`);
      }
    }
    steps = 0;
    assert.equal((await db.all('segments', { index: 'bySession', reverse: true, limit: 3 })).length, 3);
    assert.ok(steps <= 3, `a limited read stops at its limit (${steps} steps)`);
  });

  test('two handles on one database see each other’s writes; different names and factories are separate', async (t) => {
    const factory = new IDBFactory();
    const [one, two, other, elsewhere] = await Promise.all([
      openDb('app', factory), openDb('app', factory), openDb('other', factory), openDb('app', new IDBFactory()),
    ]);
    t.after(() => [one, two, other, elsewhere].forEach((db) => db.close()));

    await one.put('terms', { id: 'shared' });

    assert.deepEqual(await two.get('terms', 'shared'), { id: 'shared' });
    assert.equal(await other.count('terms'), 0);
    assert.equal(await elsewhere.count('terms'), 0);
  });

  test('defaults to the database "l10n" on the platform’s own IndexedDB', async (t) => {
    const factory = new IDBFactory();
    globalThis.indexedDB = factory;
    t.after(() => { delete globalThis.indexedDB; });

    const db = await openDb();
    await db.put('kv', { key: 'here' });
    db.close();

    assert.equal(DB_NAME, 'l10n');
    assert.deepEqual(await factory.databases(), [{ name: 'l10n', version: DB_VERSION }]);
  });

  describe('when there is no usable database', () => {
    test('no IndexedDB at all: unavailable/missing', async () => {
      assert.equal(globalThis.indexedDB, undefined, 'Node has no IndexedDB of its own');
      await rejectsWith(openDb(), 'unavailable', 'missing');
      await rejectsWith(openDb('app', undefined), 'unavailable', 'missing');
      await rejectsWith(openDb('app', null), 'unavailable', 'missing');
      await rejectsWith(openDb('app', /** @type {any} */ ({})), 'unavailable', 'missing');
    });

    test('a browser that forbids even reading `indexedDB`: unavailable/missing', async (t) => {
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        get() { throw new DOMException('The operation is insecure.', 'SecurityError'); },
      });
      t.after(() => { delete globalThis.indexedDB; });

      await rejectsWith(openDb(), 'unavailable', 'missing');
    });

    test('open() throwing (storage blocked for this frame): unavailable/failed, with the cause', async () => {
      const denied = new DOMException('The operation is insecure.', 'SecurityError');
      const factory = { open() { throw denied; } };

      await assert.rejects(openDb('app', /** @type {any} */ (factory)), (err) => {
        assert.ok(err instanceof DbError);
        assert.equal(err.code, 'unavailable');
        assert.equal(err.reason, 'failed');
        assert.equal(err.cause, denied);
        return true;
      });
    });

    test('open() failing later (private mode, damaged profile): unavailable/failed, with the cause', async () => {
      const refused = new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError');
      let prevented = false;
      const factory = {
        open() {
          const request = { error: null, result: undefined };
          setTimeout(() => {
            request.error = refused;
            request.onerror({ preventDefault() { prevented = true; } });
          }, 1);
          return request;
        },
      };

      await assert.rejects(openDb('app', /** @type {any} */ (factory)), (err) => {
        assert.equal(err.code, 'unavailable');
        assert.equal(err.reason, 'failed');
        assert.equal(err.cause, refused);
        return true;
      });
      assert.ok(prevented, 'the failure is handled, not left to surface as an uncaught error');
    });

    test('a browser that never answers: unavailable/timeout after the time allowed', async () => {
      const factory = { open: () => ({}) };
      const started = Date.now();

      await rejectsWith(openDb('app', /** @type {any} */ (factory), { timeoutMs: 30 }), 'unavailable', 'timeout');

      assert.ok(Date.now() - started >= 25, 'it did wait');
    });

    test('a database written by a newer build: unavailable/newer', async () => {
      const factory = new IDBFactory();
      const future = [...MIGRATIONS, { stores: { media: { keyPath: 'id' } } }];
      (await openDb('app', factory, { migrations: future })).close();

      await assert.rejects(openDb('app', factory), (err) => {
        assert.equal(err.code, 'unavailable');
        assert.equal(err.reason, 'newer');
        assert.equal(err.cause.name, 'VersionError');
        return true;
      });
    });

    test('falling back to MemoryDb is one line', async () => {
      const db = await openDb('app', undefined).catch(() => new MemoryDb());

      await db.put('kv', { key: 'works' });
      assert.equal(db.persistent, false);
      assert.equal(await db.count('kv'), 1);
    });
  });

  describe('upgrades', () => {
    const NEXT = [...MIGRATIONS, { stores: { media: { keyPath: 'id' }, segments: { indexes: { bySide: 'side' } } } }];

    test('a new schema step keeps the data and indexes what was already there', async () => {
      const factory = new IDBFactory();
      const v1 = await openDb('app', factory);
      await v1.putMany('segments', [segment('s1', 1, 'odd'), segment('s1', 2, 'even'), segment('s1', 3, 'odd-too')]);
      await v1.put('kv', { key: 'kept', value: TEXT.bengali });
      await rejectsWith(v1.all('segments', { index: 'bySide' }), 'not-found');
      v1.close();

      const v2 = await openDb('app', factory, { migrations: NEXT });
      assert.deepEqual(ids(await v2.all('segments', { index: 'bySide', query: 'a' })), ['odd', 'odd-too']);
      assert.deepEqual(await v2.get('kv', 'kept'), { key: 'kept', value: TEXT.bengali });
      await v2.put('media', { id: 'clip' });
      assert.equal(await v2.count('media'), 1);
      assert.deepEqual(ids(await v2.all('segments', { index: 'bySession', query: range.prefix(['s1']) })), ['odd', 'even', 'odd-too']);
      v2.close();

      assert.deepEqual(await factory.databases(), [{ name: 'app', version: 2 }]);
    });

    test('several steps at once bring a fresh database to the same place', async () => {
      const factory = new IDBFactory();
      const db = await openDb('app', factory, { migrations: [...NEXT, { stores: { media: { indexes: { byKind: 'kind' } } } }] });

      await db.put('media', { id: 'clip', kind: 'audio' });
      assert.deepEqual(ids(await db.all('media', { index: 'byKind', query: 'audio' })), ['clip']);
      assert.deepEqual(await db.all('segments', { index: 'bySide' }), []);
      db.close();

      assert.deepEqual(await factory.databases(), [{ name: 'app', version: 3 }]);
    });

    test('a step that fails changes nothing: same version, same stores, same data', async () => {
      const factory = new IDBFactory();
      const v1 = await openDb('app', factory);
      await v1.put('terms', { id: 'survivor' });
      v1.close();

      const broken = [...MIGRATIONS, { stores: { created: { keyPath: 'id' }, broken: { indexes: { byX: 'x' } } } }];
      await assert.rejects(openDb('app', factory, { migrations: broken }), (err) => {
        assert.equal(err.code, 'unavailable');
        assert.equal(err.reason, 'failed');
        assert.match(err.cause.message, /keyPath/);
        return true;
      });

      assert.deepEqual(await factory.databases(), [{ name: 'app', version: 1 }]);
      const again = await openDb('app', factory);
      assert.deepEqual(await again.get('terms', 'survivor'), { id: 'survivor' });
      await rejectsWith(again.count('created'), 'not-found');
      again.close();
    });
  });

  describe('other tabs', () => {
    const NEXT = [...MIGRATIONS, { stores: { media: { keyPath: 'id' } } }];

    test('when a newer build upgrades the database, an open handle steps aside and says so', async (t) => {
      const factory = new IDBFactory();
      const old = await openDb('app', factory);
      closeAfter(t, old);
      await old.put('terms', { id: 'before-upgrade' });
      const heard = [];
      old.on('versionchange', (versions) => heard.push(versions));
      let blocked = false;

      const upgraded = await openDb('app', factory, { migrations: NEXT, onBlocked: () => { blocked = true; } });

      assert.deepEqual(heard, [{ oldVersion: 1, newVersion: 2 }]);
      assert.equal(blocked, false, 'the new tab was not kept waiting');
      await rejectsWith(old.get('terms', 'before-upgrade'), 'closed');
      await rejectsWith(old.put('terms', { id: 'too-late' }), 'closed');
      assert.deepEqual(await upgraded.get('terms', 'before-upgrade'), { id: 'before-upgrade' });
      upgraded.close();
    });

    test('writes already under way when the upgrade arrives are not lost', async (t) => {
      const factory = new IDBFactory();
      const old = await openDb('app', factory);
      closeAfter(t, old);
      const closing = new Promise((resolve) => { old.on('versionchange', resolve); });

      const opening = openDb('app', factory, { migrations: NEXT });
      const write = old.putMany('terms', [{ id: 'in-flight-1' }, { id: 'in-flight-2' }]);

      assert.deepEqual(await write, ['in-flight-1', 'in-flight-2']);
      await closing;
      const upgraded = await opening;
      assert.equal(await upgraded.count('terms'), 2);
      upgraded.close();
    });

    test('when the database is deleted elsewhere, the handle closes and reports newVersion null', async (t) => {
      const factory = new IDBFactory();
      const db = await openDb('app', factory);
      closeAfter(t, db);
      const heard = [];
      db.on('versionchange', (versions) => heard.push(versions));

      await settled(factory.deleteDatabase('app'));

      assert.deepEqual(heard, [{ oldVersion: 1, newVersion: null }]);
      await rejectsWith(db.count('terms'), 'closed');
      assert.deepEqual(await factory.databases(), []);
    });

    test('an unsubscribed listener hears nothing', async (t) => {
      const factory = new IDBFactory();
      const db = await openDb('app', factory);
      closeAfter(t, db);
      const heard = [];
      const off = db.on('versionchange', () => heard.push('unsubscribed'));
      db.on('versionchange', () => heard.push('subscribed'));
      off();

      await settled(factory.deleteDatabase('app'));

      assert.deepEqual(heard, ['subscribed']);
    });

    test('when the browser closes the database (site data cleared), the handle reports close and stops working', async () => {
      const { factory, connections } = spyFactory();
      const db = await openDb('app', factory);
      let closes = 0;
      db.on('close', () => { closes += 1; });

      forceCloseDatabase(connections[0]);

      assert.equal(closes, 1);
      await rejectsWith(db.put('terms', { id: 'x' }), 'closed');
      db.close();   // still harmless
    });

    test('a tab that will not let go blocks the upgrade: onBlocked is told, and the open finishes once it does let go', async (t) => {
      const factory = new IDBFactory();
      const stubborn = await settled(factory.open('app', 1));   // an old tab that ignores versionchange
      closeAfter(t, stubborn);
      const told = [];

      const db = await openDb('app', factory, {
        migrations: NEXT,
        timeoutMs: 5_000,
        onBlocked: (versions) => { told.push(versions); stubborn.close(); },
      });

      assert.deepEqual(told, [{ oldVersion: 1, newVersion: 2 }]);
      await db.put('media', { id: 'clip' });
      assert.equal(await db.count('media'), 1);
      db.close();
    });

    for (const timeoutMs of [Infinity, Number.MAX_SAFE_INTEGER]) {
      test(`timeoutMs ${timeoutMs} waits for as long as the other tab takes`, async (t) => {
        const factory = new IDBFactory();
        const stubborn = await settled(factory.open('app', 1));
        closeAfter(t, stubborn);

        const db = await openDb('app', factory, {
          migrations: NEXT,
          timeoutMs,
          onBlocked: () => setTimeout(() => stubborn.close(), 25),
        });

        assert.equal(await db.count('media'), 0);
        db.close();
      });
    }

    test('a tab that never lets go: unavailable/blocked after the time allowed — and no connection is left behind', async (t) => {
      const factory = new IDBFactory();
      const stubborn = await settled(factory.open('app', 1));
      closeAfter(t, stubborn);

      await rejectsWith(openDb('app', factory, { migrations: NEXT, timeoutMs: 30 }), 'unavailable', 'blocked');

      // The abandoned request is still queued in the browser. When the old tab finally goes, the upgrade
      // runs and the connection it produces must be closed again, or it would block everyone after it.
      stubborn.close();
      const deletion = factory.deleteDatabase('app');
      deletion.addEventListener('blocked', () => assert.fail('the late connection was left open'));
      await settled(deletion);
      assert.deepEqual(await factory.databases(), []);
    });

    test('after giving up on a blocked upgrade, a later openDb() gets the upgraded database', async (t) => {
      const factory = new IDBFactory();
      const stubborn = await settled(factory.open('app', 1));
      closeAfter(t, stubborn);
      await rejectsWith(openDb('app', factory, { migrations: NEXT, timeoutMs: 30 }), 'unavailable', 'blocked');
      stubborn.close();

      const db = await openDb('app', factory, { migrations: NEXT });

      await db.put('media', { id: 'clip' });
      assert.deepEqual(await factory.databases(), [{ name: 'app', version: 2 }]);
      db.close();
    });
  });
});
