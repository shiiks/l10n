/**
 * Settings › Voice & audio: whether translations are spoken, how fast and in which voice, who hears what
 * (one pair of earbuds shared, or two output devices), and how the microphone behaves while the app speaks.
 */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';
import { group, switchRow, choiceRow, rangeRow, radioCards, statusChip, nextId } from './rows.js';

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope } = sctx;
    /** @type {typeof import('../../../engines/tts-browser.js')|null} */
    const tts = await import('../../../engines/tts-browser.js').catch(() => null);
    const canSpeak = typeof speechSynthesis !== 'undefined';
    scope.add(() => { try { tts ? tts.cancel() : globalThis.speechSynthesis?.cancel(); } catch { /* nothing was speaking */ } });

    /** Speak a short text with the current speed (and a given voice). Always starts from a click. */
    async function say(text, lang, voice) {
      try {
        if (tts) {
          tts.cancel();
          await tts.speak(text, lang, { rate: store.get('audio.rate'), voice: voice || undefined }, store);
        } else if (canSpeak) {
          speechSynthesis.cancel();
          const utterance = new SpeechSynthesisUtterance(text);
          utterance.lang = lang;
          utterance.rate = store.get('audio.rate');
          speechSynthesis.speak(utterance);
        }
      } catch (err) {
        app.toast(app.errorText(err), { tone: 'bad' });
      }
    }

    const uiLang = document.documentElement.lang || 'en';
    const rate = (value) => t('settings.audio.rate.value', { rate: fmt.number(value, { minimumFractionDigits: 1, maximumFractionDigits: 2 }) });

    // ---- speaking ----------------------------------------------------------------------------
    const speaking = group({ title: t('settings.audio.speak.group'), id: 'settings-speak' }, [
      h('div.list', [switchRow({ title: t('settings.audio.speak.title'), hint: t('settings.audio.speak.hint'), path: 'audio.speak', icon: 'volume' })]),
      rangeRow({
        title: t('settings.audio.rate.title'), hint: t('settings.audio.rate.hint'), path: 'audio.rate', min: 0.6, max: 1.4, step: 0.05, format: rate,
        minLabel: t('settings.audio.rate.slow'), maxLabel: t('settings.audio.rate.fast'),
        after: h('div.settings-after', [
          h('button.btn.btn-outline.btn-sm', {
            type: 'button', disabled: !canSpeak, dataset: { action: 'test-voice' },
            onclick: () => say(t('settings.audio.sample'), uiLang, store.get('audio.voices')?.[uiLang.split('-')[0]]),
          }, [icon('play', { class: 'icon-sm' }), h('span', t('settings.audio.rate.test'))]),
          canSpeak ? null : h('span.small.muted', t('settings.audio.noSpeech')),
        ]),
      }),
    ]);

    // ---- voices ------------------------------------------------------------------------------
    const voicesHost = h('div.list');
    const langs = [...new Set([store.get('langs.a'), store.get('langs.b')].filter((code) => code && code !== 'auto'))];

    function renderVoices() {
      mount(voicesHost, langs.map((lang) => {
        const id = nextId('voice');
        const name = i18n.langName(lang);
        const list = tts ? tts.voices(lang) : canSpeak
          ? speechSynthesis.getVoices().filter((voice) => voice.lang.toLowerCase().startsWith(lang.toLowerCase().split('-')[0]))
            .map((voice) => ({ voiceURI: voice.voiceURI, name: voice.name, lang: voice.lang, local: voice.localService !== false }))
          : [];
        const saved = store.get('audio.voices')?.[lang] || '';
        const autonym = app.langs?.getLang(lang)?.autonym || name;
        if (!list.length) {
          return h('div.row.settings-row.settings-voice', { dataset: { voice: lang } }, [
            h('div.avatar-mark', [icon('speech')]),
            h('div.row-main', [
              h('div.row-title', name),
              h('div.row-sub', t(canSpeak ? 'settings.audio.voice.none' : 'settings.audio.noSpeech', { language: name })),
            ]),
            statusChip('plain', 'info', t('settings.audio.voice.textOnly')),
          ]);
        }
        const select = /** @type {HTMLSelectElement} */ (h('select.select', {
          id, dataset: { sid: `audio.voices.${lang}` },
          onchange: () => {
            const voices = { ...(store.get('audio.voices') || {}) };
            if (select.value) voices[lang] = select.value; else delete voices[lang];
            store.set('audio.voices', voices);
          },
        }, [
          h('option', { value: '' }, t('settings.audio.voice.auto')),
          ...list.map((voice) => h('option', { value: voice.voiceURI, selected: voice.voiceURI === saved },
            voice.local ? t('settings.audio.voice.local', { name: voice.name }) : t('settings.audio.voice.online', { name: voice.name }))),
        ]));
        return h('div.settings-item.settings-voice', { dataset: { voice: lang } }, [
          h('label.row-title', { for: id }, t('settings.audio.voice.for', { language: name })),
          h('div.settings-voice-row', [
            select,
            h('button.btn.btn-ghost.btn-icon', {
              type: 'button', 'aria-label': t('settings.audio.voice.listen', { language: name }), title: t('settings.audio.voice.listen', { language: name }),
              onclick: () => say(autonym, lang, select.value),
            }, [icon('play')]),
          ]),
        ]);
      }));
    }
    const voices = group({ title: t('settings.audio.voice.title'), hint: t('settings.audio.voice.hint'), id: 'settings-voices' }, [voicesHost]);
    mount(voicesHost, [h('div.skeleton.settings-line-skeleton')]);
    // Browsers load their voice list late, and it changes when voices are installed.
    if (tts) {
      tts.loadVoices().then(renderVoices, renderVoices);
      scope.add(tts.onVoicesChanged(renderVoices));
    } else {
      renderVoices();
      if (canSpeak) scope.on(speechSynthesis, 'voiceschanged', renderVoices);
    }

    // ---- who hears what ----------------------------------------------------------------------
    const routingHost = h('div.settings-routing');
    /** @type {any} */
    let router = null;
    let routerAsked = false;
    /** The audio router needs a user gesture before it may start audio: ask for it on the first interaction. */
    async function needRouter() {
      if (!routerAsked) {
        routerAsked = true;
        router = await app.audioRouter();
        if (router?.on) scope.add(router.on('outputs', () => renderRouting()));
      }
      return router;
    }
    const staticCaps = () => ({
      split: typeof AudioContext !== 'undefined' && typeof StereoPannerNode !== 'undefined',
      devices: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
    });

    async function renderRouting() {
      const caps = router?.capabilities?.() || staticCaps();
      const current = store.get('audio.routing');
      const option = (value, iconName, available) => ({
        value, disabled: !available,
        content: [
          h('span.settings-route-option', [
            h('span.avatar-mark', [icon(iconName)]),
            h('span.grow', [
              h('span.settings-engine-name', t(`settings.audio.routing.${value}`)),
              h('span.settings-engine-hint', t(available ? `settings.audio.routing.${value}Hint` : 'settings.audio.routing.unavailable')),
            ]),
          ]),
        ],
      });
      /** @type {any[]} */
      let outputs = [];
      if (current === 'devices' && router) {
        try { outputs = await router.listOutputs(); } catch { outputs = []; }
      }
      const sinkSelect = (side) => {
        const id = nextId('sink');
        const path = side === 'a' ? 'audio.sinkA' : 'audio.sinkB';
        const select = /** @type {HTMLSelectElement} */ (h('select.select', {
          id, dataset: { sid: path },
          onchange: async () => {
            store.set(path, select.value);
            await (await needRouter())?.setMode('devices', { sinkA: store.get('audio.sinkA'), sinkB: store.get('audio.sinkB') });
          },
        }, [
          h('option', { value: '' }, t('settings.audio.routing.systemDefault')),
          ...outputs.filter((device) => device.deviceId).map((device, index) => h('option', { value: device.deviceId, selected: device.deviceId === store.get(path) },
            device.label || t('settings.audio.routing.output', { number: index + 1 }))),
        ]));
        return h('div.field', [h('label.label', { for: id }, t(side === 'a' ? 'settings.audio.routing.mine' : 'settings.audio.routing.theirs')), select]);
      };
      const named = outputs.some((device) => device.deviceId);
      mount(routingHost, [
        radioCards({
          label: t('settings.audio.routing.title'), value: current, sid: 'audio.routing', class: 'settings-engines',
          options: [option('default', 'volume', true), option('split', 'headphones', Boolean(caps.split)), option('devices', 'phone', Boolean(caps.devices))],
          onChange: async (value) => {
            store.set('audio.routing', value);
            const live = await needRouter();
            const result = await live?.setMode(value, { sinkA: store.get('audio.sinkA'), sinkB: store.get('audio.sinkB') });
            if (result && result.mode !== value) app.toast(t('settings.audio.routing.fellBack'), { tone: 'bad' });
            renderRouting();
          },
        }),
        current === 'devices' ? h('div.settings-sinks', [
          h('div.grid-2', [sinkSelect('a'), sinkSelect('b')]),
          named ? null : h('p.small.muted', t('settings.audio.routing.noNames')),
          router ? null : h('button.btn.btn-outline.btn-sm', { type: 'button', onclick: async () => { await needRouter(); renderRouting(); } }, [icon('refresh', { class: 'icon-sm' }), h('span', t('settings.audio.routing.findOutputs'))]),
        ]) : null,
        current !== 'default' ? h('div.settings-after', [
          h('button.btn.btn-outline.btn-sm', {
            type: 'button', dataset: { action: 'test-ears' },
            onclick: async () => {
              const live = await needRouter();
              if (!live) { app.toast(t('settings.audio.routing.noAudio'), { tone: 'bad' }); return; }
              await live.setMode(current, { sinkA: store.get('audio.sinkA'), sinkB: store.get('audio.sinkB') });
              const { playTone } = await import('../../../audio/router.js');
              await playTone(live, 'a', { freq: 523, ms: 450 });
              await playTone(live, 'b', { freq: 784, ms: 450 });
            },
          }, [icon('volume', { class: 'icon-sm' }), h('span', t('settings.audio.routing.test'))]),
          h('span.small.muted', t('settings.audio.routing.testHint')),
        ]) : null,
      ]);
    }
    // Someone who already tapped or typed on this page has given the gesture the audio system needs.
    if (navigator.userActivation?.hasBeenActive) await needRouter();
    await renderRouting();
    const routing = group({ title: t('settings.audio.routing.title'), hint: t('settings.audio.routing.hint'), id: 'settings-routing' }, [routingHost]);

    // ---- microphone & media ------------------------------------------------------------------
    const listening = group({ title: t('settings.audio.listen.group'), id: 'settings-listening' }, [
      choiceRow({
        title: t('settings.audio.duck.title'), hint: t('settings.audio.duck.hint'), path: 'audio.duck',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.audio.duck.autoHint') },
          { value: 'on', label: t('common.on'), hint: t('settings.audio.duck.onHint') },
          { value: 'off', label: t('common.off'), hint: t('settings.audio.duck.offHint') },
        ],
      }),
      rangeRow({
        title: t('settings.audio.original.title'), hint: t('settings.audio.original.hint'), path: 'audio.originalVolume', min: 0, max: 1, step: 0.01,
        format: (value) => fmt.percent(value), minLabel: t('settings.audio.original.min'), maxLabel: t('settings.audio.original.max'),
      }),
      h('div.list', [switchRow({
        title: t('settings.audio.echo.title'), hint: t('settings.audio.echo.hint'), path: 'features.echoTarget', icon: 'replay',
      })]),
    ]);

    mount(host, [speaking, voices, routing, listening]);
  },
};
