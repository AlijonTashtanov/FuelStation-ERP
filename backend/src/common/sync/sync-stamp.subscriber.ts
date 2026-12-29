import { randomUUID } from 'crypto';
import { EntitySubscriberInterface, EventSubscriber, InsertEvent } from 'typeorm';

/**
 * Stamps a globally-unique `syncId` on every inserted row that has the column
 * (i.e. every BaseEntity), unless the caller already set one. Mirrors
 * FillialSubscriber's `beforeInsert` style.
 *
 * App-side generation (not a DB default) is deliberate: MySQL has no portable
 * UUID column default that `synchronize:true` manages, and the outbox subscriber
 * must READ `entity.syncId` synchronously — so it has to exist before the INSERT
 * lands, which only happens if WE set it here in `beforeInsert`.
 *
 * Applied to ALL BaseEntity rows regardless of sync ownership: a stable id is
 * cheap and future-proofs cross-references even for local-only entities.
 */
@EventSubscriber()
export class SyncStampSubscriber implements EntitySubscriberInterface {
  beforeInsert(event: InsertEvent<any>): void {
    const { metadata, entity } = event;
    if (!entity) return;
    const hasSyncId = metadata.columns.some((c) => c.propertyName === 'syncId');
    if (!hasSyncId) return;
    if (entity.syncId == null) entity.syncId = randomUUID();
  }
}
