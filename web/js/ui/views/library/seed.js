/**
 * Sample Library content for demo mode (?demo): a few saved sessions, starred phrases, glossary terms and
 * translation-memory entries, so every tab can be looked at without a microphone, keys or network.
 * It is written into the in-memory demo database only — never into a real one.
 *
 * The sentences are content in their own languages (they carry `lang` where they are shown); the few labels
 * a person would have typed themselves (session titles, term notes) come from the catalogue.
 */
import { t } from '../../../core/i18n.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Sentence the Glossary's "Try it" box starts with in demo mode (English content, matches the sample terms). */
export const DEMO_TRY_SENTENCE = 'Show your boarding pass at the Saffron Air gate, then connect to Wi-Fi.';

/** What the demo "translates" a typed phrase into (the scripted session only echoes unknown text). */
export const DEMO_PHRASES = {
  hi: { text: 'सबसे नज़दीकी दवा की दुकान कहाँ है?', roman: 'sabse nazdeeki dava ki dukaan kahaan hai?' },
  es: { text: '¿Dónde está la farmacia más cercana?', roman: '' },
  ta: { text: 'அருகிலுள்ள மருந்துக் கடை எங்கே இருக்கிறது?', roman: 'arugilulla marunthuk kadai enge irukkirathu?' },
  ar: { text: 'أين أقرب صيدلية؟', roman: 'ayna aqrab saydaliyya?' },
};
export const DEMO_PHRASE_SOURCE = 'Where is the nearest pharmacy?';

/** @returns {import('../../../l10n/glossary.js').Term[]} */
function sampleTerms() {
  return [
    { id: 'demo-term-brand', source: 'Saffron Air', target: null, caseSensitive: true, note: t('library.sample.note.brand') },
    { id: 'demo-term-wifi', source: 'Wi-Fi', target: null },
    { id: 'demo-term-pass', source: 'boarding pass', target: 'बोर्डिंग पास', srcLang: 'en', tgtLang: 'hi' },
    { id: 'demo-term-checkin', source: 'check-in', target: 'चेक-इन', srcLang: 'en', tgtLang: 'hi' },
    { id: 'demo-term-carryon', source: 'carry-on', target: 'equipaje de mano', srcLang: 'en', tgtLang: 'es', note: t('library.sample.note.carryOn') },
    { id: 'demo-term-gate', source: 'gate', target: 'بوابة الصعود', srcLang: 'en', tgtLang: 'ar' },
  ];
}

/**
 * @param {string} sessionId @param {number} seq @param {'a'|'b'} side
 * @param {[string, string]} source  [lang, text]
 * @param {[string, string, string?]} target  [lang, text, roman]
 * @param {Record<string, any>} [extra]
 */
function line(sessionId, seq, side, source, target, extra = {}) {
  const t0 = (seq - 1) * 9000 + 1200;
  return {
    id: `${sessionId}-${seq}`, sessionId, seq, side, t0, t1: t0 + 5200,
    source: { lang: source[0], text: source[1], final: true },
    target: { lang: target[0], text: target[1], final: true, engine: 'demo', ...(target[2] ? { roman: target[2] } : {}) },
    adaptations: [], terms: null, tm: null, verify: null, notes: [],
    ms: { stt: 420, mt: 380, total: 800 },
    ...extra,
  };
}

/** @param {number} now */
function sampleSessions(now) {
  const terms = sampleTerms();
  const today = new Date(now);
  const atHour = (daysAgo, hour, minute) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo, hour, minute).getTime();
  // "Today" rows must really be today, whatever the clock says when the demo is opened.
  const earlierToday = (minutes) => Math.max(now - minutes * MIN, new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 1).getTime());

  /** @type {Array<{session: any, lines: any[]}>} */
  const out = [];

  const s1 = 'demo-s-station';
  out.push({
    session: { id: s1, kind: 'converse', mode: 'chunked', a: 'en', b: 'hi', startedAt: earlierToday(38), endedAt: earlierToday(38) + 3 * MIN + 12_000, count: 5 },
    lines: [
      line(s1, 1, 'a', ['en', 'Hi! How far is the railway station from here?'], ['hi', 'नमस्ते! यहाँ से रेलवे स्टेशन कितनी दूर है?', 'namaste! yahaan se railway station kitni door hai?']),
      line(s1, 2, 'b', ['hi', 'ज़्यादा दूर नहीं, लगभग 3 किलोमीटर। ऑटो से 150 रुपये लगेंगे।'], ['en', 'Not far, about 3 kilometres. An auto-rickshaw will cost 150 rupees.'], {
        adaptations: [
          { kind: 'length', start: 21, end: 31, source: '3 किलोमीटर', value: 3, unit: 'kilometer', out: { value: 1.9, unit: 'mile', text: '1.9 mi' }, approx: true, status: 'converted' },
          { kind: 'currency', start: 41, end: 50, source: '150 रुपये', value: 150, unit: 'INR', out: { value: 1.8, unit: 'USD', text: '$1.80' }, approx: true, status: 'converted', note: 'fx-static' },
        ],
      }),
      line(s1, 3, 'a', ['en', 'Great. My train leaves at 3 PM — it is 98 degrees Fahrenheit outside, is it safe to walk?'], ['hi', 'बढ़िया। मेरी ट्रेन दोपहर 3 बजे छूटती है — बाहर 98 डिग्री फ़ारेनहाइट है, क्या पैदल जाना ठीक रहेगा?', 'badhiya. meri train dopahar 3 baje chhootti hai — baahar 98 degree fahrenheit hai, kya paidal jaana theek rahega?'], {
        adaptations: [{ kind: 'temperature', start: 39, end: 60, source: '98 degrees Fahrenheit', value: 98, unit: 'fahrenheit', out: { value: 37, unit: 'celsius', text: '37 °C' }, approx: true, status: 'converted' }],
      }),
      line(s1, 4, 'b', ['hi', 'पैदल मत जाइए, आज बहुत भीड़ है। ऑटो ले लीजिए।'], ['en', "Please don't walk, it's very crowded today. Take an auto."], {
        notes: [{ type: 'register', text: t('library.sample.note.polite'), span: 'जाइए' }],
      }),
      line(s1, 5, 'a', ['en', "It's raining cats and dogs. Should I take an umbrella?"], ['hi', 'मूसलाधार बारिश हो रही है। क्या मुझे छाता ले लेना चाहिए?', 'moosladhaar baarish ho rahi hai. kya mujhe chhaata le lena chahiye?'], {
        verify: { back: 'It is raining very heavily. Should I take an umbrella?', score: 0.82, level: 'ok', flags: [] },
        notes: [{ type: 'idiom', text: t('library.sample.note.idiom'), span: 'raining cats and dogs' }],
      }),
    ],
  });

  const s2 = 'demo-s-talk';
  out.push({
    session: { id: s2, kind: 'listen', mode: 'chunked', a: 'en', b: 'es', startedAt: earlierToday(190), endedAt: earlierToday(190) + 6 * MIN + 40_000, count: 6, title: t('library.sample.title.talk') },
    lines: [
      line(s2, 1, 'b', ['es', 'Buenos días a todos y bienvenidos a la conferencia.'], ['en', 'Good morning everyone, and welcome to the conference.'], { tm: { kind: 'fuzzy', score: 0.88 } }),
      line(s2, 2, 'b', ['es', 'Este año nos acompañan más de 1.200 personas de 30 países.'], ['en', 'This year we are joined by more than 1,200 people from 30 countries.']),
      line(s2, 3, 'b', ['es', 'La primera sesión empieza a las 9:30 en la sala principal.'], ['en', 'The first session starts at 9:30 in the main hall.']),
      line(s2, 4, 'b', ['es', 'El almuerzo se sirve a la una en la terraza, a unos 200 metros de aquí.'], ['en', 'Lunch is served at one on the terrace, about 200 metres from here.'], {
        adaptations: [{ kind: 'length', start: 52, end: 62, source: '200 metros', value: 200, unit: 'meter', out: { value: 656, unit: 'foot', text: '660 ft' }, approx: true, status: 'converted' }],
      }),
      line(s2, 5, 'b', ['es', 'Si necesitan ayuda, busquen a alguien con camiseta naranja.'], ['en', 'If you need help, look for someone in an orange T-shirt.']),
      line(s2, 6, 'b', ['es', 'Gracias, y que disfruten del día.'], ['en', 'Thank you, and enjoy the day.']),
    ],
  });

  const s3 = 'demo-s-pharmacy';
  out.push({
    session: { id: s3, kind: 'converse', mode: 'chunked', a: 'en', b: 'ta', startedAt: atHour(1, 17, 42), endedAt: atHour(1, 17, 42) + 2 * MIN + 5000, count: 4 },
    lines: [
      line(s3, 1, 'a', ['en', 'Do you have something for a headache?'], ['ta', 'தலைவலிக்கு ஏதாவது மருந்து இருக்கிறதா?', 'thalaivalikku ethaavathu marunthu irukkirathaa?'], { starred: true }),
      line(s3, 2, 'b', ['ta', 'இருக்கிறது. இந்த மாத்திரையை உணவுக்குப் பிறகு சாப்பிடுங்கள்.'], ['en', 'Yes, we do. Take this tablet after food.']),
      line(s3, 3, 'a', ['en', 'How many times a day?'], ['ta', 'ஒரு நாளைக்கு எத்தனை முறை?', 'oru naalaikku eththanai murai?'], { tm: { kind: 'exact', score: 1 } }),
      line(s3, 4, 'b', ['ta', 'ஒரு நாளைக்கு இரண்டு முறை, மூன்று நாட்களுக்கு.'], ['en', 'Twice a day, for three days.']),
    ],
  });

  const s4 = 'demo-s-briefing';
  out.push({
    session: { id: s4, kind: 'room', mode: 'chunked', a: 'en', b: 'ar', startedAt: atHour(3, 9, 5), endedAt: atHour(3, 9, 5) + 11 * MIN, count: 4, title: t('library.sample.title.briefing') },
    lines: [
      line(s4, 1, 'b', ['ar', 'مرحباً بالجميع، نبدأ الاجتماع بعد خمس دقائق.'], ['en', 'Welcome everyone, the meeting starts in five minutes.']),
      line(s4, 2, 'b', ['ar', 'سنراجع اليوم خطة الشحن للأسبوع القادم.'], ['en', 'Today we will review the shipping plan for next week.']),
      line(s4, 3, 'b', ['ar', 'الشاحنة الأولى تغادر الميناء يوم الأحد الساعة السادسة صباحاً.'], ['en', 'The first truck leaves the port on Sunday at six in the morning.']),
      line(s4, 4, 'b', ['ar', 'الرجاء إرسال أسئلتكم قبل نهاية اليوم.'], ['en', 'Please send your questions before the end of the day.']),
    ],
  });

  const s5 = 'demo-s-hotel';
  out.push({
    session: { id: s5, kind: 'converse', mode: 'realtime', a: 'en', b: 'ar', startedAt: atHour(6, 21, 18), endedAt: atHour(6, 21, 18) + 95_000, count: 3 },
    lines: [
      line(s5, 1, 'a', ['en', 'I have a reservation under the name Carter.'], ['ar', 'لدي حجز باسم كارتر.', 'ladayya hajz bism Carter.']),
      line(s5, 2, 'b', ['ar', 'أهلاً بك. غرفتك في الطابق الرابع، والفطور من السابعة حتى العاشرة.'], ['en', 'Welcome. Your room is on the fourth floor, and breakfast is from seven to ten.']),
      line(s5, 3, 'a', ['en', 'Is there Wi-Fi in the room?'], ['ar', 'هل يوجد Wi-Fi في الغرفة؟', 'hal yujad Wi-Fi fi al-ghurfa?'], {
        terms: { hits: [{ term: terms[1], found: 'Wi-Fi' }], misses: [] },
      }),
    ],
  });

  const s6 = 'demo-s-platform';
  out.push({
    session: { id: s6, kind: 'listen', mode: 'chunked', a: 'en', b: 'hi', startedAt: atHour(12, 6, 50), endedAt: atHour(12, 6, 50) + 48_000, count: 3, title: t('library.sample.title.platform') },
    lines: [
      line(s6, 1, 'b', ['hi', 'यात्रीगण कृपया ध्यान दें।'], ['en', 'Passengers, your attention please.']),
      line(s6, 2, 'b', ['hi', 'गाड़ी संख्या 12952 मुंबई राजधानी एक्सप्रेस प्लेटफ़ॉर्म नंबर 3 पर आ रही है।'], ['en', 'Train number 12952, the Mumbai Rajdhani Express, is arriving on platform number 3.']),
      line(s6, 3, 'b', ['hi', 'कृपया पीली रेखा के पीछे खड़े रहें।'], ['en', 'Please stand behind the yellow line.'], { tm: { kind: 'exact', score: 1 } }),
    ],
  });
  return out;
}

/** @param {number} now */
function samplePhrases(now) {
  const phrase = (id, ago, source, target) => ({
    id, createdAt: now - ago,
    source: { lang: source[0], text: source[1] },
    target: { lang: target[0], text: target[1], roman: target[2] || '' },
  });
  return [
    phrase('demo-s-pharmacy-1', 1 * DAY, ['en', 'Do you have something for a headache?'], ['ta', 'தலைவலிக்கு ஏதாவது மருந்து இருக்கிறதா?', 'thalaivalikku ethaavathu marunthu irukkirathaa?']),
    phrase('demo-p-thanks', 2 * HOUR, ['en', 'Thank you very much.'], ['hi', 'बहुत-बहुत धन्यवाद।', 'bahut-bahut dhanyavaad.']),
    phrase('demo-p-cost', 2 * DAY, ['en', 'How much does this cost?'], ['hi', 'इसकी कीमत क्या है?', 'iski keemat kya hai?']),
    phrase('demo-p-bus', 3 * DAY, ['en', 'Where is the bus stand?'], ['ta', 'பேருந்து நிலையம் எங்கே இருக்கிறது?', 'perunthu nilaiyam enge irukkirathu?']),
    phrase('demo-p-allergy', 4 * DAY, ['en', 'I am allergic to peanuts.'], ['ar', 'لدي حساسية من الفول السوداني.', 'ladayya hasasiyya min al-ful as-sudani.']),
    phrase('demo-p-slowly', 6 * DAY, ['en', 'Could you speak more slowly, please?'], ['es', '¿Podría hablar más despacio, por favor?']),
    phrase('demo-p-bill', 9 * DAY, ['en', 'The bill, please.'], ['es', 'La cuenta, por favor.']),
  ];
}

/** [src, tgt, source, target, uses, ageMs] */
const SAMPLE_TM = /** @type {Array<[string, string, string, string, number, number]>} */ ([
  ['en', 'hi', 'Please show your boarding pass.', 'कृपया अपना बोर्डिंग पास दिखाएँ।', 5, 25 * MIN],
  ['en', 'hi', 'Where is the railway station?', 'रेलवे स्टेशन कहाँ है?', 4, 40 * MIN],
  ['es', 'en', 'Buenos días a todos.', 'Good morning, everyone.', 2, 3 * HOUR],
  ['en', 'hi', 'Thank you very much.', 'बहुत-बहुत धन्यवाद।', 3, 5 * HOUR],
  ['en', 'ta', 'How many times a day?', 'ஒரு நாளைக்கு எத்தனை முறை?', 2, 1 * DAY],
  ['en', 'es', 'The first session starts at 9:30.', 'La primera sesión empieza a las 9:30.', 1, 2 * DAY],
  ['en', 'ar', 'Is breakfast included?', 'هل الفطور مشمول؟', 2, 6 * DAY],
  ['hi', 'en', 'कृपया पीली रेखा के पीछे खड़े रहें।', 'Please stand behind the yellow line.', 1, 12 * DAY],
]);

/** Databases that were already looked at: a demo database that was emptied on purpose stays empty. */
const seeded = new WeakSet();

/**
 * Fill the demo database once, when it is empty. Does nothing outside demo mode.
 * @param {typeof import('../../../app.js').app} app
 * @param {import('../../../core/db.js').Db} db
 */
export async function seedDemo(app, db) {
  if (!app.demo || seeded.has(db)) return;
  seeded.add(db);
  try {
    const counts = await Promise.all(['sessions', 'segments', 'phrases', 'terms', 'tm'].map((name) => db.count(name)));
    if (counts.some((count) => count > 0)) return;
    const now = Date.now();
    const sessions = sampleSessions(now);
    await db.putMany('sessions', sessions.map((entry) => entry.session));
    await db.putMany('segments', sessions.flatMap((entry) => entry.lines));
    await db.putMany('phrases', samplePhrases(now));
    await db.putMany('terms', sampleTerms());

    const [{ TranslationMemory }, { tmStorage }] = await Promise.all([import('../../../l10n/tm.js'), import('../../../core/db.js')]);
    let clock = now;
    const memory = new TranslationMemory(tmStorage(db), { now: () => clock });
    for (const [src, tgt, source, target, uses, age] of SAMPLE_TM) {
      for (let use = uses; use >= 1; use -= 1) {
        clock = now - age - (use - 1) * DAY;
        await memory.store(src, tgt, source, target, { engine: 'demo' });
      }
    }
  } catch (err) {
    console.warn('[library] demo samples could not be written', err);
  }
}
