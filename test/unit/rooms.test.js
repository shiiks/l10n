// Rooms: the protocol (host, guest, codes, validation) over the loopback transport, and the three transports.
//   node --test "test/unit/rooms.test.js"
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import {
  RoomHost, RoomGuest, makeRoomCode, parseRoomCode, roomUrl, readMessage, capCodePoints,
  PROTOCOL_VERSION, LIMITS, ROOM_CODE_ALPHABET,
} from '../../web/js/rooms/protocol.js';
import {
  LoopbackHub, LoopbackTransport, PeerTransport, HubTransport, PEER_ID_PREFIX, MAX_FRAME_CHARS,
  encodeFrame, decodeFrame,
} from '../../web/js/rooms/transports.js';

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

/** Let every queued microtask (loopback deliveries, promise chains) run. */
const settle = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** Manual clock: timers fire only when the test advances time. */
class FakeClock {
  constructor(start = Date.UTC(2027, 0, 2, 9, 0, 0)) {
    this.t = start;
    this.timers = [];
    this.nextId = 1;
    this.now = () => this.t;
    this.setTimeout = (fn, ms) => {
      const id = this.nextId++;
      this.timers.push({ id, at: this.t + Math.max(0, ms || 0), fn });
      return id;
    };
    this.clearTimeout = (id) => { this.timers = this.timers.filter((timer) => timer.id !== id); };
  }

  /** Move time forward, firing due timers in order and letting their consequences settle. */
  async advance(ms) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = due.at;
      due.fn();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

/** Collect every payload of an event. */
function record(emitter, type) {
  const seen = [];
  emitter.on(type, (payload) => seen.push(payload));
  return seen;
}

/** A host with a fake clock on a fresh loopback hub. */
async function openRoom(info = { name: 'Town hall', lang: 'en' }, hostOpts = {}) {
  const hub = new LoopbackHub();
  const clock = new FakeClock();
  const host = new RoomHost(new LoopbackTransport(hub), { clock, ...hostOpts });
  const code = await host.open(info);
  const join = async (lang, opts = {}) => {
    const guest = new RoomGuest(new LoopbackTransport(hub), { clock, ...opts });
    const segs = record(guest, 'seg');
    const states = record(guest, 'state');
    await guest.join(code, { lang });
    await settle();
    return { guest, segs, states };
  };
  /** A bare link to the host, for sending things a real guest never would. */
  const rawGuest = async () => {
    const peer = await new LoopbackTransport(hub).connect(code);
    const inbox = record(peer, 'message');
    return { peer, inbox };
  };
  /** Close the room when a scripted guest is still connected: it will not hang up by itself, so let the grace period pass. */
  const shut = async () => {
    const closing = host.close();
    await clock.advance(1000);
    await closing;
  };
  return { hub, clock, host, code, join, rawGuest, shut };
}

/** A scripted host: accepts links and lets the test decide what to say. */
async function fakeHost(hub, code = 'TEST-ROOM') {
  const transport = new LoopbackTransport(hub);
  const peers = [];
  const inbox = [];
  transport.on('connection', (peer) => {
    peers.push(peer);
    peer.on('message', (message) => inbox.push(message));
  });
  await transport.listen(code);
  return { transport, peers, inbox, code, last: () => peers[peers.length - 1] };
}

const HELLO = { t: 'hello', v: PROTOCOL_VERSION, room: { name: 'Fake', lang: 'en', startedAt: 1 } };

// ---------------------------------------------------------------------------------------------------------------
// Room codes
// ---------------------------------------------------------------------------------------------------------------

describe('room codes', () => {
  test('makeRoomCode gives XXXX-XXXX from the unambiguous alphabet', () => {
    assert.equal(ROOM_CODE_ALPHABET.length, 31);
    for (const banned of '01OIL') assert.ok(!ROOM_CODE_ALPHABET.includes(banned), banned);
    const codes = new Set();
    for (let i = 0; i < 500; i += 1) {
      const code = makeRoomCode();
      assert.match(code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
      codes.add(code);
    }
    assert.equal(codes.size, 500, 'codes do not repeat');
  });

  test('makeRoomCode takes its randomness from the given source and avoids modulo bias', () => {
    // 248..255 would map onto the first eight symbols a second time: they must be skipped, not wrapped.
    const bytes = [255, 250, 248, 0, 30, 31, 61, 247, 1, 2, 3];
    let calls = 0;
    const code = makeRoomCode((buffer) => {
      calls += 1;
      for (let i = 0; i < buffer.length; i += 1) buffer[i] = bytes[i % bytes.length];
      return buffer;
    });
    const expected = [0, 30, 31, 61, 247, 1, 2, 3].map((byte) => ROOM_CODE_ALPHABET[byte % 31]).join('');
    assert.equal(code, `${expected.slice(0, 4)}-${expected.slice(4)}`);
    assert.equal(calls, 1);
  });

  test('parseRoomCode tolerates how people type, paste and scan', () => {
    const canonical = 'K7QF-3MXD';
    const inputs = [
      'K7QF-3MXD', 'k7qf-3mxd', 'K7QF3MXD', ' k7qf 3mxd ', 'k 7 q f 3 m x d', 'K7QF–3MXD', 'K7QF—3MXD', 'k7qf.3mxd',
      'k7qf_3mxd', 'Ｋ７ＱＦ－３ＭＸＤ', 'K7QF\u00A03MXD', '\tK7QF-3MXD\n',
      'https://l10n.example/#/join/K7QF-3MXD', 'https://l10n.example/app/index.html#/join/k7qf3mxd',
      'l10n.example/#/join/K7QF-3MXD?utm=1', 'https://l10n.example/#/join/K7QF%2D3MXD', 'HTTPS://L10N.EXAMPLE/#/JOIN/K7QF-3MXD/',
    ];
    for (const input of inputs) assert.equal(parseRoomCode(input), canonical, JSON.stringify(input));
  });

  test('parseRoomCode rejects what cannot be a code', () => {
    const bad = [
      '', '   ', 'K7QF-3MX', 'K7QF-3MXDD', 'K7QF-3MX0', 'K7QF-3MXO', 'K7QF-3MXI', 'K7QF-3MXL', 'K7QF-3MX1',
      'K7QF-3MXı', 'K7QF-3MXİ', 'कखगघ-चछजझ', 'https://l10n.example/', 'https://l10n.example/#/join/', 'https://l10n.example/#/join/%E0%A4%A',
      null, undefined, 12345678, {},
    ];
    for (const input of bad) assert.equal(parseRoomCode(input), null, JSON.stringify(input));
  });

  test('roomUrl is base + #/join/ + code and parses back', () => {
    assert.equal(roomUrl('K7QF-3MXD', 'https://l10n.example/app/'), 'https://l10n.example/app/#/join/K7QF-3MXD');
    assert.equal(roomUrl('k7qf3mxd', 'https://l10n.example/#/rooms'), 'https://l10n.example/#/join/K7QF-3MXD');
    const code = makeRoomCode();
    assert.equal(parseRoomCode(roomUrl(code, 'https://l10n.example/')), code);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

describe('message validation', () => {
  test('capCodePoints counts code points, not UTF-16 units, and never splits a pair', () => {
    assert.equal(capCodePoints('नमस्ते', 3), 'नमस');
    assert.equal(capCodePoints('😀😀😀', 2), '😀😀');
    assert.equal(capCodePoints('a😀b', 2), 'a😀');
    assert.equal(capCodePoints('مرحبا', 10), 'مرحبا');
    assert.equal(Array.from(capCodePoints('𝒳'.repeat(3000), 2000)).length, 2000);
  });

  test('well-formed messages pass and are normalised', () => {
    const seg = readMessage({ t: 'seg', id: 'g1', seq: 3, lang: 'ur', text: 'آپ کا خیر مقدم ہے', final: true, ts: 5, junk: 'x' }, 'host');
    assert.deepEqual(seg, { kind: 'ok', message: { t: 'seg', id: 'g1', seq: 3, lang: 'ur', text: 'آپ کا خیر مقدم ہے', final: true, ts: 5 } });
    const join = readMessage({ t: 'join', v: 1, lang: 'zh-Hans', name: '  李雷  ' }, 'guest');
    assert.deepEqual(join, { kind: 'ok', message: { t: 'join', v: 1, lang: 'zh-Hans', name: '李雷' } });
    const withTranslation = readMessage({ t: 'seg', id: 's1', seq: 1, lang: 'en', text: 'Welcome.', final: true, ts: 1, tr: { lang: 'ta', text: 'வணக்கம்.' } }, 'host');
    assert.deepEqual(withTranslation.message.tr, { lang: 'ta', text: 'வணக்கம்.' });
  });

  test('segment text is capped at 2000 code points', () => {
    const long = '字'.repeat(2500);
    const astral = '😀'.repeat(2500);
    assert.equal(readMessage({ t: 'seg', id: 'a', seq: 1, text: long, final: true }, 'host').message.text.length, 2000);
    assert.equal(Array.from(readMessage({ t: 'seg', id: 'a', seq: 1, text: astral, final: true }, 'host').message.text).length, LIMITS.textCodePoints);
  });

  test('malformed messages are told apart from unknown ones', () => {
    const malformed = [
      null, undefined, 42, 'join', [], [{ t: 'join' }], {}, { t: 7 },
      { t: 'join' }, { t: 'join', v: 1 }, { t: 'join', v: '1', lang: 'hi' }, { t: 'join', v: 1, lang: 'not a language!' },
      { t: 'join', v: 0, lang: 'hi' }, { t: 'lang' }, { t: 'lang', lang: '' }, { t: 'lang', lang: ['hi'] }, { t: 'pong' }, { t: 'pong', ts: 'now' },
    ];
    for (const raw of malformed) assert.equal(readMessage(raw, 'guest').kind, 'malformed', JSON.stringify(raw));
    const badSegments = [
      { t: 'seg' }, { t: 'seg', id: '', seq: 1, text: 'x', final: true }, { t: 'seg', id: 'a', seq: -1, text: 'x', final: true },
      { t: 'seg', id: 'a', seq: 1.5, text: 'x', final: true }, { t: 'seg', id: 'a', seq: 1, text: { html: '<b>' }, final: true },
      { t: 'seg', id: 'a', seq: 1, text: 'x', final: 'yes' }, { t: 'seg', id: 'x'.repeat(65), seq: 1, text: 'x', final: true },
      { t: 'hello' }, { t: 'hello', v: 1 }, { t: 'hello', v: 1, room: 'lobby' },
    ];
    for (const raw of badSegments) assert.equal(readMessage(raw, 'host').kind, 'malformed', JSON.stringify(raw));
    assert.equal(readMessage({ t: 'wave', emoji: '👋' }, 'guest').kind, 'unknown');
    assert.equal(readMessage({ t: 'seg', id: 'a', seq: 1, text: 'x', final: true }, 'guest').kind, 'unknown', 'guests may not publish');
    assert.equal(readMessage({ t: 'join', v: 1, lang: 'hi' }, 'host').kind, 'unknown');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Join, hello, backlog
// ---------------------------------------------------------------------------------------------------------------

describe('joining', () => {
  test('join resolves after hello with the room info', async () => {
    const { host, code, clock, hub } = await openRoom({ name: 'ग्राम सभा', lang: 'hi' });
    assert.equal(parseRoomCode(code), code, 'the host makes a canonical code');
    const guest = new RoomGuest(new LoopbackTransport(hub), { clock });
    const hellos = record(guest, 'hello');
    const states = record(guest, 'state');
    assert.equal(guest.state, 'idle');
    const room = await guest.join(code.replace('-', ' ').toLowerCase(), { lang: 'ta' });
    assert.deepEqual(room, { name: 'ग्राम सभा', lang: 'hi', startedAt: clock.now() });
    assert.deepEqual(hellos, [room]);
    assert.deepEqual(states, ['connecting', 'live']);
    assert.equal(guest.state, 'live');
    assert.deepEqual(host.room, room);
    await host.close();
  });

  test('a late joiner receives the last 20 final segments as backlog, then live segments', async () => {
    const { host, join } = await openRoom();
    for (let i = 1; i <= 25; i += 1) host.publish({ id: `u${i}`, text: `Sentence ${i}.`, final: true });
    host.publish({ id: 'u26', text: 'Still being sp', final: false });       // interims are not history
    const { segs } = await join('hi');
    assert.equal(segs.length, 20);
    assert.deepEqual(segs.map((seg) => seg.seq), Array.from({ length: 20 }, (_, i) => i + 6));
    assert.ok(segs.every((seg) => seg.backlog === true && seg.final === true && seg.lang === 'en'));
    assert.equal(segs[19].text, 'Sentence 25.');

    host.publish({ id: 'u26', text: 'Still being spoken.', final: true });
    await settle();
    assert.equal(segs.length, 21);
    assert.deepEqual(segs[20], { id: 'u26', seq: 26, lang: 'en', text: 'Still being spoken.', final: true, ts: segs[20].ts });
    assert.equal(segs[20].backlog, undefined, 'live segments are not marked as backlog');
    await host.close();
  });

  test('segments keep their script and direction: Devanagari, Arabic, Hebrew, Han, emoji', async () => {
    const { host, join } = await openRoom({ name: 'قاعة', lang: 'ar' });
    const { segs } = await join('he');
    const lines = ['مرحبا بكم في الاجتماع — 3 نقاط', 'शुभ प्रभात, सभी को नमस्कार।', 'שלום לכולם', '各位好，欢迎参加。', 'Mixed: العربية + English + 😀👍🏽'];
    lines.forEach((text, i) => host.publish({ id: `m${i}`, text, final: true, lang: i === 1 ? 'hi' : undefined }));
    await settle();
    assert.deepEqual(segs.map((seg) => seg.text), lines);
    assert.deepEqual(segs.map((seg) => seg.lang), ['ar', 'hi', 'ar', 'ar', 'ar'], 'the room language is the default');
    await host.close();
  });

  test('publish accepts pipeline segments and sends only their source', async () => {
    const { host, join } = await openRoom();
    const { segs } = await join('hi');
    const segment = {
      id: 'g-abc', seq: 7, side: 'a', t0: 0, t1: 900,
      source: { lang: 'en', text: 'The station is five miles away.', final: true },
      target: { lang: 'hi', text: 'स्टेशन पाँच मील दूर है।', final: true },
      adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
    };
    const sent = host.publish(segment);
    host.publish(segment);                       // sessions re-emit a segment as enrichments arrive
    host.publish({ ...segment, notes: [{ type: 'idiom', text: 'x' }] });
    await settle();
    assert.deepEqual(sent, { id: 'g-abc', seq: 1, lang: 'en', text: 'The station is five miles away.', final: true, ts: sent.ts });
    assert.equal(segs.length, 1, 'an unchanged segment is sent once');
    assert.equal(segs[0].text, 'The station is five miles away.');
    assert.equal(JSON.stringify(segs[0]).includes('स्टेशन'), false, 'the translation stays on the host');
    assert.equal(host.publish({ text: '   ' }), null, 'nothing to say');
    await host.close();
  });

  test('joining a room that does not exist fails with peer-unavailable', async () => {
    const hub = new LoopbackHub();
    const guest = new RoomGuest(new LoopbackTransport(hub));
    const errors = record(guest, 'error');
    await assert.rejects(guest.join('K7QF-3MXD', { lang: 'hi' }), { code: 'peer-unavailable' });
    assert.equal(guest.state, 'error');
    assert.equal(errors[0].code, 'peer-unavailable');
    await assert.rejects(guest.join('', { lang: 'hi' }), { code: 'bad-code' });
    await assert.rejects(guest.join('K7QF-3MXD', { lang: '' }), { code: 'bad-lang' });
  });

  test('a code that is taken makes the host pick another; an explicit code is not replaced', async () => {
    const hub = new LoopbackHub();
    const first = new RoomHost(new LoopbackTransport(hub));
    const taken = await first.open({ name: 'A', lang: 'en' });
    const codes = [taken, 'ABCD-EFGH'];
    const second = new RoomHost(new LoopbackTransport(hub), { makeCode: () => codes.shift() });
    assert.equal(await second.open({ name: 'B', lang: 'en' }), 'ABCD-EFGH');
    const third = new RoomHost(new LoopbackTransport(hub));
    await assert.rejects(third.open({ name: 'C', lang: 'en', code: taken }), { code: 'unavailable-id' });
    assert.equal(third.isOpen, false);
    await Promise.all([first.close(), second.close()]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------------------------------------------

describe('audience', () => {
  test('counts listeners by language as they join, switch and leave', async () => {
    const { host, join, clock } = await openRoom();
    const audience = record(host, 'audience');
    const a = await join('hi');
    const b = await join('hi');
    const c = await join('ar');
    assert.deepEqual(audience.map((summary) => summary.total), [1, 2, 3]);
    assert.deepEqual(host.totals.byLang, { hi: 2, ar: 1 });

    const members = host.audience;
    assert.equal(members.length, 3);
    assert.equal(new Set(members.map((member) => member.id)).size, 3, 'ids are unique');
    for (const member of members) {
      assert.equal(member.joinedAt, clock.now());
      assert.equal(member.lastSeen, clock.now());
      assert.equal(typeof member.lang, 'string');
    }

    b.guest.setLang('bn');
    await settle();
    assert.deepEqual(host.totals.byLang, { hi: 1, bn: 1, ar: 1 });
    assert.deepEqual(audience[audience.length - 1].byLang, { hi: 1, bn: 1, ar: 1 });

    c.guest.leave();
    await settle();
    assert.deepEqual(host.totals, { total: 2, byLang: { hi: 1, bn: 1 }, guests: host.audience });
    assert.equal(c.guest.state, 'ended');
    assert.equal(audience.length, 5);

    a.guest.setLang('hi');                        // no change: nothing is sent, nothing is announced
    await settle();
    assert.equal(audience.length, 5);
    await host.close();
    assert.deepEqual(host.audience, []);
  });

  test('guests that stop answering pings are dropped after 20 s; answering guests stay', async () => {
    const { host, join, rawGuest, clock } = await openRoom();
    const { guest } = await join('hi');
    const silent = await rawGuest();
    silent.peer.send({ t: 'join', v: 1, lang: 'ta' });
    await settle();
    assert.equal(host.totals.total, 2);

    await clock.advance(5000);
    assert.deepEqual(silent.inbox.filter((message) => message.t === 'ping').length, 1, 'a ping every 5 s');
    await clock.advance(10000);
    assert.equal(host.totals.total, 2, 'still within the 20 s allowance');
    await clock.advance(5000);
    assert.deepEqual(host.totals.byLang, { hi: 1 }, 'the silent guest is gone');
    const kept = host.audience[0];
    assert.equal(kept.lastSeen, clock.now(), 'pongs keep lastSeen fresh');
    assert.equal(guest.state, 'live');
    await host.close();
  });

  test('a link that never joins is closed and never counted', async () => {
    const { host, rawGuest, clock } = await openRoom();
    const lurker = await rawGuest();
    const closed = record(lurker.peer, 'close');
    lurker.peer.send({ t: 'lang', lang: 'hi' });
    lurker.peer.send({ t: 'ping', ts: 1 });
    await settle();
    assert.equal(host.totals.total, 0);
    assert.deepEqual(lurker.inbox, [], 'no answers before joining');
    await clock.advance(10000);
    assert.equal(closed.length, 1);
    await host.close();
  });

  test('a full room turns further guests away', async () => {
    const { host, join, hub, code, clock } = await openRoom({ name: 'Small', lang: 'en' }, { maxGuests: 2 });
    await join('hi');
    await join('ta');
    const late = new RoomGuest(new LoopbackTransport(hub), { clock });
    const ends = record(late, 'end');
    await late.join(code, { lang: 'bn' });
    await settle();
    assert.deepEqual(ends, [{ reason: 'full' }]);
    assert.equal(late.state, 'ended');
    assert.equal(host.totals.total, 2);
    await host.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Interim throttling
// ---------------------------------------------------------------------------------------------------------------

describe('interim updates', () => {
  test('one interim per 250 ms per segment; the newest held-back text follows; finals go at once', async () => {
    const { host, join, clock } = await openRoom();
    const { segs } = await join('hi');

    host.publish({ id: 'a', text: 'Good', final: false });
    await clock.advance(100);
    host.publish({ id: 'a', text: 'Good morn', final: false });
    await clock.advance(100);
    host.publish({ id: 'a', text: 'Good morning every', final: false });
    await settle();
    assert.deepEqual(segs.map((seg) => seg.text), ['Good'], 'updates inside the window wait');

    await clock.advance(49);
    assert.equal(segs.length, 1);
    await clock.advance(1);
    assert.deepEqual(segs.map((seg) => seg.text), ['Good', 'Good morning every'], 'the newest one is sent when the window ends');

    await clock.advance(10);
    host.publish({ id: 'a', text: 'Good morning everyone, wel', final: false });
    host.publish({ id: 'a', text: 'Good morning everyone, welcome.', final: true });
    await settle();
    assert.deepEqual(segs.map((seg) => [seg.text, seg.final]), [
      ['Good', false], ['Good morning every', false], ['Good morning everyone, welcome.', true],
    ]);
    await clock.advance(1000);
    assert.equal(segs.length, 3, 'nothing held back survives the final');
    assert.ok(segs.every((seg) => seg.id === 'a' && seg.seq === segs[0].seq), 'updates keep the id and seq');
    await host.close();
  });

  test('segments are throttled independently and unchanged text is not repeated', async () => {
    const { host, join, clock } = await openRoom();
    const { segs } = await join('hi');
    host.publish({ id: 'a', text: 'एक', final: false });
    host.publish({ id: 'b', text: 'दो', final: false });
    host.publish({ id: 'a', text: 'एक', final: false });
    await settle();
    assert.deepEqual(segs.map((seg) => [seg.id, seg.seq, seg.text]), [['a', 1, 'एक'], ['b', 2, 'दो']]);
    await clock.advance(300);
    host.publish({ id: 'a', text: 'एक', final: false });
    await clock.advance(300);
    assert.equal(segs.length, 2);
    host.publish({ id: 'a', text: 'एक दो तीन।', final: true });
    host.publish({ id: 'a', text: 'एक दो तीन।', final: true });
    host.publish({ id: 'a', text: 'एक दो', final: false });       // a stale interim after the final
    await clock.advance(300);
    assert.deepEqual(segs.slice(2).map((seg) => [seg.text, seg.final]), [['एक दो तीन।', true]]);
    host.publish({ id: 'a', text: 'एक, दो, तीन।', final: true });   // a corrected final does go out
    await settle();
    assert.equal(segs[3].text, 'एक, दो, तीन।');
    assert.equal(segs[3].seq, 1);
    await host.close();
  });

  test('what is put on the wire: no stale interim after a final, no held-back text the speaker took back', async () => {
    const { host, rawGuest, clock, shut } = await openRoom();
    const { peer, inbox } = await rawGuest();
    peer.send({ t: 'join', v: 1, lang: 'hi' });
    await settle();
    const wire = () => inbox.filter((message) => message.t === 'seg').map((message) => [message.id, message.text, message.final]);

    host.publish({ id: 'a', text: 'Done.', final: true });
    host.publish({ id: 'a', text: 'Do', final: false });
    await clock.advance(300);
    assert.deepEqual(wire(), [['a', 'Done.', true]]);

    host.publish({ id: 'b', text: 'I think', final: false });
    await clock.advance(100);
    host.publish({ id: 'b', text: 'I think that', final: false });     // held back…
    host.publish({ id: 'b', text: 'I think', final: false });          // …then the recogniser went back to what was sent
    await clock.advance(1000);
    assert.deepEqual(wire().slice(1), [['b', 'I think', false]]);
    await shut();
  });

  test('long text is cut to 2000 code points before it is sent', async () => {
    const { host, join } = await openRoom();
    const { segs } = await join('hi');
    host.publish({ id: 'long', text: '😀'.repeat(2100), final: true });
    await settle();
    assert.equal(Array.from(segs[0].text).length, 2000);
    assert.equal(segs[0].text, '😀'.repeat(2000));
    await host.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Hostile or broken input
// ---------------------------------------------------------------------------------------------------------------

describe('input from the network', () => {
  test('a guest may send 20 messages a second; the rest are dropped and counted', async () => {
    const { host, rawGuest, clock, shut } = await openRoom();
    const { peer } = await rawGuest();
    peer.send({ t: 'join', v: 1, lang: 'hi' });
    const langs = ['bn', 'ta', 'te'];
    for (let i = 0; i < 40; i += 1) peer.send({ t: 'lang', lang: langs[i % 3] });
    await settle();
    assert.equal(host.stats.rateLimited, 21, '41 sent, 20 allowed');
    assert.equal(host.stats.received, 20);
    assert.equal(host.audience[0].lang, langs[18 % 3], 'the 19th language change was the last one heard');

    await clock.advance(999);
    peer.send({ t: 'lang', lang: 'ur' });
    await settle();
    assert.equal(host.audience[0].lang, langs[18 % 3], 'the window is a full second');
    await clock.advance(1);
    peer.send({ t: 'lang', lang: 'ur' });
    await settle();
    assert.equal(host.audience[0].lang, 'ur');
    assert.equal(host.stats.rateLimited, 22);
    await shut();
  });

  test('malformed and unknown messages are dropped without disturbing the room', async () => {
    const { host, join, rawGuest, shut } = await openRoom();
    const { segs } = await join('hi');
    const { peer } = await rawGuest();
    const junk = [null, 'hello', 42, [], {}, { t: null }, { t: 'join' }, { t: 'join', v: 1, lang: 5 }, { t: 'lang', lang: '<script>' }];
    for (const message of junk) peer.send(message);
    peer.send({ t: 'dance', steps: 3 });
    peer.send({ t: 'seg', id: 'evil', seq: 1, text: 'injected', final: true });    // only hosts publish
    await settle();
    assert.equal(host.stats.malformed, junk.length);
    assert.equal(host.stats.ignored, 2);
    assert.equal(host.totals.total, 1, 'the junk sender never became a listener');

    host.publish({ id: 'ok', text: 'Still working.', final: true });
    await settle();
    assert.deepEqual(segs.map((seg) => seg.text), ['Still working.']);
    await shut();
  });

  test('a guest ignores malformed, unknown and out-of-place messages from the host side', async () => {
    const hub = new LoopbackHub();
    const fake = await fakeHost(hub);
    const guest = new RoomGuest(new LoopbackTransport(hub));
    const segs = record(guest, 'seg');
    const joining = guest.join(fake.code, { lang: 'ar' });
    await settle();
    assert.deepEqual(fake.inbox, [{ t: 'join', v: 1, lang: 'ar' }]);
    const peer = fake.last();
    peer.send({ t: 'seg', id: 'early', seq: 1, text: 'before hello', final: true });
    peer.send(HELLO);
    await joining;
    for (const bad of [null, 'x', { t: 'seg' }, { t: 'seg', id: 'a', seq: 'one', text: 'x', final: true }, { t: 'seg', id: 'a', seq: 1, text: 5, final: true }, { t: 'future', v: 9 }, { t: 'join', v: 1, lang: 'hi' }]) peer.send(bad);
    peer.send({ t: 'seg', id: 'a', seq: 2, lang: 'ur', text: 'ي'.repeat(2500), final: true, ts: 9 });
    peer.send({ t: 'ping', ts: 77 });
    await settle();
    assert.equal(segs.length, 1);
    assert.equal(segs[0].text, 'ي'.repeat(2000), 'oversized text is capped');
    assert.deepEqual(fake.inbox[fake.inbox.length - 1], { t: 'pong', ts: 77 });
    assert.equal(guest.state, 'live');
    guest.leave();
    await settle();
    assert.deepEqual(fake.inbox[fake.inbox.length - 1], { t: 'bye' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------------------------

describe('protocol version', () => {
  test('the host refuses a guest that speaks another version and reports it', async () => {
    const { host, rawGuest, clock } = await openRoom();
    const errors = record(host, 'error');
    const { peer, inbox } = await rawGuest();
    const closed = record(peer, 'close');
    peer.send({ t: 'join', v: 2, lang: 'hi' });
    await settle();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'version');
    assert.equal(host.totals.total, 0);
    assert.deepEqual(inbox.map((message) => message.t), ['hello', 'end']);
    assert.equal(inbox[0].v, PROTOCOL_VERSION, 'the guest learns which version the host speaks');
    assert.equal(inbox[1].reason, 'version');
    await clock.advance(500);
    assert.equal(closed.length, 1, 'the link is cut after the goodbye had time to arrive');
    await host.close();
  });

  test('a guest refuses a host that speaks another version: error code "version", no retries', async () => {
    const hub = new LoopbackHub();
    const clock = new FakeClock();
    const fake = await fakeHost(hub);
    fake.transport.on('connection', (peer) => peer.send({ ...HELLO, v: 2 }));
    const guest = new RoomGuest(new LoopbackTransport(hub), { clock });
    const errors = record(guest, 'error');
    const states = record(guest, 'state');
    await assert.rejects(guest.join(fake.code, { lang: 'hi' }), { code: 'version' });
    assert.deepEqual(errors.map((error) => error.code), ['version']);
    assert.deepEqual(states, ['connecting', 'error']);
    await clock.advance(60000);
    assert.equal(fake.peers.length, 1, 'no reconnection attempts');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Reconnecting
// ---------------------------------------------------------------------------------------------------------------

describe('reconnecting', () => {
  test('after a dropped link the guest comes back, and replayed segments are not delivered twice', async () => {
    const { host, join, hub, clock } = await openRoom();
    const { guest, segs, states } = await join('hi');
    const retries = record(guest, 'retry');
    for (let i = 1; i <= 3; i += 1) host.publish({ id: `u${i}`, text: `Line ${i}`, final: true });
    host.publish({ id: 'u4', text: 'Line 4 is being', final: false });
    await settle();
    assert.equal(segs.length, 4);

    hub.sever();
    await settle();
    assert.equal(guest.state, 'reconnecting');
    assert.deepEqual(retries, [{ attempt: 1, of: 5, delayMs: 1000 }]);
    host.publish({ id: 'u4', text: 'Line 4 is being said.', final: true });     // missed while away
    host.publish({ id: 'u5', text: 'Line 5', final: true });

    await clock.advance(999);
    assert.equal(guest.state, 'reconnecting');
    await clock.advance(1);
    assert.equal(guest.state, 'live');
    assert.deepEqual(states, ['connecting', 'live', 'reconnecting', 'live']);
    assert.deepEqual(segs.map((seg) => [seg.id, seg.final]), [
      ['u1', true], ['u2', true], ['u3', true], ['u4', false], ['u4', true], ['u5', true],
    ], 'only what was missed is delivered, in order');
    assert.ok(segs.slice(4).every((seg) => seg.backlog === true));
    assert.equal(host.totals.total, 1, 'the old link does not linger in the audience');

    host.publish({ id: 'u6', text: 'Line 6', final: true });
    await settle();
    assert.equal(segs.length, 7);
    assert.equal(segs[6].backlog, undefined);
    await host.close();
  });

  test('the language chosen while away is the one the guest rejoins with', async () => {
    const { host, join, hub, clock } = await openRoom();
    const { guest } = await join('hi');
    hub.sever();
    await settle();
    guest.setLang('mr');
    await clock.advance(1000);
    assert.deepEqual(host.totals.byLang, { mr: 1 });
    await host.close();
  });

  test('backoff is 1, 2, 4, 8, 8 s; after five failed tries the guest reports an error', async () => {
    const { host, join, hub, clock } = await openRoom();
    const { guest, states } = await join('hi');
    const retries = record(guest, 'retry');
    const errors = record(guest, 'error');
    hub.offline = true;
    hub.sever();
    await settle();
    await clock.advance(1000 + 2000 + 4000 + 8000 + 8000 - 1);
    assert.equal(guest.state, 'reconnecting');
    assert.deepEqual(retries.map((retry) => retry.delayMs), [1000, 2000, 4000, 8000, 8000]);
    assert.deepEqual(retries.map((retry) => retry.attempt), [1, 2, 3, 4, 5]);
    await clock.advance(1);
    assert.equal(guest.state, 'error');
    assert.deepEqual(errors.map((error) => error.code), ['network']);
    assert.deepEqual(states, ['connecting', 'live', 'reconnecting', 'error']);
    await clock.advance(60000);
    assert.equal(retries.length, 5, 'it stays stopped');
    await host.close();
  });

  test('the retry budget starts again after a successful reconnect', async () => {
    const { host, join, hub, clock } = await openRoom();
    const { guest } = await join('hi');
    const retries = record(guest, 'retry');
    hub.offline = true;
    hub.sever();
    await clock.advance(1000 + 2000);                 // two failed tries
    hub.offline = false;
    await clock.advance(4000);                        // third succeeds
    assert.equal(guest.state, 'live');
    hub.sever();
    await settle();
    assert.equal(retries[retries.length - 1].attempt, 1);
    assert.equal(retries[retries.length - 1].delayMs, 1000);
    guest.leave();
    await clock.advance(60000);
    assert.equal(guest.state, 'ended', 'leaving cancels the reconnection');
    assert.equal(host.totals.total, 0);
    await host.close();
  });

  test('a host that goes silent is pinged, then treated as lost', async () => {
    const hub = new LoopbackHub();
    const clock = new FakeClock();
    const fake = await fakeHost(hub);
    fake.transport.on('connection', (peer) => peer.send(HELLO));
    const guest = new RoomGuest(new LoopbackTransport(hub), { clock });
    await guest.join(fake.code, { lang: 'hi' });
    await clock.advance(10000);
    assert.equal(fake.inbox.filter((message) => message.t === 'ping').length, 1, 'asks whether anyone is there');
    assert.equal(guest.state, 'live');
    await clock.advance(10000);
    assert.equal(guest.state, 'reconnecting');
    await clock.advance(1000);
    assert.equal(guest.state, 'live');
    assert.equal(fake.peers.length, 2, 'over a fresh link');
    guest.leave();
  });

  test('when the host starts the room over, the guest forgets what it had seen', async () => {
    const hub = new LoopbackHub();
    const clock = new FakeClock();
    const fake = await fakeHost(hub);
    let startedAt = 100;
    fake.transport.on('connection', (peer) => {
      peer.send({ ...HELLO, room: { ...HELLO.room, startedAt } });
      peer.send({ t: 'seg', id: 's1', seq: 1, text: startedAt === 100 ? 'First session' : 'Second session', final: true, ts: 1 });
      peer.send({ t: 'seg', id: 's1', seq: 1, text: startedAt === 100 ? 'First session' : 'Second session', final: true, ts: 1 });
    });
    const guest = new RoomGuest(new LoopbackTransport(hub), { clock });
    const segs = record(guest, 'seg');
    await guest.join(fake.code, { lang: 'hi' });
    await settle();
    assert.deepEqual(segs.map((seg) => seg.text), ['First session']);
    startedAt = 200;
    hub.sever();
    await clock.advance(1000);
    assert.deepEqual(segs.map((seg) => seg.text), ['First session', 'Second session']);
    guest.leave();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Ending
// ---------------------------------------------------------------------------------------------------------------

describe('ending', () => {
  test('closing the host ends every guest, and nobody tries to come back', async () => {
    const { host, join, hub, code, clock } = await openRoom();
    const a = await join('hi');
    const b = await join('ar');
    const endsA = record(a.guest, 'end');
    const endsB = record(b.guest, 'end');
    const closes = record(host, 'close');
    await host.close();
    await settle();
    assert.deepEqual(endsA, [{ reason: 'closed' }]);
    assert.deepEqual(endsB, [{ reason: 'closed' }]);
    assert.deepEqual(a.states, ['connecting', 'live', 'ended']);
    assert.equal(b.guest.state, 'ended');
    assert.equal(hub.linkCount, 0);
    assert.equal(host.isOpen, false);
    assert.equal(host.code, null);
    assert.equal(closes.length, 1);
    assert.equal(host.publish({ text: 'anyone?' }), null);

    await clock.advance(60000);
    assert.equal(a.guest.state, 'ended');
    const late = new RoomGuest(new LoopbackTransport(hub), { clock });
    await assert.rejects(late.join(code, { lang: 'hi' }), { code: 'peer-unavailable' });
    await host.close();                               // closing twice is harmless
  });

  test('the host can open again after closing', async () => {
    const hub = new LoopbackHub();
    const host = new RoomHost(new LoopbackTransport(hub));
    const first = await host.open({ name: 'One', lang: 'en' });
    await assert.rejects(host.open({ name: 'Twice', lang: 'en' }), { code: 'already-open' });
    await host.close();
    const second = await host.open({ name: 'Two', lang: 'fr', code: first });
    assert.equal(second, first);
    assert.equal(host.room.name, 'Two');
    await host.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------------------------------------------

describe('frames', () => {
  test('frames are JSON text; oversized or broken frames decode to null', () => {
    const message = { t: 'seg', id: 'a', seq: 1, lang: 'hi', text: 'नमस्ते 👋', final: true, ts: 1 };
    assert.deepEqual(decodeFrame(encodeFrame(message)), message);
    assert.equal(decodeFrame('{"t":'), null);
    assert.equal(decodeFrame(`"${'x'.repeat(MAX_FRAME_CHARS)}"`), null);
    assert.equal(decodeFrame(new Uint8Array([1, 2, 3])), null);
    assert.equal(decodeFrame(undefined), null);
    assert.deepEqual(decodeFrame({ t: 'bye' }), { t: 'bye' }, 'an already-parsed object passes through');
  });
});

describe('LoopbackTransport', () => {
  test('delivers copies in order, with latency when asked', async () => {
    const hub = new LoopbackHub({ latencyMs: 15 });
    const hostSide = new LoopbackTransport(hub);
    const connections = record(hostSide, 'connection');
    await hostSide.listen('ROOM');
    const guestPeer = await new LoopbackTransport(hub).connect('ROOM');
    const received = record(connections[0], 'message');
    const original = { t: 'x', list: [1, 2, 3] };
    const started = Date.now();
    guestPeer.send(original);
    guestPeer.send({ t: 'y' });
    original.list.push(4);
    await settle();
    assert.deepEqual(received, [], 'not before the latency has passed');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(received, [{ t: 'x', list: [1, 2, 3] }, { t: 'y' }]);
    assert.ok(Date.now() - started >= 15);
    hostSide.close();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.throws(() => guestPeer.send({ t: 'z' }), { code: 'closed' });
  });

  test('loss drops messages; codes can be taken or unknown', async () => {
    const rolls = [0.9, 0.1, 0.9];                    // lose the second message
    const hub = new LoopbackHub({ loss: 0.5, random: () => rolls.shift() });
    const hostSide = new LoopbackTransport(hub);
    const connections = record(hostSide, 'connection');
    await hostSide.listen('ROOM');
    await assert.rejects(new LoopbackTransport(hub).listen('ROOM'), { code: 'unavailable-id' });
    await assert.rejects(new LoopbackTransport(hub).connect('NOPE'), { code: 'peer-unavailable' });
    const guestPeer = await new LoopbackTransport(hub).connect('ROOM');
    const received = record(connections[0], 'message');
    for (const n of [1, 2, 3]) guestPeer.send({ n });
    await settle();
    assert.deepEqual(received, [{ n: 1 }, { n: 3 }]);
    hostSide.close();
  });
});

describe('PeerTransport', () => {
  /** An in-memory stand-in for PeerJS and its signalling server: same events, same error types. */
  function fakePeerJs() {
    const registry = new Map();
    const created = [];
    class FakeConnection {
      constructor(peer, options) { this.peer = peer; this.options = options; this.open = false; this.handlers = {}; this.other = null; }
      on(type, fn) { (this.handlers[type] ||= []).push(fn); }
      fire(type, payload) { for (const fn of this.handlers[type] || []) fn(payload); }
      send(data) { const other = this.other; queueMicrotask(() => other.open && other.fire('data', data)); }
      close() {
        if (!this.open) return;
        this.open = false;
        this.fire('close');
        const other = this.other;
        queueMicrotask(() => other.close());
      }
    }
    class FakePeer {
      constructor(id, options) {
        if (typeof id === 'object') { options = id; id = undefined; }
        this.id = id || `anon-${created.length + 1}`;
        this.options = options;
        this.handlers = {};
        this.destroyed = false;
        this.disconnected = false;
        created.push(this);
        queueMicrotask(() => {
          if (registry.has(this.id)) { this.fire('error', Object.assign(new Error('taken'), { type: 'unavailable-id' })); return; }
          registry.set(this.id, this);
          this.fire('open', this.id);
        });
      }
      on(type, fn) { (this.handlers[type] ||= []).push(fn); }
      fire(type, payload) { for (const fn of this.handlers[type] || []) fn(payload); }
      connect(target, options) {
        const mine = new FakeConnection(target, options);
        queueMicrotask(() => {
          const host = registry.get(target);
          if (!host) { this.fire('error', Object.assign(new Error(`no ${target}`), { type: 'peer-unavailable' })); return; }
          const theirs = new FakeConnection(this.id, options);
          mine.other = theirs; theirs.other = mine;
          host.fire('connection', theirs);
          queueMicrotask(() => { mine.open = theirs.open = true; theirs.fire('open'); mine.fire('open'); });
        });
        return mine;
      }
      destroy() { this.destroyed = true; if (registry.get(this.id) === this) registry.delete(this.id); }
      reconnect() { this.disconnected = false; this.reconnected = (this.reconnected || 0) + 1; }
    }
    return { FakePeer, created, registry };
  }

  test('a full room runs over it: ids are l10n-<code>, frames are JSON text on a reliable raw channel', async () => {
    const { FakePeer, created } = fakePeerJs();
    const options = { Peer: FakePeer, host: 'signal.example', port: 9000, path: '/rooms', secure: false, config: { iceServers: [] } };
    const host = new RoomHost(new PeerTransport(options));
    const code = await host.open({ name: 'Peer room', lang: 'en' });
    assert.equal(created[0].id, PEER_ID_PREFIX + code);
    assert.equal(PEER_ID_PREFIX, 'l10n-');
    assert.deepEqual(created[0].options, { debug: 0, host: 'signal.example', port: 9000, path: '/rooms', secure: false, config: { iceServers: [] } });

    const guest = new RoomGuest(new PeerTransport(options));
    const segs = record(guest, 'seg');
    await guest.join(code, { lang: 'ur' });
    host.publish({ id: 'p1', text: 'خوش آمدید', final: true });
    await settle();
    assert.deepEqual(segs.map((seg) => seg.text), ['خوش آمدید']);
    assert.deepEqual(host.totals.byLang, { ur: 1 });

    await host.close();
    await settle();
    assert.equal(guest.state, 'ended');
    assert.ok(created.every((peer) => peer.destroyed), 'every PeerJS peer is released');
  });

  test('without options PeerJS keeps its own defaults (public cloud, its STUN/TURN)', async () => {
    const { FakePeer, created } = fakePeerJs();
    const transport = new PeerTransport({ Peer: FakePeer });
    await transport.listen('ABCD-EFGH');
    assert.deepEqual(created[0].options, { debug: 0 });
    transport.close();
  });

  test('errors carry codes: unavailable-id, peer-unavailable, network, browser-incompatible', async () => {
    const { FakePeer } = fakePeerJs();
    const first = new PeerTransport({ Peer: FakePeer });
    await first.listen('ABCD-EFGH');
    await assert.rejects(new PeerTransport({ Peer: FakePeer }).listen('ABCD-EFGH'), { code: 'unavailable-id' });
    await assert.rejects(new PeerTransport({ Peer: FakePeer }).connect('ZZZZ-ZZZZ'), { code: 'peer-unavailable' });

    class DeadPeer extends FakePeer {
      constructor(id, options) { super(id, options); this.fire = () => {}; }
    }
    await assert.rejects(new PeerTransport({ Peer: DeadPeer, timeoutMs: 20 }).listen('DEAD-DEAD'), { code: 'network' });
    class BrokenPeer {
      constructor() { queueMicrotask(() => this.handler(Object.assign(new Error('boom'), { type: 'socket-error' }))); }
      on(type, fn) { if (type === 'error') this.handler = fn; }
      destroy() {}
    }
    await assert.rejects(new PeerTransport({ Peer: BrokenPeer }).connect('ABCD-EFGH'), { code: 'network' });
    await assert.rejects(new PeerTransport().listen('ABCD-EFGH'), { code: 'browser-incompatible' }, 'Node has no WebRTC');
    first.close();
  });

  test('when signalling drops the host asks PeerJS to reconnect and reports a recoverable error', async () => {
    const { FakePeer, created } = fakePeerJs();
    const transport = new PeerTransport({ Peer: FakePeer });
    const errors = record(transport, 'error');
    await transport.listen('ABCD-EFGH');
    const peer = created[0];
    peer.disconnected = true;
    peer.fire('error', Object.assign(new Error('Lost connection to server.'), { type: 'network' }));
    peer.fire('disconnected');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'network');
    assert.equal(errors[0].recoverable, true);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(peer.reconnected, 1);
    transport.close();
  });
});

describe('HubTransport', () => {
  /**
   * A minimal rooms hub with the relay rules of the box: host frames go to every guest (or to `to`), guest frames
   * go to the host tagged with `from`; a second host is refused with close code 4409.
   */
  async function startHub({ tagged = true } = {}) {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const rooms = new Map();
    let nextGuest = 1;
    server.on('connection', (socket, request) => {
      const url = new URL(request.url, 'ws://hub');
      const code = decodeURIComponent(url.pathname.split('/').pop());
      const room = rooms.get(code) || { host: null, guests: new Map() };
      rooms.set(code, room);
      if (url.searchParams.get('role') === 'host') {
        if (room.host) { socket.close(4409, 'room_taken'); return; }
        room.host = socket;
        socket.on('message', (data) => {
          const { to, ...message } = JSON.parse(data.toString());
          for (const [id, guest] of room.guests) if (!to || to === id) guest.send(JSON.stringify(message));
        });
        socket.on('close', () => { room.host = null; });
        return;
      }
      const id = `g${nextGuest++}`;
      room.guests.set(id, socket);
      socket.on('message', (data) => {
        const text = data.toString();
        if (!tagged) { room.host?.send(text); return; }
        let message;
        try { message = JSON.parse(text); } catch { room.host?.send(text); return; }
        room.host?.send(JSON.stringify({ ...message, from: id }));
      });
      socket.on('close', () => {
        room.guests.delete(id);
        if (tagged) room.host?.send(JSON.stringify({ t: 'bye', from: id }));
      });
    });
    const { port } = server.address();
    return {
      url: `ws://127.0.0.1:${port}`,
      rooms,
      close: () => new Promise((resolve) => { for (const client of server.clients) client.terminate(); server.close(resolve); }),
    };
  }

  /** Everything a test opened, released even when an assertion fails (open sockets would keep the process alive). */
  function tracker(hub) {
    const opened = [];
    return {
      host: (opts = {}) => { const host = new RoomHost(new HubTransport({ url: hub.url, ...opts })); opened.push(() => host.close()); return host; },
      guest: (opts = {}, guestOpts = {}) => {
        const transport = new HubTransport({ url: hub.url, ...opts });
        const guest = new RoomGuest(transport, guestOpts);
        opened.push(() => { guest.leave(); transport.close(); });
        return guest;
      },
      release: async () => {
        for (const close of opened.reverse()) { try { await close(); } catch { /* best effort */ } }
        await hub.close();
      },
    };
  }

  const until = async (check, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition not reached in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  test('builds the room URL of the box', () => {
    assert.equal(new HubTransport({ url: 'http://box.local:8080/' }).urlFor('K7QF-3MXD', 'host'), 'ws://box.local:8080/v1/rooms/K7QF-3MXD?role=host');
    assert.equal(new HubTransport({ url: 'https://box.example', lang: 'zh-Hans' }).urlFor('K7QF-3MXD', 'guest'), 'wss://box.example/v1/rooms/K7QF-3MXD?role=guest&lang=zh-Hans');
    assert.equal(new HubTransport({ host: 'box.local', secure: true }).urlFor('A B', 'guest'), 'wss://box.local/v1/rooms/A%20B?role=guest');
    assert.equal(new HubTransport({ host: 'box.local' }).urlFor('X', 'guest'), 'ws://box.local/v1/rooms/X?role=guest');
    const custom = new HubTransport({ url: (code, role, lang) => `ws://h/${code}/${role}/${lang}`, lang: 'hi' });
    assert.equal(custom.urlFor('C', 'host'), 'ws://h/C/host/hi');
  });

  test('a room over the hub: each guest is its own listener, segments reach everyone, bye is noticed', async () => {
    const hub = await startHub();
    const opened = tracker(hub);
    try {
      const host = opened.host();
      const code = await host.open({ name: 'मेला', lang: 'hi' });
      const guests = [];
      for (const lang of ['ta', 'ur', 'ta']) {
        const guest = opened.guest({ lang });
        const segs = record(guest, 'seg');
        const room = await guest.join(code, { lang });
        assert.equal(room.name, 'मेला');
        guests.push({ guest, segs });
      }
      await until(() => host.totals.total === 3);
      assert.deepEqual(host.totals.byLang, { ta: 2, ur: 1 });

      host.publish({ id: 'h1', text: 'सबका स्वागत है।', final: true });
      host.publish({ id: 'h2', text: 'कार्यक्रम शुरू होता है।', final: true });
      await until(() => guests.every(({ segs }) => segs.length === 2));
      for (const { segs } of guests) assert.deepEqual(segs.map((seg) => seg.text), ['सबका स्वागत है।', 'कार्यक्रम शुरू होता है।']);

      guests[1].guest.leave();
      await until(() => host.totals.total === 2);
      assert.deepEqual(host.totals.byLang, { ta: 2 });

      await assert.rejects(new HubTransport({ url: hub.url }).listen(code), { code: 'unavailable-id' });

      await host.close();
      await until(() => guests[0].guest.state === 'ended' && guests[2].guest.state === 'ended');
    } finally {
      await opened.release();
    }
  });

  test('a hub that does not tag frames still works: one anonymous listener, broadcasts', async () => {
    const hub = await startHub({ tagged: false });
    const opened = tracker(hub);
    try {
      const host = opened.host();
      const code = await host.open({ name: 'Plain', lang: 'en' });
      const a = opened.guest();
      const b = opened.guest();
      const segsA = record(a, 'seg');
      const segsB = record(b, 'seg');
      await a.join(code, { lang: 'hi' });
      host.publish({ id: 'x1', text: 'One', final: true });
      await until(() => segsA.length === 1);
      await b.join(code, { lang: 'bn' });
      host.publish({ id: 'x2', text: 'Two', final: true });
      await until(() => segsA.length === 2 && segsB.length === 2);
      assert.deepEqual(segsA.map((seg) => seg.text), ['One', 'Two'], 'no duplicates although hello and backlog were broadcast');
      assert.deepEqual(segsB.map((seg) => seg.text), ['One', 'Two']);
      assert.equal(host.totals.total, 1);
      await host.close();
    } finally {
      await opened.release();
    }
  });

  test('works with the reference box hub: waiting guests are adopted, finals arrive translated', async (t) => {
    // The protocol-faithful mock of the offline box belongs to the box unit; skip rather than fail if it is absent.
    const mock = await import('../e2e/mocks/mock-box.mjs').catch(() => null);
    if (!mock?.start) { t.skip('test/e2e/mocks/mock-box.mjs is not available'); return; }
    const box = await mock.start({ port: 0 });
    const opened = tracker({ url: box.url, close: () => box.close() });
    try {
      const code = 'K7QF-3MXD';
      const early = opened.guest({ lang: 'hi' });
      const earlySegs = record(early, 'seg');
      const hellos = record(early, 'hello');
      const waiting = await early.join(code, { lang: 'hi' });
      assert.equal(waiting.hub, true, 'with no host yet, the hub itself says hello');

      const host = opened.host({ lang: 'en' });
      await host.open({ name: 'Box room', lang: 'en', code });
      await until(() => host.totals.total === 1 && hellos.length === 2);
      assert.deepEqual(host.totals.byLang, { hi: 1 }, 'the guest that was waiting is in the audience');
      assert.equal(hellos[1].name, 'Box room');
      assert.equal(hellos[1].hub, undefined);

      const late = opened.guest({ lang: 'ta' });
      const lateSegs = record(late, 'seg');
      await late.join(code, { lang: 'ta' });
      await until(() => host.totals.total === 2);
      host.publish({ id: 'b1', text: 'Welcome, everyone.', final: true });
      await until(() => earlySegs.length === 1 && lateSegs.length === 1);
      assert.equal(earlySegs[0].text, 'Welcome, everyone.');
      assert.equal(earlySegs[0].tr.lang, 'hi', 'the hub translated for the Hindi listener');
      assert.equal(lateSegs[0].tr.lang, 'ta');
      assert.ok(lateSegs[0].tr.text.length > 0);

      await host.close();
      await until(() => early.state === 'ended' && late.state === 'ended');
    } finally {
      await opened.release();
    }
  });

  test('an unreachable box is a network error; no WebSocket is browser-incompatible', async () => {
    const hub = await startHub();
    const url = hub.url;
    await hub.close();
    await assert.rejects(new HubTransport({ url, timeoutMs: 2000 }).connect('ABCD-EFGH'), { code: 'network' });
    await assert.rejects(new HubTransport({ url, WebSocket: null }).connect('ABCD-EFGH'), (err) => ['network', 'browser-incompatible'].includes(err.code));
    const none = new HubTransport({ url });
    none._opts.WebSocket = 'nope';
    await assert.rejects(none.connect('ABCD-EFGH'), { code: 'browser-incompatible' });
  });

  test('a guest behind the hub reconnects after the hub drops it', async () => {
    const hub = await startHub();
    const opened = tracker(hub);
    try {
      const host = opened.host();
      const code = await host.open({ name: 'Flaky', lang: 'en' });
      const guest = opened.guest({}, { backoff: [30, 30, 30] });
      const segs = record(guest, 'seg');
      const states = record(guest, 'state');
      await guest.join(code, { lang: 'hi' });
      host.publish({ id: 'f1', text: 'Before', final: true });
      await until(() => segs.length === 1);
      for (const socket of hub.rooms.get(code).guests.values()) socket.terminate();
      await until(() => states.includes('reconnecting'));
      host.publish({ id: 'f2', text: 'During', final: true });
      await until(() => guest.state === 'live' && segs.length === 2);
      assert.deepEqual(segs.map((seg) => seg.text), ['Before', 'During']);
      assert.equal(segs[1].backlog, true);
      await until(() => host.totals.total === 1);
      await host.close();
    } finally {
      await opened.release();
    }
  });
});
