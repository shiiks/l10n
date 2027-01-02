#!/usr/bin/env node
/**
 * Mock of Gemini's Live API (BidiGenerateContent) for testing the realtime engine without an API key.
 * It speaks the message shapes of the real service (docs: live-api/live-translate, January 2027):
 *
 *   client → setup / realtimeInput.audio / realtimeInput.audioStreamEnd
 *   server → setupComplete / sessionResumptionUpdate / serverContent{…} / goAway / usageMetadata
 *
 * Behaviour
 *  - Every `turnEvery` audio chunks (10 ≈ 1 s; chunks of digital silence count too and are tallied as silentChunks) it answers with a source transcript (with languageCode), a 0.3 s tone
 *    as "translated speech" plus its transcript, then generationComplete and turnComplete.
 *  - After `recycleAt` chunks on one connection it sends goAway and closes with 1008 `closeDelayMs` later, like the
 *    real end-of-session notice, so a make-before-break client can be seen opening its replacement first.
 *  - With `idleMs` > 0, a session that sends nothing for that long after setup is closed with 1008
 *    "Session closed due to client inactivity." and no goAway (the real timeout is 120 s).
 *  - Setup is validated like the real service: a malformed setup, an unsupported target language, a custom voice id
 *    ("voice_…" / "voicekey_…"), a system instruction containing REJECT-INSTRUCTION, or text input close with 1007;
 *    an unknown model closes with 1008.
 *  - `sessionResumption` in the setup is answered with a sessionResumptionUpdate (handle "resume-handle-1").
 *
 * Also on the same port
 *   POST /api/token   → {token, expires_at}   an ephemeral token: starts ONE new session on the Constrained
 *                        WebSocket path (?access_token=…); resuming with a handle may reuse it
 *   GET  /stats       → what stats() returns
 *
 * Special API keys: 'quota-key' closes 1011 with a quota message after setup; 'invalid-key' is refused with 1008
 * before setup; 'slow-key' answers audioStreamEnd late, with 2 s of audio and no completion flag.
 *
 *   import { start } from './mock-live.mjs';
 *   const mock = await start({ port: 0, recycleAt: 25, idleMs: 0 });   // → { url, constrainedUrl, httpUrl, tokenUrl, port, stats(), configure(), close() }
 *
 *   node test/e2e/mocks/mock-live.mjs        PORT=9001 RECYCLE_AT=25 CLOSE_DELAY_MS=1500 IDLE_MS=0
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

export const HANDLE = 'resume-handle-1';
export const IDLE_REASON = 'Session closed due to client inactivity.';
/** Target codes the translate model documents (the same table the client falls back to). */
export const SUPPORTED = new Set(['af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bg', 'my', 'ca', 'zh-Hans', 'zh-Hant', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fil', 'fi', 'fr', 'gl', 'ka', 'de', 'el', 'gu', 'ha', 'he', 'hi', 'hu', 'is', 'id', 'it', 'ja', 'jv', 'kn', 'kk', 'km', 'rw', 'ko', 'lo', 'lv', 'lt', 'mk', 'ms', 'ml', 'mr', 'mn', 'ne', 'no', 'nb', 'fa', 'pl', 'pt-BR', 'pt-PT', 'pa', 'ro', 'ru', 'sr', 'sd', 'si', 'sk', 'sl', 'es', 'su', 'sw', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'uz', 'vi', 'zu']);
const MODELS = /^models\/gemini-[\w.]+-live-translate(-preview)?$/;

/** A sine tone as base64 PCM16 at 24 kHz. */
function tonePcm24k(seconds, hz = 440) {
  const n = Math.round(24000 * seconds);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / 24000) * 0.3 * 0x7fff);
  return Buffer.from(pcm.buffer).toString('base64');
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

/**
 * @param {{port?: number, recycleAt?: number, closeDelayMs?: number, idleMs?: number, idleLimit?: number, turnEvery?: number, quiet?: boolean}} [options]
 *   recycleAt: chunks on one connection before goAway (0 = never); idleMs: inactivity timeout (0 = never);
 *   idleLimit: how many sessions may be closed for inactivity in total (default: no limit)
 * @returns {Promise<{url: string, httpUrl: string, tokenUrl: string, constrainedUrl: string, port: number,
 *   stats: () => {connections: any[], tokens: number},
 *   configure: (changes: {recycleAt?: number, closeDelayMs?: number, idleMs?: number, idleLimit?: number, turnEvery?: number}) => void,
 *   close: () => Promise<void>}>}
 */
export async function start(options = {}) {
  const config = {
    recycleAt: options.recycleAt ?? 25,
    closeDelayMs: options.closeDelayMs ?? 1500,
    idleMs: options.idleMs ?? 0,
    turnEvery: options.turnEvery ?? 10,
    idleLimit: options.idleLimit ?? Infinity,
  };
  let idleCloses = 0;
  const quiet = options.quiet ?? true;
  /** @type {any[]} */
  const connections = [];
  /** token → uses left */
  const tokens = new Map();
  let issued = 0;
  const stats = () => ({ connections: connections.map((rec) => ({ ...rec })), tokens: issued });

  const server = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { ...CORS, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    if (req.method === 'POST' && req.url === '/api/token') {
      const token = `auth_tokens/mock-${++issued}`;
      tokens.set(token, 1);
      json(200, { token, expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
      return;
    }
    if (req.method === 'GET' && req.url === '/stats') { json(200, stats()); return; }
    json(404, { message: 'not found' });
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://x');
    const constrained = url.pathname.includes('BidiGenerateContentConstrained');
    const key = url.searchParams.get('key');
    const token = url.searchParams.get('access_token');
    const rec = {
      id: connections.length + 1, path: url.pathname,
      auth: constrained ? 'token' : 'key', key, token,
      model: null, target: null, echo: null, resumed: false, fields: [],
      systemInstruction: null, voice: null,
      chunks: 0, silentChunks: 0, partialChunks: 0, badChunks: 0, audioStreamEnds: 0, turns: 0,
      goAwayAt: null, openedAt: Date.now(), setupAt: null, closedAt: null, closeCode: null, closeReason: null, closedBy: null,
    };
    connections.push(rec);
    const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
    const log = (text) => { if (!quiet) console.log(`#${rec.id} ${text}`); };
    /** Close from the server's side, remembering why (the peer's echo of the close frame may drop the reason). */
    const refuse = (code, reason) => {
      log(`closing ${code} ${reason}`);
      if (rec.closeCode === null) Object.assign(rec, { closeCode: code, closeReason: reason, closedBy: 'server' });
      ws.close(code, reason);
    };
    log(`connected ${rec.auth}${key ? ` key=${key}` : ''} path=${url.pathname}`);

    let idleTimer = null;
    const touch = () => {
      clearTimeout(idleTimer);
      if (config.idleMs > 0 && rec.setupAt && idleCloses < config.idleLimit) {
        idleTimer = setTimeout(() => {
          if (idleCloses >= config.idleLimit) return;
          idleCloses++;
          refuse(1008, IDLE_REASON);
        }, config.idleMs);
      }
    };
    const timers = new Set();
    const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); };

    ws.on('close', (code, reason) => {
      clearTimeout(idleTimer);
      for (const timer of timers) clearTimeout(timer);
      rec.closedAt = Date.now();
      if (rec.closeCode === null) Object.assign(rec, { closeCode: code, closeReason: reason.toString(), closedBy: 'client' });
      log(`closed ${code} ${rec.closeReason} after ${rec.chunks} chunks, ${rec.audioStreamEnds} audioStreamEnd`);
    });

    if (constrained && !tokens.has(token)) { refuse(1008, 'invalid token'); return; }
    if (!constrained && !key) { refuse(1008, 'missing key'); return; }
    if (key === 'invalid-key') { refuse(1008, 'API key not valid. Please pass a valid API key.'); return; }

    let recycled = false;

    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { refuse(1007, 'malformed JSON'); return; }

      if (msg.setup) {
        if (rec.setupAt) { refuse(1007, 'setup sent twice'); return; }
        const s = msg.setup;
        const generation = s.generationConfig || {};
        const translation = generation.translationConfig;
        // The transcription toggles are top-level setup keys, not generationConfig fields.
        const transcriptionOk = s.inputAudioTranscription !== undefined && s.outputAudioTranscription !== undefined
          && generation.inputAudioTranscription === undefined;
        if (typeof s.model !== 'string' || !s.model.startsWith('models/') || !translation?.targetLanguageCode
          || !generation.responseModalities?.includes('AUDIO') || !transcriptionOk) {
          refuse(1007, 'invalid setup');
          return;
        }
        if (!MODELS.test(s.model)) { refuse(1008, `${s.model} is not found for API version v1beta`); return; }
        if (!SUPPORTED.has(translation.targetLanguageCode)) {
          refuse(1007, `unsupported target language ${translation.targetLanguageCode}`);
          return;
        }
        const voice = generation.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName ?? null;
        if (generation.speechConfig && !voice) { refuse(1007, 'invalid speechConfig'); return; }
        if (voice && /^voice(key)?_/.test(voice)) { refuse(1007, `unsupported voice ${voice}`); return; }
        let instruction = null;
        if (s.systemInstruction !== undefined) {
          const parts = s.systemInstruction?.parts;
          if (!Array.isArray(parts) || parts.some((part) => typeof part?.text !== 'string')) { refuse(1007, 'invalid systemInstruction'); return; }
          instruction = parts.map((part) => part.text).join('\n');
          if (instruction.includes('REJECT-INSTRUCTION')) { refuse(1007, 'unsupported systemInstruction'); return; }
        }
        const resumed = s.sessionResumption?.handle !== undefined;
        if (resumed && s.sessionResumption.handle !== HANDLE) { refuse(1007, 'invalid session resumption handle'); return; }
        if (constrained && !resumed) {
          // An ephemeral token starts one new session.
          if (tokens.get(token) < 1) { refuse(1008, 'token already used'); return; }
          tokens.set(token, tokens.get(token) - 1);
        }
        Object.assign(rec, {
          model: s.model, target: translation.targetLanguageCode, echo: Boolean(translation.echoTargetLanguage),
          resumed, fields: Object.keys(s), systemInstruction: instruction, voice, setupAt: Date.now(),
        });
        log(`setup ok model=${rec.model} target=${rec.target} echo=${rec.echo} resumed=${rec.resumed} voice=${voice} fields=${rec.fields.join(',')}`);
        send({ setupComplete: {} });
        if (s.sessionResumption) send({ sessionResumptionUpdate: { newHandle: HANDLE, resumable: true } });
        if (key === 'quota-key') {
          later(() => refuse(1011, 'You exceeded your current quota, please check your plan and billing details.'), 200);
        }
        touch();
        return;
      }

      if (!rec.setupAt) { refuse(1007, 'first message must be setup'); return; }
      touch();

      if (msg.clientContent !== undefined || msg.realtimeInput?.text !== undefined) {
        refuse(1007, 'text input is not supported by this model');
        return;
      }

      if (msg.realtimeInput?.audioStreamEnd) {
        rec.audioStreamEnds++;
        log('audioStreamEnd');
        if (key === 'slow-key') {
          // Like the real model finishing the last sentence after the input ended: transcript + 2 s of audio,
          // late, and with no completion flag.
          later(() => {
            send({ serverContent: { inputTranscription: { text: 'late final sentence ', languageCode: 'en' } } });
            send({ serverContent: {
              modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: tonePcm24k(2.0, 330) } }] },
              outputTranscription: { text: 'late final translation', languageCode: rec.target },
            } });
          }, 1200);
        }
        return;
      }

      if (msg.realtimeInput?.audio) {
        const { mimeType, data: base64 } = msg.realtimeInput.audio;
        const bytes = Buffer.from(String(base64), 'base64');
        if (mimeType !== 'audio/pcm;rate=16000' || bytes.length % 2 !== 0 || bytes.length === 0) {
          rec.badChunks++;
          log(`bad audio chunk mime=${mimeType} bytes=${bytes.length}`);
          return;
        }
        if (bytes.length !== 3200) rec.partialChunks++; // only expected at a flush
        rec.chunks++;
        if (bytes.every((byte) => byte === 0)) rec.silentChunks++; // digital silence: a keep-alive (or a muted source)
        if (config.turnEvery > 0 && rec.chunks % config.turnEvery === 0) {
          const turn = ++rec.turns;
          send({ serverContent: { inputTranscription: { text: `heard ${bytes.length}B x${config.turnEvery} (turn ${turn}) `, languageCode: 'en' } } });
          send({ serverContent: {
            modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: tonePcm24k(0.3) } }] },
            outputTranscription: { text: `translated turn ${turn}`, languageCode: rec.target },
          } });
          send({ serverContent: { generationComplete: true } });
          send({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' }, usageMetadata: { totalTokenCount: config.turnEvery * 25 } });
        }
        if (!recycled && config.recycleAt > 0 && rec.chunks >= config.recycleAt) {
          recycled = true;
          rec.goAwayAt = Date.now();
          log(`recycling after ${rec.chunks} chunks (goAway, close in ${config.closeDelayMs} ms)`);
          send({ goAway: { timeLeft: `${config.closeDelayMs / 1000}s` } });
          later(() => refuse(1008, 'Session deadline exceeded after GoAway.'), config.closeDelayMs);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  return {
    url: `ws://127.0.0.1:${port}`,
    httpUrl: `http://127.0.0.1:${port}`,
    tokenUrl: `http://127.0.0.1:${port}/api/token`,
    /** The endpoint for sessions opened with an ephemeral token (the real service has a separate path for them). */
    constrainedUrl: `ws://127.0.0.1:${port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`,
    port,
    stats,
    configure(changes) { Object.assign(config, changes); },
    close() {
      for (const client of wss.clients) client.terminate();
      return new Promise((resolve) => { wss.close(() => server.close(() => resolve(undefined))); server.closeAllConnections?.(); });
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await start({
    port: Number(process.env.PORT || 9001),
    recycleAt: Number(process.env.RECYCLE_AT || 25),
    closeDelayMs: Number(process.env.CLOSE_DELAY_MS || 1500),
    idleMs: Number(process.env.IDLE_MS || 0),
    quiet: false,
  });
  console.log(`mock live api on ${mock.url}  (token endpoint POST /api/token, stats GET /stats)`);
}
