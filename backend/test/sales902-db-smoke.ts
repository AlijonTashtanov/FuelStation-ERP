/**
 * The derived-902 chain loader against BOTH real drivers — the edge's SQLite and the
 * cloud's MySQL — with one fixture: the same rows must give the same figures, and the
 * `idx_sale_column_chain` index must exist after synchronize on both.
 *   npx ts-node --transpile-only test/sales902-db-smoke.ts      (MySQL creds from backend/.env)
 */
import 'reflect-metadata';
import * as dotenv from 'dotenv';
dotenv.config();
import { DataSource } from 'typeorm';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { Sale } from '../src/modules/sales/sale.entity';
import { chainStoreFor, derive902ForItems } from '../src/modules/sales/sales902';

let allOk = true;
const t = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✓' : '✗ FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`);
  allOk = allOk && ok;
};

// Two branches sharing columnId '1' (edge-local ids on the cloud), one with a storno in
// the chain, one proven run, one lost-M run; plus a second column on branch 5.
const FIXTURE: Array<Partial<Sale> & { deleted?: boolean; edited?: boolean }> = [
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 40.54, lifetimeCounterL: 1733999.55, reason: 'trk' },
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 33.23, lifetimeCounterL: null, reason: 'trk' },
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 27.03, lifetimeCounterL: 1734059.81, reason: 'trk' },
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 4.95, lifetimeCounterL: null, reason: 'trk' },
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 7, lifetimeCounterL: null, reason: 'trk', deleted: true }, // storno that pumped
  { fillialId: '5', columnId: '1', columnNumber: 1, liters: 34.9, lifetimeCounterL: 1734106.66, reason: 'trk' },
  { fillialId: '5', columnId: '2', columnNumber: 2, liters: 32.1, lifetimeCounterL: 1727819.52, reason: 'trk' },
  { fillialId: '5', columnId: '2', columnNumber: 2, liters: 5, lifetimeCounterL: null, reason: 'trk' },
  { fillialId: '5', columnId: '2', columnNumber: 2, liters: 100, lifetimeCounterL: 1727924.52, reason: 'lost' },
  { fillialId: '7', columnId: '1', columnNumber: 1, liters: 10, lifetimeCounterL: 1000, reason: 'trk' },
  { fillialId: '7', columnId: '1', columnNumber: 1, liters: 5.5, lifetimeCounterL: null, reason: 'pos' },
  { fillialId: '7', columnId: '1', columnNumber: 1, liters: 4.25, lifetimeCounterL: 1009.75, reason: 'trk' },
  { fillialId: '9', columnId: '1', columnNumber: 1, liters: 10, lifetimeCounterL: 2000, reason: 'trk' },
  { fillialId: '9', columnId: '1', columnNumber: 1, liters: 5, lifetimeCounterL: null, reason: 'trk' },
  { fillialId: '9', columnId: '1', columnNumber: 1, liters: 4, lifetimeCounterL: 2009, reason: 'trk', edited: true }, // version 2 in the DB
];
// Expected by fixture position: row 1 → 1734032.78 (proven); row 3 → nothing (the deleted
// 7 L pumped: 1734059.81 + 4.95 + 7 + 34.9 ≠ 1734106.66 − …); row 7 → nothing (M is lost);
// branch 7 row 10 → 1005.5; row 13 → nothing (its M was edited: version 2, read from the DB).
const EXPECT = { 1: 1734032.78, 3: null, 7: null, 10: 1005.5, 13: null };

async function runOn(label: string, ds: DataSource): Promise<Record<string, number | null>> {
  await ds.initialize();
  const repo = ds.getRepository(Sale);
  const saved: Sale[] = [];
  for (const f of FIXTURE) {
    const { deleted, edited, ...cols } = f;
    const s = await repo.save(repo.create({ ...cols, amount: 0, pricePerLiter: 7400, costPerLiter: 0, soldAt: new Date(), paymentMethod: 'card' } as any));
    if (deleted) await repo.softRemove(s);
    if (edited) await repo.save({ ...s, paymentMethod: 'cash' } as any);
    saved.push(s);
  }
  const idx = await ds.query(
    ds.options.type === 'mysql'
      ? `SELECT COUNT(*) n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sales' AND index_name = 'idx_sale_column_chain'`
      : `SELECT COUNT(*) n FROM sqlite_master WHERE type = 'index' AND name = 'idx_sale_column_chain'`,
  );
  t(`${label}: idx_sale_column_chain exists`, Number(idx[0].n) >= 1, JSON.stringify(idx[0]));
  const page = saved.filter((_, i) => [1, 3, 7, 10, 13].includes(i)); // the NULL rows, as a list page would carry them
  // Marker below every row: all 'trk' rows count as post-upgrade pult sales.
  const derived = await derive902ForItems(page as any, chainStoreFor(repo), 0);
  // Marker above every row: every run closed by a 'trk' row is unprovable (old handover gap rows).
  const strict = await derive902ForItems(page as any, chainStoreFor(repo), Number.MAX_SAFE_INTEGER);
  t(`${label}: marker above all rows → no trk-closed run derived`, strict.size === 0, JSON.stringify([...strict]));
  const got: Record<string, number | null> = {};
  for (const [i, exp] of Object.entries(EXPECT)) {
    const id = String(saved[Number(i)].id);
    got[i] = derived.get(id) ?? null;
    t(`${label}: fixture row ${i} → ${exp ?? '—'}`, got[i] === exp, `got ${got[i]}`);
  }
  await ds.destroy();
  return got;
}

// The entity's PK shape is fixed at module load from DB_DRIVER (PK_OPTS), so each driver
// runs in its own process: `<script> sqlite|mysql` prints its figures as the last line.
async function child(driver: 'sqlite' | 'mysql'): Promise<void> {
  let got: Record<string, number | null>;
  if (driver === 'sqlite') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azs-902db-'));
    const ds = new DataSource({
      type: 'better-sqlite3', driver: require('better-sqlite3-multiple-ciphers'), database: path.join(dir, 'x.db'),
      entities: [Sale], synchronize: true,
    } as any);
    got = await runOn('SQLite', ds);
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    const DB = 'azs_erp_synctest_902';
    const conn = { host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306), username: process.env.DB_USERNAME || 'root', password: process.env.DB_PASSWORD || '' };
    const admin = new DataSource({ type: 'mysql', ...conn });
    await admin.initialize();
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.query(`CREATE DATABASE \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.destroy();
    const ds = new DataSource({ type: 'mysql', ...conn, database: DB, charset: 'utf8mb4_unicode_ci', entities: [Sale], synchronize: true, logging: ['error'] });
    got = await runOn('MySQL', ds);
  }
  console.log(`FIGURES ${JSON.stringify(got)}`);
  process.exit(allOk ? 0 : 1);
}

(async () => {
  const which = process.argv[2];
  if (which === 'sqlite' || which === 'mysql') return child(which);
  const { spawnSync } = await import('child_process');
  const run = (driver: 'sqlite' | 'mysql', env: Record<string, string>) => {
    const r = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', __filename, driver], {
      env: { ...process.env, ...env }, encoding: 'utf8', cwd: path.join(__dirname, '..'),
    });
    process.stdout.write(r.stdout);
    if (r.status !== 0) process.stderr.write(r.stderr.split('\n').filter((l) => !/^\s+at /.test(l)).join('\n'));
    const line = r.stdout.split('\n').find((l) => l.startsWith('FIGURES '));
    return { ok: r.status === 0, figures: line ? line.slice(8) : null };
  };
  const a = run('sqlite', { DB_DRIVER: 'sqlcipher' });
  const b = run('mysql', { DB_DRIVER: 'mysql' });
  t('SQLite child green', a.ok);
  t('MySQL child green', b.ok);
  t('SQLite and MySQL agree on every figure', !!a.figures && a.figures === b.figures, `${a.figures} vs ${b.figures}`);
  console.log(`\n=== RESULT: ${allOk ? 'ALL PASS' : 'FAILURES ABOVE'} ===`);
  process.exit(allOk ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
