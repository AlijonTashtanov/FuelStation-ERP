import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

@SyncOwned('station')
@Entity('corporate_clients')
@Index('idx_client_name', ['name'])
@Index('idx_client_inn', ['inn'])
export class CorporateClient extends BaseEntity {
  @Column({ type: 'varchar', length: 255 })
  name: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  inn: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  phone: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  contactPerson: string | null;

  @Column({ type: 'text', nullable: true })
  address: string | null;

  /** Aggregated balances (denormalized for fast statistics) */
  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  totalCharged: number; // total amount of all refuels

  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  totalPaid: number;

  /** = totalCharged - totalPaid (positive = debt) */
  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  balanceDebt: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  /** TRUE on a row the CEO panel inserted/edited remotely that this station has
   *  not ADOPTED yet. Pulled cloud→edge only while true (PULL_WHERE); the station
   *  flips it to false (ClientPendingApplyService → ClientsService.adoptPending)
   *  and the adopted row pushes back through the outbox → the cloud row completes
   *  and drops out of the pull. Rows the station writes itself are never pending.
   *  Mirrors TankEvent.pending. */
  @Column({ type: 'boolean', default: false })
  pending: boolean;

  /** Where the row was ENTERED: 'edge' (operator at the terminal — the default,
   *  so every row the station writes reads 'edge') or 'ceo' (the director from
   *  the CEO panel — such rows arrive as `pending`). */
  @Column({ type: 'varchar', length: 8, default: 'edge' })
  source: 'edge' | 'ceo';
}

@SyncOwned('station')
@Entity('client_vehicles')
@Index('idx_veh_client', ['clientId'])
@Index('uq_veh_plate', ['plate'], { unique: true })
export class ClientVehicle extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  clientId: string;

  /** The parent client's cross-DB `syncId`, carried so the CLOUD can resolve the
   *  vehicle→client link on ingest — the bigint `clientId` is per-DB and
   *  meaningless across edge↔cloud (ids are never synced). Populated from the
   *  client at create time (see ClientsService.addVehicle); the ingest translates
   *  it back into the cloud's local `clientId` (see SyncIngestService). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  clientSyncId: string | null;

  @Column({ type: 'varchar', length: 32 })
  plate: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  model: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  driverName: string | null;
}

@SyncOwned('station')
@Entity('client_payments')
@Index('idx_pay_client', ['clientId'])
@Index('idx_pay_at', ['paidAt'])
export class ClientPayment extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  clientId: string;

  @Column({ type: 'decimal', precision: 14, scale: 2 })
  amount: number;

  @Column({ type: 'varchar', length: 16, default: 'cash' })
  method: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';

  @Column({ type: 'datetime' })
  paidAt: Date;

  @Column({ type: 'bigint', unsigned: true })
  recordedById: string;

  @Column({ type: 'varchar', length: 128 })
  recordedByName: string;

  @Column({ type: 'text', nullable: true })
  note: string | null;
}
