import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/** Kind of request a branch raises for the CEO. A GENERIC discriminator — a new
 *  kind is a new value here (+ a panel i18n label), never a new table:
 *   - `gas`         — the branch needs fuel (optionally how much:
 *                     quantityValue + quantityUnit).
 *   - `stationery`  — office/consumable supplies (line items + total).
 *   - `spare_parts` — parts bought/needed (line items, each with a `source`).
 *   - `other`       — free-form (title + note). */
export type StationRequestType = 'gas' | 'stationery' | 'spare_parts' | 'other';

/** Fuel amount unit for a `gas` request. */
export type RequestUnit = 'liter' | 'tonne' | 'kg' | 'dona' | 'komplekt' | 'quti' | 'metr';

/** Presentational urgency ONLY — it never gates anything, it just colours the
 *  row + drives the blink cadence in the panel. */
export type RequestPriority = 'normal' | 'urgent';

/**
 * Request lifecycle:
 *   new       → freshly raised at the branch, waiting for the CEO's decision (the
 *               panel blinks it red). The only state a branch can still
 *               edit/cancel.
 *   reviewed  → legacy «Ko'rib chiqildi» acknowledgement; the panel now decides
 *               straight from `new` and no longer sets it.
 *   approved  → the CEO granted it (optional note).
 *   rejected  → the CEO declined it (optional note).
 *   done      → fulfilled/closed.
 */
export type RequestStatus = 'new' | 'reviewed' | 'approved' | 'rejected' | 'done';

/** One line of a stationery / spare-parts request. Language-free; the panel
 *  renders it. `source` = where a part was bought / is to be bought (shop). */
export interface RequestItem {
  name: string;
  qty: number;
  unitPrice: number;
  source?: string;
}

/** Where the row was ENTERED: 'edge' — the branch terminal (the default), or
 *  'ceo' — the panel (reserved; branches are the normal authors). */
export type RequestSource = 'edge' | 'ceo';

/**
 * A branch → CEO request («Ariza»). Composed at the terminal by an operator /
 * branch admin and surfaced in the CEO panel, where it blinks red until the CEO
 * marks it «Ko'rib chiqildi» (reviewed → green) and, optionally, approves or
 * rejects it with a note.
 *
 * Station-owned: created on the edge, pushed edge→cloud (INGESTABLE), like
 * Expense / StationAlert — but a TWO-WAY row: the CEO panel writes its decision
 * (status / reviewedAt / reviewedBy* / decisionNote) on the cloud copy and the
 * edge pulls exactly those columns back (PULLABLE + CLOUD_OWNED_COLUMNS in the
 * sync registry). The station never writes them: once a request has left `new`
 * it is read-only at the terminal.
 */
@SyncOwned('station')
@Entity('station_requests')
@Index('idx_sr_fillial_at', ['fillialId', 'createdAt'])
@Index('idx_sr_status', ['status'])
@Index('idx_sr_type', ['type'])
@Index('idx_sr_author', ['authorId'])
export class StationRequest extends BaseEntity {
  @Column({ type: 'varchar', length: 16, default: 'other' })
  type: StationRequestType;

  @Column({ type: 'varchar', length: 8, default: 'normal' })
  priority: RequestPriority;

  /** Empty for a gas request raised without one — its kind is its title. */
  @Column({ type: 'varchar', length: 255 })
  title: string;

  /** Fuel amount for a `gas` request — optional (null when the operator did not
   *  give one, and for other kinds). */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  quantityValue: number | null;

  /** Unit of `quantityValue` — 'liter' | 'tonne' (null for other kinds). */
  @Column({ type: 'varchar', length: 8, nullable: true })
  quantityUnit: RequestUnit | null;

  /** Line items for stationery / spare-parts requests (null otherwise). */
  @Column({ type: 'json', nullable: true })
  items: RequestItem[] | null;

  /** Sum of the line items (0 for gas/other). Kept denormalised so reports can
   *  aggregate without unpacking `items`. */
  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  totalAmount: number;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'bigint', unsigned: true })
  authorId: string;

  @Column({ type: 'varchar', length: 128 })
  authorName: string;

  @Column({ type: 'varchar', length: 12, default: 'new' })
  status: RequestStatus;

  /** When the latest review step was taken in the panel (null = still `new` →
   *  blinks red). */
  @Column({ type: 'datetime', nullable: true })
  reviewedAt: Date | null;

  /** The CEO/manager who reviewed it. `id` is per-DB; the NAME is what the
   *  branch sees, so it is stored alongside (like authorName). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  reviewedById: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  reviewedByName: string | null;

  /** The CEO's optional note when approving/rejecting/closing. */
  @Column({ type: 'text', nullable: true })
  decisionNote: string | null;

  @Column({ type: 'varchar', length: 8, default: 'edge' })
  source: RequestSource;
}
