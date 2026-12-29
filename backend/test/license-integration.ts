// @ts-nocheck
/* eslint-disable no-console */
/**
 * Local integration test for Faza C-1 (license enforcement core).
 *
 * Generates a dev ed25519 keypair, signs leases, and drives the REAL
 * LicenseService against REAL local MySQL (throwaway DB) to verify the gate:
 * valid / expired / hw_mismatch / rollback / none / bad_sig, plus the
 * LICENSE_ENFORCE=off inert path.
 *
 * Run:  npx ts-node --transpile-only test/license-integration.ts
 * (needs Docker MySQL on 127.0.0.1:3306; uses throwaway DB azs_erp_synctest_lic)
 */
import 'reflect-metadata';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';
import { generateKeyPairSync } from 'crypto';

dotenv.config();

import { LicenseService } from '../src/modules/license/license.service';
import { LicenseRefreshService } from '../src/modules/license/license-refresh.service';
import { SyncServerService } from '../src/modules/sync/sync-server.service';
import { TerminalState } from '../src/modules/fillials/terminal-state.entity';
import { signLeaseJwt } from '../src/common/license/lease.crypto';
import { loadEncryptedModule, canUnlockModule } from '../src/common/license/module-loader';
import { __setHardwareFingerprintForTest } from '../src/common/license/hardware-id';
import { createCipheriv, randomBytes } from 'crypto';

/** The build-step encryptor left the app with the in-process protocol (839f3e2); the
 *  decrypt side + the lease-keyed gate stayed, so the test keeps its own writer of the
 *  same "menc1:<iv>:<ct>:<tag>" AES-256-GCM blob (module-loader.ts header). */
function encryptModuleSource(source: string, contentKeyB64: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(contentKeyB64, 'base64'), iv);
  const ct = Buffer.concat([c.update(source, 'utf8'), c.final()]);
  return `menc1:${iv.toString('base64')}:${ct.toString('base64')}:${c.getAuthTag().toString('base64')}`;
}
import { writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const DBNAME = 'azs_erp_synctest_lic';
const ENTITIES = [path.join(__dirname, '..', 'src', '**', '*.entity.{ts,js}')];
const DB = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  username: process.env.DB_USERNAME || 'root',
  password: process.env.DB_PASSWORD || '',
};

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}  ${detail}`); }
}
function section(t: string) { console.log(`\n── ${t} ──`); }

const HW = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // 64-hex (≥16)
const DAY = 24 * 60 * 60 * 1000;

async function main() {
  // Stable fake fingerprint so we don't probe real hardware.
  __setHardwareFingerprintForTest(HW);

  // dev keypair: privateKey signs leases (stands in for azs-erp-admin),
  // publicKey is what the edge verifies with.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const otherPair = generateKeyPairSync('ed25519'); // for bad-signature test
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const admin = new DataSource({
    type: 'mysql', host: DB.host, port: DB.port, username: DB.username, password: DB.password,
    database: 'mysql', logging: ['error'],
  });
  await admin.initialize();
  await admin.query(`DROP DATABASE IF EXISTS \`${DBNAME}\``);
  await admin.query(`CREATE DATABASE \`${DBNAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.destroy();

  const ds = await new DataSource({
    type: 'mysql', host: DB.host, port: DB.port, username: DB.username, password: DB.password,
    database: DBNAME, charset: 'utf8mb4_unicode_ci', synchronize: true, entities: ENTITIES, logging: ['error'],
  }).initialize();

  const conn: any = { getSync: () => ds, fallbackDb: DBNAME };
  const cfg = (over: Record<string, any> = {}): any => ({
    get: (k: string) => ({ LICENSE_ENFORCE: 'on', LICENSE_PUBLIC_KEY: pubPem, ...over }[k]),
  });
  const tsRepo = ds.getRepository(TerminalState);

  async function setState(patch: Record<string, any>) {
    await tsRepo.delete({ id: 1 });
    await tsRepo.save(tsRepo.create({ id: 1, leaseJwt: null, lastSeenAt: null, leaseExpiresAt: null, ...patch }));
  }
  function lease(over: Record<string, any> = {}, key = privateKey) {
    const now = Date.now();
    return signLeaseJwt({
      tenantSlug: 'demo', fillialCode: 'AZS-1', hwFingerprint: HW,
      paidUntil: new Date(now + 30 * DAY).toISOString(),
      recheckBy: new Date(now + 7 * DAY).toISOString(),
      issuedAt: new Date(now).toISOString(),
      leaseVersion: 1, ...over,
    } as any, key);
  }

  const svc = new LicenseService(cfg(), conn);

  // =========================================================================
  section('1. Lease status codes');
  await setState({ leaseJwt: lease() });
  ok('valid lease → valid', (await svc.getStatus()).code === 'valid');

  await setState({ leaseJwt: lease({ recheckBy: new Date(Date.now() - DAY).toISOString() }) });
  ok('past recheckBy → expired', (await svc.getStatus()).code === 'expired');

  await setState({ leaseJwt: lease({ paidUntil: new Date(Date.now() - DAY).toISOString() }) });
  ok('past paidUntil → expired (min of two)', (await svc.getStatus()).code === 'expired');

  await setState({ leaseJwt: lease({ hwFingerprint: 'OTHER-MACHINE' }) });
  ok('different hwFingerprint → hw_mismatch', (await svc.getStatus()).code === 'hw_mismatch');

  await setState({ leaseJwt: lease(), lastSeenAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });
  ok('clock wound back (lastSeenAt in future) → rollback', (await svc.getStatus()).code === 'rollback');

  await setState({ leaseJwt: null });
  ok('no lease → none', (await svc.getStatus()).code === 'none');

  await setState({ leaseJwt: lease({}, otherPair.privateKey) });
  ok('wrong signer → bad_sig', (await svc.getStatus()).code === 'bad_sig');

  // =========================================================================
  section('2. Enforcement gate (assertCanFill)');
  await setState({ leaseJwt: lease() });
  let threw = false;
  try { await svc.assertCanFill(); } catch { threw = true; }
  ok('valid lease → fill allowed (no throw)', !threw);

  await setState({ leaseJwt: lease({ recheckBy: new Date(Date.now() - DAY).toISOString() }) });
  threw = false;
  try { await svc.assertCanFill(); } catch { threw = true; }
  ok('expired lease → fill BLOCKED (throws)', threw);

  // enforcement OFF → inert even with an invalid lease
  const svcOff = new LicenseService(cfg({ LICENSE_ENFORCE: 'off' }), conn);
  await setState({ leaseJwt: null });
  threw = false;
  try { await svcOff.assertCanFill(); } catch { threw = true; }
  ok('LICENSE_ENFORCE=off → fill allowed despite no lease (inert)', !threw);

  // =========================================================================
  section('3. saveLease + anti-rollback monotonic clock');
  await setState({ leaseJwt: null });
  const st = await svc.saveLease(lease());
  ok('saveLease stores + returns valid', st.code === 'valid');
  const row = await tsRepo.findOne({ where: { id: 1 } });
  ok('lease persisted to TerminalState', !!row?.leaseJwt && !!row?.leaseExpiresAt);
  ok('lastSeenAt advanced by getStatus', !!row?.lastSeenAt);

  // =========================================================================
  section('4. Cloud relay (SyncServerService.fetchLease → admin)');
  const principal = { tenantCode: 'demo', tenantDb: DBNAME, fillialCode: 'AZS-1', fillialId: '1' };
  const serverCfg: any = { get: (k: string) => ({ SYNC_ADMIN_URL: 'http://admin.local', LEASE_RELAY_SECRET: 'relaysecret' }[k]) };
  const server = new SyncServerService(conn, serverCfg);

  // Stub fetch as the admin /api/internal/sign-lease endpoint.
  let adminMode: 'paid' | 'unpaid' | 'down' | 'revoked' = 'paid';
  (globalThis as any).fetch = async (url: string, init?: any) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/api/internal/sign-lease')) {
      if (adminMode === 'down') throw new Error('ECONNREFUSED');
      const body = JSON.parse(init.body);
      ok('admin received correct hw', body.hwFingerprint === HW);
      if (adminMode === 'unpaid' || adminMode === 'revoked')
        return { ok: false, status: 402, json: async () => ({ ok: false, reason: adminMode }) };
      const jwt = lease({ hwFingerprint: body.hwFingerprint });
      return { ok: true, status: 200, json: async () => ({ ok: true, lease: jwt }) };
    }
    // Cloud GET /api/sync/lease (for section 5) — relay to the same admin stub.
    if (u.pathname.endsWith('/api/sync/lease')) {
      const r = await server.fetchLease(principal as any, u.searchParams.get('hw') || '');
      return { ok: true, status: 200, json: async () => r };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  adminMode = 'paid';
  let lr = await server.fetchLease(principal as any, HW);
  ok('paid tenant → relay returns lease', lr.ok && !!lr.lease);

  adminMode = 'unpaid';
  lr = await server.fetchLease(principal as any, HW);
  ok('unpaid tenant → relay returns reason (not lease)', !lr.ok && lr.reason === 'unpaid');

  adminMode = 'down';
  lr = await server.fetchLease(principal as any, HW);
  ok('admin unreachable → admin_unreachable', !lr.ok && lr.reason === 'admin_unreachable');

  // =========================================================================
  section('5. Edge refresh (LicenseRefreshService → cloud → save → enforce)');
  const refreshCfg: any = {
    get: (k: string) => ({
      SYNC_CLOUD_URL: 'http://cloud.local', STATION_TOKEN: 't', SYNC_TENANT_CODE: 'demo', SYNC_FILLIAL_CODE: 'AZS-1',
    }[k]),
  };
  const refresh = new LicenseRefreshService(refreshCfg, svc);

  adminMode = 'paid';
  await setState({ leaseJwt: null });
  await (refresh as any).refresh();
  ok('edge pulled + stored a valid lease', (await svc.getStatus()).code === 'valid');
  threw = false;
  try { await svc.assertCanFill(); } catch { threw = true; }
  ok('fill allowed after refresh', !threw);

  // Unpaid: refresh keeps prior lease, does not crash.
  adminMode = 'unpaid';
  await (refresh as any).refresh();
  ok('unpaid refresh keeps prior lease (still valid)', (await svc.getStatus()).code === 'valid');

  // =========================================================================
  section('6. C-4: encrypted protocol module (RAM decrypt + lease-keyed gate)');
  const contentKey = randomBytes(32).toString('base64');
  const wrongKey = randomBytes(32).toString('base64');
  const sampleSrc = 'module.exports.encode = (a, b) => a + b; module.exports.MAGIC = 42;';
  const encPath = join(tmpdir(), `azs-protocol-${Date.now()}.js.enc`);
  writeFileSync(encPath, encryptModuleSource(sampleSrc, contentKey), 'utf8');

  const loaded = loadEncryptedModule(encPath, contentKey);
  ok('encrypted module loads in RAM', loaded.MAGIC === 42 && loaded.encode(2, 3) === 5);
  ok('canUnlockModule true with right key', canUnlockModule(encPath, contentKey));
  ok('canUnlockModule false with wrong key', !canUnlockModule(encPath, wrongKey));
  let decThrew = false;
  try { loadEncryptedModule(encPath + 'x', wrongKey); } catch { decThrew = true; }
  ok('wrong key / missing file → throws', decThrew);

  // Gate: LICENSE_ENCRYPT_MODULE on → fill needs a lease whose contentKey unlocks the module.
  const svcEnc = new LicenseService(
    cfg({ LICENSE_ENCRYPT_MODULE: 'on', LICENSE_MODULE_ENC_PATH: encPath }),
    conn,
  );
  await setState({ leaseJwt: lease({ contentKey }) });
  threw = false;
  try { await svcEnc.assertCanFill(); } catch { threw = true; }
  ok('valid lease w/ correct contentKey → fill allowed', !threw);

  await setState({ leaseJwt: lease({ contentKey: wrongKey }) });
  threw = false;
  try { await svcEnc.assertCanFill(); } catch { threw = true; }
  ok('lease with wrong contentKey → fill BLOCKED', threw);

  await setState({ leaseJwt: lease() }); // no contentKey
  threw = false;
  try { await svcEnc.assertCanFill(); } catch { threw = true; }
  ok('lease without contentKey → fill BLOCKED', threw);

  // =========================================================================
  section('7. Security fixes — M5 online hard-revoke + H1 per-install bindSecret');

  // M5: while ONLINE the authority returns "revoked" → edge drops the stored
  // lease immediately (hard-stop) instead of riding out the offline grace.
  adminMode = 'paid';
  await setState({ leaseJwt: null });
  await (refresh as any).refresh();
  ok('precondition: refresh got a valid lease', (await svc.getStatus()).code === 'valid');
  adminMode = 'revoked';
  await (refresh as any).refresh();
  ok('revoked online → lease cleared (hard-stop, code none)', (await svc.getStatus()).code === 'none');
  // unpaid must NOT hard-clear (payment may be in transit; grace covers it).
  await setState({ leaseJwt: lease() });
  adminMode = 'unpaid';
  await (refresh as any).refresh();
  ok('unpaid online → lease KEPT (grace, still valid)', (await svc.getStatus()).code === 'valid');

  // H1: bindSecret is generated once, persisted, and yields a stable fingerprint
  // (probe real derivation by dropping the test override).
  __setHardwareFingerprintForTest(null);
  await setState({ leaseJwt: null, bindSecret: null });
  const fpA = await svc.getFingerprint();
  const bsRow = await tsRepo.findOne({ where: { id: 1 } });
  ok('bindSecret generated + persisted (≥32 hex)', !!bsRow?.bindSecret && /^[0-9a-f]{32,}$/.test(bsRow!.bindSecret!));
  const fpB = await svc.getFingerprint();
  ok('fingerprint stable across calls (sha256 hex)', fpA === fpB && /^[0-9a-f]{64}$/.test(fpA));
  // A different install (new bindSecret) → different fingerprint (no public-ID spoof).
  await setState({ leaseJwt: null, bindSecret: null });
  const fpC = await svc.getFingerprint();
  ok('new install (new bindSecret) → different fingerprint', fpC !== fpA);
  __setHardwareFingerprintForTest(HW); // restore

  await ds.destroy();
  console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('\nFATAL:', e); process.exit(1); });
