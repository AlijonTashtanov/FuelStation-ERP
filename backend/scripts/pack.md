# Packaging the backend as a single Windows executable

Goal: ship one `azs-server.exe` for the monoblock so the customer can't trivially
inspect or modify the server code. Combine native modules (serialport, argon2)
correctly — they cannot be obfuscated, only included.

## 1. Build & obfuscate JS

```bash
cd backend
npm run build:obfuscate
```

## 2. Pack with `pkg`

```bash
npm i -g pkg
pkg --targets node20-win-x64 --output ../release/azs-server.exe \
    --options "expose-gc,no-warnings" \
    --compress GZip \
    dist/main.js

pkg --targets node18-win-x64 --output ../release/azs-server.exe \
    --options "expose-gc,no-warnings" \
    --compress GZip \
    dist/main.js
```

Add to `backend/package.json`:

```json
"pkg": {
  "assets": [
    "node_modules/argon2/**/*",
    "node_modules/@serialport/**/*",
    "../frontend/dist/**/*"
  ],
  "targets": ["node20-win-x64"]
}
```

## 3. Native modules note

`serialport` ships pre-built bindings via `@serialport/bindings-cpp` —
make sure the `prebuilds/win32-x64/node.napi.node` file is bundled.
Same for `argon2` (`prebuilds/win32-x64/node.napi.glibc.node`).

## 4. Run on monoblock

Place `azs-server.exe` plus a shortcut into Windows Startup folder so it
launches at boot. Run MySQL service alongside (e.g. WinSW-wrapped).
