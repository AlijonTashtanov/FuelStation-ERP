// @ts-nocheck
/* eslint-disable no-console */
/**
 * Station policy smoke test — the owner's (CEO panel) station rules on the edge.
 *
 *  1. Pure floor math (historyFloor / clampToFloor / fmtLocal): rolling months
 *     incl. month-end clamping, fixed date, both (stricter wins), none.
 *  2. Registry wiring: StationPolicy is cloud-owned AND pullable.
 *  3. The edge path on an ENCRYPTED SQLite file: a cloud snapshot of the row →
 *     JSON wire → pickKnownColumns → insert (the column mapping
 *     SyncPullService.applyRows performs; the sync-apply context, subscribers
 *     and the real branch remap are not exercised here) →
 *     StationPolicyService.get()/clampFrom() read it back; the datetime instant
 *     is asserted raw, booleans/ints through the service's normalisation.
 *  4. The floor never cuts the live shift (capped at the open shift's start)
 *     and never lies in the future (capped at today).
 *  5. No row → defaults (byte-identical behaviour); an unreadable table →
 *     defaults (fail-open); the Statistics guard.
 *
 *   DB_DRIVER=sqlcipher npx ts-node --transpile-only test/station-policy-smoke.ts
 * (DB_DRIVER must be set so PK_OPTS resolves to INTEGER at import time.)
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, rmSync } from 'fs';
import assert from 'assert';

const cipher = require('better-sqlite3-multiple-ciphers');

import { StationPolicy } from '../src/modules/station-policy/station-policy.entity';
import {
  StationPolicyService,
  historyFloor,
  clampToFloor,
  fmtLocal,
} from '../src/modules/station-policy/station-policy.service';
import { StatisticsHiddenGuard } from '../src/modules/station-policy/station-policy.guard';
import { Shift, ShiftComment } from '../src/modules/shifts/shift.entity';
import { ownershipOf } from '../src/common/sync/sync-ownership';
import { PULLABLE, PULLABLE_NAMES } from '../src/modules/sync/sync-entity-registry';
import { snapshotColumns, pickKnownColumns } from '../src/common/sync/sync-payload';

const DB_PATH = join(tmpdir(), `azs-station-policy-${Date.now()}.db`);
let passed = 0;
function ok(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    });
}
const DEFAULTS = { hide902: false, hideStatistics: false, historyFloor: null };

async function main() {
  if (String(process.env.DB_DRIVER).toLowerCase() !== 'sqlcipher') {
    console.error('Run with: DB_DRIVER=sqlcipher npx ts-node --transpile-only test/station-policy-smoke.ts');
    process.exit(2);
  }

  console.log('1) floor math');
  // A fixed "now" so the expectations are exact: 2026-09-26 14:35:10 local.
  const now = new Date(2026, 8, 26, 14, 35, 10);
  await ok('no bounds → null', () => {
    assert.strictEqual(historyFloor({ historyMonths: null, historyFrom: null }, now), null);
    assert.strictEqual(historyFloor({ historyMonths: 0, historyFrom: null }, now), null);
    assert.strictEqual(historyFloor({ historyMonths: -3, historyFrom: null }, now), null);
  });
  await ok('1 month → start of the local day one month back', () => {
    const f = historyFloor({ historyMonths: 1, historyFrom: null }, now);
    assert.strictEqual(fmtLocal(f), '2026-08-26 00:00:00');
  });
  await ok('3 months', () => {
    const f = historyFloor({ historyMonths: 3, historyFrom: null }, now);
    assert.strictEqual(fmtLocal(f), '2026-06-26 00:00:00');
  });
  await ok('month-end: 1 month before Mar 31 is Feb 28, before Jan 31 is Dec 31 (year wrap)', () => {
    const mar31 = new Date(2026, 2, 31, 9, 0, 0);
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 1, historyFrom: null }, mar31)), '2026-02-28 00:00:00');
    const jan31 = new Date(2026, 0, 31, 9, 0, 0);
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 1, historyFrom: null }, jan31)), '2025-12-31 00:00:00');
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 2, historyFrom: null }, mar31)), '2026-01-31 00:00:00');
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 1.9, historyFrom: null }, mar31)), '2026-02-28 00:00:00');
  });
  await ok('fixed date only → that instant', () => {
    const fixed = new Date(2026, 0, 15, 0, 0, 0);
    const f = historyFloor({ historyMonths: null, historyFrom: fixed }, now);
    assert.strictEqual(f.getTime(), fixed.getTime());
  });
  await ok('both → the LATER (stricter) one wins, either way round', () => {
    const early = new Date(2026, 0, 15);
    const late = new Date(2026, 8, 20);
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 1, historyFrom: early }, now)), '2026-08-26 00:00:00');
    assert.strictEqual(fmtLocal(historyFloor({ historyMonths: 1, historyFrom: late }, now)), '2026-09-20 00:00:00');
  });
  await ok('fixed date as an ISO string (the wire form) is accepted; garbage ignored', () => {
    const f = historyFloor({ historyMonths: null, historyFrom: '2026-02-01T00:00:00.000Z' as any }, now);
    assert.strictEqual(f.getTime(), new Date('2026-02-01T00:00:00.000Z').getTime());
    assert.strictEqual(historyFloor({ historyMonths: null, historyFrom: 'nope' as any }, now), null);
  });
  await ok('clampToFloor: earlier → floor, later → same, missing/invalid/no floor → untouched', () => {
    const floor = new Date(2026, 7, 26);
    const early = new Date(2020, 0, 1);
    const later = new Date(2026, 8, 1);
    assert.strictEqual(clampToFloor(early, floor), floor);
    assert.strictEqual(clampToFloor(later, floor), later);
    assert.strictEqual(clampToFloor(undefined, floor), undefined);
    const invalid = new Date('nope');
    assert.strictEqual(clampToFloor(invalid, floor), invalid);
    assert.strictEqual(clampToFloor(early, null), early);
  });
  await ok('fmtLocal pads', () => {
    assert.strictEqual(fmtLocal(new Date(2026, 0, 5, 3, 4, 9)), '2026-01-05 03:04:09');
  });

  console.log('2) registry wiring');
  await ok('StationPolicy is @SyncOwned(cloud) and PULLABLE', () => {
    assert.strictEqual(ownershipOf(StationPolicy), 'cloud');
    assert.strictEqual(PULLABLE.StationPolicy, StationPolicy);
    assert.ok(PULLABLE_NAMES.includes('StationPolicy'));
  });

  console.log('3) encrypted SQLite round-trip through the pull wire format');
  if (existsSync(DB_PATH)) rmSync(DB_PATH);
  const ds = new DataSource({
    type: 'better-sqlite3',
    database: DB_PATH,
    driver: cipher,
    prepareDatabase: (db: any) => {
      db.pragma(`cipher='sqlcipher'`);
      db.pragma(`key='station-policy-smoke'`);
    },
    entities: [StationPolicy, Shift, ShiftComment],
    synchronize: true,
  });
  await ds.initialize();
  const repo = ds.getRepository(StationPolicy);
  const shifts = ds.getRepository(Shift);
  // A fake TenantDb: the service only needs repoSync(entity).
  const svc = new StationPolicyService({ repoSync: (e: any) => ds.getRepository(e) } as any);

  await ok('no row → defaults; clampFrom passes through', async () => {
    assert.deepStrictEqual(await svc.get(), DEFAULTS);
    const d = new Date(2020, 0, 1);
    assert.strictEqual(await svc.clampFrom(d), d);
    assert.strictEqual(await svc.clampFrom(undefined), undefined);
    assert.strictEqual(await svc.historyFloor(), null);
  });

  // What the cloud serves: snapshotColumns of the panel-written row, JSON'd.
  const fixed = new Date('2026-03-01T00:00:00+05:00');
  const cloudRow = {
    id: '77',
    fillialId: null, // tenant-wide row
    syncId: '11111111-2222-3333-4444-555555555555',
    hide902: true,
    hideStatistics: true,
    historyMonths: 2,
    historyFrom: fixed,
    actorId: 'ceo-1',
    actorName: 'Egasi',
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    version: 1,
  };
  await ok('applyRows column mapping: snapshot → JSON → pickKnownColumns → insert', async () => {
    const wire = JSON.parse(JSON.stringify(snapshotColumns(repo.metadata, cloudRow)));
    assert.strictEqual(typeof wire.historyFrom, 'string'); // ISO on the wire
    const data: any = pickKnownColumns(repo.metadata, { ...wire, syncId: cloudRow.syncId });
    assert.ok(data.historyFrom instanceof Date, 'datetime coerced back to Date');
    data.fillialId = '1'; // stands in for the edge's local-branch remap
    await repo.insert(data);
  });

  await ok('service reads it back (datetime instant raw; booleans/int normalised)', async () => {
    const v = await svc.get();
    assert.strictEqual(v.hide902, true);
    assert.strictEqual(v.hideStatistics, true);
    assert.ok(v.historyFloor instanceof Date);
    // 2 months back vs the fixed 2026-03-01 — whichever is later. `now` is read
    // inside the service; recomputing here can only differ across midnight.
    const expected = historyFloor({ historyMonths: 2, historyFrom: fixed }, new Date());
    assert.strictEqual(v.historyFloor.getTime(), expected.getTime());
    const stored = await repo.findOne({ where: { syncId: cloudRow.syncId } });
    assert.strictEqual(stored.historyFrom.getTime(), fixed.getTime(), 'instant survives SQLite');
    assert.strictEqual(Number(stored.historyMonths), 2);
  });

  await ok('clampFrom: earlier → floor, later → untouched, invalid → untouched', async () => {
    const floor = await svc.historyFloor();
    const early = new Date(2020, 0, 1);
    assert.strictEqual((await svc.clampFrom(early)).getTime(), floor.getTime());
    const later = new Date(floor.getTime() + 86_400_000);
    assert.strictEqual(await svc.clampFrom(later), later);
    const invalid = new Date('nope');
    assert.strictEqual(await svc.clampFrom(invalid), invalid);
  });

  console.log('4) the floor never cuts the live shift, never lies in the future');
  const shiftRow = (openedAt: Date, status: string) => ({
    syncId: `shift-${status}-${openedAt.getTime()}`,
    fillialId: '1',
    openedById: '1',
    openedByName: 'op',
    openedAt,
    status,
  });
  await ok('a CLOSED shift older than the floor does not move it', async () => {
    const before = await svc.historyFloor();
    await shifts.insert(shiftRow(new Date(2025, 0, 1), 'closed'));
    assert.strictEqual((await svc.historyFloor()).getTime(), before.getTime());
  });
  await ok('an OPEN shift older than the floor caps it at the shift start', async () => {
    const opened = new Date(2025, 5, 10, 8, 0, 0);
    await shifts.insert(shiftRow(opened, 'open'));
    assert.strictEqual((await svc.historyFloor()).getTime(), opened.getTime());
    await shifts.update({ status: 'open' }, { status: 'closed' });
    assert.notStrictEqual((await svc.historyFloor()).getTime(), opened.getTime(), 'cap lifts once closed');
  });
  await ok('a CLOSING shift caps it too (mid-close is still live)', async () => {
    const opened = new Date(2025, 6, 1, 8, 0, 0);
    await shifts.insert(shiftRow(opened, 'closing'));
    assert.strictEqual((await svc.historyFloor()).getTime(), opened.getTime());
    await shifts.update({ status: 'closing' }, { status: 'closed' });
  });
  await ok('a floor in the future is capped at the start of today', async () => {
    const future = new Date(Date.now() + 30 * 86_400_000);
    await repo.update({ syncId: cloudRow.syncId }, { historyMonths: null, historyFrom: future });
    const f = await svc.historyFloor();
    const t = new Date();
    assert.strictEqual(f.getTime(), new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime());
    await repo.update({ syncId: cloudRow.syncId }, { historyMonths: 2, historyFrom: fixed });
  });

  console.log('5) switching off, fail-open, guard, soft-delete');
  await ok('switching a rule OFF re-applies (update by syncId, like the pull does)', async () => {
    const existing = await repo.findOne({ where: { syncId: cloudRow.syncId }, withDeleted: true });
    await repo.update(
      { id: existing.id },
      { hide902: false, hideStatistics: false, historyMonths: null, historyFrom: null },
    );
    assert.deepStrictEqual(await svc.get(), DEFAULTS);
  });

  await ok('unreadable table → defaults (fail-open)', async () => {
    const broken = new StationPolicyService({
      repoSync: () => ({ findOne: async () => { throw new Error('no such table'); } }),
    } as any);
    assert.deepStrictEqual(await broken.get(), DEFAULTS);
  });

  await ok('StatisticsHiddenGuard: 403 while hidden, passes otherwise', async () => {
    const guard = new StatisticsHiddenGuard(svc);
    assert.strictEqual(await guard.canActivate(), true);
    await repo.update({ syncId: cloudRow.syncId }, { hideStatistics: true });
    await assert.rejects(() => guard.canActivate(), (e: any) => e.message === 'statistics_hidden');
    await repo.update({ syncId: cloudRow.syncId }, { hideStatistics: false });
    assert.strictEqual(await guard.canActivate(), true);
  });

  await ok('a soft-deleted row is ignored (defence in depth)', async () => {
    await repo.update({ syncId: cloudRow.syncId }, { hide902: true });
    await repo.softDelete({ syncId: cloudRow.syncId });
    assert.strictEqual((await svc.get()).hide902, false);
  });

  await ds.destroy();
  try { rmSync(DB_PATH); } catch {}
  console.log(`\n=== RESULT: station policy smoke PASS (${passed} checks) ===`);
  process.exit(0);
}

main().catch((e) => {
  console.error('\nFATAL:', e && e.stack ? e.stack : e);
  try { rmSync(DB_PATH); } catch {}
  process.exit(1);
});
