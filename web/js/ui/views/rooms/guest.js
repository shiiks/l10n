/** Rooms — the listener's side: pick a language, join, read (and optionally hear) the speaker in that language. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { AppError } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { langBadge } from '../../langpicker.js';
import { adaptationChip } from '../../components/segment.js';
import { autonym, banner, codeMark, defaultListenerLang, langName, lifeline, loadRooms, makeTransport, readCode, roomErrorText, sameLanguage } from './shared.js';

/**
 * One finished sentence of the speaker, as this listener sees it.
 * @typedef {Object} Line
 * @property {string} id  @property {number} seq  @property {number} ts
 * @property {{lang: string, text: string}} src
 * @property {{lang: string, text: string, roman?: string}|null} tgt   null until translated (or when no translation is needed)
 * @property {{lang: string, text: string}} [tr]                       translation supplied by the room itself (offline box)
 * @property {'pending'|'done'|'same'|'failed'} status
 * @property {import('../../../types.js').Adaptation[]} adaptations
 * @property {boolean} backlog                                         said before I joined: shown, never read aloud
 */

const SCALES = [0.8, 1, 1.25, 1.5, 1.8];
/** Caption rows kept on screen; older ones stay in memory for the export. */
const MAX_ROWS = 150;
/** Finished lines that may wait for the voice before the oldest is skipped (reading must not fall behind the room). */
const MAX_SPOKEN_WAITING = 3;

/** The room this device is listening to; kept here so it survives a re-mount (interface language change). @type {any} */
let live = null;
/** @type {typeof import('../../../app.js').app|null} */
let appRef = null;
const life = lifeline(() => teardown());

// ---------------------------------------------------------------------------------------------------------------
// The room (no DOM): connection, translation queue, voice
// ---------------------------------------------------------------------------------------------------------------

/**
 * A sample speaker for demo mode: a real RoomHost on an in-page loopback network, fed by the scripted session.
 * @param {typeof import('../../../app.js').app} app @param {import('./shared.js').RoomsModules} mods
 * @param {string} code @param {string} knob '', 'slow', 'waiting', 'ended', 'reconnecting' or 'notfound'
 * @param {() => string} listenerLang
 */
async function sampleSpeaker(app, mods, code, knob, listenerLang) {
  const hub = new mods.transports.LoopbackHub(knob === 'slow' ? { latencyMs: 2500 } : {});
  const transport = new mods.transports.LoopbackTransport(hub);
  if (knob === 'notfound') return { transport, restart() {}, stop() {}, languages: [] };
  const host = new mods.protocol.RoomHost(new mods.transports.LoopbackTransport(hub));
  await host.open({ name: t('rooms.demo.roomName'), lang: 'en', code });
  /** @type {any} */ let session = null;
  /** @type {Array<() => void>} */ let offs = [];
  /** @type {any[]} */ const timers = [];
  let stopped = false;
  let started = false;
  /** @type {string[]} languages the scripted translator knows; learnt from the first sample session */
  let languages = [];
  const finals = new Set();
  const later = (fn, ms) => timers.push(setTimeout(() => { if (!stopped) fn(); }, ms));
  const quiet = () => {
    for (const off of offs) off();
    offs = [];
    session?.stop?.()?.catch?.(() => {});
    session = null;
  };
  const afterFirstLine = () => {
    if (knob === 'ended') later(() => { quiet(); host.close().catch(() => {}); }, 1500);
    if (knob === 'reconnecting') later(() => { quiet(); hub.offline = true; hub.sever(); }, 1200);
  };
  async function speak() {
    quiet();
    const next = await app.createSession({
      kind: 'listen', a: { lang: 'en' }, b: { lang: listenerLang() }, input: { type: 'none' },
      mode: 'chunked', turn: 'auto', overrides: { transcribeOnly: true },
    });
    if (stopped) { next.stop?.()?.catch?.(() => {}); return; }
    session = next;
    languages = /** @type {any} */ (next.constructor).languages?.() || languages;
    offs = [next.on('segment', (seg) => {
      host.publish(seg);
      if (seg.source.final && !finals.has(seg.id)) { finals.add(seg.id); if (finals.size === 1) afterFirstLine(); }
    })];
    next.start();
  }
  host.on('audience', (totals) => {
    if (started || knob === 'waiting' || !totals.total) return;
    started = true;
    later(speak, 1500);
  });
  return {
    transport,
    /** The listener changed language: the sample continues with lines that exist in that language. */
    restart() { if (started && !stopped && knob !== 'ended' && knob !== 'reconnecting') later(speak, 600); },
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      quiet();
      host.close().catch(() => {});
    },
    get languages() { return languages; },
  };
}

/**
 * @param {typeof import('../../../app.js').app} app
 * @param {{code: string, lang: string, via: 'peer'|'hub', boxUrl?: string, knob: string}} opts
 */
async function openRoom(app, opts) {
  appRef = app;
  const mods = await loadRooms();
  const demo = Boolean(app.demo);
  const room = {
    mods, demo, code: opts.code, lang: opts.lang, via: opts.via,
    /** @type {any} */ guest: null, /** @type {any} */ sample: null,
    /** @type {import('../../../rooms/protocol.js').GuestState} */ state: 'connecting',
    /** @type {any} */ info: null, /** @type {any} */ error: null, /** @type {any} */ retry: null,
    endReason: '', left: false,
    /** @type {Line[]} */ lines: [], /** @type {Map<string, Line>} */ byId: new Map(),
    /** @type {{id: string, text: string, lang: string}|null} */ interim: null,
    /** @type {Line[]} */ queue: [], pumping: false, langEpoch: 0,
    /** @type {any} */ session: null, sessionKey: '', /** @type {Array<() => void>} */ sessionOffs: [],
    /** @type {Map<string, Line>} */ bySeg: new Map(), /** @type {any} */ mtError: null,
    speak: false, speechAbort: new AbortController(), speechWaiting: 0, speech: Promise.resolve(),
    showOriginal: false,
    /** @type {Array<() => void>} */ offs: [], /** @type {any} */ view: null,
  };
  live = room;
  try {
    if (demo) room.sample = await sampleSpeaker(app, mods, opts.code, opts.knob, () => room.lang);
  } catch (err) {
    console.warn('[rooms] sample speaker failed', err);
  }
  if (live !== room) { room.sample?.stop(); return room; }
  const transport = room.sample ? room.sample.transport : makeTransport(app, mods, { via: opts.via, boxUrl: opts.boxUrl, lang: opts.lang });
  const guest = new mods.protocol.RoomGuest(transport);
  room.guest = guest;
  room.offs = [
    guest.on('state', (state) => {
      room.state = state;
      if (state === 'live') { room.retry = null; room.error = null; app.keepAwake(); }
      if (state === 'ended' || state === 'error') { room.interim = null; app.allowSleep(); }
      room.view?.state();
    }),
    guest.on('hello', (info) => { room.info = info; room.view?.state(); }),
    guest.on('seg', (seg) => onSegment(room, seg)),
    guest.on('end', ({ reason }) => { room.endReason = reason || 'closed'; room.view?.state(); }),
    guest.on('retry', (retry) => { room.retry = retry; room.view?.state(); }),
    guest.on('error', (err) => { room.error = err; room.view?.state(); }),
  ];
  connect(room);
  return room;
}

/** @param {any} room */
function connect(room) {
  room.error = null;
  room.endReason = '';
  room.left = false;
  room.state = 'connecting';
  room.view?.state();
  room.guest.join(room.code, { lang: room.lang }).catch((err) => {
    if (err?.code === 'left' || live !== room) return;
    room.error = err;
    room.state = 'error';
    room.view?.state();
  });
}

/** @param {any} room @param {import('../../../rooms/protocol.js').RoomSegment} seg */
function onSegment(room, seg) {
  if (!seg.final) {
    room.interim = { id: seg.id, text: seg.text, lang: seg.lang };
    room.view?.interim();
    return;
  }
  if (room.interim?.id === seg.id) { room.interim = null; room.view?.interim(); }
  /** @type {Line|undefined} */
  let line = room.byId.get(seg.id);
  if (line) {
    if (line.src.text === seg.text) return;
    line.src = { lang: seg.lang, text: seg.text };      // the speaker's device corrected a finished sentence
    line.tgt = null;
    line.adaptations = [];
  } else {
    line = { id: seg.id, seq: seg.seq, ts: seg.ts, src: { lang: seg.lang, text: seg.text }, tgt: null, status: 'pending', adaptations: [], backlog: Boolean(seg.backlog) };
    room.byId.set(seg.id, line);
    room.lines.push(line);
  }
  line.tr = seg.tr;
  line.status = 'pending';
  if (!room.queue.includes(line)) room.queue.push(line);
  room.view?.line(line);
  pump(room);
}

/** Translate queued lines one at a time, in the order they were said. @param {any} room */
async function pump(room) {
  if (room.pumping) return;
  room.pumping = true;
  try {
    while (live === room && room.queue.length) {
      /** @type {Line} */
      const line = room.queue[0];
      const epoch = room.langEpoch;
      await translate(room, line);
      if (live !== room) return;
      if (epoch !== room.langEpoch) continue;       // my language changed meanwhile: do this line again, for the new one
      room.queue.shift();
      room.view?.line(line);
      room.view?.notice();
      if (line.status !== 'failed' && !line.backlog) say(room, line);
    }
  } finally {
    room.pumping = false;
  }
}

/** @param {any} room @param {Line} line */
async function translate(room, line) {
  const mine = room.lang;
  if (line.tr?.text && sameLanguage(line.tr.lang, mine)) {
    line.tgt = { lang: mine, text: line.tr.text };
    line.status = 'done';
    return;
  }
  if (sameLanguage(line.src.lang, mine)) {
    line.tgt = null;
    line.status = 'same';
    return;
  }
  try {
    const session = await translator(room);
    const seg = await session.pushText(line.src.text, 'a');
    if (seg?.target?.text && seg.target.final !== false && !seg.target.error) {
      room.bySeg.set(seg.id, line);
      adopt(room, line, seg);
      line.status = 'done';
      room.mtError = null;
    } else {
      line.status = 'failed';
      room.mtError ||= new AppError('empty-translation');
    }
  } catch (err) {
    console.warn('[rooms] translation failed', err);
    line.status = 'failed';
    room.mtError = err;
  }
}

/** The on-device translator for the room's language → mine. @param {any} room */
async function translator(room) {
  const from = room.info?.lang || 'auto';
  const key = `${from}>${room.lang}`;
  if (room.session && room.sessionKey === key) return room.session;
  dropTranslator(room);
  const session = await appRef.createSession({
    kind: 'text', a: { lang: from }, b: { lang: room.lang }, input: { type: 'none' }, mode: 'chunked', turn: 'manual',
  });
  room.session = session;
  room.sessionKey = key;
  room.sessionOffs = [
    // Enrichments (localised quantities, a Latin-letter reading) may arrive after the translation itself.
    session.on('segment', (seg) => {
      const line = room.bySeg.get(seg.id);
      if (!line || !seg.target?.final) return;
      adopt(room, line, seg);
      room.view?.line(line);
    }),
    session.on('error', (err) => { room.mtError = err; }),
  ];
  return session;
}

/** @param {any} room */
function dropTranslator(room) {
  for (const off of room.sessionOffs) off();
  room.sessionOffs = [];
  const old = room.session;
  room.session = null;
  room.sessionKey = '';
  room.bySeg.clear();
  old?.stop?.({ drain: false })?.catch?.(() => {});
}

/** @param {any} room @param {Line} line @param {import('../../../types.js').Segment} seg */
function adopt(room, line, seg) {
  line.tgt = { lang: seg.target.lang, text: seg.target.text, roman: seg.target.roman };
  line.adaptations = Array.isArray(seg.adaptations) ? seg.adaptations : [];
  if (room.demo && !line.adaptations.length && appRef.adapt) {
    // The scripted translator returns text only; quantities are localised for real, for this listener's language.
    try {
      const mine = appRef.prefs();
      const region = appRef.langs?.getLang(seg.target.lang)?.region;
      const locale = appRef.langs?.localeFor(seg.target.lang, region) || seg.target.lang;
      const prefs = appRef.adapt.defaultPrefs(locale, mine.timeZone);
      line.adaptations = appRef.adapt.adapt(line.src.text, line.src.lang, prefs, { rates: appRef.rates, now: new Date(), srcRegion: 'US' });
    } catch { line.adaptations = []; }
  }
}

/** Read a finished line aloud on this device. @param {any} room @param {Line} line */
function say(room, line) {
  if (!room.speak || room.demo) return;
  const text = line.tgt?.text || line.src.text;
  const lang = line.tgt?.lang || line.src.lang;
  const signal = room.speechAbort.signal;
  room.speechWaiting += 1;
  room.speech = room.speech.then(async () => {
    const skip = room.speechWaiting > MAX_SPOKEN_WAITING;
    room.speechWaiting -= 1;
    if (skip || signal.aborted || live !== room) return;
    try {
      const engines = await appRef.engines();
      const tts = engines.requireEngine('tts', store, { lang });
      const voice = store.get('audio.voices')?.[lang];
      await tts.speak(text, lang, { rate: Number(store.get('audio.rate')) || 1, ...(voice ? { voice } : {}), signal });
    } catch (err) {
      if (signal.aborted || live !== room) return;
      console.warn('[rooms] could not read aloud', err);
      const voiceless = err?.code === 'unsupported-language' || err?.code === 'not-supported';
      setSpeak(room, false);
      appRef.toast.bad(appRef.errorText(voiceless ? new AppError('no-voice', err.message, { lang }) : err?.code ? err : new AppError('tts-failed')));
    }
  });
}

/** @param {any} room @param {boolean} on */
function setSpeak(room, on) {
  room.speak = on;
  store.set('rooms.speak', on);
  if (!on) {
    room.speechAbort.abort();
    room.speechAbort = new AbortController();
    room.speechWaiting = 0;
  }
  room.view?.tools();
}

/** @param {any} room @param {string} lang */
function setLanguage(room, lang) {
  if (sameLanguage(lang, room.lang)) return;
  room.lang = lang;
  room.langEpoch += 1;
  room.mtError = null;
  dropTranslator(room);          // lines already shown stay as they are; only what comes next is in the new language
  room.guest?.setLang(lang);
  room.sample?.restart();
  room.view?.tools();
  room.view?.notice();
}

/** Lines that could not be translated go through the queue again. @param {any} room */
function retryFailed(room) {
  room.mtError = null;
  for (const line of room.lines) {
    if (line.status !== 'failed') continue;
    line.status = 'pending';
    if (!room.queue.includes(line)) room.queue.push(line);
    room.view?.line(line);
  }
  room.queue.sort((x, y) => x.seq - y.seq);
  room.view?.notice();
  pump(room);
}

function teardown() {
  const room = live;
  if (!room) return;
  live = null;
  room.view = null;
  for (const off of room.offs) off();
  room.offs = [];
  try { room.guest?.leave(); } catch { /* already gone */ }
  dropTranslator(room);
  room.speechAbort.abort();
  room.sample?.stop();
  appRef?.allowSleep();
}

/** @param {any} room @returns {import('../../../types.js').Segment[]} */
function exportSegments(room) {
  const start = room.info?.startedAt || room.lines[0]?.ts || 0;
  const lines = room.lines.filter((line) => line.status === 'done' || line.status === 'same');
  return lines.map((line, index) => {
    const t0 = Math.max(0, line.ts - start);
    const next = lines[index + 1] ? Math.max(t0 + 500, lines[index + 1].ts - start) : t0 + 4000;
    return /** @type {any} */ ({
      id: line.id, seq: index + 1, side: 'b', t0, t1: Math.min(next, t0 + 7000),
      source: { lang: line.src.lang, text: line.src.text, final: true },
      target: { lang: line.tgt?.lang || line.src.lang, text: line.tgt?.text || line.src.text, final: true, roman: line.tgt?.roman },
      adaptations: line.adaptations, terms: null, tm: null, verify: null, notes: [], ms: {},
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------------------------------------------

/**
 * @param {HTMLElement} root
 * @param {import('../../shell.js').ViewContext} ctx
 */
export async function mountGuest(root, ctx) {
  const { app, scope, route } = ctx;
  appRef = app;
  let alive = true;
  scope.add(() => { alive = false; });
  const typed = route.params[0] || '';
  if (!typed) { app.router.replace('rooms'); return; }
  const code = await readCode(typed);
  if (!alive) return;
  if (live && live.code !== code) teardown();
  scope.add(() => { if (live) { live.view = null; life.hold(); } });

  if (!code) { showBadCode(); return; }
  if (live) { life.claim(); showRoom(); } else showSetup();

  function showBadCode() {
    mount(root, h('div.rooms-join', [h('div.empty', [
      h('div.empty-art', [icon('alert')]),
      h('h2.empty-title', t('rooms.join.badTitle')),
      h('p', t('rooms.join.badBody')),
      h('a.btn.btn-primary', { href: '#/rooms' }, t('rooms.join.enterCode')),
    ])]));
  }

  // ---- first step: which language? ------------------------------------------------------------
  function showSetup() {
    let lang = defaultListenerLang(app, route.query.get('lang') || '');
    // The sample speaker talks English: start the sample in another language, so there is something to translate.
    if (app.demo && lang === 'en' && !route.query.get('lang')) lang = store.get('langs.b') && store.get('langs.b') !== 'en' ? store.get('langs.b') : 'hi';
    let joining = false;
    const langSlot = h('div.rooms-wide');
    const joinButton = h('button.btn.btn-grad.btn-lg.btn-block', { type: 'button', onclick: join });
    const problem = h('div.rooms-wide', { 'aria-live': 'polite' });

    function renderLang() {
      mount(langSlot, h('button.langbtn.side-a.rooms-langbtn', {
        type: 'button', 'aria-label': t('rooms.join.langLabel', { language: i18n.langName(lang) }),
        onclick: async () => {
          const picked = await app.pickLanguage({ value: lang, side: 'a', title: t('rooms.join.langTitle') });
          if (!picked || !alive) return;
          lang = picked;
          renderLang();
        },
      }, [
        h('span.langdot', { 'aria-hidden': 'true' }, langBadge(lang)),
        h('span.langbtn-text', [h('span.langbtn-role', t('rooms.join.lang')), h('span.langbtn-name', { lang }, autonym(app, lang))]),
        icon('chevron-down', { class: 'icon-sm' }),
      ]));
    }
    function renderButton() {
      mount(joinButton, joining ? [h('span.spinner', { 'aria-hidden': 'true' }), t('rooms.join.joining')] : [t('rooms.join.enter'), icon('arrow-right', { class: 'flip-rtl' })]);
      joinButton.toggleAttribute('disabled', joining);
    }

    async function join() {
      if (joining) return;
      joining = true;
      renderButton();
      mount(problem, []);
      try {
        const box = route.query.get('box') || '';
        const room = await openRoom(app, {
          code, lang, knob: app.demo ? route.query.get('demo') || '' : '',
          via: route.query.get('via') === 'box' ? 'hub' : 'peer',
          boxUrl: /^(https?|wss?):\/\//i.test(box) ? box : undefined,
        });
        // This tap is the gesture browsers want before a page may speak: honour "read aloud" from last time.
        if (store.get('rooms.speak')) room.speak = true;
        if (alive) showRoom(); else life.hold();
      } catch (err) {
        console.warn('[rooms] could not join', err);
        joining = false;
        if (!alive) return;
        renderButton();
        mount(problem, banner('bad', roomErrorText(err)));
      }
    }

    mount(root, h('div.rooms-join', [h('section.card.rooms-join-card', { 'aria-labelledby': 'rooms-join-title' }, [
      h('div.rooms-join-art', { 'aria-hidden': 'true' }, [icon('broadcast')]),
      app.demo ? h('span.chip.chip-grad', [icon('sparkles'), t('rooms.demoBadge')]) : null,
      h('h2.rooms-join-title', { id: 'rooms-join-title' }, t('rooms.join.invited')),
      h('p.muted.rooms-join-lead', t('rooms.join.invitedLead')),
      h('div.rooms-join-code', [h('span.h-label', t('rooms.invite.codeLabel')), codeMark(code)]),
      langSlot,
      problem,
      joinButton,
      h('p.hint.rooms-assure', [icon('shield', { class: 'icon-sm' }), h('span', t('rooms.join.free'))]),
      h('a.btn.btn-ghost.btn-sm', { href: '#/rooms' }, t('rooms.join.other')),
    ])]));
    renderLang();
    renderButton();
  }

  // ---- in the room ----------------------------------------------------------------------------
  function showRoom() {
    const room = live;
    const title = h('h2.rooms-listen-name', { tabindex: '-1' });
    const chip = h('span');
    const tools = h('div.rooms-listen-tools');
    const notice = h('div.rooms-listen-notice', { 'aria-live': 'polite' });
    const captions = h('div.captions.rooms-captions', { 'aria-live': 'polite', 'aria-relevant': 'additions text' });
    const stateSlot = h('div.rooms-listen-state');
    const now = h('div.rooms-now', { hidden: true });
    const leaveSlot = h('div');
    mount(root, h('div.rooms-listen', [
      h('header.rooms-listen-head', [h('div.rooms-listen-title', [h('div.rooms-listen-id', [title, chip]), leaveSlot]), tools]),
      notice, captions, stateSlot, now,
    ]));

    mount(leaveSlot, h('button.btn.btn-outline', { type: 'button', onclick: leave }, t('rooms.listen.leave')));
    const atBottom = () => innerHeight + scrollY >= document.documentElement.scrollHeight - 200;
    const toBottom = () => scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });

    function leave() {
      room.left = true;
      room.guest.leave();
      room.speechAbort.abort();                 // stop reading aloud; the preference itself is kept
      room.speechAbort = new AbortController();
      room.speechWaiting = 0;
      app.allowSleep();
      renderState();
    }

    async function openExport() {
      const { openExportSheet } = await import('../../components/exportsheet.js');
      openExportSheet(app, { segments: exportSegments(room), title: room.info?.name || t('rooms.export.title'), name: room.info?.name || room.code });
    }

    function renderTools() {
      const scale = SCALES.includes(store.get('rooms.captionScale')) ? store.get('rooms.captionScale') : 1;
      captions.style.setProperty('--rooms-cap-scale', String(scale));
      const index = SCALES.indexOf(scale);
      const resize = (step) => { store.set('rooms.captionScale', SCALES[Math.min(SCALES.length - 1, Math.max(0, index + step))]); renderTools(); };
      mount(tools, [
        h('button.langbtn.side-a.rooms-langbtn', {
          type: 'button', 'aria-label': t('rooms.listen.langLabel', { language: i18n.langName(room.lang) }),
          onclick: async () => {
            const picked = await app.pickLanguage({ value: room.lang, side: 'a', title: t('rooms.join.langTitle') });
            if (picked && live === room) setLanguage(room, picked);
          },
        }, [
          h('span.langdot', { 'aria-hidden': 'true' }, langBadge(room.lang)),
          h('span.langbtn-text', [h('span.langbtn-role', t('rooms.listen.lang')), h('span.langbtn-name', { lang: room.lang }, autonym(app, room.lang))]),
          icon('chevron-down', { class: 'icon-sm' }),
        ]),
        h('div.cluster.rooms-listen-toggles', [
          h('button.btn.rooms-tool', {
            type: 'button', 'aria-pressed': String(room.speak), title: t('rooms.listen.speakHint'),
            onclick: () => setSpeak(room, !room.speak),
          }, [icon(room.speak ? 'volume' : 'volume-x'), h('span.rooms-tool-label', t('rooms.listen.speak'))]),
          h('button.btn.rooms-tool', {
            type: 'button', 'aria-pressed': String(room.showOriginal), title: t('rooms.listen.originalHint'),
            onclick: () => { room.showOriginal = !room.showOriginal; renderTools(); for (const line of room.lines) renderLine(line, true); },
          }, [icon('languages'), h('span.rooms-tool-label', t('rooms.listen.original'))]),
          h('div.seg.rooms-size', { role: 'group', 'aria-label': t('rooms.listen.size') }, [
            h('button', { type: 'button', disabled: index <= 0, 'aria-label': t('rooms.listen.smaller'), title: t('rooms.listen.smaller'), onclick: () => resize(-1) }, [h('span.rooms-size-a.is-small', { 'aria-hidden': 'true' }, t('rooms.listen.sizeGlyph'))]),
            h('button', { type: 'button', disabled: index >= SCALES.length - 1, 'aria-label': t('rooms.listen.larger'), title: t('rooms.listen.larger'), onclick: () => resize(1) }, [h('span.rooms-size-a.is-large', { 'aria-hidden': 'true' }, t('rooms.listen.sizeGlyph'))]),
          ]),
        ]),
      ]);
    }

    /** @type {Map<string, HTMLElement>} */
    const rows = new Map();
    /** @param {Line} line @param {boolean} [quiet] no scrolling (a bulk re-render) */
    function renderLine(line, quiet = false) {
      const stick = !quiet && atBottom();
      let row = rows.get(line.id);
      if (!row) {
        if (quiet) return;                      // a row that has scrolled out of the kept window
        row = h('div.cap.rooms-cap', { 'data-id': line.id });
        rows.set(line.id, row);
        captions.appendChild(row);
        if (rows.size > MAX_ROWS) {
          const [oldest, node] = rows.entries().next().value;
          node.remove();
          rows.delete(oldest);
        }
        renderState();
      }
      const translated = line.status === 'done' && line.tgt;
      const shown = translated ? line.tgt : line.src;
      row.classList.toggle('is-pending', line.status === 'pending');
      row.setAttribute('aria-busy', String(line.status === 'pending'));   // announce the translation, not the original first
      const chips = [
        ...line.adaptations.map((ad) => adaptationChip(ad)).filter(Boolean),
        line.status === 'failed' ? h('span.chip.chip-warn', [icon('alert'), t('rooms.listen.untranslated')]) : null,
      ].filter(Boolean);
      mount(row, [
        h('p.cap-tgt', { lang: shown.lang, dir: 'auto' }, shown.text),
        translated && room.showOriginal ? h('p.cap-src', { lang: line.src.lang, dir: 'auto' }, line.src.text) : null,
        chips.length ? h('div.cluster.rooms-cap-chips', chips) : null,
      ]);
      if (stick) toBottom();
    }

    function renderInterim() {
      const stick = atBottom();
      const interim = room.state === 'live' || room.state === 'reconnecting' ? room.interim : null;
      now.hidden = !interim;
      if (interim) {
        mount(now, [
          h('span.rooms-now-mark', { 'aria-hidden': 'true' }, [icon('mic', { class: 'icon-sm' })]),
          h('span.sr-only', t('rooms.listen.speakingNow')),
          h('p.rooms-now-text', { lang: interim.lang, dir: 'auto' }, interim.text),
        ]);
      }
      renderState();
      if (stick && interim) toBottom();
    }

    function renderNotice() {
      const items = [];
      if (room.state === 'reconnecting') {
        items.push(banner('warn', room.retry
          ? t('rooms.listen.reconnectingTry', { attempt: fmt.number(room.retry.attempt), of: fmt.number(room.retry.of) })
          : t('rooms.listen.reconnecting')));
      }
      const failed = room.lines.some((line) => line.status === 'failed');
      if (failed && room.mtError) {
        const err = room.mtError;
        const needsSettings = ['key-missing', 'key-invalid', 'unsupported-language', 'local-only', 'pair-unavailable'].includes(err?.code);
        items.push(banner('bad', `${err?.code ? app.errorText(err) : t('rooms.listen.mtFailed')} ${t('rooms.listen.mtFallback')}`, [
          h('button.btn.btn-sm.btn-outline', { type: 'button', onclick: () => retryFailed(room) }, [icon('refresh', { class: 'icon-sm' }), t('common.retry')]),
          needsSettings ? h('a.btn.btn-sm.btn-ghost', { href: '#/settings/engines' }, t('common.openSettings')) : null,
        ]));
      }
      if (room.demo && room.sample?.languages?.length && !room.sample.languages.includes(room.lang) && !sameLanguage(room.lang, 'en')) {
        items.push(banner('info', t('rooms.demo.languages', { languages: fmt.list(room.sample.languages.map((code) => autonym(app, code))) })));
      }
      mount(notice, items);
    }

    function renderState() {
      const state = room.state;
      const name = room.info?.name || '';
      mount(title, name ? h('span', { lang: room.info.lang, dir: 'auto' }, name) : t('rooms.listen.untitled'));
      const ended = state === 'ended';
      const chipOf = {
        connecting: () => h('span.chip', [h('span.spinner.rooms-chip-spin', { 'aria-hidden': 'true' }), t('status.connecting')]),
        reconnecting: () => h('span.chip.chip-warn', [h('span.spinner.rooms-chip-spin', { 'aria-hidden': 'true' }), t('status.reconnecting')]),
        live: () => h('span.chip.chip-ok.rooms-live', [h('span.rooms-live-dot', { 'aria-hidden': 'true' }), t('status.live')]),
        ended: () => h('span.chip', [icon('check'), t(room.left ? 'rooms.listen.leftChip' : 'rooms.listen.endedChip')]),
        error: () => h('span.chip.chip-bad', [icon('alert'), t('rooms.listen.errorChip')]),
      }[state] || (() => null);
      mount(chip, chipOf());
      leaveSlot.hidden = state === 'ended' || state === 'error';
      tools.hidden = ended || state === 'error';

      const empty = rows.size === 0;
      const speaker = room.info?.lang ? autonym(app, room.info.lang) : '';
      /** @type {any} */ let body = null;
      if (state === 'connecting' || (state === 'reconnecting' && empty)) {
        body = h('div.rooms-wait', { role: 'status' }, [
          h('div.spinner.rooms-wait-spin', { 'aria-hidden': 'true' }),
          h('div.empty-title', t('rooms.listen.joining')),
          codeMark(room.code),
          h('div.rooms-wait-lines', { 'aria-hidden': 'true' }, [h('div.skeleton'), h('div.skeleton'), h('div.skeleton')]),
        ]);
      } else if (state === 'live' && empty && !room.interim) {
        body = h('div.empty.rooms-waiting', { role: 'status' }, [
          h('div.empty-art.rooms-waiting-art', [icon('ear')]),
          h('div.empty-title', t('rooms.listen.waitingTitle')),
          h('p', speaker ? t('rooms.listen.waitingBody', { language: speaker, mine: autonym(app, room.lang) }) : t('rooms.listen.waitingBodyPlain')),
        ]);
      } else if (state === 'error') {
        body = h('div.card.rooms-end', { role: 'alert' }, [
          h('div.avatar-mark.rooms-end-bad', [icon('alert')]),
          h('div.rooms-end-main', [h('div.card-title', t('rooms.listen.errorTitle')), h('p.card-sub', roomErrorText(room.error))]),
          h('div.cluster.rooms-end-actions', [
            h('button.btn.btn-primary', { type: 'button', onclick: () => connect(room) }, [icon('refresh', { class: 'icon-sm' }), t('common.retry')]),
            h('a.btn.btn-outline', { href: '#/rooms' }, t('rooms.join.enterCode')),
            rows.size ? h('button.btn.btn-ghost', { type: 'button', onclick: openExport }, [icon('download', { class: 'icon-sm' }), t('common.export')]) : null,
          ]),
        ]);
      } else if (ended) {
        const reason = room.left ? 'left' : room.endReason === 'full' ? 'full' : 'closed';
        body = h('div.card.card-tint.rooms-end', { role: 'status' }, [
          h('div.avatar-mark', [icon(reason === 'full' ? 'users' : 'check-circle')]),
          h('div.rooms-end-main', [
            h('div.card-title', t(`rooms.ended.${reason}Title`)),
            h('p.card-sub', t(rows.size ? `rooms.ended.${reason}Body` : `rooms.ended.${reason}BodyEmpty`, { count: room.lines.length })),
          ]),
          h('div.cluster.rooms-end-actions', [
            rows.size ? h('button.btn.btn-primary', { type: 'button', onclick: openExport }, [icon('download', { class: 'icon-sm' }), t('rooms.ended.export')]) : null,
            reason !== 'closed' ? h('button.btn.btn-outline', { type: 'button', onclick: () => connect(room) }, t(reason === 'full' ? 'common.retry' : 'rooms.ended.rejoin')) : null,
            h('a.btn.btn-ghost', { href: '#/rooms' }, t('rooms.ended.back')),
          ]),
        ]);
      }
      const stick = atBottom() && !empty;
      mount(stateSlot, body || []);
      captions.hidden = empty;
      now.hidden = !(room.interim && (state === 'live' || state === 'reconnecting'));
      renderNotice();
      if (stick && body) toBottom();
    }

    room.view = { state: renderState, line: renderLine, interim: renderInterim, notice: renderNotice, tools: renderTools };
    scope.on(document, 'visibilitychange', () => { if (!document.hidden && live === room && room.state === 'live') app.keepAwake(); });
    renderTools();
    for (const line of room.lines.slice(-MAX_ROWS)) renderLine(line);
    renderInterim();
    // The Join button that was just pressed is gone: continue from the room's title.
    if (!document.activeElement || document.activeElement === document.body) title.focus({ preventScroll: true });
  }
}
