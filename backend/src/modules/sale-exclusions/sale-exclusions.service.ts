import { Injectable } from '@nestjs/common';
import { ObjectLiteral, Raw, SelectQueryBuilder } from 'typeorm';
import { Sale } from '../sales/sale.entity';
import { Shift } from '../shifts/shift.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { CorporateClient } from '../clients/client.entity';
import { scopeFillial } from '../fillials/fillial-context';
import { TenantDb } from '../../common/tenant/tenant-db';
import { isCloud } from '../../common/sync/sync-role';

/** Correlated-subquery alias. `__`-prefixed like `scopeFillial`'s `:__fid` so it
 *  can never collide with a caller's own alias (`s`, `r`, `e`, `t`). */
const SX = '__sx';

/**
 * The ONE place that knows what "an excluded sale" means.
 *
 * A CEO can mark any sale excluded from the CEO panel; the ruling travels down
 * as a {@link SaleExclusion} row (see that entity for the sync rationale) and
 * every ACCOUNTING read on the station then has to pretend the sale is not
 * there. Rather than teach ~15 query sites the join, they all take one
 * expression from here — so the rule has a single definition and a single place
 * to audit.
 *
 * TWO HARD BOUNDARIES, both deliberate:
 *
 *  1. **Everywhere except the cloud.** A monoblock is the station whether it runs
 *     `SYNC_ROLE=edge` or the legacy `off` — which is also what you get when the
 *     variable is absent entirely — so both must show the adjusted books. Keying
 *     this on `isEdge` was a real bug: a station with no `SYNC_ROLE` in its env
 *     silently kept showing excluded sales. Only the CLOUD instance keeps the
 *     originals, matching the CEO panel (a separate app with its own role-based
 *     filter). On a standalone `off` station no exclusion can ever arrive, so
 *     `sale_exclusions` stays empty, the added predicate is always true, and the
 *     figures there are unchanged.
 *
 *  2. **Accounting only, never physical.** Callers must NOT apply this to the
 *     pump's 902 lifetime-counter chain (`lastSale902`,
 *     `litersAfterSaleForColumn`, `litersByColumnForShift`,
 *     `amountByColumnForShift`, the shift-close reconcile) or to the tank
 *     ledger. Those reconcile recorded sales against fuel that physically left
 *     the tank; hiding a sale from them would look like unaccounted litres and
 *     the station would mint a phantom 'lost' sale for fuel it had already sold.
 */
@Injectable()
export class SaleExclusionsService {
  constructor(private readonly tdb: TenantDb) {}

  /** Whether this process hides excluded sales at all — every non-cloud instance
   *  (edge AND legacy `off`, see boundary 1). The station has no on/off of its
   *  own: it simply OBEYS the CEO by honouring whatever `sale_exclusions` rows
   *  were pulled down (an empty table → the predicate is always true → figures
   *  unchanged). The CEO panel's `EXCLUDE_SALES` flag gates whether a ruling can
   *  be CREATED at all, so nothing is hidden until the owner turns it on there. */
  get active(): boolean {
    return !isCloud;
  }

  /** SQL boolean: the sale behind `alias` is NOT excluded. Safe for a sale whose
   *  `syncId` is still null (a pre-sync legacy row) — `= NULL` never matches, so
   *  it reads as "not excluded", which is also the only correct answer: a row the
   *  CEO cannot address cannot have been excluded. */
  notExcludedExpr(alias: string): string {
    return (
      `NOT EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
      ` WHERE ${SX}.saleSyncId = ${alias}.syncId` +
      ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`
    );
  }

  /** Hide excluded sales from a sales query builder. No-op off-edge. */
  applyToQb<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    alias: string,
  ): SelectQueryBuilder<T> {
    if (!this.active) return qb;
    return qb.andWhere(this.notExcludedExpr(alias));
  }

  /** Refuel twin of {@link notExcludedExpr}: the refuel behind `alias` mirrors a
   *  sale that is NOT excluded, via the refuel's own `saleSyncId` link. A manual
   *  refuel (null saleSyncId) reads as "not excluded" — correct, it has no sale to
   *  address. This is how excluding a corporate sale also drops its qarzdorlik. */
  notExcludedRefuelExpr(alias: string): string {
    return (
      `NOT EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
      ` WHERE ${SX}.saleSyncId = ${alias}.saleSyncId` +
      ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`
    );
  }

  /** Hide the refuels of excluded sales from a client_refuels query builder — the
   *  corporate-debt twin of {@link applyToQb}. No-op off-edge. */
  applyToRefuelQb<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    alias: string,
  ): SelectQueryBuilder<T> {
    if (!this.active) return qb;
    return qb.andWhere(this.notExcludedRefuelExpr(alias));
  }

  /** The same rule as a `find`/`findAndCount` where-condition, to be assigned to
   *  the `syncId` key (mirrors how `paymentsHasMethod` is applied to `payments`).
   *  Only call when {@link active}. */
  notExcludedWhere() {
    return Raw(
      (col) =>
        `NOT EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
        ` WHERE ${SX}.saleSyncId = ${col}` +
        ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`,
    );
  }

  /** Refuels-list twin of {@link notExcludedWhere}: assign to the `saleSyncId` key
   *  of a ClientRefuel find-where so the /refuels list drops an excluded sale's
   *  fill (keeping the list in step with the exclusion-adjusted cards). Only call
   *  when {@link active}. */
  notExcludedRefuelWhere() {
    return Raw(
      (col) =>
        `NOT EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
        ` WHERE ${SX}.saleSyncId = ${col}` +
        ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`,
    );
  }

  /** `SUM(expr)` counting only non-excluded sales — for a query that must ALSO
   *  report a physical figure from the same rows (columnsRanking reads the 902
   *  bracket alongside the money, and that bracket must keep seeing every row).
   *  Off-edge this is a plain `SUM(expr)`, byte-identical to today. */
  sumNotExcluded(alias: string, expr: string): string {
    return this.active
      ? `SUM(CASE WHEN ${this.notExcludedExpr(alias)} THEN ${expr} ELSE 0 END)`
      : `SUM(${expr})`;
  }

  /** `COUNT(*)` counting only non-excluded sales. See {@link sumNotExcluded}. */
  countNotExcluded(alias: string): string {
    return this.active
      ? `COUNT(CASE WHEN ${this.notExcludedExpr(alias)} THEN 1 END)`
      : 'COUNT(*)';
  }

  /** Σ of the EXCLUDED sales of each given shift, keyed by shiftId. Empty when
   *  inactive or when nothing in the set is excluded. */
  async excludedTotalsByShift(
    shiftIds: string[],
  ): Promise<Record<string, { liters: number; amount: number; count: number }>> {
    const out: Record<string, { liters: number; amount: number; count: number }> = {};
    if (!this.active || shiftIds.length === 0) return out;
    const rows = await this.tdb
      .repoSync(Sale)
      .createQueryBuilder('s')
      .select('s.shiftId', 'shiftId')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL')
      .andWhere('s.shiftId IN (:...ids)', { ids: shiftIds })
      .andWhere(
        `EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
          ` WHERE ${SX}.saleSyncId = s.syncId` +
          ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`,
      )
      .groupBy('s.shiftId')
      .getRawMany<{ shiftId: string; liters: string; amount: string; count: string }>();
    for (const r of rows) {
      out[String(r.shiftId)] = {
        liters: Number(r.liters),
        amount: Number(r.amount),
        count: Number(r.count),
      };
    }
    return out;
  }

  /**
   * Subtract each shift's excluded sales from its DENORMALIZED totals.
   *
   * PRESENTATION ONLY — never call this on a row that is about to be saved.
   * `Shift.totalLiters/totalAmount/totalTransactions` are accumulated per fill
   * and FROZEN at close; they are not recomputed from sale rows, so excluding a
   * sale afterwards cannot move them on its own. We therefore leave the stored
   * snapshot alone (it stays the CEO's original) and subtract at the moment of
   * display. `ShiftsService.close()` re-reads and re-saves the shift row, so an
   * adjusted value reaching that path would be written back and the original
   * lost forever — hence this lives at the controller boundary, not in
   * `ShiftsService.get()`.
   *
   * Shifts with nothing excluded are returned completely untouched (same object,
   * same runtime types), so the common response is byte-identical to today.
   */
  async adjustShiftTotals<T extends Shift>(rows: T[]): Promise<T[]> {
    if (!this.active || rows.length === 0) return rows;
    const byShift = await this.excludedTotalsByShift(rows.map((r) => String(r.id)));
    if (Object.keys(byShift).length === 0) return rows;
    return rows.map((r) => {
      const ex = byShift[String(r.id)];
      if (!ex) return r;
      return Object.assign(Object.create(Object.getPrototypeOf(r)), r, {
        totalLiters: +(Number(r.totalLiters) - ex.liters).toFixed(3),
        totalAmount: +(Number(r.totalAmount) - ex.amount).toFixed(2),
        totalTransactions: Math.max(0, Number(r.totalTransactions) - ex.count),
      }) as T;
    });
  }

  /** {@link adjustShiftTotals} for a single row (or null passthrough). */
  async adjustShift<T extends Shift>(row: T | null): Promise<T | null> {
    if (!row) return row;
    const [adjusted] = await this.adjustShiftTotals([row]);
    return adjusted;
  }

  /** Σ of the EXCLUDED refuels of each given client, keyed by clientId. `charged`
   *  is every excluded fill; `debt` is only the 'debt'-status ones (the basis
   *  `recomputeBalances` uses), so a settled-then-excluded fill leaves balanceDebt
   *  alone. Edge/off only — `refuel.clientId` is the LOCAL `corporate_clients.id`
   *  here, so it matches the client rows directly. Empty when inactive. */
  async excludedRefuelsByClient(
    clientIds: string[],
  ): Promise<Record<string, { charged: number; debt: number; liters: number }>> {
    const out: Record<string, { charged: number; debt: number; liters: number }> = {};
    if (!this.active || clientIds.length === 0) return out;
    const rows = await this.tdb
      .repoSync(ClientRefuel)
      .createQueryBuilder('r')
      .select('r.clientId', 'clientId')
      .addSelect('COALESCE(SUM(r.amount),0)', 'charged')
      .addSelect("COALESCE(SUM(CASE WHEN r.paymentStatus = 'debt' THEN r.amount ELSE 0 END),0)", 'debt')
      .addSelect('COALESCE(SUM(r.liters),0)', 'liters')
      .where('r.deletedAt IS NULL')
      .andWhere('r.clientId IN (:...ids)', { ids: clientIds })
      .andWhere(
        `EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
          ` WHERE ${SX}.saleSyncId = r.saleSyncId` +
          ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`,
      )
      .groupBy('r.clientId')
      .getRawMany<{ clientId: string; charged: string; debt: string; liters: string }>();
    for (const r of rows) {
      out[String(r.clientId)] = {
        charged: Number(r.charged),
        debt: Number(r.debt),
        liters: Number(r.liters),
      };
    }
    return out;
  }

  /**
   * Subtract each client's excluded refuels from its DENORMALIZED stored balances
   * (`corporate_clients.totalCharged` / `balanceDebt`). Presentation only, exactly
   * like {@link adjustShiftTotals}: `recomputeBalances` owns the stored value and
   * is NEVER made exclusion-aware, so this adjusts at the display boundary. The
   * paid ledger (`totalPaid`) is untouched — real cash is never excluded. Clients
   * with nothing excluded come back untouched (same object, same string decimals).
   */
  async adjustClientBalances<T extends CorporateClient>(rows: T[]): Promise<T[]> {
    if (!this.active || rows.length === 0) return rows;
    const byClient = await this.excludedRefuelsByClient(rows.map((r) => String(r.id)));
    if (Object.keys(byClient).length === 0) return rows;
    return rows.map((r) => {
      const ex = byClient[String(r.id)];
      if (!ex) return r;
      return Object.assign(Object.create(Object.getPrototypeOf(r)), r, {
        totalCharged: (Number(r.totalCharged) - ex.charged).toFixed(2),
        balanceDebt: (Number(r.balanceDebt) - ex.debt).toFixed(2),
      }) as T;
    });
  }

  /** Branch-scoped Σ of EXCLUDED refuels (charged/debt/liters) — for adjusting an
   *  AGGREGATE that sums the stored balances (ClientsService.statistics). Scope
   *  matches the caller's own `scopeFillial`. Zero when inactive. */
  async excludedRefuelTotals(): Promise<{ charged: number; debt: number; liters: number }> {
    if (!this.active) return { charged: 0, debt: 0, liters: 0 };
    const qb = this.tdb
      .repoSync(ClientRefuel)
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.amount),0)', 'charged')
      .addSelect("COALESCE(SUM(CASE WHEN r.paymentStatus = 'debt' THEN r.amount ELSE 0 END),0)", 'debt')
      .addSelect('COALESCE(SUM(r.liters),0)', 'liters')
      .where('r.deletedAt IS NULL')
      .andWhere(
        `EXISTS (SELECT 1 FROM sale_exclusions ${SX}` +
          ` WHERE ${SX}.saleSyncId = r.saleSyncId` +
          ` AND ${SX}.excluded = 1 AND ${SX}.deletedAt IS NULL)`,
      );
    scopeFillial(qb, 'r');
    const r = await qb.getRawOne<{ charged: string; debt: string; liters: string }>();
    return { charged: Number(r?.charged ?? 0), debt: Number(r?.debt ?? 0), liters: Number(r?.liters ?? 0) };
  }
}
