/** Rooms — the speaker's side: the invitation (QR, code, link), the audience, my live transcript, the microphone. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { copyText, share, uid } from '../../../core/util.js';
import { parseHash } from '../../../core/router.js';
import { icon } from '../../icons.js';
import { micButton, statusText } from '../../components/controls.js';
import { autonym, banner, codeMark, langName, lifeline, loadRooms, makeTransport, qrSvg, shareBase } from './shared.js';

/**
 * @typedef {{id: string, text: string, lang: string, final: boolean, typed: boolean, at: number}} HostLine
 * @typedef {{name: string, code: string, lang: string, lines: number, peak: number, durationMs: number, startedAt: number, transcript: HostLine[]}} RoomSummary
 */

/** Listeners who "join" a sample room, so the host screen can be seen alive without a network: [language, after ms]. */
const SAMPLE_AUDIENCE = /** @type {Array<[string, number]>} */ ([['hi', 1600], ['ta', 2500], ['hi', 3300], ['es', 4400], ['hi', 5600], ['ar', 7000], ['ta', 8600]]);

/** The room this device is hosting. It lives here, not in the view, so it survives a re-mount (interface language change). @type {any} */
let live = null;
/** @type {RoomSummary|null} */
let summary = null;
/** @type {typeof import('../../../app.js').app|null} */
let appRef = null;
const life = lifeline(() => teardown());

export const hasLiveRoom = () => Boolean(live);
export const lastSummary = () => summary;
export const forgetSummary = () => { summary = null; };

/**
 * A finished room's transcript in the shape the export sheet takes.
 * @param {RoomSummary} room
 * @returns {import('../../../types.js').Segment[]}
 */
export function summarySegments(room) {
  return room.transcript.filter((line) => line.final).map((line, index, all) => {
    const t0 = Math.max(0, line.at - room.startedAt);
    const next = all[index + 1] ? Math.max(t0 + 500, all[index + 1].at - room.startedAt) : t0 + 4000;
    return /** @type {any} */ ({
      id: line.id, seq: index + 1, side: 'a', t0, t1: Math.min(next, t0 + 7000),
      source: { lang: line.lang, text: line.text, final: true },
      target: { lang: line.lang, text: line.text, final: true },
      adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
    });
  });
}

/**
 * Open a room on this device.
 * @param {typeof import('../../../app.js').app} app
 * @param {{name: string, lang: string, via: 'peer'|'hub', audience?: number}} opts  audience: sample listeners (demo only)
 */
export async function startRoom(app, opts) {
  if (live) return live;
  appRef = app;
  const mods = await loadRooms();
  const demo = Boolean(app.demo);
  const hub = demo ? new mods.transports.LoopbackHub() : null;
  const transport = hub ? new mods.transports.LoopbackTransport(hub) : makeTransport(app, mods, { via: opts.via, lang: opts.lang });
  const host = new mods.protocol.RoomHost(transport);
  const code = await host.open({ name: opts.name, lang: opts.lang });
  let url = mods.protocol.roomUrl(code, shareBase());
  if (!demo && opts.via === 'hub') {
    // Listeners must meet on the same box: say so in the link (and where it is, when the app is not served by it).
    const box = String(app.store.get('engines.boxUrl') || '').replace(/\/+$/, '');
    url += `?via=box${box && box !== location.origin ? `&box=${encodeURIComponent(box)}` : ''}`;
  }
  const room = {
    mods, hub, host, code, url, demo, name: opts.name, lang: opts.lang, via: opts.via, startedAt: Date.now(),
    /** @type {HostLine[]} */ lines: [],
    /** @type {Map<string, HostLine>} */ byId: new Map(),
    audience: host.totals, peak: 0, everJoined: false, inviteOpen: true,
    /** @type {any} */ session: null, /** @type {Array<() => void>} */ offs: [],
    /** @type {import('../../../types.js').SessionState} */ state: { phase: 'idle', side: null },
    running: false, spoke: false, /** @type {any} */ micError: null, lastSignalToast: 0, /** @type {string|null} */ pendingLeave: null,
    /** @type {any[]} */ timers: [], /** @type {any[]} */ sampleGuests: [],
    /** @type {any} */ view: null,
  };
  host.on('audience', (totals) => {
    if (live !== room) return;
    const grew = totals.total > room.audience.total;
    room.audience = totals;
    room.peak = Math.max(room.peak, totals.total);
    if (totals.total > 0 && !room.everJoined) { room.everJoined = true; room.inviteOpen = false; }
    room.view?.audience(grew);
  });
  host.on('error', (err) => {
    if (live !== room || err?.code === 'version') return;
    console.warn('[rooms] host link trouble', err);
    if (Date.now() - room.lastSignalToast < 30000) return;
    room.lastSignalToast = Date.now();
    app.toast(t('rooms.host.signalLost'), { tone: 'warn', duration: 8000 });
  });
  live = room;
  addEventListener('hashchange', guardRoute, true);
  addEventListener('beforeunload', guardUnload);
  app.keepAwake();
  if (demo) {
    sampleAudience(room, opts.audience);
    // The sample speaker starts by itself, so the screen can be seen working without a microphone.
    room.timers.push(setTimeout(() => { if (live === room && !room.running) toggleMic(); }, 1200));
  }
  return room;
}

/**
 * Leaving the screen would cut every listener off, so moving to another part of the app asks first. Where the
 * browser runs this (capture) listener before the router's, the router never sees the navigation; where it does
 * not, the room screen is put back at once and then asks. Either way the room itself is untouched until "End room".
 * @param {Event} event
 */
function guardRoute(event) {
  const room = live;
  if (!room || parseHash(location.hash).name === 'rooms') return;
  event.stopImmediatePropagation();
  const target = location.hash;
  history.replaceState(null, '', '#/rooms');
  if (room.view) { room.view.askLeave(target); return; }
  room.pendingLeave = target;
  appRef.router.replace('rooms');
}

/** Closing or reloading the page ends the room too: let the browser ask. @param {BeforeUnloadEvent} event */
function guardUnload(event) {
  if (!live) return;
  event.preventDefault();
  event.returnValue = '';
}

/** @param {any} room @param {number} [count] */
function sampleAudience(room, count) {
  const list = SAMPLE_AUDIENCE.slice(0, Number.isFinite(count) ? Math.max(0, /** @type {number} */ (count)) : SAMPLE_AUDIENCE.length);
  for (const [lang, after] of list) {
    room.timers.push(setTimeout(() => {
      if (live !== room) return;
      const guest = new room.mods.protocol.RoomGuest(new room.mods.transports.LoopbackTransport(room.hub));
      room.sampleGuests.push(guest);
      guest.join(room.code, { lang }).catch(() => {});
    }, after));
  }
}

/** @param {any} room @param {{id: string, text: string, lang: string, final: boolean, typed?: boolean}} entry */
function record(room, entry) {
  let line = room.byId.get(entry.id);
  if (!line) {
    line = { id: entry.id, text: '', lang: entry.lang, final: false, typed: Boolean(entry.typed), at: Date.now() };
    room.byId.set(entry.id, line);
    room.lines.push(line);
  }
  line.text = entry.text;
  line.final = entry.final;
  line.lang = entry.lang;
  room.view?.line(line);
}

async function ensureSession() {
  const room = live;
  if (room.session) return room.session;
  const session = await appRef.createSession({
    kind: 'listen', a: { lang: room.lang }, b: { lang: room.lang }, input: { type: 'mic' },
    mode: 'chunked', turn: 'auto', overrides: { transcribeOnly: true },
  });
  if (live !== room) { session.stop?.({ drain: false })?.catch?.(() => {}); throw new Error('room closed'); }
  room.session = session;
  room.offs = [
    session.on('segment', (seg) => {
      const text = String(seg?.source?.text || '');
      if (!text.trim()) return;
      room.spoke = true;
      record(room, { id: seg.id, text, lang: seg.source.lang || room.lang, final: seg.source.final !== false });
      room.host.publish(seg);
    }),
    session.on('state', (next) => {
      room.state = next;
      if (next.phase === 'idle' || next.phase === 'error') room.running = false;
      if (next.phase === 'listening') room.micError = null;
      room.view?.state();
    }),
    session.on('level', ({ rms }) => room.view?.level(rms)),
    session.on('error', (err) => {
      room.micError = err;
      if (err?.fatal) dropSession(room);
      room.view?.state();
    }),
  ];
  return session;
}

/** @param {any} room */
function dropSession(room) {
  for (const off of room.offs) off();
  room.offs = [];
  const old = room.session;
  room.session = null;
  room.running = false;
  room.state = { phase: 'idle', side: null };
  old?.stop?.({ drain: false })?.catch?.(() => {});
}

/** Start or pause the microphone. */
async function toggleMic() {
  const room = live;
  if (!room) return;
  if (room.running) {
    room.running = false;
    try { await room.session?.stop({ drain: true }); } catch (err) { console.warn('[rooms] pause failed', err); }
    room.view?.state();
    return;
  }
  try {
    room.micError = null;
    room.running = true;
    room.view?.state();
    const session = await ensureSession();
    await session.start();
  } catch (err) {
    if (live !== room) return;
    console.warn('[rooms] microphone did not start', err);
    room.micError = err;
    dropSession(room);
    room.view?.state();
  }
}

/** Release everything the room holds. Listeners are told the room has ended. */
function teardown() {
  const room = live;
  if (!room) return null;
  live = null;
  removeEventListener('hashchange', guardRoute, true);
  removeEventListener('beforeunload', guardUnload);
  dropSession(room);
  for (const timer of room.timers) clearTimeout(timer);
  for (const guest of room.sampleGuests) { try { guest.leave(); } catch { /* already gone */ } }
  appRef?.allowSleep();
  room.view = null;
  room.host.close().catch((err) => console.warn('[rooms] close failed', err));
  return room;
}

/** End the room on purpose and keep a summary for the lobby. */
function endRoom() {
  const room = teardown();
  if (!room) return;
  summary = {
    name: room.name, code: room.code, lang: room.lang, peak: room.peak, startedAt: room.startedAt,
    durationMs: Date.now() - room.startedAt, transcript: room.lines, lines: room.lines.filter((line) => line.final).length,
  };
}

/**
 * @param {HTMLElement} root
 * @param {import('../../shell.js').ViewContext} ctx
 * @param {{onEnded: () => void}} hooks
 */
export function mountHost(root, ctx, hooks) {
  const { app, scope } = ctx;
  const room = live;
  appRef = app;
  life.claim();
  let alive = true;

  const site = `${location.host}${location.pathname.replace(/\/(index\.html)?$/, '')}`;
  const mic = micButton({ label: t('rooms.host.mic.start'), onClick: toggleMic });
  const invite = h('section.card.card-tint.rooms-invite', { 'aria-label': t('rooms.invite.label'), tabindex: '-1' });
  const audience = h('section.rooms-audience', { 'aria-live': 'polite' });
  const transcript = h('div.rooms-transcript', { role: 'group', 'aria-label': t('rooms.host.transcript') });
  const problem = h('div.rooms-dock-problem');
  const status = h('div.dock-status', { role: 'status' });
  const announceInput = /** @type {HTMLInputElement} */ (h('input.input', {
    type: 'text', maxLength: 500, lang: room.lang, dir: 'auto', autocomplete: 'off', enterkeyhint: 'send',
    placeholder: t('rooms.host.announce.placeholder'), 'aria-label': t('rooms.host.announce.label'),
  }));
  const announce = h('form.rooms-announce', { onsubmit: sendAnnouncement }, [
    announceInput,
    h('button.btn.btn-primary.btn-icon', { type: 'submit', 'aria-label': t('rooms.host.announce.send'), title: t('rooms.host.announce.send') }, [icon('send', { class: 'flip-rtl' })]),
  ]);
  const dock = h('div.dock.rooms-dock', [problem, status, h('div.dock-row', [mic.el]), announce]);
  mount(root, h('div.rooms-host', [invite, audience, transcript, dock]));

  // "End room" sits with the audience, not in the top bar: on a phone the bar has no room for a worded button.
  const endButton = h('button.btn.btn-danger.rooms-end-btn', { type: 'button', onclick: () => confirmEnd(null) }, [icon('stop', { class: 'icon-sm' }), t('rooms.host.end')]);

  // ---- invitation -----------------------------------------------------------------------------
  /** @type {SVGElement|null|undefined} */ let qr;
  const qrSlot = h('div.qr.rooms-qr');
  function renderQr() {
    mount(qrSlot, qr ? /** @type {any} */ (qr) : qr === null ? h('div.rooms-qr-missing.small.muted', t('rooms.invite.noQr')) : h('div.skeleton.rooms-qr-wait', { 'aria-hidden': 'true' }));
  }
  qrSvg(room.url).then((svg) => { qr = svg; if (alive) renderQr(); });

  const copyLink = async () => {
    if (await copyText(room.url)) app.toast.ok(t('rooms.invite.copied'));
    else app.toast.bad(t('rooms.invite.copyFailed'));
  };
  const shareLink = () => share({ title: room.name || t('rooms.invite.shareTitle'), text: t('rooms.invite.shareText', { code: room.code }), url: room.url });
  const canShare = typeof navigator.share === 'function';

  let inviteShown = room.inviteOpen;
  function renderInvite() {
    inviteShown = room.inviteOpen;
    invite.classList.toggle('is-compact', !room.inviteOpen);
    const tools = (compact) => [
      h(`button.btn.${compact ? 'btn-ghost.btn-icon' : 'btn-primary'}`, { type: 'button', onclick: copyLink, 'aria-label': compact ? t('rooms.invite.copy') : null, title: compact ? t('rooms.invite.copy') : null }, compact ? [icon('link')] : [icon('link', { class: 'icon-sm' }), t('rooms.invite.copy')]),
      canShare ? h(`button.btn.${compact ? 'btn-ghost.btn-icon' : 'btn-outline'}`, { type: 'button', onclick: shareLink, 'aria-label': compact ? t('common.share') : null, title: compact ? t('common.share') : null }, compact ? [icon('share')] : [icon('share', { class: 'icon-sm' }), t('common.share')]) : null,
      h(`button.btn.${compact ? 'btn-ghost.btn-icon' : 'btn-outline'}`, { type: 'button', onclick: openProjector, 'aria-label': compact ? t('rooms.invite.projector') : null, title: t('rooms.invite.projectorHint') }, compact ? [icon('monitor')] : [icon('monitor', { class: 'icon-sm' }), t('rooms.invite.projector')]),
    ];
    if (!room.inviteOpen) {
      mount(invite, [
        h('div.rooms-invite-mini', [
          h('span.h-label', t('rooms.invite.codeLabel')),
          codeMark(room.code),
        ]),
        h('div.cluster.rooms-invite-tools', [
          ...tools(true),
          h('button.btn.btn-outline.btn-sm', { type: 'button', 'aria-expanded': 'false', onclick: () => { room.inviteOpen = true; renderInvite(); } }, [icon('qr', { class: 'icon-sm' }), t('rooms.invite.show')]),
        ]),
      ]);
      return;
    }
    renderQr();
    mount(invite, [
      qrSlot,
      h('div.rooms-invite-main', [
        room.name ? h('h2.rooms-invite-name', { lang: room.lang, dir: 'auto' }, room.name) : h('h2.rooms-invite-name', t('rooms.invite.title')),
        h('div.rooms-invite-code', [h('span.h-label', t('rooms.invite.codeLabel')), codeMark(room.code, 'span.code.rooms-code.rooms-code-hero')]),
        h('div.cluster.rooms-invite-tools', tools(false)),
        h('p.rooms-invite-how', t('rooms.invite.how', { site })),
        room.everJoined ? h('button.btn.btn-ghost.btn-sm.rooms-invite-hide', { type: 'button', 'aria-expanded': 'true', onclick: () => { room.inviteOpen = false; renderInvite(); } }, [icon('chevron-up', { class: 'icon-sm' }), t('rooms.invite.hide')]) : null,
      ]),
    ]);
  }

  // ---- projector: only the code, for a whole audience -----------------------------------------
  /** @type {HTMLDialogElement|null} */ let projector = null;
  async function openProjector() {
    if (projector) return;
    const big = await qrSvg(room.url);
    if (!alive || projector) return;
    const dialog = /** @type {HTMLDialogElement} */ (h('dialog.rooms-projector', { 'aria-label': t('rooms.invite.projector') }, [
      h('button.btn.btn-ghost.btn-icon.rooms-projector-close', { type: 'button', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => dialog.close() }, [icon('x')]),
      h('div.rooms-projector-body', [
        big ? h('div.qr.rooms-projector-qr', [/** @type {any} */ (big)]) : null,
        h('div.rooms-projector-text', [
          room.name ? h('div.rooms-projector-name', { lang: room.lang, dir: 'auto' }, room.name) : null,
          codeMark(room.code, 'div.code.rooms-projector-code'),
          h('p.rooms-projector-line', t('rooms.projector.line', { site })),
        ]),
      ]),
    ]));
    projector = dialog;
    dialog.addEventListener('close', () => {
      projector = null;
      dialog.remove();
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.requestFullscreen?.().catch(() => {});
  }

  // ---- audience -------------------------------------------------------------------------------
  function renderAudience(grew = false) {
    const { total, byLang } = room.audience;
    const langs = Object.entries(byLang).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
    const spoken = fmt.list(langs.map(([code, count]) => t('rooms.audience.item', { count, language: autonym(app, code) })), 'unit');
    const shown = new Set(Array.from(audience.querySelectorAll('[data-lang]'), (el) => /** @type {HTMLElement} */ (el).dataset.lang));
    mount(audience, [
      h('div.rooms-audience-head', [
        h(`div.rooms-audience-count${grew ? '.is-new' : ''}`, [icon('users'), h('span', t('common.count.listeners', { count: total }))]),
        room.demo ? h('span.chip.chip-grad', [icon('sparkles'), t('rooms.demoBadge')]) : null,
        h('span.grow'),
        endButton,
      ]),
      total
        ? h('div.cluster.rooms-audience-langs', { role: 'group', 'aria-label': spoken }, langs.map(([code, count]) => h(`span.chip.chip-lg.rooms-langchip${shown.has(code) ? '' : '.is-new'}`, { 'data-lang': code, 'aria-hidden': 'true' }, [
          h('span.tnum.strong', fmt.number(count)), langName(app, code),
        ])))
        : h('p.muted.small', t(room.everJoined ? 'rooms.audience.left' : 'rooms.audience.waiting')),
    ]);
    if (inviteShown !== room.inviteOpen) renderInvite();
  }

  // ---- my transcript --------------------------------------------------------------------------
  /** @type {Map<string, HTMLElement>} */
  const rows = new Map();
  const emptyTranscript = h('p.rooms-transcript-empty.muted', t('rooms.host.transcriptEmpty', { language: i18n.langName(room.lang) }));
  /** @param {HostLine} line */
  function renderLine(line) {
    const nearBottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 240;
    let row = rows.get(line.id);
    if (!row) {
      emptyTranscript.remove();
      row = h('p.rooms-line', { lang: line.lang, dir: 'auto' });
      rows.set(line.id, row);
      transcript.appendChild(row);
    }
    row.classList.toggle('is-interim', !line.final);
    mount(row, [line.typed ? h('span.chip.rooms-line-tag', { lang: i18n.locale }, [icon('keyboard'), t('rooms.host.announce.tag')]) : null, line.text]);
    // The dock is sticky, so it is always "in view": scroll the page itself to keep the newest words visible.
    if (nearBottom) scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
  }

  // ---- microphone -----------------------------------------------------------------------------
  function renderState() {
    const { phase } = room.state;
    const nearBottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 240;
    const active = room.running || (phase !== 'idle' && phase !== 'error');
    mic.setPhase(active && phase === 'idle' ? 'connecting' : phase);
    mic.setLabel(t(active ? 'rooms.host.mic.pause' : room.spoke ? 'rooms.host.mic.resume' : 'rooms.host.mic.start'));
    let text;
    if (!active) text = t(room.spoke ? 'rooms.host.status.paused' : 'rooms.host.status.idle');
    else if (phase === 'listening' || phase === 'thinking' || phase === 'speaking') text = t('rooms.host.status.live', { language: i18n.langName(room.lang) });
    else text = statusText(phase === 'idle' ? { phase: 'connecting', side: null } : room.state, { a: room.lang, b: room.lang, kind: 'listen' });
    status.textContent = text;
    const err = room.micError;
    const needsSettings = ['key-missing', 'key-invalid', 'unsupported-language', 'local-only', 'pair-unavailable'].includes(err?.code);
    mount(problem, err ? banner('bad', `${err.message && !err.code ? err.message : app.errorText(err)} ${t('rooms.host.micFallback')}`, [
      h('button.btn.btn-sm.btn-outline', { type: 'button', onclick: toggleMic }, [icon('refresh', { class: 'icon-sm' }), t('common.retry')]),
      needsSettings ? h('a.btn.btn-sm.btn-ghost', { href: '#/settings/engines' }, t('common.openSettings')) : null,
    ]) : []);
    // A taller dock (an error, a longer status) must not cover the newest words.
    if (nearBottom) scrollTo({ top: document.documentElement.scrollHeight });
  }

  function sendAnnouncement(event) {
    event.preventDefault();
    const text = announceInput.value.trim();
    if (!text) { announceInput.focus(); return; }
    const id = uid('n');
    room.host.publish({ id, lang: room.lang, text, final: true });
    record(room, { id, text, lang: room.lang, final: true, typed: true });
    announceInput.value = '';
    announceInput.focus();
  }

  // ---- leaving --------------------------------------------------------------------------------
  let asking = false;
  /** @param {string|null} then  where to go once the room has ended (a hash), or null to return to the lobby */
  async function confirmEnd(then) {
    if (asking) return;
    asking = true;
    const count = room.audience.total;
    const yes = await app.confirm({
      title: t('rooms.end.title'),
      message: t(then ? 'rooms.end.leaveMessage' : 'rooms.end.message', { count }),
      confirm: t('rooms.end.confirm'), cancel: t('rooms.end.cancel'), danger: true,
    });
    asking = false;
    if (!yes || live !== room) return;
    projector?.close();
    endRoom();
    app.toast(t('rooms.end.done'));
    if (then) location.hash = then;
    else if (alive) hooks.onEnded();
  }

  scope.on(document, 'visibilitychange', () => { if (!document.hidden && live === room) app.keepAwake(); });

  room.view = { line: renderLine, state: renderState, level: (rms) => mic.setLevel(rms), audience: renderAudience, askLeave: confirmEnd };
  scope.add(() => {
    alive = false;
    projector?.close();
    if (live === room) { room.view = null; life.hold(); }
  });

  transcript.appendChild(emptyTranscript);
  for (const line of room.lines) renderLine(line);
  renderInvite();
  renderAudience();
  renderState();
  // Coming from the lobby's Start button, which no longer exists: put keyboard and screen-reader focus on the invitation.
  if (!document.activeElement || document.activeElement === document.body) invite.focus({ preventScroll: true });
  if (room.pendingLeave) {
    const target = room.pendingLeave;
    room.pendingLeave = null;
    confirmEnd(target);
  }
}
