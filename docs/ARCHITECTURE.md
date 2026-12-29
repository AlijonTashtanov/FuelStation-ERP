# AZS ERP — Architecture

Single source of truth for how the system is built and deployed **as it ships today**.
Operational how-to lives in [`EDGE-DEPLOYMENT.md`](EDGE-DEPLOYMENT.md) (build/install/troubleshoot)
and [`../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md`](../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md)
(enabling sync + license). The pump wire protocol lives in the STM32 dongle
firmware (sibling repo `../azs-erp-firmware`, contract `PROTOCOL.md`), not here.

---

## 1. The four apps

| App | Repo | Role |
|---|---|---|
| **Terminal / Edge** | `azs-erp` (this repo) | The station app. NestJS backend + React SPA (served by the same process). Talks to the physical pump columns over serial. Runs either as a cloud tenant **or** as an offline **edge** monoblock. |
| **Cloud** | `azs-erp` (same code, `SYNC_ROLE=cloud`) | Multi-tenant central instance edges sync into. |
| **Admin** | `../azs-erp-admin` | Control plane (Next.js). Owns `azs_erp_admin` DB, provisions tenants, **signs DRM leases**, serves the edge installer, shows per-station status. |
| **CEO** | `../azs-erp-ceo` | Owner oversight panel. |

Backend is module-per-domain under `backend/src/modules/`. Global guards: `ThrottlerGuard`,
`JwtAuthGuard` (cookie `azs_at`/`azs_rt`; `@Public()` opts out), `PermissionsGuard`
(dotted codes, `resource.*`/`*.*` wildcards), `AuditInterceptor` (logs every non-GET).

---

## 2. Deployment modes

Two flags select behaviour. **Both default OFF → a plain deploy is byte-for-byte the
legacy single-DB terminal.** Everything hybrid-offline is flag-gated and inert until turned on.

- **`SYNC_ROLE`** = `off` (legacy single-DB) · `edge` (monoblock, requires `MULTI_TENANT=false`) · `cloud` (requires `MULTI_TENANT=true`). Cross-validated in `env.validation.ts`.
- **`DB_DRIVER`** = `mysql` (default, cloud) · `sqlcipher` (edge — encrypted SQLite file via `better-sqlite3-multiple-ciphers`). Read at module-import time in `common/config/db-type.ts`, so it must be a **process** env var (the Tauri launcher injects the whole `.env` as process env before the backend's first import).

```
   EDGE (monoblock, offline-first)              CLOUD (multi-tenant)            ADMIN (control plane)
   ─────────────────────────────               ────────────────────           ─────────────────────
   Tauri app  →  azs-edge.exe (NestJS)          SYNC_ROLE=cloud                provisions tenants
   local SQLCipher DB (source of truth)  ──►    /api/sync/ingest|pull   ◄──►   signs DRM leases (ed25519)
   opens COM directly                    push   heartbeat, lease relay         serves the edge installer
                                         5s/20s                                 per-fillial status tab
```

**The legacy `azs-agent` (COM↔cloud bridge) is RETIRED.** The edge opens the COM port itself.
The **only** station bundle is the Tauri app (the old headless NSSM "service" bundle is also gone) —
admin → tenant → **Agent** tab → **"Edge ilova"**.

---

## 3. Edge runtime (the monoblock)

- **Shell:** Tauri desktop app (`desktop/`) — icon + tray + autostart + single-instance + OTA updater + a **watchdog** that keeps exactly one backend alive (kill orphans, free `:3001`, respawn with backoff).
- **Backend:** `azs-edge.exe` — the NestJS backend + built SPA packaged with `pkg` (`npm run build:exe` from repo ROOT → `backend/dist-exe/azs-edge.exe`, embeds the `better-sqlite3` / `serialport` / `uzsg1` native `.node` files + `frontend/dist`).
- **Startup UX:** the splash polls; the launcher navigates the webview to the backend **only on real HTTP readiness** (a minimal `GET /` returning `HTTP/1.x`), never on bare TCP — so the operator never sees a "connection refused" flash, just the splash → login.
- **Data location — `C:\ProgramData\AZS ERP\`** (NOT `%APPDATA%`): `.env`, `azs-edge.db` (+ `.salt` sidecar), `config.dpapi`, `logs/`. This dir is **outside** what the NSIS (un)installer manages, so **reinstall / OTA never wipes the config or the local DB**. A one-time migration copies any legacy `%APPDATA%\uz.azs-erp.edge` data across on first 1.0.4+ boot. The app itself installs to `%LOCALAPPDATA%\AZS ERP\`.
- **Schema:** `synchronize: true` (same as cloud) — a new entity/column is auto-added to the persisted edge DB on boot; only destructive changes need care.
- **Driver-aware SQL (SQLite ≠ MySQL).** The same codebase runs on MySQL (cloud) and SQLite (edge), so raw SQL must branch on `isSqlite` (`common/config/db-type.ts`). Three known pitfall classes: (1) missing scalar funcs — `GREATEST`→`MAX`, `DATE_FORMAT`→`strftime` (see `statistics.bucketExpr`); (2) raw `.query()` may NOT bind a JS `Date` (better-sqlite3 rejects it — use a QueryBuilder or a `'YYYY-MM-DD HH:mm:ss'` string; see `statistics.tankChart`); (3) no `char` type / no `LEAST`/`DATE_ADD`. Verify by booting `dist/main.js` with `DB_DRIVER=sqlcipher` on a spare port and hitting every statistics/tank endpoint — the raw-`Date` class only surfaces on a full boot. Details in CLAUDE.md.

### Resilience
- **Self-heal:** if the SQLCipher DB won't open (`SQLITE_NOTADB` — wrong key after a re-key, or on-disk corruption), the backend **quarantines** the file (`<db>.corrupt-<ts>`, never deletes — kept for recovery), creates a fresh DB, re-seeds, and re-syncs from the durable cloud. A key/DB mismatch can never brick the station. (`TenantConnectionService.open`.)
- The local DB is a **cache**; the cloud is the durable copy (sales push within ~5s). A wiped/rebuilt edge DB loses at most the unsynced window.

---

## 4. Security hardening (edge, flag-gated)

Both default OFF (byte-identical legacy behaviour); the admin-generated per-fillial `.env`
turns them ON for the fleet.

- **`EDGE_PROTECT_SECRET=on` — no secret is ever plaintext at rest.** `common/crypto/edge-secret-store.ts` (run in `main.ts` **before** ConfigModule validates; Windows-only, PowerShell `ProtectedData` — no native dep) wraps **ALL** secrets in `PROTECTED_KEYS` (`CONFIG_ENC_KEY`, `STATION_TOKEN`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `BOOTSTRAP_ADMIN_PASSWORD`) into a single **DPAPI LocalMachine** JSON blob (`config.dpapi`) and strips them from `.env`; later boots unwrap the blob into `process.env`. A copied `.env`/`config.dpapi` is useless on another Windows install (and reveals no secret even on this one). **Loss-proof by design** (a real station was bricked by an earlier naive version — these are the guarantees now):
  - **Reads the `.env` FILE directly** (not just `process.env`), so a secret the launcher didn't export is still captured.
  - **Verify-before-strip:** after writing the blob it reads it straight back and confirms every secret matches, and strips `.env` **only** for keys actually captured. If DPAPI is unreliable on a box (blob won't round-trip — a fragile PowerShell console-encoding failure we hit in the field), the plaintext `.env` is **kept** and the app boots every restart (at-rest wrap disabled, logged) — never bricked.
  - **Reliable DPAPI I/O:** plaintext passes through temp UTF8 files, not stdin/stdout (the console codepage could silently empty/mangle the payload).
  - **Freezes on unreadable blob:** if an existing blob can't be decrypted it is never overwritten (would destroy `CONFIG_ENC_KEY` → unrecoverable DB / `STATION_TOKEN`); a transient failure just retries next boot.
  - **JWT self-heal:** a genuinely-lost edge-local JWT secret is regenerated (only forces re-login); `CONFIG_ENC_KEY`/`STATION_TOKEN` are never fabricated (real absence must surface).
- **`EDGE_BIND_DB_HW=on` — DB bound to the machine.** The SQLCipher key folds in the stable SMBIOS UUID (`common/crypto/edge-db-key.ts` + `license/hardware-id.ts`), so a copied `.db`+`.salt` won't open on another box. **Determinism (two real bricking bugs):** `TenantConnectionService.openSqlite` always tries BOTH derivations (hw-folded first when the flag is on) and treats `SQLITE_NOTADB` *and* `SQLITE_CORRUPT` (a wrong key replaying a hot journal) as "try the next key". A legacy `.hwbind` sidecar only orders the attempts and is never written any more: it used to be the sole authority, rewritten on every boot, and a power cut seconds after boot zero-filled it on two stations in 2026-10 (YOYILMA → CORRUPT loop; YOYILMA-MAIN → quarantine + empty DB, twice). The UUID probe retries + has a `wmic` fallback; if the DB may be hw-bound but the UUID is unreadable at boot, the open **refuses to quarantine** (transient → retry next boot) rather than wiping the unsynced window. Regression loop: `backend/test/edge-db-powercut-smoke.ts`; operator runbook: `docs/edge-db-recovery.html`.
- **install.bat** copies the `.env` into `C:\ProgramData\AZS ERP`, **drops any stale `config.dpapi`** (so a fresh `.env` re-provisions cleanly), **icacls-locks** the folder to Administrators + SYSTEM + the operator (removes `Users`), and **shreds** the downloaded plaintext `.env`. It **kills the running app** (`AZS ERP.exe` + `azs-edge.exe`) before the silent NSIS update (a locked exe otherwise leaves the old version in place), and **halts with a clear message** if the `.env` is missing (e.g. the hidden dotfile wasn't extracted).
- **Deterministic keys:** per-station secrets (`CONFIG_ENC_KEY`, `STATION_TOKEN`, JWT) are HKDF-derived from the admin's `CONFIG_ENC_KEY` keyed by `tenant|branch`, so **re-downloading a bundle yields the SAME keys** — a reinstall re-opens the existing encrypted DB and is the canonical recovery for a mis-provisioned station.

Honest limit (matches the DRM "honest model"): these stop file-copy / off-box use / casual
reading, **not** an attacker with admin code-exec on that specific machine.

---

## 5. Sync (edge ↔ cloud)

- Auth by **`STATION_TOKEN`** (per-fillial, reuses `agent_credentials`), not the cookie session; sync routes are `@Public()` + `StationTokenGuard`.
- **`syncId` (UUID) is the cross-DB key.** `BaseEntity` carries both a local bigint `id` (never synced) and `syncId`; joins between edge and cloud use `syncId`. `@SyncOwned('station'|'cloud')` declares direction. Driver-aware PK via `PK_OPTS` (SQLite needs INTEGER PK; avoid the `char` column type — use `varchar`).
- **Intervals** (`sync.config.ts`, env-overridable): push (edge→cloud outbox) **5s**, pull (cloud→edge settings) **30s**, heartbeat **20s**, outbox cleanup hourly.
- **Liveness:** each heartbeat writes the cloud tenant's `sync_station_status` (`lastHeartbeatAt`, `edgeVersion`, `columnsOnline`, `lastSaleAt`). Admin → tenant → **Holat** tab shows per-fillial online/offline (online if `< 60s` since last heartbeat) + last-online, computed DB-side.
- **Error relay (edge → cloud → Telegram).** A winston transport on the edge (`edge-error-transport.ts`, active only when `isEdge` + configured) forwards every `error`-level log over the sync channel to `POST /api/sync/error-report`; the cloud tags it with the station `tenant/fillial` and posts to the admin-owned `client` Telegram topic (`ErrorReportService.reportEdgeError`). The bot token/enable flag live ONLY in azs-erp-admin `app_settings` (read by the cloud) — the edge holds no secret. Both sides throttle. A standalone (no-cloud) monoblock keeps errors in `logs/` only.

---

## 6. DRM-lease (Faza C) — implemented, OFF by default

Software-level licensing ("Netflix-level" honesty: stops casual/unpaid use, not a determined RE).

```
admin (authority)                    cloud (relay)                 edge (enforcer)
ed25519 PRIVATE key                  GET /api/sync/lease           hwFingerprint = sha256(bindSecret+UUID)
tenant_subscriptions.paidUntil  ◄──  relays to admin          ◄──  requests lease (with hw)
POST /internal/sign-lease            returns signed lease          verify(ed25519 PUBLIC) + hw-bind + expiry
  paid → sign JWT(EdDSA):                                          → stores in TerminalState
  {paidUntil, recheckBy=now+grace,                                 → startFilling() GATE (only here)
   hwFingerprint}
  unpaid → 402 (no lease)
```

- Enabled by: admin `LEASE_SIGNING_KEY` + `LEASE_RELAY_SECRET`; cloud `SYNC_ROLE=cloud` + `SYNC_ADMIN_URL` + same relay secret; edge `LICENSE_PUBLIC_KEY` (bundled); **tenant must be PAID**. Turn enforcement on with `LICENSE_ENFORCE=on`.
- The gate is in **`ColumnsBusService.startFilling()` only** — never `sbros`/`stop` (don't strand a mid-fill sale). Lease errors throw stable `license_*` codes the frontend localizes via `translateErrorCode`.
- Admin → tenant → **Litsenziya** tab: per-station binding (station ↔ hwFingerprint), **Qayta bog'lash** (hardware swap) / **Bloklash** (revoke).

---

## 7. Hardware (serial)

- Columns: Techno-UZSG-01 / UZSG-1 pumps behind an STM32 USB dongle (one dongle = one pump = one COM port). The UZSG-1 wire protocol runs INSIDE the dongle (`../azs-erp-firmware`); the edge speaks the edge↔dongle host protocol through `modules/columns/pump/dongle/` (`DonglePumpDriver`). Demo tenants use `pump/sim/` (`SimulatedPumpDriver`). Write-up: [`STM32-COM-DRIVER.md`](STM32-COM-DRIVER.md).
- `ColumnsBusService` keeps a long-lived `IPumpDriver` per active column; DB writes from driver events go through a **per-column FIFO queue** (parallel row updates would race).
- **Adapter-drop self-heal:** a USB↔COM adapter that dies mid-write (Windows error **433 `ERROR_DEVICE_NOT_CONNECTED`**) often never fires a `close` event, so `SerialDriver` treats a **failed write** itself as a disconnect (`notifyClose`) — the driver tears down and the 10s bus reconnect sweep re-opens it, instead of retrying a dead handle forever. Idempotent with a real `close`.

---

## 8. Packaging & delivery

- **Edge app:** `npm run build:exe` (root) → copy to `desktop/src-tauri/resources/azs-edge.exe` → `cargo tauri build` → NSIS installer + `.sig`. Build scripts stage it into `azs-edge-tauri-ready.zip` (committed) + publish an OTA release. Admin serves the zip (`EDGE_TAURI_BUNDLE_ZIP`, cached by mtime so an updated zip needs no admin reload) and injects the per-fillial `.env` + `OQING.txt` per download.
- **One-command release:** `desktop/release-edge.ps1 [-Version x.y.z] [-Push]` bumps the version, builds the exe + Tauri bundle, publishes the OTA release, prunes old releases (keeps current), and stages everything for commit — with `-Push` it also commits (pathspec-scoped to the release files) and pushes, so ONE command ships a release end-to-end. Push → `deploy.yml` resets the VPS + rebuilds, so the admin serves the new bundle + OTA feed automatically (no SSH from the build machine).
- **Versioning:** `desktop/src-tauri/tauri.conf.json` `version` gates BOTH a clean NSIS upgrade (same version = skipped) AND OTA (updater compares versions) — **bump it for every shipped change**. Current: **1.0.12**.
- **OTA (manual, Settings-driven):** installed edges poll `admin.azs-erp.uz/api/edge/update/...` on boot **+ every `OTA_CHECK_MINUTES` (default 15, `.env`-tunable)** **silently** (log only — no dialog ever interrupts a shift). The install runs only when **Settings → "Yangilash"** (`settings.write`) drops the request flag: then the shell **asks the operator** ("Yangi versiya … yangilaysizmi?") and installs on approval; declining ("Keyinroq") backs off **2h** before the next scheduled check. New machines use admin download → `install.bat`.
- **Splash (`desktop/splash`):** staged progress while the backend boots; shows the **app version** (`v1.0.12`) at the bottom (via `getVersion`); on a fast backend crash the Rust watchdog surfaces the real reason to the splash (reads **both** `edge.log`/stdout and `error.log`/stderr — fatal config errors go to stdout), so a bad boot shows *why* instead of an endless spinner.

---

## 9. Data locations (edge, Windows)

| Path | Contents |
|---|---|
| `C:\ProgramData\AZS ERP\` | `.env`, `azs-edge.db` + `.salt`, `config.dpapi`, `logs/` — **persistent, survives reinstall/OTA** |
| `%LOCALAPPDATA%\AZS ERP\` | the installed app (`app.exe`, `azs-edge.exe`, `uninstall.exe`) — replaced on upgrade |
| `%APPDATA%\uz.azs-erp.edge\` | **legacy** — migrated from + no longer used |
