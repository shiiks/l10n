/**
 * DemoSession: a scripted bilingual conversation with the same events and methods as Session.
 * Used for onboarding ("see it work before granting the microphone"), screenshots and UI tests.
 * Quantity localisation is computed for real (l10n/adapt.js) so the demo shows the listener's own conventions.
 */
import { Emitter } from '../core/bus.js';
import { uid, sleep } from '../core/util.js';

/** Lines keyed by the language of the other party (side b). Side a always speaks English in the demo. */
const SCRIPTS = {
  hi: [
    { side: 'a', src: 'Hi! How far is the railway station from here?', tgt: 'नमस्ते! यहाँ से रेलवे स्टेशन कितनी दूर है?', roman: 'namaste! yahaan se railway station kitni door hai?' },
    { side: 'b', src: 'ज़्यादा दूर नहीं, लगभग 3 किलोमीटर। ऑटो से 150 रुपये लगेंगे।', tgt: 'Not far, about 3 kilometres. An auto-rickshaw will cost 150 rupees.', adaptFrom: 'Not far, about 3 km. An auto-rickshaw will cost ₹150.' },
    { side: 'a', src: 'Great. My train leaves at 3 PM — it is 98 degrees Fahrenheit outside, is it safe to walk?', tgt: 'बढ़िया। मेरी ट्रेन दोपहर 3 बजे छूटती है — बाहर 98 डिग्री फ़ारेनहाइट है, क्या पैदल जाना ठीक रहेगा?', roman: 'badhiya. meri train dopahar 3 baje chhootti hai — baahar 98 degree fahrenheit hai, kya paidal jaana theek rahega?', adaptFrom: '98°F' },
    { side: 'b', src: 'पैदल मत जाइए, आज बहुत भीड़ है। ऑटो ले लीजिए।', tgt: "Please don't walk, it's very crowded today. Take an auto.", note: { type: 'register', text: { en: 'They are using the polite form (आप) — a respectful, friendly tone.', hi: 'वे आदरसूचक “आप” का प्रयोग कर रहे हैं — विनम्र, मैत्रीपूर्ण लहजा।' } } },
    { side: 'a', src: "It's raining cats and dogs. Should I take an umbrella?", tgt: 'मूसलाधार बारिश हो रही है। क्या मुझे छाता ले लेना चाहिए?', roman: 'moosladhaar baarish ho rahi hai. kya mujhe chhaata le lena chahiye?', back: 'It is raining very heavily. Should I take an umbrella?', note: { type: 'idiom', text: { en: '“Raining cats and dogs” means very heavy rain — translated by meaning, not word for word.', hi: '“Raining cats and dogs” एक मुहावरा है जिसका अर्थ है बहुत तेज़ बारिश — शब्दशः नहीं, भावार्थ से अनुवाद किया गया।' } } },
  ],
  es: [
    { side: 'a', src: 'Hi! How far is the train station from here?', tgt: '¡Hola! ¿A qué distancia está la estación de tren?' },
    { side: 'b', src: 'No está lejos, a unos 3 kilómetros. Un taxi le costará 8 euros.', tgt: 'It is not far, about 3 kilometres. A taxi will cost you 8 euros.', adaptFrom: 'about 3 km. A taxi will cost you €8.' },
    { side: 'a', src: 'Great. It is 98 degrees Fahrenheit outside, is it safe to walk?', tgt: 'Genial. Afuera hace 98 grados Fahrenheit, ¿es seguro caminar?', adaptFrom: '98°F' },
    { side: 'b', src: 'Mejor no camine, hoy hay mucha gente. Tome un taxi.', tgt: "Better not to walk, it's very crowded today. Take a taxi." },
    { side: 'a', src: "It's raining cats and dogs. Should I take an umbrella?", tgt: 'Está lloviendo a cántaros. ¿Debería llevar un paraguas?', back: 'It is pouring. Should I take an umbrella?', note: { type: 'idiom', text: { en: '“Raining cats and dogs” was rendered with the Spanish idiom “llover a cántaros”.' } } },
  ],
  ar: [
    { side: 'a', src: 'Hi! How far is the train station from here?', tgt: 'مرحباً! كم تبعد محطة القطار من هنا؟', roman: 'marhaban! kam tabʿud mahattat al-qitar min huna?' },
    { side: 'b', src: 'ليست بعيدة، حوالي 3 كيلومترات. سيارة الأجرة ستكلفك 30 درهماً.', tgt: 'It is not far, about 3 kilometres. A taxi will cost you 30 dirhams.', adaptFrom: 'about 3 km. A taxi will cost you 30 AED.' },
    { side: 'a', src: 'Great. It is 98 degrees Fahrenheit outside, is it safe to walk?', tgt: 'ممتاز. درجة الحرارة في الخارج 98 فهرنهايت، هل المشي آمن؟', adaptFrom: '98°F' },
    { side: 'b', src: 'الأفضل ألا تمشي، المكان مزدحم جداً اليوم. خذ سيارة أجرة.', tgt: "Better not to walk, it's very crowded today. Take a taxi." },
  ],
  ta: [
    { side: 'a', src: 'Hi! How far is the railway station from here?', tgt: 'வணக்கம்! இங்கிருந்து ரயில் நிலையம் எவ்வளவு தூரம்?', roman: 'vanakkam! ingirundhu rayil nilaiyam evvalavu thooram?' },
    { side: 'b', src: 'அதிக தூரம் இல்லை, சுமார் 3 கிலோமீட்டர். ஆட்டோவில் 150 ரூபாய் ஆகும்.', tgt: 'Not far, about 3 kilometres. An auto will cost 150 rupees.', adaptFrom: 'about 3 km. An auto will cost ₹150.' },
    { side: 'a', src: 'Great. It is 98 degrees Fahrenheit outside, is it safe to walk?', tgt: 'நல்லது. வெளியே 98 டிகிரி ஃபாரன்ஹீட் உள்ளது, நடந்து செல்வது பாதுகாப்பானதா?', adaptFrom: '98°F' },
  ],
};

/** Locale used to localise quantities for the other party in the demo. */
const REGION_FOR = { hi: 'hi-IN', es: 'es-ES', ar: 'ar-AE', ta: 'ta-IN' };

export class DemoSession extends Emitter {
  /**
   * @param {import('../types.js').SessionConfig} config
   * @param {{prefs?: () => import('../types.js').LocalePrefs, store?: any, speed?: number}} [deps]
   */
  constructor(config, deps = {}) {
    super();
    this.config = config;
    this.deps = deps;
    this.speed = deps.speed ?? 1;
    this.lang = SCRIPTS[config.b?.lang] ? config.b.lang : 'hi';
    /** @type {import('../types.js').SessionState} */
    this._state = { phase: 'idle', side: null };
    this._run = 0;
    this._seq = 0;
    /** @type {Map<string, import('../types.js').Segment>} */
    this.segments = new Map();
    this.demo = true;
  }

  get state() { return this._state; }

  /** Languages the scripted conversation is available in (for the other party). */
  static languages() { return Object.keys(SCRIPTS); }

  _set(phase, side = null, detail) {
    this._state = { phase, side, detail };
    this.emit('state', this._state);
  }

  async start() {
    const run = ++this._run;
    const alive = () => run === this._run;
    const wait = (ms) => sleep(ms / this.speed);
    let adapt = null;
    try { adapt = await import('../l10n/adapt.js'); } catch { /* chips are skipped */ }
    const t0 = Date.now();
    this._set('connecting');
    await wait(500);
    if (!alive()) return;
    const listenOnly = this.config.kind === 'listen';
    // Room hosts only transcribe: they "speak" their own lines and nothing is translated on this device.
    const transcribeOnly = !!this.config.overrides?.transcribeOnly;
    const lines = transcribeOnly
      ? SCRIPTS[this.lang].filter((line) => line.side === 'a')
      : listenOnly ? SCRIPTS[this.lang].filter((line) => line.side === 'b') : SCRIPTS[this.lang];

    for (const line of lines) {
      if (!alive()) return;
      this._set('listening', null);
      await wait(700);
      if (!alive()) return;
      /** @type {import('../types.js').Segment} */
      const seg = {
        id: uid('d'), seq: ++this._seq, side: /** @type {any} */ (line.side), t0: Date.now() - t0, t1: 0,
        source: { lang: line.side === 'a' ? 'en' : this.lang, text: '', final: false },
        target: { lang: line.side === 'a' ? this.lang : 'en', text: '', final: false, engine: 'demo' },
        adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
      };
      this.segments.set(seg.id, seg);
      // The speaker talks: words arrive as interim results while the level meter moves.
      const words = line.src.split(' ');
      this._set('listening', /** @type {any} */ (line.side));
      for (let i = 0; i < words.length; i += 1) {
        seg.source.text = words.slice(0, i + 1).join(' ');
        this.emit('segment', seg);
        this.emit('level', { rms: 0.03 + 0.09 * Math.abs(Math.sin(i * 1.7)), side: line.side });
        await wait(150);
        if (!alive()) return;
      }
      seg.source.final = true;
      seg.t1 = Date.now() - t0;
      this.emit('level', { rms: 0 });
      this.emit('segment', seg);
      this._set('thinking', /** @type {any} */ (line.side));
      await wait(450);
      if (!alive()) return;

      if (transcribeOnly) {
        seg.target = { lang: seg.source.lang, text: seg.source.text, final: true, engine: 'demo' };
        seg.ms = { stt: 380, total: 380 };
        this.emit('segment', seg);
        await wait(500);
        continue;
      }
      seg.target.text = line.tgt;
      seg.target.final = true;
      if (line.roman) seg.target.roman = line.roman;
      seg.ms = { stt: 380, mt: 420, total: 800 };
      if (adapt && line.adaptFrom) {
        // Localise for whoever reads the translation: me (side b spoke) or the other party (I spoke).
        const mine = this.deps.prefs ? this.deps.prefs() : adapt.defaultPrefs('en-US');
        const prefs = line.side === 'b' ? mine : adapt.defaultPrefs(REGION_FOR[this.lang] || `${this.lang}`, mine.timeZone);
        try {
          seg.adaptations = adapt.adapt(line.adaptFrom, 'en', prefs, { rates: adapt.STATIC_RATES && { ...adapt.STATIC_RATES, source: 'static' }, now: new Date(), srcRegion: line.side === 'b' ? (REGION_FOR[this.lang] || '').split('-')[1] : 'US' });
        } catch { seg.adaptations = []; }
      }
      this.emit('segment', seg);
      this._set('speaking', /** @type {any} */ (line.side));
      await wait(Math.min(2600, 900 + line.tgt.length * 28));
      if (!alive()) return;

      if (line.back) {
        seg.verify = { back: line.back, score: 0.62, level: 'ok', flags: [] };
        this.emit('segment', seg);
      }
      if (line.note) {
        const uiLang = (this.deps.store?.get('ui.locale') || 'en').split('-')[0];
        seg.notes = [{ type: /** @type {any} */ (line.note.type), text: line.note.text[uiLang] || line.note.text.en }];
        this.emit('segment', seg);
      }
      await wait(350);
    }
    if (alive()) this._set('idle');
  }

  async stop() {
    this._run += 1;
    this.emit('level', { rms: 0 });
    this._set('idle');
  }

  setActiveSide() { /* the script decides who speaks */ }

  /** Typed input: echoes through the same segment shape so the text view can be demonstrated. */
  async pushText(text, side = 'a') {
    const line = SCRIPTS[this.lang].find((candidate) => candidate.src.toLowerCase() === text.trim().toLowerCase());
    /** @type {import('../types.js').Segment} */
    const seg = {
      id: uid('d'), seq: ++this._seq, side: /** @type {any} */ (side), t0: 0, t1: 0,
      source: { lang: 'en', text, final: true },
      target: { lang: this.lang, text: '', final: false, engine: 'demo' },
      adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
    };
    this.emit('segment', seg);
    await sleep(400 / this.speed);
    seg.target.text = line ? line.tgt : text;
    if (line?.roman) seg.target.roman = line.roman;
    seg.target.final = true;
    seg.ms = { mt: 400, total: 400 };
    this.emit('segment', seg);
    return seg;
  }

  replay() { /* nothing to speak in the demo */ }
}
