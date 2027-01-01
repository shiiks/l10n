# l10n v2 — architecture & module contracts

This file is the contract between modules. If code and this file disagree, fix one of them in the same change.

## Product in one paragraph

l10n is a live interpreter that **localizes, not just translates**. Speech, media or text goes in; the listener gets the
meaning in their language *and their locale* (units, money, number systems, time zones), with terminology control
(glossary + translation memory), a trust layer (meaning check), a script bridge (romanization), and ways to share a live
session with many listeners, each in their own language. It runs as a static web app (no backend), installs as a PWA, and
the same engine protocol is served by an offline box (Raspberry Pi) for the hardware phase.

## Ground rules (every module)

- **Vanilla ES modules, no build step.** Files under `web/` are deployed as-is. Browser-first; modules marked *pure* must
  also import and run under Node 22 (no `window`/`document` access at import time; guard with `typeof`).
- **No runtime dependencies** except the vendored files in `web/vendor/`. Network access only through an injectable
  `fetchImpl` parameter (default `globalThis.fetch`), never at import time.
- **Types:** JSDoc. Shared typedefs live in `web/js/types.js`; refer to them as `import('../types.js').Segment`.
  `npm run typecheck` (tsc `checkJs`) must stay clean for files you add.
- **No user-visible English in logic modules.** Return codes/data; the UI formats them with `t()`. Numbers, units and
  dates are formatted with `Intl.*` for an explicit locale argument — never the ambient default locale.
- **Never build HTML from strings that contain user/model/network text.** UI uses `h()` from `core/dom.js`
  (text nodes / attributes only). `innerHTML` is allowed only with static literals.
- **Unicode-correct:** iterate by code point (`for…of`, `Array.from`) or by grapheme/word with `Intl.Segmenter`;
  normalise with NFC before comparing; never `toUpperCase()` for comparisons (use `toLocaleLowerCase(lang)` or NFKC
  case-fold); never assume spaces separate words (CJK, Thai) or that text is LTR.
- **Tests:** unit tests in `test/unit/<name>.test.js` with `node:test` + `node:assert/strict`
  (`node --test test/unit/<name>.test.js`). Test behaviour, including non-Latin scripts and RTL.
- **Ownership:** only create/modify the files you were assigned. Do not run git commands that change state, do not
  `npm install` (dev deps are installed: `ws`, `fake-indexeddb`, `peer`, `playwright`, `typescript`).
- Legacy v1 code for reference: `git show 9a1b329:web/app.js` (also `media.js`, `realtime.js`, `bhashini.js`,
  `pcm-worklet.js`, `index.html`, `style.css`; tests under `test/`).

## Layout

```
web/                        the app (static)
  index.html  manifest.webmanifest  sw.js  favicon.svg  icons/
  css/        tokens.css base.css components.css views.css
  js/
    main.js                 bootstrap
    types.js                shared JSDoc typedefs
    core/                   dom.js store.js bus.js i18n.js router.js util.js languages.js languages.data.js db.js
    l10n/                   adapt.js numerals.js glossary.js tm.js romanize.js detect.js verify.js exports.js   (pure)
    engines/                registry.js + stt-*.js mt-*.js tts-*.js realtime.js notes.js local.js
    audio/                  capture.js router.js worklets/pcm-worklet.js
    pipeline/               session.js demo.js
    rooms/                  protocol.js transports.js
    ui/                     shell.js icons.js toast.js sheet.js langpicker.js components/*.js views/*.js
  locales/                  <locale>.json   (generated: flat { "ns.key": "ICU message" })
  vendor/                   third-party files, each with its licence header
i18n/source/<ns>.json       source strings + translator notes (source of truth for English)
scripts/                    i18n-build.mjs i18n-check.mjs serve.mjs gen-icons.mjs
test/unit/  test/e2e/       node:test unit tests; Playwright e2e + protocol-faithful mocks
edge/                       offline engine server for the Raspberry Pi box (Python)
server/                     optional helpers (ephemeral-token server, signalling)
docs/
```

## Shared types (`web/js/types.js`)

```js
/**
 * @typedef {'a'|'b'} Side              a = the device owner ("me"), b = the other party / the source being listened to
 *
 * @typedef {Object} Segment            one utterance travelling through the pipeline (mutable; same id is re-emitted)
 * @property {string} id
 * @property {number} seq               monotonically increasing per session
 * @property {Side} side                who spoke
 * @property {number} t0                ms since session start (audio start of the utterance, best effort)
 * @property {number} t1                ms since session start (audio end)
 * @property {{lang:string, text:string, final:boolean, detected?:string}} source
 * @property {{lang:string, text:string, final:boolean, engine?:string, roman?:string}} target
 * @property {Adaptation[]} adaptations quantities localised for the listener (see l10n/adapt.js)
 * @property {{hits:TermHit[], misses:TermHit[]}|null} terms   glossary verification
 * @property {{kind:'exact'|'fuzzy', score:number}|null} tm    translation-memory hit that produced/assisted target
 * @property {{back:string, score:number, level:'ok'|'check'|'risk', flags:string[]}|null} verify   meaning check
 * @property {Note[]} notes             interpreter's notes (idioms, register, ambiguity…)
 * @property {{stt?:number, mt?:number, tts?:number, total?:number}} ms   per-stage latency
 * @property {boolean} [starred]
 *
 * @typedef {Object} Note
 * @property {'idiom'|'register'|'ambiguity'|'culture'|'entity'|'warning'} type
 * @property {string} text              already in the UI user's language when produced by an LLM
 * @property {string} [span]            the source words it refers to
 *
 * @typedef {Object} LocalePrefs        how the listener wants quantities expressed
 * @property {string} locale            BCP-47 for formatting, e.g. 'hi-IN'
 * @property {'metric'|'us'|'uk'} measurement
 * @property {string} currency          ISO 4217, e.g. 'INR'
 * @property {string} timeZone          IANA, e.g. 'Asia/Kolkata'
 * @property {'indian'|'western'} numbering   lakh/crore vs million/billion grouping
 */
```

`Adaptation`, `TermHit`, `Term`, `Cue` are defined by their modules below and re-exported as typedefs from `types.js`.

## Pure modules (`web/js/l10n/*`, Node-testable)

### `adapt.js` + `numerals.js` — "localize, don't just translate"

```js
// numerals.js
export function parseLocalizedNumber(str, lang)            // '1,00,000' | '1.000,5' (de) | '१२,५००' | '٣٫٥' → number | NaN
export function toDigits(str, numberingSystem)             // 'latn'|'deva'|'beng'|'arab'|'arabext'|'taml'|… digit transliteration
export function magnitudeValue(word, lang)                 // 'lakh'|'lac'|'लाख'|'crore'|'करोड़'|'million'|'billion'|'thousand'|'हज़ार'|'k'|'m'|'bn' → 1e5… | null
export function describeMagnitude(value, numbering, locale)// (2500000,'indian','en-IN') → '25 lakh' ; (…, 'western','en-US') → '2.5 million'; localised via Intl where possible

// adapt.js
/**
 * @typedef {Object} Adaptation
 * @property {'length'|'mass'|'temperature'|'volume'|'speed'|'area'|'currency'|'magnitude'|'time'|'date'} kind
 * @property {number} start  @property {number} end      UTF-16 offsets of the matched span in the SOURCE text
 * @property {string} source                            matched source text, e.g. '5 miles'
 * @property {number} value  @property {string} unit    parsed value and canonical unit ('mile', 'USD', 'fahrenheit', …)
 * @property {{value:number, unit:string, text:string}|null} out   converted + formatted for prefs.locale, e.g. {8.05,'kilometer','8 km'}
 * @property {boolean} approx                           true when rounded or when FX rates are involved
 * @property {'converted'|'ambiguous'|'info'} status     'ambiguous' e.g. date 03/04/2027 (MDY vs DMY), 'info' = nothing to convert but worth showing
 * @property {string} [note]                             machine code for the UI, e.g. 'fx-static', 'date-mdy-dmy', 'tz-next-day'
 * @property {string} [alt]                              second reading for ambiguous items, formatted
 */
export function detectQuantities(text, lang)             // detection only → [{kind,start,end,source,value,unit, ...}]
export function adapt(text, srcLang, prefs, ctx)         // ctx: { rates?, now?: Date, srcRegion?: string } → Adaptation[] (only items whose source form differs from the listener's conventions)
export function defaultPrefs(locale, timeZone)           // region → LocalePrefs (US → 'us' measurement; IN/PK/BD/NP/LK → 'indian' numbering; …)
export async function loadRates(opts)                    // { fetchImpl, storage, now } → { base:'USD', date:'2027-01-02', rates:{INR:…}, source:'live'|'cache'|'static' }
export const STATIC_RATES                                // dated fallback table
```

Detection must cover, at minimum, English + Hindi (Devanagari and romanised) + language-neutral symbols, and be easy
to extend via per-language unit/word tables: currency (`$20`, `20 dollars`, `₹500`, `Rs. 500`, `€15`, `20 USD`,
`5 lakh rupees`, `$1.2 billion`), length/mass/volume/area/speed/temperature (imperial ⇄ metric), large-number words
(lakh/crore ⇄ million/billion), clock times with zones (`3 PM PST`, `15:00 UTC`, `9:30 am Eastern`) converted to
`prefs.timeZone`, and numeric dates whose day/month order is ambiguous. False positives are worse than misses:
`adapt()` should be conservative (no conversion of plain numbers, years, phone numbers, versions).

### `glossary.js` — terminology control

```js
/** @typedef {{id:string, source:string, target:string|null, srcLang?:string, tgtLang?:string, caseSensitive?:boolean, note?:string}} Term
 *  target === null means do-not-translate (keep source form).
 *  @typedef {{term:Term, found:string}} TermHit */
export function protect(text, terms, opts)      // opts {srcLang,tgtLang} → { text, slots }  replaces matched terms by engine-safe placeholders (longest match first, word-boundary aware via Intl.Segmenter, NFC, case-insensitive unless caseSensitive)
export function restore(text, slots)            // → { text, restored:number, lost:Slot[] }  tolerant of spacing/case changes MT engines make to placeholders
export function verify(sourceText, targetText, terms, opts) // → { hits:TermHit[], misses:TermHit[] }
export function promptBlock(terms, opts)        // glossary rendered for LLM prompts ('' when no terms apply)
export function parseCsv(text)                  // 'source,target,srcLang,tgtLang,note' (+ TSV) → Term[]
export function toCsv(terms)
```

### `tm.js` — translation memory

```js
export function normalize(text)                 // NFC, locale-independent case fold, collapsed whitespace, trimmed trailing punctuation
export function similarity(a, b)                // 0..1, character-trigram Dice on normalized text (works for unsegmented scripts)
export class TranslationMemory {
  constructor(storage)                          // storage: { get(key), put(key,value), delete(key), all(), clear() } (all async)
  async lookup(src, tgt, text, opts)            // opts {fuzzy?:boolean, min?:0.85} → { target, score, kind:'exact'|'fuzzy', entry } | null
  async store(src, tgt, text, target, meta)     // meta {engine}; increments use count, keeps latest target
  async stats()                                 // { entries, pairs:{ 'en|hi': n }, uses }
  async exportTmx()                             // TMX 1.4b string
  async importTmx(xml)                          // → number imported (tolerant parser, no DOMParser dependency)
  async clear()
}
export class MemoryStorage                      // Map-backed storage for tests / private mode
```

### `romanize.js` + `detect.js` — script bridge

```js
// detect.js
export function scriptOf(text)                  // dominant ISO 15924 script: 'Latn'|'Deva'|'Beng'|'Guru'|'Gujr'|'Orya'|'Taml'|'Telu'|'Knda'|'Mlym'|'Sinh'|'Arab'|'Hebr'|'Cyrl'|'Grek'|'Hang'|'Hira'|'Kana'|'Hani'|'Thai'|… | 'Zyyy'
export function scriptsIn(text)                 // [{script, share}] sorted desc
export function guessLanguage(text, candidates) // → { lang, confidence, method:'script'|'stopwords' } | null   (offline heuristic; engines refine)
export function isRtlScript(script)

// romanize.js
export function canRomanize(script)
export function romanize(text, lang, opts)      // opts {style:'simple'|'iso'} → Latin string. Deterministic, offline.
```

`romanize` must handle the Brahmic family (Deva, Beng incl. Assamese, Guru, Gujr, Orya, Taml, Telu, Knda, Mlym, Sinh)
with inherent-vowel and virama handling, nukta, anusvara/visarga/chandrabindu, Hindi/Marathi-style final-schwa deletion
when `lang` says so, Tamil's lack of voicing distinction; plus Cyrillic (ru, uk, bg, sr), Greek, Hangul (Revised
Romanization, algorithmic), Kana (Hepburn), and an *approximate* consonantal reading for Arabic-script text (marked by
the caller as approximate). Han and Thai return the input unchanged (`canRomanize` false).

### `verify.js` — meaning check

```js
export function chrF(a, b, opts)                // character n-gram F-score 0..1 (n up to 6), on normalized text
export function wordDiff(a, b, lang)            // [{op:'eq'|'del'|'ins', text}] using Intl.Segmenter word granularity
export function compare(source, back, lang)     // → { score, level:'ok'|'check'|'risk', flags:string[], diff }
// flags: 'number-mismatch' (a number in source is absent/different in back), 'negation-mismatch', 'length-mismatch', 'empty'
```

### `exports.js` — subtitles and interchange

```js
/** @typedef {{index:number, start:number, end:number, lines:string[], lang:string}} Cue   times in seconds */
export function wrapLines(text, lang, maxChars, maxLines)   // balanced line breaking with Intl.Segmenter (never mid-word; CJK/Thai aware)
export function buildCues(segments, opts)       // opts { which:'target'|'source'|'bilingual', maxCharsPerLine=42, maxLines=2, minDur=1, maxDur=7, cps=17 }
export function toSrt(cues)   export function toVtt(cues, opts)
export function toTxt(segments, opts)           // opts { which, timestamps:boolean, locale }
export function toCsv(segments)                 // RFC 4180, UTF-8 BOM optional
export function toJson(session, segments)
export function toTmx(segments, opts)           // opts { srcLang, tgtLang }
```

## Core (`web/js/core/*`)

- `dom.js` — `h(tag, props, children)` hyperscript (`'button.btn.btn-primary'` selector syntax, `on*` listeners,
  `dataset`, `aria-*`, `class` accepts arrays/objects), `mount(parent, node)`, `clear(node)`, `frag()`, `on(el, ev, fn)`.
- `bus.js` — `class Emitter { on(type, fn) → off ; once ; emit(type, payload) }`.
- `store.js` — `store.get(path)`, `store.set(path, value)`, `store.update(path, fn)`, `store.subscribe(path, fn) → off`;
  settings persisted (debounced) to `localStorage['l10n.v2']`, migrated from v1 keys.
- `i18n.js` — `await i18n.init()`, `i18n.setLocale(tag)`, `t(key, params)` (ICU subset: `{x}`, `plural` with `=n`/CLDR
  categories/`#`, `select`, nested), `i18n.dir`, `i18n.locale`, `fmt.number/percent/duration/relative/list/date`,
  `langName(code)`, pseudo-locales `en-XA` (accented+expanded) and `ar-XB` (fake RTL). DOM binding via `data-i18n`.
- `router.js` — hash routes (`#/converse`, `#/listen`, `#/text`, `#/rooms`, `#/join/<code>`, `#/library/<tab>`, `#/settings/<section>`).
- `languages.js` / `languages.data.js` — the registry (see below).
- `db.js` — IndexedDB wrapper, stores `sessions`, `segments`, `phrases`, `terms`, `tm`, `kv`.

### Language registry

```js
/** @typedef {Object} Lang
 * @property {string} code      canonical app code: ISO 639 (+script/region only when needed): 'hi', 'zh-Hans', 'pt-BR'
 * @property {string} name      English name          @property {string} autonym
 * @property {string} script    ISO 15924             @property {boolean} rtl
 * @property {string} region    default region for formatting ('IN')
 * @property {string} [group]   'indian' | undefined
 * @property {Object} s         engine support: { ws?: 'hi-IN' (Web Speech tag), wh?: 'hi' (Whisper), live?: 'hi' (Gemini Live target),
 *                               bh?: 'hi' (Bhashini), gt?: 'hi' (Google endpoint), cmt?: 'hi' (Chrome on-device Translator) } */
export const LANGUAGES            export function getLang(code)          export function resolveLang(tag)   // tolerant aliasing
export function supports(code, engine)      export function localeFor(code, region)     export function byGroup()
```

### `db.js`

```js
export async function openDb(name = 'l10n', indexedDBImpl = globalThis.indexedDB)
// → { put(store, value), get(store, key), delete(store, key), all(store, {index, query, limit, reverse}), count(store), clear(store), close() }
// stores/keys/indexes: sessions(id; startedAt) segments(id; sessionId+seq) phrases(id; createdAt) terms(id) tm(key; pair) kv(key)
export function tmStorage(db)     // adapter implementing tm.js storage over the 'tm' store
```

## Engines (`web/js/engines/*`)

Uniform adapters, registered in `registry.js`, each declaring `{ id, kind:'stt'|'mt'|'tts', where:'device'|'google'|'gemini'|'anthropic'|'bhashini'|'box', needs:['geminiKey'?…], supports(lang) }`.
`where` feeds the privacy route shown in the UI.

```js
// streaming speech-to-text from the microphone
stt.listen({ lang, onInterim(text), onFinal(text, meta), onState(state), onError(err) }) → { stop(), abort() }
// chunk speech-to-text (file / tab / mic through the chunker)
stt.transcribe(float32_16k, lang /* or 'auto' */) → Promise<{ text, lang? }>
// machine translation
mt.translate(text, src /* or 'auto' */, tgt, { glossary?, formality?, context?, signal? }) → Promise<{ text, detected?, roman? }>
// text-to-speech; `destination` is an AudioNode when the engine renders through WebAudio (enables split-ear routing)
tts.speak(text, lang, { rate?, voice?, destination?, signal? }) → Promise<void>   tts.cancel()
```

`realtime.js` keeps the v1 `RealtimeTranslator` (Gemini Live) as an ES module, plus `opts.destination` (AudioNode to
play into instead of `ctx.destination`) so two sessions can be panned to separate ears.

## Audio (`web/js/audio/*`)

- `capture.js` — v1 `media.js` as a module: `openElementSession`, `openStreamSession`, `SpeechChunker`, level metering.
- `router.js` — `class OutputRouter { constructor(ctx); node(side) → AudioNode; setMode('default'|'split'|'devices', {sinkA, sinkB}); listOutputs(); capabilities }`.
  `split` pans side A's voice hard left and side B's hard right (two people share one pair of earbuds);
  `devices` routes each side to a different output device where `setSinkId` exists.

## Pipeline (`web/js/pipeline/session.js`)

```js
/** @typedef {Object} SessionConfig
 * @property {'converse'|'listen'|'text'} kind
 * @property {{lang:string}} a            my language (for 'listen': the language I want to hear)
 * @property {{lang:string}} b            other language ('auto' allowed where the engine can detect)
 * @property {{type:'mic'|'tab'|'file'|'none', stream?:MediaStream, element?:HTMLMediaElement}} input
 * @property {'chunked'|'realtime'} mode
 * @property {'auto'|'manual'} turn       converse: detect who speaks vs. tap a side
 * @property {Object} [overrides]         per-session engine/feature overrides of store settings.
 *                                        overrides.transcribeOnly: true → speech-to-text only (room hosts): no MT, no TTS,
 *                                        no enrichments; every segment's target mirrors its source. */
export class Session extends Emitter {
  constructor(config, deps)               // deps: { store, engines (registry module), db|null, router (OutputRouter)|null,
                                          //         prefs() → LocalePrefs of side a, rates() → FX rates|null (passed to adapt as ctx.rates), now() }
                                          // all injected; tests pass fakes. The app builds these in web/js/app.js createSession().
  async start()      async stop(opts)     // stop({drain:true}) lets the last translation finish
  setActiveSide(side)                     // manual turns: 'a' | 'b' | null
  async pushText(text, side)              // typed input through the same post-processing chain
  replay(segmentId)                       // speak a segment's translation again
  get state()                             // { phase, side, detail }
}
// events: 'state' {phase:'idle'|'connecting'|'listening'|'thinking'|'speaking'|'draining'|'error', side?, detail?}
//         'level' {rms, side?}   'segment' Segment   'error' {code, message, fatal}   'usage' {...}   'route' PrivacyRoute
```

Post-processing chain for every final source utterance (chunked mode; realtime mode skips 2–4 because the model already
translated, and runs the rest on its transcripts):

1. source text normalisation, language/side resolution
2. translation-memory lookup (exact hit short-circuits MT)
3. glossary `protect` → MT → `restore` (LLM engines get `promptBlock` instead) → glossary `verify`
4. TM store
5. locale adaptation (`adapt`) for the listener of that direction
6. romanization (engine-provided when available, else `romanize`)
7. speak (TTS or realtime audio) through the `OutputRouter`
8. optional async enrichments that re-emit the segment: meaning check (back-translation + `compare`), interpreter's notes

`pipeline/demo.js` exports `class DemoSession` with the same events and methods, replaying a scripted bilingual
conversation (used for onboarding, screenshots and UI tests; no microphone or keys needed).

## Rooms (`web/js/rooms/*`)

One speaker, many listeners, every listener in their own language. The host sends **source-language text segments**;
each guest device translates and speaks locally with its own engines (the host pays nothing per listener).

```js
// protocol.js (transport-agnostic, pure)
// host→guest: {t:'hello', v:1, room:{name, lang, startedAt}} {t:'seg', id, seq, lang, text, final, ts} {t:'end'} {t:'ping', ts}
// guest→host: {t:'join', v:1, lang, name?} {t:'lang', lang} {t:'pong', ts} {t:'bye'}
export class RoomHost extends Emitter { constructor(transport); async open({name, lang}) → code; publish(segment); close(); get audience() }
export class RoomGuest extends Emitter { constructor(transport); async join(code, {lang}); setLang(lang); leave() }   // emits 'hello' | 'seg' | 'state' | 'end'
export function makeRoomCode()            export function roomUrl(code, base)
// transports.js: LoopbackTransport (tests), PeerTransport (WebRTC data channels through PeerJS signalling), HubTransport (WebSocket to the offline box)
```

## UI

- Design tokens and components: `web/css/*.css`; live reference at `web/dev/kit.html`. Reuse classes; do not invent
  one-off colours, radii or shadows. Use logical properties only (`margin-inline`, `inset-inline-start`, `text-align: start`).
- Every visible string goes through `t('ns.key', params)`; add strings to `i18n/source/<your-namespace>.json`
  (`{ "key": { "message": "…", "description": "context for translators" } }`) and run `npm run i18n:build`.
- Transcript text nodes carry `lang` and `dir="auto"` so fonts, line-breaking and bidi are right per language.
- Accessibility: every control reachable by keyboard, visible focus, `aria-live` for captions/status, ≥ 44 px touch
  targets, respects `prefers-reduced-motion` and the in-app text-scale/contrast settings.
