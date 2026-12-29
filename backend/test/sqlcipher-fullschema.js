"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const typeorm_1 = require("typeorm");
const path_1 = require("path");
const os_1 = require("os");
const fs_1 = require("fs");
const cipher = require('better-sqlite3-multiple-ciphers');
const ENTITIES = [(0, path_1.join)(__dirname, '..', 'src', '**', '*.entity.{ts,js}')];
const KEY = 'fullschema-secret';
const DB_PATH = (0, path_1.join)((0, os_1.tmpdir)(), `azs-fullschema-${Date.now()}.db`);
async function main() {
    if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher') {
        console.error('Run with: DB_DRIVER=sqlcipher npx ts-node --transpile-only test/sqlcipher-fullschema.ts');
        process.exit(2);
    }
    if ((0, fs_1.existsSync)(DB_PATH))
        (0, fs_1.rmSync)(DB_PATH);
    const ds = new typeorm_1.DataSource({
        type: 'better-sqlite3',
        database: DB_PATH,
        driver: cipher,
        prepareDatabase: (db) => {
            db.pragma(`cipher='sqlcipher'`);
            db.pragma(`key='${KEY}'`);
        },
        entities: ENTITIES,
        synchronize: true,
    });
    console.log('Building full schema on encrypted SQLite…');
    await ds.initialize();
    const tables = await ds.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    console.log(`\n✓ synchronize built ${tables.length} tables under SQLCipher:`);
    console.log('  ' + tables.map((t) => t.name).join(', '));
    console.log(`\n✓ entities loaded: ${ds.entityMetadatas.length}`);
    await ds.destroy();
    try {
        (0, fs_1.rmSync)(DB_PATH);
    }
    catch { }
    console.log('\n=== RESULT: full schema built on encrypted SQLite — no dialect errors ===');
    process.exit(0);
}
main().catch((e) => {
    console.error('\nFATAL (dialect issue to fix):', e.message);
    try {
        (0, fs_1.rmSync)(DB_PATH);
    }
    catch { }
    process.exit(1);
});
