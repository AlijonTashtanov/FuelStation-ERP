"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const typeorm_1 = require("typeorm");
const path_1 = require("path");
const os_1 = require("os");
const fs_1 = require("fs");
const cipher = require('better-sqlite3-multiple-ciphers');
let SpikeRow = class SpikeRow {
    id;
    syncId;
    amount;
    active;
    data;
    at;
    createdAt;
    version;
};
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)(),
    __metadata("design:type", Number)
], SpikeRow.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 36, unique: true }),
    __metadata("design:type", String)
], SpikeRow.prototype, "syncId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'decimal', precision: 14, scale: 2, default: 0 }),
    __metadata("design:type", Number)
], SpikeRow.prototype, "amount", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'boolean', default: false }),
    __metadata("design:type", Boolean)
], SpikeRow.prototype, "active", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'json', nullable: true }),
    __metadata("design:type", Object)
], SpikeRow.prototype, "data", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'datetime', nullable: true }),
    __metadata("design:type", Object)
], SpikeRow.prototype, "at", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ type: 'datetime' }),
    __metadata("design:type", Date)
], SpikeRow.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.VersionColumn)(),
    __metadata("design:type", Number)
], SpikeRow.prototype, "version", void 0);
SpikeRow = __decorate([
    (0, typeorm_1.Entity)('spike')
], SpikeRow);
const KEY = 'spike-secret-key-123';
const DB_PATH = (0, path_1.join)((0, os_1.tmpdir)(), `azs-sqlcipher-spike-${Date.now()}.db`);
let passed = 0;
let failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));
function makeDS(key, synchronize = false) {
    return new typeorm_1.DataSource({
        type: 'better-sqlite3',
        database: DB_PATH,
        driver: cipher,
        prepareDatabase: (db) => {
            db.pragma(`cipher='sqlcipher'`);
            db.pragma(`key='${key}'`);
        },
        entities: [SpikeRow],
        synchronize,
    });
}
async function main() {
    if ((0, fs_1.existsSync)(DB_PATH))
        (0, fs_1.rmSync)(DB_PATH);
    console.log('\n── Schema build + round-trip (encrypted file) ──');
    const ds = await makeDS(KEY, true).initialize();
    ok('synchronize built schema on encrypted DB', ds.isInitialized);
    const repo = ds.getRepository(SpikeRow);
    const saved = await repo.save(repo.create({ syncId: 'sync-1', amount: 1234.56, active: true, data: { a: 1, nested: { y: [1, 2, 3] } }, at: new Date('2026-06-28T10:00:00Z') }));
    ok('integer PK auto-generated', !!saved.id);
    const re = await repo.findOne({ where: { syncId: 'sync-1' } });
    ok('varchar round-trips', re?.syncId === 'sync-1');
    ok('decimal round-trips', Number(re?.amount) === 1234.56, `got ${re?.amount}`);
    ok('boolean round-trips', !!re?.active === true);
    ok('json round-trips (nested)', re?.data?.nested?.y?.[2] === 3, JSON.stringify(re?.data));
    ok('datetime round-trips (Date)', re?.at instanceof Date && re?.createdAt instanceof Date);
    ok('@VersionColumn present', re?.version === 1);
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
    }
    catch {
        wrongThrew = true;
    }
    ok('wrong key CANNOT read the file (encrypted)', wrongThrew);
    const good = await makeDS(KEY, false).initialize();
    const cnt = await good.query('SELECT COUNT(*) AS c FROM spike');
    ok('correct key reads the file', Number(cnt[0].c) === 1);
    await good.destroy();
    try {
        (0, fs_1.rmSync)(DB_PATH);
    }
    catch { }
    console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('\nFATAL:', e); try {
    (0, fs_1.rmSync)(DB_PATH);
}
catch { } process.exit(1); });
