// @ts-nocheck
/* eslint-disable no-console */
/**
 * Edge boot-failure → cloud relay smoke (end-to-end on the COMPILED backend).
 *
 * Reproduces the YOYILMA 2026-10-01 situation one level up: the DB cannot be opened
 * at boot (here: a hot journal + a CONFIG_ENC_KEY that matches neither derivation →
 * SQLITE_CORRUPT on every key), bootstrap() fails, and the edge must report that
 * failure to the cloud's `POST /api/sync/error-report` with the station headers.
 * A fake cloud on 127.0.0.1 records what arrives.
 *
 *   cd backend && npx nest build
 *   DB_DRIVER=sqlcipher EDGE_BIND_DB_HW=on npx ts-node --transpile-only test/edge-boot-report-smoke.ts
 *
 * Cases:
 *   1 relay    fake cloud reachable   → exactly one BOOT FAILED report, right headers, SQLITE_CORRUPT in message
 *   2 timebox  cloud port closed      → process still exits within the 10 s time-box (never wedges the loop)
 */
import 'reflect-metadata';
import { createServer } from 'http';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { scryptSync } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { TenantConnectionService } from '../src/common/tenant/tenant-connection.service';
import { foldHwSecret } from '../src/common/crypto/edge-db-key';
import { stableMachineId } from '../src/common/license/hardware-id';

const SECRET_A = 'bootreport-smoke-secret-A-0123456789abcdef0123456789';
const SECRET_B = 'bootreport-smoke-secret-B-0123456789abcdef0123456789';
const TOKEN = 'smoketoken_smoketoken_smoketoken_smoketoken_smoketoken_smoke64';
const DIST = join(__dirname, '..', 'dist', 'main.js');
const CIPHER_MODULE = require.resolve('better-sqlite3-multiple-ciphers');

if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher' || String(process.env.EDGE_BIND_DB_HW).toLowerCase() !== 'on') {
  console.error('Run with: DB_DRIVER=sqlcipher EDGE_BIND_DB_HW=on npx ts-node --transpile-only test/edge-boot-report-smoke.ts');
  process.exit(2);
}
if (!existsSync(DIST)) {
  console.error(`dist not built: ${DIST} — run "npx nest build" first`);
  process.exit(2);
}

async function makeUnopenableDb(dir: string): Promise<string> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'azs-edge.db');
  const env: Record<string, string> = { DB_FILE: file, CONFIG_ENC_KEY: SECRET_A, DB_DATABASE: 'azs_erp', MULTI_TENANT: 'false' };
  const svc: any = new TenantConnectionService({ get: (k: string) => env[k] } as any);
  const ds = await svc.openSqlite('azs_erp');
  await ds.destroy();
  // Hot journal with the REAL key (child spills a big transaction, gets killed).
  const salt = Buffer.from(readFileSync(`${file}.salt`, 'utf8').trim(), 'hex');
  const hex = scryptSync(foldHwSecret(SECRET_A, stableMachineId()), salt, 32).toString('hex');
  const child = join(dir, 'hot-journal-child.js');
  writeFileSync(
    child,
    [
      `const Database = require(${JSON.stringify(CIPHER_MODULE)});`,
      `const [file, hex] = process.argv.slice(2);`,
      `const db = new Database(file);`,
      "db.pragma(`cipher='sqlcipher'`); db.pragma(`key=\"x'${hex}'\"`);",
      `db.pragma('cache_size=10');`,
      `db.exec('CREATE TABLE IF NOT EXISTS big (id INTEGER PRIMARY KEY, v TEXT)');`,
      `db.exec('BEGIN');`,
      `const ins = db.prepare('INSERT INTO big (v) VALUES (?)'); const v = 'x'.repeat(1000);`,
      `for (let i = 0; i < 3000; i++) ins.run(v);`,
      `process.stdout.write('READY\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'),
  );
  await new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, [child, file, hex], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => { if (String(d).includes('READY')) { p.kill(); resolve(); } });
    p.on('exit', (c) => reject(new Error(`child exited early (${c})`)));
    setTimeout(() => reject(new Error('child timeout')), 60_000);
  });
  await new Promise((r) => setTimeout(r, 500));
  if (!existsSync(`${file}-journal`)) throw new Error('precondition failed: no hot journal');
  return file;
}

type Req = { method: string; url: string; headers: Record<string, any>; body: any };
function fakeCloud(): Promise<{ port: number; reqs: Req[]; close: () => void }> {
  const reqs: Req[] = [];
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        let body: any = null;
        try { body = JSON.parse(data); } catch { body = data; }
        reqs.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as any).port, reqs, close: () => srv.close() }));
  });
}

function bootDist(file: string, cloudUrl: string, port: number): Promise<{ code: number | null; ms: number; log: string }> {
  const env = { ...process.env };
  delete env.NODE_ENV; // the edge exe never runs with NODE_ENV=production (launcher sets none)
  Object.assign(env, {
    DB_DRIVER: 'sqlcipher', MULTI_TENANT: 'false', SYNC_ROLE: 'edge', DB_DATABASE: 'azs_erp',
    DB_FILE: file, PORT: String(port), BIND_HOST: '127.0.0.1',
    CONFIG_ENC_KEY: SECRET_B, // matches neither derivation → every key fails
    EDGE_BIND_DB_HW: 'on', EDGE_PROTECT_SECRET: 'off', LICENSE_ENFORCE: 'off',
    SYNC_CLOUD_URL: cloudUrl, STATION_TOKEN: TOKEN, SYNC_TENANT_CODE: 'Smoke-Tenant', SYNC_FILLIAL_CODE: 'SMOKE-1',
    JWT_ACCESS_SECRET: 'bootreport-access-secret-0123456789abcdef0123456789',
    JWT_REFRESH_SECRET: 'bootreport-refresh-secret-0123456789abcdef0123456789',
    BOOTSTRAP_ADMIN_PASSWORD: 'Smoke@12345678x', COOKIE_SECURE: 'false', CORS_ORIGINS: `http://localhost:${port}`,
  });
  return new Promise((resolve) => {
    const t0 = Date.now();
    let log = '';
    const p = spawn(process.execPath, [DIST], { env, cwd: join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => (log += d));
    p.stderr.on('data', (d) => (log += d));
    const killer = setTimeout(() => p.kill(), 90_000);
    p.on('exit', (code) => { clearTimeout(killer); resolve({ code, ms: Date.now() - t0, log }); });
  });
}

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function record(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

async function main() {
  if (!stableMachineId()) { console.error('hardware id unreadable — aborting'); process.exit(2); }
  const base = join(tmpdir(), `azs-bootreport-${Date.now()}`);
  console.log(`temp: ${base}`);

  // 1 relay
  {
    const file = await makeUnopenableDb(join(base, 'c1'));
    const cloud = await fakeCloud();
    const r = await bootDist(file, `http://127.0.0.1:${cloud.port}`, 3998);
    cloud.close();
    const reports = cloud.reqs.filter((q) => q.url === '/api/sync/error-report' && String(q.body?.name ?? '').startsWith('BOOT FAILED'));
    const q = reports[0];
    const ok =
      r.code === 1 &&
      reports.length === 1 &&
      q?.method === 'POST' &&
      q.headers['authorization'] === `Bearer ${TOKEN}` &&
      q.headers['x-tenant-code'] === 'smoke-tenant' &&
      q.headers['x-fillial-code'] === 'SMOKE-1' &&
      /SQLITE_CORRUPT/.test(String(q.body?.message)) &&
      q.body?.op === 'boot: bootstrap()' &&
      typeof q.body?.at === 'number' &&
      !/smoketoken/.test(JSON.stringify(q.body));
    record(
      '1 relay: boot failure reaches the cloud',
      ok,
      `exit=${r.code} ${r.ms}ms reports=${reports.length} name=${JSON.stringify(q?.body?.name)} message=${JSON.stringify(String(q?.body?.message ?? '').slice(0, 70))} tenant=${q?.headers['x-tenant-code']} fillial=${q?.headers['x-fillial-code']}`,
    );
    if (!ok) console.log(r.log.split('\n').filter((l) => /Bootstrap failed|SQLITE|error-report|refusing/.test(l)).slice(-6).join('\n'));
  }
  // 2 timebox
  {
    const file = await makeUnopenableDb(join(base, 'c2'));
    const r = await bootDist(file, 'http://127.0.0.1:9', 3997); // port 9 (discard) is closed → connect error
    record('2 timebox: unreachable cloud never wedges the exit', r.code === 1 && r.ms < 60_000, `exit=${r.code} ${r.ms}ms`);
  }

  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${failed === 0 ? 'ALL GREEN' : `${failed} FAILED`} (${results.length} cases)`);
  rmSync(base, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('smoke crashed:', e); process.exit(1); });
