import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/** What triggered the event:
 *  - `counter_drop`    — the 902 lifetime counter read BELOW the highest ever
 *    seen. Strongest board-swap signal (genuine counters never decrease).
 *  - `tank_mismatch`   — at shift close, the tank-level drop didn't match the
 *    total the columns reported dispensing (independent cross-check).
 *  - `board_replaced`  — an admin recorded a LEGITIMATE board replacement; this
 *    re-baselines the counters and resolves any open `counter_drop`. */
export type DeviceEventType = 'counter_drop' | 'tank_mismatch' | 'board_replaced';
export type DeviceEventSeverity = 'info' | 'warn' | 'critical';

@SyncOwned('station')
@Entity('column_device_events')
@Index('idx_cde_column', ['columnId'])
@Index('idx_cde_resolved', ['resolvedAt'])
@Index('idx_cde_shift', ['shiftId'])
@Index('idx_cde_sale', ['saleId'])
export class ColumnDeviceEvent extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  columnId: string;

  @Column({ type: 'int' })
  columnNumber: number;

  // ── Trace anchors — who/when/what was active at the moment of the event, so
  // an event can be traced straight to the shift / operator / last sale. ──
  /** The open shift at the moment of the event (null if none). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  shiftId: string | null;

  /** The on-duty operator at the moment of the event. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  operatorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  operatorName: string | null;

  /** The most recent Sale on this column at the moment of the event — the last
   *  recorded transaction before the discontinuity (the trace start point). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  saleId: string | null;

  @Column({ type: 'varchar', length: 24 })
  type: DeviceEventType;

  @Column({ type: 'varchar', length: 12, default: 'warn' })
  severity: DeviceEventSeverity;

  /** 902 (lifetime) before / after the discontinuity, for the audit trail. */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  lifetimeBefore: number | null;

  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  lifetimeAfter: number | null;

  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  deltaL: number | null;

  /** Human-readable detail (auto-generated). */
  @Column({ type: 'varchar', length: 500, nullable: true })
  detail: string | null;

  /** An open (unresolved) CRITICAL event blocks fills on the column until an
   *  admin resolves it (or records a legitimate board replacement). */
  @Column({ type: 'datetime', nullable: true })
  resolvedAt: Date | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  resolvedById: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  resolvedByName: string | null;

  /** Operator/admin note added when resolving. */
  @Column({ type: 'text', nullable: true })
  note: string | null;
}
