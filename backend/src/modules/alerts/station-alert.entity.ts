import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/** Kind of station alert. A GENERIC discriminator — a new alert kind is a new
 *  value here (+ a panel i18n label), never a new table:
 *   - `price_mismatch` — a pump's own idle price drifted from the settings price.
 *     The sale still books at the settings price (dose is in litres); the operator
 *     must re-push the price to the column. */
export type StationAlertType = 'price_mismatch';

/** Presentational severity ONLY — unlike ColumnDeviceEvent, a StationAlert NEVER
 *  gates fills. It just colours the notification in the panel. */
export type StationAlertSeverity = 'info' | 'warn' | 'critical';

/**
 * A station-raised operational alert that surfaces in the CEO panel's
 * notification feed. Station-owned: raised on the edge, pushed edge→cloud
 * (INGESTABLE), never pulled back. A deliberately GENERIC container so new alert
 * kinds cost a `type` value + a panel label, not new plumbing — `type`
 * discriminates and `context` carries the type-specific, language-free payload.
 */
@SyncOwned('station')
@Entity('station_alerts')
@Index('idx_sa_type', ['type'])
@Index('idx_sa_resolved', ['resolvedAt'])
@Index('idx_sa_column', ['columnId'])
export class StationAlert extends BaseEntity {
  @Column({ type: 'varchar', length: 32 })
  type: StationAlertType;

  @Column({ type: 'varchar', length: 12, default: 'warn' })
  severity: StationAlertSeverity;

  /** Column this alert is about (null for alerts not tied to a column). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  columnId: string | null;

  @Column({ type: 'int', nullable: true })
  columnNumber: number | null;

  /** Type-specific structured payload the panel LOCALISES from (e.g.
   *  `{ pumpPrice, settingsPrice }`). Language-free by design — the wording lives
   *  in the panel's i18n, so re-wording or adding a locale never migrates rows. */
  @Column({ type: 'json', nullable: true })
  context: Record<string, unknown> | null;

  /** English one-liner for logs / the admin app (the panel renders from
   *  `type` + `context`, not from this). */
  @Column({ type: 'varchar', length: 500, nullable: true })
  detail: string | null;

  /** Null = OPEN/active; set when the condition clears (auto-resolve). Drives the
   *  panel's unread badge (count of open) and the resolve lifecycle. */
  @Column({ type: 'datetime', nullable: true })
  resolvedAt: Date | null;
}
