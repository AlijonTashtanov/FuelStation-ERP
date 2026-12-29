# Hybrid Offline — Deploy & Test Runbook (cloud + edge)

> Operational steps to bring the hybrid-offline architecture live on the **original VPS** (azs-erp.uz) + connect one **edge** and test end-to-end. Architecture: `docs/ARCHITECTURE.md`. Build/deploy/install + troubleshooting: `docs/EDGE-DEPLOYMENT.md`.
>
> **Everything is flag-gated, default OFF** → deploying the code is inert until you set `SYNC_ROLE`/`LICENSE_ENFORCE`.

---

## Phase 1 — Inert deploy (prerequisite, brief)

Get the new code running on the VPS with flags OFF — behaves exactly as before + adds the additive hybrid-offline columns/tables to the tenant DBs.

```bash
# on VPS (silkwaylabs)
mysqldump -u root azs_erp_admin > ~/backup-admin-$(date +%F).sql     # backup first (synchronize adds columns)
mysqldump -u root <slug>_azs_erp > ~/backup-<slug>-$(date +%F).sql

cd ~/azs-erp && git fetch && git checkout <branch> && git pull
npm ci && npm run build && pm2 reload azs-erp

cd ~/azs-erp-admin && git pull && npm ci && npm run build && pm2 reload azs-admin
```
**Verify (still inert):** `pm2 logs azs-erp --lines 30` (clean boot), login to the existing tenant works.
> `.env` unchanged → `SYNC_ROLE` unset → off. No behaviour change.

---

## Phase 2 — Enable sync + license

### 2A. Lease keypair (one-time, node only — no ts-node needed)
```bash
node -e "const c=require('crypto');const{publicKey:pub,privateKey:prv}=c.generateKeyPairSync('ed25519');console.log('=== PRIVATE (admin LEASE_SIGNING_KEY) ===');console.log(prv.export({type:'pkcs8',format:'pem'}));console.log('=== PUBLIC (edge LICENSE_PUBLIC_KEY) ===');console.log(pub.export({type:'spki',format:'pem'}))"
```
- PRIVATE → admin `LEASE_SIGNING_KEY`
- PUBLIC → edge `LICENSE_PUBLIC_KEY`

### 2B. Admin (lease authority) — `.env` + reload
```env
LEASE_SIGNING_KEY=<PRIVATE PEM>
LEASE_RELAY_SECRET=<openssl rand -base64 32>
LEASE_GRACE_DAYS=3
TENANT_HOST_SUFFIX=azs-erp.uz
# optional (C-4 module encryption): LEASE_CONTENT_KEY=<base64 32-byte>
```
```bash
pm2 reload azs-admin
```
- `leases` table is auto-created (synchronize).
- **Mark the test tenant PAID:** admin → tenant → Billing → record a payment so `tenant_subscriptions.paidUntil` is in the future. Otherwise the lease is refused (`unpaid`).

### 2C. Cloud (terminal) — sync role + relay — `.env` + reload
```env
SYNC_ROLE=cloud                       # was off
SYNC_ADMIN_URL=https://admin.azs-erp.uz
LEASE_RELAY_SECRET=<same as admin>
# MULTI_TENANT=true already
```
```bash
pm2 reload azs-erp
```
- Activates `/api/sync/ingest|pull|pull-settings|lease|heartbeat`. No effect on the existing tenant until an edge pushes.

### 2D. Station token (per fillial) — from admin
- Admin → tenant → fillial → **"Agent kaliti"** (generate). That secret = the edge's `STATION_TOKEN` (the StationTokenGuard reuses `agent_credentials` via `stationSecretFor`).

### 2E. Edge (laptop) — `.env` + run
```env
SYNC_ROLE=edge
MULTI_TENANT=false
DB_DRIVER=sqlcipher
DB_FILE=edge.db
SYNC_CLOUD_URL=https://<tenant-slug>.azs-erp.uz
SYNC_TENANT_CODE=<tenant-slug>
SYNC_FILLIAL_CODE=AZS-1
STATION_TOKEN=<agent_credentials secret>
CONFIG_ENC_KEY=<SQLCipher DB key>
LICENSE_PUBLIC_KEY=<PUBLIC PEM>
LICENSE_ENFORCE=off                   # on after lease verified
JWT_ACCESS_SECRET=<rand>
JWT_REFRESH_SECRET=<rand>
PORT=3002
```
```bash
# Quick Phase-2 TEST only (raw run with the env above — no install needed).
# REAL deployment is the Tauri bundle → install.bat: docs/EDGE-DEPLOYMENT.md.
cd azs-erp/backend && node dist/main.js
```

### 2F. Test the full flow
1. **Edge boot** → local encrypted DB created + seeded. `curl -I http://localhost:3002/api` → 401.
2. **Heartbeat** → cloud `sync_station_status` (admin oversight shows online).
3. **Offline fill/sale** on edge → `sync_outbox` row.
4. **Push** → cloud. Verify in the cloud tenant DB:
   ```sql
   SELECT id, syncId, fillialId, soldAt FROM sales ORDER BY id DESC LIMIT 5;
   ```
   Edge sale appears with its `syncId` (cloud `fillialId` remapped).
5. **Lease** → edge refresh → cloud relay → admin signs (tenant paid) → edge stores it.
   - Edge log: `lease refreshed → valid`.
   - Admin **Litsenziya tab**: a bound row (station ↔ hwFingerprint) appears.
6. **Enforce** → edge `.env` `LICENSE_ENFORCE=on` → reload → fill gate active (valid lease → allowed; expired → blocked).

### Verification checkpoints
| Step | Check |
|---|---|
| Sync push | cloud tenant DB has `sales.syncId` |
| Heartbeat | `sync_station_status.lastHeartbeatAt` fresh |
| Lease | admin Litsenziya tab bound row + edge `valid` |
| Enforce | `LICENSE_ENFORCE=on` → valid lease allows fill |
| Ownership | different hwFingerprint → admin `hw_bound_other` → refused |

---

## Phase 3 — Edge desktop + per-fillial bundle — ✅ DONE

Implemented: **Tauri app** (.env-driven, tray + autostart + watchdog + OTA auto-update) +
admin **per-fillial bundle generator** (`edge-bundle.ts`, `kind=service|tauri`) + `install.bat`
that injects the branch `.env`. Operator: admin → "Edge ilova" → download → install.bat.
Full build/deploy/install guide: **`docs/EDGE-DEPLOYMENT.md`**.

---

## Phase 4 — Fleet rollout + agent decommission (later)

1. Bring monoblocks back, migrate them to edge ONE BY ONE (install the edge bundle, `SYNC_ROLE=edge`). Reversible per-monoblock (the agent stays until final decommission).
2. After each edge is proven: `LICENSE_ENFORCE=on`.
3. Once the whole fleet is on edge → remove the agent receiver from azs-erp (`modules/agent-bridge/`, `remote-serial-driver.ts`, the `remote` branch in `columns-bus.service.ts`) in a separate release. The agent program lives in `../azs-agent` (distributed zip in `../azs-erp-admin/assets/`).

---

## Notes / gotchas
- **Lease keygen on the VPS** uses the node one-liner above (ts-node may be absent).
- **Edge runs LOCALLY** on the monoblock (offline-first): local encrypted DB + local COM. It syncs to cloud when online. SYNC_ROLE=edge requires `MULTI_TENANT=false`.
- **Revoke is not instant** — a station with a valid lease keeps running until its recheckBy (≤3 days grace).
- **Trial tenants (no payment) get NO lease** — set `paidUntil` first.
- **Agent serial fix** (`../azs-agent`, port handle release + reopen retry) is prepared but UNTESTED on hardware — validate on one monoblock before fleet. Quick ops mitigation now: `nssm set AzsAgent AppExit Default Restart` + disable USB selective suspend. Double-click tools: `azs-agent/tools/restart-agent.bat` + `install-watchdog.bat`.
- **Local re-verification of the code** needs `npm install` first (devDeps ts-node/typescript may be absent from node_modules).
