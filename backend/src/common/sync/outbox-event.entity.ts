import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { PK_OPTS } from '../config/db-type';

/** 'repair' = the one-time re-push of sales the 1.0.45 backfill damaged on the cloud
 *  (SyncBootstrapService.repairSales902Columns): the cloud only fills what was wiped. */
export type OutboxOp = 'insert' | 'update' | 'delete' | 'repair';
export type OutboxStatus = 'pending' | 'sent' | 'failed';

/**
 * Transactional outbox. One row per station-owned write, recorded ATOMICALLY
 * with the business write (same queryRunner — see SyncOutboxSubscriber) so a
 * crash never leaves a sale without its sync event. Drained by SyncPushService.
 *
 * NOT a BaseEntity: it has no syncId/fillial stamping of its own and must never
 * recurse into the sync machinery. Local-only bookkeeping.
 */
@Entity('sync_outbox')
@Index('idx_outbox_pending', ['status', 'createdAt'])
@Index('idx_outbox_entity', ['entityName', 'entitySyncId'])
export class OutboxEvent {
  @PrimaryGeneratedColumn(PK_OPTS)
  id: string;

  /** Idempotency key. The cloud dedupes on this, so a re-sent event applies
   *  exactly once. */
  @Column({ type: 'varchar', length: 36, unique: true })
  eventId: string;

  /** Entity class name (e.g. 'Sale'). The cloud maps it back via a static
   *  allowlist (sync-entity-registry) — never a dynamic table lookup. */
  @Column({ type: 'varchar', length: 64 })
  entityName: string;

  /** Target row's globally-unique syncId (the cross-DB join key). */
  @Column({ type: 'varchar', length: 36 })
  entitySyncId: string;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fillialId: string | null;

  @Column({ type: 'varchar', length: 8 })
  op: OutboxOp;

  /** Full column snapshot of the row (mapped columns only — relations and
   *  unmapped fields are excluded, which makes the wire format forward/backward
   *  compatible). The local bigint `id` is deliberately NOT included. */
  @Column({ type: 'json' })
  payload: Record<string, unknown>;

  @Column({ type: 'int', default: 0 })
  entityVersion: number;

  @Column({ type: 'varchar', length: 12, default: 'pending' })
  status: OutboxStatus;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ type: 'datetime', nullable: true })
  nextAttemptAt: Date | null;

  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @CreateDateColumn({ type: 'datetime' })
  createdAt: Date;

  @Column({ type: 'datetime', nullable: true })
  sentAt: Date | null;
}
