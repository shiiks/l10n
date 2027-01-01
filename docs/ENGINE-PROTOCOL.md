# Local Engine Protocol v1

The contract between the l10n web app and an **engine box** — a machine on the local network (the Raspberry Pi
appliance, or a laptop in development) that runs speech recognition, translation and speech synthesis **offline**.
The web app implements the client in `web/js/engines/local.js`; the reference server lives in `edge/`.

Design goals: works with no internet; small enough to implement on a Pi 5; every call is independently useful
(no session state required for the request/response endpoints); streaming is an optional upgrade.

Base URL: `http://<host>:8642` (default port 8642). All JSON is UTF-8. Errors are
`{ "error": { "code": "<machine_code>", "message": "<human text>" } }` with a 4xx/5xx status.
Codes: `bad_request`, `unsupported_language`, `model_not_loaded`, `busy`, `too_large`, `internal`.

Every response carries CORS headers (`Access-Control-Allow-Origin: *`, and for preflights
`Access-Control-Allow-Private-Network: true`, `Access-Control-Allow-Headers: content-type`).

## `GET /v1/info`

```json
{
  "name": "l10n-box", "version": "0.1.0", "protocol": 1,
  "stt": { "engine": "…", "languages": ["en", "hi", "…"], "auto": true, "streaming": false },
  "mt":  { "engine": "…", "languages": ["en", "hi", "…"], "pairs": null },
  "tts": { "engine": "…", "languages": ["en", "hi"], "voices": [{ "id": "hi-f1", "lang": "hi", "name": "…" }], "sampleRate": 22050 },
  "rooms": true,
  "load": { "busy": false, "queue": 0 }
}
```

`mt.pairs` is `null` when any language can be translated to any other; otherwise a list of `"src>tgt"` strings.
Language codes are the app's canonical codes (`web/js/core/languages.data.js`).

## `POST /v1/stt?lang=<code|auto>`

Body: mono 16-bit PCM audio, either a WAV file (`Content-Type: audio/wav`) or raw little-endian samples
(`Content-Type: application/octet-stream`, `?rate=16000`). Up to 30 s per request.

```json
{ "text": "नमस्ते, आप कैसे हैं?", "lang": "hi", "ms": 412 }
```

`lang` in the response is the detected language when `auto` was requested. Empty speech returns `"text": ""`.

## `POST /v1/translate`

```json
{ "text": "How far is the station?", "src": "en", "tgt": "hi", "glossary": [{ "source": "l10n", "target": null }] }
```

`src` may be `"auto"`. `glossary` is optional; `target: null` means keep the source form.

```json
{ "text": "स्टेशन कितनी दूर है?", "src": "en", "ms": 180 }
```

## `POST /v1/tts`

```json
{ "text": "स्टेशन कितनी दूर है?", "lang": "hi", "voice": "hi-f1", "rate": 1.0 }
```

Response: `audio/wav` (mono 16-bit PCM at `tts.sampleRate`). Header `X-L10n-Ms` carries the synthesis time.

## `WS /v1/rooms/<code>?role=host|guest&lang=<code>`

The rooms hub. Frames are JSON text messages of the room protocol defined in `web/js/rooms/protocol.js`
(`hello`, `join`, `seg`, `lang`, `ping`, `pong`, `bye`, `end`). The hub relays host messages to every guest and guest
messages to the host, and answers pings itself when no host is connected.

**Hub-side translation.** Listeners on an offline network have no translation engine on their phones, so for every
*final* `seg` the hub adds a translation in each guest's language before forwarding:

```json
{ "t": "seg", "id": "s12", "seq": 12, "lang": "en", "text": "Welcome, everyone.", "final": true, "ts": 1767312000000,
  "tr": { "lang": "ta", "text": "அனைவருக்கும் வணக்கம்." } }
```

Guests whose language equals the segment language receive no `tr`. A guest that sees `tr` must not translate again.

**Hub-side microphone.** `POST /v1/rooms/<code>/speak` with the `/v1/stt` body lets the box itself be the speaker's
microphone: the hub transcribes and publishes the segment as if a host had sent it (phones then need no microphone
permission, so plain `http://` on the local network is enough).

## `WS /v1/stream?src=<code|auto>&tgt=<code>&speak=0|1` (optional, advertised by `stt.streaming`)

Low-latency pipeline on the box. Client → server: binary frames of 16 kHz mono PCM16 (100 ms each) and JSON
control messages `{ "type": "end" }`. Server → client: JSON events

```json
{ "type": "partial", "text": "how far is" }
{ "type": "final", "id": "u7", "text": "How far is the station?", "lang": "en", "t0": 1200, "t1": 2900 }
{ "type": "translation", "id": "u7", "text": "स्टेशन कितनी दूर है?", "lang": "hi", "ms": 180 }
```

followed, when `speak=1`, by binary frames of synthesized PCM16 preceded by `{ "type": "audio", "id": "u7", "rate": 22050 }`
and terminated by `{ "type": "audio-end", "id": "u7" }`.

## Serving the app from the box

The box also serves the static web app at `/` so a phone joined to the box's Wi-Fi needs nothing else. Browsers only
grant microphone access on secure origins (`https://`, or `http://localhost`): on plain `http://box.local` the phones
are **listeners** (rooms, hub-side microphone), while the full two-way interpreter runs in the box's own browser or on
a device that reaches the box through `localhost`/HTTPS. The app detects this (`window.isSecureContext`) and hides
microphone features accordingly.
