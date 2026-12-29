import { Column, Entity } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/**
 * The owner's rules for what a STATION shows its operators — set in the CEO
 * panel, obeyed by the monoblock. One row per tenant: the panel writes it with
 * `fillialId = NULL`, which the pull serves to EVERY branch (see
 * SyncServerService.pull: `fillialId = :fid OR fillialId IS NULL`).
 *
 * DIRECTION: cloud-authoritative (`@SyncOwned('cloud')`) + PULLABLE, exactly
 * like SaleExclusion — the panel is the only author, each station pulls the row
 * and only READS it (StationPolicyService). The terminal has no controller or
 * DTO for this entity on purpose: neither an operator nor the station's
 * super-admin can change it from the monoblock, and it survives offline in the
 * local SQLCipher DB until the owner changes it again.
 *
 * NO ROW → every rule at its default → the station behaves exactly as before
 * this table existed. A standalone `off` station never receives one.
 *
 * Changing a rule is an UPDATE of the same row, never a soft-delete: the pull is
 * driven by an `(updatedAt, id)` cursor, and `save()` is the only write that is
 * guaranteed to bump `updatedAt`, so a change (including switching a rule OFF)
 * is guaranteed to reach the station. `deletedAt` is still honoured on read.
 */
@SyncOwned('cloud')
@Entity('station_policy')
export class StationPolicy extends BaseEntity {
  /** Hide the "902" column (the pump's lifetime counter read at each sale) from
   *  the Sales page. Default false = shown, as today. Display-only — it never
   *  touches the counter itself, the shift-close reconcile or accounting. */
  @Column({ type: 'boolean', default: false })
  hide902: boolean;

  /** Hide the whole Statistics page from the station: the menu entry, the
   *  route and every `/statistics/*` endpoint (Excel exports included) — for
   *  EVERY station user, the station super-admin too (the owner reads the
   *  statistics in the CEO panel). Default false = shown, as today. */
  @Column({ type: 'boolean', default: false })
  hideStatistics: boolean;

  /** Rolling history window for the search pages (sales, shifts, statistics):
   *  the operator may look back at most this many months from now. NULL = no
   *  limit. Resolved to an absolute floor by StationPolicyService. */
  @Column({ type: 'int', unsigned: true, nullable: true })
  historyMonths: number | null;

  /** Fixed earliest moment the operator may look back to. NULL = none. When both
   *  bounds are set the LATER one wins (the stricter limit). */
  @Column({ type: 'datetime', nullable: true })
  historyFrom: Date | null;

  /** Audit — the CEO account that last changed the policy. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  actorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  actorName: string | null;
}
