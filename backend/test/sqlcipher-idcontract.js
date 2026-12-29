"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const typeorm_1 = require("typeorm");
const path_1 = require("path");
const os_1 = require("os");
const fs_1 = require("fs");
const cipher = require('better-sqlite3-multiple-ciphers');
const ENTITIES = [(0, path_1.join)(__dirname, '..', 'src', '**', '*.entity.{ts,js}')];
const DB_PATH = (0, path_1.join)((0, os_1.tmpdir)(), `azs-idcontract-${Date.now()}.db`);
const client_entity_1 = require("../src/modules/clients/client.entity");
const sqlite_id_string_subscriber_1 = require("../src/common/db/sqlite-id-string.subscriber");
let passed = 0, failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));
async function main() {
    if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher') {
        console.error('Run with DB_DRIVER=sqlcipher');
        process.exit(2);
    }
    if ((0, fs_1.existsSync)(DB_PATH))
        (0, fs_1.rmSync)(DB_PATH);
    const ds = await new typeorm_1.DataSource({
        type: 'better-sqlite3', database: DB_PATH, driver: cipher,
        prepareDatabase: (d) => { d.pragma(`cipher='sqlcipher'`); d.pragma(`key='k'`); },
        entities: ENTITIES, subscribers: [sqlite_id_string_subscriber_1.SqliteIdStringSubscriber], synchronize: true,
    }).initialize();
    const cc = ds.getRepository(client_entity_1.CorporateClient);
    const cp = ds.getRepository(client_entity_1.ClientPayment);
    const saved = await cc.save(cc.create({ syncId: 'c1', name: 'Acme', balanceDebt: 100, totalCharged: 0, totalPaid: 0, active: true }));
    console.log(`  typeof saved.id = ${typeof saved.id} (value ${JSON.stringify(saved.id)})`);
    const byId = await cc.findOne({ where: { id: saved.id } });
    ok('findOne by saved.id works', !!byId && byId.syncId === 'c1');
    const byStr = await cc.findOne({ where: { id: String(saved.id) } });
    ok('findOne by String(id) works (URL/JSON path)', !!byStr && byStr.syncId === 'c1');
    const pay = await cp.save(cp.create({ clientId: saved.id, amount: 50, method: 'cash', paidAt: new Date(), recordedById: '1', recordedByName: 't' }));
    const foundPay = await cp.findOne({ where: { clientId: saved.id } });
    ok('cross-row ref (clientId = client.id) round-trips', !!foundPay && String(foundPay.clientId) === String(saved.id));
    const joined = await cp.createQueryBuilder('p')
        .where('p.clientId = :cid', { cid: saved.id }).getOne();
    ok('querybuilder join by id works', !!joined);
    console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed`);
    console.log(`NOTE: id is a ${typeof saved.id} on SQLite${typeof saved.id !== 'string' ? ' — app code comparing id===\"5\" (strict string) would mismatch; relies on == or String() coercion' : ''}`);
    console.log('='.repeat(40));
    await ds.destroy();
    try {
        (0, fs_1.rmSync)(DB_PATH);
    }
    catch { }
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('\nFATAL:', e.message); try {
    (0, fs_1.rmSync)(DB_PATH);
}
catch { } process.exit(1); });
