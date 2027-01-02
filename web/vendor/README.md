# Vendored third-party files

The app has no build step and no runtime dependencies from a CDN: what it needs from others lives here, pinned,
with its licence header, and is served from our own origin (so it also works on the offline box).

Rules: one row per file; keep the licence header in the file; record the exact upstream package and version, the
SHA-256 of the file as vendored, and how it differs from upstream (ideally not at all). Verify with
`sha256sum web/vendor/<file>`.

| File | Library | Version | Licence | Source | SHA-256 (as vendored) |
| --- | --- | --- | --- | --- | --- |
| `peerjs.min.js` | PeerJS (WebRTC data channels + signalling client) | 1.5.5 | MIT | https://github.com/peers/peerjs — npm `peerjs@1.5.5`, file `dist/peerjs.min.js` | `4278b766440c45c9a86cc2039b109b396e964505d91cc71b00b24b58adcac186` |
| `qrcode.js` | QR Code Generator for JavaScript (Kazuhiko Arase) | 2.0.4 | MIT | https://github.com/kazuhikoarase/qrcode-generator — npm `qrcode-generator@2.0.4`, file `dist/qrcode.js` | `79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c` |

## peerjs.min.js

- Used by `web/js/rooms/transports.js` (`PeerTransport`), which loads it on demand as a classic script and reads
  the global `window.Peer`. It is a self-contained IIFE; it also sets `window.peerjs = { Peer, util }`.
- Differences from upstream: a licence banner was added at the top (the upstream minified file carries none) and
  the trailing `//# sourceMappingURL=peerjs.min.js.map` line was removed (the map is not shipped). Everything
  else is byte-identical. Upstream file: 86,948 bytes, SHA-256
  `7604d8c31bec4f134b0d15c2d80b1d095ea18af005354f439f14291fcd7b4168`; npm tarball `peerjs-1.5.5.tgz` SHA-256
  `6fa731967a78df79e6f6a94b5e4339765e2eebadd911b3d981c9606d0a8903d0`.
- Licence: MIT, Copyright (c) 2015 Michelle Bu and Eric Zhang (full text in the file's banner).
- The bundle contains these dependencies: `webrtc-adapter` (BSD-3-Clause, The WebRTC project authors /
  The adapter.js project authors), `sdp` (MIT, Philipp Hancke), `eventemitter3` (MIT, Arnout Kazemier),
  `peerjs-js-binarypack` (MIT, Eric Zhang).
- To update: `npm pack peerjs@<version>` in a scratch directory, take `package/dist/peerjs.min.js`, drop the
  sourceMappingURL line, prepend the banner with the new version, update this table, then run
  `node --test "test/unit/rooms.test.js"` and `node test/e2e/rooms-peer.spec.mjs`.

## qrcode.js

- Used to draw the room link as a QR code: load it with a classic `<script src="vendor/qrcode.js">` (or
  `loadScript(vendorUrl('qrcode.js'))` from `core/util.js`); it defines the global function `qrcode`.

  ```js
  const qr = qrcode(0, 'M');          // 0 = smallest version that fits, error correction level M
  qr.addData(url);                    // byte mode, UTF-8
  qr.make();
  const n = qr.getModuleCount();      // modules per side; draw a dark square where qr.isDark(row, col)
  ```

  Build the SVG from `getModuleCount()` / `isDark()` with DOM calls (see `test/e2e/pages/rooms.html`), not from
  `createSvgTag()`/`createImgTag()`, which return HTML strings.
- Differences from upstream: none (byte-identical to `dist/qrcode.js`; npm tarball `qrcode-generator-2.0.4.tgz`
  SHA-256 `02e2e18a99a90b02dad940851f59b7c3c5fd1ab79cbdece8595cb06328878159`).
- Licence: MIT, Copyright (c) 2009 Kazuhiko Arase (header in the file). "QR Code" is a registered trademark of
  DENSO WAVE INCORPORATED.
- Checked: a 60-character room link at level M gives a version 4 symbol (33 × 33 modules); covered by
  `test/e2e/rooms-peer.spec.mjs`.
