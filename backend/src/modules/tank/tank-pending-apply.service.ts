import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { TenantDb } from '../../common/tenant/tenant-db';
import { runWithFillial } from '../fillials/fillial-context';
import { TankEvent } from './tank-event.entity';
import { TankService } from './tank.service';

/** Scan cadence for pending rows. On an edge they land through the 30s sync
 *  pull, so a 15s scan books them within one pull period. */
const SCAN_INTERVAL_MS = 15_000;

/**
 * STATION-side booker for tank rows the CEO panel inserted remotely
 * (`TankEvent.pending`): every scan hands each pending row to
 * `TankService.completePending`, the ledger's single writer.
 *
 * Runs wherever this process IS the station:
 *   edge → rows arrive through the sync pull; the booked row pushes back.
 *   off  → legacy single-DB install: the panel writes into the same DB this
 *          backend owns, so it books them itself (no sync involved).
 * Never on cloud — the cloud only holds the rows until the station books them.
 */
@Injectable()
export class TankPendingApplyService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TankPendingApplyService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly tdb: TenantDb,
    private readonly tank: TankService,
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

  /** One scan: oldest pending rows first, each booked independently. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return this.schedule();
    this.running = true;
    try {
      const rows = await this.tdb.repoSync(TankEvent).find({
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
            const outcome = await this.tank.completePending(row);
            if (outcome !== 'skipped') this.log.log(`remote tank row ${row.syncId} ${outcome}`);
          } catch (e: any) {
            // Transient (DB busy etc.) — the row stays pending, next scan retries.
            this.log.error(`remote tank row ${row.syncId} booking failed (will retry): ${e.message}`);
          }
        });
      }
    } catch (e: any) {
      this.log.error(`pending tank scan failed: ${e.message}`);
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
