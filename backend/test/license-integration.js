"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const path = __importStar(require("path"));
const dotenv = __importStar(require("dotenv"));
const typeorm_1 = require("typeorm");
const crypto_1 = require("crypto");
dotenv.config();
const license_service_1 = require("../src/modules/license/license.service");
const license_refresh_service_1 = require("../src/modules/license/license-refresh.service");
const sync_server_service_1 = require("../src/modules/sync/sync-server.service");
const terminal_state_entity_1 = require("../src/modules/fillials/terminal-state.entity");
const lease_crypto_1 = require("../src/common/license/lease.crypto");
const module_loader_1 = require("../src/common/license/module-loader");
const hardware_id_1 = require("../src/common/license/hardware-id");
const crypto_2 = require("crypto");
const fs_1 = require("fs");
const path_1 = require("path");
const os_1 = require("os");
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
function ok(name, cond, detail = '') {
    if (cond) {
        passed++;
        console.log(`  ✓ ${name}`);
    }
    else {
        failed++;
        console.log(`  ✗ ${name}  ${detail}`);
    }
}
function section(t) { console.log(`\n── ${t} ──`); }
const HW = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DAY = 24 * 60 * 60 * 1000;
async function main() {
    (0, hardware_id_1.__setHardwareFingerprintForTest)(HW);
    const { publicKey, privateKey } = (0, crypto_1.generateKeyPairSync)('ed25519');
    const otherPair = (0, crypto_1.generateKeyPairSync)('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const admin = new typeorm_1.DataSource({
        type: 'mysql', host: DB.host, port: DB.port, username: DB.username, password: DB.password,
        database: 'mysql', logging: ['error'],
    });
    await admin.initialize();
    await admin.query(`DROP DATABASE IF EXISTS \`${DBNAME}\``);
    await admin.query(`CREATE DATABASE \`${DBNAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.destroy();
    const ds = await new typeorm_1.DataSource({
        type: 'mysql', host: DB.host, port: DB.port, username: DB.username, password: DB.password,
        database: DBNAME, charset: 'utf8mb4_unicode_ci', synchronize: true, entities: ENTITIES, logging: ['error'],
    }).initialize();
    const conn = { getSync: () => ds, fallbackDb: DBNAME };
    const cfg = (over = {}) => ({
        get: (k) => ({ LICENSE_ENFORCE: 'on', LICENSE_PUBLIC_KEY: pubPem, ...over }[k]),
    });
    const tsRepo = ds.getRepository(terminal_state_entity_1.TerminalState);
    async function setState(patch) {
        await tsRepo.delete({ id: 1 });
        await tsRepo.save(tsRepo.create({ id: 1, leaseJwt: null, lastSeenAt: null, leaseExpiresAt: null, ...patch }));
    }
    function lease(over = {}, key = privateKey) {
        const now = Date.now();
        return (0, lease_crypto_1.signLeaseJwt)({
            tenantSlug: 'demo', fillialCode: 'AZS-1', hwFingerprint: HW,
            paidUntil: new Date(now + 30 * DAY).toISOString(),
            recheckBy: new Date(now + 7 * DAY).toISOString(),
            issuedAt: new Date(now).toISOString(),
            leaseVersion: 1, ...over,
        }, key);
    }
    const svc = new license_service_1.LicenseService(cfg(), conn);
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
    section('2. Enforcement gate (assertCanFill)');
    await setState({ leaseJwt: lease() });
    let threw = false;
    try {
        await svc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('valid lease → fill allowed (no throw)', !threw);
    await setState({ leaseJwt: lease({ recheckBy: new Date(Date.now() - DAY).toISOString() }) });
    threw = false;
    try {
        await svc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('expired lease → fill BLOCKED (throws)', threw);
    const svcOff = new license_service_1.LicenseService(cfg({ LICENSE_ENFORCE: 'off' }), conn);
    await setState({ leaseJwt: null });
    threw = false;
    try {
        await svcOff.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('LICENSE_ENFORCE=off → fill allowed despite no lease (inert)', !threw);
    section('3. saveLease + anti-rollback monotonic clock');
    await setState({ leaseJwt: null });
    const st = await svc.saveLease(lease());
    ok('saveLease stores + returns valid', st.code === 'valid');
    const row = await tsRepo.findOne({ where: { id: 1 } });
    ok('lease persisted to TerminalState', !!row?.leaseJwt && !!row?.leaseExpiresAt);
    ok('lastSeenAt advanced by getStatus', !!row?.lastSeenAt);
    section('4. Cloud relay (SyncServerService.fetchLease → admin)');
    const principal = { tenantCode: 'demo', tenantDb: DBNAME, fillialCode: 'AZS-1', fillialId: '1' };
    const serverCfg = { get: (k) => ({ SYNC_ADMIN_URL: 'http://admin.local', LEASE_RELAY_SECRET: 'relaysecret' }[k]) };
    const server = new sync_server_service_1.SyncServerService(conn, serverCfg);
    let adminMode = 'paid';
    globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/api/internal/sign-lease')) {
            if (adminMode === 'down')
                throw new Error('ECONNREFUSED');
            const body = JSON.parse(init.body);
            ok('admin received correct hw', body.hwFingerprint === HW);
            if (adminMode === 'unpaid')
                return { ok: false, status: 402, json: async () => ({ ok: false, reason: 'unpaid' }) };
            const jwt = lease({ hwFingerprint: body.hwFingerprint });
            return { ok: true, status: 200, json: async () => ({ ok: true, lease: jwt }) };
        }
        if (u.pathname.endsWith('/api/sync/lease')) {
            const r = await server.fetchLease(principal, u.searchParams.get('hw') || '');
            return { ok: true, status: 200, json: async () => r };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    adminMode = 'paid';
    let lr = await server.fetchLease(principal, HW);
    ok('paid tenant → relay returns lease', lr.ok && !!lr.lease);
    adminMode = 'unpaid';
    lr = await server.fetchLease(principal, HW);
    ok('unpaid tenant → relay returns reason (not lease)', !lr.ok && lr.reason === 'unpaid');
    adminMode = 'down';
    lr = await server.fetchLease(principal, HW);
    ok('admin unreachable → admin_unreachable', !lr.ok && lr.reason === 'admin_unreachable');
    section('5. Edge refresh (LicenseRefreshService → cloud → save → enforce)');
    const refreshCfg = {
        get: (k) => ({
            SYNC_CLOUD_URL: 'http://cloud.local', STATION_TOKEN: 't', SYNC_TENANT_CODE: 'demo', SYNC_FILLIAL_CODE: 'AZS-1',
        }[k]),
    };
    const refresh = new license_refresh_service_1.LicenseRefreshService(refreshCfg, svc);
    adminMode = 'paid';
    await setState({ leaseJwt: null });
    await refresh.refresh();
    ok('edge pulled + stored a valid lease', (await svc.getStatus()).code === 'valid');
    threw = false;
    try {
        await svc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('fill allowed after refresh', !threw);
    adminMode = 'unpaid';
    await refresh.refresh();
    ok('unpaid refresh keeps prior lease (still valid)', (await svc.getStatus()).code === 'valid');
    section('6. C-4: encrypted protocol module (RAM decrypt + lease-keyed gate)');
    const contentKey = (0, crypto_2.randomBytes)(32).toString('base64');
    const wrongKey = (0, crypto_2.randomBytes)(32).toString('base64');
    const sampleSrc = 'module.exports.encode = (a, b) => a + b; module.exports.MAGIC = 42;';
    const encPath = (0, path_1.join)((0, os_1.tmpdir)(), `azs-protocol-${Date.now()}.js.enc`);
    (0, fs_1.writeFileSync)(encPath, (0, module_loader_1.encryptModuleSource)(sampleSrc, contentKey), 'utf8');
    const loaded = (0, module_loader_1.loadEncryptedModule)(encPath, contentKey);
    ok('encrypted module loads in RAM', loaded.MAGIC === 42 && loaded.encode(2, 3) === 5);
    ok('canUnlockModule true with right key', (0, module_loader_1.canUnlockModule)(encPath, contentKey));
    ok('canUnlockModule false with wrong key', !(0, module_loader_1.canUnlockModule)(encPath, wrongKey));
    let decThrew = false;
    try {
        (0, module_loader_1.loadEncryptedModule)(encPath + 'x', wrongKey);
    }
    catch {
        decThrew = true;
    }
    ok('wrong key / missing file → throws', decThrew);
    const svcEnc = new license_service_1.LicenseService(cfg({ LICENSE_ENCRYPT_MODULE: 'on', LICENSE_MODULE_ENC_PATH: encPath }), conn);
    await setState({ leaseJwt: lease({ contentKey }) });
    threw = false;
    try {
        await svcEnc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('valid lease w/ correct contentKey → fill allowed', !threw);
    await setState({ leaseJwt: lease({ contentKey: wrongKey }) });
    threw = false;
    try {
        await svcEnc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('lease with wrong contentKey → fill BLOCKED', threw);
    await setState({ leaseJwt: lease() });
    threw = false;
    try {
        await svcEnc.assertCanFill();
    }
    catch {
        threw = true;
    }
    ok('lease without contentKey → fill BLOCKED', threw);
    await ds.destroy();
    console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('\nFATAL:', e); process.exit(1); });
