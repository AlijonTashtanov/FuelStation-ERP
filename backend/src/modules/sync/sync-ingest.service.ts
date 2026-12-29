import { Injectable, Logger } from '@nestjs/common';
import { TenantDb } from '../../common/tenant/tenant-db';
import { runWithTenant } from '../../common/tenant/tenant-context';
import { pickKnownColumns } from '../../common/sync/sync-payload';
import {
  ingestDropColumnsFor,
  ingestTargetFor,
  refResolversFor,
  stationWriteClosed,
} from './sync-entity-registry';
import { ProcessedEvent } from './processed-event.entity';
import { StationPrincipal } from './station-token.guard';

export interface IngestEvent {
  eventId: string;
  entityName: string;
  entitySyncId: string;
  op: 'insert' | 'update' | 'delete' | 'repair';
  payload: Record<string, any>;
  entityVersion?: number;
}

export interface IngestResult {
  acked: string[];
  rejected: Array<{ eventId: string; reason: string }>;
}

/**
 * Cloud-side application of edge outbox events into the station's tenant DB.
 *
 * Guarantees: idempotent (a `sync_processed_events` ledger dedupes re-sends),
 * ownership-enforced (a station may only write its own branch's rows), and
 * version-tolerant (unknown columns are dropped). Writes go through `insert`/
 * `update` (NOT `save`), which bypass the entity subscribers — so ingest never
 * re-emits an outbox row even if the role gate were ever misconfigured.
 *
 * Upsert is done MANUALLY (find-by-syncId → update|insert) rather than
 * `repo.upsert(['syncId'])`, so it does not depend on the unique syncId index
 * (deferred to a later release). A single station pushes its own rows serially,
 * so the find→write window is not a practical race; the ledger is the backstop.
 */
/** Max events applied in a single ingest request — bounds the per-call work so an
 *  authenticated station (even with a stolen token) can't amplify into an
 *  unbounded write storm. The edge pushes in batches well under this. */
const MAX_INGEST_EVENTS = 1000;

/** Columns the 1.0.45 backfill wiped on cloud sale copies (its partial save pushed them as null). */
const SALE_WIPED_COLUMNS = ['shiftId', 'operatorId', 'operatorName', 'clientId', 'clientName', 'vehiclePlate', 'reason'];

/** The patch an op='repair' event may apply to an existing cloud row, or null for none.
 *  Only a DAMAGED sale is touched — reason NULL, which no sale is ever written with (every
 *  insert path sets 'pos' / 'trk' / 'lost'; owner's count 2026-11-05: 0 such rows with
 *  version 1) — and only its columns that are still NULL, so nothing set on the cloud since
 *  (a CEO-panel edit) is overwritten. The tender travels as a pair: when the CEO panel has
 *  already set a payment method on the row, both it and the split stay as the CEO left them. */
function repairFill(entityName: string, existing: Record<string, any>, data: Record<string, any>): Record<string, unknown> | null {
  if (entityName !== 'Sale' || existing.reason != null) return null;
  const patch: Record<string, unknown> = {};
  for (const k of SALE_WIPED_COLUMNS) {
    if (existing[k] == null && data[k] != null) patch[k] = data[k];
  }
  if (existing.paymentMethod == null && data.paymentMethod != null) {
    patch.paymentMethod = data.paymentMethod;
    if (existing.payments == null && data.payments != null) patch.payments = data.payments;
  }
  return Object.keys(patch).length ? patch : null;
}

@Injectable()
export class SyncIngestService {
  private readonly log = new Logger('SyncIngest');
  /** Same threshold as the HTTP slow log, so the two lines appear together. Read
   *  here (not at module load) so it sees the .env ConfigModule has loaded. */
  private readonly slowMs = Number(process.env.HTTP_SLOW_MS || 1000);

  constructor(private readonly tdb: TenantDb) {}

  async ingest(principal: StationPrincipal, events: IngestEvent[]): Promise<IngestResult> {
    const result: IngestResult = { acked: [], rejected: [] };
    const overflow = events.length > MAX_INGEST_EVENTS ? events.slice(MAX_INGEST_EVENTS) : [];
    const batch = overflow.length ? events.slice(0, MAX_INGEST_EVENTS) : events;
    for (const ev of overflow) {
      result.rejected.push({ eventId: ev?.eventId ?? 'unknown', reason: 'batch_too_large' });
    }
    const t0 = Date.now();
    await runWithTenant(principal.tenantDb, async () => {
      for (const ev of batch) {
        try {
          await this.applyOne(principal, ev);
          result.acked.push(ev.eventId);
        } catch (e: any) {
          result.rejected.push({ eventId: ev.eventId, reason: e?.message ?? 'error' });
        }
      }
    });
    // The HTTP slow-log line (`POST /api/sync/ingest → 201 1200ms`) carries neither
    // the station nor the batch size — log them here when a batch is slow, so a
    // slow ingest is diagnosable from pm2 alone.
    const ms = Date.now() - t0;
    if (ms >= this.slowMs) {
      this.log.warn(
        `${principal.tenantCode}/${principal.fillialCode}: ${batch.length} events applied in ${ms} ms ` +
          `(acked ${result.acked.length}, rejected ${result.rejected.length})`,
      );
    }
    return result;
  }

  private async applyOne(principal: StationPrincipal, ev: IngestEvent): Promise<void> {
    const target = ingestTargetFor(ev.entityName);
    if (!target) throw new Error(`unknown entity ${ev.entityName}`);

    const repo = await this.tdb.repo(target);

    // Idempotency — already applied?
    const processedRepo = await this.tdb.repo(ProcessedEvent);
    const seen = await processedRepo.findOne({ where: { eventId: ev.eventId } });
    if (seen) return; // ack without reapplying

    const data = pickKnownColumns(repo.metadata, ev.payload);
    data.syncId = ev.entitySyncId; // hard-guarantee the join key
    // Two-way row (CLOUD_OWNED_COLUMNS): the panel's decision columns and the
    // cloud's own row clock never come from the station.
    for (const k of ingestDropColumnsFor(ev.entityName)) delete data[k];

    // Ownership + cross-DB branch remap: the station is authenticated as exactly
    // ONE branch, so every row it pushes belongs to that branch. The edge's
    // bigint `fillialId` is meaningless in the cloud DB (different id space), so
    // we STAMP the cloud-side fillialId here. This both remaps the branch id
    // across DBs AND enforces ownership (a station cannot write another branch).
    // The upsert lookup is ALSO scoped by fillialId, so a station can never read
    // or overwrite a row it doesn't own — even one whose syncId it somehow learned
    // (defense-in-depth on top of the unguessable UUID).
    const hasFillial = !!repo.metadata.findColumnWithPropertyName('fillialId');
    if (hasFillial) data.fillialId = principal.fillialId;

    // Cross-DB FK resolution: a referenced entity's bigint id is per-DB and
    // meaningless here, so the edge carries the target's stable syncId in a
    // companion column (e.g. ClientVehicle.clientSyncId). Translate it into the
    // cloud's LOCAL id and stamp the real FK column, so joins on this side point
    // at the right row. The referrer is pushed AFTER the referenced row (outbox
    // order), so it normally exists; if not, reject → the edge re-pushes it next
    // cycle once the parent has landed.
    for (const r of refResolversFor(ev.entityName)) {
      const refSyncId = (data as any)[r.syncIdField];
      if (refSyncId == null) continue; // no reference carried (legacy row) — leave as-is
      const refRepo = await this.tdb.repo(r.target);
      const refWhere: any = { syncId: refSyncId };
      if (refRepo.metadata.findColumnWithPropertyName('fillialId')) {
        refWhere.fillialId = principal.fillialId;
      }
      const ref = await refRepo.findOne({ where: refWhere, withDeleted: true });
      if (!ref) {
        throw new Error(
          `unresolved ${r.syncIdField}=${refSyncId} for ${ev.entityName} — referenced row not synced yet`,
        );
      }
      (data as any)[r.fkField] = (ref as any).id;
    }

    const where: any = hasFillial
      ? { syncId: ev.entitySyncId, fillialId: principal.fillialId }
      : { syncId: ev.entitySyncId };
    const existing = await repo.findOne({ where, withDeleted: true });
    if (existing && ev.op === 'repair') {
      const patch = repairFill(ev.entityName, existing as any, data);
      if (patch) await repo.update({ id: (existing as any).id }, patch as any);
    } else if (existing) {
      if (stationWriteClosed(ev.entityName, existing as any)) {
        // The panel has already decided on this row (STATION_WRITABLE_WHILE):
        // ack so the station's outbox drains, change nothing.
        this.log.warn(
          `${ev.entityName} ${ev.entitySyncId}: ${ev.op} from ${principal.tenantCode}/${principal.fillialCode} ignored — the row is closed to the station`,
        );
      } else {
        await repo.update({ id: (existing as any).id }, data as any);
      }
    } else {
      await repo.insert(data as any);
    }

    await processedRepo
      .insert({ eventId: ev.eventId, entityName: ev.entityName, processedAt: new Date() })
      .catch(() => undefined); // concurrent duplicate — the write above was idempotent anyway
  }
}
