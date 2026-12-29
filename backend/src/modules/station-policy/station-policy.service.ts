import { Injectable, Logger } from '@nestjs/common';
import { Not } from 'typeorm';
import { StationPolicy } from './station-policy.entity';
import { Shift } from '../shifts/shift.entity';
import { fillialWhere } from '../fillials/fillial-context';
import { TenantDb } from '../../common/tenant/tenant-db';
import { isCloud } from '../../common/sync/sync-role';

/** The policy as the station applies it — every rule already resolved. */
export interface StationPolicyView {
  /** Hide the 902 column on the Sales page. */
  hide902: boolean;
  /** Hide the Statistics page (menu, route and `/statistics/*` API). */
  hideStatistics: boolean;
  /** Earliest moment the history pages may show, or null = unlimited. The
   *  rolling `historyMonths` is resolved against "now" at read time, so the
   *  floor advances by itself day after day. Never later than the start of
   *  today, and never inside the shift that is currently open — see get(). */
  historyFloor: Date | null;
}

const DEFAULTS: StationPolicyView = { hide902: false, hideStatistics: false, historyFloor: null };

/**
 * Resolve the two optional bounds of a policy row to one absolute floor as of
 * `now`. Rolling months → the start of the local day N calendar months back,
 * with the day clamped to the target month's length ("1 month before Mar 31"
 * is Feb 28, not JS's rolled-over Mar 3). When both bounds are set the later
 * one wins — the stricter limit. Pure, so it is unit-testable.
 */
export function historyFloor(
  p: { historyMonths: number | null; historyFrom: Date | null },
  now: Date,
): Date | null {
  let floor: Date | null = null;
  const months = Number(p.historyMonths);
  if (Number.isFinite(months) && months > 0) {
    const n = Math.floor(months);
    const y = now.getFullYear();
    const m = now.getMonth() - n;
    const lastDay = new Date(y, m + 1, 0).getDate();
    floor = new Date(y, m, Math.min(now.getDate(), lastDay), 0, 0, 0, 0);
  }
  if (p.historyFrom) {
    const fixed = p.historyFrom instanceof Date ? p.historyFrom : new Date(p.historyFrom);
    if (!isNaN(fixed.getTime()) && (!floor || fixed > floor)) floor = fixed;
  }
  return floor;
}

/** `max(from, floor)`: a requested window start never precedes the floor. A
 *  missing or unparseable `from` is returned as is (`NaN` never compares below
 *  the floor) — the caller then applies the floor as its own predicate. Pure. */
export function clampToFloor<T extends Date | undefined>(from: T, floor: Date | null): T {
  if (!from || !floor) return from;
  return (from < floor ? floor : from) as T;
}

/** Canonical local "YYYY-MM-DD HH:mm:ss" — the date format the terminal UI and
 *  its URL params speak (see frontend DateRangePicker). Local time on purpose:
 *  the backend and the browser run on the same monoblock. */
export function fmtLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

/**
 * The ONE place that knows what the owner's station policy means.
 *
 * The CEO sets the rules in the panel; they travel down as a {@link StationPolicy}
 * row (see the entity for the sync rationale). Every consumer on the station —
 * the history list services and the shift reads that apply the floor, the
 * guard that hides Statistics, and the permission-free `/settings/layout` the
 * UI reads its display rules from — takes the resolved view from here, so the
 * rule has a single definition and a single place to audit.
 *
 * BOUNDARY — everywhere except the cloud, the same ruling as
 * SaleExclusionsService: a monoblock is the station whether it runs
 * `SYNC_ROLE=edge` or the legacy `off`. On a standalone `off` station no row can
 * ever arrive, so the table stays empty and every rule keeps its default. The
 * CLOUD instance (and therefore the online demo tenant) always answers with the
 * defaults, matching the CEO panel, which shows the owner everything.
 *
 * THE FLOOR AND THE OPEN SHIFT — the floor hides HISTORY, never the shift in
 * progress: it is capped at the open (or closing) shift's `openedAt`, so the
 * operator's live totals, the «Joriy smena» filter and the Shifts table always
 * show the current shift whole, however the owner set the bounds. It is also
 * capped at the start of today, so a floor in the future (which the panel
 * refuses, but a row could still carry) can never blank every page.
 */
@Injectable()
export class StationPolicyService {
  private readonly log = new Logger('StationPolicy');
  private warnedReadFailure = false;

  constructor(private readonly tdb: TenantDb) {}

  /** Whether this process obeys a policy at all — every non-cloud instance. */
  get active(): boolean {
    return !isCloud;
  }

  /**
   * The resolved policy for this station. Defaults when inactive or no row.
   *
   * FAIL-OPEN by design: this is read on the hot path of the Dashboard's
   * `/settings/layout` and of every history request, so a read failure (a DB
   * hiccup, a table that has not materialised yet) must degrade to "no policy"
   * — i.e. today's behaviour — rather than take those pages down. Logged once.
   */
  async get(): Promise<StationPolicyView> {
    if (!this.active) return DEFAULTS;
    try {
      // Newest row wins should more than one ever exist (the panel upserts a
      // single row, so normally there is exactly one). Soft-deleted rows are
      // excluded by the repository by default.
      const row = await this.tdb
        .repoSync(StationPolicy)
        .findOne({ where: {}, order: { updatedAt: 'DESC' } });
      if (!row) return DEFAULTS;
      const now = new Date();
      let floor = historyFloor(row, now);
      if (floor) {
        // Never in the future: at most the start of today.
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (floor > today) floor = today;
        // Never inside the shift in progress (open or mid-close). The earliest
        // such shift bounds the floor; a closed shift never does.
        const live = await this.tdb.repoSync(Shift).findOne({
          where: { ...fillialWhere(), status: Not('closed') },
          order: { openedAt: 'ASC' },
        });
        if (live?.openedAt && live.openedAt < floor) floor = live.openedAt;
      }
      return {
        // SQLite hands booleans back as 0/1 — normalise, never compare to `true`.
        hide902: !!row.hide902,
        hideStatistics: !!row.hideStatistics,
        historyFloor: floor,
      };
    } catch (e: any) {
      if (!this.warnedReadFailure) {
        this.warnedReadFailure = true;
        this.log.warn(`station policy unreadable, applying defaults: ${e?.message ?? e}`);
      }
      return DEFAULTS;
    }
  }

  /** The history floor alone — for services that apply it as their own
   *  predicate (so a request WITHOUT a date range is floored too). */
  async historyFloor(): Promise<Date | null> {
    return (await this.get()).historyFloor;
  }

  /** Clamp a requested window start to the floor: `max(from, floor)`. A
   *  missing/unparseable `from` passes through — see {@link clampToFloor}. */
  async clampFrom<T extends Date | undefined>(from: T): Promise<T> {
    if (!from) return from;
    return clampToFloor(from, await this.historyFloor());
  }
}
