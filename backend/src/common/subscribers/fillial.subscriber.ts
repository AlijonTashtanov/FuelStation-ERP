import { EntitySubscriberInterface, EventSubscriber, InsertEvent } from 'typeorm';
import { effectiveFillialId } from '../../modules/fillials/fillial-context';

/**
 * Stamps `fillialId` on every inserted business row, unless the caller already
 * set it. The branch is the acting one for the current request (the session
 * user's `fillialId` — see FillialContextInterceptor), falling back to the
 * terminal default for inserts outside a request (bootstrap, cron, serial
 * events). Keeps the ~10 write services untouched — they don't need to know
 * about fillials.
 *
 * Skips the `fillials` table itself (a fillial has no parent fillial) and any
 * entity without a `fillialId` column (Settings, AuditLog).
 */
@EventSubscriber()
export class FillialSubscriber implements EntitySubscriberInterface {
  beforeInsert(event: InsertEvent<any>): void {
    const { metadata, entity } = event;
    if (!entity) return;
    if (metadata.tableName === 'fillials') return;
    const hasFillialColumn = metadata.columns.some((c) => c.propertyName === 'fillialId');
    if (!hasFillialColumn) return;
    if (entity.fillialId == null) {
      const fid = effectiveFillialId();
      if (fid != null) entity.fillialId = fid;
    }
  }
}
