# Native UZSG-1 codec (Faza D #1)

Compiled (machine-code) port of the crown-jewel frame assembly + XOR-CRC from
`src/modules/columns/protocol/uzsg1.ts`. A file-copy of the JS reveals far less
when the codec runs as a native `.node` instead of plaintext JS.

## Build (needs MSVC + Rust-free)

Requires the C++ toolchain (Windows: **Visual Studio Build Tools** with the
"Desktop development with C++" / VCTools workload). `node-gyp` + `node-addon-api`
are already in the repo.

```bash
# from backend/
npm run build:native        # → native/uzsg1/build/Release/uzsg1_codec.node
npx ts-node --transpile-only test/uzsg1-native-parity.ts   # native ≡ TS, byte-for-byte
```

## How it's wired

`src/modules/columns/protocol/uzsg1-native.ts` loads the built addon and exposes
the SAME `encode(frame)` / `decode(buf)` API as `./uzsg1`, with a transparent
**pure-TS fallback** when the addon isn't built — so the app works either way.

To actually USE the native path in production, swap `./uzsg1` → `./uzsg1-native`
in the serial driver(s) AFTER the parity test passes.

## Packaging

For the single-`.exe`/Tauri build, bundle `uzsg1_codec.node` as a native asset
(like `serialport`/`better-sqlite3` prebuilds). Strip the plaintext `uzsg1.js`
from the production bundle once the native path is wired (pairs with C-4).
