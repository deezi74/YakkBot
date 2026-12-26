# Third-party notices

Bot HQ is MIT-licensed (see `LICENSE`). It bundles or depends on the third-party work listed below. npm dependencies not listed here are covered by their own licenses, included in their packages.

## Lucide icons

The web UI's icons come from [Lucide](https://lucide.dev), via the `lucide-react` package (pinned to 1.61.0 in `web/package.json`). The original UI glyphs have been restored; Lucide remains listed here while its dependency is retained.

```
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

Some Lucide icons are derived from [Feather](https://feathericons.com). Those are under the MIT License:

```
Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Restored UI artwork

The original UI artwork is restored from the project's design export: bot silhouettes and eyes (`web/artwork/` and `web/src/avatar/shapes.gen.ts`), UI icons and app tiles (`web/public/assets/`), and the favicon. Artwork originating in xAI/Cursor's Grok Bot app and third-party app logos remains the property of its respective owners; the project's MIT license does not grant rights to that artwork. Inclusion does not imply affiliation or endorsement.

App logos supplied at runtime by Composio also remain the property of their respective owners. The Google sign-in mark is a trademark of Google LLC.

## The Android app's built-in Linux

The YakkBot app runs its server in a Linux system inside the app, the way D-Agent does:

- **PRoot** (GPL-2.0, https://github.com/termux/proot), with **libtalloc** (LGPL-3.0) and **libandroid-shmem** (BSD-3-Clause), from the Termux package repository. They ship as separate programs in the APK (`lib*.so`); YakkBot's own code is not affected by their licenses. Source: https://github.com/termux/proot and https://github.com/termux/termux-packages.
- **Alpine Linux** and its packages (Node.js and others) are downloaded from Alpine's servers on first use, under their own licenses; they are not part of the APK.
- The server bundle in the APK includes its npm dependencies; their license notices are in `server.mjs.LEGAL.txt` next to it.
- **llama.cpp's server** (MIT, https://github.com/ggml-org/llama.cpp) ships in the APK as `libllamaserver.so` and runs on-phone models as a separate program. Models are downloaded from Hugging Face on request, under their own licenses.
- The optional desktop (TigerVNC, XFCE, Chromium and others) is installed from Alpine's servers on request, under their own licenses.

## The Windows app and the cloud image

- **Electron** (MIT, https://github.com/electron/electron), with Chromium and Node.js inside it under their own licenses, is the Windows app's window. **electron-updater** (MIT) updates it from the GitHub releases.
- **Node.js** (MIT and others, https://nodejs.org) for Windows ships in the installer (`resources/yakk/node`, with its LICENSE) and runs the YakkBot server.
- **llama.cpp's server** (MIT, https://github.com/ggml-org/llama.cpp), its official Windows build for Vulkan, ships in the installer (`resources/yakk/engine`), and its official Linux build in the cloud image (`/opt/llama`).
- The cloud image is built on the official **Node.js** Docker image (Debian). The optional https front door is the official **Caddy** image (Apache-2.0), pulled separately.
