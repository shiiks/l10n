/**
 * Listen: one-way live interpretation. Something is being said — in the room, in another tab, in a file — and the
 * user reads it in their language as large live captions, optionally spoken aloud (dubbing).
 */
import { h, mount, clear, on } from '../../core/dom.js';
import { t, i18n, fmt } from '../../core/i18n.js';
import { store } from '../../core/store.js';
import { icon } from '../icons.js';
import { toast } from '../toast.js';
import { adaptationChip, verifyChip, wantsRoman, openSegmentDetails } from '../components/segment.js';
import { micButton, pairBar, statusText } from '../components/controls.js';

/** @typedef {import('../../types.js').Segment} Segment */
/** @typedef {'mic'|'tab'|'file'} Source */

const SOURCES = /** @type {const} */ (['mic', 'tab', 'file']);
const SOURCE_ICON = { mic: 'mic', tab: 'monitor', file: 'film' };
const SCALE_MIN = 0.8;
const SCALE_MAX = 2;
const SCALE_STEP = 0.1;
const STAGE_LINES = 3;
const MEDIA_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|mp4|m4v|webm|mov|mkv)$/i;
/** Error codes whose way forward is a setting (an engine, a key, a language the engine lacks). */
const SETTINGS_CODES = new Set(['key-missing', 'key-invalid', 'local-only', 'unsupported-language', 'pair-unavailable', 'model-not-found', 'quota', 'account-restricted', 'box-unreachable', 'setup-degraded']);

/** Captions survive a re-mount (the shell re-mounts a view when the interface language changes). */
const memory = { /** @type {Map<string, Segment>} */ segments: new Map() };

/** @param {File} file */
const isMedia = (file) => /^(audio|video)\//.test(file.type) || MEDIA_EXT.test(file.name);

/** Can this device hand over the sound of another tab? @returns {'ok'|'phone'|'browser'} */
function tabSupport() {
  const nav = /** @type {any} */ (navigator);
  const ua = String(nav.userAgent || '');
  const handheld = nav.userAgentData?.mobile === true
    || /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)
    || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches);
  if (handheld) return 'phone';
  return nav.mediaDevices?.getDisplayMedia ? 'ok' : 'browser';
}

const clampScale = (value) => Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, Number(value) || 1)) * 10) / 10;
const hasText = (/** @type {Segment} */ seg) => Boolean(seg.source?.text || seg.target?.text);
const isDone = (/** @type {Segment} */ seg) => Boolean(seg.source?.final && seg.target?.final && seg.target?.text);

export default {
  /**
   * @param {HTMLElement} root
   * @param {import('../shell.js').ViewContext} ctx
   */
  async mount(root, ctx) {
    const { app, scope } = ctx;
    root.classList.add('listen');

    // ---- state ----------------------------------------------------------------------------------
    /** @type {any} */ let session = null;
    /** @type {Array<() => void>} */ let offs = [];
    let gen = 0;                 // bumped whenever the session is discarded, so late awaits can tell
    let disposed = false;
    let running = false;
    let sessionIsDemo = false;
    /** @type {import('../../types.js').SessionState} */
    let state = { phase: 'idle', side: null };
    const segments = memory.segments;
    /** @type {Map<string, ReturnType<typeof createLine>>} */
    const lines = new Map();
    let following = true;
    let unseen = 0;
    let lastScrollTop = 0;
    /** @type {MediaStream|null} */ let tabStream = null;
    let fileUrl = '';
    let fileName = '';
    let audioOnly = false;
    let dragDepth = 0;
    let elapsed = 0;
    let lastTick = 0;
    let subsTimer = 0;
    /** @type {{el: HTMLElement, list: HTMLElement, entered: boolean, opener: Element|null, undo: Array<() => void>}|null} */
    let stage = null;
    /** @type {{win: Window}|null} */
    let pip = null;

    /** @returns {Source} */
    const source = () => (SOURCES.includes(store.get('listen.source')) ? store.get('listen.source') : 'mic');
    const langs = () => ({ a: store.get('langs.a'), b: store.get('listen.from') || 'auto' });
    const bilingual = () => store.get('listen.bilingual') !== false;
    const active = () => state.phase !== 'idle' && state.phase !== 'error';
    const nameOf = (code) => (code === 'auto' ? t('common.lang.auto') : app.langs?.getLang(code)?.autonym || i18n.langName(code));
    const config = () => /** @type {import('../../types.js').SessionConfig} */ ({
      kind: 'listen', a: { lang: langs().a }, b: { lang: langs().b },
      input: source() === 'tab' ? { type: 'tab', stream: tabStream || undefined } : source() === 'file' ? { type: 'file', element: video } : { type: 'mic' },
      mode: store.get('engines.mode'), turn: 'auto',
    });

    // ---- structure ------------------------------------------------------------------------------
    const sources = h('div.seg.seg-block.listen-sources', { role: 'group', 'aria-label': t('listen.source.label') });
    const pair = pairBar(app, {
      pathA: 'langs.a', pathB: 'listen.from', roleA: t('listen.role.want'), roleB: t('listen.role.speak'),
      allowAutoB: true, swap: false, reverse: true, onChange: onConfigChange,
    });

    // the player (file source)
    const video = /** @type {HTMLVideoElement} */ (h('video.listen-video', { controls: true, playsInline: true, preload: 'metadata' }));
    const subs = h('div.subtitle.listen-subs', { 'aria-hidden': 'true' });
    const art = h('div.listen-art', { 'aria-hidden': 'true' }, [
      h('div.listen-art-mark', [icon('headphones')]),
      h('div.eq.listen-art-eq', [h('i'), h('i'), h('i'), h('i')]),
    ]);
    const frame = h('div.listen-media.listen-frame', [art, video, subs]);
    const fileLabel = h('span.listen-file-name.truncate', { dir: 'auto' });
    const volume = /** @type {HTMLInputElement} */ (h('input.range#listen-volume', { type: 'range', min: '0', max: '1', step: '0.01' }));
    const volumeOut = h('output.listen-mixer-value', { for: 'listen-volume' });
    const speakSwitch = /** @type {HTMLInputElement} */ (h('input.switch#listen-speak', { type: 'checkbox', role: 'switch' }));
    const mixerGrid = h('div.listen-mixer-grid', { role: 'group', 'aria-label': t('listen.mixer.title') }, [
        h('div.listen-mixer-row', [
          h('label.label', { for: 'listen-volume' }, [icon('volume', { class: 'icon-sm' }), h('span', t('listen.mixer.original'))]),
          volume,
          volumeOut,
        ]),
        h('label.listen-mixer-row.listen-mixer-speak', { for: 'listen-speak' }, [
          h('span.listen-mixer-text', [
            h('span.label', [icon('speech', { class: 'icon-sm' }), h('span', t('listen.speak.toggle'))]),
            h('span.hint', t('listen.mixer.speakHint')),
          ]),
          speakSwitch,
        ]),
    ]);
    const mixer = h('div.listen-mixer', [
      h('div.listen-file', [
        h('span.listen-file-icon', { 'aria-hidden': 'true' }),
        fileLabel,
        h('button.btn.btn-ghost.btn-sm.listen-mixer-open', { type: 'button', onclick: openMixer }, [icon('sliders', { class: 'icon-sm' }), h('span', t('listen.mixer.title'))]),
        h('button.btn.btn-ghost.btn-sm.listen-file-change', { type: 'button', 'aria-label': t('listen.file.change'), title: t('listen.file.change'), onclick: pickFile }, [icon('upload', { class: 'icon-sm' }), h('span', t('listen.file.change'))]),
      ]),
      mixerGrid,
    ]);
    const media = h('div.listen-player', { hidden: true }, [frame, mixer]);

    // the caption panel
    const demoBadge = h('span.chip.chip-grad.listen-demo', { hidden: true }, [icon('sparkles'), t('listen.panel.demo')]);
    const originalSwitch = /** @type {HTMLInputElement} */ (h('input.switch#listen-original', { type: 'checkbox', role: 'switch', 'aria-label': t('listen.tools.originalHint') }));
    const smaller = h('button.btn.btn-ghost.btn-icon.listen-size', { type: 'button', 'aria-label': t('listen.tools.smaller'), title: t('listen.tools.smaller'), onclick: () => setScale(-SCALE_STEP) }, [h('span.listen-size-glyph.is-small', { 'aria-hidden': 'true' }, t('listen.tools.glyphSmaller'))]);
    const larger = h('button.btn.btn-ghost.btn-icon.listen-size', { type: 'button', 'aria-label': t('listen.tools.larger'), title: t('listen.tools.larger'), onclick: () => setScale(SCALE_STEP) }, [h('span.listen-size-glyph', { 'aria-hidden': 'true' }, t('listen.tools.glyphLarger'))]);
    const clearBtn = h('button.btn.btn-ghost.btn-icon.listen-clear', { type: 'button', hidden: true, 'aria-label': t('listen.tools.clear'), title: t('listen.tools.clear'), onclick: clearCaptions }, [icon('trash')]);
    const tools = h('div.listen-tools', [
      h('label.listen-original', { for: 'listen-original', title: t('listen.tools.originalHint') }, [originalSwitch, h('span', t('listen.tools.original'))]),
      h('span.grow'),
      smaller, larger, clearBtn,
    ]);
    const problem = h('div.banner.banner-bad.listen-problem', { role: 'alert', hidden: true });
    const offline = h('div.banner.banner-warn.listen-problem', { role: 'status', hidden: true });
    const empty = h('div.empty.listen-empty');
    const caps = h('div.captions.listen-caps', { hidden: true });
    const scroller = h('div.listen-scroll', { role: 'region', 'aria-label': t('listen.panel.label'), tabindex: '0' }, [empty, caps]);
    const jump = h('button.btn.btn-primary.btn-sm.btn-round.listen-jump', { type: 'button', hidden: true, onclick: () => follow() });
    const veil = h('div.listen-veil', { 'aria-hidden': 'true' }, [icon('upload'), h('span', t('listen.empty.file.dropNow'))]);
    const panelBody = h('div.listen-panel-body', [tools, problem, offline, scroller, jump, veil]);
    const away = h('div.empty.listen-away', { hidden: true }, [
      h('div.empty-art', [icon('external')]),
      h('div.empty-title', t('listen.pip.away.title')),
      h('p', t('listen.pip.away.body')),
      h('button.btn.btn-outline', { type: 'button', onclick: closePip }, t('listen.pip.return')),
    ]);
    const panel = h('section.card.listen-panel', { 'aria-label': t('listen.panel.label') }, [panelBody, away]);
    const body = h('div.listen-body', [media, panel]);

    // the dock
    const status = h('div.dock-status', { role: 'status' });
    const timer = h('span.listen-timer', { role: 'timer' });
    const mainMic = micButton({ label: t('listen.mic.start'), side: 'b', onClick: () => (running || active() ? stop() : start()) });
    const playBtn = h('button.mic.side-b.listen-play', { type: 'button', 'data-phase': 'idle', onclick: togglePlay });
    const speakBtn = h('button.btn.btn-icon.btn-round.listen-speak', { type: 'button', onclick: () => setSpeak(!store.get('audio.speak'), true) });
    const dockRow = h('div.dock-row.listen-dock-row');
    const dock = h('div.dock.listen-dock', [h('div.listen-statusline', [demoBadge, status]), dockRow]);

    const announcer = h('div.sr-only', { 'aria-live': 'polite' });
    const fileInput = /** @type {HTMLInputElement} */ (h('input.sr-only', { type: 'file', accept: 'audio/*,video/*,.mkv,.flac,.opus', tabindex: '-1', 'aria-hidden': 'true' }));
    mount(root, [h('div.listen-head', [sources, pair.el]), body, dock, announcer, fileInput]);

    const popBtn = 'documentPictureInPicture' in window && tabSupport() !== 'phone'
      ? h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('listen.action.popout'), title: t('listen.action.popout'), 'data-action': 'popout', onclick: () => (pip ? closePip() : openPip()) }, [icon('external')])
      : null;
    // one unbreakable group: the top bar may shorten the title, but never stacks these
    ctx.setActions([h('div.listen-actions', [
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('listen.action.export'), title: t('listen.action.export'), 'data-action': 'export', onclick: exportCaptions }, [icon('download')]),
      popBtn,
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('listen.action.stage'), title: t('listen.action.stage'), 'data-action': 'stage', onclick: openStage }, [icon('maximize')]),
    ])]);

    // ---- caption lines --------------------------------------------------------------------------
    /** One caption: the original (small, optional) above the translation (large). @param {Segment} first */
    function createLine(first, quiet = false) {
      const src = h('span.cap-src.text', { dir: 'auto' });
      const tgt = h('span.cap-tgt', { dir: 'auto' });
      const roman = h('span.listen-roman', { dir: 'ltr', hidden: true });
      const button = h('button.listen-line', {
        type: 'button', title: t('listen.line.details'),
        onclick: () => { const seg = segments.get(first.id); if (seg && isDone(seg)) openSegmentDetails(app, seg); },
      }, [src, tgt, roman]);
      const chips = h('div.listen-chips', { hidden: true });
      const el = h('div.cap.listen-cap', { 'data-id': first.id }, [button, chips]);
      let shownSrc = '';
      let shownTgt = '\u0000';
      let shownChips = '';
      let announced = quiet;

      /** @param {Segment} seg */
      function update(seg) {
        const done = isDone(seg);
        el.classList.toggle('interim', !done);
        el.classList.toggle('is-error', Boolean(seg.target.error));
        button.setAttribute('aria-disabled', String(!done));

        src.hidden = !bilingual();
        if (seg.source.text !== shownSrc) { shownSrc = seg.source.text; src.textContent = shownSrc; }
        if (seg.source.lang && seg.source.lang !== 'auto') src.lang = seg.source.lang;

        const text = seg.target.error || seg.target.text || '';
        if (text !== shownTgt) {
          shownTgt = text;
          if (text) tgt.textContent = text;
          else mount(tgt, [h('span.listen-pending', { 'aria-hidden': 'true' }, [h('i'), h('i'), h('i')])]);
        }
        if (seg.target.lang) tgt.lang = seg.target.error ? i18n.locale : seg.target.lang;

        const showRoman = done && wantsRoman(seg);
        roman.hidden = !showRoman;
        if (showRoman) { roman.textContent = seg.target.roman || ''; roman.lang = `${seg.target.lang}-Latn`; }

        const ads = seg.adaptations || [];
        const key = `${ads.map((ad) => `${ad.source}>${ad.out?.text || ''}>${ad.status}`).join('|')}#${seg.verify?.level || ''}`;
        if (key !== shownChips) {
          shownChips = key;
          const nodes = ads.map(adaptationChip).filter(Boolean);
          if (seg.verify && seg.verify.level !== 'ok') nodes.push(verifyChip(seg));
          mount(chips, nodes);
          chips.hidden = nodes.length === 0;
        }

        if (done && !announced) { announced = true; announce(seg.target.text); }
      }

      update(first);
      return { el, update };
    }

    /** Say a finished caption once to screen readers (the visible list is not a live region: it streams). */
    function announce(text) { announcer.textContent = text; }

    /** @param {Segment} seg */
    function onSegment(seg) {
      if (!hasText(seg)) return;
      segments.set(seg.id, seg);
      let line = lines.get(seg.id);
      if (!line) {
        line = createLine(seg);
        lines.set(seg.id, line);
        caps.appendChild(line.el);
        if (!following) { unseen += 1; renderJump(); }
        renderEmpty();
      } else {
        line.update(seg);
      }
      stick();
      renderSubs(seg);
      renderStage();
    }

    // ---- follow the newest line -----------------------------------------------------------------
    const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
    function stick() { if (following) scroller.scrollTop = scroller.scrollHeight; lastScrollTop = scroller.scrollTop; }
    function follow() {
      following = true;
      unseen = 0;
      stick();
      renderJump();
    }
    function renderJump() {
      jump.hidden = following || lines.size === 0;
      panelBody.classList.toggle('is-browsing', !following);
      if (!jump.hidden) mount(jump, [icon('chevron-down', { class: 'icon-sm' }), t('listen.jump', { count: unseen })]);
    }
    scope.on(scroller, 'scroll', () => {
      const top = scroller.scrollTop;
      if (atBottom()) { if (!following) follow(); } else if (top < lastScrollTop - 2 && following) { following = false; renderJump(); }
      lastScrollTop = top;
    }, { passive: true });
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => stick());
      observer.observe(caps);
      observer.observe(scroller);
      scope.add(() => observer.disconnect());
    }

    // ---- rendering ------------------------------------------------------------------------------
    function renderSources() {
      const current = source();
      mount(sources, SOURCES.map((value) => h('button', {
        type: 'button', 'aria-pressed': String(current === value), title: t(`listen.source.${value}Hint`), 'data-source': value,
        onclick: () => setSource(value),
      }, [icon(SOURCE_ICON[value], { class: 'icon-sm' }), h('span', t(`listen.source.${value}`))])));
    }

    function renderTools() {
      originalSwitch.checked = bilingual();
      const scale = clampScale(store.get('listen.captionScale'));
      root.style.setProperty('--cap-scale', String(scale));
      panelBody.style.setProperty('--cap-scale', String(scale));
      /** @type {any} */ (smaller).disabled = scale <= SCALE_MIN;
      /** @type {any} */ (larger).disabled = scale >= SCALE_MAX;
      clearBtn.hidden = lines.size === 0;
      demoBadge.hidden = !(sessionIsDemo && (running || lines.size > 0));
    }

    function renderEmpty() {
      const none = lines.size === 0;
      empty.hidden = !none;
      caps.hidden = none;
      clearBtn.hidden = none;
      if (!none) return;
      const kind = source();
      const demoButton = () => h('button.btn.btn-outline', { type: 'button', 'data-action': 'demo', onclick: playDemo }, [icon('play', { class: 'icon-sm' }), t('listen.empty.demo')]);
      empty.classList.toggle('listen-drop', kind === 'file' && !fileUrl && !active());

      if (active() || running) {
        mount(empty, [
          h('div.eq.listen-wait-eq', { 'aria-hidden': 'true' }, [h('i'), h('i'), h('i'), h('i')]),
          h('p', t('listen.waiting.live')),
        ]);
      } else if (kind === 'tab' && tabSupport() !== 'ok') {
        const why = tabSupport();
        mount(empty, [
          h('div.empty-art', [icon('monitor')]),
          h('div.empty-title', t(`listen.tab.${why}.title`)),
          h('p', t(`listen.tab.${why}.body`)),
          h('div.cluster.listen-empty-actions', [
            h('button.btn.btn-primary', { type: 'button', onclick: () => setSource('mic') }, [icon('mic', { class: 'icon-sm' }), t('listen.tab.useMic')]),
            h('button.btn.btn-outline', { type: 'button', onclick: () => setSource('file') }, [icon('film', { class: 'icon-sm' }), t('listen.tab.useFile')]),
          ]),
        ]);
      } else if (kind === 'file' && fileUrl) {
        mount(empty, [
          h('div.empty-art', [icon('captions')]),
          h('p', t('listen.waiting.file')),
        ]);
      } else if (kind === 'file') {
        mount(empty, [
          h('div.empty-art', [icon('film')]),
          h('div.empty-title', t('listen.empty.file.title')),
          h('p', t('listen.empty.file.body')),
          h('div.cluster.listen-empty-actions', [
            h('button.btn.btn-primary', { type: 'button', 'data-action': 'pick', onclick: pickFile }, [icon('upload', { class: 'icon-sm' }), t('listen.empty.file.choose')]),
            demoButton(),
          ]),
        ]);
      } else {
        mount(empty, [
          h('div.empty-art', [icon(kind === 'tab' ? 'monitor' : 'ear')]),
          h('div.empty-title', t(`listen.empty.${kind}.title`)),
          h('p', t(`listen.empty.${kind}.body`)),
          demoButton(),
        ]);
      }
    }

    function renderMedia() {
      const show = source() === 'file' && Boolean(fileUrl);
      media.hidden = !show;
      body.classList.toggle('has-media', show);
      if (!show) return;
      frame.classList.toggle('is-audio', audioOnly);
      frame.classList.toggle('is-playing', !video.paused && !video.ended);
      fileLabel.textContent = fileName;
      fileLabel.setAttribute('aria-label', t('listen.file.name', { name: fileName }));
      mount(/** @type {HTMLElement} */ (mixer.querySelector('.listen-file-icon')), [icon(audioOnly ? 'headphones' : 'film', { class: 'icon-sm' })]);
    }

    function renderMixer() {
      const level = Math.min(1, Math.max(0, Number(store.get('audio.originalVolume')) || 0));
      volume.value = String(level);
      volumeOut.textContent = fmt.percent(level);
      volume.setAttribute('aria-valuetext', t('listen.mixer.originalValue', { percent: fmt.percent(level) }));
      // A real session plays the file through its own gain; only scripted sessions leave the element in charge.
      video.volume = app.demo || sessionIsDemo ? level : 1;
      const speak = store.get('audio.speak') !== false;
      speakSwitch.checked = speak;
      speakBtn.setAttribute('aria-pressed', String(speak));
      speakBtn.setAttribute('aria-label', t('listen.speak.toggle'));
      speakBtn.title = t('listen.speak.toggle');
      mount(speakBtn, [icon(speak ? 'volume' : 'volume-x')]);
    }

    function renderDock() {
      const kind = source();
      const unavailable = kind === 'tab' && tabSupport() !== 'ok';
      /** @type {any} */ (mainMic.el).disabled = unavailable;
      mount(dockRow, [
        h('div.listen-dock-side', [timer]),
        kind === 'file' ? playBtn : mainMic.el,
        h('div.listen-dock-side', [speakBtn]),
      ]);
      renderState();
    }

    function renderState() {
      const kind = source();
      const on = active();
      const ctxLangs = { ...langs(), kind: 'listen' };
      // "Listening for <language>" only makes sense with a language: with detection on, the plain line is shown.
      const shownState = ctxLangs.b === 'auto' && state.phase === 'listening' ? { ...state, side: null } : state;
      const playing = !video.paused && !video.ended;
      if (kind === 'file') {
        if (!fileUrl && !on) status.textContent = t('listen.media.pick');
        else if (state.phase === 'listening' && state.detail === 'paused') status.textContent = t('status.paused');
        else if (!on) status.textContent = playing ? t('status.connecting') : t('status.pressPlay');
        else status.textContent = statusText(shownState, ctxLangs);
        const shown = fileUrl ? (playing ? 'pause' : 'play') : on ? 'stop' : 'upload';
        if (playBtn.dataset.icon !== shown) { playBtn.dataset.icon = shown; mount(playBtn, [icon(shown)]); }
        playBtn.dataset.phase = on && (playing || !fileUrl) ? state.phase : 'idle';
        playBtn.setAttribute('aria-label', t(!fileUrl ? (on ? 'listen.mic.stop' : 'listen.media.pick') : playing ? 'listen.media.pause' : 'listen.media.play'));
        playBtn.setAttribute('aria-pressed', String(fileUrl ? playing : on));
        frame.classList.toggle('is-playing', playing);
      } else {
        status.textContent = kind === 'tab' && tabSupport() !== 'ok' && !on ? '' : statusText(shownState, ctxLangs);
        mainMic.setPhase(state.phase);
        mainMic.setLabel(t(on ? 'listen.mic.stop' : kind === 'tab' ? 'listen.mic.startTab' : 'listen.mic.start'));
      }
      renderTimer();
      stage?.el.setAttribute('data-phase', state.phase);
    }

    function renderTimer() {
      const show = elapsed > 0 || active();
      timer.classList.toggle('is-idle', !show);
      timer.textContent = fmt.clock(elapsed);
      timer.setAttribute('aria-label', t('listen.elapsed', { time: fmt.duration(elapsed) }));
    }

    /** Burned-in subtitles over the picture: only the line being said. @param {Segment} seg */
    function renderSubs(seg) {
      if (source() !== 'file' || !fileUrl) return;
      clearTimeout(subsTimer);
      const text = seg.target.text;
      mount(subs, text ? [h('span.listen-sub', { dir: 'auto', lang: seg.target.lang }, text)] : []);
      if (isDone(seg)) {
        const letters = Array.from(text).length;
        subsTimer = window.setTimeout(() => clear(subs), Math.min(9000, Math.max(3200, 1800 + letters * 70)));
      }
    }

    function renderAll() {
      renderSources();
      pair.render();
      renderTools();
      renderMedia();
      renderMixer();
      renderEmpty();
      renderDock();
      renderJump();
    }

    // ---- problems: what happened and what to do next --------------------------------------------
    /**
     * @param {any} err  an AppError-like object, or null when `custom.message` says it all
     * @param {{message?: string, hint?: string, actions?: Array<HTMLElement>}} [custom]
     */
    function showProblem(err, custom = {}) {
      const code = err?.code || '';
      const message = custom.message || (err?.message && !code ? String(err.message) : app.errorText(err));
      const hint = custom.hint || (code === 'mic-denied' ? t('listen.problem.micDenied') : code === 'tab-no-audio' ? t('listen.problem.tabNoAudio') : '');
      const retry = () => { clearProblem(); if (source() === 'file') { if (fileUrl) video.play().catch(() => {}); else pickFile(); } else start(); };
      const actions = custom.actions || [
        SETTINGS_CODES.has(code)
          ? h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => app.router.go('settings/engines') }, [icon('settings', { class: 'icon-sm' }), t('common.openSettings')])
          : code === 'file-unreadable'
            ? h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => { clearProblem(); pickFile(); } }, t('listen.file.change'))
            : h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: retry }, code === 'tab-no-audio' ? t('listen.problem.chooseTab') : t('common.retry')),
      ];
      mount(problem, [
        icon('alert'),
        h('div.grow.listen-problem-text', [
          h('div.strong', message),
          hint ? h('div.small.muted', hint) : null,
          h('div.cluster.listen-problem-actions', actions),
        ]),
        h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('listen.problem.dismiss'), title: t('common.close'), onclick: clearProblem }, [icon('x')]),
      ]);
      problem.hidden = false;
    }
    function clearProblem() { problem.hidden = true; clear(problem); }

    async function checkOffline() {
      let blocked = false;
      if (!navigator.onLine && !app.demo) {
        const route = await app.privacyRoute().catch(() => null);
        blocked = Boolean(route) && [route.stt, route.mt].filter(Boolean).some((part) => part.where !== 'device' && part.where !== 'box');
      }
      if (disposed) return;
      offline.hidden = !blocked;
      if (blocked) {
        mount(offline, [
          icon('wifi-off'),
          h('div.grow.listen-problem-text', [
            h('div', t('listen.problem.offline')),
            h('div.cluster.listen-problem-actions', [
              h('button.btn.btn-sm', { type: 'button', onclick: () => app.router.go('settings/engines') }, [icon('settings', { class: 'icon-sm' }), t('common.openSettings')]),
            ]),
          ]),
        ]);
      }
    }

    // ---- session lifecycle ----------------------------------------------------------------------
    async function ensureSession() {
      if (session) return session;
      const mine = gen;
      const created = await app.createSession(config());
      if (mine !== gen || disposed) {
        created.stop?.({ drain: false })?.catch?.(() => {});
        throw Object.assign(new Error('superseded'), { code: 'aborted' });
      }
      session = created;
      sessionIsDemo = Boolean(/** @type {any} */ (created).demo);
      offs = [
        session.on('segment', onSegment),
        session.on('state', (next) => {
          const was = active();
          state = next;
          if (next.phase === 'idle' || next.phase === 'error') { running = false; app.allowSleep(); }
          if (was !== active()) { renderEmpty(); renderTools(); }
          renderState();
        }),
        session.on('level', ({ rms }) => mainMic.setLevel(rms)),
        session.on('error', (err) => {
          if (err?.fatal) { showProblem(err); drop(); closeTab(); renderAll(); } else toast.bad(err?.message && !err.code ? err.message : app.errorText(err));
        }),
      ];
      renderMixer();
      renderTools();
      return session;
    }

    /** Create (if needed) and start the session for the current source. */
    async function startSession() {
      const mine = gen;
      try {
        const current = await ensureSession();
        if (mine !== gen) return;
        if (!active()) elapsed = 0;
        running = true;
        app.keepAwake();
        renderEmpty();
        await current.start();
      } catch (err) {
        if (err?.code === 'aborted' || mine !== gen) return;
        console.error('[listen] start failed', err);
        showProblem(err);
        drop();
        closeTab();
        renderAll();
      }
    }

    /** The microphone button: start listening to the room or to a tab. */
    async function start() {
      clearProblem();
      if (source() === 'file') { togglePlay(); return; }
      if (source() === 'tab' && !app.demo) {
        if (tabSupport() !== 'ok') return;
        if (!tabStream && !(await openTab())) return;
      }
      await startSession();
    }

    async function stop() {
      running = false;
      app.allowSleep();
      try { await session?.stop({ drain: true }); } catch (err) { console.warn('[listen] stop failed', err); }
      closeTab();
      renderEmpty();
      renderState();
    }

    /** Discard the session (settings changed, view left, or a fatal error). Inputs stay open. */
    function drop() {
      gen += 1;
      running = false;
      app.allowSleep();
      for (const off of offs) off();
      offs = [];
      const old = session;
      session = null;
      old?.stop({ drain: false })?.catch?.(() => {});
      state = { phase: 'idle', side: null };
      mainMic.setLevel(0);
      renderState();
    }

    /** Languages or engines changed: the session is rebuilt, and resumes if it was live. */
    async function onConfigChange() {
      const resume = (running || active()) && !(sessionIsDemo && !app.demo);
      drop();
      renderAll();
      if (!resume) return;
      if (source() === 'file') { if (!video.paused && !video.ended) await startSession(); } else if (source() !== 'tab' || tabStream || app.demo) await startSession();
    }

    /** @param {Source} next */
    function setSource(next) {
      if (next === source()) return;
      drop();
      closeTab();
      if (!video.paused) video.pause();
      clear(subs);
      clearProblem();
      store.set('listen.source', next);
      renderAll();
    }

    async function playDemo() {
      clearProblem();
      drop();
      const wasDemo = app.demo;
      app.demo = true;
      try { await ensureSession(); } catch (err) { if (err?.code !== 'aborted') showProblem(err); return; } finally { app.demo = wasDemo; }
      await startSession();
    }

    // ---- tab or screen audio --------------------------------------------------------------------
    async function openTab() {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      } catch (err) {
        // NotAllowedError / AbortError: the user closed the picker — that is an answer, not a failure.
        if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') showProblem({ code: 'not-supported' });
        return false;
      }
      if (disposed || source() !== 'tab') { for (const track of stream.getTracks()) track.stop(); return false; }
      if (stream.getAudioTracks().length === 0) {
        for (const track of stream.getTracks()) track.stop();
        showProblem({ code: 'tab-no-audio' });
        return false;
      }
      tabStream = stream;
      for (const track of stream.getTracks()) track.addEventListener('ended', onTabEnded);
      return true;
    }
    function onTabEnded() {
      if (!tabStream) return;
      closeTab();
      if (running || active()) { toast(t('listen.tab.ended')); stop(); }
    }
    function closeTab() {
      const stream = tabStream;
      tabStream = null;
      if (!stream) return;
      for (const track of stream.getTracks()) {
        track.removeEventListener('ended', onTabEnded);
        try { track.stop(); } catch { /* already ended */ }
      }
    }

    // ---- file -----------------------------------------------------------------------------------
    function pickFile() { fileInput.value = ''; fileInput.click(); }

    /** @param {File} file */
    function openFile(file) {
      if (!isMedia(file)) {
        showProblem(null, { message: t('listen.file.wrongType'), actions: [h('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => { clearProblem(); pickFile(); } }, t('listen.empty.file.choose'))] });
        return;
      }
      clearProblem();
      drop();
      closeTab();
      closeFile();
      if (source() !== 'file') store.set('listen.source', 'file');
      fileUrl = URL.createObjectURL(file);
      fileName = file.name;
      audioOnly = /^audio\//.test(file.type);
      video.src = fileUrl;
      renderAll();
      video.play().catch(() => { /* no gesture yet: the status line says "press play" */ });
    }
    function closeFile() {
      clearTimeout(subsTimer);
      clear(subs);
      if (!fileUrl) return;
      try { video.pause(); } catch { /* not playing */ }
      video.removeAttribute('src');
      try { video.load(); } catch { /* nothing loaded */ }
      URL.revokeObjectURL(fileUrl);
      fileUrl = '';
      fileName = '';
    }
    function togglePlay() {
      if (!fileUrl) { if (running || active()) stop(); else pickFile(); return; }
      if (video.paused || video.ended) video.play().catch(() => {}); else video.pause();
    }
    scope.on(fileInput, 'change', () => { const file = fileInput.files?.[0]; if (file) openFile(file); });
    scope.on(video, 'loadedmetadata', () => { audioOnly = !video.videoWidth; renderMedia(); });
    scope.on(video, 'play', () => {
      renderState();
      if (source() === 'file' && fileUrl && !(session && running)) startSession();
    });
    scope.on(video, 'pause', renderState);
    scope.on(video, 'ended', () => { renderState(); if (running) stop(); });
    scope.on(video, 'error', () => {
      if (!fileUrl) return;
      drop();
      closeFile();
      showProblem({ code: 'file-unreadable' }, { message: t('listen.file.unplayable') });
      renderAll();
    });

    // drag a file anywhere onto the screen
    const carriesFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
    scope.on(root, 'dragenter', (event) => { if (!carriesFiles(event)) return; event.preventDefault(); dragDepth += 1; root.classList.add('is-dragging'); });
    scope.on(root, 'dragover', (event) => { if (carriesFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } });
    scope.on(root, 'dragleave', (event) => { if (!carriesFiles(event)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) root.classList.remove('is-dragging'); });
    scope.on(root, 'drop', (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      dragDepth = 0;
      root.classList.remove('is-dragging');
      const files = Array.from(event.dataTransfer.files || []);
      const file = files.find(isMedia) || files[0];
      if (file) openFile(file);
    });

    // ---- controls -------------------------------------------------------------------------------
    function setScale(delta) {
      const next = clampScale(clampScale(store.get('listen.captionScale')) + delta);
      store.set('listen.captionScale', next);
      renderTools();
      announce(t('listen.tools.size', { percent: fmt.percent(next) }));
      stick();
    }
    function setSpeak(value, tell = false) {
      store.set('audio.speak', Boolean(value));
      renderMixer();
      if (tell) toast(t(value ? 'listen.speak.on' : 'listen.speak.off'));
    }
    scope.on(originalSwitch, 'change', () => {
      store.set('listen.bilingual', originalSwitch.checked);
      for (const [id, line] of lines) { const seg = segments.get(id); if (seg) line.update(seg); }
      renderStage();
      stick();
    });
    scope.on(volume, 'input', () => { store.set('audio.originalVolume', Number(volume.value)); renderMixer(); });
    scope.on(speakSwitch, 'change', () => setSpeak(speakSwitch.checked));

    /** Small screens keep the player and the captions in view: the mixer opens in a sheet there. */
    /** @type {{close: () => void}|null} */ let mixerSheet = null;
    function openMixer() {
      if (mixerSheet) return;
      const sheet = app.openSheet({ title: t('listen.mixer.title'), body: h('div.listen-mixer-sheet', [mixerGrid]) });
      mixerSheet = sheet;
      Promise.resolve(sheet.closed).finally(() => { mixerSheet = null; mixer.appendChild(mixerGrid); });
    }

    function clearCaptions() {
      drop();
      closeTab();
      if (!video.paused) video.pause();
      segments.clear();
      lines.clear();
      clear(caps);
      clear(subs);
      elapsed = 0;
      following = true;
      unseen = 0;
      sessionIsDemo = false;
      renderAll();
      renderStage();
      toast(t('listen.cleared'));
    }

    async function exportCaptions() {
      const list = [...segments.values()].filter((seg) => seg.source?.text && seg.target?.text);
      if (!list.length) { toast(t('listen.export.empty')); return; }
      try {
        const mod = await import('../components/exportsheet.js');
        await mod.openExportSheet(app, { segments: list, title: t('listen.export.title'), name: fileName ? fileName.replace(/\.[^.]+$/, '') : undefined });
      } catch (err) {
        console.error('[listen] export failed', err);
        toast.bad(app.errorText(err));
      }
    }

    // ---- stage mode: full-screen captions for an audience ---------------------------------------
    function openStage() {
      if (stage) return;
      const list = h('div.listen-stage-lines');
      const exit = h('button.btn.btn-round.stage-close.listen-stage-exit', { type: 'button', onclick: closeStage }, [icon('x', { class: 'icon-sm' }), h('span', t('listen.stage.exit'))]);
      const { a } = langs();
      const el = h('div.stage.listen-stage', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('listen.stage.label'), 'data-phase': state.phase }, [
        h('div.listen-stage-top', [
          h('span.listen-stage-live', { 'aria-hidden': 'true' }),
          h('span.listen-stage-lang', { lang: a }, nameOf(a)),
          h('span.listen-stage-hint', t('listen.stage.escape')),
        ]),
        exit,
        list,
      ]);
      stage = { el, list, entered: false, opener: document.activeElement, undo: [] };
      document.body.appendChild(el);
      stage.undo.push(on(document, 'keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); closeStage(); } else if (event.key === 'Tab') { event.preventDefault(); exit.focus(); }
      }, true));
      stage.undo.push(on(document, 'fullscreenchange', () => { if (stage?.entered && !document.fullscreenElement) closeStage(); }));
      const current = stage;
      try {
        el.requestFullscreen?.({ navigationUI: 'hide' })?.then(() => { current.entered = true; }).catch(() => { /* the fixed overlay is the fallback */ });
      } catch { /* not allowed here: the fixed overlay is the fallback */ }
      exit.focus();
      app.keepAwake();
      renderStage();
    }

    function closeStage() {
      if (!stage) return;
      const { el, undo, opener, entered } = stage;
      stage = null;
      for (const off of undo) off();
      if (entered && document.fullscreenElement === el) document.exitFullscreen?.().catch(() => {});
      el.remove();
      if (!running) app.allowSleep();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    }

    function renderStage() {
      if (!stage) return;
      const recent = [...segments.values()].filter(hasText).slice(-STAGE_LINES);
      if (!recent.length) { mount(stage.list, [h('p.listen-stage-wait', t('listen.stage.waiting'))]); return; }
      mount(stage.list, recent.map((seg) => {
        const chips = (seg.adaptations || []).map(adaptationChip).filter(Boolean);
        return h('div.cap', { class: { interim: !isDone(seg) } }, [
          bilingual() && seg.source.text ? h('p.cap-src', { dir: 'auto', lang: seg.source.lang === 'auto' ? null : seg.source.lang }, seg.source.text) : null,
          seg.target.text
            ? h('p.cap-tgt', { dir: 'auto', lang: seg.target.lang }, seg.target.text)
            : h('p.cap-tgt', [h('span.listen-pending', { 'aria-hidden': 'true' }, [h('i'), h('i'), h('i')])]),
          chips.length ? h('div.listen-chips', chips) : null,
        ]);
      }));
    }

    // ---- floating captions (Document Picture-in-Picture) ----------------------------------------
    async function openPip() {
      const api = /** @type {any} */ (window).documentPictureInPicture;
      if (!api || pip) return;
      let win;
      try {
        win = await api.requestWindow({ width: 560, height: 320 });
      } catch (err) {
        console.warn('[listen] floating window refused', err);
        toast.bad(t('listen.pip.failed'));
        return;
      }
      if (disposed) { win.close(); return; }
      const doc = win.document;
      const html = document.documentElement;
      doc.title = t('listen.pip.title');
      for (const name of ['lang', 'dir', 'data-theme', 'data-contrast', 'data-motion']) {
        const value = html.getAttribute(name);
        if (value != null) doc.documentElement.setAttribute(name, value);
      }
      doc.documentElement.style.cssText = html.style.cssText;
      for (const sheet of document.querySelectorAll('link[rel~="stylesheet"], style')) doc.head.appendChild(doc.importNode(sheet, true));
      doc.body.className = 'listen listen-pip';
      doc.body.appendChild(panelBody);
      away.hidden = false;
      panel.classList.add('is-away');
      pip = { win };
      win.addEventListener('pagehide', closePip, { once: true });
      popBtn?.setAttribute('aria-pressed', 'true');
      following = true;
      win.requestAnimationFrame(() => stick());
    }

    function closePip() {
      if (!pip) return;
      const { win } = pip;
      pip = null;
      panel.insertBefore(panelBody, away);
      away.hidden = true;
      panel.classList.remove('is-away');
      popBtn?.setAttribute('aria-pressed', 'false');
      try { win.close(); } catch { /* already closing */ }
      following = true;
      stick();
      renderJump();
    }

    // ---- layout: the captions scroll inside the screen, so the page itself never has to ----------
    function measure() {
      let top = 0;
      /** @type {HTMLElement|null} */ let node = root;
      while (node) { top += node.offsetTop; node = /** @type {HTMLElement|null} */ (node.offsetParent); }
      root.style.setProperty('--listen-top', `${top}px`);
    }
    measure();
    scope.on(window, 'resize', () => { measure(); stick(); });
    if (typeof ResizeObserver === 'function') {
      const above = new ResizeObserver(measure);
      for (let node = root.previousElementSibling; node; node = node.previousElementSibling) above.observe(node);
      scope.add(() => above.disconnect());
    }
    scope.on(window, 'online', checkOffline);
    scope.on(window, 'offline', checkOffline);

    // ---- wiring ---------------------------------------------------------------------------------
    const clock = window.setInterval(() => {
      const now = Date.now();
      if (active() && state.detail !== 'paused') elapsed += now - lastTick;
      lastTick = now;
      renderTimer();
    }, 500);
    lastTick = Date.now();

    scope.add(() => {
      disposed = true;
      clearInterval(clock);
      mixerSheet?.close();
      closeStage();
      closePip();
      drop();
      closeTab();
      closeFile();
    });
    scope.add(store.subscribe('keys', () => { if (!running) drop(); }));
    scope.add(store.subscribe('engines.stt', onConfigChange));
    scope.add(store.subscribe('engines.whisperModel', onConfigChange));
    scope.add(store.subscribe('audio.speak', renderMixer));

    for (const seg of segments.values()) {
      const line = createLine(seg, true);
      lines.set(seg.id, line);
      caps.appendChild(line.el);
    }
    renderAll();
    stick();
    checkOffline();

    // Files handed to the app from outside (share sheet, "Open with"): the first audio or video file plays here.
    /** @type {any} */ let inbox = /** @type {any} */ (app).inbox || null;
    if (!inbox) { try { inbox = (await import('../../core/inbox.js')).inbox; } catch { inbox = null; } }
    const consume = () => {
      if (disposed || !inbox?.item?.files?.some(isMedia)) return;
      const item = inbox.take();
      const file = item?.files?.find(isMedia);
      if (file) openFile(file);
    };
    if (inbox) {
      consume();
      if (typeof inbox.on === 'function') scope.add(inbox.on('item', consume));
    }

    if (app.query.has('autostart') && source() !== 'file') start();
  },
};
