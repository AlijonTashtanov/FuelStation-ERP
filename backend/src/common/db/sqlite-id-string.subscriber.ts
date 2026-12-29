import { EntitySubscriberInterface, EventSubscriber, InsertEvent, LoadEvent } from 'typeorm';

/**
 * SQLite (edge) returns INTEGER primary keys as JS numbers, but the whole app
 * treats ids as STRINGS (MySQL's mysql2 returns bigint as string). To keep ONE
 * code path that behaves identically on both engines, this subscriber coerces
 * primary-key + bigint columns back to strings after load/insert.
 *
 * Registered ONLY on the SQLCipher DataSource (see TenantConnectionService.
 * sqliteOptions), so MySQL is unaffected.
 */
@EventSubscriber()
export class SqliteIdStringSubscriber implements EntitySubscriberInterface {
  afterLoad(entity: any, event?: LoadEvent<any>): void {
    this.stringify(entity, event?.metadata);
  }

  afterInsert(event: InsertEvent<any>): void {
    this.stringify(event.entity, event.metadata);
  }

  private stringify(entity: any, metadata: any): void {
    if (!entity || !metadata) return;
    for (const col of metadata.columns) {
      if (col.isPrimary || col.type === 'bigint') {
        const v = entity[col.propertyName];
        if (typeof v === 'number') entity[col.propertyName] = String(v);
      }
    }
  }
}
