import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

export type ShiftStatus = 'open' | 'closing' | 'closed';

/** Benzin ERP: one tank's ledger level at a shift boundary. Identified by the
 *  tank's `syncId` (the local bigint id differs between edge and cloud); the
 *  number / name / product are display snapshots, stable across later renames. */
export interface ShiftTankSnapshot {
  tankSyncId: string;
  number: number;
  name: string;
  fuelCode: string | null;
  fuelName: string | null;
  liters: number;
}

/** Benzin ERP: one product's retail price (so'm/L) at a shift boundary. */
export interface ShiftPriceSnapshot {
  fuelTypeSyncId: string;
  fuelCode: string;
  fuelName: string;
  pricePerLiter: number;
}

@SyncOwned('station')
@Entity('shifts')
@Index('idx_shift_status', ['status'])
@Index('idx_shift_opened_by', ['openedById'])
@Index('idx_shift_opened_at', ['openedAt'])
export class Shift extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  openedById: string;

  @Column({ type: 'varchar', length: 128 })
  openedByName: string;

  @Column({ type: 'datetime' })
  openedAt: Date;

  /** On-duty operator AFTER one or more handovers within the same open shift.
   *  Null until the first handover — the effective operator is then
   *  `currentOperatorId ?? openedById`. Preserves who originally opened it. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  currentOperatorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  currentOperatorName: string | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  closedById: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  closedByName: string | null;

  @Column({ type: 'datetime', nullable: true })
  closedAt: Date | null;

  @Column({ type: 'varchar', length: 16, default: 'open' })
  status: ShiftStatus;

  /** LEGACY single tank / single price (the Settings fallback a nozzle with no
   *  tank / fuel type uses) at open / close. A configured Benzin station reads
   *  the per-tank / per-product snapshots below instead; these stay 0 there. */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  tankLitersAtOpen: number;

  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  tankLitersAtClose: number;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  pricePerLiterAtOpen: number;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  pricePerLiterAtClose: number;

  /** Benzin ERP: every tank's level at open / close (ShiftsService.snapshotFuel).
   *  NULL on a pre-feature row and on a station with no tanks configured — the
   *  legacy scalars above are then the whole picture. */
  @Column({ type: 'json', nullable: true })
  tanksAtOpen: ShiftTankSnapshot[] | null;

  @Column({ type: 'json', nullable: true })
  tanksAtClose: ShiftTankSnapshot[] | null;

  /** Benzin ERP: every product's retail price at open / close. NULL as above. */
  @Column({ type: 'json', nullable: true })
  pricesAtOpen: ShiftPriceSnapshot[] | null;

  @Column({ type: 'json', nullable: true })
  pricesAtClose: ShiftPriceSnapshot[] | null;

  /** Aggregated totals (denormalized for fast reads) */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  totalLiters: number;

  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  totalAmount: number;

  @Column({ type: 'int', default: 0 })
  totalTransactions: number;

  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  totalExpenses: number;

  /** Wire counter snapshots per column at shift open / close, used for the
   *  virtual "per-shift" pult counter on the dashboard:
   *      virtualShiftLiters = currentWireCounter - pultCountersAtOpen[colId]
   *  Closing snapshot also drives shift-end reconciliation against ERP sales. */
  @Column({ type: 'json', nullable: true })
  pultCountersAtOpen: Record<string, number> | null;

  @Column({ type: 'json', nullable: true })
  pultCountersAtClose: Record<string, number> | null;
}

@SyncOwned('station')
@Entity('shift_comments')
@Index('idx_shift_comment_shift', ['shiftId'])
export class ShiftComment extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  shiftId: string;

  @Column({ type: 'bigint', unsigned: true })
  authorId: string;

  @Column({ type: 'varchar', length: 128 })
  authorName: string;

  @Column({ type: 'text' })
  body: string;
}
