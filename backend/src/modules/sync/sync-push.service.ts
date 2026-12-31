import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, LessThanOrEqual, IsNull } from 'typeorm';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';
import { isEdge } from '../../common/sync/sync-role';
import { OutboxEvent } from '../../common/sync/outbox-event.entity';
import { SyncBootstrapService } from '../../common/sync/sync-bootstrap.service';
import { readSyncConfig, SyncConfig } from './sync.config';
import { postJson, SyncHttpError } from './sync-http';
import { IngestEvent, IngestResult } from './sync-ingest.service';
import { Shift } from '../shifts/shift.entity';

/**
 * Edge → cloud outbox drain. A self-scheduling loop (not @Interval — the period
 * is env-driven) that, once backfill is ready, sends pending outbox events in
 * createdAt order, marks them per the cloud's per-event ack, and backs off on
 * transport/5xx failures. Idempotency is the cloud's job (eventId ledger), so a
 * re-send after a timeout is safe.
 */
@Injectable()
export class SyncPushService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('SyncPush');
  private readonly cfg: SyncConfig;
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly conn: TenantConnectionService,
    config: ConfigService,
    private readonly bootstrap: SyncBootstrapService,
  ) {
    this.cfg = readSyncConfig(config);
  }

  /** The single (edge) DataSource. Open by the time any timer fires. */
  private get ds(): DataSource {
    return this.conn.getSync(this.conn.fallbackDb);
  }

  onApplicationBootstrap(): void {
    if (!isEdge || !this.cfg.cloudUrl) return;
    this.schedule(this.cfg.pushIntervalMs);
    this.scheduleCleanup();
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
    if (this.running || this.stopped) return this.schedule(this.cfg.pushIntervalMs);
    if (!this.bootstrap.ready) return this.schedule(this.cfg.pushIntervalMs);
    this.running = true;
    try {
      await this.drain();
    } catch (e: any) {
      this.log.error(`drain failed: ${e.message}`);
    } finally {
      this.running = false;
      this.schedule(this.cfg.pushIntervalMs);
    }
  }

  /** Send one batch (loop until no eligible pending rows remain or a batch fails). */
  private async drain(): Promise<void> {
    const repo = this.ds.getRepository(OutboxEvent);
    // eslint-disable-next-line no-constant-condition
    while (!this.stopped) {
      const now = new Date();
      const pending = await repo.find({
        where: [
          { status: 'pending', nextAttemptAt: IsNull() },
          { status: 'pending', nextAttemptAt: LessThanOrEqual(now) },
        ],
        // `id` is the tie-breaker, and it matters: createdAt is a second-precision
        // datetime, so a parent and the child that references it (a client and
        // its vehicle, saved back to back) routinely share a timestamp. Without
        // the monotonic insertion order the child could be sent first and reach
        // the cloud before the row it points at — which ingest rejects.
        order: { createdAt: 'ASC', id: 'ASC' },
        take: this.cfg.batchSize,
      });
      if (!pending.length) return;

      const events: IngestEvent[] = pending.map((o) => ({
        eventId: o.eventId,
        entityName: o.entityName,
        entitySyncId: o.entitySyncId,
        op: o.op,
        payload: o.payload,
        entityVersion: o.entityVersion,
      }));
      await this.addShiftKeys(events);

      let result: IngestResult;
      try {
        result = await postJson<IngestResult>(this.cfg, 'ingest', { events });
      } catch (e) {
        // Transport / 5xx → back off the whole batch, leave pending.
        await this.backoff(repo, pending, e);
        return;
      }

      const acked = new Set(result.acked ?? []);
      const rejected = new Map((result.rejected ?? []).map((r) => [r.eventId, r.reason]));
      const sentAt = new Date();
      for (const o of pending) {
        if (acked.has(o.eventId)) {
          await repo.update({ id: o.id }, { status: 'sent', sentAt, lastError: null });
        } else if (rejected.has(o.eventId)) {
          // Hard rejection (ownership / unknown entity) — won't succeed on retry.
          await repo.update({ id: o.id }, { status: 'failed', lastError: rejected.get(o.eventId) ?? 'rejected' });
        }
        // Anything neither acked nor rejected stays pending for the next tick.
      }
      if (pending.length < this.cfg.batchSize) return;
    }
  }

  /**
   * A sale's `shiftId` is THIS station's local shift id — it means nothing in the
   * cloud DB. Add the shift's cross-DB key (`Shift.syncId`) to every sale on its
   * way out, so the cloud can write its own shift id. Done here, in the background
   * sender, on a copy of the payload: the stored outbox row and the sale-booking
   * path stay exactly as they are. A lookup that fails only costs the key (the
   * cloud then keeps the link it has) — it never holds a sale back.
   */
  private async addShiftKeys(events: IngestEvent[]): Promise<void> {
    const sales = events.filter((e) => e.entityName === 'Sale' && e.payload?.shiftId != null);
    if (!sales.length) return;
    try {
      const ids = [...new Set(sales.map((e) => Number(e.payload.shiftId)).filter((n) => Number.isFinite(n)))];
      if (!ids.length) return;
      const found: Array<{ id: string | number; syncId: string | null }> = await this.ds
        .getRepository(Shift)
        .createQueryBuilder('s')
        .withDeleted()
        .select('s.id', 'id')
        .addSelect('s.syncId', 'syncId')
        .where('s.id IN (:...ids)', { ids })
        .getRawMany();
      const keyOf = new Map<string, string>();
      for (const f of found) if (f.syncId) keyOf.set(String(f.id), String(f.syncId));
      for (const e of sales) {
        const key = keyOf.get(String(e.payload.shiftId));
        if (key) e.payload = { ...e.payload, shiftSyncId: key };
      }
    } catch (e: any) {
      this.log.warn(`shift keys not added to ${sales.length} sale event(s): ${e?.message ?? e}`);
    }
  }

  private async backoff(repo: any, batch: OutboxEvent[], err: unknown): Promise<void> {
    const msg = err instanceof SyncHttpError ? err.message : (err as Error)?.message ?? 'transport error';
    for (const o of batch) {
      const attempts = (o.attempts ?? 0) + 1;
      const delaySec = Math.min(2 ** attempts, 300); // cap 5 min
      await repo.update(
        { id: o.id },
        { attempts, nextAttemptAt: new Date(Date.now() + delaySec * 1000), lastError: msg },
      );
    }
    this.log.warn(`push backoff (${batch.length} events): ${msg}`);
  }

  // --- retention: prune long-sent rows so the outbox stays small -----------
  private scheduleCleanup(): void {
    if (this.stopped) return;
    setTimeout(() => void this.cleanup(), 60 * 60 * 1000); // hourly
  }

  private async cleanup(): Promise<void> {
    try {
      const cutoff = new Date(Date.now() - this.cfg.outboxRetentionDays * 24 * 60 * 60 * 1000);
      await this.ds
        .getRepository(OutboxEvent)
        .createQueryBuilder()
        .delete()
        .where('status = :s AND sentAt IS NOT NULL AND sentAt < :cutoff', { s: 'sent', cutoff })
        .execute();
    } catch (e: any) {
      this.log.error(`outbox cleanup failed: ${e.message}`);
    } finally {
      this.scheduleCleanup();
    }
  }
}
