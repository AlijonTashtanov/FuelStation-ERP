import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

@SyncOwned('station')
@Entity('client_refuels')
@Index('idx_refuel_client', ['clientId'])
@Index('idx_refuel_at', ['filledAt'])
@Index('idx_refuel_status', ['paymentStatus'])
@Index('idx_refuel_plate', ['vehiclePlate'])
@Index('idx_refuel_fillial_at', ['fillialId', 'filledAt'])
@Index('idx_refuel_sale_sync', ['saleSyncId'])
export class ClientRefuel extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  clientId: string;

  @Column({ type: 'varchar', length: 255 })
  clientName: string;

  /** May be null for corporate pump fills when the operator did not pick a vehicle. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  vehiclePlate: string | null;

  @Column({ type: 'datetime' })
  filledAt: Date;

  @Column({ type: 'decimal', precision: 12, scale: 3 })
  liters: number;

  @Column({ type: 'decimal', precision: 14, scale: 2 })
  amount: number;

  @Column({ type: 'decimal', precision: 12, scale: 2 })
  pricePerLiter: number;

  /** Benzin ERP: the product refuelled — a snapshot of its code / name ("AI-92"),
   *  copied from the sale on a pump fill and from the chosen tank's fuel type on
   *  a manual entry. NULL on the legacy single-product path and on old rows. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  fuelCode: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  fuelName: string | null;

  /** Benzin ERP: the tank a MANUAL refuel was deducted from (tanks.id — a
   *  per-DB local id). NULL = the legacy Settings tank, and always NULL on a
   *  pump-originated row (its sale already moved the tank). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  tankId: string | null;

  /** Cross-DB companion of tankId (the tank's `syncId`) — resolved to the
   *  cloud's local tank id on ingest (SYNC_REF_RESOLVERS). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  tankSyncId: string | null;

  @Column({ type: 'varchar', length: 16, default: 'debt' })
  paymentStatus: 'paid' | 'debt';

  /** Tender that settled this refuel ('mixed' for a split sale). Null while the
   *  row is still owed ('debt') and on legacy rows minted before the column. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  paymentMethod: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'mixed' | null;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  saleId: string | null;

  /** Cross-DB key of the SALE this refuel mirrors (`sales.syncId`), stamped at
   *  creation. The bigint `saleId` above is the LOCAL sale id (differs per DB, so
   *  it is meaningless on the cloud); a CEO exclusion — keyed by the sale's
   *  syncId — can only reach this refuel through THIS stable key. Null for manual
   *  (non-sale) refuels and for rows created before this column (backfilled once). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  saleSyncId: string | null;

  @Column({ type: 'bigint', unsigned: true })
  recordedById: string;

  @Column({ type: 'varchar', length: 128 })
  recordedByName: string;

  @Column({ type: 'text', nullable: true })
  note: string | null;
}
