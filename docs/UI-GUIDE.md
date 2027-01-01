# l10n UI guide

How screens are built in this app. Read it with `docs/ARCHITECTURE.md` (module contracts). The living reference for the
components is `web/dev/kit.html` — open it before you write CSS.

## What "good" means here

l10n is sold to people who hold a phone out to a stranger. The screen must be calm, obvious and fast.

1. **The translation is the hero.** Translated text is the largest thing on screen (`.say`); the original is secondary;
   engine names, timings and scores are tertiary and sit behind a tap.
2. **One primary action per screen.** Everything else is quiet (`.btn-ghost`, `.btn-outline`) or lives in a sheet.
3. **Two voices.** Indigo (`--a…`) is always "me / side A", saffron (`--b…`) is always "them / side B". The gradient
   (`--grad`, `.btn-grad`, `.chip-grad`) marks the moment the two meet — hero actions only, never decoration.
4. **Every state is designed**: empty (teach: icon, one-line promise, one sentence of how, one action), loading
   (`.skeleton` / `.spinner`, never a blank area), partial, error (what happened + what to do next, `.banner-bad` or an
   inline message with a retry), offline, permission denied, "needs a key" (link to the right Settings section).
5. **Progressive disclosure.** Defaults work with zero configuration; options appear where they are needed.
6. **Phone first.** Design at 360 px wide, then let it breathe up to `--content-w`. Touch targets ≥ 44 px. Nothing
   important may sit under the bottom tab bar or the sticky dock.
7. **No jank.** No layout shift when text streams in, no spinners that flash for under 200 ms, no scroll jumps.

## Anatomy of a view

A view is an ES module under `web/js/ui/views/` with a default export:

```js
export default {
  /** @param {HTMLElement} root  the <main class="view"> element, already empty
   *  @param {import('../shell.js').ViewContext} ctx */
  async mount(root, ctx) {
    const { app, scope, route } = ctx;
    root.classList.add('myview');          // className is reset to 'view' before every mount
    ctx.setActions([/* top-bar buttons (icon buttons, .btn-sm) */]);
    // build DOM with h(); register teardown with scope.add(fn) / scope.on(target, type, fn)
    return () => { /* optional extra cleanup */ };
  },
};
```

- `route` is `{ name, params: string[], query: URLSearchParams }` — `#/library/glossary` gives `params[0] === 'glossary'`,
  `#/join/ABCD-EFGH?lang=hi` gives `params[0] === 'ABCD-EFGH'`. Navigate with `app.router.go('settings/engines')`;
  switch a tab without a history step with `app.router.replace('library/phrases')`.
- The shell re-mounts the current view when the UI language changes, so build everything from `t()` at mount time and
  keep long-lived state (a running session, unsaved input) in module scope or the store if it must survive that.
- Everything you start must stop when the view leaves: sessions, timers, media streams, object URLs, listeners, wake locks.
  `scope.add(cleanup)` is the one place for that.
- Document-like views (Library, Settings, Rooms lobby, Text) wrap their content in `div.page` (see `web/css/views.css`:
  `.page`, `.page-head`, `.section`, `.section-head`). Conversation-like views (Converse, Listen) use
  `.stream` + the sticky `.dock`; `web/js/ui/views/converse.js` is the reference implementation — read it first.

## Services (`web/js/app.js`)

```js
app.store            // settings: get(path) / set(path, value) / subscribe(path, fn) → off   (see core/store.js defaultState)
app.i18n  app.router
app.langs            // language registry module (core/languages.js): LANGUAGES, getLang(code), supports(code, engine), …
app.db               // Promise of the database (core/db.js): put/get/delete/all/count/clear on sessions|segments|phrases|terms|tm|kv
app.prefs()          // LocalePrefs of the device owner (region, measurement system, currency, time zone, numbering)
app.rates            // FX rates in use ({base, date, rates, source}) or null
app.demo             // true with ?demo — sessions are scripted (pipeline/demo.js); use it for screenshots and UI tests
app.createSession(config)      // → Session (or DemoSession); see ARCHITECTURE.md › Pipeline for config, methods and events
app.pickLanguage({ value, side, title, allowAuto, engine, exclude })   // → Promise<code | null>
app.audioRouter()    // → Promise<OutputRouter | null>
app.privacyRoute()   // → Promise<PrivacyRoute | null>   where each stage runs right now
app.openSheet({ title, body, foot, wide })   app.confirm({ title, message, confirm, danger }) → Promise<boolean>
app.toast(message, { tone, action })  app.toast.ok()  app.toast.bad()
app.errorText(err)   // localized message for an AppError code
app.keepAwake() / app.allowSleep()
app.touchLanguage(code)        // remember a language as recently used
```

## Shared components (reuse; do not fork)

| Module | What it gives you |
|---|---|
| `ui/components/segment.js` | `createBubble(segment, { who, showSource, onReplay, onStar, onPractice, onDetails }) → { el, update(segment) }`, `openSegmentDetails(app, segment)`, `adaptationChip(ad)`, `verifyChip(seg)`, `wantsRoman(seg)` |
| `ui/components/controls.js` | `micButton({ label, side, size, onClick }) → { el, setPhase(phase, active), setLevel(rms), setLabel }`, `pairBar(app, { pathA, pathB, roleA, roleB, allowAutoB, swap, onChange }) → { el, render }`, `statusText(state, { a, b, kind })` |
| `ui/components/exportsheet.js` | `openExportSheet(app, { segments, title, name })` — SRT, WebVTT, TXT, CSV, TMX, JSON |
| `ui/langpicker.js` | `pickLanguage(app, opts)` (use `app.pickLanguage`), `langBadge(code)` |
| `ui/sheet.js` | `openSheet(opts) → { el, body, close(value), closed, setFoot }`, `confirmSheet(opts)` |
| `ui/toast.js` | `toast(message, opts)` |
| `ui/icons.js` | `icon(name, { class, title })` (names in `ICON_NAMES`, all shown in the kit), `logoMark(size)` |
| `core/dom.js` | `h('button.btn.btn-primary', { type: 'button', onclick }, [icon('check'), label])`, `mount`, `clear`, `Scope` |
| `core/util.js` | `debounce`, `copyText`, `downloadFile(filename, mime, content)`, `share`, `loadScript(url)`, `vendorUrl(file)`, `AppError`, `uid`, `sleep` |
| `core/i18n.js` | `t(key, params)`, `fmt.number/percent/compact/currency/unit/duration/relative/list/date/time/bytes`, `i18n.langName(code)`, `i18n.dir` |

If a shared piece lacks something you need, work around it locally and put the request in your report — do not edit
files you do not own.

## CSS

- Tokens: `web/css/tokens.css`. Components: `web/css/components.css` (buttons, chips, fields, cards, lists/rows, banners,
  tabs, sheets, toasts, mic, dock, bubbles, captions, …). Layout helpers: `web/css/base.css` (`.stack`, `.cluster`,
  `.between`, `.grow`, `.grid-2`, `.muted`, `.faint`, `.small`, `.h-page`, `.h-section`, `.h-label`, `.lead`, `.truncate`, …).
- Your own rules go in your view's stylesheet (`web/css/view-<name>.css`, already linked from `index.html`), prefixed
  with your view's class. Layout only: spacing, grids, sizes. Colours, radii, shadows and fonts come from tokens.
- **Logical properties only** (`margin-inline-start`, `padding-block`, `inset-inline-end`, `text-align: start`).
  Never `left`/`right`. Directional icons (arrows, chevrons) get the class `flip-rtl`.
- Light and dark both come from tokens; never write a colour literal. High contrast and reduced motion are handled by
  tokens/base too — do not fight them.
- No fixed widths on anything that holds text. Let text wrap; truncate only secondary metadata (`.truncate`).

## Words

- Every visible or spoken-by-screen-reader string comes from `t('<namespace>.<key>', params)`. Your view owns one
  namespace file `i18n/source/<namespace>.json`:

  ```json
  { "empty.title": { "message": "Nothing here yet", "description": "Headline of the empty History list." } }
  ```

  The description is written for a translator who cannot see the screen: say where the text appears, what the
  placeholders hold, whether it is a button, and any length limit. Rebuild with `npm run i18n:build` when
  `scripts/i18n-build.mjs` exists, otherwise `node /tmp/claude-0/s/420872249052/scratchpad/build-en.mjs`.
- ICU MessageFormat: `{count, plural, =0 {No listeners} one {# listener} other {# listeners}}`,
  `{who, select, you {You} other {They}}`. Whole sentences only — never glue translated fragments together, never
  build a sentence by concatenation, never rely on English word order. A sentence with a link or a button in the middle
  becomes two messages or an icon + label.
- Numbers, dates, durations, sizes, lists: `fmt.*` (they follow the user's locale, region and numbering system).
- Text in a *content* language (transcripts, phrases, language names in their own script) carries `lang="<code>"` and
  `dir="auto"`, so fonts, line-breaking and bidi are right inside any UI language.
- Voice: plain, warm, short. Say what will happen ("Start listening"), not how ("Initialize capture"). No jargon in
  primary UI: "speech recognition" not "STT", "on this device" not "local inference". Errors say what to do next.
- Common words (Close, Cancel, Save, Delete, Copy, Search, Retry…) already exist under `common.*`; language-related
  strings under `lang.*`; status lines under `status.*`; insight chips under `insight.*`. Reuse them.

## Accessibility (checked in review)

- Real elements: `button` for actions, `a[href]` for navigation, `label` wrapping or `for`-linked to every field.
- Every control is reachable and operable by keyboard, with visible focus; Escape closes overlays; tabs and listboxes
  move with arrow keys; icon-only buttons have `aria-label` (and usually `title`).
- Live text (`captions`, status) sits in `aria-live="polite"` regions; do not re-announce whole transcripts.
- Toggles expose state (`aria-pressed`, `aria-checked`, `aria-selected`, `aria-expanded`).
- Never colour alone: pair it with an icon or text.
- Respect the in-app text scale (`--scale`): use `rem`/tokens, not `px`, for type and spacing.

## See it before you say it works

```bash
node scripts/serve.mjs --root web --port <your port> --quiet &        # remember the PID; stop it by PID when done
S=/tmp/claude-0/s/420872249052/scratchpad
node $S/shot.mjs "http://localhost:<port>/?demo&skipOnboarding#/<route>" $S/<you>/desktop.png            # 1280×900, light
node $S/shot.mjs "http://localhost:<port>/?demo&skipOnboarding#/<route>" $S/<you>/phone-dark.png --mobile --dark
node $S/shot.mjs "http://localhost:<port>/?demo&skipOnboarding&locale=ar-XB#/<route>" $S/<you>/rtl.png --mobile
node $S/shot.mjs "http://localhost:<port>/?demo&skipOnboarding&locale=en-XA#/<route>" $S/<you>/long.png --mobile
```

(Query string before the hash. Options: `--w`, `--h`, `--mobile`, `--dark`, `--full`, `--wait <ms>`, `--click <selector>`.
The script prints console errors and warnings — there must be none, including `[i18n] missing message`.) Then **open the
PNG with the Read tool and look at it** as a designer would: alignment, rhythm, hierarchy, contrast, clipping, overflow,
what a first-time user would understand. For interaction flows write your own Playwright script in your scratch
directory (copy `shot.mjs` as a start). `ar-XB` is a pseudo-locale that mirrors the layout; `en-XA` lengthens every
string by ~40 % with accents — both must look right. A view is not finished until you have looked at it on a phone
and a desktop, in light and dark, mirrored, and with long strings, in each of its main states.
