import { Injectable } from '@nestjs/common';
import * as ExcelJS from 'exceljs';

/** Cell format hints applied via Excel numFmt. Keep currency/liter precision
 *  consistent across sheets so totals add up to what the UI shows. */
const FMT = {
  money: '#,##0.00',
  liters: '#,##0.000',
  int: '#,##0',
  pct: '0.0%',
  datetime: 'yyyy-mm-dd hh:mm:ss',
};

/** Workbook palette — mirrors the CEO dashboard's Excel template (emerald brand)
 *  so a station export is visually identical to the central one. */
const C = {
  emerald: 'FF059669', // title band
  emeraldDark: 'FF047857', // header row
  zebra: 'FFECFDF5', // emerald-50, alternate data rows
  totals: 'FFF1F5F9', // slate-100, totals row
  totalsTop: 'FF94A3B8', // slate-400, totals top border
  border: 'FFE5E7EB', // thin gray cell borders
  muted: 'FF64748B', // subtitle text
  dark: 'FF0F172A', // section headers
  white: 'FFFFFFFF',
};

type Align = 'left' | 'right' | 'center';

interface SheetColumn {
  header: string;
  key: string;
  width?: number;
  numFmt?: string;
  align?: Align;
  /** Sum this column into a totals row (numeric only). */
  total?: boolean;
  /** How the totals cell is computed: 'sum' (default) or 'last' (running figure
   *  such as a tank balance, where the last row is the meaningful total). */
  totalMode?: 'sum' | 'last';
}

export type ChartKey = 'sales' | 'columns' | 'cashFlow' | 'payment' | 'expenses' | 'tank';

/** Every user-visible label in the workbook. The frontend builds this object
 *  from i18n.t() before posting, so a translation change requires zero backend
 *  work. Backend supplies English defaults for any field the caller omits. */
export interface ExportLabels {
  // sheets
  sheetSummary: string;
  sheetCharts: string;
  sheetSales: string;
  sheetColumns: string;
  sheetPayment: string;
  sheetExpenses: string;
  sheetCashFlow: string;
  sheetTankFlow: string;
  sheetShifts: string;
  sheetByHour: string;
  sheetByWeekday: string;
  sheetTopClients: string;
  sheetDebtors: string;
  sheetPriceHistory: string;
  // cover sheet
  reportTitle: string;
  dateRange: string;
  bucket: string;
  generatedAt: string;
  kpi: string;
  value: string;
  total: string;
  // KPI labels
  revenue: string;
  litersSold: string;
  cogs: string;
  opex: string;
  profit: string;
  operations: string;
  refuelAmount: string;
  // new-sheet headers
  hour: string;
  weekday: string;
  client: string;
  debt: string;
  lastFill: string;
  avgPrice: string;
  time: string;
  oldPrice: string;
  newPrice: string;
  changedBy: string;
  source: string;
  priceSourceCard: string;
  priceSourceSettings: string;
  // table headers
  liters: string;
  amount: string;
  count: string;
  clientsDebt: string;
  sales: string;
  expenses: string;
  deliveries: string;
  balance: string;
  cost: string;
  category: string;
  method: string;
  label: string;
  pct: string;
  pctByLiters: string;
  pctByAmount: string;
  status: string;
  id: string;
  openedAt: string;
  closedAt: string;
  openedBy: string;
  closedBy: string;
  tx: string;
  // 902 column section
  columnStats902: string;
  sold: string;
  before902: string;
  after902: string;
  delta902: string;
  // chart titles (embedded in the summary sheet)
  chartSales: string;
  chartColumns: string;
  chartCashFlow: string;
  chartPayment: string;
  chartExpenses: string;
  chartTank: string;
  chartByHour: string;
  chartByWeekday: string;
  chartTopClients: string;
  chartDebt: string;
  chartPriceTrend: string;
}

const DEFAULT_LABELS: ExportLabels = {
  sheetSummary: 'Summary',
  sheetCharts: 'Charts',
  sheetSales: 'Sales by time',
  sheetColumns: 'Columns (902)',
  sheetPayment: 'Payment methods',
  sheetExpenses: 'Expenses by category',
  sheetCashFlow: 'Cash flow',
  sheetTankFlow: 'Tank flow',
  sheetShifts: 'Shifts',
  sheetByHour: 'By hour',
  sheetByWeekday: 'By weekday',
  sheetTopClients: 'Top clients',
  sheetDebtors: 'Debtors',
  sheetPriceHistory: 'Price history',
  reportTitle: 'AZS-ERP — Full Statistics Report',
  dateRange: 'Date range',
  bucket: 'Bucket',
  generatedAt: 'Generated at',
  kpi: 'KPI',
  value: 'Value',
  total: 'Total',
  revenue: 'Revenue',
  litersSold: 'Liters sold',
  cogs: 'COGS',
  opex: 'OpEx',
  profit: 'Profit',
  operations: 'Operations',
  refuelAmount: 'Refuels',
  hour: 'Hour',
  weekday: 'Weekday',
  client: 'Client',
  debt: 'Debt',
  lastFill: 'Last fill',
  avgPrice: 'Avg price',
  time: 'Time',
  oldPrice: 'Old price',
  newPrice: 'New price',
  changedBy: 'Changed by',
  source: 'Source',
  priceSourceCard: 'Price card',
  priceSourceSettings: 'Settings',
  liters: 'Liters',
  amount: 'Amount',
  count: 'Count',
  clientsDebt: 'Client debt',
  sales: 'Sales',
  expenses: 'Expenses',
  deliveries: 'Deliveries',
  balance: 'Balance',
  cost: 'Cost',
  category: 'Category',
  method: 'Method',
  label: 'Label',
  pct: '%',
  pctByLiters: '% by liters',
  pctByAmount: '% by amount',
  status: 'Status',
  id: 'ID',
  openedAt: 'Opened at',
  closedAt: 'Closed at',
  openedBy: 'Opened by',
  closedBy: 'Closed by',
  tx: 'Tx',
  columnStats902: 'Columns (902)',
  sold: 'Sold',
  before902: '902 before',
  after902: '902 after',
  delta902: '902 Δ',
  chartSales: 'Sales over time',
  chartColumns: 'Columns (902)',
  chartCashFlow: 'Cash flow',
  chartPayment: 'Payment methods',
  chartExpenses: 'Expenses by category',
  chartTank: 'Tank flow',
  chartByHour: 'Sales by hour',
  chartByWeekday: 'Sales by weekday',
  chartTopClients: 'Top clients',
  chartDebt: 'Top debtors',
  chartPriceTrend: 'Price changes',
};

export interface FullStatsPayload {
  pnl: { revenue: number; liters: number; cogs: number; opex: number; profit: number };
  /** Σ corporate-refuel amount in the window — the "Quyilish" KPI. */
  refuelAmount?: number;
  sales: { bucket: string; liters: number; amount: number; count: number; debt?: number }[];
  byHour?: { hour: number; amount: number; liters: number; count: number }[];
  byWeekday?: { dow: number; amount: number; liters: number; count: number }[];
  topClients?: { name: string; amount: number; liters: number; count: number }[];
  outstandingDebt?: { name: string; amount: number; count: number; last: string | null }[];
  priceHistory?: { changedAt: Date | string; oldPrice: number; newPrice: number; changedByName: string | null; source: string }[];
  columnsRanking: {
    columnNumber: number;
    liters: number;
    amount: number;
    count: number;
    before?: number | null;
    after?: number | null;
    dispensed?: number | null;
  }[];
  paymentSplit: { method: string; amount: number }[];
  expensesByCategory: { category: string; amount: number; count: number }[];
  cashFlow: { bucket: string; sales: number; cogs?: number; expenses: number; profit: number }[];
  tankChart: { bucket: string; deliveries: number; sales: number; cost: number; balance: number }[];
  shifts: {
    id: string | number;
    openedAt: Date;
    closedAt: Date | null;
    openedByName: string;
    closedByName: string | null;
    status: string;
    totalLiters: number | string;
    totalAmount: number | string;
    totalTransactions: number;
  }[];
}

@Injectable()
export class ExportService {
  /** Legacy single-sheet export — kept for the existing sales-only download. */
  async toExcel(
    sheetName: string,
    columns: { header: string; key: string; width?: number }[],
    rows: any[],
  ): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(sheetName);
    ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? 18 }));
    ws.addRows(rows);
    ws.getRow(1).font = { bold: true };
    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  /** Full statistics workbook, styled to match the CEO dashboard's Excel
   *  template (emerald brand, banded titles, frozen headers, zebra rows, totals).
   *  The chart PNGs the frontend captured are embedded INTO the summary sheet —
   *  there is no separate "Charts" tab. All user-visible strings come from
   *  `labels` so the workbook follows the caller's UI language. */
  async toFullStatsExcel(
    data: FullStatsPayload,
    range: { from: string; to: string; bucket: string },
    charts?: Partial<Record<ChartKey, string>>,
    labelsIn?: Partial<ExportLabels>,
  ): Promise<Buffer> {
    const labels: ExportLabels = { ...DEFAULT_LABELS, ...(labelsIn ?? {}) };
    const wb = new ExcelJS.Workbook();
    wb.creator = 'AZS-ERP';
    wb.created = new Date();

    const subtitle = `${labels.dateRange}: ${range.from.slice(0, 16)} — ${range.to.slice(0, 16)} · ${labels.bucket}: ${range.bucket}`;

    this.addSummarySheet(wb, data, labels, subtitle, charts);

    this.addReportSheet(wb, labels.sheetSales, subtitle, [
      { header: labels.bucket, key: 'bucket', width: 22 },
      { header: labels.liters, key: 'liters', width: 16, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.clientsDebt, key: 'debt', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
    ], data.sales.map((r) => ({ ...r, debt: r.debt ?? 0 })), labels);

    const totL = data.columnsRanking.reduce((s, r) => s + r.liters, 0);
    const totA = data.columnsRanking.reduce((s, r) => s + r.amount, 0);
    this.addReportSheet(wb, labels.sheetColumns, subtitle, [
      { header: '№', key: 'columnNumber', width: 8, align: 'center' },
      { header: labels.before902, key: 'before', width: 15, numFmt: FMT.liters, align: 'right' },
      { header: labels.after902, key: 'after', width: 15, numFmt: FMT.liters, align: 'right' },
      { header: labels.delta902, key: 'dispensed', width: 15, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.sold, key: 'liters', width: 15, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
      { header: labels.pctByLiters, key: 'pctLit', width: 13, numFmt: FMT.pct, align: 'right' },
    ], data.columnsRanking.map((r) => ({
      columnNumber: r.columnNumber,
      before: r.before ?? null,
      after: r.after ?? null,
      dispensed: r.dispensed ?? null,
      liters: r.liters,
      amount: r.amount,
      count: r.count,
      pctLit: totL > 0 ? r.liters / totL : 0,
    })), labels);

    const paySum = data.paymentSplit.reduce((s, r) => s + r.amount, 0);
    this.addReportSheet(wb, labels.sheetPayment, subtitle, [
      { header: labels.method, key: 'method', width: 24 },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.pct, key: 'pct', width: 12, numFmt: FMT.pct, align: 'right' },
    ], data.paymentSplit.map((r) => ({
      method: r.method ?? '—',
      amount: r.amount,
      pct: paySum > 0 ? r.amount / paySum : 0,
    })), labels);

    const expSum = data.expensesByCategory.reduce((s, r) => s + r.amount, 0);
    this.addReportSheet(wb, labels.sheetExpenses, subtitle, [
      { header: labels.category, key: 'category', width: 24 },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
      { header: labels.pct, key: 'pct', width: 12, numFmt: FMT.pct, align: 'right' },
    ], data.expensesByCategory.map((r) => ({
      category: r.category,
      amount: r.amount,
      count: r.count,
      pct: expSum > 0 ? r.amount / expSum : 0,
    })), labels);

    this.addReportSheet(wb, labels.sheetCashFlow, subtitle, [
      { header: labels.bucket, key: 'bucket', width: 22 },
      { header: labels.sales, key: 'sales', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.cogs, key: 'cogs', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.expenses, key: 'expenses', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.profit, key: 'profit', width: 18, numFmt: FMT.money, align: 'right', total: true },
    ], data.cashFlow.map((r) => ({ ...r, cogs: r.cogs ?? 0 })), labels);

    this.addReportSheet(wb, labels.sheetTankFlow, subtitle, [
      { header: labels.bucket, key: 'bucket', width: 22 },
      { header: `${labels.deliveries} (L)`, key: 'deliveries', width: 16, numFmt: FMT.liters, align: 'right', total: true },
      { header: `${labels.sales} (L)`, key: 'sales', width: 14, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.cost, key: 'cost', width: 16, numFmt: FMT.money, align: 'right', total: true },
      { header: `${labels.balance} (L)`, key: 'balance', width: 16, numFmt: FMT.liters, align: 'right', total: true, totalMode: 'last' },
    ], data.tankChart, labels);

    // ── By hour ──
    this.addReportSheet(wb, labels.sheetByHour, subtitle, [
      { header: labels.hour, key: 'hour', width: 10, align: 'center' },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.liters, key: 'liters', width: 14, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
    ], (data.byHour ?? []).map((h) => ({
      hour: `${String(h.hour).padStart(2, '0')}:00`, amount: h.amount, liters: h.liters, count: h.count,
    })), labels);

    // ── By weekday (dow 0=Mon … 6=Sun) ──
    const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    this.addReportSheet(wb, labels.sheetByWeekday, subtitle, [
      { header: labels.weekday, key: 'day', width: 16 },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.liters, key: 'liters', width: 14, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
    ], (data.byWeekday ?? []).map((d) => ({
      day: WD[d.dow] ?? String(d.dow), amount: d.amount, liters: d.liters, count: d.count,
    })), labels);

    // ── Top clients ──
    this.addReportSheet(wb, labels.sheetTopClients, subtitle, [
      { header: labels.client, key: 'name', width: 28 },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.liters, key: 'liters', width: 14, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
    ], data.topClients ?? [], labels);

    // ── Debtors (current-state outstanding debt) ──
    this.addReportSheet(wb, labels.sheetDebtors, subtitle, [
      { header: labels.client, key: 'name', width: 28 },
      { header: labels.debt, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.count, key: 'count', width: 12, numFmt: FMT.int, align: 'right', total: true },
      { header: labels.lastFill, key: 'last', width: 20 },
    ], (data.outstandingDebt ?? []).map((d) => ({
      name: d.name, amount: d.amount, count: d.count,
      last: d.last ? String(d.last).slice(0, 10) : '',
    })), labels);

    // ── Price history ──
    this.addReportSheet(wb, labels.sheetPriceHistory, subtitle, [
      { header: labels.time, key: 'time', width: 22, numFmt: FMT.datetime },
      { header: labels.oldPrice, key: 'oldPrice', width: 14, numFmt: FMT.money, align: 'right' },
      { header: labels.newPrice, key: 'newPrice', width: 14, numFmt: FMT.money, align: 'right' },
      { header: labels.changedBy, key: 'changedBy', width: 22 },
      { header: labels.source, key: 'source', width: 16 },
    ], (data.priceHistory ?? []).map((p) => ({
      time: p.changedAt ? new Date(p.changedAt) : null,
      oldPrice: p.oldPrice,
      newPrice: p.newPrice,
      changedBy: p.changedByName ?? '—',
      source: p.source === 'price-card' ? labels.priceSourceCard : labels.priceSourceSettings,
    })), labels);

    this.addReportSheet(wb, labels.sheetShifts, subtitle, [
      { header: labels.id, key: 'id', width: 8, align: 'center' },
      { header: labels.openedAt, key: 'openedAt', width: 22, numFmt: FMT.datetime },
      { header: labels.closedAt, key: 'closedAt', width: 22, numFmt: FMT.datetime },
      { header: labels.openedBy, key: 'openedBy', width: 22 },
      { header: labels.closedBy, key: 'closedBy', width: 22 },
      { header: labels.status, key: 'status', width: 12, align: 'center' },
      { header: labels.liters, key: 'liters', width: 14, numFmt: FMT.liters, align: 'right', total: true },
      { header: labels.amount, key: 'amount', width: 18, numFmt: FMT.money, align: 'right', total: true },
      { header: labels.tx, key: 'tx', width: 8, numFmt: FMT.int, align: 'right', total: true },
    ], data.shifts.map((s) => ({
      id: s.id,
      openedAt: s.openedAt ? new Date(s.openedAt) : null,
      closedAt: s.closedAt ? new Date(s.closedAt) : null,
      openedBy: s.openedByName,
      closedBy: s.closedByName ?? '',
      status: s.status,
      liters: Number(s.totalLiters),
      amount: Number(s.totalAmount),
      tx: s.totalTransactions,
    })), labels);

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf);
  }

  // ---- styling primitives --------------------------------------------------

  private thin(): Partial<ExcelJS.Borders> {
    const b = { style: 'thin' as const, color: { argb: C.border } };
    return { top: b, left: b, bottom: b, right: b };
  }

  /** Merged, emerald title band on `rowIdx` spanning `ncol` columns. */
  private titleBand(ws: ExcelJS.Worksheet, rowIdx: number, ncol: number, text: string) {
    ws.mergeCells(rowIdx, 1, rowIdx, ncol);
    const cell = ws.getCell(rowIdx, 1);
    cell.value = text;
    cell.font = { bold: true, size: 14, color: { argb: C.white } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.emerald } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(rowIdx).height = 26;
  }

  /** Muted italic subtitle band on `rowIdx` spanning `ncol` columns. */
  private subtitleBand(ws: ExcelJS.Worksheet, rowIdx: number, ncol: number, text: string) {
    ws.mergeCells(rowIdx, 1, rowIdx, ncol);
    const cell = ws.getCell(rowIdx, 1);
    cell.value = text;
    cell.font = { size: 10, italic: true, color: { argb: C.muted } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(rowIdx).height = 18;
  }

  /** Emerald-dark header row on `rowIdx` from the given columns. */
  private headerRow(ws: ExcelJS.Worksheet, rowIdx: number, cols: SheetColumn[]) {
    const hr = ws.getRow(rowIdx);
    cols.forEach((c, i) => {
      const cell = hr.getCell(i + 1);
      cell.value = c.header;
      cell.font = { bold: true, color: { argb: C.white } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.emeraldDark } };
      cell.alignment = { vertical: 'middle', horizontal: c.align ?? 'left' };
      cell.border = this.thin();
    });
    hr.height = 20;
  }

  /** A full CEO-styled data sheet: title band, subtitle, frozen header,
   *  auto-filter, zebra-striped data rows and an optional totals row. */
  private addReportSheet(
    wb: ExcelJS.Workbook,
    name: string,
    subtitle: string,
    cols: SheetColumn[],
    rows: any[],
    labels: ExportLabels,
  ) {
    const ws = wb.addWorksheet(this.safeSheetName(name));
    const ncol = cols.length;
    ws.columns = cols.map((c) => ({ key: c.key, width: c.width ?? 16 }));

    this.titleBand(ws, 1, ncol, name);
    this.subtitleBand(ws, 2, ncol, subtitle);
    const headerIdx = 3;
    this.headerRow(ws, headerIdx, cols);
    ws.views = [{ state: 'frozen', ySplit: headerIdx }];
    ws.autoFilter = {
      from: { row: headerIdx, column: 1 },
      to: { row: headerIdx, column: ncol },
    };

    rows.forEach((row, ri) => {
      const r = ws.addRow(cols.map((c) => (row[c.key] ?? null)));
      cols.forEach((c, i) => {
        const cell = r.getCell(i + 1);
        if (c.numFmt) cell.numFmt = c.numFmt;
        cell.alignment = { horizontal: c.align ?? 'left', vertical: 'middle' };
        cell.border = this.thin();
        if (ri % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.zebra } };
      });
    });

    if (cols.some((c) => c.total)) {
      const last = rows[rows.length - 1];
      const tvals = cols.map((c, i) => {
        if (i === 0) return labels.total;
        if (!c.total) return null;
        if (c.totalMode === 'last') return last ? Number(last[c.key]) || 0 : 0;
        return rows.reduce((s, r) => s + (Number(r[c.key]) || 0), 0);
      });
      const tr = ws.addRow(tvals);
      cols.forEach((c, i) => {
        const cell = tr.getCell(i + 1);
        if (c.numFmt) cell.numFmt = c.numFmt;
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.totals } };
        cell.alignment = { horizontal: c.align ?? 'left', vertical: 'middle' };
        cell.border = { ...this.thin(), top: { style: 'medium', color: { argb: C.totalsTop } } };
      });
    }
    return ws;
  }

  // ---- summary sheet (KPI table + 902 section + embedded charts) -----------

  private addSummarySheet(
    wb: ExcelJS.Workbook,
    data: FullStatsPayload,
    labels: ExportLabels,
    subtitle: string,
    charts?: Partial<Record<ChartKey, string>>,
  ) {
    const ws = wb.addWorksheet(this.safeSheetName(labels.sheetSummary));
    const NCOL = 7;
    ws.columns = [
      { key: 'a', width: 24 }, { key: 'b', width: 16 }, { key: 'c', width: 14 },
      { key: 'd', width: 14 }, { key: 'e', width: 14 }, { key: 'f', width: 18 }, { key: 'g', width: 14 },
    ];

    this.titleBand(ws, 1, NCOL, labels.reportTitle);
    this.subtitleBand(ws, 2, NCOL, subtitle);
    ws.views = [{ state: 'frozen', ySplit: 2 }];

    // ── KPI table ──
    let row = 3;
    const kpiHeaderCols: SheetColumn[] = [
      { header: labels.kpi, key: 'a' },
      { header: labels.value, key: 'b', align: 'right' },
    ];
    this.headerRow(ws, row, kpiHeaderCols);
    ws.autoFilter = { from: { row, column: 1 }, to: { row, column: 2 } };
    row++;

    const opsTotal = data.sales.reduce((s, r) => s + (Number(r.count) || 0), 0);
    const kpis: [string, number, string, boolean][] = [
      [labels.revenue, data.pnl.revenue, FMT.money, false],
      [labels.litersSold, data.pnl.liters, FMT.liters, false],
      [labels.operations, opsTotal, FMT.int, false],
      [labels.opex, data.pnl.opex, FMT.money, false],
      [labels.refuelAmount, data.refuelAmount ?? 0, FMT.money, false],
      [labels.cogs, data.pnl.cogs, FMT.money, false],
      [labels.profit, data.pnl.profit, FMT.money, true],
    ];
    kpis.forEach(([label, value, fmt, isProfit], i) => {
      const r = ws.getRow(row);
      const kc = r.getCell(1);
      const vc = r.getCell(2);
      kc.value = label;
      vc.value = value;
      vc.numFmt = fmt;
      vc.alignment = { horizontal: 'right' };
      [kc, vc].forEach((c) => {
        c.border = this.thin();
        if (i % 2 === 1) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.zebra } };
      });
      if (isProfit) {
        kc.font = { bold: true };
        vc.font = { bold: true, color: { argb: value >= 0 ? 'FF047857' : 'FFC00000' } };
      }
      row++;
    });

    // ── 902 by column section ──
    if (data.columnsRanking.length) {
      row += 1;
      const sec = ws.getCell(row, 1);
      sec.value = labels.columnStats902;
      sec.font = { bold: true, size: 12, color: { argb: C.dark } };
      row++;

      const colCols: SheetColumn[] = [
        { header: '№', key: 'a', align: 'center' },
        { header: labels.before902, key: 'b', align: 'right' },
        { header: labels.after902, key: 'c', align: 'right' },
        { header: labels.delta902, key: 'd', align: 'right' },
        { header: labels.sold, key: 'e', align: 'right' },
        { header: labels.amount, key: 'f', align: 'right' },
        { header: labels.count, key: 'g', align: 'right' },
      ];
      this.headerRow(ws, row, colCols);
      row++;

      const numFmts = [null, FMT.liters, FMT.liters, FMT.liters, FMT.liters, FMT.money, FMT.int];
      data.columnsRanking.forEach((r, ri) => {
        const vals = [r.columnNumber, r.before ?? null, r.after ?? null, r.dispensed ?? null, r.liters, r.amount, r.count];
        const xr = ws.getRow(row);
        vals.forEach((v, i) => {
          const cell = xr.getCell(i + 1);
          cell.value = v as any;
          if (numFmts[i]) cell.numFmt = numFmts[i]!;
          cell.alignment = { horizontal: i === 0 ? 'center' : 'right', vertical: 'middle' };
          cell.border = this.thin();
          if (ri % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.zebra } };
        });
        row++;
      });

      // totals row (Δ, sold, amount, count summed)
      const sum = (k: 'dispensed' | 'liters' | 'amount' | 'count') =>
        data.columnsRanking.reduce((s, r) => s + (Number(r[k]) || 0), 0);
      const tvals = [labels.total, null, null, sum('dispensed'), sum('liters'), sum('amount'), sum('count')];
      const tr = ws.getRow(row);
      tvals.forEach((v, i) => {
        const cell = tr.getCell(i + 1);
        cell.value = v as any;
        if (numFmts[i]) cell.numFmt = numFmts[i]!;
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.totals } };
        cell.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
        cell.border = { ...this.thin(), top: { style: 'medium', color: { argb: C.totalsTop } } };
      });
      row++;
    }

    // ── embedded chart images (in this summary sheet, like the CEO panel) ──
    if (charts && Object.values(charts).some(Boolean)) {
      row += 1;
      const order: { key: ChartKey; label: string }[] = [
        { key: 'sales', label: labels.chartSales },
        { key: 'columns', label: labels.chartColumns },
        { key: 'cashFlow', label: labels.chartCashFlow },
        { key: 'payment', label: labels.chartPayment },
        { key: 'expenses', label: labels.chartExpenses },
        { key: 'tank', label: labels.chartTank },
      ];
      for (const { key, label } of order) {
        const dataUrl = charts[key];
        if (!dataUrl) continue;
        const buffer = this.decodeDataUrl(dataUrl);
        if (!buffer) continue;

        const heading = ws.getCell(`A${row}`);
        heading.value = label;
        heading.font = { bold: true };
        row++;

        const size = this.pngSize(buffer);
        const dispW = Math.min(640, size?.w || 560);
        const dispH = (size && size.w ? size.h / size.w : 0.5) * dispW;
        const imgId = wb.addImage({ buffer: buffer as unknown as ArrayBuffer, extension: 'png' });
        ws.addImage(imgId, { tl: { col: 0, row: row - 1 }, ext: { width: dispW, height: dispH } });
        row += Math.ceil(dispH / 18) + 2;
      }
    }
  }

  // ---- helpers -------------------------------------------------------------

  /** Read width/height from a PNG's IHDR chunk so embedded charts keep their
   *  aspect ratio (the frontend posts raw data URLs without dimensions). */
  private pngSize(buf: Buffer): { w: number; h: number } | null {
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }

  private decodeDataUrl(dataUrl: string): Buffer | null {
    const match = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(dataUrl);
    if (!match) return null;
    try {
      return Buffer.from(match[2], 'base64');
    } catch {
      return null;
    }
  }

  /** Excel worksheet names: ≤31 chars, no []:*?/\ — clamp/sanitize defensively. */
  private safeSheetName(name: string): string {
    return name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sheet';
  }
}
