import { randomUUID } from 'crypto';
import {
  EntitySubscriberInterface,
  EventSubscriber,
  InsertEvent,
  RecoverEvent,
  RemoveEvent,
  SoftRemoveEvent,
  UpdateEvent,
} from 'typeorm';
import { isEdge } from './sync-role';
import { ownershipOf } from './sync-ownership';
import { isApplyingSync } from './sync-apply-context';
import { OutboxEvent, OutboxOp } from './outbox-event.entity';
import { snapshotColumns } from './sync-payload';

/**
 * Records a transactional outbox row for every station-owned write, so the push
 * worker can replay it to the cloud. The row is written through the TRIGGERING
 * write's queryRunner (`event.queryRunner.manager`), making it atomic with the
 * business write — a crash can't drop a sale's sync event.
 *
 * Gated three ways, each a hard return:
 *   1. role  — only the EDGE records (cloud ingest would otherwise loop).
 *   2. apply — never record rows the pull channel is applying (loop guard).
 *   3. owner — only entities declared @SyncOwned('station').
 */
@EventSubscriber()
export class SyncOutboxSubscriber implements EntitySubscriberInterface {
  afterInsert(event: InsertEvent<any>): Promise<void> | void {
    return this.record(event, 'insert', event.entity, undefined);
  }

  afterUpdate(event: UpdateEvent<any>): Promise<void> | void {
    if (!isEdge) return; // role gate first: off / cloud never build a payload
    const softDeleted =
      (event.updatedColumns?.some((c) => c.propertyName === 'deletedAt') ?? false) &&
      (event.entity as any)?.deletedAt != null;
    return this.record(
      event,
      softDeleted ? 'delete' : 'update',
      this.updatedRow(event),
      event.databaseEntity,
    );
  }

  /** The row as it is AFTER the update: the stored row (`databaseEntity`) with only the
   *  columns TypeORM reports as changed laid over it, plus the generated ones (version,
   *  updatedAt). Needed because `event.entity` is the object save() was called with — on a
   *  PARTIAL save (`repo.save({ id, lifetimeCounterL })`, the 902 backfill of edge 1.0.45)
   *  TypeORM fills every nullable column it did not mention with `null`, not `undefined`,
   *  so a plain snapshot took those nulls for real values and the cloud wiped
   *  shift / operator / tender / reason on 128 sales (2026-11-05). A full save ends up
   *  byte-identical to the old snapshot. Without a stored row or a change list (a
   *  QueryBuilder update, a recover) the entity is used as before. */
  private updatedRow(event: UpdateEvent<any>): Record<string, any> | undefined {
    const entity = event.entity as Record<string, any> | undefined;
    const stored = event.databaseEntity as Record<string, any> | undefined;
    const changed = event.updatedColumns ?? [];
    if (!entity || !stored || changed.length === 0) return entity;
    const row: Record<string, any> = { ...stored };
    for (const col of changed) row[col.propertyName] = entity[col.propertyName];
    for (const col of event.metadata.columns) {
      if (!col.isVersion && !col.isUpdateDate) continue;
      const v = entity[col.propertyName];
      if (v !== undefined && v !== null) row[col.propertyName] = v;
    }
    return row;
  }

  afterSoftRemove(event: SoftRemoveEvent<any>): Promise<void> | void {
    return this.record(event, 'delete', event.entity as any, event.databaseEntity);
  }

  afterRecover(event: RecoverEvent<any>): Promise<void> | void {
    return this.record(event, 'update', event.entity as any, event.databaseEntity);
  }

  /** Hard delete should never happen (soft-delete only), but record it as a
   *  delete if it does so the cloud stays consistent. */
  afterRemove(event: RemoveEvent<any>): Promise<void> | void {
    return this.record(event, 'delete', event.entity as any, event.databaseEntity);
  }

  private async record(
    event: { metadata: any; queryRunner: any },
    op: OutboxOp,
    entity: Record<string, any> | undefined,
    fallback: Record<string, any> | undefined,
  ): Promise<void> {
    if (!isEdge) return;
    if (isApplyingSync()) return;
    const { metadata } = event;
    if (ownershipOf(metadata?.target) !== 'station') return;
    if (!entity && !fallback) return;

    const entitySyncId = entity?.syncId ?? fallback?.syncId;
    if (!entitySyncId) return; // can't sync a row with no stable id

    const payload = snapshotColumns(metadata, entity ?? {}, fallback);
    // Guarantee the join key + ownership marker survive a partial update.
    payload.syncId = entitySyncId;
    if (payload.fillialId === undefined) {
      payload.fillialId = entity?.fillialId ?? fallback?.fillialId ?? null;
    }

    const row: Partial<OutboxEvent> = {
      eventId: randomUUID(),
      entityName: metadata.name,
      entitySyncId,
      fillialId: (payload.fillialId as string | null) ?? null,
      op,
      payload,
      entityVersion: Number(entity?.version ?? fallback?.version ?? 0),
      status: 'pending',
      attempts: 0,
    };
    // Same queryRunner = same transaction as the business write (atomic outbox).
    // insert() avoids re-entering the save() subscriber chain.
    await event.queryRunner.manager.insert(OutboxEvent, row);
  }
}
