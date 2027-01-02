#!/usr/bin/env node
/**
 * Reference ephemeral-token endpoint for the realtime mode (Gemini Live). Node 18+, no dependencies.
 *
 * Why: a published copy of the app should not ask every visitor for a Gemini API key, and an API key must never ship
 * in page code. The Live API's answer is ephemeral tokens: this server holds the key, mints a short-lived token per
 * session, and the browser opens its Live session with the token. Point Settings → "Realtime token endpoint" at this
 * server's /api/token.
 *
 *   GEMINI_API_KEY=… ALLOW_ORIGIN=https://you.example node server/token-server.js
 *
 *   POST /api/token  →  200 {"token": "auth_tokens/…", "expires_at": "2027-01-02T12:00:00Z"}
 *                       429 too many tokens for this address · 502 the Gemini API refused
 *
 * What a token allows
 *   The token is locked to the translate model, audio output and transcripts. Everything else is left to the page:
 *   the target language and echo setting (generationConfig.translationConfig), the glossary/register instruction
 *   (systemInstruction), the preset voice (generationConfig.speechConfig) and, for the older preview model, session
 *   resumption. That is what `"lock_additional_fields": []` does: it locks only the fields sent here. Without it the
 *   service locks the whole setup and ignores what the browser asks for (docs: Live translation → "Use ephemeral
 *   tokens in client-side applications").
 *   A token starts one session (`uses: 1`) within two minutes and lets it run for TOKEN_MINUTES. The app asks for a
 *   new token for every new session: after the 60-minute session limit, and when the glossary changes.
 *
 * Environment
 *   GEMINI_API_KEY              required
 *   PORT                        default 8787
 *   ALLOW_ORIGIN                the app's origin, default '*'. Cookie-based auth across origins needs a specific origin.
 *   MODEL                       default gemini-4-live-translate (the app's own default; keep the two in step)
 *   TOKEN_MINUTES               how long a session opened with the token may run, default 65 (sessions last 60)
 *   TOKENS_PER_MINUTE_PER_IP    default 10
 *   TRUST_PROXY=1               honour X-Forwarded-For (only behind your own proxy)
 *
 * Put your own authentication and rate limiting in front of this before exposing it publicly: the token endpoint is
 * exactly as safe as whatever guards it, and every token spends your quota.
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const AUTH_TOKENS_URL = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens';
export const DEFAULT_MODEL = 'gemini-4-live-translate';

/**
 * The token request: which setup fields the token fixes. The browser's own setup message supplies the rest.
 * @param {{model?: string, now?: number, minutes?: number}} [options]
 * @returns {Record<string, any>}
 */
export function tokenRequest({ model = DEFAULT_MODEL, now = Date.now(), minutes = 65 } = {}) {
  return {
    uses: 1,
    expireTime: new Date(now + minutes * 60 * 1000).toISOString(),
    newSessionExpireTime: new Date(now + 2 * 60 * 1000).toISOString(),
    bidiGenerateContentSetup: {
      model: `models/${model}`,
      generationConfig: { responseModalities: ['AUDIO'] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      // Deliberately absent, so the page sets them: generationConfig.translationConfig (target language),
      // generationConfig.speechConfig (voice), systemInstruction (glossary), sessionResumption (a locked `{}` would
      // overwrite the page's resume handle on every reconnect and fork the session).
    },
    // Lock the fields above and nothing else.
    lock_additional_fields: [],
  };
}

/**
 * Ask the Gemini API for a token.
 * @param {{apiKey: string, model?: string, minutes?: number, fetchImpl?: typeof fetch, now?: number}} options
 * @returns {Promise<{token: string, expires_at: string}>}
 */
export async function mintToken({ apiKey, model, minutes, fetchImpl = globalThis.fetch, now }) {
  const body = tokenRequest({ model, minutes, now });
  const res = await fetchImpl(AUTH_TOKENS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`auth_tokens ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  if (!data?.name) throw new Error('auth_tokens answered without a token name');
  return { token: data.name, expires_at: data.expireTime || body.expireTime };
}

/**
 * @param {{apiKey: string, model?: string, minutes?: number, origin?: string, perMinute?: number, trustProxy?: boolean,
 *   fetchImpl?: typeof fetch, log?: (line: string) => void}} options
 * @returns {http.Server} not yet listening
 */
export function createTokenServer({ apiKey, model = DEFAULT_MODEL, minutes = 65, origin = '*', perMinute = 10, trustProxy = false, fetchImpl, log = console.error }) {
  /** ip → timestamps of recent mints */
  const recent = new Map();
  const rateLimited = (ip) => {
    const now = Date.now();
    const list = (recent.get(ip) || []).filter((time) => now - time < 60000);
    const limited = list.length >= perMinute;
    if (!limited) list.push(now);
    recent.set(ip, list);
    if (recent.size > 10000) for (const [key, times] of recent) if (!times.some((time) => now - time < 60000)) recent.delete(key);
    return limited;
  };
  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    // Cookie-based auth across origins needs a specific origin, never '*'.
    ...(origin !== '*' ? { 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
  };

  return http.createServer(async (req, res) => {
    const json = (code, body) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    if (req.method !== 'POST' || req.url !== '/api/token') { json(404, { error: 'not found' }); return; }
    const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    if (rateLimited(forwarded || req.socket.remoteAddress)) { json(429, { error: 'too many tokens requested, try again in a minute' }); return; }
    try {
      json(200, await mintToken({ apiKey, model, minutes, fetchImpl }));
    } catch (err) {
      log(String(err?.message || err));
      json(502, { error: 'could not mint a token' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) { console.error('GEMINI_API_KEY is required'); process.exit(1); }
  const port = Number(process.env.PORT || 8787);
  const origin = process.env.ALLOW_ORIGIN || '*';
  createTokenServer({
    apiKey,
    origin,
    model: process.env.MODEL || DEFAULT_MODEL,
    minutes: Number(process.env.TOKEN_MINUTES || 65),
    perMinute: Number(process.env.TOKENS_PER_MINUTE_PER_IP || 10),
    trustProxy: process.env.TRUST_PROXY === '1',
  }).listen(port, () => console.log(`token endpoint on http://localhost:${port}/api/token (origin ${origin})`));
}
