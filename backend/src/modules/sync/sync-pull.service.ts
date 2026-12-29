import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';
import { isEdge } from '../../common/sync/sync-role';
import { runWithSyncApply } from '../../common/sync/sync-apply-context';
import { pickKnownColumns } from '../../common/sync/sync-payload';
import { PullCursor } from './pull-cursor.entity';
import { Settings } from '../settings/settings.entity';
import { Fillial } from '../fillials/fillial.entity';
import { PULLABLE_NAMES, pullTargetFor, pullPreserveFor } from './sync-entity-registry';
import { readSyncConfig, SyncConfig } from './sync.config';
import { getJson } from './sync-http';
import { PullResponse } from './sync-server.service';

/**
 * Cloud → edge pull of authoritative data (clients, vehicles, price history,
 * contracts). Composite (updatedAt, id) cursor per entity, persisted locally.
 * Applies inside runWithSyncApply so the outbox subscriber never records the
 * pulled rows (loop guard). Mixed-ownership rows are field-merged so edge-derived
 * columns (e.g. client balances) survive — see PRESERVE_ON_PULL and, for a
 * two-way row, CLOUD_OWNED_COLUMNS.
 */
@Injectable()
export class SyncPullService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('SyncPull');
  private readonly cfg: SyncConfig;
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  /** Local (edge) fillialId for this station's branch code — resolved once and
   *  cached. Pulled rows are stamped with THIS id so edge queries (which filter
   *  by the local fillialId) see them; the cloud's bigint id is meaningless
   *  here (different id space). null until resolved / if the branch is absent. */
  private localFillialIdCache: string | null = null;

  constructor(
    private readonly conn: TenantConnectionService,
    config: ConfigService,
  ) {
    this.cfg = readSyncConfig(config);
  }

  /** The single (edge) DataSource. Open by the time any timer fires. */
  private get ds(): DataSource {
    return this.conn.getSync(this.conn.fallbackDb);
  }

  onApplicationBootstrap(): void {
    if (!isEdge || !this.cfg.cloudUrl) return;
    this.schedule(this.cfg.pullIntervalMs);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return this.schedule(this.cfg.pullIntervalMs);
    this.running = true;
    try {
      for (const name of PULLABLE_NAMES) await this.pullEntity(name);
      await this.pullSettings();
    } catch (e: any) {
      this.log.error(`pull failed: ${e.message}`);
    } finally {
      this.running = false;
      this.schedule(this.cfg.pullIntervalMs);
    }
  }

  private async pullEntity(entityName: string): Promise<void> {
    const target = pullTargetFor(entityName);
    if (!target) return;
    const cursorRepo = this.ds.getRepository(PullCursor);
    let cursor = await cursorRepo.findOne({ where: { entityName } });

    // Drain forward until the server reports no more rows.
    // eslint-disable-next-line no-constant-condition
    while (!this.stopped) {
      let resp: PullResponse;
      try {
        resp = await getJson<PullResponse>(this.cfg, 'pull', {
          entity: entityName,
          lastUpdatedAt: cursor?.lastUpdatedAt ? this.iso(cursor.lastUpdatedAt) : null,
          lastId: cursor?.lastId ?? null,
          limit: '200',
        });
      } catch (e: any) {
        this.log.warn(`pull ${entityName}: ${e.message}`);
        return; // transport error — retry next tick
      }

      if (resp.rows?.length) await this.applyRows(target, entityName, resp.rows);

      // Persist the advanced cursor.
      if (resp.cursor?.lastUpdatedAt) {
        const patch = {
          entityName,
          lastUpdatedAt: new Date(resp.cursor.lastUpdatedAt),
          lastId: resp.cursor.lastId ?? null,
        };
        if (cursor) await cursorRepo.update({ entityName }, patch);
        else await cursorRepo.insert(patch);
        cursor = await cursorRepo.findOne({ where: { entityName } });
      }
      if (resp.done) return;
    }
  }

  private async applyRows(
    target: any,
    entityName: string,
    rows: Array<Record<string, any>>,
  ): Promise<void> {
    const repo = this.ds.getRepository(target);
    const preserve = new Set(
      pullPreserveFor(entityName, repo.metadata.columns.map((c) => c.propertyName)),
    );
    const localFillialId = await this.localFillialId();
    const hasFillial = repo.metadata.columns.some((c) => c.propertyName === 'fillialId');
    await runWithSyncApply(async () => {
      for (const row of rows) {
        const syncId = row.syncId;
        if (!syncId) continue;
        const data: Record<string, any> = pickKnownColumns(repo.metadata, row);
        data.syncId = syncId;
        delete data.id;
        // Remap the branch id to the LOCAL fillial (cloud's id space differs).
        if (hasFillial && localFillialId != null) data.fillialId = localFillialId;
        const existing = await repo.findOne({ where: { syncId } as any, withDeleted: true });
        if (existing) {
          // Field-merge: don't clobber edge-derived columns.
          for (const k of preserve) delete data[k];
          await repo.update({ id: (existing as any).id }, data);
        } else {
          await repo.insert(data);
        }
      }
    });
  }

  /** Resolve + cache the local fillialId for this station's branch code. */
  private async localFillialId(): Promise<string | null> {
    if (this.localFillialIdCache != null) return this.localFillialIdCache;
    if (!this.cfg.fillialCode) return null;
    const f = await this.ds.getRepository(Fillial).findOne({ where: { code: this.cfg.fillialCode } });
    this.localFillialIdCache = f?.id ?? null;
    return this.localFillialIdCache;
  }

  /** Settings has a DEDICATED pull (not a BaseEntity, no syncId/cursor). Fetch
   *  the branch's cloud-authoritative fields and field-merge them into the local
   *  Settings row — matched by branch CODE (ids differ across DBs), never
   *  touching edge-live fields (tankLiters, avgCostPerLiter). */
  private async pullSettings(): Promise<void> {
    let resp: { settings: Record<string, any> | null };
    try {
      resp = await getJson<{ settings: Record<string, any> | null }>(this.cfg, 'pull-settings', {});
    } catch (e: any) {
      this.log.warn(`pull settings: ${e.message}`);
      return;
    }
    const fields = resp?.settings;
    if (!fields) return;

    const settingsRepo = this.ds.getRepository(Settings);
    const localFillialId = await this.localFillialId();
    const where = localFillialId != null ? ({ fillialId: localFillialId } as any) : {};
    const local = await settingsRepo.findOne({ where });

    await runWithSyncApply(async () => {
      if (local) {
        await settingsRepo.update({ id: local.id }, fields); // only authoritative fields present
      } else {
        await settingsRepo.insert({ ...fields, fillialId: localFillialId });
      }
    });
  }

  private iso(d: Date | string): string {
    return d instanceof Date ? d.toISOString() : String(d);
  }
}
