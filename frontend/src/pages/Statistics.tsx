import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { Box, Button, Card, Flex, Grid, Heading, Select, Text } from '@radix-ui/themes';
import { toPng } from 'html-to-image';
import {
  AreaChart, Area, BarChart, Bar, PieChart, Pie, Cell, LineChart,
  XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend, ComposedChart, Line,
} from 'recharts';
import { api } from '@/api/client';
import { toastApiError } from '@/store/toast';
import DateRangePicker, {
  DateRange,
  clampRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import StatCard from '@/components/StatCard';
import {
  MoneyIcon, DropletIcon, TrendUpIcon, TrendDownIcon, TagIcon, BoxIcon,
} from '@/components/statIcons';
import { useChartTheme, CHART_BRAND, CHART_COLORS, compactNumber } from '@/styles/chartTheme';
import { useUrlState } from '@/hooks/useUrlState';
import { useStationPolicy } from '@/hooks/useStationPolicy';

interface SaleSeries { bucket: string; amount: number; liters: number; count: number; debt: number; }
interface ColumnRow {
  columnId: string; columnNumber: number; liters: number; amount: number; count: number;
  /** 902 lifetime counter dispensed in the window (last reading − reading
   *  before the window). Null when the column has no counter readings. */
  dispensed: number | null; before: number | null; after: number | null;
}
interface SplitRow { method: string; amount: number; }
interface PnL {
  revenue: number;
  liters: number;
  cogs: number;
  opex: number;
  profit: number;
  /** Live weighted-average wholesale cost per litre (so'm/L). Used in the
   *  COGS formula `litersSold × avgCostPerLiter`; surfaced as its own KPI so
   *  the admin sees the input to the profit calculation. */
  avgCostPerLiter?: number;
  /** Raw cash-out on tank deliveries in the window — informational only. */
  deliveryCosts?: number;
  /** Litres sold from sales rows that were written BEFORE the per-sale cost
   *  snapshot existed; reported so it's clear how much of `cogs` came from
   *  the live-avg fallback vs accurate snapshots. */
  legacyRowsLiters?: number;
}
interface CashFlowRow { bucket: string; sales: number; cogs: number; expenses: number; profit: number; }
interface TankRow { bucket: string; deliveries: number; sales: number; cost: number; balance: number; }

const BUCKETS = ['day', 'week', 'month', 'year'] as const;
type Bucket = (typeof BUCKETS)[number];

type ChartKey = 'sales' | 'columns' | 'cashFlow' | 'payment' | 'expenses' | 'tank';

export default function Statistics() {
  const { t } = useTranslation();
  const { sp, update } = useUrlState();
  const ct = useChartTheme();

  // Shared themed props so every chart reads light/dark correctly.
  const axT = {
    tick: { fill: ct.tick, fontSize: 12 },
    axisLine: { stroke: ct.axis },
    tickLine: { stroke: ct.axis },
  };
  const ttip = {
    contentStyle: {
      background: ct.tooltip.background,
      border: ct.tooltip.border,
      borderRadius: ct.tooltip.borderRadius,
      color: ct.tooltip.color,
      boxShadow: ct.tooltip.boxShadow,
      fontSize: 12,
    },
    labelStyle: { color: ct.tooltip.color, fontWeight: 600, marginBottom: 2 },
    itemStyle: { color: ct.tooltip.color },
  };

  // One ref per chart container. The exporter walks these, rasterises each via
  // html-to-image, and POSTs the PNG data URLs to the backend for embedding.
  const chartRefs: Record<ChartKey, React.RefObject<HTMLDivElement>> = {
    sales: useRef<HTMLDivElement>(null),
    columns: useRef<HTMLDivElement>(null),
    cashFlow: useRef<HTMLDivElement>(null),
    payment: useRef<HTMLDivElement>(null),
    expenses: useRef<HTMLDivElement>(null),
    tank: useRef<HTMLDivElement>(null),
  };
  const [exporting, setExporting] = useState(false);

  // Owner history window (station policy): clamp before the range becomes the
  // query key, so the request already respects the floor (the backend clamps too).
  const policy = useStationPolicy();
  const monthDefault = useMemo(() => presetRange('month'), []);
  const range: DateRange = clampRange(
    {
      from: fromInputFormat(sp.get('from') || monthDefault.from),
      to: fromInputFormat(sp.get('to') || monthDefault.to),
    },
    policy.historyFrom,
  );
  // Daily granularity over a >1-year window produces hundreds of buckets — too
  // dense to read and heavy to render. Past one year (exclusive) we forbid the
  // 'day' bucket and fall back to weekly.
  const overOneYear = (() => {
    const from = new Date(range.from);
    const oneYearLater = new Date(from);
    oneYearLater.setFullYear(oneYearLater.getFullYear() + 1);
    return new Date(range.to) > oneYearLater;
  })();

  const rawBucket = (BUCKETS.includes(sp.get('bucket') as Bucket) ? sp.get('bucket') : 'day') as Bucket;
  const bucket: Bucket = overOneYear && rawBucket === 'day' ? 'week' : rawBucket;

  // Persist the auto-switch to the URL so the select reflects 'week' and the
  // choice survives a refresh / share. No loop: once bucket is 'week' the
  // condition no longer holds.
  useEffect(() => {
    if (overOneYear && rawBucket === 'day') update({ bucket: 'week' });
  }, [overOneYear, rawBucket, update]);

  const params = { from: range.from, to: range.to };

  const sales = useQuery<SaleSeries[]>({
    queryKey: ['stat-sales', range, bucket],
    queryFn: () => api.get('/statistics/sales', { params: { ...params, bucket } }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const ranking = useQuery<ColumnRow[]>({
    queryKey: ['stat-cols', range],
    queryFn: () => api.get('/statistics/columns', { params }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const split = useQuery<SplitRow[]>({
    queryKey: ['stat-pay', range],
    queryFn: () => api.get('/statistics/payment-split', { params }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const pnl = useQuery<PnL>({
    queryKey: ['stat-pnl', range],
    queryFn: () => api.get('/statistics/pnl', { params }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const expCats = useQuery<Array<{ category: string; amount: number; count: number }>>({
    queryKey: ['stat-exp-cats', range],
    queryFn: () => api.get('/expenses/category-totals', { params: { from: range.from, to: range.to } }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const cashFlow = useQuery<CashFlowRow[]>({
    queryKey: ['stat-cashflow', range, bucket],
    queryFn: () => api.get('/statistics/cash-flow', { params: { ...params, bucket } }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });
  const tank = useQuery<TankRow[]>({
    queryKey: ['stat-tank', range, bucket],
    // Tank deliveries aren't tied to a shift — always show the date-range view.
    queryFn: () => api.get('/statistics/tank', { params: { from: range.from, to: range.to, bucket } }).then((r) => r.data),
    placeholderData: keepPreviousData,
  });

  /** Capture each on-screen Recharts container as a PNG and POST the bundle
   *  to the backend. The backend embeds the PNGs into a "Charts" sheet of the
   *  workbook. We use POST (not GET+href) because 6 PNGs at base64 easily
   *  exceed any reasonable URL length. */
  const handleFullExport = async () => {
    setExporting(true);
    try {
      const charts: Partial<Record<ChartKey, string>> = {};
      for (const key of Object.keys(chartRefs) as ChartKey[]) {
        const el = chartRefs[key].current;
        if (!el) continue;
        try {
          charts[key] = await toPng(el, {
            backgroundColor: ct.dark ? ct.surface : '#ffffff',
            pixelRatio: 1.5,
            cacheBust: true,
          });
        } catch (err) {
          // Skip the chart that failed but keep going — partial chart bundle
          // is still useful (operator gets data sheets + whatever rendered).
          console.warn(`chart capture failed for ${key}:`, err);
        }
      }

      // Build the workbook label dictionary from i18n — the backend has no
      // language logic; it just writes whatever strings the caller sends.
      const labels = {
        sheetSummary: t('export.sheetSummary'),
        sheetCharts: t('export.sheetCharts'),
        sheetSales: t('export.sheetSales'),
        sheetColumns: t('export.sheetColumns'),
        sheetPayment: t('export.sheetPayment'),
        sheetExpenses: t('export.sheetExpenses'),
        sheetCashFlow: t('export.sheetCashFlow'),
        sheetTankFlow: t('export.sheetTankFlow'),
        sheetShifts: t('export.sheetShifts'),
        reportTitle: t('export.reportTitle'),
        dateRange: t('export.dateRange'),
        bucket: t('export.bucket'),
        generatedAt: t('export.generatedAt'),
        kpi: t('export.kpi'),
        value: t('export.value'),
        total: t('export.total'),
        revenue: t('export.revenue'),
        litersSold: t('export.litersSold'),
        cogs: t('export.cogs'),
        opex: t('export.opex'),
        profit: t('export.profit'),
        liters: t('export.liters'),
        amount: t('export.amount'),
        count: t('export.count'),
        clientsDebt: t('common.clientsDebt'),
        sales: t('export.sales'),
        expenses: t('export.expenses'),
        deliveries: t('export.deliveries'),
        balance: t('export.balance'),
        cost: t('export.cost'),
        category: t('export.category'),
        method: t('export.method'),
        label: t('export.label'),
        pct: t('export.pct'),
        pctByLiters: t('export.pctByLiters'),
        pctByAmount: t('export.pctByAmount'),
        status: t('export.status'),
        id: t('export.id'),
        openedAt: t('export.openedAt'),
        closedAt: t('export.closedAt'),
        openedBy: t('export.openedBy'),
        closedBy: t('export.closedBy'),
        tx: t('export.tx'),
        chartSales: t('export.chartSales'),
        chartColumns: t('export.chartColumns'),
        chartCashFlow: t('export.chartCashFlow'),
        chartPayment: t('export.chartPayment'),
        chartExpenses: t('export.chartExpenses'),
        chartTank: t('export.chartTank'),
        operations: t('common.operations'),
        columnStats902: t('common.columnStats902'),
        sold: t('common.sold'),
        before902: t('common.before902'),
        after902: t('common.after902'),
        delta902: t('common.delta902'),
        // CEO-parity sheets/headers
        sheetByHour: t('export.sheetByHour'),
        sheetByWeekday: t('export.sheetByWeekday'),
        sheetTopClients: t('export.sheetTopClients'),
        sheetDebtors: t('export.sheetDebtors'),
        sheetPriceHistory: t('export.sheetPriceHistory'),
        refuelAmount: t('export.refuelAmount'),
        hour: t('export.hour'),
        weekday: t('export.weekday'),
        client: t('export.client'),
        debt: t('export.debt'),
        lastFill: t('export.lastFill'),
        avgPrice: t('export.avgPrice'),
        time: t('export.time'),
        oldPrice: t('export.oldPrice'),
        newPrice: t('export.newPrice'),
        changedBy: t('export.changedBy'),
        source: t('export.source'),
        priceSourceCard: t('export.priceSourceCard'),
        priceSourceSettings: t('export.priceSourceSettings'),
        chartByHour: t('export.chartByHour'),
        chartByWeekday: t('export.chartByWeekday'),
        chartTopClients: t('export.chartTopClients'),
        chartDebt: t('export.chartDebt'),
        chartPriceTrend: t('export.chartPriceTrend'),
      };

      const response = await api.post(
        '/statistics/export/full.xlsx',
        { from: range.from, to: range.to, bucket, charts, labels },
        { responseType: 'blob' },
      );
      const blob = new Blob([response.data], {
        type:
          (response.headers['content-type'] as string | undefined) ??
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${t('export.fileNameStats')}-${range.from}_${range.to}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      // Without this the failed export POST was an unhandled rejection: the
      // spinner just stopped with no file and no explanation. Surface it.
      toastApiError(e, t('common.error'));
    } finally {
      setExporting(false);
    }
  };

  // Per-column 902 chart tooltip — shows sold liters, the 902 (dispensed)
  // delta, amount and operation count for the hovered column.
  const ColumnStatTooltip = ({ active, payload }: any) => {
    if (!active || !payload?.length) return null;
    const d = payload[0].payload as ColumnRow;
    const fmt = (n: number | null | undefined) => (n == null ? '—' : Number(n).toLocaleString());
    return (
      <div style={{ ...ttip.contentStyle, padding: '8px 10px', lineHeight: 1.5 }}>
        <div style={ttip.labelStyle}>№{d.columnNumber}</div>
        <div>{t('common.sold')}: {fmt(d.liters)} {t('common.liters')}</div>
        <div>902: {fmt(d.dispensed)} {t('common.liters')}</div>
        <div>{t('common.amount')}: {fmt(d.amount)}</div>
        <div>{t('common.count')}: {fmt(d.count)}</div>
      </div>
    );
  };

  return (
    <Box>
      <Heading size="6" mb="3">{t('menu.statistics')}</Heading>
      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            min={policy.historyFrom}
            onChange={(r) => update({ from: r.from, to: r.to })}
          />
          <Box>
            <Text size="2">{t('common.bucket')}</Text>
            <Select.Root
              value={bucket}
              onValueChange={(v) => update({ bucket: v === 'day' ? undefined : v })}
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="day" disabled={overOneYear}>{t('common.day')}</Select.Item>
                <Select.Item value="week">{t('common.week')}</Select.Item>
                <Select.Item value="month">{t('common.month')}</Select.Item>
                <Select.Item value="year">{t('common.year')}</Select.Item>
              </Select.Content>
            </Select.Root>
          </Box>
          <Box ml="auto">
            <Button
              variant="soft"
              color="green"
              onClick={handleFullExport}
              disabled={exporting}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18M3 15h18M9 3v18M15 3v18" />
              </svg>
              {exporting ? t('common.loading') : 'Excel'}
            </Button>
          </Box>
        </Flex>
      </Card>

      <Grid columns="6" gap="3" mb="3">
        <StatCard
          label={t('common.revenue')}
          value={Number(pnl.data?.revenue ?? 0)}
          accent="#10b981"
          icon={<MoneyIcon />}
        />
        <StatCard
          label={t('common.liters')}
          value={Number(pnl.data?.liters ?? 0)}
          format={(n) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          accent="#3b82f6"
          icon={<DropletIcon />}
        />
        <StatCard
          label={t('common.opex')}
          value={Number(pnl.data?.opex ?? 0)}
          accent="#f43f5e"
          valueColor="var(--red-11)"
          icon={<TrendDownIcon />}
        />
        <StatCard
          label={t('common.avgCost')}
          title={t('common.avgCostHint')}
          value={Number(pnl.data?.avgCostPerLiter ?? 0)}
          accent="#64748b"
          icon={<TagIcon />}
        />
        <StatCard
          label={t('common.cogs')}
          title={t('common.cogsHint')}
          value={Number(pnl.data?.cogs ?? 0)}
          accent="#f59e0b"
          valueColor="var(--orange-11)"
          icon={<BoxIcon />}
        />
        <StatCard
          label={t('common.profit')}
          value={Number(pnl.data?.profit ?? 0)}
          accent={pnl.data && pnl.data.profit >= 0 ? '#10b981' : '#f43f5e'}
          valueColor={pnl.data && pnl.data.profit >= 0 ? 'var(--green-11)' : 'var(--red-11)'}
          icon={<TrendUpIcon />}
        />
      </Grid>

      <Grid columns="2" gap="3">
        <Card style={{ gridColumn: 'span 2' }}>
          <Heading size="3" mb="2">{t('common.sales')} ({t('common.bucket')})</Heading>
          <div ref={chartRefs.sales}>
            <ResponsiveContainer width="100%" height={260}>
              <AreaChart data={sales.data ?? []} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="gArea1" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={CHART_BRAND.blue} stopOpacity={0.35} />
                    <stop offset="95%" stopColor={CHART_BRAND.blue} stopOpacity={0.04} />
                  </linearGradient>
                  <linearGradient id="gArea2" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={CHART_BRAND.red} stopOpacity={0.32} />
                    <stop offset="95%" stopColor={CHART_BRAND.red} stopOpacity={0.04} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="4 4" stroke={ct.grid} vertical={false} />
                <XAxis dataKey="bucket" {...axT} />
                <YAxis {...axT} width={48} tickFormatter={compactNumber} />
                <Tooltip {...ttip} cursor={{ stroke: ct.axis, strokeWidth: 1 }} formatter={(v: any) => Number(v).toLocaleString()} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Area isAnimationActive={false} type="monotone" dataKey="amount" stroke={CHART_BRAND.blue} strokeWidth={2.5} fill="url(#gArea1)" name={t('common.amount')} activeDot={{ r: 4 }} />
                <Area isAnimationActive={false} type="monotone" dataKey="debt" stroke={CHART_BRAND.red} strokeWidth={2.5} fill="url(#gArea2)" name={t('common.clientsDebt')} activeDot={{ r: 4 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card style={{ gridColumn: 'span 2' }}>
          <Flex justify="between" align="center" mb="2">
            <Heading size="3">{t('common.columnStats902')}</Heading>
            <Text size="1" color="gray">{t('common.columnStats902Hint')}</Text>
          </Flex>
          <div ref={chartRefs.columns}>
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={ranking.data ?? []} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="gBar1" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={CHART_BRAND.green} stopOpacity={0.95} />
                    <stop offset="100%" stopColor={CHART_BRAND.green} stopOpacity={0.5} />
                  </linearGradient>
                  <linearGradient id="gBar902" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={CHART_BRAND.blue} stopOpacity={0.9} />
                    <stop offset="100%" stopColor={CHART_BRAND.blue} stopOpacity={0.5} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="4 4" stroke={ct.grid} vertical={false} />
                <XAxis dataKey="columnNumber" tickFormatter={(v) => `№${v}`} {...axT} />
                <YAxis {...axT} width={48} tickFormatter={compactNumber} />
                <Tooltip {...ttip} cursor={{ fill: ct.grid }} content={<ColumnStatTooltip />} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar isAnimationActive={false} dataKey="liters" fill="url(#gBar1)" radius={[6, 6, 0, 0]} maxBarSize={40} name={t('common.sold')} />
                <Bar isAnimationActive={false} dataKey="dispensed" fill="url(#gBar902)" radius={[6, 6, 0, 0]} maxBarSize={40} name="902" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card style={{ gridColumn: 'span 2' }}>
          <Flex justify="between" align="center" mb="2">
            <Heading size="3">{t('common.cashFlow')}</Heading>
            <Text size="1" color="gray">{t('common.cashFlowHint')}</Text>
          </Flex>
          {(cashFlow.data ?? []).length === 0 ? (
            <Text color="gray">{t('common.empty')}</Text>
          ) : (
            <div ref={chartRefs.cashFlow}>
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={cashFlow.data ?? []} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="4 4" stroke={ct.grid} vertical={false} />
                  <XAxis dataKey="bucket" {...axT} />
                  <YAxis {...axT} width={56} tickFormatter={compactNumber} />
                  <Tooltip {...ttip} cursor={{ stroke: ct.axis, strokeWidth: 1 }} formatter={(v: any) => Number(v).toLocaleString()} />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Line isAnimationActive={false} type="monotone" dataKey="sales" stroke={CHART_BRAND.blue} strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} name={t('common.sales')} />
                  <Line isAnimationActive={false} type="monotone" dataKey="cogs" stroke={CHART_BRAND.amber} strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} name={t('common.cogs')} />
                  <Line isAnimationActive={false} type="monotone" dataKey="expenses" stroke={CHART_BRAND.red} strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} name={t('common.expenses')} />
                  <Line isAnimationActive={false} type="monotone" dataKey="profit" stroke={CHART_BRAND.green} strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} name={t('common.profit')} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>

        <Card>
          <Heading size="3" mb="2">{t('common.paymentMethods')}</Heading>
          <div ref={chartRefs.payment}>
            <ResponsiveContainer width="100%" height={300}>
              <PieChart>
                <Pie
                  isAnimationActive={false}
                  data={(split.data ?? []).map((r) => ({
                    ...r,
                    method: r.method ? t(`common.${r.method}`) : '—',
                  }))}
                  dataKey="amount"
                  nameKey="method"
                  outerRadius={92}
                  innerRadius={48}
                  paddingAngle={2}
                  stroke={ct.surface}
                  strokeWidth={2}
                  label={(e: any) => compactNumber(e.value)}
                >
                  {(split.data ?? []).map((_, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />)}
                </Pie>
                <Tooltip {...ttip} formatter={(v: any) => Number(v).toLocaleString()} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card>
          <Heading size="3" mb="2">{t('common.expenses')}</Heading>
          <div ref={chartRefs.expenses}>
            <ResponsiveContainer width="100%" height={300}>
              <PieChart>
                <Pie
                  isAnimationActive={false}
                  data={(expCats.data ?? []).map((r) => ({ ...r, category: t(`expense.cat.${r.category}`) }))}
                  dataKey="amount"
                  nameKey="category"
                  outerRadius={92}
                  innerRadius={48}
                  paddingAngle={2}
                  stroke={ct.surface}
                  strokeWidth={2}
                  label={(e: any) => compactNumber(e.value)}
                >
                  {(expCats.data ?? []).map((_, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />)}
                </Pie>
                <Tooltip {...ttip} formatter={(v: any) => Number(v).toLocaleString()} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card style={{ gridColumn: 'span 2' }}>
          <Heading size="3" mb="2">{t('common.tankFlow')}</Heading>
          {(tank.data ?? []).length === 0 ? (
            <Text color="gray">{t('common.empty')}</Text>
          ) : (
            <div ref={chartRefs.tank}>
              <ResponsiveContainer width="100%" height={300}>
                <ComposedChart data={tank.data ?? []} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gBarGreen" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={CHART_BRAND.green} stopOpacity={0.95} />
                      <stop offset="100%" stopColor={CHART_BRAND.green} stopOpacity={0.5} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="4 4" stroke={ct.grid} vertical={false} />
                  <XAxis dataKey="bucket" {...axT} />
                  <YAxis yAxisId="l" orientation="left" {...axT} width={48} tickFormatter={compactNumber} />
                  <YAxis yAxisId="r" orientation="right" {...axT} width={48} tickFormatter={compactNumber} />
                  <Tooltip {...ttip} cursor={{ fill: ct.grid }} formatter={(v: any) => Number(v).toLocaleString()} />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar isAnimationActive={false} yAxisId="l" dataKey="sales" fill="url(#gBarGreen)" radius={[5, 5, 0, 0]} maxBarSize={40} name={t('common.sales')} />
                  <Line isAnimationActive={false} yAxisId="r" type="monotone" dataKey="deliveries" stroke={CHART_BRAND.blue} strokeWidth={2.5} dot={{ r: 3 }} activeDot={{ r: 5 }} name={t('common.deliveries')} />
                  <Line isAnimationActive={false} yAxisId="r" dataKey="balance" stroke={CHART_BRAND.amber} name={t('common.balance')} strokeWidth={2.5} dot={{ r: 3 }} activeDot={{ r: 5 }} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </Grid>
    </Box>
  );
}
