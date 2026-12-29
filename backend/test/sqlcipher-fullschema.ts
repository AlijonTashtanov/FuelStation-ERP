// @ts-nocheck
/* eslint-disable no-console */
/**
 * Full-entity SQLCipher schema test (Faza D). Loads EVERY real *.entity and runs
 * synchronize against an encrypted SQLite file — surfacing any remaining
 * MySQL→SQLite dialect issues beyond the ones already fixed (char→varchar,
 * bigint→integer PK via PK_OPTS).
 *
 *   DB_DRIVER=sqlcipher npx ts-node --transpile-only test/sqlcipher-fullschema.ts
 * (DB_DRIVER must be set so PK_OPTS resolves to INTEGER at import time.)
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, rmSync } from 'fs';

const cipher = require('better-sqlite3-multiple-ciphers');
const ENTITIES = [join(__dirname, '..', 'src', '**', '*.entity.{ts,js}')];
const KEY = 'fullschema-secret';
const DB_PATH = join(tmpdir(), `azs-fullschema-${Date.now()}.db`);

async function main() {
  if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher') {
    console.error('Run with: DB_DRIVER=sqlcipher npx ts-node --transpile-only test/sqlcipher-fullschema.ts');
    process.exit(2);
  }
  if (existsSync(DB_PATH)) rmSync(DB_PATH);

  const ds = new DataSource({
    type: 'better-sqlite3',
    database: DB_PATH,
    driver: cipher,
    prepareDatabase: (db: any) => {
      db.pragma(`cipher='sqlcipher'`);
      db.pragma(`key='${KEY}'`);
    },
    entities: ENTITIES,
    synchronize: true,
  });

  console.log('Building full schema on encrypted SQLite…');
  await ds.initialize();

  const tables: Array<{ name: string }> = await ds.query(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  console.log(`\n✓ synchronize built ${tables.length} tables under SQLCipher:`);
  console.log('  ' + tables.map((t) => t.name).join(', '));
  console.log(`\n✓ entities loaded: ${ds.entityMetadatas.length}`);

  await ds.destroy();
  try { rmSync(DB_PATH); } catch {}
  console.log('\n=== RESULT: full schema built on encrypted SQLite — no dialect errors ===');
  process.exit(0);
}

main().catch((e) => {
  console.error('\nFATAL (dialect issue to fix):', e.message);
  try { rmSync(DB_PATH); } catch {}
  process.exit(1);
});
