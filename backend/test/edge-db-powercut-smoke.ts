// @ts-nocheck
/* eslint-disable no-console */
/**
 * Edge DB power-cut smoke: drives the REAL TenantConnectionService.openSqlite()
 * (real SQLCipher driver, temp dir) through the states a power flicker leaves
 * behind on a monoblock, and asserts the SAME database comes back every time.
 *
 *   cd backend
 *   DB_DRIVER=sqlcipher EDGE_BIND_DB_HW=on npx ts-node --transpile-only test/edge-db-powercut-smoke.ts
 *
 * Cases (each in its own fresh temp dir):
 *   1 healthy        marker intact                      → opens, canary present
 *   2 zeroed-nojrnl  marker = 0x00, no hot journal      → MUST open the same DB (never quarantine)
 *   3 zeroed-journal marker = 0x00 + hot journal        → MUST open (journal rolls back)
 *   4 no-marker      marker deleted                     → opens (legacy both-keys path)
 *   5 lost-key       different CONFIG_ENC_KEY, no jrnl  → quarantine + fresh DB (policy unchanged)
 *   6 upgrade        DB created by the PREVIOUS code    → opens with the current code
 *     (first run creates the fixture under POWERCUT_FIXTURE_DIR and reports SKIP;
 *      rerun after the code change to verify the upgrade path)
 *
 * Hot journal: a child process opens the DB with the real key, starts a big
 * transaction with a tiny page cache (forces a cache spill = journal synced +
 * DB pages written) and is killed mid-transaction. Exactly the on-disk state
 * YOYILMA had on 2026-10-01 (journal + marker 0x00 → SQLITE_CORRUPT loop).
 */
import 'reflect-metadata';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { scryptSync } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { TenantConnectionService } from '../src/common/tenant/tenant-connection.service';
import { foldHwSecret } from '../src/common/crypto/edge-db-key';
import { stableMachineId } from '../src/common/license/hardware-id';

const SECRET = 'powercut-smoke-secret-0123456789abcdef0123456789';
const DB = 'azs_erp';
const CIPHER_MODULE = require.resolve('better-sqlite3-multiple-ciphers');
const FIXTURE_DIR = process.env.POWERCUT_FIXTURE_DIR || join(tmpdir(), 'azs-powercut-fixture');

if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher' || String(process.env.EDGE_BIND_DB_HW).toLowerCase() !== 'on') {
  console.error('Run with: DB_DRIVER=sqlcipher EDGE_BIND_DB_HW=on npx ts-node --transpile-only test/edge-db-powercut-smoke.ts');
  process.exit(2);
}

type Ctx = { dir: string; file: string; salt: string; marker: string; journal: string };

function ctx(dir: string): Ctx {
  const file = join(dir, 'azs-edge.db');
  return { dir, file, salt: `${file}.salt`, marker: `${file}.hwbind`, journal: `${file}-journal` };
}
function service(file: string, secret = SECRET): any {
  const env: Record<string, string> = { DB_FILE: file, CONFIG_ENC_KEY: secret, DB_DATABASE: DB, MULTI_TENANT: 'false' };
  return new TenantConnectionService({ get: (k: string) => env[k] } as any);
}
async function open(c: Ctx, secret = SECRET) {
  return service(c.file, secret).openSqlite(DB);
}
function corruptFiles(c: Ctx): string[] {
  return readdirSync(c.dir).filter((n) => n.includes('.corrupt-'));
}
async function canary(ds: any): Promise<string | null> {
  const rows = await ds.query(`SELECT v FROM powercut_canary WHERE id = 1`).catch(() => []);
  return rows?.[0]?.v ?? null;
}
/** Fresh DB with schema + a canary row + whatever marker the code writes. */
async function setup(dir: string): Promise<Ctx> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const c = ctx(dir);
  const ds = await open(c);
  await ds.query(`CREATE TABLE IF NOT EXISTS powercut_canary (id INTEGER PRIMARY KEY, v TEXT)`);
  await ds.query(`INSERT OR REPLACE INTO powercut_canary (id, v) VALUES (1, 'alive')`);
  await ds.destroy();
  return c;
}
/** Same raw key derivation as openSqlite. setup() creates the DB with the hardware
 *  id readable (asserted in main), so the DB is hw-folded regardless of whether the
 *  code wrote a marker (old code did, new code does not). */
function rawKeyHex(c: Ctx): string {
  const salt = Buffer.from(readFileSync(c.salt, 'utf8').trim(), 'hex');
  return scryptSync(foldHwSecret(SECRET, stableMachineId()), salt, 32).toString('hex');
}
function markerText(c: Ctx): string {
  return existsSync(c.marker) ? JSON.stringify(readFileSync(c.marker, 'utf8')) : '(none)';
}
/** Leave a HOT journal: child opens with the real key, spills a big transaction, gets killed. */
async function leaveHotJournal(c: Ctx): Promise<void> {
  const child = join(c.dir, 'hot-journal-child.js');
  writeFileSync(
    child,
    [
      `const Database = require(${JSON.stringify(CIPHER_MODULE)});`,
      `const [file, hex] = process.argv.slice(2);`,
      `const db = new Database(file);`,
      "db.pragma(`cipher='sqlcipher'`); db.pragma(`key=\"x'${hex}'\"`);",
      `db.pragma('cache_size=10');`,
      `db.exec('CREATE TABLE IF NOT EXISTS powercut_big (id INTEGER PRIMARY KEY, v TEXT)');`,
      `db.exec('BEGIN');`,
      `const ins = db.prepare('INSERT INTO powercut_big (v) VALUES (?)'); const v = 'x'.repeat(1000);`,
      `for (let i = 0; i < 3000; i++) ins.run(v);`,
      `process.stdout.write('READY\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'),
  );
  await new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, [child, c.file, rawKeyHex(c)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.stdout.on('data', (d) => {
      if (String(d).includes('READY')) {
        p.kill(); // TerminateProcess on Windows: no cleanup, journal stays hot
        resolve();
      }
    });
    p.on('exit', (code) => reject(new Error(`child exited early (${code}): ${err}`)));
    setTimeout(() => reject(new Error('child timeout')), 60_000);
  });
  await new Promise((r) => setTimeout(r, 500));
  if (!existsSync(c.journal)) throw new Error('precondition failed: no hot journal left behind');
}

const results: Array<{ name: string; ok: boolean | 'skip'; detail: string }> = [];
function record(name: string, ok: boolean | 'skip', detail: string) {
  results.push({ name, ok, detail });
  console.log(`${ok === 'skip' ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}
async function expectSameDb(name: string, c: Ctx, after: () => Promise<any>) {
  try {
    const ds = await after();
    const v = await canary(ds);
    await ds.destroy();
    const q = corruptFiles(c);
    const ok = v === 'alive' && q.length === 0 && !existsSync(c.journal);
    record(name, ok, `canary=${v} corrupt=[${q.join(',')}] journal=${existsSync(c.journal)}`);
  } catch (e: any) {
    record(name, false, `threw ${e?.code ?? ''} ${e?.message ?? e}`.slice(0, 160));
  }
}

async function main() {
  const hw = stableMachineId();
  if (!hw) {
    console.error('hardware id unreadable on this machine — the fold/plain keys would coincide; aborting');
    process.exit(2);
  }
  const base = join(tmpdir(), `azs-powercut-${Date.now()}`);
  console.log(`temp: ${base}`);

  // 1 healthy
  {
    const c = await setup(join(base, 'c1'));
    await expectSameDb(`1 healthy (marker=${markerText(c)})`, c, () => open(c));
  }
  // 2 zeroed marker, no journal (YOYILMA-MAIN 04.10 / 08.10: today → quarantine + empty DB)
  {
    const c = await setup(join(base, 'c2'));
    writeFileSync(c.marker, Buffer.from([0]));
    await expectSameDb('2 zeroed marker, no journal', c, () => open(c));
  }
  // 3 zeroed marker + hot journal (YOYILMA 01.10: today → SQLITE_CORRUPT loop)
  {
    const c = await setup(join(base, 'c3'));
    await leaveHotJournal(c);
    writeFileSync(c.marker, Buffer.from([0]));
    await expectSameDb('3 zeroed marker + hot journal', c, () => open(c));
  }
  // 4 marker missing
  {
    const c = await setup(join(base, 'c4'));
    rmSync(c.marker, { force: true });
    await expectSameDb('4 marker missing', c, () => open(c));
  }
  // 5 lost key: policy unchanged → quarantine + fresh DB (must NOT crash, must NOT corrupt the old file)
  {
    const c = await setup(join(base, 'c5'));
    try {
      const ds = await open(c, 'a-completely-different-secret-0123456789abcdef');
      const v = await canary(ds);
      await ds.destroy();
      const q = corruptFiles(c);
      record('5 lost key → quarantine (policy unchanged)', v === null && q.length >= 2, `canary=${v} corrupt=[${q.join(',')}]`);
    } catch (e: any) {
      record('5 lost key → quarantine (policy unchanged)', false, `threw ${e?.code ?? ''} ${e?.message ?? e}`.slice(0, 160));
    }
  }
  // 6 upgrade path: a DB created by the PREVIOUS code must open with the current code
  {
    const c = ctx(FIXTURE_DIR);
    if (existsSync(c.file)) {
      await expectSameDb(`6 upgrade (fixture ${FIXTURE_DIR})`, c, () => open(c));
    } else {
      await setup(FIXTURE_DIR);
      record('6 upgrade', 'skip', `fixture created at ${FIXTURE_DIR} — rerun after the code change`);
    }
  }

  const failed = results.filter((r) => r.ok === false).length;
  console.log(`\n${failed === 0 ? 'ALL GREEN' : `${failed} FAILED`} (${results.length} cases)`);
  rmSync(base, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('smoke crashed:', e);
  process.exit(1);
});
