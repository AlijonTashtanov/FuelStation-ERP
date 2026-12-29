// @ts-nocheck
/* eslint-disable no-console */
/**
 * Edge SQLite id-contract check (Faza D follow-up). The app treats entity `id`
 * as a STRING (it was bigint-as-string on MySQL). On SQLite the PK is INTEGER —
 * does TypeORM still return a string, and do find-by-id + cross-row references
 * (clientId = other.id) still work? This surfaces the real runtime behaviour.
 *
 *   DB_DRIVER=sqlcipher npx ts-node --transpile-only test/sqlcipher-idcontract.ts
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, rmSync } from 'fs';

const cipher = require('better-sqlite3-multiple-ciphers');
const ENTITIES = [join(__dirname, '..', 'src', '**', '*.entity.{ts,js}')];
const DB_PATH = join(tmpdir(), `azs-idcontract-${Date.now()}.db`);

import { CorporateClient, ClientPayment } from '../src/modules/clients/client.entity';
import { SqliteIdStringSubscriber } from '../src/common/db/sqlite-id-string.subscriber';

let passed = 0, failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));

async function main() {
  if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher') {
    console.error('Run with DB_DRIVER=sqlcipher'); process.exit(2);
  }
  if (existsSync(DB_PATH)) rmSync(DB_PATH);
  const ds = await new DataSource({
    type: 'better-sqlite3', database: DB_PATH, driver: cipher,
    prepareDatabase: (d: any) => { d.pragma(`cipher='sqlcipher'`); d.pragma(`key='k'`); },
    entities: ENTITIES, subscribers: [SqliteIdStringSubscriber], synchronize: true,
  }).initialize();

  const cc = ds.getRepository(CorporateClient);
  const cp = ds.getRepository(ClientPayment);

  const saved = await cc.save(cc.create({ syncId: 'c1', name: 'Acme', balanceDebt: 100, totalCharged: 0, totalPaid: 0, active: true }));
  console.log(`  typeof saved.id = ${typeof saved.id} (value ${JSON.stringify(saved.id)})`);

  // find-by-id with the id AS RETURNED
  const byId = await cc.findOne({ where: { id: saved.id } });
  ok('findOne by saved.id works', !!byId && byId.syncId === 'c1');

  // find-by-id with a STRING id (the app passes ids from URLs/JSON as strings)
  const byStr = await cc.findOne({ where: { id: String(saved.id) as any } });
  ok('findOne by String(id) works (URL/JSON path)', !!byStr && byStr.syncId === 'c1');

  // cross-row reference: ClientPayment.clientId = client.id
  const pay = await cp.save(cp.create({ clientId: saved.id, amount: 50, method: 'cash', paidAt: new Date(), recordedById: '1', recordedByName: 't' }));
  const foundPay = await cp.findOne({ where: { clientId: saved.id } });
  ok('cross-row ref (clientId = client.id) round-trips', !!foundPay && String(foundPay.clientId) === String(saved.id));

  // QueryBuilder join by id (common in services)
  const joined = await cp.createQueryBuilder('p')
    .where('p.clientId = :cid', { cid: saved.id }).getOne();
  ok('querybuilder join by id works', !!joined);

  console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed`);
  console.log(`NOTE: id is a ${typeof saved.id} on SQLite${typeof saved.id !== 'string' ? ' — app code comparing id===\"5\" (strict string) would mismatch; relies on == or String() coercion' : ''}`);
  console.log('='.repeat(40));
  await ds.destroy();
  try { rmSync(DB_PATH); } catch {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('\nFATAL:', e.message); try { rmSync(DB_PATH); } catch {} process.exit(1); });
