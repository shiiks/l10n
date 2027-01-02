/**
 * Shared JSDoc typedefs. This module has no runtime exports besides the version marker;
 * import types with `import('../types.js').Segment`.
 */

/**
 * @typedef {'a'|'b'} Side  a = the device owner ("me"); b = the other party / the source being listened to
 */

/**
 * @typedef {import('./l10n/adapt.js').Adaptation} Adaptation
 * @typedef {import('./l10n/glossary.js').Term} Term
 * @typedef {import('./l10n/glossary.js').TermHit} TermHit
 * @typedef {import('./l10n/exports.js').Cue} Cue
 */

/**
 * @typedef {Object} Note
 * @property {'idiom'|'register'|'ambiguity'|'culture'|'entity'|'warning'} type
 * @property {string} text   already in the UI user's language when produced by an LLM
 * @property {string} [span] the source words it refers to
 */

/**
 * One utterance travelling through the pipeline. Mutable: the same id is re-emitted as it is enriched.
 * @typedef {Object} Segment
 * @property {string} id
 * @property {number} seq
 * @property {Side} side
 * @property {number} t0   ms since session start (audio start, best effort)
 * @property {number} t1   ms since session start (audio end)
 * @property {{lang:string, text:string, final:boolean, detected?:string}} source
 * @property {{lang:string, text:string, final:boolean, engine?:string, roman?:string, error?:string}} target
 * @property {Adaptation[]} adaptations
 * @property {{hits:TermHit[], misses:TermHit[]}|null} terms
 * @property {{kind:'exact'|'fuzzy', score:number}|null} tm
 * @property {{back:string, score:number, level:'ok'|'check'|'risk', flags:string[]}|null} verify
 * @property {Note[]} notes
 * @property {{stt?:number, mt?:number, tts?:number, total?:number}} ms
 * @property {boolean} [starred]
 */

/**
 * @typedef {Object} LocalePrefs
 * @property {string} locale       BCP-47 used for formatting, e.g. 'hi-IN'
 * @property {'metric'|'us'|'uk'} measurement
 * @property {string} currency     ISO 4217
 * @property {string} timeZone     IANA zone
 * @property {'indian'|'western'} numbering
 */

/**
 * Where each stage of the pipeline sends data; drives the privacy route shown in the UI.
 * @typedef {'device'|'google'|'gemini'|'anthropic'|'bhashini'|'box'|'vendor'|'mymemory'} Where
 *   'vendor': the speech service of the browser's maker (in Chrome that is 'google'); 'mymemory': the second free
 *   translation service, used only when the first one fails and the fallback is switched on
 * @typedef {{id: string, where: Where, also?: Where}} RouteStage   also: a second place the data may go (a fallback service)
 * @typedef {{stt: RouteStage|null, mt: RouteStage|null, tts: RouteStage|null}} PrivacyRoute
 */

/**
 * @typedef {'idle'|'connecting'|'listening'|'thinking'|'speaking'|'draining'|'error'} Phase
 * @typedef {{phase: Phase, side?: Side|null, detail?: string}} SessionState
 */

/**
 * @typedef {Object} SessionConfig
 * @property {'converse'|'listen'|'text'} kind
 * @property {{lang:string}} a
 * @property {{lang:string}} b
 * @property {{type:'mic'|'tab'|'file'|'none', stream?:MediaStream, element?:HTMLMediaElement}} input
 * @property {'chunked'|'realtime'} mode
 * @property {'auto'|'manual'} turn
 * @property {Object} [overrides]
 */

export const TYPES_VERSION = 2;
