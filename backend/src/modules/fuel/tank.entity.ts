import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/**
 * An underground storage tank (rezervuar). One tank holds one fuel type; several
 * nozzles may draw from it. The level is a LEDGER balance exactly like the LPG
 * edition's `settings.tankLiters`: it moves only through FuelService.adjustTank
 * (atomic, unclamped — a negative level is a real deficit the UI shows in red).
 *
 * `liters` and `avgCostPerLiter` are written with targeted raw UPDATEs (no
 * subscriber → no outbox event per sale); the cloud learns the level from the
 * tank events and the heartbeat, not from row pushes.
 */
@SyncOwned('station')
@Entity('tanks')
@Index('idx_tank_fillial', ['fillialId'])
@Index('idx_tank_fuel', ['fuelTypeId'])
export class Tank extends BaseEntity {
  @Column({ type: 'int' })
  number: number;

  @Column({ type: 'varchar', length: 64 })
  name: string;

  /** Local id of the fuel type stored here (per-DB — see fuelTypeSyncId). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fuelTypeId: string | null;

  /** Cross-DB companion of fuelTypeId: the cloud resolves it to ITS local id on
   *  ingest (SYNC_REF_RESOLVERS). Stamped by FuelService whenever fuelTypeId is set. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  fuelTypeSyncId: string | null;

  @Column({ type: 'decimal', precision: 14, scale: 3, default: 10000 })
  capacityLiters: number;

  /** Current level in liters (ledger balance, may go negative). */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  liters: number;

  /** Low-level warning threshold in liters. 0 = no warning. */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  minLevelLiters: number;

  /** so'm per liter — WHOLESALE weighted-average cost of the fuel currently in
   *  this tank; rolled forward on every delivery, snapshotted onto each sale. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  avgCostPerLiter: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;
}
