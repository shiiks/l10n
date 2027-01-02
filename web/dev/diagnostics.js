// The Diagnostics panel on a bare page: the app services, and nothing else around it.
//
//   /dev/diagnostics.html?demo                    scripted speed test, no network
//   /dev/diagnostics.html?demo&locale=ar-XB       mirrored;  &locale=en-XA  long strings
//   /dev/diagnostics.html?demo&scene=<name>       a pretend browser, to look at states a desk machine never shows:
//        phone    a phone browser: no tab audio, no speaker choice, a language pack to download
//        device   everything on this device (green route), every check passing
//        box      hearing, translating and speaking on the offline box
//        live     one live engine for all three steps
//        blocked  plain http, microphone refused, offline
//        hang     every question to the browser hangs or throws → "unknown"
//        noroute  the route cannot be worked out
//   &theme=dark|light   &key=1 (pretend a Gemini key is saved)   &box=1 (pretend a box address is saved)
import { initApp, app } from '../js/app.js';
import { h, mount } from '../js/core/dom.js';
import { t } from '../js/core/i18n.js';
import { store } from '../js/core/store.js';
import { renderDiagnostics } from '../js/ui/diagnostics.js';

const query = new URLSearchParams(location.search);
if (query.get('theme')) store.set('ui.theme', query.get('theme'));
if (query.has('key')) store.set('keys.gemini', 'dev-page-placeholder');
if (query.has('box')) store.set('engines.boxUrl', 'http://l10n-box.local:8642');
await initApp();

const never = () => new Promise(() => {});
const yes = class {};
/** A browser in which everything exists and answers `status` for packs and models. */
function fullBrowser(status = 'available') {
  const Recognition = class { static available() { return Promise.resolve(status); } };
  Recognition.prototype.phrases = [];
  const Context = class {};
  Context.prototype.audioWorklet = {};
  Context.prototype.setSinkId = () => {};
  const Media = class {};
  Media.prototype.setSinkId = () => {};
  const voice = (lang) => ({ lang, localService: true });
  return {
    automated: false,
    win: {
      isSecureContext: true, crossOriginIsolated: true, SharedArrayBuffer: yes, WebAssembly,
      SpeechRecognition: Recognition, SpeechSynthesisUtterance: yes,
      speechSynthesis: { getVoices: () => [voice('en-US'), voice('en-GB'), voice('hi-IN'), voice('es-ES'), voice('fr-FR')] },
      Translator: { availability: () => Promise.resolve(status) }, LanguageDetector: { availability: () => Promise.resolve(status) },
      AudioContext: Context, AudioWorkletNode: yes, StereoPannerNode: yes, HTMLMediaElement: Media, RTCPeerConnection: yes,
      BarcodeDetector: Object.assign(class {}, { getSupportedFormats: () => Promise.resolve(['qr_code']) }),
      documentPictureInPicture: { requestWindow() {} },
      caches: { keys: () => Promise.resolve(['l10n-2.0.0', 'models']) },
      indexedDB: globalThis.indexedDB,
    },
    nav: {
      onLine: true, hardwareConcurrency: 8, deviceMemory: 8, share() {}, wakeLock: { request() {} },
      connection: { effectiveType: '4g', downlink: 10, saveData: false },
      mediaDevices: { getUserMedia() {}, getDisplayMedia() {} },
      permissions: { query: () => Promise.resolve({ state: 'granted' }) },
      gpu: { requestAdapter: () => Promise.resolve({ info: { vendor: 'apple', architecture: 'common-3' } }) },
      serviceWorker: { controller: {} },
      storage: { estimate: () => Promise.resolve({ usage: 48e6, quota: 12e9 }), persisted: () => Promise.resolve(true) },
    },
    loadErrors: [],
  };
}

const stage = (id, where, also) => ({ id, where, ...(also ? { also } : {}) });
const SCENES = {
  device: () => ({ env: fullBrowser(), route: { stt: stage('webspeech', 'device'), mt: stage('device', 'device'), tts: stage('browser', 'device') } }),
  box: () => ({ env: fullBrowser(), route: { stt: stage('box', 'box'), mt: stage('box', 'box'), tts: stage('box', 'box') } }),
  live: () => ({ env: fullBrowser(), route: { stt: stage('gemini-live', 'gemini'), mt: stage('gemini-live', 'gemini'), tts: stage('gemini-live', 'gemini') } }),
  phone() {
    const env = fullBrowser('downloadable');
    delete env.win.SpeechRecognition.prototype.phrases;
    delete env.win.SpeechRecognition.available;
    delete env.win.HTMLMediaElement.prototype.setSinkId;
    delete env.win.documentPictureInPicture;
    delete env.win.BarcodeDetector;
    delete env.nav.mediaDevices.getDisplayMedia;
    env.win.crossOriginIsolated = false;
    env.win.speechSynthesis = { getVoices: () => [{ lang: 'en-US' }, { lang: 'en-IN' }] };
    env.nav.permissions = { query: () => Promise.resolve({ state: 'prompt' }) };
    env.nav.hardwareConcurrency = 8;
    env.nav.deviceMemory = 4;
    env.nav.connection = { effectiveType: '4g', downlink: 4.2, saveData: true };
    env.nav.storage = { estimate: () => Promise.resolve({ usage: 310e6, quota: 6e9 }), persisted: () => Promise.resolve(false) };
    return { env, route: { stt: stage('webspeech', 'google'), mt: stage('google', 'google', 'mymemory'), tts: stage('browser', 'device') } };
  },
  blocked() {
    const env = fullBrowser();
    env.win.isSecureContext = false;
    env.nav.onLine = false;
    env.nav.permissions = { query: () => Promise.resolve({ state: 'denied' }) };
    delete env.nav.serviceWorker;
    return { env, route: { stt: null, mt: stage('google', 'google'), tts: null } };
  },
  hang() {
    const env = fullBrowser();
    env.nav.permissions = { query: never };
    env.nav.gpu = { requestAdapter: never };
    env.nav.storage = { estimate: () => { throw new TypeError('boom'); } };
    env.win.caches = { keys: never };
    env.win.Translator = { availability: never };
    return { env, timeoutMs: 1200 };
  },
  noroute: () => ({ route: null }),
};

const scene = SCENES[query.get('scene')]?.() || {};
mount(document.getElementById('diag-head'), [h('h1.h-page', t('settings.diagnostics.title')), h('p.lead', t('settings.diagnostics.lead'))]);
const cleanup = await renderDiagnostics(document.getElementById('diag'), app, scene);
addEventListener('pagehide', () => cleanup());
