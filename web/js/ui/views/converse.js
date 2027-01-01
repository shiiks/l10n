/** Converse: a two-way, face-to-face interpreted conversation. */
import { h, mount, clear } from '../../core/dom.js';
import { t, i18n } from '../../core/i18n.js';
import { store } from '../../core/store.js';
import { icon } from '../icons.js';
import { toast } from '../toast.js';
import { createBubble, openSegmentDetails } from '../components/segment.js';
import { micButton, pairBar, statusText } from '../components/controls.js';

export default {
  /**
   * @param {HTMLElement} root
   * @param {import('../shell.js').ViewContext} ctx
   */
  async mount(root, ctx) {
    const { app, scope } = ctx;
    root.classList.add('converse');

    /** @type {any} */ let session = null;
    /** @type {Array<() => void>} */ let offs = [];
    let running = false;
    /** @type {import('../../types.js').SessionState} */
    let state = { phase: 'idle', side: null };
    let caps = { autoTurn: true, realtime: true, reasons: [] };
    /** @type {Map<string, ReturnType<typeof createBubble>>} */
    const bubbles = new Map();
    /** @type {Map<string, import('../../types.js').Segment>} */
    const segments = new Map();

    const langs = () => ({ a: store.get('langs.a'), b: store.get('langs.b') });
    const turn = () => (store.get('converse.turn') === 'auto' && caps.autoTurn ? 'auto' : 'manual');
    const config = () => /** @type {import('../../types.js').SessionConfig} */ ({
      kind: 'converse', a: { lang: langs().a }, b: { lang: langs().b }, input: { type: 'mic' },
      mode: store.get('engines.mode'), turn: turn(),
    });

    // ---- structure ------------------------------------------------------------------------------
    const pair = pairBar(app, { roleA: t('lang.pick.mine'), roleB: t('lang.pick.theirs'), onChange: onConfigChange });
    const modebar = h('div.cluster.converse-modes');
    const stream = h('div.stream', { 'aria-live': 'polite', 'aria-relevant': 'additions text' });
    const empty = h('div.empty.converse-empty');
    const status = h('div.dock-status', { role: 'status' });
    const dockRow = h('div.dock-row');
    const dock = h('div.dock', [status, dockRow]);
    mount(root, [h('div.converse-head', [pair.el, modebar]), empty, stream, dock]);

    const mainMic = micButton({ label: t('converse.mic.start'), onClick: () => (running ? stop() : start()) });
    const micA = micButton({ label: '', side: 'a', size: 'sm', onClick: () => tapSide('a') });
    const micB = micButton({ label: '', side: 'b', size: 'sm', onClick: () => tapSide('b') });

    ctx.setActions([
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('converse.intro.button'), title: t('converse.intro.button'), onclick: showIntro }, [icon('hand')]),
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('converse.options.table'), title: t('converse.options.table'), onclick: () => openTable() }, [icon('table')]),
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('converse.options.title'), title: t('converse.options.title'), onclick: openOptions }, [icon('sliders')]),
    ]);

    // ---- rendering ------------------------------------------------------------------------------
    function renderModes() {
      const mode = store.get('engines.mode');
      const modeButton = (value, label, hint, iconName) => h('button', {
        type: 'button', 'aria-pressed': String(mode === value), title: hint,
        onclick: () => setMode(value),
      }, [iconName ? icon(iconName, { class: 'icon-sm' }) : null, label]);
      const turnButton = (value, label, hint) => h('button', {
        type: 'button', 'aria-pressed': String(turn() === value), title: hint,
        'aria-disabled': String(value === 'auto' && !caps.autoTurn),
        onclick: () => {
          if (value === 'auto' && !caps.autoTurn) { toast(t('converse.turn.autoUnavailable'), { duration: 6000 }); return; }
          store.set('converse.turn', value);
          onConfigChange();
        },
      }, label);
      mount(modebar, [
        h('div.seg', { role: 'group', 'aria-label': t('converse.mode.label') }, [
          modeButton('chunked', t('converse.mode.standard'), t('converse.mode.standardHint')),
          modeButton('realtime', t('converse.mode.live'), t('converse.mode.liveHint'), 'zap'),
        ]),
        h('div.seg', { role: 'group' }, [
          turnButton('auto', t('converse.turn.auto'), t('converse.turn.autoHint')),
          turnButton('manual', t('converse.turn.manual'), t('converse.turn.manualHint')),
        ]),
        app.demo ? h('span.chip.chip-grad', [icon('sparkles'), t('converse.demoBadge')]) : null,
      ]);
    }

    function renderDock() {
      const { a, b } = langs();
      const nameOf = (code) => app.langs?.getLang(code)?.autonym || i18n.langName(code);
      if (turn() === 'manual' && !app.demo) {
        micA.setLabel(t('converse.mic.speak', { language: i18n.langName(a) }));
        micB.setLabel(t('converse.mic.speak', { language: i18n.langName(b) }));
        mount(dockRow, [
          h('div.converse-side', [micA.el, h('span.small.strong', { lang: a }, nameOf(a))]),
          h('div.converse-side', [micB.el, h('span.small.strong', { lang: b }, nameOf(b))]),
        ]);
      } else {
        mount(dockRow, [mainMic.el]);
      }
      renderState();
    }

    function renderState() {
      const active = state.phase !== 'idle' && state.phase !== 'error';
      status.textContent = statusText(turn() === 'manual' && !active && !app.demo ? { phase: 'idle', detail: 'manual' } : state, { ...langs(), kind: 'converse' });
      mainMic.setPhase(state.phase);
      mainMic.setLabel(t(active ? 'converse.mic.stop' : 'converse.mic.start'));
      micA.setPhase(state.phase, state.side === 'a');
      micB.setPhase(state.phase, state.side === 'b');
      table?.sync();
    }

    function renderEmpty() {
      const show = bubbles.size === 0;
      empty.hidden = !show;
      stream.hidden = show;
      if (!show) return;
      mount(empty, [
        h('div.empty-art', [icon('converse')]),
        h('div.empty-title', t('converse.empty.title')),
        h('p', t('converse.empty.body')),
        h('button.btn.btn-outline', { type: 'button', onclick: playDemo }, [icon('play', { class: 'icon-sm' }), t('converse.empty.demo')]),
      ]);
    }

    const bubbleOptions = {
      who: (seg) => (seg.side === 'a' ? t('common.you') : t('common.them')),
      onReplay: (seg) => session?.replay?.(seg.id),
      onStar: toggleStar,
      onPractice: async (seg) => {
        const mod = await import('../practice.js');
        mod.openPractice(app, { text: seg.target.text, lang: seg.target.lang, roman: seg.target.roman });
      },
      onDetails: (seg) => openSegmentDetails(app, seg),
    };

    /** @param {import('../../types.js').Segment} seg */
    function onSegment(seg) {
      segments.set(seg.id, seg);
      let bubble = bubbles.get(seg.id);
      const nearBottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 260;
      if (!bubble) {
        bubble = createBubble(seg, bubbleOptions);
        bubbles.set(seg.id, bubble);
        stream.appendChild(bubble.el);
        renderEmpty();
      } else {
        bubble.update(seg);
      }
      if (nearBottom) dock.scrollIntoView({ block: 'end', behavior: 'smooth' });
      table?.sync();
    }

    // ---- session lifecycle ----------------------------------------------------------------------
    async function ensureSession() {
      if (session) return session;
      session = await app.createSession(config());
      offs = [
        session.on('segment', onSegment),
        session.on('state', (next) => {
          state = next;
          if (next.phase === 'idle' || next.phase === 'error') { running = false; app.allowSleep(); }
          renderState();
        }),
        session.on('level', ({ rms, side }) => {
          mainMic.setLevel(rms);
          (side === 'b' ? micB : micA).setLevel(rms);
        }),
        session.on('error', (err) => {
          toast.bad(err.message && !err.code ? err.message : app.errorText(err));
          if (err.fatal) drop();
        }),
      ];
      return session;
    }

    async function start(side) {
      try {
        const active = await ensureSession();
        running = true;
        app.keepAwake();
        await active.start();
        if (side) active.setActiveSide(side);
      } catch (err) {
        console.error('[converse] start failed', err);
        toast.bad(app.errorText(err));
        drop();
      }
    }

    async function stop() {
      running = false;
      app.allowSleep();
      try { await session?.stop({ drain: true }); } catch (err) { console.warn('[converse] stop failed', err); }
    }

    /** Discard the session (settings changed, view left, or a fatal error). */
    function drop() {
      running = false;
      app.allowSleep();
      for (const off of offs) off();
      offs = [];
      const old = session;
      session = null;
      old?.stop({ drain: false })?.catch?.(() => {});
      state = { phase: 'idle', side: null };
      renderState();
    }

    async function tapSide(side) {
      if (!running) { await start(side); return; }
      session.setActiveSide(state.side === side ? null : side);
    }

    async function refreshCaps() {
      if (app.demo) { caps = { autoTurn: true, realtime: true, reasons: [] }; return; }
      try {
        const { Session } = await import('../../pipeline/session.js');
        caps = Session.capabilities(config(), store);
      } catch {
        caps = { autoTurn: false, realtime: false, reasons: [] };
      }
    }

    async function onConfigChange() {
      drop();
      await refreshCaps();
      pair.render();
      renderModes();
      renderDock();
    }

    function setMode(mode) {
      if (mode === 'realtime' && !app.demo && !store.get('keys.gemini') && !store.get('engines.tokenEndpoint')) {
        toast(t('converse.mode.liveNeedsKey'), { tone: 'warn', action: { label: t('common.openSettings'), run: () => app.router.go('settings/engines') } });
        return;
      }
      store.set('engines.mode', mode);
      onConfigChange();
    }

    async function playDemo() {
      drop();
      const wasDemo = app.demo;
      app.demo = true;
      await onConfigChange();
      await start();
      app.demo = wasDemo;
    }

    /** @param {import('../../types.js').Segment} seg */
    async function toggleStar(seg) {
      seg.starred = !seg.starred;
      bubbles.get(seg.id)?.update(seg);
      try {
        const db = await app.db;
        if (seg.starred) {
          await db.put('phrases', { id: seg.id, createdAt: Date.now(), source: { lang: seg.source.lang, text: seg.source.text }, target: { lang: seg.target.lang, text: seg.target.text, roman: seg.target.roman || '' } });
        } else {
          await db.delete('phrases', seg.id);
        }
        toast.ok(t(seg.starred ? 'insight.starred' : 'insight.unstarred'));
      } catch (err) {
        console.warn('[converse] phrasebook write failed', err);
      }
    }

    function clearConversation() {
      drop();
      bubbles.clear();
      segments.clear();
      clear(stream);
      renderEmpty();
      toast(t('converse.cleared'));
    }

    // ---- secondary surfaces (loaded on demand) --------------------------------------------------
    /** @type {{sync: () => void, close: () => void}|null} */
    let table = null;
    async function openTable() {
      const mod = await import('../tabletop.js');
      table = mod.openTabletop(app, {
        langs, segments, turn, isDemo: () => app.demo,
        getState: () => state,
        mics: { main: mainMic, a: micA, b: micB },
        onClose: () => { table = null; renderDock(); },
      });
      store.set('converse.table', true);
    }

    async function showIntro() {
      const mod = await import('../intro.js');
      mod.showIntro(app, langs().b);
    }

    async function openOptions() {
      const mod = await import('../converse-options.js');
      mod.openConverseOptions(app, {
        onClear: clearConversation,
        onExport: async () => {
          const exp = await import('../components/exportsheet.js');
          exp.openExportSheet(app, { segments: [...segments.values()], title: t('nav.converse') });
        },
        hasLines: () => segments.size > 0,
      });
    }

    // ---- wiring ---------------------------------------------------------------------------------
    scope.add(() => { table?.close(); drop(); });
    scope.add(store.subscribe('keys', () => refreshCaps().then(renderModes)));
    scope.add(store.subscribe('engines.stt', onConfigChange));
    scope.add(store.subscribe('engines.whisperModel', onConfigChange));

    await refreshCaps();
    renderModes();
    renderDock();
    renderEmpty();
    if (app.query.has('autostart')) start();
  },
};
