/** Library › History: saved sessions by day, searchable; one session opens as a read-only transcript. */
import { h, mount } from '../../../core/dom.js';
import { t, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { range } from '../../../core/db.js';
import { debounce } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { createBubble, openSegmentDetails } from '../../components/segment.js';
import { fold, pairLabel, searchBox, emptyState, pagedList, createSpeaker, setStarred, onTab } from './common.js';

/** @typedef {import('../library.js').TabContext} TabContext */
/** @typedef {{id: string, kind: string, mode?: string, a: string, b: string, startedAt: number, endedAt: number|null, count: number, title?: string}} SessionRecord */

const KIND_ICON = { converse: 'converse', listen: 'ear', text: 'type', room: 'broadcast', rooms: 'broadcast' };
const DAY = 86_400_000;

/** What the search box held, kept while the app runs (the view is mounted again on every tab switch). */
let query = '';

/** @param {string} kind */
const kindOf = (kind) => (kind === 'rooms' ? 'room' : ['converse', 'listen', 'text', 'room'].includes(kind) ? kind : 'converse');

/** @param {number} when @param {number} now */
function dayLabel(when, now) {
  const startOf = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const days = Math.round((startOf(now) - startOf(when)) / DAY);
  if (days <= 0) return t('library.day.today');
  if (days === 1) return t('library.day.yesterday');
  const sameYear = new Date(when).getFullYear() === new Date(now).getFullYear();
  return fmt.date(when, sameYear ? { weekday: 'long', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
}

/** @param {SessionRecord} session */
function sessionTitle(session) {
  return session.title || t(`library.history.kind.${kindOf(session.kind)}`);
}

/** @param {TabContext['app']} app @param {SessionRecord} session */
function sessionPair(app, session) {
  const twoWay = kindOf(session.kind) === 'converse';
  // Listening and rooms go from the speaker's language (b) to mine (a); a conversation goes both ways.
  return twoWay ? pairLabel(app, session.a, session.b, { both: true }) : pairLabel(app, session.b, session.a);
}

/** @param {SessionRecord} session @param {number} [lines] */
function sessionFacts(session, lines = session.count) {
  const facts = [];
  if (lines > 0) facts.push(t('common.count.segments', { count: lines }));
  const length = (session.endedAt || 0) - session.startedAt;
  if (length >= 1000) facts.push(fmt.duration(length));
  return facts;
}

/**
 * @param {HTMLElement} panel
 * @param {TabContext} ctx
 */
export default async function renderHistory(panel, ctx) {
  if (ctx.route.params[1]) return renderSession(panel, ctx, ctx.route.params[1]);
  return renderList(panel, ctx);
}

// ---- the list --------------------------------------------------------------------------------------

/** @param {HTMLElement} panel @param {TabContext} ctx */
async function renderList(panel, ctx) {
  const { app, scope, db } = ctx;
  /** @type {SessionRecord[]} */
  let sessions = await db.all('sessions', { index: 'startedAt', reverse: true });
  /** Folded text of every line, by session — built the first time something is searched for. */
  /** @type {Map<string, Array<{seg: any, src: string, tgt: string}>>|null} */
  let index = null;
  let searchRun = 0;
  /** @type {{dispose: () => void}|null} */
  let pager = null;
  scope.add(() => pager?.dispose());

  const banner = h('div');
  const status = h('p.small.muted.library-status', { role: 'status', 'aria-live': 'polite' });
  const list = h('div.library-sessions');
  const search = searchBox({ label: t('library.history.search'), value: query, onInput: debounce((value) => { query = value; draw(); }, 160) });
  const clearBtn = h('button.btn.btn-ghost.library-danger', { type: 'button', onclick: clearAll }, [icon('trash', { class: 'icon-sm' }), t('library.history.clear')]);
  const toolbar = h('div.library-toolbar', [search, clearBtn]);
  mount(panel, [banner, toolbar, status, list]);

  function drawBanner() {
    const keeping = store.get('privacy.history') !== false;
    mount(banner, keeping ? [] : [h('div.banner.library-banner', [
      icon('lock'),
      h('div.grow', [
        h('div.strong', t('library.history.off.title')),
        h('div', t(sessions.length ? 'library.history.off.bodyKept' : 'library.history.off.body')),
      ]),
      h('a.btn.btn-sm.btn-outline', { href: '#/settings/privacy' }, t('library.history.off.link')),
    ])]);
  }
  scope.add(store.subscribe('privacy.history', drawBanner));

  async function buildIndex() {
    if (index) return index;
    const all = await db.all('segments');
    /** @type {NonNullable<typeof index>} */
    const built = new Map();
    for (const seg of all) {
      if (!seg?.sessionId) continue;
      let lines = built.get(seg.sessionId);
      if (!lines) built.set(seg.sessionId, lines = []);
      lines.push({ seg, src: fold(app, seg.source?.text), tgt: fold(app, seg.target?.text) });
    }
    for (const lines of built.values()) lines.sort((x, y) => (x.seg.seq || 0) - (y.seg.seq || 0));
    index = built;
    return built;
  }

  /** The line shown under a session: the first one, or the first that matches the search. */
  async function previewOf(session, needle) {
    if (needle && index) {
      const hit = index.get(session.id)?.find((line) => line.src.includes(needle) || line.tgt.includes(needle));
      if (hit) return hit.tgt.includes(needle) && !hit.src.includes(needle) ? hit.seg.target : hit.seg.source;
    }
    const [first] = await db.all('segments', { index: 'bySession', query: range.prefix([session.id]), limit: 1 });
    return first ? first.source : null;
  }

  /** @param {SessionRecord} session @param {string} needle */
  function row(session, needle) {
    const kind = kindOf(session.kind);
    const preview = h('p.library-session-preview.text', [h('span.skeleton.library-skeleton-line', '…')]);
    const facts = [sessionTitle(session), ...sessionFacts(session)];
    const el = h('a.library-session', { href: `#/library/history/${encodeURIComponent(session.id)}`, dataset: { id: session.id, kind } }, [
      h('span.avatar-mark', { class: kind === 'converse' ? '' : 'library-mark-b', title: t(`library.history.kind.${kind}`) }, [icon(KIND_ICON[kind] || 'converse')]),
      h('span.row-main', [
        h('span.library-session-top', [
          h('span.row-title', [sessionPair(app, session)]),
          h('time.library-session-time.tnum', { datetime: new Date(session.startedAt).toISOString() }, fmt.time(session.startedAt)),
        ]),
        preview,
        h('span.library-facts', facts.map((fact) => h('span', fact))),
      ]),
      icon('chevron-right', { class: 'icon-sm flip-rtl library-chevron' }),
    ]);
    previewOf(session, needle).then((text) => {
      if (text?.text) mount(preview, [h('span', { lang: text.lang, dir: 'auto' }, text.text)]);
      else mount(preview, [h('span.faint', t('library.history.noLines'))]);
      if (text?.lang) { preview.lang = text.lang; preview.dir = 'auto'; }
    }).catch(() => mount(preview, []));
    return el;
  }

  async function draw() {
    const run = ++searchRun;
    drawBanner();
    pager?.dispose();
    clearBtn.hidden = !sessions.length;
    toolbar.hidden = !sessions.length;
    if (!sessions.length) {
      status.textContent = '';
      mount(list, [emptyState({
        icon: 'history',
        title: t('library.history.empty.title'),
        body: t(store.get('privacy.history') === false ? 'library.history.empty.bodyOff' : 'library.history.empty.body'),
        actions: [h('a.btn.btn-primary', { href: '#/converse' }, [icon('converse', { class: 'icon-sm' }), t('library.history.empty.action')])],
      })]);
      return;
    }
    const needle = fold(app, query.trim());
    let shown = sessions;
    if (needle) {
      if (!index) {
        status.textContent = t('library.search.working');
        try { await buildIndex(); } catch (err) { console.warn('[library] search index failed', err); index = new Map(); }
        if (run !== searchRun) return;
      }
      shown = sessions.filter((session) => fold(app, session.title || '').includes(needle)
        || index?.get(session.id)?.some((line) => line.src.includes(needle) || line.tgt.includes(needle)));
      status.textContent = t('library.history.matches', { count: shown.length });
    } else {
      status.textContent = '';
    }
    if (!shown.length) {
      mount(list, [emptyState({
        icon: 'search', small: true,
        title: t('library.search.none.title'),
        body: t('library.search.none.body', { query: query.trim() }),
        actions: [h('button.btn.btn-outline', { type: 'button', onclick: resetSearch }, t('library.search.clear'))],
      })]);
      return;
    }
    const now = Date.now();
    /** @type {Array<{day?: string, session?: SessionRecord}>} */
    const items = [];
    let lastDay = '';
    for (const session of shown) {
      const day = dayLabel(session.startedAt, now);
      if (day !== lastDay) { items.push({ day }); lastDay = day; }
      items.push({ session });
    }
    mount(list, []);
    pager = pagedList(list, items, (item) => (item.day ? h('h2.h-label.library-day', item.day) : row(/** @type {SessionRecord} */ (item.session), needle)), { size: 40 });
  }

  function resetSearch() {
    query = '';
    const input = /** @type {HTMLInputElement|null} */ (search.querySelector('input'));
    if (input) { input.value = ''; input.focus(); }
    draw();
  }

  async function clearAll() {
    const ok = await app.confirm({
      title: t('library.history.clear.title'),
      message: t('library.history.clear.message', { count: sessions.length }),
      confirm: t('library.history.clear.confirm'), danger: true,
    });
    if (!ok) return;
    try {
      const keptSessions = sessions;
      const keptLines = await db.all('segments');
      await db.clear('segments');
      await db.clear('sessions');
      sessions = [];
      index = null;
      query = '';
      draw();
      app.toast.ok(t('library.history.cleared'), {
        action: {
          label: t('library.undo'),
          run: async () => {
            try {
              await db.putMany('sessions', keptSessions);
              await db.putMany('segments', keptLines);
              if (onTab(app, 'history')) ctx.reload();
            } catch (err) { app.toast.bad(app.errorText(err)); }
          },
        },
      });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  await draw();
}

// ---- one session -----------------------------------------------------------------------------------

/** @param {HTMLElement} panel @param {TabContext} ctx @param {string} id */
async function renderSession(panel, ctx, id) {
  const { app, scope, db } = ctx;
  /** @type {SessionRecord|undefined} */
  const session = await db.get('sessions', id);
  const back = h('a.btn.btn-ghost.btn-sm.library-back', { href: '#/library/history' }, [icon('chevron-left', { class: 'icon-sm flip-rtl' }), t('library.history.back')]);
  if (!session) {
    mount(panel, [h('div', [back]), emptyState({
      icon: 'history', title: t('library.history.gone.title'), body: t('library.history.gone.body'),
      actions: [h('a.btn.btn-primary', { href: '#/library/history' }, t('library.history.back'))],
    })]);
    return;
  }
  const [lines, phrases, speaker] = await Promise.all([
    db.all('segments', { index: 'bySession', query: range.prefix([id]) }),
    db.all('phrases'),
    createSpeaker(app, scope),
  ]);
  const starred = new Set(phrases.map((phrase) => phrase.id));
  for (const seg of lines) seg.starred = starred.has(seg.id);
  const kind = kindOf(session.kind);
  const title = sessionTitle(session);
  ctx.setTitle(title);

  /** @type {Map<string, ReturnType<typeof createBubble>>} */
  const bubbles = new Map();
  const oneVoice = kind !== 'converse';
  const bubbleOptions = {
    who: oneVoice ? () => t('library.history.who.speaker') : undefined,
    onStar: async (seg) => {
      const on = !seg.starred;
      try {
        await setStarred(db, seg, on);
        seg.starred = on;
        bubbles.get(seg.id)?.update(seg);
        app.toast.ok(t(on ? 'insight.starred' : 'insight.unstarred'));
      } catch (err) { app.toast.bad(app.errorText(err)); }
    },
    onDetails: (seg) => openSegmentDetails(app, seg),
    onReplay: lines.some((seg) => speaker.can(seg.target.lang)) ? (seg) => speaker.speak(seg.target.text, seg.target.lang) : undefined,
  };

  const when = h('time', { datetime: new Date(session.startedAt).toISOString() },
    fmt.date(session.startedAt, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }));
  const facts = sessionFacts(session, lines.length);
  const head = h('header.library-detail-head', [
    h('div', [back]),
    h('div.library-detail-title', [
      h('span.avatar-mark', { class: kind === 'converse' ? '' : 'library-mark-b' }, [icon(KIND_ICON[kind] || 'converse')]),
      h('div.row-main', [
        h('h2.h-section', { dir: 'auto' }, title),
        h('div.library-detail-pair', [sessionPair(app, session)]),
      ]),
    ]),
    h('div.library-facts', [h('span', [when]), ...facts.map((fact) => h('span', fact)),
      session.mode === 'realtime' ? h('span', [h('span.chip.chip-grad', [icon('zap'), t('library.history.live')])]) : null]),
    h('div.cluster.library-detail-actions', [
      h('button.btn.btn-primary', { type: 'button', disabled: !lines.length, onclick: exportSession }, [icon('download', { class: 'icon-sm' }), t('common.export')]),
      h('button.btn.btn-ghost.library-danger', { type: 'button', onclick: remove }, [icon('trash', { class: 'icon-sm' }), t('common.delete')]),
    ]),
  ]);

  const stream = h('div.stream.library-transcript', { 'aria-label': t('library.history.transcript') });
  mount(panel, [head, stream]);
  if (!lines.length) {
    mount(stream, [emptyState({ icon: 'captions', small: true, title: t('library.history.noLines'), body: t('library.history.noLines.body') })]);
  } else {
    pagedList(stream, lines, (seg) => {
      const bubble = createBubble(seg, bubbleOptions);
      bubbles.set(seg.id, bubble);
      return bubble.el;
    }, { size: 60, scope });
  }

  async function exportSession() {
    try {
      const { openExportSheet } = await import('../../components/exportsheet.js');
      await openExportSheet(app, { segments: lines, title, name: `${title} ${session.a}-${session.b}` });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  async function remove() {
    const ok = await app.confirm({
      title: t('library.history.delete.title'),
      message: t('library.history.delete.message', { count: lines.length }),
      confirm: t('common.delete'), danger: true,
    });
    if (!ok) return;
    try {
      await db.deleteMany('segments', lines.map((seg) => seg.id));
      await db.delete('sessions', id);
      app.router.replace('library/history');
      app.toast.ok(t('library.history.deleted'), {
        action: {
          label: t('library.undo'),
          run: async () => {
            try {
              await db.put('sessions', session);
              await db.putMany('segments', lines.map(({ starred: _starred, ...seg }) => seg));
              if (onTab(app, 'history')) app.router.replace('library/history');
            } catch (err) { app.toast.bad(app.errorText(err)); }
          },
        },
      });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }
}
