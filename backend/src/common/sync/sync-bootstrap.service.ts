import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { TenantConnectionService } from '../tenant/tenant-connection.service';
import { isEdge } from './sync-role';
import { OutboxEvent } from './outbox-event.entity';
import { snapshotColumns } from './sync-payload';

/** Marker row in `sync_pull_cursor` once the one-time re-push below has run. */
export const REPAIR_SALES_902_MARKER = 'repair:sales-902-columns';
/** First day the 1.0.45 backfill could have damaged a cloud row (1e8f5cd, 2026-09-30) —
 *  compared with the row's updatedAt (the backfill's write), not its createdAt. */
export const REPAIR_SALES_902_SINCE = '2026-09-30 00:00:00';

/**
 * One-time boot backfill of `syncId` for rows that predate the column.
 *
 * `synchronize:true` MATERIALIZES the new `syncId` column but cannot POPULATE
 * it (MySQL can't generate a distinct UUID per row in a portable set-based
 * UPDATE). So we fill NULLs in batches, app-side, before the push worker is
 * allowed to drain — a pending outbox row must never reference a NULL syncId.
 *
 * Edge-only: cloud/off never push, so their pre-existing rows don't need ids
 * (new inserts still get one via SyncStampSubscriber). `ready` gates the push
 * worker (see SyncPushService) until backfill completes.
 */
@Injectable()
export class SyncBootstrapService implements OnApplicationBootstrap {
  private readonly log = new Logger('SyncBootstrap');
  private _ready = false;

  constructor(private readonly conn: TenantConnectionService) {}

  /** True once syncId backfill has finished (or was unnecessary). The push
   *  worker refuses to drain the outbox until this flips. */
  get ready(): boolean {
    return this._ready;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!isEdge) {
      // cloud/off: nothing to push, no backfill needed. New rows still get a
      // syncId from the stamp subscriber.
      this._ready = true;
      return;
    }
    try {
      // Edge = single-DB; the default DataSource was pre-opened in
      // TenantConnectionService.onModuleInit (which runs before this).
      const ds = this.conn.getSync(this.conn.fallbackDb);
      try {
        await this.backfill(ds);
      } catch (e: any) {
        this.log.error(`syncId backfill failed: ${e.message}`);
      }
      try {
        await this.repairSales902Columns(ds);
      } catch (e: any) {
        // Nothing was written (one transaction); the next boot tries again.
        this.log.error(`sales 902 repair failed: ${e.message}`);
      }
    } finally {
      // Even on failure we flip ready: a transient error must not wedge the
      // push worker forever. Rows still NULL simply won't be pushed (the outbox
      // subscriber stamps new ones going forward).
      this._ready = true;
    }
  }

  /** Fill NULL syncIds for every entity that has the column, in chunks. */
  async backfill(ds: DataSource): Promise<void> {
    const targets = ds.entityMetadatas.filter((m) =>
      m.columns.some((c) => c.propertyName === 'syncId'),
    );
    let total = 0;
    for (const meta of targets) {
      const table = meta.tableName;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const rows: Array<{ id: string }> = await ds.query(
          `SELECT id FROM \`${table}\` WHERE syncId IS NULL LIMIT 500`,
        );
        if (!rows.length) break;
        for (const r of rows) {
          await ds.query(`UPDATE \`${table}\` SET syncId = ? WHERE id = ?`, [randomUUID(), r.id]);
          total++;
        }
      }
    }
    if (total) this.log.log(`syncId backfill: filled ${total} row(s) across ${targets.length} table(s)`);
  }

  /** One-time repair of the cloud copies the 1.0.45 902 backfill damaged: its partial
   *  save pushed an UPDATE with every untouched column as null, so the cloud lost
   *  shift / operator / tender / reason on each backfilled sale (the station row stayed
   *  intact). Every sale UPDATED since then (version ≥ 2, a 902 present — soft-deleted
   *  ones too) is re-pushed with op 'repair': the cloud fills only the columns still
   *  NULL on a damaged row (SyncIngestService.repairFill), so an undamaged row and any
   *  CEO-panel edit stay as they are. Runs once per database: the outbox rows and the
   *  marker are written in ONE transaction, and the marker is checked first, so neither
   *  a crash mid-way nor a reinstall doubles the push. */
  async repairSales902Columns(ds: DataSource): Promise<number> {
    const cursor = ds.getRepository('PullCursor');
    if (await cursor.findOne({ where: { entityName: REPAIR_SALES_902_MARKER } })) return 0;
    const meta = ds.getMetadata('Sale');
    const rows: Array<Record<string, any>> = await ds
      .getRepository('Sale')
      .createQueryBuilder('s')
      .withDeleted()
      .where('s.syncId IS NOT NULL')
      .andWhere('s.version >= 2')
      .andWhere('s.lifetimeCounterL IS NOT NULL')
      .andWhere('s.updatedAt >= :since', { since: REPAIR_SALES_902_SINCE })
      .orderBy('s.id', 'ASC')
      .getMany();
    await ds.transaction(async (em) => {
      for (const row of rows) {
        const payload = snapshotColumns(meta, row);
        await em.insert(OutboxEvent, {
          eventId: randomUUID(),
          entityName: meta.name,
          entitySyncId: String(row.syncId),
          fillialId: row.fillialId ?? null,
          op: 'repair',
          payload: payload as Record<string, any>,
          entityVersion: Number(row.version ?? 0),
          status: 'pending',
          attempts: 0,
        });
      }
      await em.insert('PullCursor', { entityName: REPAIR_SALES_902_MARKER, lastUpdatedAt: new Date(), lastId: null });
    });
    this.log.log(`sales 902 repair: ${rows.length} sale(s) queued — the cloud refills only what the 1.0.45 backfill wiped`);
    return rows.length;
  }
}
