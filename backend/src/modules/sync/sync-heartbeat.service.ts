import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';
import { isEdge } from '../../common/sync/sync-role';
import { Settings } from '../settings/settings.entity';
import { Tank } from '../fuel/tank.entity';
import { FuelType } from '../fuel/fuel-type.entity';
import type { StationTankLevel } from './station-status.entity';
import { readSyncConfig, SyncConfig } from './sync.config';
import { postJson } from './sync-http';

/**
 * Edge → cloud liveness ping. The cloud derives a station's "online" state from
 * the freshness of this heartbeat (replacing the old agent-socket presence). It
 * also carries the station's live tank level + capacity, so the cloud (and the
 * CEO panel) can show the monoblock's real remaining/capacity instead of only an
 * estimate reconstructed from the synced ledger.
 */
@Injectable()
export class SyncHeartbeatService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('SyncHeartbeat');
  private readonly cfg: SyncConfig;
  private readonly edgeVersion: string;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly conn: TenantConnectionService,
    config: ConfigService,
  ) {
    this.cfg = readSyncConfig(config);
    // The Tauri launcher injects EDGE_APP_VERSION (lib.rs, the same value
    // /api/system/info reports); EDGE_VERSION is set nowhere and the pkg exe has
    // no npm_package_version, so every station used to heartbeat 'unknown'.
    this.edgeVersion = String(
      config.get('EDGE_APP_VERSION') ?? config.get('EDGE_VERSION') ?? process.env.npm_package_version ?? 'unknown',
    );
  }

  /** The single (edge) DataSource. Open by the time any timer fires. */
  private get ds(): DataSource {
    return this.conn.getSync(this.conn.fallbackDb);
  }

  onApplicationBootstrap(): void {
    if (!isEdge || !this.cfg.cloudUrl) return;
    void this.beat(); // send one promptly so the station shows online fast
    this.schedule();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.beat(), this.cfg.heartbeatIntervalMs);
  }

  private async beat(): Promise<void> {
    try {
      const tank = await this.readTank();
      await postJson(this.cfg, 'heartbeat', { edgeVersion: this.edgeVersion, ...tank });
    } catch (e: any) {
      // Offline is the normal case — log quietly, keep beating.
      this.log.debug?.(`heartbeat skipped: ${e.message}`);
    } finally {
      this.schedule();
    }
  }

  /** The station's current tank level + capacity for the heartbeat payload.
   *  Best-effort: a read failure must never stop the liveness beat, so on any
   *  error we send no tank fields — the cloud then stores null for this beat and
   *  the CEO falls back to its ledger estimate until the next good beat (~20s).
   *  One settings row per edge (single branch), so the first row is that branch. */
  private async readTank(): Promise<{ tankLiters?: number; tankCapacityLiters?: number; tanks?: StationTankLevel[] }> {
    try {
      const s = await this.ds.getRepository(Settings).findOne({ where: {}, order: { id: 'ASC' } });
      const tanks = await this.readTanks();
      if (!s) return tanks.length ? { tanks } : {};
      return {
        tankLiters: Number(s.tankLiters),
        tankCapacityLiters: Number(s.tankCapacityLiters),
        ...(tanks.length ? { tanks } : {}),
      };
    } catch {
      return {};
    }
  }

  /** Benzin ERP: every tank's live level (the Settings pair above is the legacy
   *  single tank). Empty on a station with no tanks — the field is then omitted. */
  private async readTanks(): Promise<StationTankLevel[]> {
    const [tanks, types] = await Promise.all([
      this.ds.getRepository(Tank).find({ order: { number: 'ASC' } }),
      this.ds.getRepository(FuelType).find({ withDeleted: true }),
    ]);
    const codeById = new Map(types.map((t) => [String(t.id), t.code]));
    return tanks
      .filter((t) => t.active || Math.abs(Number(t.liters)) > 0.0005)
      .map((t) => ({
        tankSyncId: t.syncId ?? '',
        number: t.number,
        name: t.name,
        fuelCode: t.fuelTypeId != null ? (codeById.get(String(t.fuelTypeId)) ?? null) : null,
        liters: Number(t.liters) || 0,
        capacityLiters: Number(t.capacityLiters) || 0,
        minLevelLiters: Number(t.minLevelLiters) || 0,
      }));
  }
}
