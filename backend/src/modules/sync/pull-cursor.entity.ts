import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Edge-side pull cursor — the high-water mark per cloud-authoritative entity.
 * The cursor is a composite `(updatedAt, id)` so it is monotonic and tie-safe
 * even when many rows share an `updatedAt`. Local-only bookkeeping.
 */
@Entity('sync_pull_cursor')
export class PullCursor {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  entityName: string;

  @Column({ type: 'datetime', nullable: true })
  lastUpdatedAt: Date | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  lastId: string | null;

  @UpdateDateColumn({ type: 'datetime' })
  updatedAt: Date;
}
