import { Injectable, forwardRef, Inject } from '@nestjs/common';
import { Between } from 'typeorm';
import { Sale } from '../sales/sale.entity';
import { Expense } from '../expenses/expense.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { PriceHistory } from '../settings/price-history.entity';
import { Shift } from '../shifts/shift.entity';
import { FuelColumn } from '../columns/column.entity';
import { TankEvent } from '../tank/tank-event.entity';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { SettingsService } from '../settings/settings.service';
import { TenantDb } from '../../common/tenant/tenant-db';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import { isSqlite } from '../../common/config/db-type';

export type Bucket = 'hour' | 'day' | 'week' | 'month' | 'year';

@Injectable()
export class StatisticsService {
  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly exclusions: SaleExclusionsService,
  ) {}

  private get sales() {
    return this.tdb.repoSync(Sale);
  }
  private get expenses() {
    return this.tdb.repoSync(Expense);
  }
  private get shifts() {
    return this.tdb.repoSync(Shift);
  }
  private get columns() {
    return this.tdb.repoSync(FuelColumn);
  }
  private get tank() {
    return this.tdb.repoSync(TankEvent);
  }
  private get refuels() {
    return this.tdb.repoSync(ClientRefuel);
  }
  private get priceHistory() {
    return this.tdb.repoSync(PriceHistory);
  }

  /** Sales aggregated by hour-of-day (0–23), branch-scoped. */
  async salesByHour(opts: { from: Date; to: Date }) {
    const qb = this.sales
      .createQueryBuilder('s')
      // Driver-aware hour-of-day: MySQL HOUR() vs SQLite strftime('%H') (→ '00'..'23',
      // cast to int). SQLite has no HOUR().
      .select(isSqlite ? "CAST(strftime('%H', s.soldAt) AS INTEGER)" : 'HOUR(s.soldAt)', 'hour')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('hour')
      .orderBy('hour', 'ASC');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    const rows = await qb.getRawMany<{ hour: string; amount: string; liters: string; count: string }>();
    return rows.map((r) => ({ hour: Number(r.hour), amount: Number(r.amount), liters: Number(r.liters), count: Number(r.count) }));
  }

  /** Sales aggregated by weekday (dow 0=Monday … 6=Sunday). MySQL WEEKDAY() has
   *  that exact 0=Mon..6=Sun convention; SQLite strftime('%w') is 0=Sun..6=Sat, so
   *  remap (w+6)%7 to match — Mon(1)→0, Sun(0)→6. */
  async salesByWeekday(opts: { from: Date; to: Date }) {
    const qb = this.sales
      .createQueryBuilder('s')
      .select(
        isSqlite ? "((CAST(strftime('%w', s.soldAt) AS INTEGER) + 6) % 7)" : 'WEEKDAY(s.soldAt)',
        'dow',
      )
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('dow')
      .orderBy('dow', 'ASC');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    const rows = await qb.getRawMany<{ dow: string; amount: string; liters: string; count: string }>();
    return rows.map((r) => ({ dow: Number(r.dow), amount: Number(r.amount), liters: Number(r.liters), count: Number(r.count) }));
  }

  /** Top corporate clients by sales amount in the window. */
  async topClients(opts: { from: Date; to: Date }, limit = 10) {
    const qb = this.sales
      .createQueryBuilder('s')
      .select('s.clientId', 'clientId')
      .addSelect('s.clientName', 'name')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL')
      .andWhere('s.clientId IS NOT NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('s.clientId, s.clientName')
      .orderBy('amount', 'DESC')
      .limit(limit);
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    const rows = await qb.getRawMany<{ name: string; amount: string; liters: string; count: string }>();
    return rows.map((r) => ({ name: r.name ?? '—', amount: Number(r.amount), liters: Number(r.liters), count: Number(r.count) }));
  }

  /** Outstanding client debt — a CURRENT-STATE metric (Σ unpaid refuels per
   *  client). Date range is intentionally ignored — the owner cares who owes
   *  money right now; branch filter still applies. */
  async outstandingDebt(limit = 10) {
    const qb = this.refuels
      .createQueryBuilder('r')
      .select('r.clientName', 'name')
      .addSelect('COALESCE(SUM(r.amount),0)', 'amount')
      .addSelect('COUNT(*)', 'count')
      .addSelect('MAX(r.filledAt)', 'last')
      .where('r.deletedAt IS NULL')
      .andWhere(`r.paymentStatus = 'debt'`)
      .groupBy('r.clientId, r.clientName')
      .orderBy('amount', 'DESC')
      .limit(limit);
    scopeFillial(qb, 'r');
    this.exclusions.applyToRefuelQb(qb, 'r');
    const rows = await qb.getRawMany<{ name: string; amount: string; count: string; last: string }>();
    return rows.map((r) => ({ name: r.name ?? '—', amount: Number(r.amount), count: Number(r.count), last: r.last ?? null }));
  }

  /** Retail price-change log (price_history) within the window, oldest first. */
  async priceChangeHistory(opts: { from: Date; to: Date }) {
    const rows = await this.priceHistory.find({
      where: { ...fillialWhere(), createdAt: Between(opts.from, opts.to) },
      order: { createdAt: 'ASC' },
    });
    return rows.map((p) => ({
      changedAt: p.createdAt,
      oldPrice: Number(p.oldPrice),
      newPrice: Number(p.newPrice),
      changedByName: p.changedByName ?? p.operatorName ?? null,
      source: p.source,
    }));
  }

  /** Σ corporate-refuel amount in the window — the "Quyilish" KPI. */
  async refuelTotal(opts: { from: Date; to: Date }) {
    const qb = this.refuels
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.amount),0)', 'amount')
      .where('r.deletedAt IS NULL')
      .andWhere('r.filledAt BETWEEN :from AND :to', opts);
    scopeFillial(qb, 'r');
    this.exclusions.applyToRefuelQb(qb, 'r');
    const row = await qb.getRawOne<{ amount: string }>();
    return Number(row?.amount ?? 0);
  }

  /** Client debt incurred per time bucket — Σ corporate-refuel amount booked as
   *  'debt' (filledAt). Mirrors the CEO panel's debt-overlay on the sales chart.
   *  Branch-scoped; not filtered by column/shift (debt is client-level). */
  async debtTimeline(opts: { from: Date; to: Date; bucket: Bucket }) {
    const qb = this.refuels
      .createQueryBuilder('r')
      .select(this.bucketExpr('r.filledAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(r.amount),0)', 'debt')
      .where('r.deletedAt IS NULL')
      .andWhere(`r.paymentStatus = 'debt'`)
      .andWhere('r.filledAt BETWEEN :from AND :to', { from: opts.from, to: opts.to })
      .groupBy('bucket')
      .orderBy('bucket', 'ASC');
    scopeFillial(qb, 'r');
    this.exclusions.applyToRefuelQb(qb, 'r');
    const rows = await qb.getRawMany<{ bucket: string; debt: string }>();
    return rows.map((r) => ({ bucket: r.bucket, debt: Number(r.debt) }));
  }

  /** Sales bucketed by time */
  async salesOverTime(opts: { from: Date; to: Date; bucket: Bucket; columnId?: string; shiftId?: string }) {
    const qb = this.sales
      .createQueryBuilder('s')
      .select(this.bucketExpr('s.soldAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', { from: opts.from, to: opts.to })
      .groupBy('bucket')
      .orderBy('bucket', 'ASC');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    if (opts.columnId) qb.andWhere('s.columnId = :c', { c: opts.columnId });
    if (opts.shiftId) qb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    const rows = await qb.getRawMany<{ bucket: string; amount: string; liters: string; count: string }>();

    // Overlay client debt per bucket (Σ refuels booked as 'debt'). Same bucket
    // key, merged client-side so the sales chart can plot amount vs debt.
    const debtByBucket = new Map(
      (await this.debtTimeline({ from: opts.from, to: opts.to, bucket: opts.bucket })).map(
        (d) => [d.bucket, d.debt] as [string, number],
      ),
    );
    return rows.map((r) => ({
      bucket: r.bucket,
      amount: Number(r.amount),
      liters: Number(r.liters),
      count: Number(r.count),
      debt: debtByBucket.get(r.bucket) ?? 0,
    }));
  }

  /** Top columns by liters, with the 902 (lifetime counter) delta dispensed in
   *  the window. `dispensed` is the physical volume the pult metered — the last
   *  902 reading in the window minus the last reading BEFORE it (a column with no
   *  earlier sale: its first fill's reading less that fill) — independent of
   *  the recorded sales liters (mirrors the CEO panel's per-column 902 chart). */
  async columnsRanking(opts: { from: Date; to: Date; shiftId?: string }) {
    const qb = this.sales
      .createQueryBuilder('s')
      .select('s.columnId', 'columnId')
      .addSelect('s.columnNumber', 'columnNumber')
      // Money/volume are ACCOUNTING, so a CEO-excluded sale drops out of them —
      // but the 902 bracket below is PHYSICAL (what the pult actually metered)
      // and must keep seeing every row, or `dispensed` would shrink whenever the
      // excluded sale happened to be the window's first/last counter reading.
      // Hence the exclusion goes into the AGGREGATES here, not into the WHERE.
      .addSelect(`COALESCE(${this.exclusions.sumNotExcluded('s', 's.liters')},0)`, 'liters')
      .addSelect(`COALESCE(${this.exclusions.sumNotExcluded('s', 's.amount')},0)`, 'amount')
      .addSelect(this.exclusions.countNotExcluded('s'), 'count')
      // A sale's 902 is read AFTER its fill: the bare MIN would drop the first fill.
      .addSelect('MIN(s.lifetimeCounterL - s.liters)', 'minC')
      .addSelect('MAX(s.lifetimeCounterL)', 'maxC')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('s.columnId, s.columnNumber')
      .orderBy('liters', 'DESC');
    scopeFillial(qb, 's');
    if (opts.shiftId) qb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    const rows = await qb.getRawMany();

    // Each column's last 902 reading strictly BEFORE the window — the baseline
    // we measure the in-window dispensed volume from.
    const beforeQb = this.sales
      .createQueryBuilder('s')
      .select('s.columnId', 'columnId')
      .addSelect('MAX(s.lifetimeCounterL)', 'beforeC')
      .where('s.deletedAt IS NULL')
      .andWhere('s.lifetimeCounterL IS NOT NULL')
      .andWhere('s.soldAt < :from', { from: opts.from })
      .groupBy('s.columnId');
    scopeFillial(beforeQb, 's');
    const beforeMap = new Map<string, number>();
    for (const r of await beforeQb.getRawMany()) {
      if (r.beforeC != null) beforeMap.set(String(r.columnId), Number(r.beforeC));
    }

    return rows.map((r) => {
      const hasCounter = r.maxC != null;
      const after = hasCounter ? Number(r.maxC) : null;
      const before = hasCounter
        ? beforeMap.has(String(r.columnId)) ? beforeMap.get(String(r.columnId))! : Number(r.minC)
        : null;
      const dispensed =
        before != null && after != null ? Math.max(0, +(after - before).toFixed(3)) : null;
      return {
        columnId: r.columnId,
        columnNumber: Number(r.columnNumber),
        liters: Number(r.liters),
        amount: Number(r.amount),
        count: Number(r.count),
        before,
        after,
        dispensed,
      };
    });
  }

  /** Per-payment-method split. Split sales carry `paymentMethod='mixed'` with the
   *  real per-tender amounts in the `payments` JSON; we expand those so each
   *  tender (cash/card/…) gets its true share instead of a lumped "mixed" bucket
   *  — keeping the cash-vs-card drawer totals accurate. */
  async paymentSplit(opts: { from: Date; to: Date; shiftId?: string }) {
    const qb = this.sales
      .createQueryBuilder('s')
      .select('s.paymentMethod', 'method')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('s.paymentMethod');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    if (opts.shiftId) qb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    const rows = await qb.getRawMany();

    // Aggregate, distributing the 'mixed' bucket across its real tenders.
    const totals = new Map<string, number>();
    for (const r of rows) {
      if (r.method !== 'mixed') totals.set(r.method, (totals.get(r.method) ?? 0) + Number(r.amount));
    }
    const mixedTotal = Number(rows.find((r) => r.method === 'mixed')?.amount ?? 0);
    if (mixedTotal > 0) {
      const linesQb = this.sales
        .createQueryBuilder('s')
        .select('s.payments', 'payments')
        .where('s.deletedAt IS NULL')
        .andWhere("s.paymentMethod = 'mixed'")
        .andWhere('s.soldAt BETWEEN :from AND :to', opts);
      scopeFillial(linesQb, 's');
      this.exclusions.applyToQb(linesQb, 's');
      if (opts.shiftId) linesQb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
      const mixed = await linesQb.getRawMany();
      for (const m of mixed) {
        // TypeORM returns a JSON column as a parsed array (or a string on some
        // drivers) — handle both defensively.
        let lines: Array<{ method: string; amount: number }> = [];
        try {
          lines = typeof m.payments === 'string' ? JSON.parse(m.payments) : (m.payments ?? []);
        } catch { lines = []; }
        for (const l of lines) {
          const amt = Number(l?.amount);
          if (l?.method && Number.isFinite(amt)) totals.set(l.method, (totals.get(l.method) ?? 0) + amt);
        }
      }
    }
    return [...totals.entries()].map(([method, amount]) => ({ method, amount }));
  }

  /** P&L summary.
   *
   *  COGS is computed as `SUM(s.liters * s.costPerLiter)` over the sales in
   *  the window — each sale row carries the wholesale weighted-average cost
   *  AT THE MOMENT IT WAS SOLD (snapshotted by SalesService.recordCompletedFill).
   *  This gives an accurate per-period profit, unlike summing raw delivery
   *  costs which would charge a whole delivery to the day it arrived even if
   *  most of it is sold later.
   *
   *  Legacy rows from before this feature have `costPerLiter = 0`; for those
   *  we fall back to the current `Settings.avgCostPerLiter` so old data still
   *  produces something meaningful (slightly inaccurate but not catastrophic).
   *
   *  Also returns the raw `deliveryCosts` (legacy COGS basis) so the UI can
   *  expose it as a "cash spent on inventory in this window" KPI separately
   *  from the accounting-accurate COGS. */
  async pnl(opts: { from: Date; to: Date; shiftId?: string }) {
    const salesQb = this.sales
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .addSelect('COALESCE(SUM(s.liters * s.costPerLiter),0)', 'cogsFromSnapshot')
      .addSelect('COALESCE(SUM(CASE WHEN s.costPerLiter = 0 THEN s.liters ELSE 0 END),0)', 'litersWithoutCost')
      .where('s.soldAt BETWEEN :from AND :to AND s.deletedAt IS NULL', opts);
    scopeFillial(salesQb, 's');
    this.exclusions.applyToQb(salesQb, 's');
    if (opts.shiftId) salesQb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    const sales = await salesQb.getRawOne<{
      amount: string;
      liters: string;
      cogsFromSnapshot: string;
      litersWithoutCost: string;
    }>();
    // Expenses ARE tied to a shift (ExpensesService.create() auto-stamps the
    // current open shiftId), so when a shift filter is active we filter on
    // shiftId. Without a shift filter we fall back to the date range, which
    // also catches legacy expenses that have no shiftId set.
    const expQb = this.expenses
      .createQueryBuilder('e')
      .select('COALESCE(SUM(e.amount),0)', 'amount')
      .where('e.deletedAt IS NULL');
    scopeFillial(expQb, 'e');
    if (opts.shiftId) {
      expQb.andWhere('e.shiftId = :sh', { sh: opts.shiftId });
    } else {
      expQb.andWhere('e.spentAt BETWEEN :from AND :to', opts);
    }
    const exp = await expQb.getRawOne<{ amount: string }>();
    // Tank deliveries are NOT shift-bound — they arrive whenever the supplier
    // shows up, often between shifts. When a shift filter is active we omit
    // deliveryCosts entirely (a delivery that arrived during the shift would
    // otherwise inflate that shift's COGS even though most of the litres won't
    // be sold for days). The accounting-accurate per-litre COGS via
    // `Sale.costPerLiter` snapshots already handles this correctly.
    let tank: { amount: string } | undefined = { amount: '0' };
    if (!opts.shiftId) {
      const tankQb = this.tank
        .createQueryBuilder('t')
        .select('COALESCE(SUM(t.costAmount),0)', 'amount')
        .where('t.createdAt BETWEEN :from AND :to AND t.deletedAt IS NULL', opts);
      scopeFillial(tankQb, 't');
      tank = await tankQb.getRawOne<{ amount: string }>();
    }

    const revenue = Number(sales?.amount ?? 0);
    const liters = Number(sales?.liters ?? 0);
    const opex = Number(exp?.amount ?? 0);
    const deliveryCosts = Number(tank?.amount ?? 0);

    const cogsSnapshot = Number(sales?.cogsFromSnapshot ?? 0);
    const litersWithoutCost = Number(sales?.litersWithoutCost ?? 0);
    // Fall back to the LIVE avg only for legacy rows (costPerLiter = 0 in DB).
    const settings = await this.settings.get().catch(() => null);
    const liveAvg = Math.max(0, Number(settings?.avgCostPerLiter ?? 0));
    const cogs = +(cogsSnapshot + litersWithoutCost * liveAvg).toFixed(2);

    return {
      revenue,
      liters,
      cogs,
      opex,
      profit: +(revenue - cogs - opex).toFixed(2),
      // Diagnostic / informational extras — the UI can render these as
      // separate KPIs so the operator/admin can see both the accounting COGS
      // and the raw cash-out on deliveries within the window.
      avgCostPerLiter: liveAvg,
      deliveryCosts,
      legacyRowsLiters: litersWithoutCost,
    };
  }

  /** Per-shift totals (full shift rows for table).
   *
   *  `Shift.total*` is a snapshot accumulated per fill and FROZEN at close, so a
   *  sale excluded afterwards cannot move it on its own — adjustShiftTotals
   *  subtracts the excluded rows here, at the display boundary. Safe precisely
   *  because this path is read-only (statistics table + Excel export): the
   *  adjusted figures are never written back over the stored original. */
  async shiftsSummary(opts: { from: Date; to: Date }) {
    const rows = await this.shifts.find({
      where: { ...fillialWhere(), openedAt: Between(opts.from, opts.to) },
      order: { openedAt: 'DESC' },
    });
    return this.exclusions.adjustShiftTotals(rows);
  }

  /** Sales vs COGS vs expenses vs profit, bucketed over time. COGS per bucket
   *  mirrors pnl(): per-litre cost snapshots (Sale.costPerLiter) plus the live
   *  weighted-avg fallback for legacy rows with no snapshot. Profit is the true
   *  net (sales − COGS − expenses), matching the P&L KPI card. */
  async cashFlow(opts: { from: Date; to: Date; bucket: Bucket; shiftId?: string }) {
    const salesQb = this.sales
      .createQueryBuilder('s')
      .select(this.bucketExpr('s.soldAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(s.amount),0)', 'amount')
      .addSelect('COALESCE(SUM(s.liters * s.costPerLiter),0)', 'cogsSnap')
      .addSelect('COALESCE(SUM(CASE WHEN s.costPerLiter = 0 THEN s.liters ELSE 0 END),0)', 'litersNoCost')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('bucket');
    scopeFillial(salesQb, 's');
    this.exclusions.applyToQb(salesQb, 's');
    if (opts.shiftId) salesQb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    const salesAgg = await salesQb.getRawMany<{ bucket: string; amount: string; cogsSnap: string; litersNoCost: string }>();

    // Expenses ARE tied to a shift via Expense.shiftId — when a shift filter
    // is active we filter on it directly (date range still bounds the series
    // bucketing, but most expenses for the chosen shift will fall inside).
    const expQb = this.expenses
      .createQueryBuilder('e')
      .select(this.bucketExpr('e.spentAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(e.amount),0)', 'amount')
      .where('e.deletedAt IS NULL')
      .andWhere('e.spentAt BETWEEN :from AND :to', opts)
      .groupBy('bucket');
    scopeFillial(expQb, 'e');
    if (opts.shiftId) expQb.andWhere('e.shiftId = :sh', { sh: opts.shiftId });
    const expAgg = await expQb.getRawMany<{ bucket: string; amount: string }>();

    // Live weighted-avg cost — used only to value legacy litres sold before the
    // per-sale cost snapshot existed (costPerLiter = 0).
    const settings = await this.settings.get().catch(() => null);
    const liveAvg = Math.max(0, Number(settings?.avgCostPerLiter ?? 0));

    const sMap = new Map(salesAgg.map((r) => [r.bucket, Number(r.amount)]));
    const cogsMap = new Map(
      salesAgg.map((r) => [r.bucket, Number(r.cogsSnap) + Number(r.litersNoCost) * liveAvg]),
    );
    const eMap = new Map(expAgg.map((r) => [r.bucket, Number(r.amount)]));
    const buckets = [...new Set<string>([...sMap.keys(), ...eMap.keys()])].sort();

    return buckets.map((b) => {
      const sales = sMap.get(b) ?? 0;
      const cogs = cogsMap.get(b) ?? 0;
      const expenses = eMap.get(b) ?? 0;
      return {
        bucket: b,
        sales: +sales.toFixed(2),
        cogs: +cogs.toFixed(2),
        expenses: +expenses.toFixed(2),
        profit: +(sales - cogs - expenses).toFixed(2),
      };
    });
  }

  /** Tank deliveries vs sales bucketed over time, with running tank balance.
   *
   *  Deliberately NOT filtered by sale exclusions: this reconstructs the
   *  PHYSICAL stock (deliveries − litres dispensed) and must agree with the
   *  `settings.tankLiters` ledger, which an accounting exclusion never rewinds —
   *  the fuel did leave the tank. Hiding a sale here would show phantom fuel. */
  async tankChart(opts: { from: Date; to: Date; bucket: Bucket }) {
    const deliveriesQb = this.tank
      .createQueryBuilder('t')
      .select(this.bucketExpr('t.createdAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(t.liters),0)', 'liters')
      .addSelect('COALESCE(SUM(t.costAmount),0)', 'cost')
      .where('t.deletedAt IS NULL')
      .andWhere('t.createdAt BETWEEN :from AND :to', opts)
      .groupBy('bucket');
    scopeFillial(deliveriesQb, 't');
    const deliveries = await deliveriesQb.getRawMany<{ bucket: string; liters: string; cost: string }>();

    const salesAggQb = this.sales
      .createQueryBuilder('s')
      .select(this.bucketExpr('s.soldAt', opts.bucket), 'bucket')
      .addSelect('COALESCE(SUM(s.liters),0)', 'liters')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt BETWEEN :from AND :to', opts)
      .groupBy('bucket');
    scopeFillial(salesAggQb, 's');
    const salesAgg = await salesAggQb.getRawMany<{ bucket: string; liters: string }>();

    // Starting balance: cumulative deliveries minus cumulative sales BEFORE the
    // window, scoped to the acting branch when one is set. Built via QueryBuilder
    // (not raw SQL) so the driver transforms the Date bind param — a raw `.query()`
    // hands a JS Date straight to better-sqlite3, which only binds
    // numbers/strings/bigints/buffers/null and throws on the edge.
    const dBeforeQb = this.tank
      .createQueryBuilder('t')
      .select('COALESCE(SUM(t.liters),0)', 'v')
      .where('t.deletedAt IS NULL')
      .andWhere('t.createdAt < :from', { from: opts.from });
    scopeFillial(dBeforeQb, 't');
    const sBeforeQb = this.sales
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.liters),0)', 'v')
      .where('s.deletedAt IS NULL')
      .andWhere('s.soldAt < :from', { from: opts.from });
    scopeFillial(sBeforeQb, 's');
    const [dBefore, sBefore] = await Promise.all([
      dBeforeQb.getRawOne<{ v: string }>(),
      sBeforeQb.getRawOne<{ v: string }>(),
    ]);
    let runningBalance = Number(dBefore?.v ?? 0) - Number(sBefore?.v ?? 0);

    const dMap = new Map(deliveries.map((d) => [d.bucket, d]));
    const sMap = new Map(salesAgg.map((s) => [s.bucket, s]));
    const bucketSet = new Set<string>([...dMap.keys(), ...sMap.keys()]);
    const sorted = [...bucketSet].sort();

    return sorted.map((b) => {
      const dLit = Number(dMap.get(b)?.liters ?? 0);
      const sLit = Number(sMap.get(b)?.liters ?? 0);
      const cost = Number(dMap.get(b)?.cost ?? 0);
      runningBalance += dLit - sLit;
      return {
        bucket: b,
        deliveries: +dLit.toFixed(3),
        sales: +sLit.toFixed(3),
        cost: +cost.toFixed(2),
        balance: +runningBalance.toFixed(3),
      };
    });
  }

  /** Expense amount totals grouped by category (for the pie chart and Excel
   *  export). Mirrors ExpensesService.categoryTotals to avoid a cross-module
   *  dependency for the export aggregation pass. */
  async expensesByCategory(opts: { from: Date; to: Date; shiftId?: string }) {
    const qb = this.expenses
      .createQueryBuilder('e')
      .select('e.category', 'category')
      .addSelect('COALESCE(SUM(e.amount),0)', 'amount')
      .addSelect('COUNT(*)', 'count')
      .where('e.deletedAt IS NULL')
      .andWhere('e.spentAt BETWEEN :from AND :to', opts)
      .groupBy('e.category')
      .orderBy('amount', 'DESC');
    scopeFillial(qb, 'e');
    if (opts.shiftId) qb.andWhere('e.shiftId = :sh', { sh: opts.shiftId });
    const rows = await qb.getRawMany<{ category: string; amount: string; count: string }>();
    return rows.map((r) => ({
      category: r.category,
      amount: Number(r.amount),
      count: Number(r.count),
    }));
  }

  /** Run every section query in parallel and return one structured payload.
   *  Used by the full-report Excel export so the workbook can be assembled in
   *  a single round-trip without N sequential round-trips to the page. */
  async buildFullReport(opts: { from: Date; to: Date; bucket: Bucket; shiftId?: string }) {
    const range = { from: opts.from, to: opts.to };
    const [
      pnl, sales, columnsRanking, paymentSplit, expensesByCategory, cashFlow, tankChart, shifts,
      byHour, byWeekday, topClients, outstandingDebt, priceHistory, refuelAmount,
    ] = await Promise.all([
      this.pnl({ ...range, shiftId: opts.shiftId }),
      this.salesOverTime(opts),
      this.columnsRanking({ ...range, shiftId: opts.shiftId }),
      this.paymentSplit({ ...range, shiftId: opts.shiftId }),
      this.expensesByCategory({ ...range, shiftId: opts.shiftId }),
      this.cashFlow(opts),
      this.tankChart(opts),
      this.shiftsSummary(range),
      this.salesByHour(range),
      this.salesByWeekday(range),
      this.topClients(range),
      this.outstandingDebt(),
      this.priceChangeHistory(range),
      this.refuelTotal(range),
    ]);
    return {
      pnl, sales, columnsRanking, paymentSplit, expensesByCategory, cashFlow, tankChart, shifts,
      byHour, byWeekday, topClients, outstandingDebt, priceHistory, refuelAmount,
    };
  }

  private bucketFormat(b: Bucket) {
    // strftime (SQLite/edge) and DATE_FORMAT (MySQL/cloud) share the %Y/%m/%d/%H
    // tokens, so hour/day/month/year are identical. The WEEK bucket differs:
    // MySQL's ISO week-year/week (%x/%v) has no strftime equivalent — %Y-W%W is
    // the nearest (year + 00-53 week, Monday-first). Close enough for the edge
    // single-station charts; exact ISO alignment isn't relied on downstream.
    if (isSqlite) {
      switch (b) {
        case 'hour': return '%Y-%m-%d %H:00';
        case 'day': return '%Y-%m-%d';
        case 'week': return '%Y-W%W';
        case 'month': return '%Y-%m';
        case 'year': return '%Y';
      }
    }
    switch (b) {
      case 'hour': return '%Y-%m-%d %H:00';
      case 'day': return '%Y-%m-%d';
      case 'week': return '%x-W%v';
      case 'month': return '%Y-%m';
      case 'year': return '%Y';
    }
  }

  /** Driver-aware time-bucket SQL expression for a datetime column. SQLite (edge)
   *  has no DATE_FORMAT — use strftime; MySQL (cloud) keeps DATE_FORMAT. Returns a
   *  raw SQL fragment for `.select(...)`/`.addSelect(...)`. */
  private bucketExpr(colRef: string, b: Bucket): string {
    const fmt = this.bucketFormat(b);
    return isSqlite ? `strftime('${fmt}', ${colRef})` : `DATE_FORMAT(${colRef}, '${fmt}')`;
  }
}
