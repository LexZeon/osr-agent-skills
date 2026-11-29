# SR6 simulator

The browser host loads the original bundled SR6 emulator, 3D model data and Three.js code from the desktop project's v2.1.1 release. The file `osr-emulator.js` is the unchanged second inline script from that release's standalone HTML. Motion Lab supplies its own HTML controls and delivers the final TCode line to the emulator's `write()` method. All model data used by this preview is local.

Upstream file: [SR6/OSR6 Realtime Screen TCode v2.1.1](https://github.com/LexZeon/osr-screen-tcode/blob/v2.1.1/src/osr_screen_tcode/assets/osr_emu_standalone.html).

Original HTML SHA-256: `f59fa54228f081b3d09ef536120ea6ccb74af6de9a60ffd16a1013656184088b`.

Extracted JavaScript SHA-256: `595ddabe053bac079851459cd38d5613b9c79bc72c401e212e418241431a4ef0`.

The third-party notices include the MIT terms and attributions for nb-3d-simulator, the OSR emulator and Three.js. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [upstream project's license](LICENSE.txt).
