// @ts-nocheck
/* eslint-disable no-console */
/**
 * Local integration test for the hybrid-offline Sync engine (Faza B).
 *
 * Runs the REAL edge + cloud services against REAL local MySQL (throwaway test
 * DBs), wiring the edge's HTTP calls to the in-process cloud services via a
 * stubbed global fetch — so push / pull / ingest / heartbeat exercise their
 * actual code end-to-end without standing up two HTTP servers.
 *
 * Run:   SYNC_ROLE=edge npx ts-node test/sync-integration.ts
 * (SYNC_ROLE must be set on the command line so the outbox subscriber's role
 *  gate is 'edge' at import time.)
 *
 * Touches ONLY databases prefixed `azs_erp_synctest_` — never the dev/live DBs.
 */
import 'reflect-metadata';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';

dotenv.config();

// --- subscribers + services under test -------------------------------------
import { FillialSubscriber } from '../src/common/subscribers/fillial.subscriber';
import { SyncStampSubscriber } from '../src/common/sync/sync-stamp.subscriber';
import { SyncOutboxSubscriber } from '../src/common/sync/sync-outbox.subscriber';
import { OutboxEvent } from '../src/common/sync/outbox-event.entity';
import { SyncBootstrapService } from '../src/common/sync/sync-bootstrap.service';
import { SYNC_ROLE } from '../src/common/sync/sync-role';
import { TankEvent } from '../src/modules/tank/tank-event.entity';
import { Sale } from '../src/modules/sales/sale.entity';
import { CorporateClient } from '../src/modules/clients/client.entity';
import { Fillial } from '../src/modules/fillials/fillial.entity';
import { Settings } from '../src/modules/settings/settings.entity';
import { StationStatus } from '../src/modules/sync/station-status.entity';
import { ProcessedEvent } from '../src/modules/sync/processed-event.entity';
import { SyncIngestService } from '../src/modules/sync/sync-ingest.service';
import { SyncServerService } from '../src/modules/sync/sync-server.service';
import { SyncPushService } from '../src/modules/sync/sync-push.service';
import { SyncPullService } from '../src/modules/sync/sync-pull.service';
import { SyncHeartbeatService } from '../src/modules/sync/sync-heartbeat.service';
import { StationRequest } from '../src/modules/requests/station-request.entity';
import { StationPolicy } from '../src/modules/station-policy/station-policy.entity';
import { Permission } from '../src/modules/permissions/permission.entity';
import { Role } from '../src/modules/roles/role.entity';
import { snapshotColumns } from '../src/common/sync/sync-payload';
import { RequestsService } from '../src/modules/requests/requests.service';
import { ACTIONS, PermissionsService, RESOURCES } from '../src/modules/permissions/permissions.service';
import { RolesService } from '../src/modules/roles/roles.service';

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
function ok(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}  ${detail}`);
  }
}
function section(t: string) {
  console.log(`\n── ${t} ──`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** `updatedAt` is a second-precision `datetime` and the pull cursor orders by
 *  it — two writes whose order matters must land in different seconds. */
const NEXT_SECOND = 1100;

function makeDS(database: string): DataSource {
  return new DataSource({
    type: 'mysql',
    host: DB.host,
    port: DB.port,
    username: DB.username,
    password: DB.password,
    database,
    charset: 'utf8mb4_unicode_ci',
    synchronize: true,
    entities: ENTITIES,
    subscribers: [FillialSubscriber, SyncStampSubscriber, SyncOutboxSubscriber],
    logging: ['error'],
  });
}

/** Minimal TenantDb stub bound to one DataSource (ingest/server use only .repo). */
function tenantDbStub(ds: DataSource): any {
  return { repo: async (e: any) => ds.getRepository(e), repoSync: (e: any) => ds.getRepository(e) };
}

/** ConfigService stub returning sync env values. */
function configStub(over: Record<string, any> = {}): any {
  const map: Record<string, any> = {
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
  return { get: (k: string) => map[k] };
}

async function recreateDatabases() {
  const admin = new DataSource({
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
  console.log(`SYNC_ROLE=${SYNC_ROLE} (must be 'edge')`);
  if (SYNC_ROLE !== 'edge') {
    console.error('FATAL: run with  SYNC_ROLE=edge npx ts-node test/sync-integration.ts');
    process.exit(2);
  }

  await recreateDatabases();
  const edgeDS = await makeDS(EDGE_DB).initialize();
  const cloudDS = await makeDS(CLOUD_DB).initialize();

  // Cloud + edge branch rows (different bigint ids → exercises cross-DB remap).
  const cloudFillial = await cloudDS.getRepository(Fillial).save(
    cloudDS.getRepository(Fillial).create({ name: 'Cloud Branch', code: 'AZS-1', active: true }),
  );
  const edgeFillial = await edgeDS.getRepository(Fillial).save(
    edgeDS.getRepository(Fillial).create({ name: 'Edge Branch', code: 'AZS-1', active: true }),
  );

  const principal = {
    tenantCode: 'demo',
    tenantDb: CLOUD_DB,
    fillialCode: 'AZS-1',
    fillialId: cloudFillial.id,
  };

  // Cloud-side services (real code, bound to cloudDS).
  const ingestSvc = new SyncIngestService(tenantDbStub(cloudDS));
  const serverSvc = new SyncServerService(tenantDbStub(cloudDS));

  // --- Fake fetch: route edge HTTP calls to in-process cloud services -------
  let failIngestOnce = false;
  (globalThis as any).fetch = async (url: string, init?: any) => {
    const u = new URL(url);
    const p = u.pathname;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    let result: any;
    if (p.endsWith('/ingest')) {
      if (failIngestOnce) {
        failIngestOnce = false;
        return { ok: false, status: 503, json: async () => ({}) };
      }
      result = await ingestSvc.ingest(principal as any, body.events);
    } else if (p.endsWith('/pull-settings')) {
      result = { settings: await serverSvc.pullSettings(principal as any) };
    } else if (p.endsWith('/pull')) {
      result = await serverSvc.pull(
        principal as any,
        u.searchParams.get('entity') || '',
        { lastUpdatedAt: u.searchParams.get('lastUpdatedAt'), lastId: u.searchParams.get('lastId') },
        Number(u.searchParams.get('limit')) || 200,
      );
    } else if (p.endsWith('/heartbeat')) {
      await serverSvc.heartbeat(principal as any, body);
      result = { ok: true };
    } else {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => result };
  };

  const edgeConn = { getSync: () => edgeDS, fallbackDb: EDGE_DB } as any;
  const cfg = configStub();
  const bootstrapReady = { ready: true } as any;

  // =========================================================================
  section('1. Edge: syncId stamp + transactional outbox');
  const teRepo = edgeDS.getRepository(TankEvent);
  const obRepo = edgeDS.getRepository(OutboxEvent);

  const te = await teRepo.save(
    teRepo.create({ type: 'delivery', liters: 100, authorId: '1', authorName: 'tester', fillialId: edgeFillial.id }),
  );
  ok('syncId stamped on insert', !!te.syncId, `syncId=${te.syncId}`);
  let obs = await obRepo.find({ where: { entitySyncId: te.syncId! } });
  ok('outbox row created (insert)', obs.length === 1 && obs[0].op === 'insert');
  ok('outbox payload has syncId', obs[0]?.payload?.syncId === te.syncId);
  ok('outbox payload excludes local id', obs[0]?.payload?.id === undefined);
  ok('outbox entityName = TankEvent', obs[0]?.entityName === 'TankEvent');

  te.supplier = 'ACME';
  await teRepo.save(te);
  obs = await obRepo.find({ where: { entitySyncId: te.syncId!, op: 'update' } });
  ok('outbox row on update', obs.length === 1);

  await teRepo.softRemove(te);
  obs = await obRepo.find({ where: { entitySyncId: te.syncId!, op: 'delete' } });
  ok('outbox row on soft-delete', obs.length === 1);

  // Cloud-owned entity on edge → NO outbox row.
  const spEdge = await edgeDS.getRepository(StationPolicy).save(
    edgeDS.getRepository(StationPolicy).create({ hide902: true, fillialId: edgeFillial.id }),
  );
  const spOutbox = await obRepo.find({ where: { entitySyncId: spEdge.syncId! } });
  ok('cloud-owned entity skips outbox (ownership gate)', spOutbox.length === 0);

  // =========================================================================
  section('2. Cloud ingest: upsert-by-syncId, idempotency, branch remap');
  // Offset the cloud auto-increment so a synced row cannot coincidentally share
  // the edge's local id (both DBs start empty otherwise) — proves the join is by
  // syncId, not id.
  await cloudDS.getRepository(TankEvent).save(
    cloudDS.getRepository(TankEvent).create({ type: 'delivery', liters: 1, authorId: '99', authorName: 'seed', fillialId: cloudFillial.id }),
  );
  const allOutbox = await obRepo.find({ where: { entityName: 'TankEvent' }, order: { createdAt: 'ASC' } });
  const events = allOutbox.map((o) => ({
    eventId: o.eventId,
    entityName: o.entityName,
    entitySyncId: o.entitySyncId,
    op: o.op,
    payload: o.payload,
    entityVersion: o.entityVersion,
  }));
  const res1 = await ingestSvc.ingest(principal as any, events as any);
  ok('all events acked', res1.acked.length === events.length, JSON.stringify(res1.rejected));

  const cloudTe = await cloudDS.getRepository(TankEvent).findOne({
    where: { syncId: te.syncId! },
    withDeleted: true,
  });
  ok('cloud row exists by syncId', !!cloudTe);
  ok('cloud local id differs from edge id', cloudTe && cloudTe.id !== te.id, `cloud=${cloudTe?.id} edge=${te.id}`);
  ok('branch remapped to cloud fillialId', cloudTe?.fillialId === cloudFillial.id, `got ${cloudTe?.fillialId}`);
  ok('soft-delete propagated (deletedAt set)', !!cloudTe?.deletedAt);

  // Idempotency: re-ingest → no duplicates.
  const res2 = await ingestSvc.ingest(principal as any, events as any);
  ok('re-ingest still acked (idempotent)', res2.acked.length === events.length);
  const dupCount = await cloudDS.getRepository(TankEvent).count({ where: { syncId: te.syncId! }, withDeleted: true });
  ok('no duplicate row after re-ingest', dupCount === 1, `count=${dupCount}`);

  // Unknown entity → rejected.
  const resUnknown = await ingestSvc.ingest(principal as any, [
    { eventId: 'evt-unknown', entityName: 'Nope', entitySyncId: 'x', op: 'insert', payload: {} } as any,
  ]);
  ok('unknown entity rejected', resUnknown.rejected.length === 1 && /unknown entity/.test(resUnknown.rejected[0].reason));

  // =========================================================================
  section('3. Pull: cursor + field-merge (preserve edge-derived balances)');
  // A CEO-panel client is minted PENDING on the cloud — only those rows pull
  // (PULL_WHERE); the station adopts them.
  const cloudCC = await cloudDS.getRepository(CorporateClient).save(
    cloudDS.getRepository(CorporateClient).create({
      name: 'Acme Corp', inn: '123', balanceDebt: 5000, totalCharged: 9000, totalPaid: 4000,
      active: true, pending: true, source: 'ceo', fillialId: cloudFillial.id,
    }),
  );
  const pullResp = await serverSvc.pull(principal as any, 'CorporateClient', {}, 200);
  ok('pull returns the client', pullResp.rows.some((r: any) => r.syncId === cloudCC.syncId));
  ok('pull cursor advanced', !!pullResp.cursor.lastUpdatedAt && !!pullResp.cursor.lastId);

  // Pre-seed the SAME client on edge with DIFFERENT (edge-derived) balances.
  await edgeDS.getRepository(CorporateClient).save(
    edgeDS.getRepository(CorporateClient).create({
      syncId: cloudCC.syncId, name: 'Stale Name', balanceDebt: 111, totalCharged: 222, totalPaid: 333,
      active: true, fillialId: edgeFillial.id,
    }),
  );
  const pullSvc = new SyncPullService(edgeConn, cfg);
  await (pullSvc as any).applyRows(CorporateClient, 'CorporateClient', pullResp.rows);
  const mergedCC = await edgeDS.getRepository(CorporateClient).findOne({ where: { syncId: cloudCC.syncId } });
  ok('pull updates master field (name)', mergedCC?.name === 'Acme Corp');
  ok('pull PRESERVES edge balanceDebt', Number(mergedCC?.balanceDebt) === 111, `got ${mergedCC?.balanceDebt}`);
  ok('pull PRESERVES edge totalCharged', Number(mergedCC?.totalCharged) === 222);
  ok('pull remaps fillialId to local', mergedCC?.fillialId === edgeFillial.id, `got ${mergedCC?.fillialId}`);

  // New client (not on edge) → inserted with cloud values intact.
  await (pullSvc as any).applyRows(CorporateClient, 'CorporateClient', [
    { syncId: cloudCC.syncId === 'new' ? 'new2' : 'new-client-sync', name: 'Fresh Co', balanceDebt: 700, totalCharged: 700, totalPaid: 0, active: true },
  ]);
  const freshCC = await edgeDS.getRepository(CorporateClient).findOne({ where: { syncId: 'new-client-sync' } });
  ok('new pulled client inserted', !!freshCC && freshCC.name === 'Fresh Co');
  ok('new client keeps cloud balance', Number(freshCC?.balanceDebt) === 700);

  // =========================================================================
  section('4. Settings pull: authoritative fields only, edge-live preserved');
  // `companyName` is cloud-authoritative; `pricePerLiter` is edge-owned (the pump
  // price is set AT the station) and must never come down.
  await cloudDS.getRepository(Settings).save(
    cloudDS.getRepository(Settings).create({ fillialId: cloudFillial.id, companyName: 'Cloud Co', pricePerLiter: 5000, tankLiters: 999, tankCapacityLiters: 20000 }),
  );
  await edgeDS.getRepository(Settings).save(
    edgeDS.getRepository(Settings).create({ fillialId: edgeFillial.id, companyName: 'Edge Co', pricePerLiter: 3000, tankLiters: 8000, avgCostPerLiter: 4444 }),
  );
  const projected = await serverSvc.pullSettings(principal as any);
  ok('pullSettings returns companyName', projected?.companyName === 'Cloud Co');
  ok('pullSettings EXCLUDES tankLiters + pricePerLiter', projected ? !('tankLiters' in projected) && !('pricePerLiter' in projected) : false);

  await (pullSvc as any).pullSettings();
  const edgeSettings = await edgeDS.getRepository(Settings).findOne({ where: { fillialId: edgeFillial.id } });
  ok('edge companyName updated from cloud', edgeSettings?.companyName === 'Cloud Co', `got ${edgeSettings?.companyName}`);
  ok('edge pricePerLiter preserved', Number(edgeSettings?.pricePerLiter) === 3000, `got ${edgeSettings?.pricePerLiter}`);
  ok('edge tankLiters preserved', Number(edgeSettings?.tankLiters) === 8000, `got ${edgeSettings?.tankLiters}`);
  ok('edge avgCostPerLiter preserved', Number(edgeSettings?.avgCostPerLiter) === 4444);

  // =========================================================================
  section('5. Push worker: drain → cloud, offline backoff → recover');
  // Fresh edge event to push.
  const te2 = await teRepo.save(
    teRepo.create({ type: 'delivery', liters: 50, authorId: '2', authorName: 'pusher', fillialId: edgeFillial.id }),
  );
  const pushSvc = new SyncPushService(edgeConn, cfg, bootstrapReady);

  // Simulate cloud DOWN for the next ingest call.
  failIngestOnce = true;
  await (pushSvc as any).drain();
  let te2Outbox = await obRepo.findOne({ where: { entitySyncId: te2.syncId!, op: 'insert' } });
  ok('outbox stays pending after transport failure', te2Outbox?.status === 'pending');
  ok('attempts incremented + backoff scheduled', (te2Outbox?.attempts ?? 0) >= 1 && !!te2Outbox?.nextAttemptAt);

  // Clear the backoff window so the retry is eligible immediately, then drain.
  await obRepo.update({ id: te2Outbox!.id }, { nextAttemptAt: null });
  await (pushSvc as any).drain();
  te2Outbox = await obRepo.findOne({ where: { entitySyncId: te2.syncId!, op: 'insert' } });
  ok('outbox marked sent after recovery', te2Outbox?.status === 'sent');
  const cloudTe2 = await cloudDS.getRepository(TankEvent).findOne({ where: { syncId: te2.syncId! } });
  ok('pushed row landed in cloud', !!cloudTe2 && cloudTe2.fillialId === cloudFillial.id);

  // =========================================================================
  section('6. Heartbeat → station_status online model');
  const hbSvc = new SyncHeartbeatService(edgeConn, configStub());
  await (hbSvc as any).beat();
  let st = await cloudDS.getRepository(StationStatus).findOne({ where: { fillialId: cloudFillial.id } });
  ok('station_status row created', !!st && !!st.lastHeartbeatAt);
  const firstBeat = st!.lastHeartbeatAt;
  await new Promise((r) => setTimeout(r, 1100));
  await (hbSvc as any).beat();
  const stCount = await cloudDS.getRepository(StationStatus).count({ where: { fillialId: cloudFillial.id } });
  st = await cloudDS.getRepository(StationStatus).findOne({ where: { fillialId: cloudFillial.id } });
  ok('heartbeat upserts (no duplicate row)', stCount === 1);
  ok('lastHeartbeatAt refreshed', st!.lastHeartbeatAt! > firstBeat!);

  // =========================================================================
  section('7. syncId backfill for pre-existing NULL rows');
  // Insert a row with NULL syncId, bypassing the stamp subscriber (raw SQL).
  await edgeDS.query(
    `INSERT INTO tank_events (type, liters, litersBefore, litersAfter, costAmount, authorId, authorName, version, createdAt, updatedAt) ` +
      `VALUES ('delivery', 10, 0, 0, 0, '9', 'legacy', 1, NOW(), NOW())`,
  );
  let nulls = await edgeDS.query(`SELECT COUNT(*) c FROM tank_events WHERE syncId IS NULL`);
  ok('a NULL-syncId row exists pre-backfill', Number(nulls[0].c) >= 1);
  const bootSvc = new SyncBootstrapService({ getSync: () => edgeDS, fallbackDb: EDGE_DB } as any);
  await bootSvc.backfill(edgeDS);
  nulls = await edgeDS.query(`SELECT COUNT(*) c FROM tank_events WHERE syncId IS NULL`);
  ok('no NULL syncId rows after backfill', Number(nulls[0].c) === 0);

  // =========================================================================
  section('8. StationRequest: the station raises, the cloud decides, the station learns (two-way row)');
  const srEdge = edgeDS.getRepository(StationRequest);
  const srCloud = cloudDS.getRepository(StationRequest);
  const sr = await srEdge.save(
    srEdge.create({
      type: 'gas', title: 'Gaz kerak', quantityValue: 5000, quantityUnit: 'liter', priority: 'urgent',
      authorId: '1', authorName: 'operator', status: 'new', source: 'edge', fillialId: edgeFillial.id,
    }),
  );
  await (pushSvc as any).drain();
  let srC = await srCloud.findOne({ where: { syncId: sr.syncId! } });
  ok('8a request pushed to the cloud as new', srC?.status === 'new' && srC?.title === 'Gaz kerak', `got ${srC?.status}`);

  // While it is still `new` the request is the station's to change: a real edit
  // travels through the outbox and lands on the cloud copy.
  sr.title = 'Gaz kerak (tahrir)';
  await srEdge.save(sr);
  await (pushSvc as any).drain();
  srC = await srCloud.findOne({ where: { syncId: sr.syncId! } });
  ok('8a station edit applies while new', srC?.title === 'Gaz kerak (tahrir)' && srC?.status === 'new', `got ${srC?.title}/${srC?.status}`);

  // The CEO panel decides on the CLOUD copy (azs-erp-ceo api/requests/[id]/route.ts).
  await sleep(NEXT_SECOND);
  srC!.status = 'approved';
  srC!.reviewedAt = new Date();
  srC!.reviewedById = '7';
  srC!.reviewedByName = 'CEO: Boss';
  srC!.decisionNote = 'ok';
  await srCloud.save(srC!);

  await (pullSvc as any).pullEntity('StationRequest');
  let srE = await srEdge.findOne({ where: { syncId: sr.syncId! } });
  ok('8b decision pulled to the edge (status)', srE?.status === 'approved', `got ${srE?.status}`);
  ok('8b decision pulled to the edge (reviewer + note)', srE?.reviewedByName === 'CEO: Boss' && srE?.decisionNote === 'ok', `got ${srE?.reviewedByName}/${srE?.decisionNote}`);
  ok('8b station columns preserved on pull', srE?.title === 'Gaz kerak (tahrir)' && Number(srE?.quantityValue) === 5000);
  const srPendingPush = await obRepo.count({ where: { entitySyncId: sr.syncId!, status: 'pending' } });
  ok('8b pull did not enqueue a push (loop guard)', srPendingPush === 0, `pending=${srPendingPush}`);

  // A station whose branch code does not resolve locally (legacy code mismatch)
  // must not get the cloud's branch id written onto its OWN row — the request
  // would vanish from the terminal's branch-scoped list.
  const servedSr = await serverSvc.pull(principal as any, 'StationRequest', {}, 200);
  const strayPull = new SyncPullService(edgeConn, configStub({ SYNC_FILLIAL_CODE: 'NO-SUCH-BRANCH' }));
  await (strayPull as any).applyRows(
    StationRequest,
    'StationRequest',
    servedSr.rows.map((r: any) => ({ ...r, fillialId: '999' })),
  );
  srE = await srEdge.findOne({ where: { syncId: sr.syncId! } });
  ok("8b pull keeps the edge row's own fillialId", srE?.fillialId === edgeFillial.id, `got ${srE?.fillialId}`);

  // The station did not know yet (offline, or a pre-OTA edge that never pulls):
  // it still holds the row as `new` and pushes an edit, then a cancel. A decided
  // request is closed to the station — the cloud acks both and changes nothing.
  await sleep(NEXT_SECOND);
  const stationView = { ...srE, status: 'new', reviewedAt: null, reviewedById: null, reviewedByName: null, decisionNote: null };
  const res8c = await ingestSvc.ingest(principal as any, [
    {
      eventId: `evt-late-edit-${Date.now()}`, entityName: 'StationRequest', entitySyncId: sr.syncId!, op: 'update',
      payload: snapshotColumns(srEdge.metadata, { ...stationView, title: 'Gaz kerak (kech tahrir)' }), entityVersion: 3,
    } as any,
    {
      eventId: `evt-late-cancel-${Date.now()}`, entityName: 'StationRequest', entitySyncId: sr.syncId!, op: 'delete',
      payload: snapshotColumns(srEdge.metadata, { ...stationView, deletedAt: new Date() }), entityVersion: 4,
    } as any,
  ]);
  srC = await srCloud.findOne({ where: { syncId: sr.syncId! } }); // null if the cancel tombstoned it
  ok('8c late station pushes acked', res8c.acked.length === 2, JSON.stringify(res8c.rejected));
  ok('8c cloud keeps the decision', srC?.status === 'approved' && srC?.reviewedByName === 'CEO: Boss', `got ${srC?.status}/${srC?.reviewedByName}`);
  ok('8c a decided request keeps its content', srC?.title === 'Gaz kerak (tahrir)', `got ${srC?.title}`);
  ok('8c a decided request cannot be cancelled by the station', !!srC && srC.deletedAt == null, `got ${srC ? srC.deletedAt : 'row gone'}`);

  // Station clock AHEAD of the cloud (a dead CMOS battery is a real thing): a
  // push stamped a day in the future must neither become the cloud row's clock
  // nor hide the CEO's NEXT decision from the pull cursor.
  const sr2 = await srEdge.save(
    srEdge.create({
      type: 'other', title: 'Ikkinchi', authorId: '1', authorName: 'operator', status: 'new', source: 'edge',
      fillialId: edgeFillial.id,
    }),
  );
  await (pushSvc as any).drain();
  await sleep(NEXT_SECOND);
  const aheadAt = new Date(Date.now() + 24 * 3600_000);
  const res8d = await ingestSvc.ingest(principal as any, [
    {
      eventId: `evt-ahead-${Date.now()}`, entityName: 'StationRequest', entitySyncId: sr2.syncId!, op: 'update',
      payload: snapshotColumns(srEdge.metadata, { ...sr2, title: 'Ikkinchi (tahrir)', updatedAt: aheadAt }), entityVersion: 2,
    } as any,
  ]);
  const sr2C = await srCloud.findOne({ where: { syncId: sr2.syncId! } });
  ok('8d clock-ahead push applied', res8d.acked.length === 1 && sr2C?.title === 'Ikkinchi (tahrir)', `${JSON.stringify(res8d.rejected)} title=${sr2C?.title}`);
  ok('8d cloud keeps its own clock on a station push', !!sr2C && sr2C.updatedAt.getTime() < Date.now() + 60_000, `cloud updatedAt=${sr2C?.updatedAt?.toISOString()}`);
  await (pullSvc as any).pullEntity('StationRequest'); // the cursor moves past the echoed push
  await sleep(NEXT_SECOND);
  sr2C!.status = 'reviewed';
  sr2C!.reviewedAt = new Date();
  sr2C!.reviewedByName = 'CEO: Boss';
  await srCloud.save(sr2C!);
  await (pullSvc as any).pullEntity('StationRequest');
  const sr2E = await srEdge.findOne({ where: { syncId: sr2.syncId! } });
  ok('8d a decision made after the clock-ahead push still reaches the edge', sr2E?.status === 'reviewed', `got ${sr2E?.status}`);
  ok("8d pull never overwrites the station's own columns", sr2E?.title === 'Ikkinchi', `got ${sr2E?.title}`);
  srE = await srEdge.findOne({ where: { syncId: sr.syncId! } });

  // =========================================================================
  section('9. Edge guards: a decided request is read-only at the station');
  const reqSvc = new RequestsService(
    tenantDbStub(edgeDS),
    { findById: async () => ({ fullName: 'operator' }) } as any,
    { emitRequest() {} } as any,
  );
  let threw = '';
  try { await reqSvc.update(srE!.id, { title: 'x' }); } catch (e: any) { threw = e.message; }
  ok('9a edit blocked once decided', threw === 'request_not_new', `got "${threw}"`);
  threw = '';
  try { await reqSvc.remove(srE!.id); } catch (e: any) { threw = e.message; }
  ok('9b delete blocked once decided', threw === 'request_not_new', `got "${threw}"`);
  ok('9b row still there', !!(await srEdge.findOne({ where: { id: srE!.id } })));

  // The amount of a gas request is optional — the operator may not know it.
  let gasReq = await reqSvc.create({ type: 'gas', title: 'Gaz kerak (miqdorsiz)', authorId: '1' });
  ok('9c gas request without an amount', gasReq.quantityValue == null && gasReq.quantityUnit == null, `${gasReq.quantityValue}/${gasReq.quantityUnit}`);
  gasReq = await reqSvc.update(gasReq.id, { quantityValue: 500 });
  ok('9c amount added later gets a unit', Number(gasReq.quantityValue) === 500 && gasReq.quantityUnit === 'liter', `${gasReq.quantityValue}/${gasReq.quantityUnit}`);
  gasReq = await reqSvc.update(gasReq.id, { quantityValue: null });
  ok('9c amount cleared again', gasReq.quantityValue == null && gasReq.quantityUnit == null, `${gasReq.quantityValue}/${gasReq.quantityUnit}`);
  threw = '';
  try { await reqSvc.create({ type: 'gas', title: 'x', quantityValue: 0, authorId: '1' }); } catch (e: any) { threw = e.message; }
  ok('9c a given amount must still be positive', /quantityValue/.test(threw), `got "${threw}"`);

  // …and so is its title: a gas request speaks for itself. Every other kind needs one.
  const bare = await reqSvc.create({ type: 'gas', authorId: '1' });
  ok('9d gas request without a title', bare.title === '' && bare.status === 'new', `"${bare.title}"`);
  const titled = await reqSvc.update(bare.id, { title: '  Gaz 5 tonna ' });
  const untitled = await reqSvc.update(bare.id, { title: '' });
  ok('9d a gas title can be added and cleared', titled.title === 'Gaz 5 tonna' && untitled.title === '', `"${titled.title}" / "${untitled.title}"`);
  threw = '';
  try { await reqSvc.create({ type: 'other', authorId: '1' }); } catch (e: any) { threw = e.message; }
  ok('9d other kinds still need a title', threw === 'title is required', `got "${threw}"`);
  const other = await reqSvc.create({ type: 'other', title: 'Konditsioner', authorId: '1' });
  threw = '';
  try { await reqSvc.update(other.id, { title: ' ' }); } catch (e: any) { threw = e.message; }
  ok('9d …and cannot lose it on an edit', threw === 'title is required', `got "${threw}"`);

  // =========================================================================
  section('10. Permission backfill: a DB seeded before «requests» existed');
  const permRepo = cloudDS.getRepository(Permission);
  const roleRepo = cloudDS.getRepository(Role);
  // Legacy catalogue + roles exactly as a station seeded before 3b5bfcd has them:
  // no requests.* anywhere.
  await permRepo.save(
    RESOURCES.filter((r) => r !== 'requests').flatMap((r) =>
      ACTIONS.map((a) => permRepo.create({ code: `${r}.${a}`, label: `${r} – ${a}`, resource: r, action: a })),
    ),
  );
  await roleRepo.save([
    roleRepo.create({ name: 'Super Admin', systemRole: 'admin', isSuperAdmin: true, permissions: ['*.*'] }),
    roleRepo.create({ name: 'Admin', systemRole: 'admin', permissions: ['sales.*', 'expenses.*'] }),
    roleRepo.create({ name: 'Operator', systemRole: 'operator', permissions: ['sales.read', 'expenses.read'] }),
  ]);
  const permsSvc = new PermissionsService(tenantDbStub(cloudDS));
  const rolesSvc = new RolesService(tenantDbStub(cloudDS));
  const added = await permsSvc.ensureSeed();
  await rolesSvc.ensureSeed(added);
  ok('10a missing catalogue codes inserted', [...(added ?? [])].sort().join() === 'requests.delete,requests.read,requests.write', JSON.stringify(added));
  ok('10a no duplicate catalogue rows', (await permRepo.count()) === RESOURCES.length * ACTIONS.length);
  let opRole = await roleRepo.findOne({ where: { name: 'Operator' } });
  const adRole = await roleRepo.findOne({ where: { name: 'Admin' } });
  ok('10b Operator granted requests.read/write only', opRole?.permissions.includes('requests.read') && opRole?.permissions.includes('requests.write') && !opRole?.permissions.includes('requests.delete'), JSON.stringify(opRole?.permissions));
  ok('10b Admin granted requests.*', adRole?.permissions.includes('requests.*'), JSON.stringify(adRole?.permissions));
  ok('10b existing grants untouched', opRole?.permissions.includes('sales.read') && adRole?.permissions.includes('sales.*'));
  ok('10b missing canonical role still created', !!(await roleRepo.findOne({ where: { name: 'Zapravshik' } })));
  // The station's admin later REMOVES a code → the next boot must not re-grant it.
  opRole!.permissions = opRole!.permissions.filter((c) => c !== 'requests.write');
  await roleRepo.save(opRole!);
  const added2 = await permsSvc.ensureSeed();
  await rolesSvc.ensureSeed(added2);
  opRole = await roleRepo.findOne({ where: { name: 'Operator' } });
  ok('10c second boot adds nothing', (added2 ?? []).length === 0, JSON.stringify(added2));
  ok("10c the admin's removal sticks", !opRole?.permissions.includes('requests.write') && opRole?.permissions.includes('requests.read'), JSON.stringify(opRole?.permissions));

  // =========================================================================
  section('11. Partial save on the edge (902 −1 backfill) keeps the untouched columns on the cloud');
  // The 1.0.45 backfill (removed) saved `{ id, lifetimeCounterL }` ONLY. TypeORM hands the
  // subscriber that partial object with every nullable column it did not mention set to null,
  // so the pushed UPDATE must be built from the stored row + the changed columns — otherwise the
  // cloud copy loses shift / operator / tender / reason (cloud rows with version 2 and NULLs,
  // 128 sales on one tenant between 2026-10-04 and 2026-11-05).
  const edgeSales = edgeDS.getRepository(Sale);
  const sale = await edgeSales.save(
    edgeSales.create({
      fillialId: edgeFillial.id, columnId: '1', columnNumber: 1, shiftId: '26', operatorId: '2', operatorName: 'Saidikromxon',
      clientId: null, vehiclePlate: null, paymentMethod: 'card', payments: null, liters: 33.23, amount: 245902,
      pricePerLiter: 7400, costPerLiter: 0, soldAt: new Date(), reason: 'trk', lifetimeCounterL: null,
    } as any),
  );
  await edgeSales.save({ id: sale.id, lifetimeCounterL: 1734032.78 } as Sale); // the backfill's exact call
  const saleEvents = (await obRepo.find({ where: { entitySyncId: sale.syncId! }, order: { id: 'ASC' } as any })).map((o) => ({
    eventId: o.eventId, entityName: o.entityName, entitySyncId: o.entitySyncId, op: o.op, payload: o.payload, entityVersion: o.entityVersion,
  }));
  ok('11a edge recorded insert + update', saleEvents.map((e) => e.op).join(',') === 'insert,update', saleEvents.map((e) => e.op).join(','));
  const res11 = await ingestSvc.ingest(principal as any, saleEvents as any);
  ok('11b cloud acked both', res11.acked.length === 2, JSON.stringify(res11.rejected));
  const cloudSale = await cloudDS.getRepository(Sale).findOne({ where: { syncId: sale.syncId! } });
  ok('11c cloud row has the backfilled 902', Number(cloudSale?.lifetimeCounterL) === 1734032.78, `902=${cloudSale?.lifetimeCounterL}`);
  ok(
    '11d cloud row KEEPS shift / operator / tender / reason',
    String(cloudSale?.shiftId) === '26' && cloudSale?.operatorName === 'Saidikromxon' && cloudSale?.paymentMethod === 'card' && cloudSale?.reason === 'trk',
    `shiftId=${cloudSale?.shiftId} operator=${cloudSale?.operatorName} pay=${cloudSale?.paymentMethod} reason=${cloudSale?.reason}`,
  );
  const edgeSale = await edgeSales.findOneByOrFail({ id: sale.id } as any);
  ok('11e edge row itself was never damaged', String(edgeSale.shiftId) === '26' && edgeSale.reason === 'trk', `shiftId=${edgeSale.shiftId} reason=${edgeSale.reason}`);

  // =========================================================================
  section('12. One-time repair: the cloud refills only what the backfill wiped, once, never over a CEO edit');
  const mkSale = (n: number, l902: number | null = null) =>
    edgeSales.create({
      fillialId: edgeFillial.id, columnId: '1', columnNumber: 1, shiftId: '26', operatorId: '2', operatorName: 'Saidikromxon',
      clientId: null, vehiclePlate: null, paymentMethod: 'card', payments: null, liters: n, amount: n * 7400,
      pricePerLiter: 7400, costPerLiter: 0, soldAt: new Date(), reason: 'trk', lifetimeCounterL: l902,
    } as any);
  const toEvents = (rows: OutboxEvent[]) =>
    rows.map((o) => ({ eventId: o.eventId, entityName: o.entityName, entitySyncId: o.entitySyncId, op: o.op, payload: o.payload, entityVersion: o.entityVersion }));
  // A: backfilled, its cloud copy wiped.  B: backfilled, wiped, then the CEO set the tender to
  // cash on the cloud.  C: measured, edited on the station (version 2), cloud intact, then the
  // CEO set the tender to click.  D: measured, never edited (version 1).
  const A = await edgeSales.save(mkSale(4.95));
  await edgeSales.save({ id: A.id, lifetimeCounterL: 1734111.55 } as Sale);
  const B = await edgeSales.save(mkSale(6.1));
  await edgeSales.save({ id: B.id, lifetimeCounterL: 1734120.0 } as Sale);
  const C = await edgeSales.save(mkSale(7, 1734127.0));
  await edgeSales.save({ ...(await edgeSales.findOneByOrFail({ id: C.id } as any)), vehiclePlate: '01A777AA' } as any);
  const D = await edgeSales.save(mkSale(5, 1734132.0));
  const ids = [A, B, C, D].map((x) => x.syncId!);
  await ingestSvc.ingest(principal as any, toEvents(await obRepo.find({ where: ids.map((id) => ({ entitySyncId: id })), order: { id: 'ASC' } as any })) as any);
  // What the old push did to A and B, then the CEO-panel tender edits.
  const cloudSales = cloudDS.getRepository(Sale);
  const wipe = { shiftId: null, operatorId: null, operatorName: null, paymentMethod: null, payments: null, reason: null } as any;
  await cloudSales.update({ syncId: A.syncId! }, wipe);
  await cloudSales.update({ syncId: B.syncId! }, wipe);
  await cloudSales.update({ syncId: B.syncId! }, { paymentMethod: 'cash' } as any);
  await cloudSales.update({ syncId: C.syncId! }, { paymentMethod: 'click' } as any);

  const obBefore = await obRepo.count();
  const boot = new SyncBootstrapService(edgeConn);
  const n1 = await boot.repairSales902Columns(edgeDS);
  const n2 = await boot.repairSales902Columns(edgeDS);
  const repairRows = await obRepo.find({ where: { op: 'repair' }, order: { id: 'ASC' } as any });
  const repaired = new Set(repairRows.map((o) => o.entitySyncId));
  // A, B, C and §11's sale are version 2 with a 902 → 4 rows.
  ok('12a first run queues every version ≥ 2 sale with a 902 as op=repair', n1 === 4 && repairRows.length === 4 && (await obRepo.count()) === obBefore + 4, `n1=${n1} repair rows=${repairRows.length}`);
  ok('12b second run is a no-op (marker)', n2 === 0 && (await obRepo.count()) === obBefore + 4, `n2=${n2}`);
  ok('12c a never-edited sale (version 1) is not queued', !repaired.has(D.syncId!) && repaired.has(A.syncId!) && repaired.has(C.syncId!));
  const res12 = await ingestSvc.ingest(principal as any, toEvents(repairRows) as any);
  ok('12d cloud accepted the repair batch', res12.rejected.length === 0 && res12.acked.length === 4, JSON.stringify(res12.rejected));
  const [cA, cB, cC, cD] = await Promise.all(ids.map((id) => cloudSales.findOne({ where: { syncId: id } })));
  ok(
    '12e A restored: shift / operator / tender / reason back, 902 kept',
    String(cA?.shiftId) === '26' && cA?.operatorName === 'Saidikromxon' && cA?.paymentMethod === 'card' && cA?.reason === 'trk' && Number(cA?.lifetimeCounterL) === 1734111.55,
    `shiftId=${cA?.shiftId} operator=${cA?.operatorName} pay=${cA?.paymentMethod} reason=${cA?.reason} 902=${cA?.lifetimeCounterL}`,
  );
  ok(
    "12f B restored but the CEO's tender (cash) stays",
    String(cB?.shiftId) === '26' && cB?.operatorName === 'Saidikromxon' && cB?.reason === 'trk' && cB?.paymentMethod === 'cash',
    `shiftId=${cB?.shiftId} reason=${cB?.reason} pay=${cB?.paymentMethod}`,
  );
  ok(
    "12g C (never damaged) untouched: the CEO's tender (click) stays, the station's edit is there",
    cC?.paymentMethod === 'click' && cC?.vehiclePlate === '01A777AA' && cC?.reason === 'trk',
    `pay=${cC?.paymentMethod} plate=${cC?.vehiclePlate} reason=${cC?.reason}`,
  );
  ok('12h D untouched', cD?.paymentMethod === 'card' && cD?.reason === 'trk');

  // --- teardown ------------------------------------------------------------
  await edgeDS.destroy();
  await cloudDS.destroy();

  console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('\nFATAL:', e);
  process.exit(1);
});
