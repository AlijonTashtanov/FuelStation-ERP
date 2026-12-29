import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Cloud-side idempotency ledger. One row per applied outbox `eventId`, so a
 * re-sent event (push retry after a timeout) is recognized and skipped. Lives in
 * each tenant DB.
 */
@Entity('sync_processed_events')
export class ProcessedEvent {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  eventId: string;

  @Column({ type: 'varchar', length: 64 })
  entityName: string;

  @Column({ type: 'datetime' })
  processedAt: Date;
}
