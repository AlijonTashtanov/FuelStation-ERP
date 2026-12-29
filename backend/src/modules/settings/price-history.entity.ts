import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/**
 * Audit trail of retail price (so'm/L) changes. One row is written every time
 * the per-liter price actually changes — through the dedicated price card
 * (`source = 'price-card'`, which also pushes to the pump) or the general
 * settings form (`source = 'settings'`). Captures who changed it and the
 * shift/operator context at that moment, plus the before/after price.
 *
 * Soft-delete + `fillialId` (auto-stamped by FillialSubscriber) come from
 * BaseEntity, so history is per-branch and never hard-deleted.
 *
 * STATION-owned: the price is set locally at each terminal (see
 * SETTINGS_AUTHORITATIVE_FIELDS — `pricePerLiter` is deliberately edge-owned),
 * so its history rows are written on the EDGE and must PUSH edge→cloud like
 * sales. It was originally (wrongly) marked 'cloud'/PULLABLE, which meant the
 * outbox skipped every row and the cloud table stayed empty — the CEO price
 * chart had nothing to draw.
 */
@SyncOwned('station')
@Entity('price_history')
@Index('idx_price_history_created', ['createdAt'])
@Index('idx_price_history_fillial', ['fillialId'])
export class PriceHistory extends BaseEntity {
  /** Price before the change (so'm/L). */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  oldPrice: number;

  /** Price after the change — the new active price (so'm/L). */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  newPrice: number;

  /** Benzin ERP: the product whose price changed (local id — per-DB). NULL on a
   *  change of the legacy single Settings price. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fuelTypeId: string | null;

  /** Snapshot of that product's code ("AI-92") — cross-DB safe, so the cloud
   *  can chart price per product without resolving the local id. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  fuelCode: string | null;

  /** Acting user who triggered the change. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  changedById: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  changedByName: string | null;

  /** Open shift at the time of the change, if any. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  shiftId: string | null;

  /** On-duty operator of that shift (after handovers), else the opener. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  operatorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  operatorName: string | null;

  /** Which path changed the price: 'price-card' (POST /settings/price — pushes
   *  to the dispenser) or 'settings' (PATCH /settings full form). */
  @Column({ type: 'varchar', length: 16, default: 'settings' })
  source: string;
}
