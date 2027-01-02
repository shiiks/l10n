// Mock of Bhashini's ULCA/Dhruva pipeline for testing without credentials.
//   POST /config    ≙ getModelsPipeline  (needs userID + ulcaApiKey headers: mock-user / mock-key)
//   POST /inference ≙ callbackUrl        (needs the Authorization value it issued)
// Validates the request shapes the client sends and answers with canned
// ASR / translation / TTS results (TTS is a 0.4 s WAV tone).
//
//   node test/e2e/mocks/mock-bhashini.mjs     (listens on http://localhost:9002, or $PORT)
//
//   import { start } from './mock-bhashini.mjs';
//   const mock = await start({ port: 0 });    // → { url, port, configUrl, close(), stats() }
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const MOCK_USER = 'mock-user';
export const MOCK_KEY = 'mock-key';
const AUTH = 'mock-inference-key';

function wavTone(seconds, rate = 22050, hz = 660) {
  const n = Math.round(rate * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 0.3 * 0x7fff), 44 + i * 2);
  return buf.toString('base64');
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type,userid,ulcaapikey,authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (res, code, body) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

/**
 * Start the mock.
 * @param {{port?: number, host?: string, log?: (line: string) => void}} [options]
 *   port 0 (default) picks a free port; `log` receives every line the mock would print (default: keep them for stats()).
 * @returns {Promise<{url: string, port: number, configUrl: string, close: () => Promise<void>,
 *   stats: () => {config: number, inference: number, asr: number, translation: number, tts: number, unauthorized: number, badRequests: number, log: string[]}}>}
 */
export function start(options = {}) {
  const host = options.host || 'localhost';
  const counts = { config: 0, inference: 0, asr: 0, translation: 0, tts: 0, unauthorized: 0, badRequests: 0 };
  /** @type {string[]} */
  const lines = [];
  const log = (...parts) => {
    const line = parts.join(' ');
    lines.push(line);
    options.log?.(line);
  };
  let port = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch (_) { counts.badRequests++; return json(res, 400, { error: 'bad json' }); }

      if (req.url === '/config') {
        if (req.headers.userid !== MOCK_USER || req.headers.ulcaapikey !== MOCK_KEY) {
          counts.unauthorized++;
          log('config: bad credentials', req.headers.userid, req.headers.ulcaapikey);
          return json(res, 401, { message: 'unauthorized' });
        }
        if (!Array.isArray(body.pipelineTasks) || !body.pipelineRequestConfig?.pipelineId) {
          counts.badRequests++;
          log('config: bad shape', raw);
          return json(res, 400, { message: 'bad request' });
        }
        const pipelineResponseConfig = body.pipelineTasks.map((t) => {
          const lang = t.config?.language || {};
          if (!lang.sourceLanguage || (t.taskType === 'translation' && !lang.targetLanguage)) {
            log('config: task missing language', JSON.stringify(t));
          }
          return { taskType: t.taskType, config: [{ serviceId: `svc-${t.taskType}`, language: lang }] };
        });
        counts.config++;
        log('config ok:', body.pipelineTasks.map((t) => t.taskType).join('+'));
        return json(res, 200, {
          pipelineResponseConfig,
          pipelineInferenceAPIEndPoint: {
            callbackUrl: `http://${host}:${port}/inference`,
            inferenceApiKey: { name: 'Authorization', value: AUTH },
          },
        });
      }

      if (req.url === '/inference') {
        if (req.headers.authorization !== AUTH) { counts.unauthorized++; log('inference: bad auth'); return json(res, 401, { message: 'unauthorized' }); }
        counts.inference++;
        const pipelineResponse = [];
        for (const t of body.pipelineTasks || []) {
          const c = t.config || {};
          if (c.serviceId !== `svc-${t.taskType}`) log('inference: unexpected serviceId', JSON.stringify(c));
          if (t.taskType === 'asr') {
            const audio = body.inputData?.audio?.[0]?.audioContent || '';
            const bytes = Buffer.from(audio, 'base64');
            const isWav = bytes.length >= 44 && bytes.slice(0, 4).toString() === 'RIFF' && bytes.readUInt32LE(24) === 16000;
            counts.asr++;
            log(`asr: lang=${c.language?.sourceLanguage} format=${c.audioFormat}@${c.samplingRate} wav16k=${isWav} bytes=${bytes.length}`);
            pipelineResponse.push({ taskType: 'asr', output: [{ source: isWav ? `mock transcript ${bytes.length}B` : '' }] });
          } else if (t.taskType === 'translation') {
            const src = body.inputData?.input?.[0]?.source || '';
            counts.translation++;
            log(`translation: ${c.language?.sourceLanguage}→${c.language?.targetLanguage} "${src}"`);
            pipelineResponse.push({ taskType: 'translation', output: [{ source: src, target: `[${c.language?.targetLanguage}] ${src}` }] });
          } else if (t.taskType === 'tts') {
            const src = body.inputData?.input?.[0]?.source || '';
            counts.tts++;
            log(`tts: lang=${c.language?.sourceLanguage} gender=${c.gender} "${src}"`);
            pipelineResponse.push({ taskType: 'tts', audio: [{ audioContent: wavTone(0.4) }] });
          }
        }
        return json(res, 200, { pipelineResponse });
      }
      json(res, 404, { message: 'not found' });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, () => {
      port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      const url = `http://${host}:${port}`;
      resolve({
        url,
        port,
        configUrl: `${url}/config`,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
        stats: () => ({ ...counts, log: [...lines] }),
      });
    });
  });
}

// CLI: node test/e2e/mocks/mock-bhashini.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await start({ port: Number(process.env.PORT || 9002), log: (line) => console.log(line) });
  console.log(`mock bhashini on ${mock.url}`);
}
