import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { TenantDb } from '../../common/tenant/tenant-db';
import { runWithFillial } from '../fillials/fillial-context';
import { CorporateClient } from './client.entity';
import { ClientsService } from './clients.service';

/** Scan cadence for pending rows. On an edge they land through the 30s sync
 *  pull, so a 15s scan adopts them within one pull period. */
const SCAN_INTERVAL_MS = 15_000;

/**
 * STATION-side adopter for corporate clients the CEO panel inserted/edited
 * remotely (`CorporateClient.pending`): every scan hands each pending client to
 * `ClientsService.adoptPending`, which clears the flag and re-saves so the
 * adopted row pushes back edge→cloud (and the cloud row drops out of the pull).
 *
 * Runs wherever this process IS the station:
 *   edge → rows arrive through the sync pull; the adopted row pushes back.
 *   off  → legacy single-DB install: the panel writes into the same DB this
 *          backend owns, so it adopts them itself (no sync involved).
 * Never on cloud — the cloud only holds the rows until the station adopts them.
 * Mirrors TankPendingApplyService.
 */
@Injectable()
export class ClientPendingApplyService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ClientPendingApplyService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly tdb: TenantDb,
    private readonly clients: ClientsService,
  ) {}

  onApplicationBootstrap(): void {
    // a multi-tenant process is a central, never a single station
    if (this.tdb.multiTenant) return;
    this.schedule();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), SCAN_INTERVAL_MS);
  }

  /** One scan: oldest pending clients first, each adopted independently. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return this.schedule();
    this.running = true;
    try {
      const rows = await this.tdb.repoSync(CorporateClient).find({
        where: { pending: true },
        order: { createdAt: 'ASC' },
        take: 50,
      });
      for (const row of rows) {
        if (this.stopped) break;
        // No HTTP request here — bind the row's branch so settings/lookups scope
        // to it (a legacy multi-branch DB has several settings rows).
        await runWithFillial(row.fillialId, true, async () => {
          try {
            const outcome = await this.clients.adoptPending(row);
            if (outcome !== 'skipped') this.log.log(`remote client ${row.syncId} ${outcome}`);
          } catch (e: any) {
            // Transient (DB busy etc.) — the row stays pending, next scan retries.
            this.log.error(`remote client ${row.syncId} adoption failed (will retry): ${e.message}`);
          }
        });
      }
    } catch (e: any) {
      this.log.error(`pending client scan failed: ${e.message}`);
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
