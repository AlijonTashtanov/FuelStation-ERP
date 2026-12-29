import { Injectable } from '@nestjs/common';
import { IsNull } from 'typeorm';
import { TenantDb } from '../../common/tenant/tenant-db';
import { StationAlert, StationAlertSeverity, StationAlertType } from './station-alert.entity';

/**
 * The single seam for raising station-side operational alerts that surface in the
 * CEO panel's notification feed. A deep module: persistence, dedup and the
 * edge→cloud push (the SyncOutboxSubscriber captures every save on a
 * `@SyncOwned('station')` row) all sit behind `raise`/`resolve`. Future alert
 * kinds (tank-low, shift-not-closed, …) call the SAME two methods — no new
 * plumbing, just a new `type` value on StationAlert + a panel i18n label.
 *
 * Runs inside the caller's tenant context (`repoSync` resolves the acting tenant
 * DB); `fillialId`/`syncId` are stamped on insert by the Fillial/SyncStamp
 * subscribers, exactly like ColumnDeviceEvent.
 */
@Injectable()
export class AlertsService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(StationAlert);
  }

  /**
   * Ensure an OPEN alert of `type` (+ column) exists. Deduped: if one is already
   * open this is a no-op — so a standing condition never spams the feed with
   * duplicate rows or repeat pushes. The new row rides the outbox → cloud on save.
   */
  async raise(input: {
    type: StationAlertType;
    severity?: StationAlertSeverity;
    columnId?: string | null;
    columnNumber?: number | null;
    context?: Record<string, unknown> | null;
    detail?: string | null;
  }): Promise<void> {
    const columnId = input.columnId ?? null;
    const open = await this.repo.findOne({
      where: { type: input.type, columnId: columnId ?? IsNull(), resolvedAt: IsNull() },
      order: { createdAt: 'DESC' },
    });
    if (open) return; // already active → dedup (no duplicate row, no repeat push)
    await this.repo.save(
      this.repo.create({
        type: input.type,
        severity: input.severity ?? 'warn',
        columnId,
        columnNumber: input.columnNumber ?? null,
        context: input.context ?? null,
        detail: input.detail ?? null,
        resolvedAt: null,
      }),
    );
  }

  /**
   * Resolve the OPEN alert(s) of `type` (+ column) — stamps `resolvedAt` so they
   * drop out of the active count. No-op when nothing is open. Each update rides
   * the outbox → cloud so the panel sees them clear.
   */
  async resolve(input: { type: StationAlertType; columnId?: string | null }): Promise<void> {
    const columnId = input.columnId ?? null;
    const open = await this.repo.find({
      where: { type: input.type, columnId: columnId ?? IsNull(), resolvedAt: IsNull() },
    });
    if (!open.length) return;
    const now = new Date();
    for (const row of open) {
      row.resolvedAt = now;
      await this.repo.save(row);
    }
  }
}
