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
dotenv.config();
const fillial_subscriber_1 = require("../src/common/subscribers/fillial.subscriber");
const sync_stamp_subscriber_1 = require("../src/common/sync/sync-stamp.subscriber");
const sync_outbox_subscriber_1 = require("../src/common/sync/sync-outbox.subscriber");
const outbox_event_entity_1 = require("../src/common/sync/outbox-event.entity");
const sync_bootstrap_service_1 = require("../src/common/sync/sync-bootstrap.service");
const sync_role_1 = require("../src/common/sync/sync-role");
const tank_event_entity_1 = require("../src/modules/tank/tank-event.entity");
const client_entity_1 = require("../src/modules/clients/client.entity");
const fillial_entity_1 = require("../src/modules/fillials/fillial.entity");
const settings_entity_1 = require("../src/modules/settings/settings.entity");
const station_status_entity_1 = require("../src/modules/sync/station-status.entity");
const sync_ingest_service_1 = require("../src/modules/sync/sync-ingest.service");
const sync_server_service_1 = require("../src/modules/sync/sync-server.service");
const sync_push_service_1 = require("../src/modules/sync/sync-push.service");
const sync_pull_service_1 = require("../src/modules/sync/sync-pull.service");
const sync_heartbeat_service_1 = require("../src/modules/sync/sync-heartbeat.service");
const EDGE_DB = 'azs_erp_synctest_edge';
const CLOUD_DB = 'azs_erp_synctest_cloud';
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
function section(t) {
    console.log(`\n── ${t} ──`);
}
function makeDS(database) {
    return new typeorm_1.DataSource({
        type: 'mysql',
        host: DB.host,
        port: DB.port,
        username: DB.username,
        password: DB.password,
        database,
        charset: 'utf8mb4_unicode_ci',
        synchronize: true,
        entities: ENTITIES,
        subscribers: [fillial_subscriber_1.FillialSubscriber, sync_stamp_subscriber_1.SyncStampSubscriber, sync_outbox_subscriber_1.SyncOutboxSubscriber],
        logging: ['error'],
    });
}
function tenantDbStub(ds) {
    return { repo: async (e) => ds.getRepository(e), repoSync: (e) => ds.getRepository(e) };
}
function configStub(over = {}) {
    const map = {
        SYNC_CLOUD_URL: 'http://cloud.local',
        STATION_TOKEN: 'test-token',
        SYNC_TENANT_CODE: 'demo',
        SYNC_FILLIAL_CODE: 'AZS-1',
        SYNC_PUSH_INTERVAL_MS: 5000,
        SYNC_PULL_INTERVAL_MS: 30000,
        SYNC_HEARTBEAT_INTERVAL_MS: 20000,
        SYNC_BATCH_SIZE: 100,
        SYNC_OUTBOX_RETENTION_DAYS: 7,
        ...over,
    };
    return { get: (k) => map[k] };
}
async function recreateDatabases() {
    const admin = new typeorm_1.DataSource({
        type: 'mysql',
        host: DB.host,
        port: DB.port,
        username: DB.username,
        password: DB.password,
        database: 'mysql',
        logging: ['error'],
    });
    await admin.initialize();
    for (const db of [EDGE_DB, CLOUD_DB]) {
        await admin.query(`DROP DATABASE IF EXISTS \`${db}\``);
        await admin.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    }
    await admin.destroy();
}
async function main() {
    console.log(`SYNC_ROLE=${sync_role_1.SYNC_ROLE} (must be 'edge')`);
    if (sync_role_1.SYNC_ROLE !== 'edge') {
        console.error('FATAL: run with  SYNC_ROLE=edge npx ts-node test/sync-integration.ts');
        process.exit(2);
    }
    await recreateDatabases();
    const edgeDS = await makeDS(EDGE_DB).initialize();
    const cloudDS = await makeDS(CLOUD_DB).initialize();
    const cloudFillial = await cloudDS.getRepository(fillial_entity_1.Fillial).save(cloudDS.getRepository(fillial_entity_1.Fillial).create({ name: 'Cloud Branch', code: 'AZS-1', active: true }));
    const edgeFillial = await edgeDS.getRepository(fillial_entity_1.Fillial).save(edgeDS.getRepository(fillial_entity_1.Fillial).create({ name: 'Edge Branch', code: 'AZS-1', active: true }));
    const principal = {
        tenantCode: 'demo',
        tenantDb: CLOUD_DB,
        fillialCode: 'AZS-1',
        fillialId: cloudFillial.id,
    };
    const ingestSvc = new sync_ingest_service_1.SyncIngestService(tenantDbStub(cloudDS));
    const serverSvc = new sync_server_service_1.SyncServerService(tenantDbStub(cloudDS));
    let failIngestOnce = false;
    globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        const p = u.pathname;
        const body = init?.body ? JSON.parse(init.body) : undefined;
        let result;
        if (p.endsWith('/ingest')) {
            if (failIngestOnce) {
                failIngestOnce = false;
                return { ok: false, status: 503, json: async () => ({}) };
            }
            result = await ingestSvc.ingest(principal, body.events);
        }
        else if (p.endsWith('/pull-settings')) {
            result = { settings: await serverSvc.pullSettings(principal) };
        }
        else if (p.endsWith('/pull')) {
            result = await serverSvc.pull(principal, u.searchParams.get('entity') || '', { lastUpdatedAt: u.searchParams.get('lastUpdatedAt'), lastId: u.searchParams.get('lastId') }, Number(u.searchParams.get('limit')) || 200);
        }
        else if (p.endsWith('/heartbeat')) {
            await serverSvc.heartbeat(principal, body);
            result = { ok: true };
        }
        else {
            return { ok: false, status: 404, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => result };
    };
    const edgeConn = { getSync: () => edgeDS, fallbackDb: EDGE_DB };
    const cfg = configStub();
    const bootstrapReady = { ready: true };
    section('1. Edge: syncId stamp + transactional outbox');
    const teRepo = edgeDS.getRepository(tank_event_entity_1.TankEvent);
    const obRepo = edgeDS.getRepository(outbox_event_entity_1.OutboxEvent);
    const te = await teRepo.save(teRepo.create({ type: 'delivery', liters: 100, authorId: '1', authorName: 'tester', fillialId: edgeFillial.id }));
    ok('syncId stamped on insert', !!te.syncId, `syncId=${te.syncId}`);
    let obs = await obRepo.find({ where: { entitySyncId: te.syncId } });
    ok('outbox row created (insert)', obs.length === 1 && obs[0].op === 'insert');
    ok('outbox payload has syncId', obs[0]?.payload?.syncId === te.syncId);
    ok('outbox payload excludes local id', obs[0]?.payload?.id === undefined);
    ok('outbox entityName = TankEvent', obs[0]?.entityName === 'TankEvent');
    te.supplier = 'ACME';
    await teRepo.save(te);
    obs = await obRepo.find({ where: { entitySyncId: te.syncId, op: 'update' } });
    ok('outbox row on update', obs.length === 1);
    await teRepo.softRemove(te);
    obs = await obRepo.find({ where: { entitySyncId: te.syncId, op: 'delete' } });
    ok('outbox row on soft-delete', obs.length === 1);
    const ccEdge = await edgeDS.getRepository(client_entity_1.CorporateClient).save(edgeDS.getRepository(client_entity_1.CorporateClient).create({ name: 'NoOutbox Co', fillialId: edgeFillial.id }));
    const ccOutbox = await obRepo.find({ where: { entitySyncId: ccEdge.syncId } });
    ok('cloud-owned entity skips outbox (ownership gate)', ccOutbox.length === 0);
    section('2. Cloud ingest: upsert-by-syncId, idempotency, branch remap');
    await cloudDS.getRepository(tank_event_entity_1.TankEvent).save(cloudDS.getRepository(tank_event_entity_1.TankEvent).create({ type: 'delivery', liters: 1, authorId: '99', authorName: 'seed', fillialId: cloudFillial.id }));
    const allOutbox = await obRepo.find({ where: { entityName: 'TankEvent' }, order: { createdAt: 'ASC' } });
    const events = allOutbox.map((o) => ({
        eventId: o.eventId,
        entityName: o.entityName,
        entitySyncId: o.entitySyncId,
        op: o.op,
        payload: o.payload,
        entityVersion: o.entityVersion,
    }));
    const res1 = await ingestSvc.ingest(principal, events);
    ok('all events acked', res1.acked.length === events.length, JSON.stringify(res1.rejected));
    const cloudTe = await cloudDS.getRepository(tank_event_entity_1.TankEvent).findOne({
        where: { syncId: te.syncId },
        withDeleted: true,
    });
    ok('cloud row exists by syncId', !!cloudTe);
    ok('cloud local id differs from edge id', cloudTe && cloudTe.id !== te.id, `cloud=${cloudTe?.id} edge=${te.id}`);
    ok('branch remapped to cloud fillialId', cloudTe?.fillialId === cloudFillial.id, `got ${cloudTe?.fillialId}`);
    ok('soft-delete propagated (deletedAt set)', !!cloudTe?.deletedAt);
    const res2 = await ingestSvc.ingest(principal, events);
    ok('re-ingest still acked (idempotent)', res2.acked.length === events.length);
    const dupCount = await cloudDS.getRepository(tank_event_entity_1.TankEvent).count({ where: { syncId: te.syncId }, withDeleted: true });
    ok('no duplicate row after re-ingest', dupCount === 1, `count=${dupCount}`);
    const resUnknown = await ingestSvc.ingest(principal, [
        { eventId: 'evt-unknown', entityName: 'Nope', entitySyncId: 'x', op: 'insert', payload: {} },
    ]);
    ok('unknown entity rejected', resUnknown.rejected.length === 1 && /unknown entity/.test(resUnknown.rejected[0].reason));
    section('3. Pull: cursor + field-merge (preserve edge-derived balances)');
    const cloudCC = await cloudDS.getRepository(client_entity_1.CorporateClient).save(cloudDS.getRepository(client_entity_1.CorporateClient).create({
        name: 'Acme Corp', inn: '123', balanceDebt: 5000, totalCharged: 9000, totalPaid: 4000,
        active: true, fillialId: cloudFillial.id,
    }));
    const pullResp = await serverSvc.pull(principal, 'CorporateClient', {}, 200);
    ok('pull returns the client', pullResp.rows.some((r) => r.syncId === cloudCC.syncId));
    ok('pull cursor advanced', !!pullResp.cursor.lastUpdatedAt && !!pullResp.cursor.lastId);
    await edgeDS.getRepository(client_entity_1.CorporateClient).save(edgeDS.getRepository(client_entity_1.CorporateClient).create({
        syncId: cloudCC.syncId, name: 'Stale Name', balanceDebt: 111, totalCharged: 222, totalPaid: 333,
        active: true, fillialId: edgeFillial.id,
    }));
    const pullSvc = new sync_pull_service_1.SyncPullService(edgeConn, cfg);
    await pullSvc.applyRows(client_entity_1.CorporateClient, 'CorporateClient', pullResp.rows);
    const mergedCC = await edgeDS.getRepository(client_entity_1.CorporateClient).findOne({ where: { syncId: cloudCC.syncId } });
    ok('pull updates master field (name)', mergedCC?.name === 'Acme Corp');
    ok('pull PRESERVES edge balanceDebt', Number(mergedCC?.balanceDebt) === 111, `got ${mergedCC?.balanceDebt}`);
    ok('pull PRESERVES edge totalCharged', Number(mergedCC?.totalCharged) === 222);
    ok('pull remaps fillialId to local', mergedCC?.fillialId === edgeFillial.id, `got ${mergedCC?.fillialId}`);
    await pullSvc.applyRows(client_entity_1.CorporateClient, 'CorporateClient', [
        { syncId: cloudCC.syncId === 'new' ? 'new2' : 'new-client-sync', name: 'Fresh Co', balanceDebt: 700, totalCharged: 700, totalPaid: 0, active: true },
    ]);
    const freshCC = await edgeDS.getRepository(client_entity_1.CorporateClient).findOne({ where: { syncId: 'new-client-sync' } });
    ok('new pulled client inserted', !!freshCC && freshCC.name === 'Fresh Co');
    ok('new client keeps cloud balance', Number(freshCC?.balanceDebt) === 700);
    section('4. Settings pull: authoritative fields only, edge-live preserved');
    await cloudDS.getRepository(settings_entity_1.Settings).save(cloudDS.getRepository(settings_entity_1.Settings).create({ fillialId: cloudFillial.id, pricePerLiter: 5000, tankLiters: 999, tankCapacityLiters: 20000 }));
    await edgeDS.getRepository(settings_entity_1.Settings).save(edgeDS.getRepository(settings_entity_1.Settings).create({ fillialId: edgeFillial.id, pricePerLiter: 3000, tankLiters: 8000, avgCostPerLiter: 4444 }));
    const projected = await serverSvc.pullSettings(principal);
    ok('pullSettings returns pricePerLiter', Number(projected?.pricePerLiter) === 5000);
    ok('pullSettings EXCLUDES tankLiters', projected ? !('tankLiters' in projected) : false);
    await pullSvc.pullSettings();
    const edgeSettings = await edgeDS.getRepository(settings_entity_1.Settings).findOne({ where: { fillialId: edgeFillial.id } });
    ok('edge price updated from cloud', Number(edgeSettings?.pricePerLiter) === 5000, `got ${edgeSettings?.pricePerLiter}`);
    ok('edge tankLiters preserved', Number(edgeSettings?.tankLiters) === 8000, `got ${edgeSettings?.tankLiters}`);
    ok('edge avgCostPerLiter preserved', Number(edgeSettings?.avgCostPerLiter) === 4444);
    section('5. Push worker: drain → cloud, offline backoff → recover');
    const te2 = await teRepo.save(teRepo.create({ type: 'delivery', liters: 50, authorId: '2', authorName: 'pusher', fillialId: edgeFillial.id }));
    const pushSvc = new sync_push_service_1.SyncPushService(edgeConn, cfg, bootstrapReady);
    failIngestOnce = true;
    await pushSvc.drain();
    let te2Outbox = await obRepo.findOne({ where: { entitySyncId: te2.syncId, op: 'insert' } });
    ok('outbox stays pending after transport failure', te2Outbox?.status === 'pending');
    ok('attempts incremented + backoff scheduled', (te2Outbox?.attempts ?? 0) >= 1 && !!te2Outbox?.nextAttemptAt);
    await obRepo.update({ id: te2Outbox.id }, { nextAttemptAt: null });
    await pushSvc.drain();
    te2Outbox = await obRepo.findOne({ where: { entitySyncId: te2.syncId, op: 'insert' } });
    ok('outbox marked sent after recovery', te2Outbox?.status === 'sent');
    const cloudTe2 = await cloudDS.getRepository(tank_event_entity_1.TankEvent).findOne({ where: { syncId: te2.syncId } });
    ok('pushed row landed in cloud', !!cloudTe2 && cloudTe2.fillialId === cloudFillial.id);
    section('6. Heartbeat → station_status online model');
    const hbSvc = new sync_heartbeat_service_1.SyncHeartbeatService(configStub());
    await hbSvc.beat();
    let st = await cloudDS.getRepository(station_status_entity_1.StationStatus).findOne({ where: { fillialId: cloudFillial.id } });
    ok('station_status row created', !!st && !!st.lastHeartbeatAt);
    const firstBeat = st.lastHeartbeatAt;
    await new Promise((r) => setTimeout(r, 1100));
    await hbSvc.beat();
    const stCount = await cloudDS.getRepository(station_status_entity_1.StationStatus).count({ where: { fillialId: cloudFillial.id } });
    st = await cloudDS.getRepository(station_status_entity_1.StationStatus).findOne({ where: { fillialId: cloudFillial.id } });
    ok('heartbeat upserts (no duplicate row)', stCount === 1);
    ok('lastHeartbeatAt refreshed', st.lastHeartbeatAt > firstBeat);
    section('7. syncId backfill for pre-existing NULL rows');
    await edgeDS.query(`INSERT INTO tank_events (type, liters, litersBefore, litersAfter, costAmount, authorId, authorName, version, createdAt, updatedAt) ` +
        `VALUES ('delivery', 10, 0, 0, 0, '9', 'legacy', 1, NOW(), NOW())`);
    let nulls = await edgeDS.query(`SELECT COUNT(*) c FROM tank_events WHERE syncId IS NULL`);
    ok('a NULL-syncId row exists pre-backfill', Number(nulls[0].c) >= 1);
    const bootSvc = new sync_bootstrap_service_1.SyncBootstrapService({ getSync: () => edgeDS, fallbackDb: EDGE_DB });
    await bootSvc.backfill(edgeDS);
    nulls = await edgeDS.query(`SELECT COUNT(*) c FROM tank_events WHERE syncId IS NULL`);
    ok('no NULL syncId rows after backfill', Number(nulls[0].c) === 0);
    await edgeDS.destroy();
    await cloudDS.destroy();
    console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
    process.exit(failed ? 1 : 0);
}
main().catch((e) => {
    console.error('\nFATAL:', e);
    process.exit(1);
});
