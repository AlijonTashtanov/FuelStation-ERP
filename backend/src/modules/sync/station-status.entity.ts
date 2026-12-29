import { Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { PK_OPTS } from '../../common/config/db-type';

/** Benzin ERP: one tank's live level as carried by the heartbeat. Identified by
 *  the tank's `syncId` (local ids differ between edge and cloud). */
export interface StationTankLevel {
  tankSyncId: string;
  number: number;
  name: string;
  fuelCode: string | null;
  liters: number;
  capacityLiters: number;
  minLevelLiters: number;
}

/**
 * Cloud-side liveness of each edge station, refreshed by the heartbeat. Replaces
 * the old agent-socket presence: a station is "online" if its last heartbeat is
 * recent (the oversight UI computes that from `lastHeartbeatAt`). One row per
 * branch, in the tenant DB.
 */
@Entity('sync_station_status')
@Index('uq_station_status_fillial', ['fillialId'], { unique: true })
export class StationStatus {
  @PrimaryGeneratedColumn(PK_OPTS)
  id: string;

  @Column({ type: 'bigint', unsigned: true })
  fillialId: string;

  @Column({ type: 'datetime', nullable: true })
  lastHeartbeatAt: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  edgeVersion: string | null;

  @Column({ type: 'int', nullable: true })
  columnsOnline: number | null;

  @Column({ type: 'datetime', nullable: true })
  lastSaleAt: Date | null;

  /** Live tank level (litres) reported by the station's heartbeat. The CEO shows
   *  this as the exact remaining when the heartbeat is fresh, else it estimates
   *  from the synced ledger. Null until the station beats. */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  tankLiters: number | null;

  /** Tank capacity (litres) reported by the station's heartbeat — the physical
   *  tank size, edge-owned. Drives the CEO fill gauge. Null until the station beats. */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  tankCapacityLiters: number | null;

  /** Benzin ERP: every tank's live level from the heartbeat (the two scalars
   *  above are the LEGACY single Settings tank). Null until a station that has
   *  tanks beats. */
  @Column({ type: 'json', nullable: true })
  tanks: StationTankLevel[] | null;

  @UpdateDateColumn({ type: 'datetime' })
  updatedAt: Date;
}
