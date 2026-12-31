import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/**
 * A fuel product the station sells (AI-80, AI-92, AI-95, DT…). Benzin ERP is
 * multi-product: the retail price lives HERE, per product — not on Settings as
 * in the single-product LPG edition. A nozzle (`FuelColumn`) points at one fuel
 * type and one tank; everything it dispenses is priced from this row.
 *
 * Station-owned: the operator sets the price at the station (it must match the
 * dispenser), and it pushes edge→cloud like PriceHistory.
 */
@SyncOwned('station')
@Entity('fuel_types')
@Index('idx_fuel_type_fillial', ['fillialId'])
export class FuelType extends BaseEntity {
  /** Short code shown on badges and receipts: "AI-92". Unique per fillial
   *  (checked in FuelService — no DB constraint, soft-deleted rows may repeat). */
  @Column({ type: 'varchar', length: 16 })
  code: string;

  @Column({ type: 'varchar', length: 64 })
  name: string;

  /** Badge colour (#rrggbb) so the operator tells products apart at a glance. */
  @Column({ type: 'varchar', length: 16, default: '#2563eb' })
  color: string;

  /** so'm per liter — RETAIL price the customer pays at the pump. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  pricePerLiter: number;

  /** Litres per kilogram of THIS product ("1 kg = ? L": petrol ≈ 1.33, diesel
   *  ≈ 1.19) — the litres ↔ tonnes conversion for its tanks' deliveries. Left empty
   *  → FuelService writes the standard one of the grade (standard-coefficient.ts);
   *  NULL only on rows older than that. Snapshotted onto each tank event. */
  @Column({ type: 'decimal', precision: 6, scale: 4, nullable: true })
  litersPerKg: number | null;

  @Column({ type: 'int', default: 0 })
  sortOrder: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;
}
