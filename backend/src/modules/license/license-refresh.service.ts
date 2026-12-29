import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEdge } from '../../common/sync/sync-role';
import { readSyncConfig, SyncConfig } from '../sync/sync.config';
import { getJson } from '../sync/sync-http';
import { LeaseResponse } from '../sync/sync-server.service';
import { LicenseService } from './license.service';

/**
 * Edge → cloud lease refresh. On boot and periodically (and well before the
 * current lease's recheckBy), fetches a fresh signed lease from the cloud
 * (which relays to azs-erp-admin) and stores it via LicenseService.
 *
 * Offline is the normal case — a failure just logs and keeps the current lease,
 * which stays valid through its offline-grace window. Edge-only.
 */
@Injectable()
export class LicenseRefreshService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('LicenseRefresh');
  private readonly cfg: SyncConfig;
  private readonly intervalMs: number;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    config: ConfigService,
    private readonly license: LicenseService,
  ) {
    this.cfg = readSyncConfig(config);
    this.intervalMs = Number(config.get('LICENSE_REFRESH_INTERVAL_MS') || 6 * 60 * 60 * 1000); // 6h
  }

  onApplicationBootstrap(): void {
    if (!isEdge || !this.cfg.cloudUrl) return;
    void this.refresh();
    this.schedule();
  }

  /** Force one lease refresh NOW (the frontend "recheck" button). Awaitable so the
   *  controller can return the post-refresh status. A no-op if sync isn't
   *  configured; errors are swallowed inside refresh() (offline is normal). */
  async refreshNow(): Promise<void> {
    if (!isEdge || !this.cfg.cloudUrl) return;
    await this.refresh();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    // Clear any pending timer first: refresh() reschedules in its finally, so a
    // manual refreshNow() between periodic ticks would otherwise leave the old
    // timer orphaned and stack a second one (and again on every recheck).
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), this.intervalMs);
  }

  private async refresh(): Promise<void> {
    try {
      const hw = await this.license.getFingerprint();
      const resp = await getJson<LeaseResponse>(this.cfg, 'lease', { hw });
      if (resp.ok && resp.lease) {
        const st = await this.license.saveLease(resp.lease);
        this.log.log(`lease refreshed → ${st.code} (expires ${st.effectiveExpiry?.toISOString() ?? '—'})`);
      } else {
        // The authority gave a DEFINITIVE answer (we reached it). A revoked or
        // tenant-gone station is hard-stopped NOW (drop the lease) instead of
        // riding out the offline grace. Unpaid keeps the current lease — payment
        // may be in transit and grace covers a brief lapse; a transport error
        // (offline) is handled in catch and also keeps the lease.
        const reason = resp.reason ?? 'unknown';
        if (['revoked', 'inactive_tenant', 'unknown_tenant'].includes(reason)) {
          await this.license.clearLease();
          this.log.warn(`lease ${reason} → cleared (station hard-stopped)`);
        } else {
          this.log.warn(`lease not issued: ${reason}`);
        }
      }
    } catch (e: any) {
      this.log.debug?.(`lease refresh skipped (offline?): ${e.message}`);
    } finally {
      this.schedule();
    }
  }
}
