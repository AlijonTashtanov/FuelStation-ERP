/**
 * verify-stats.ts — independently recomputes every aggregation/balance/statistic
 * in the demo DB and compares against the stored values + the StatisticsService
 * queries. Prints PASS/FAIL per check.
 *
 * Run after seed:year: npm run verify:stats
 */
import 'reflect-metadata';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';

import { Settings } from '../src/modules/settings/settings.entity';
import { Sale } from '../src/modules/sales/sale.entity';
import { ClientRefuel } from '../src/modules/refuels/refuel.entity';
import { ClientPayment, CorporateClient } from '../src/modules/clients/client.entity';
import { Shift } from '../src/modules/shifts/shift.entity';
import { Expense } from '../src/modules/expenses/expense.entity';
import { TankEvent } from '../src/modules/tank/tank-event.entity';
import { StatisticsService } from '../src/modules/statistics/statistics.service';
import { FuelColumn } from '../src/modules/columns/column.entity';

dotenv.config({ path: path.join(__dirname, '..', '.env') });
const DEMO_DB = process.env.SEED_DB_NAME || 'azs_erp_demo';

// ---------- tolerance helpers ----------
const EPS = 0.02; // 2 tiyin tolerance for floating ops
function near(a: number, b: number, eps = EPS): boolean {
  return Math.abs(a - b) <= eps;
}
function num(v: any): number { return Number(v ?? 0); }

// ---------- results tracker ----------
type Check = { name: string; ok: boolean; got?: any; want?: any; note?: string };
const checks: Check[] = [];
function pass(name: string, note?: string) { checks.push({ name, ok: true, note }); }
function fail(name: string, got: any, want: any, note?: string) { checks.push({ name, ok: false, got, want, note }); }
function expect(name: string, got: number, want: number, note?: string) {
  if (near(got, want)) pass(name, note); else fail(name, got, want, note);
}
function expectExact(name: string, got: any, want: any, note?: string) {
  if (got === want) pass(name, note); else fail(name, got, want, note);
}

async function main() {
  console.log(`[verify] target DB: ${DEMO_DB}`);
  const ds = new DataSource({
    type: 'mysql',
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: DEMO_DB,
    charset: 'utf8mb4_unicode_ci',
    synchronize: false,
    entities: [path.join(__dirname, '..', 'src', '**', '*.entity.{ts,js}')],
    logging: false,
  });
  await ds.initialize();
  console.log(`[verify] connected\n`);

  // ============================================================
  // 1. Tank balance consistency
  // ============================================================
  console.log('─── 1. TANK BALANCE ───');
  const settings = await ds.getRepository(Settings).findOneByOrFail({ id: 1 });
  const tankRow = await ds.query(`
    SELECT
      (SELECT COALESCE(SUM(t.liters),0) FROM tank_events t WHERE t.deletedAt IS NULL) AS deliveries,
      (SELECT COALESCE(SUM(s.liters),0) FROM sales s WHERE s.deletedAt IS NULL) AS sold,
      (SELECT COALESCE(SUM(r.liters),0) FROM client_refuels r WHERE r.deletedAt IS NULL AND r.saleId IS NULL) AS manualRefuels
  `);
  const deliveries = num(tankRow[0].deliveries);
  const sold = num(tankRow[0].sold);
  const manualRefuels = num(tankRow[0].manualRefuels);
  const expectedTank = +(deliveries - sold - manualRefuels).toFixed(3);
  expect(`Settings.tankLiters = deliveries − sales − manual_refuels`, num(settings.tankLiters), expectedTank,
    `deliveries=${deliveries}, sold=${sold}, manualRefuels=${manualRefuels}`);

  // ============================================================
  // 2. Per-shift denormalized totals
  // ============================================================
  console.log('\n─── 2. SHIFT DENORMALIZED TOTALS ───');
  const shiftAgg = await ds.query(`
    SELECT
      sh.id, sh.totalLiters AS sLit, sh.totalAmount AS sAmt, sh.totalTransactions AS sTx, sh.totalExpenses AS sExp,
      COALESCE((SELECT SUM(sa.liters) FROM sales sa WHERE sa.shiftId = sh.id AND sa.deletedAt IS NULL), 0) AS rawLit,
      COALESCE((SELECT SUM(sa.amount) FROM sales sa WHERE sa.shiftId = sh.id AND sa.deletedAt IS NULL), 0) AS rawAmt,
      COALESCE((SELECT COUNT(*) FROM sales sa WHERE sa.shiftId = sh.id AND sa.deletedAt IS NULL), 0) AS rawTx,
      COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.shiftId = sh.id AND e.deletedAt IS NULL), 0) AS rawExp
    FROM shifts sh WHERE sh.deletedAt IS NULL
  `);

  let shiftLitMismatch = 0, shiftAmtMismatch = 0, shiftTxMismatch = 0, shiftExpMismatch = 0;
  let firstMismatchExample: any = null;
  for (const r of shiftAgg) {
    if (!near(num(r.sLit), num(r.rawLit), 0.01)) {
      shiftLitMismatch++;
      if (!firstMismatchExample) firstMismatchExample = { shiftId: r.id, kind: 'liters', stored: r.sLit, raw: r.rawLit };
    }
    if (!near(num(r.sAmt), num(r.rawAmt), 0.01)) {
      shiftAmtMismatch++;
      if (!firstMismatchExample) firstMismatchExample = { shiftId: r.id, kind: 'amount', stored: r.sAmt, raw: r.rawAmt };
    }
    if (num(r.sTx) !== num(r.rawTx)) shiftTxMismatch++;
    if (!near(num(r.sExp), num(r.rawExp), 0.01)) shiftExpMismatch++;
  }
  expect(`Shift.totalLiters matches SUM(sales.liters)`, shiftLitMismatch, 0, `${shiftAgg.length} shifts checked`);
  expect(`Shift.totalAmount matches SUM(sales.amount)`, shiftAmtMismatch, 0);
  expect(`Shift.totalTransactions matches COUNT(sales)`, shiftTxMismatch, 0);
  expect(`Shift.totalExpenses matches SUM(expenses.amount)`, shiftExpMismatch, 0);
  if (firstMismatchExample) console.log(`  example mismatch:`, firstMismatchExample);

  // ============================================================
  // 3. Client balance consistency
  // ============================================================
  console.log('\n─── 3. CLIENT BALANCES ───');
  const clientAgg = await ds.query(`
    SELECT
      c.id, c.name, c.totalCharged AS sCh, c.totalPaid AS sPd, c.balanceDebt AS sBal,
      COALESCE((SELECT SUM(r.amount) FROM client_refuels r WHERE r.clientId = c.id AND r.deletedAt IS NULL), 0) AS rawCh,
      COALESCE((SELECT SUM(p.amount) FROM client_payments p WHERE p.clientId = c.id AND p.deletedAt IS NULL), 0) AS rawPd
    FROM corporate_clients c WHERE c.deletedAt IS NULL
  `);
  let chMis = 0, pdMis = 0, balMis = 0;
  let clientMismatchExample: any = null;
  for (const r of clientAgg) {
    const expBal = +(num(r.sCh) - num(r.sPd)).toFixed(2);
    if (!near(num(r.sCh), num(r.rawCh))) { chMis++; if (!clientMismatchExample) clientMismatchExample = { clientId: r.id, kind: 'totalCharged', stored: r.sCh, raw: r.rawCh }; }
    if (!near(num(r.sPd), num(r.rawPd))) { pdMis++; if (!clientMismatchExample) clientMismatchExample = { clientId: r.id, kind: 'totalPaid', stored: r.sPd, raw: r.rawPd }; }
    if (!near(num(r.sBal), expBal))      { balMis++; }
  }
  expect(`Client.totalCharged = SUM(refuels.amount)`, chMis, 0, `${clientAgg.length} clients checked`);
  expect(`Client.totalPaid = SUM(payments.amount)`, pdMis, 0);
  expect(`Client.balanceDebt = totalCharged − totalPaid`, balMis, 0);
  if (clientMismatchExample) console.log(`  example mismatch:`, clientMismatchExample);

  // ============================================================
  // 4. Sale ↔ ClientRefuel pairing
  // ============================================================
  console.log('\n─── 4. SALE ↔ REFUEL PAIRING ───');
  const pairing = await ds.query(`
    SELECT
      (SELECT COUNT(*) FROM sales WHERE clientId IS NOT NULL AND deletedAt IS NULL) AS corpSales,
      (SELECT COUNT(*) FROM client_refuels WHERE saleId IS NOT NULL AND deletedAt IS NULL) AS pairedRefuels,
      (SELECT COUNT(*) FROM client_refuels r WHERE r.saleId IS NOT NULL AND r.deletedAt IS NULL
        AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = r.saleId)) AS orphans
  `);
  expect(`Every corporate sale has a paired ClientRefuel`,
    num(pairing[0].pairedRefuels), num(pairing[0].corpSales));
  expect(`No orphan refuels (saleId pointing nowhere)`, num(pairing[0].orphans), 0);

  // Liters/amount equality
  const pairMath = await ds.query(`
    SELECT
      COUNT(*) AS mismatched
    FROM client_refuels r
    JOIN sales s ON s.id = r.saleId
    WHERE r.deletedAt IS NULL AND s.deletedAt IS NULL
      AND (ABS(CAST(r.liters AS DECIMAL(14,3)) - CAST(s.liters AS DECIMAL(14,3))) > 0.001
        OR ABS(CAST(r.amount AS DECIMAL(14,2)) - CAST(s.amount AS DECIMAL(14,2))) > 0.01)
  `);
  expect(`Paired refuel liters/amount match parent sale`, num(pairMath[0].mismatched), 0);

  // ============================================================
  // 5. StatisticsService.pnl over the seeded window
  // ============================================================
  console.log('\n─── 5. STATISTICS: P&L ───');
  // Verify window must fully contain ALL data: pull bounds from data so
  // PnL (filters by soldAt) and cashFlow (groups by soldAt/spentAt) don't
  // diverge from boundary slicing.
  const bounds = await ds.query(`
    SELECT
      LEAST((SELECT MIN(openedAt) FROM shifts), (SELECT MIN(soldAt) FROM sales), (SELECT MIN(createdAt) FROM tank_events), (SELECT MIN(spentAt) FROM expenses)) AS minAt,
      GREATEST((SELECT MAX(openedAt) FROM shifts), (SELECT MAX(soldAt) FROM sales), (SELECT MAX(createdAt) FROM tank_events), (SELECT MAX(spentAt) FROM expenses)) AS maxAt
  `);
  const from = new Date(bounds[0].minAt); from.setDate(from.getDate() - 1);
  const to = new Date(bounds[0].maxAt); to.setDate(to.getDate() + 1);
  console.log(`[verify] window: ${from.toISOString().slice(0,10)} → ${to.toISOString().slice(0,10)}`);

  const statsSvc = new StatisticsService(
    ds.getRepository(Sale),
    ds.getRepository(Expense),
    ds.getRepository(Shift),
    ds.getRepository(FuelColumn),
    ds.getRepository(TankEvent),
  );
  const pnl = await statsSvc.pnl({ from, to });

  const rawPnl = await ds.query(`
    SELECT
      (SELECT COALESCE(SUM(s.amount),0) FROM sales s WHERE s.soldAt BETWEEN ? AND ? AND s.deletedAt IS NULL) AS revenue,
      (SELECT COALESCE(SUM(s.liters),0) FROM sales s WHERE s.soldAt BETWEEN ? AND ? AND s.deletedAt IS NULL) AS liters,
      (SELECT COALESCE(SUM(t.costAmount),0) FROM tank_events t WHERE t.createdAt BETWEEN ? AND ? AND t.deletedAt IS NULL) AS cogs,
      (SELECT COALESCE(SUM(e.amount),0) FROM expenses e WHERE e.spentAt BETWEEN ? AND ? AND e.deletedAt IS NULL) AS opex
  `, [from, to, from, to, from, to, from, to]);
  const rPnl = rawPnl[0];

  expect(`PnL.revenue = SUM(sales.amount)`, pnl.revenue, num(rPnl.revenue));
  expect(`PnL.liters = SUM(sales.liters)`, pnl.liters, num(rPnl.liters));
  expect(`PnL.cogs = SUM(tank_events.costAmount)`, pnl.cogs, num(rPnl.cogs));
  expect(`PnL.opex = SUM(expenses.amount)`, pnl.opex, num(rPnl.opex));
  expect(`PnL.profit = revenue − cogs − opex`,
    pnl.profit, +(num(rPnl.revenue) - num(rPnl.cogs) - num(rPnl.opex)).toFixed(2));

  console.log(`  → revenue=${pnl.revenue.toLocaleString()}, cogs=${pnl.cogs.toLocaleString()}, opex=${pnl.opex.toLocaleString()}, profit=${pnl.profit.toLocaleString()}`);

  // ============================================================
  // 6. Payment split
  // ============================================================
  console.log('\n─── 6. STATISTICS: PAYMENT SPLIT ───');
  const split = await statsSvc.paymentSplit({ from, to });
  const rawSplit = await ds.query(`
    SELECT s.paymentMethod AS method, COALESCE(SUM(s.amount),0) AS amount
    FROM sales s WHERE s.soldAt BETWEEN ? AND ? AND s.deletedAt IS NULL
    GROUP BY s.paymentMethod
  `, [from, to]);
  const rawMap = new Map<string, number>(rawSplit.map((r: any) => [String(r.method), num(r.amount)]));
  const svcMap = new Map<string, number>(split.map((r: any) => [String(r.method), num(r.amount)]));
  let splitMismatch = 0;
  for (const [m, v] of rawMap) {
    if (!near(num(svcMap.get(m)), v)) splitMismatch++;
  }
  expect(`paymentSplit matches raw GROUP BY paymentMethod`, splitMismatch, 0);
  for (const [m, v] of rawMap) {
    console.log(`  ${m.padEnd(10)} → ${v.toLocaleString()} so'm`);
  }

  // Sum of all methods should equal pnl.revenue
  const totalSplit = [...rawMap.values()].reduce((a, b) => a + b, 0);
  expect(`SUM(paymentSplit) = PnL.revenue`, totalSplit, pnl.revenue);

  // ============================================================
  // 7. Columns ranking
  // ============================================================
  console.log('\n─── 7. STATISTICS: COLUMNS RANKING ───');
  const ranking = await statsSvc.columnsRanking({ from, to });
  const rawRank = await ds.query(`
    SELECT s.columnId, s.columnNumber, COALESCE(SUM(s.liters),0) AS liters, COALESCE(SUM(s.amount),0) AS amount, COUNT(*) AS cnt
    FROM sales s WHERE s.soldAt BETWEEN ? AND ? AND s.deletedAt IS NULL
    GROUP BY s.columnId, s.columnNumber
    ORDER BY liters DESC
  `, [from, to]);
  let rankMismatch = 0;
  for (let i = 0; i < ranking.length; i++) {
    if (String(ranking[i].columnId) !== String(rawRank[i].columnId)
      || !near(ranking[i].liters, num(rawRank[i].liters))
      || !near(ranking[i].amount, num(rawRank[i].amount))
      || ranking[i].count !== num(rawRank[i].cnt)) rankMismatch++;
  }
  expect(`columnsRanking matches raw aggregation`, rankMismatch, 0);
  for (const r of ranking) console.log(`  col#${r.columnNumber} → ${r.liters.toFixed(1)} L, ${r.amount.toLocaleString()} so'm, ${r.count} tx`);

  // ============================================================
  // 8. Sales over time (daily bucket)
  // ============================================================
  console.log('\n─── 8. STATISTICS: SALES OVER TIME ───');
  const series = await statsSvc.salesOverTime({ from, to, bucket: 'day' });
  const rawSeries = await ds.query(`
    SELECT DATE_FORMAT(s.soldAt,'%Y-%m-%d') AS bucket,
      COALESCE(SUM(s.amount),0) AS amount,
      COALESCE(SUM(s.liters),0) AS liters,
      COUNT(*) AS cnt
    FROM sales s WHERE s.soldAt BETWEEN ? AND ? AND s.deletedAt IS NULL
    GROUP BY bucket ORDER BY bucket ASC
  `, [from, to]);
  expect(`salesOverTime row count = raw bucket count`, series.length, rawSeries.length);

  let seriesMismatch = 0;
  for (let i = 0; i < series.length; i++) {
    const s = series[i], r = rawSeries[i];
    if (s.bucket !== r.bucket || !near(s.amount, num(r.amount)) || !near(s.liters, num(r.liters)) || s.count !== num(r.cnt)) {
      seriesMismatch++;
    }
  }
  expect(`salesOverTime bucket values match raw`, seriesMismatch, 0);

  // Sum of series.amount = pnl.revenue
  const seriesSum = series.reduce((a, x) => a + x.amount, 0);
  expect(`SUM(salesOverTime.amount) = PnL.revenue`, seriesSum, pnl.revenue);

  // ============================================================
  // 9. Cash flow chart
  // ============================================================
  console.log('\n─── 9. STATISTICS: CASH FLOW ───');
  const cf = await statsSvc.cashFlow({ from, to, bucket: 'day' });
  const sumCfSales = cf.reduce((a, x) => a + num(x.sales), 0);
  const sumCfExpenses = cf.reduce((a, x) => a + num(x.expenses), 0);
  const sumCfProfit = cf.reduce((a, x) => a + num(x.profit), 0);

  expect(`SUM(cashFlow.sales) ≈ PnL.revenue`, sumCfSales, pnl.revenue);
  expect(`SUM(cashFlow.expenses) ≈ PnL.opex`, sumCfExpenses, pnl.opex);
  expect(`SUM(cashFlow.profit) ≈ revenue - opex`, sumCfProfit, pnl.revenue - pnl.opex);

  // ============================================================
  // 10. ClientsService.statistics() equivalent
  // ============================================================
  console.log('\n─── 10. CLIENTS DASHBOARD STATS ───');
  const totals = await ds.query(`
    SELECT
      COALESCE(SUM(c.totalCharged),0) AS charged,
      COALESCE(SUM(c.totalPaid),0) AS paid,
      COALESCE(SUM(c.balanceDebt),0) AS debt,
      COUNT(*) AS cnt
    FROM corporate_clients c WHERE c.deletedAt IS NULL
  `);
  const tCharged = num(totals[0].charged);
  const tPaid = num(totals[0].paid);
  const tDebt = num(totals[0].debt);

  // tCharged should equal SUM(client_refuels.amount) across all clients
  const refTotals = await ds.query(`SELECT COALESCE(SUM(amount),0) AS s FROM client_refuels WHERE deletedAt IS NULL`);
  const payTotals = await ds.query(`SELECT COALESCE(SUM(amount),0) AS s FROM client_payments WHERE deletedAt IS NULL`);
  expect(`SUM(client.totalCharged) = SUM(refuels.amount)`, tCharged, num(refTotals[0].s));
  expect(`SUM(client.totalPaid) = SUM(payments.amount)`, tPaid, num(payTotals[0].s));
  expect(`SUM(client.balanceDebt) = totalCharged − totalPaid`, tDebt, +(tCharged - tPaid).toFixed(2));

  console.log(`  → charged=${tCharged.toLocaleString()}, paid=${tPaid.toLocaleString()}, debt=${tDebt.toLocaleString()}`);

  // ============================================================
  // SUMMARY
  // ============================================================
  console.log('\n' + '='.repeat(70));
  const okCount = checks.filter(c => c.ok).length;
  const failCount = checks.length - okCount;
  console.log(`RESULT: ${okCount}/${checks.length} checks passed${failCount ? ', ' + failCount + ' FAILED' : ''}`);
  console.log('='.repeat(70));

  for (const c of checks) {
    const tag = c.ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
    let line = `  ${tag}  ${c.name}`;
    if (!c.ok) line += `\n         got=${JSON.stringify(c.got)}, want=${JSON.stringify(c.want)}`;
    if (c.note) line += `\n         (${c.note})`;
    console.log(line);
  }

  await ds.destroy();
  process.exit(failCount ? 1 : 0);
}

main().catch((err) => {
  console.error('[verify] FAILED:', err);
  process.exit(1);
});
