import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

export type TankEventType = 'delivery' | 'manual_adjust' | 'inventory';
/** Where a row was ENTERED: at the terminal, or from the CEO panel. */
export type TankEventSource = 'edge' | 'ceo';

@SyncOwned('station')
@Entity('tank_events')
@Index('idx_tank_at', ['createdAt'])
@Index('idx_tank_type', ['type'])
@Index('idx_tank_event_tank', ['tankId'])
export class TankEvent extends BaseEntity {
  @Column({ type: 'varchar', length: 16, default: 'delivery' })
  type: TankEventType;

  /** Benzin ERP: the tank this event moved (tanks.id — a per-DB local id).
   *  NULL = the legacy single Settings tank. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  tankId: string | null;

  /** Cross-DB identity of that tank (tanks.syncId) — the CEO panel names the
   *  tank of a remote entry by it; the station resolves it to its local id. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  tankSyncId: string | null;

  /** Snapshots for display/exports — stable across renames and across DBs. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  tankName: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  fuelCode: string | null;

  @Column({ type: 'decimal', precision: 14, scale: 3 })
  liters: number; // signed: + delivery, - adjustment

  /** Tank level (L) immediately BEFORE this event was applied. */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  litersBefore: number;

  /** Tank level (L) immediately AFTER this event (the new running balance). */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  litersAfter: number;

  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  costAmount: number;

  /** LPG litres-per-kg coefficient (`liters = kg × coef`, e.g. 1.85) in force
   *  when this event was recorded — snapshotted so the tonnes view of history
   *  stays stable after the settings coefficient is later changed (seasonal
   *  mix). NULL on legacy rows → UI falls back to the current settings value. */
  @Column({ type: 'decimal', precision: 6, scale: 4, nullable: true })
  litersPerKg: number | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  supplier: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  documentNumber: string | null;

  @Column({ type: 'bigint', unsigned: true })
  authorId: string;

  @Column({ type: 'varchar', length: 128 })
  authorName: string;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  /** When this row is a reversing entry (storno), the `syncId` of the original
   *  event it cancels. NULL on ordinary events. Lets the UI pair a correction
   *  with its source, hide the "correct" action on storno rows, and refuse a
   *  double-reversal of the same event. Stored as the cross-DB syncId (not the
   *  per-DB bigint id) so the link survives edge→cloud sync. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  reversalOf: string | null;

  /** TRUE on a row the CEO panel inserted remotely (a delivery, a stock-take,
   *  or a storno via `reversalOf`) that this station has not BOOKED yet: its
   *  level fields are 0 and `settings.tankLiters` has not moved. The station is
   *  the ledger's only writer — `TankService.completePending` books the row (avg
   *  cost, atomic level adjust, before/after) and flips this to false in the
   *  same transaction. Pulled cloud→edge only while true (PULL_WHERE). Rows the
   *  station writes itself are never pending. */
  @Column({ type: 'boolean', default: false })
  pending: boolean;

  /** Where the row was ENTERED: 'edge' — the operator at the terminal (the
   *  default, so every row the station writes itself and all history reads
   *  'edge'), or 'ceo' — the director from the CEO panel (such rows arrive as
   *  `pending`). A first-class origin marker for filters/exports; `authorName`
   *  keeps the human-readable "CEO: <name>" prefix for display. */
  @Column({ type: 'varchar', length: 8, default: 'edge' })
  source: TankEventSource;

  /** REMOTE stock-take only (`type='inventory'`, source 'ceo'): the ABSOLUTE
   *  level the director reports as measured. The panel does not know the
   *  ledger, so `liters` stays 0 until this station books the row and derives
   *  the delta against the level AT ENTRY TIME (TankService.completePending).
   *  NULL on every other row — the terminal's own stock-take derives its delta
   *  at write time and never stores the reading. */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  measuredLiters: number | null;
}
