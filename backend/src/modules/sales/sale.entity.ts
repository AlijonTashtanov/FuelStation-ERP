import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/** Real tender types + 'mixed' — a LABEL used on `Sale.paymentMethod` when the
 *  payment was split across several methods (the per-method amounts live in
 *  `Sale.payments`). 'mixed' is never a line method, only the row's summary tag. */
export type PaymentMethod = 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt' | 'mixed';

/** One tender line of a (possibly split) payment. `method` is a real tender
 *  (never 'mixed'/'debt' — splits are for non-corporate sales). Amounts are in
 *  so'm and must sum to the sale's total. */
export interface PaymentLine {
  method: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
  amount: number;
}

@SyncOwned('station')
@Entity('sales')
@Index('idx_sale_shift', ['shiftId'])
@Index('idx_sale_column', ['columnId'])
@Index('idx_sale_operator', ['operatorId'])
@Index('idx_sale_client', ['clientId'])
@Index('idx_sale_at', ['soldAt'])
@Index('idx_sale_payment', ['paymentMethod'])
@Index('idx_sale_fillial_at', ['fillialId', 'soldAt'])
@Index('idx_sale_fuel', ['fuelTypeId'])
// The read-time 902 chain (sales902.ts) walks one column by id: the measured
// neighbour before / after a NULL run and the rows between them.
@Index('idx_sale_column_chain', ['fillialId', 'columnId', 'id'])
export class Sale extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  columnId: string;

  @Column({ type: 'int', default: 0 })
  columnNumber: number;

  /** Benzin ERP: the product sold (fuel_types.id — a per-DB local id, so the
   *  cloud groups by `fuelCode` below instead). NULL on a nozzle with no fuel
   *  type configured and on every pre-feature row. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fuelTypeId: string | null;

  /** Snapshot of the product code / name at the time of sale ("AI-92") —
   *  denormalized like `operatorName`, stable if the product is later renamed
   *  and meaningful across edge and cloud. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  fuelCode: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  fuelName: string | null;

  /** Tank the litres were drawn from (tanks.id, local). NULL = legacy tank. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  tankId: string | null;

  /** Cross-DB companions of fuelTypeId / tankId (their `syncId`s): the local
   *  ids differ between edge and cloud, so the cloud re-resolves both to ITS
   *  local ids on ingest (SYNC_REF_RESOLVERS) — the CEO panel's per-tank stock
   *  depends on it. NULL exactly when the local id is NULL. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  fuelTypeSyncId: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  tankSyncId: string | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  shiftId: string | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  operatorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  operatorName: string | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  clientId: string | null;

  /** Snapshot of the corporate client's name at the time of sale.
   *  Denormalized (matches the same pattern as `operatorName`) so the sales
   *  list can render without joining/looking up clients per row. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  clientName: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  vehiclePlate: string | null;

  /** Null for system-generated Sales (pult-initiated, wire-gap recovery) where
   *  the operator hadn't yet attributed a payment method — admin/operator can
   *  later edit and fill it in. For ERP-initiated Sales the operator always
   *  picks one in the FillingOrderModal so this stays non-null. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  paymentMethod: PaymentMethod | null;

  /** Per-tender breakdown when the payment was split across methods (e.g.
   *  50 000 cash + 150 000 card). Null for the common single-method case —
   *  then `paymentMethod` alone describes the tender. When set, `paymentMethod`
   *  is the summary label ('mixed' for >1 distinct method) and the line amounts
   *  sum to `amount`. Only for non-corporate sales (no debt lines). */
  @Column({ type: 'json', nullable: true })
  payments: PaymentLine[] | null;

  @Column({ type: 'decimal', precision: 12, scale: 3 })
  liters: number;

  @Column({ type: 'decimal', precision: 14, scale: 2 })
  amount: number;

  @Column({ type: 'decimal', precision: 12, scale: 2 })
  pricePerLiter: number;

  /** Wholesale cost basis at the moment of sale, copied from
   *  `Settings.avgCostPerLiter`. Captured per-row so historical COGS stays
   *  accurate even if the running avg changes after the sale. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  costPerLiter: number;

  @Column({ type: 'datetime' })
  soldAt: Date;

  @Column({ type: 'varchar', length: 32, nullable: true })
  reason: string | null;

  /** The column's pult 902 (lifetime counter, L) read at Sbros right AFTER this
   *  fill — the cumulative dispensed total as of this transaction. Stored per
   *  row so the Sales table can show the running counter for audit. Null for
   *  rows recorded before this field existed or when the read failed. */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  lifetimeCounterL: number | null;
}
