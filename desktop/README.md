# AZS ERP — Desktop app (Tauri) — Faza D

Wraps the monoblock edge into a real Windows app (window + icon), ~15MB, using
the system WebView2 (already present on Win11). The NestJS backend runs as a
bundled **sidecar** and the Tauri window points at its localhost URL.

```
[Tauri window + icon]  ──webview──►  http://127.0.0.1:3001   (NestJS edge backend, sidecar .exe)
                                       serves the React SPA + /api + the SQLCipher DB
```

## Prerequisites (the deferred toolchain)

```powershell
winget install Rustlang.Rustup --accept-source-agreements
winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
rustup default stable-x86_64-pc-windows-msvc
```
WebView2 runtime: present on Windows 11 (else `winget install Microsoft.EdgeWebView2Runtime`).

## Build the backend sidecar first

Tauri bundles the backend as an external binary. Produce it as a single `.exe`
(Node SEA or `@yao-pkg/pkg`) including the native assets
(`serialport`, `better-sqlite3-multiple-ciphers`, `uzsg1_codec.node`), then place
it at `desktop/src-tauri/binaries/azs-edge-<target-triple>.exe`
(e.g. `azs-edge-x86_64-pc-windows-msvc.exe`).

## Scaffold the Tauri project (once Rust is installed)

```bash
cd desktop
npm create tauri-app@latest .       # choose: Vanilla, no frontend framework (we use the sidecar's SPA)
# then drop in tauri.conf.template.json settings (see below) and the sidecar binary
```

Key `tauri.conf.json` settings to apply (see `tauri.conf.template.json`):
- `app.windows[0].url` → `http://127.0.0.1:3001` (or load a tiny splash that waits for the port, then navigates)
- `bundle.externalBin` → `["binaries/azs-edge"]` (the sidecar)
- `bundle.icon` → app icon set (`icons/icon.ico` etc.)
- In `src-tauri/src/main.rs`: spawn the sidecar with `tauri::api::process::Command::new_sidecar("azs-edge")` on `setup`, and shut it down on window close.

## Why a sidecar (not Tauri-native backend)

The backend is a full NestJS process (serial, SQLCipher, schedulers). Running it
as a sidecar keeps it identical to the headless edge — Tauri only adds the
window/icon shell. The same backend .exe runs with or without the desktop shell
(`run as a Windows service via NSSM` for headless).

## Status

Toolchain-blocked (Rust + MSVC). This folder holds the config template + steps so
the Tauri project can be generated and wired the moment the toolchain is in place.
The native codec (`backend/native/uzsg1`) and SQLCipher edge DB are already done.
