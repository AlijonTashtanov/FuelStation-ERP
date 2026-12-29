// @ts-nocheck
/* eslint-disable no-console */
/**
 * SQLCipher spike (Faza D groundwork). Proves better-sqlite3-multiple-ciphers +
 * TypeORM give an ENCRYPTED-at-rest SQLite file with the column types this app
 * relies on (decimal/json/datetime/boolean/varchar) round-tripping correctly —
 * via a throwaway DataSource + .db file (no production code touched).
 *
 *   npx ts-node --transpile-only test/sqlcipher-spike.ts
 *
 * Findings on the REAL entities (surfaced by an earlier run) are reported in the
 * chat — two MySQL→SQLite portability blockers: `char` type (fixed → varchar)
 * and bigint AUTOINCREMENT PK (SQLite needs INTEGER PK) — the latter is the
 * Faza-D decision. This spike uses an integer PK to validate everything else.
 */
import 'reflect-metadata';
import {
  Column, CreateDateColumn, DataSource, Entity, PrimaryGeneratedColumn, VersionColumn,
} from 'typeorm';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, rmSync } from 'fs';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cipher = require('better-sqlite3-multiple-ciphers');

@Entity('spike')
class SpikeRow {
  @PrimaryGeneratedColumn() // integer autoincrement (SQLite-compatible)
  id: number;
  @Column({ type: 'varchar', length: 36, unique: true })
  syncId: string;
  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  amount: number;
  @Column({ type: 'boolean', default: false })
  active: boolean;
  @Column({ type: 'json', nullable: true })
  data: any;
  @Column({ type: 'datetime', nullable: true })
  at: Date | null;
  @CreateDateColumn({ type: 'datetime' })
  createdAt: Date;
  @VersionColumn()
  version: number;
}

const KEY = 'spike-secret-key-123';
const DB_PATH = join(tmpdir(), `azs-sqlcipher-spike-${Date.now()}.db`);

let passed = 0;
let failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));

function makeDS(key: string, synchronize = false): DataSource {
  return new DataSource({
    type: 'better-sqlite3',
    database: DB_PATH,
    driver: cipher,
    prepareDatabase: (db: any) => {
      db.pragma(`cipher='sqlcipher'`);
      db.pragma(`key='${key}'`);
    },
    entities: [SpikeRow],
    synchronize,
  });
}

async function main() {
  if (existsSync(DB_PATH)) rmSync(DB_PATH);

  console.log('\n── Schema build + round-trip (encrypted file) ──');
  const ds = await makeDS(KEY, true).initialize();
  ok('synchronize built schema on encrypted DB', ds.isInitialized);

  const repo = ds.getRepository(SpikeRow);
  const saved = await repo.save(
    repo.create({ syncId: 'sync-1', amount: 1234.56, active: true, data: { a: 1, nested: { y: [1, 2, 3] } }, at: new Date('2026-06-28T10:00:00Z') }),
  );
  ok('integer PK auto-generated', !!saved.id);

  const re = await repo.findOne({ where: { syncId: 'sync-1' } });
  ok('varchar round-trips', re?.syncId === 'sync-1');
  ok('decimal round-trips', Number(re?.amount) === 1234.56, `got ${re?.amount}`);
  ok('boolean round-trips', !!re?.active === true);
  ok('json round-trips (nested)', re?.data?.nested?.y?.[2] === 3, JSON.stringify(re?.data));
  ok('datetime round-trips (Date)', re?.at instanceof Date && re?.createdAt instanceof Date);
  ok('@VersionColumn present', re?.version === 1);

  // optimistic-lock bump on update
  re.amount = 9999.99;
  await repo.save(re);
  const re2 = await repo.findOne({ where: { syncId: 'sync-1' } });
  ok('version increments on update', re2?.version === 2);

  await ds.destroy();

  console.log('\n── At-rest encryption proof ──');
  let wrongThrew = false;
  try {
    const bad = await makeDS('WRONG-KEY', false).initialize();
    await bad.query('SELECT COUNT(*) FROM spike');
    await bad.destroy();
  } catch {
    wrongThrew = true;
  }
  ok('wrong key CANNOT read the file (encrypted)', wrongThrew);

  const good = await makeDS(KEY, false).initialize();
  const cnt = await good.query('SELECT COUNT(*) AS c FROM spike');
  ok('correct key reads the file', Number(cnt[0].c) === 1);
  await good.destroy();

  try { rmSync(DB_PATH); } catch { /* Windows may hold the file briefly; tmp is auto-cleaned */ }
  console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('\nFATAL:', e); try { rmSync(DB_PATH); } catch {} process.exit(1); });
