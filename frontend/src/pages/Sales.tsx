import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Dialog, Flex, Heading, IconButton, Select, Text, TextField } from '@radix-ui/themes';
import { api } from '@/api/client';
import { fmt902 } from '@/utils/format';
import { toast } from '@/store/toast';
import { useApiMutation } from '@/hooks/useApiMutation';
import { useAuthStore } from '@/store/auth';
import Receipt, { ReceiptData } from '@/components/Receipt';
import DateRangePicker, {
  DateRange,
  clampRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import { SearchSelect } from '@/components/SearchSelect';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import StatCard from '@/components/StatCard';
import { MoneyIcon, DropletIcon, AlertIcon, ReceiptIcon, PencilIcon } from '@/components/statIcons';
import { useUrlState } from '@/hooks/useUrlState';
import { useStationPolicy } from '@/hooks/useStationPolicy';

interface Sale {
  id: string;
  soldAt: string;
  columnNumber: number;
  /** Benzin ERP: product sold (snapshot on the sale row); null on legacy rows. */
  fuelCode?: string | null;
  operatorName: string;
  vehiclePlate: string | null;
  clientId: string | null;
  clientName: string | null;
  shiftId: string | null;
  paymentMethod: string | null;
  payments?: { method: string; amount: number }[] | null;
  liters: number;
  amount: number;
  pricePerLiter: number;
  /** Where the sale was commanded from:
   *    'pos' — ERP modal (Doza+Pusk over wire)
   *    'trk' — column pult directly (operator pressed PUSK, or wire-gap recovery)
   *  Legacy rows may still carry old values (target/manual_stop/pult_initiated). */
  reason?: string | null;
  /** Pult 902 (lifetime L) after this fill — MEASURED at Sbros. Null when the read
   *  was refused (keypad Pusk right after Sbros) or for older rows. */
  lifetimeCounterL?: string | number | null;
  /** Read-time figure for a NULL 902, proven by the measured neighbours (backend
   *  sales902.ts); null when the chain cannot prove one. Never stored. */
  derived902?: number | null;
}

interface PageInfo {
  items: Sale[];
  total: number;
  page: number;
  limit: number;
}

interface Totals {
  liters: number;
  amount: number;
  debtAmount: number;
  count: number;
}

/** /sales/totals/by-method — every tender's exact slice (split sales already
 *  distributed per line server-side), independent of the active tender filter. */
type MethodTotals = Record<string, { liters: number; amount: number; count: number }>;

/** Tender chips under the KPI row: order + accent per method. Same set as the
 *  payment filter select (minus 'all'); 'mixed' is not a chip — split sales are
 *  distributed into their real tenders by the backend. */
const TENDER_CHIPS = [
  { key: 'cash', accent: '#10b981' },
  { key: 'card', accent: '#3b82f6' },
  { key: 'click', accent: '#0ea5e9' },
  { key: 'payme', accent: '#06b6d4' },
  { key: 'oson', accent: '#f59e0b' },
  { key: 'humo', accent: '#8b5cf6' },
  { key: 'transfer', accent: '#6366f1' },
  { key: 'debt', accent: '#f43f5e' },
] as const;

/** Real tender types selectable for a single payment or a split line. */
const PAY_OPTIONS = ['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer'] as const;
type PayLine = { method: string; amount: number };
/** What the row-edit modal puts on the wire. Every key is tri-state on the
 *  backend: an OMITTED key keeps the current value, `null` clears it — so a
 *  field the operator never touched is never rewritten. */
type SalePatch = {
  clientId?: string | null;
  vehiclePlate?: string | null;
  paymentMethod?: string;
  payments?: PayLine[] | null;
};

const fmt = (n: number) => (Number(n) || 0).toLocaleString();

/** Read-only payment cell: the summary label, with the split breakdown on hover
 *  when the sale was settled with more than one tender. Editing lives in the
 *  row-edit modal (one form for client + plate + payment), never here. */
function PaymentBadge({ sale }: { sale: Sale }) {
  const { t } = useTranslation();
  if (!sale.paymentMethod) return <span className="text-mono">—</span>;
  return (
    <Badge
      color={sale.paymentMethod === 'debt' ? 'red' : sale.paymentMethod === 'mixed' ? 'iris' : 'gray'}
      variant="soft"
      title={
        Array.isArray(sale.payments)
          ? sale.payments.map((p) => `${t(`common.${p.method}`)}: ${fmt(p.amount)}`).join(' + ')
          : undefined
      }
    >
      {t(`common.${sale.paymentMethod}`)}
    </Badge>
  );
}

/** ONE dialog for correcting a sale: client, vehicle plate and payment (a single
 *  tender or a 2-way split) are edited together and saved in a SINGLE request.
 *  They belong together — the plate must come from the picked client's registry,
 *  and 'debt' is a valid tender only while a client is attached — so editing them
 *  in separate places would let the operator strand one company's truck on another
 *  company's sale, or leave a debt nobody is charged for.
 *
 *  Mounted per row (keyed on the sale id) so the fields seed from the sale once
 *  and exactly one vehicles request is ever in flight. Only what actually changed
 *  goes on the wire; an untouched field is omitted, which the backend reads as
 *  "keep" — that is what stops a payment-less 'lost' row from silently acquiring
 *  a tender when the operator only fixed its plate. */
function SaleEditDialog({
  sale,
  clients,
  busy,
  onClose,
  onSave,
}: {
  sale: Sale;
  clients: { id: string; name: string }[];
  busy: boolean;
  onClose: () => void;
  onSave: (patch: SalePatch) => void;
}) {
  const { t } = useTranslation();
  const total = Math.round(Number(sale.amount) || 0);
  // A split is only a split with ≥2 tenders; a 1-line breakdown is just a single
  // method (recordCompletedFill stores it that way) and opens in single mode.
  const seededSplit =
    Array.isArray(sale.payments) && sale.payments.length >= 2 ? sale.payments : null;
  // 'mixed' is a summary label and 'debt' is not a split tender — neither is in
  // the split selects' options, so seeding them would render a blank one.
  const seededSingle =
    sale.paymentMethod && !['mixed', 'debt'].includes(sale.paymentMethod)
      ? sale.paymentMethod
      : 'card';

  const [clientId, setClientId] = useState(sale.clientId ?? '');
  const [plate, setPlate] = useState(sale.vehiclePlate ?? '');
  const [splitMode, setSplitMode] = useState(!!seededSplit);
  // Empty = "the operator did not touch the tender", NOT a default choice — see
  // the doc comment above. The current method is still highlighted below.
  const [method, setMethod] = useState('');
  const [m1, setM1] = useState(seededSplit ? seededSplit[0].method : seededSingle);
  const [m2, setM2] = useState(
    seededSplit ? seededSplit[1].method : seededSingle === 'cash' ? 'card' : 'cash',
  );
  // Amount on the FIRST tender; the second one absorbs the rest — no mental math,
  // the split is always balanced.
  const [a1, setA1] = useState(seededSplit ? Math.round(Number(seededSplit[0].amount) || 0) : 0);
  const remainder = total - a1;

  // Vehicles of the client picked IN THE DIALOG (not the saved one), so swapping
  // the client immediately re-lists its trucks.
  const { data: vehicles = [], isFetching: vehiclesLoading } = useQuery<
    { id: string; plate: string; model: string | null }[]
  >({
    queryKey: ['client-vehicles', clientId],
    queryFn: () => api.get(`/clients/${clientId}/vehicles`).then((r) => r.data),
    enabled: !!clientId,
    staleTime: 60_000,
  });

  // 'debt' is offered only on a corporate row — it is the client's ledger that
  // carries it, so on a retail sale there would be nobody to owe it. The backend
  // enforces the same rule (SalesService.updatePayment).
  const tenderOptions: readonly string[] = clientId ? [...PAY_OPTIONS, 'debt'] : PAY_OPTIONS;
  // What the sale would end up paid with: the freshly tapped tender, or — when
  // the operator left the section alone — whatever it carries today.
  const effectiveMethod = method || sale.paymentMethod || '';
  const splitValid = a1 > 0 && a1 < total && m1 !== m2;
  // Detaching the client from a debt sale would leave a debt nobody is charged
  // for; the backend refuses it, so block it here with a readable reason instead.
  const debtNeedsClient = !splitMode && effectiveMethod === 'debt' && !clientId;
  const canSave = !busy && (!splitMode || splitValid) && !debtNeedsClient;

  /** The payment half of the patch — `{}` when the tender is unchanged. */
  const payPatch = (): SalePatch => {
    if (splitMode) {
      const lines: PayLine[] = [
        { method: m1, amount: a1 },
        { method: m2, amount: remainder },
      ];
      const cur = Array.isArray(sale.payments) ? sale.payments : null;
      const same =
        !!cur &&
        cur.length === lines.length &&
        cur.every(
          (p, i) => p.method === lines[i].method && Math.round(Number(p.amount) || 0) === lines[i].amount,
        );
      return same ? {} : { payments: lines };
    }
    if (!method || method === sale.paymentMethod) return {};
    return { paymentMethod: method, payments: null };
  };

  const submit = () => {
    const patch: SalePatch = { ...payPatch() };
    const nextClient = clientId || null;
    const nextPlate = plate.trim().toUpperCase() || null;
    if (nextClient !== (sale.clientId ?? null)) {
      patch.clientId = nextClient;
      // The plate is a key of the client's registry, so it always travels WITH a
      // client change — otherwise the backend drops it as another company's truck.
      patch.vehiclePlate = nextPlate;
    } else if (nextPlate !== (sale.vehiclePlate ?? null)) {
      patch.vehiclePlate = nextPlate;
    }
    // Nothing was touched — don't spend a write (and an audit row) on a no-op.
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    onSave(patch);
  };

  const methodSelect = (value: string, onValue: (v: string) => void) => (
    <Select.Root value={value} onValueChange={onValue}>
      <Select.Trigger />
      <Select.Content>
        {PAY_OPTIONS.map((m) => (
          <Select.Item key={m} value={m}>{t(`common.${m}`)}</Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Content maxWidth="460px">
        <Dialog.Title>{t('common.editSale')}</Dialog.Title>
        <Flex direction="column" gap="3" mt="3">
          <Box>
            <Text size="1" color="gray" as="div" mb="1">
              {t('common.client')}
            </Text>
            <SearchSelect
              options={clients.map((c) => ({ value: c.id, label: c.name }))}
              value={clientId}
              onChange={(v) => {
                // The plate belonged to the PREVIOUS client's registry — it is not
                // this company's truck, so it never carries over (the backend
                // applies the same rule).
                if (v !== clientId) setPlate('');
                setClientId(v);
              }}
              placeholder={t('common.select_client')}
              searchPlaceholder={t('common.search_client')}
              width="100%"
            />
          </Box>

          <Box>
            <Text size="1" color="gray" as="div" mb="1">
              {t('common.vehicle_plate')}
            </Text>
            {clientId ? (
              // While the registry is still loading, keep the picker: falling
              // through to the "no vehicles" hint would flash a wrong message on
              // every open and hide the plate the sale already carries.
              vehicles.length > 0 || vehiclesLoading ? (
                // Corporate sale: the plate must be a REGISTERED vehicle, so it is
                // always PICKED from the client's registry — never free-typed, or a
                // corrected sale could point at a plate nothing can be joined to.
                <SearchSelect
                  options={vehicles.map((v) => ({
                    value: v.plate,
                    label: v.model ? `${v.plate} — ${v.model}` : v.plate,
                  }))}
                  value={plate}
                  onChange={setPlate}
                  placeholder={t('common.select_plate')}
                  searchPlaceholder={t('common.search_plate')}
                  width="100%"
                />
              ) : (
                // An empty registry would render a dead dropdown — say why.
                <Text size="1" color="gray">
                  {t('common.noVehiclesHint')}
                </Text>
              )
            ) : (
              // No client = retail sale: no registry to pick from, so the plate is
              // free text — the same rule the fill modal uses when minting the row.
              <TextField.Root
                placeholder="01 A 123 BC"
                value={plate}
                onChange={(e) => setPlate(e.target.value.toUpperCase())}
              />
            )}
          </Box>

          <Box className="azs-pay-pop">
            {/* Header: payment label + sale total, with the split toggle far right. */}
            <div className="azs-pay-pop__head">
              <div className="azs-pay-pop__title">
                <span className="azs-pay-pop__label">{t('common.payment')}</span>
                <span className="azs-pay-pop__total">{fmt(total)}</span>
              </div>
              <button
                type="button"
                className={'azs-pay__split-toggle' + (splitMode ? ' is-active' : '')}
                onClick={() => setSplitMode((o) => !o)}
              >
                ➗ {t('common.splitPayment')}
              </button>
            </div>

            {!splitMode ? (
              /* One tap = whole amount on a single tender — the common case. */
              <div className="azs-pay__tenders">
                {tenderOptions.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={'azs-fast-btn' + (effectiveMethod === m ? ' is-active' : '')}
                    onClick={() => setMethod(m)}
                  >
                    {t(`common.${m}`)}
                  </button>
                ))}
              </div>
            ) : (
              /* Split: type ONE amount, the rest auto-fills the second tender. */
              <div className="azs-pay__split">
                <div className="azs-pay__split-row">
                  {methodSelect(m1, setM1)}
                  <TextField.Root
                    size="2"
                    inputMode="numeric"
                    placeholder="0"
                    value={a1 ? fmt(a1) : ''}
                    onChange={(e) =>
                      setA1(Math.min(total, Math.max(0, Number(e.target.value.replace(/\D/g, '')) || 0)))
                    }
                  />
                </div>
                <div className="azs-pay__split-row">
                  {methodSelect(m2, setM2)}
                  <div className="azs-pay__remainder">{fmt(remainder)}</div>
                </div>
                {!splitValid && (
                  <Text size="1" color="red">
                    {m1 === m2 ? t('common.splitDistinct') : t('common.remaining') + ': ' + fmt(remainder)}
                  </Text>
                )}
              </div>
            )}

            {debtNeedsClient && (
              <Text size="1" color="red">
                {t('common.payDebtNeedsClient')}
              </Text>
            )}
          </Box>
        </Flex>

        <Flex gap="3" mt="4" justify="end">
          <Button variant="soft" color="gray" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!canSave} onClick={submit}>
            {t('common.save')}
          </Button>
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}

export default function Sales() {
  const { t } = useTranslation();
  const { sp, update } = useUrlState();
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  /** The row being corrected — one dialog for the whole table, mounted only
   *  while a row is open (so it seeds from that sale and fetches its vehicles
   *  once, instead of one dialog + one query per rendered row). */
  const [editing, setEditing] = useState<Sale | null>(null);

  // Shift-scoped roles see ONLY their own sales in the current open shift —
  // the backend forces that scope (role.salesScopeShift; legacy default =
  // role named 'Operator'), so the shift filter is hidden here (showing all
  // shifts would be misleading) and a note explains the restricted view.
  const user = useAuthStore((s) => s.user);
  const isOperatorView =
    !user?.isSuperAdmin && (user?.salesScopeShift ?? user?.roleName === 'Operator');

  // Owner (CEO panel) station rules: the 902 column may be hidden and the
  // history window floored. The range is clamped BEFORE it becomes the query
  // key, so the request already respects the floor (the backend clamps too).
  const policy = useStationPolicy();
  const dayDefault = useMemo(() => presetRange('day'), []);
  const range: DateRange = clampRange(
    {
      from: fromInputFormat(sp.get('from') || dayDefault.from),
      to: fromInputFormat(sp.get('to') || dayDefault.to),
    },
    policy.historyFrom,
  );
  const columnId = sp.get('columnId') || '';
  const shiftId = sp.get('shiftId') || '';
  const paymentMethod = sp.get('paymentMethod') || '';
  const clientId = sp.get('clientId') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const params = {
    from: range.from,
    to: range.to,
    columnId: columnId || undefined,
    shiftId: shiftId || undefined,
    paymentMethod: paymentMethod || undefined,
    clientId: clientId || undefined,
  };

  const { data: columns = [] } = useQuery<any[]>({
    queryKey: ['columns'],
    queryFn: () => api.get('/columns').then((r) => r.data),
  });
  const { data: clientsResp } = useQuery<{ items: { id: string; name: string }[] }>({
    queryKey: ['clients', 'lookup'],
    queryFn: () => api.get('/clients?limit=500').then((r) => r.data),
    staleTime: 60_000,
  });
  const clients = clientsResp?.items ?? [];
  const list = useQuery<PageInfo>({
    queryKey: ['sales', params, page, limit],
    queryFn: () => api.get('/sales', { params: { ...params, page, limit } }).then((r) => r.data),
  });

  // The currently OPEN shift — only sales in it may have their payment method
  // corrected (mis-taps fixed before close; past shifts stay locked for audit).
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const canEditPay = hasPerm('sales.write');
  const { data: currentShift } = useQuery<{ id: string; openedAt: string } | null>({
    queryKey: ['shifts', 'current'],
    queryFn: () => api.get('/shifts/current').then((r) => r.data),
    // Always on: besides payment-edit gating, the «Joriy smena» fast filter
    // needs the open shift's id + openedAt.
    staleTime: 30_000,
  });
  const activeShiftId: string | null = currentShift?.id ?? null;

  // «Joriy smena» fast filter: exact shiftId match + a range from the shift's
  // opening moment (times matter — a shift can span midnight) to end of today.
  const currentShiftFilter = useMemo(() => {
    if (!currentShift?.id || !currentShift.openedAt) return null;
    const d = new Date(currentShift.openedAt);
    if (isNaN(d.getTime())) return null;
    const tz = d.getTimezoneOffset() * 60000;
    const from = new Date(d.getTime() - tz).toISOString().slice(0, 19).replace('T', ' ');
    return { shiftId: String(currentShift.id), from, to: dayDefault.to };
  }, [currentShift, dayDefault.to]);

  // One request per correction: attribution (client + plate) and payment travel
  // together and are applied in the right order server-side. Only the keys the
  // operator actually touched are sent — the backend reads an OMITTED key as
  // "keep" and an explicit null as "clear". Attaching, swapping or clearing the
  // client also moves the corporate ledger, so the clients + refuels caches are
  // invalidated with the sales ones.
  const updateSale = useApiMutation<{ id: string } & SalePatch, Sale>({
    mutationFn: ({ id, ...patch }) => api.patch(`/sales/${id}`, patch).then((r) => r.data),
    successTitle: t('common.saleUpdated'),
    invalidate: [['sales'], ['sales-totals'], ['clients'], ['refuels']],
    // Close only on success: a rejected correction (e.g. a debt row whose client
    // was detached) keeps the dialog open with the operator's values intact.
    onSuccess: () => setEditing(null),
  });

  // The edit gate: the acting user may write sales, and the row is either a
  // 'lost' row (never shift-locked) or sits in the open shift. A row that fails
  // only the second half belongs to a PAST shift — its edit button stays visible
  // but dimmed, and clicking it explains why (mirrors the backend's own lock).
  // Deliberately NOT keyed on `clientId` — a corporate row is corrected the same
  // way as a retail one; the backend keeps the ledger in step.
  const rowEditable = (s: Sale, isLost: boolean) =>
    !!canEditPay && (isLost || (!!activeShiftId && s.shiftId === activeShiftId));

  const totals = useQuery<Totals>({
    queryKey: ['sales-totals', params],
    queryFn: () => api.get('/sales/totals', { params }).then((r) => r.data),
  });

  // Chips ignore the tender filter on purpose (each chip IS the filter) but
  // follow every other filter. Key starts with 'sales-totals' so the existing
  // mutation invalidations refresh it too.
  const byMethodParams = { ...params, paymentMethod: undefined };
  const byMethod = useQuery<MethodTotals>({
    queryKey: ['sales-totals', 'by-method', byMethodParams],
    queryFn: () =>
      api.get('/sales/totals/by-method', { params: byMethodParams }).then((r) => r.data),
  });

  return (
    <Box>
      <Heading size="6" mb={isOperatorView ? '1' : '3'}>
        {t('common.sales')}
      </Heading>
      {isOperatorView && (
        <Text as="p" size="2" color="gray" mb="3">
          {t('common.operatorScopeNote')}
        </Text>
      )}

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            min={policy.historyFrom}
            onChange={(r) =>
              update({
                from: r.from,
                to: r.to,
                page: undefined,
                // Picking a date range exits the «Joriy smena» fast filter —
                // but leave a manually-selected OTHER shift alone.
                shiftId: shiftId && shiftId === activeShiftId ? undefined : sp.get('shiftId') || undefined,
              })
            }
            leading={
              currentShiftFilter
                ? {
                    label: t('dashboard.currentShift'),
                    active: !!shiftId && shiftId === activeShiftId,
                    onClick: () =>
                      update({
                        shiftId: currentShiftFilter.shiftId,
                        from: currentShiftFilter.from,
                        to: currentShiftFilter.to,
                        page: undefined,
                      }),
                  }
                : undefined
            }
          />
          <Box>
            <Text size="2">{t('common.columns')}</Text>
            <Select.Root
              value={columnId || 'all'}
              onValueChange={(v) =>
                update({ columnId: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                {columns.map((c) => (
                  <Select.Item key={c.id} value={c.id}>
                    №{c.number} {c.name}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </Box>
          <Box>
            <Text size="2">{t('common.paymentMethods')}</Text>
            <Select.Root
              value={paymentMethod || 'all'}
              onValueChange={(v) =>
                update({ paymentMethod: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                <Select.Item value="cash">{t('common.cash')}</Select.Item>
                <Select.Item value="card">{t('common.card')}</Select.Item>
                <Select.Item value="click">{t('common.click')}</Select.Item>
                <Select.Item value="payme">{t('common.payme')}</Select.Item>
                <Select.Item value="oson">{t('common.oson')}</Select.Item>
                <Select.Item value="humo">{t('common.humo')}</Select.Item>
                <Select.Item value="transfer">{t('common.transfer')}</Select.Item>
                <Select.Item value="debt">{t('common.debt')}</Select.Item>
              </Select.Content>
            </Select.Root>
          </Box>
          <SearchSelect
            options={clients.map((c) => ({ value: c.id, label: c.name }))}
            value={clientId}
            onChange={(v) => update({ clientId: v || undefined, page: undefined })}
            placeholder={t('common.client')}
            searchPlaceholder={t('common.search_client')}
            width={220}
          />
        </Flex>
      </Card>

      <div className="azs-kpi-row" style={{ marginBottom: 12 }}>
        <StatCard
          label={`${t('common.total')} ${t('common.liters')}`}
          value={Number(totals.data?.liters ?? 0)}
          format={(n) => n.toFixed(2)}
          accent="#3b82f6"
          icon={<DropletIcon />}
          tooltip={t('sales.tipLiters')}
        />
        <StatCard
          label={`${t('common.total')} ${t('common.amount')}`}
          value={Number(totals.data?.amount ?? 0)}
          accent="#10b981"
          icon={<MoneyIcon />}
          tooltip={t('sales.tipAmount')}
        />
        <StatCard
          label={`${t('common.total')} ${t('common.debt')}`}
          value={Number(totals.data?.debtAmount ?? 0)}
          accent="#f43f5e"
          valueColor="var(--red-11)"
          icon={<AlertIcon />}
          tooltip={t('sales.tipDebt')}
        />
        <StatCard
          label={`${t('common.total')} ${t('common.transactions')}`}
          value={Number(totals.data?.count ?? 0)}
          accent="#8b5cf6"
          icon={<ReceiptIcon />}
          tooltip={t('sales.tipTransactions')}
        />
      </div>

      {/* Tender chips: each shows its EXACT amount slice (splits distributed per
          line server-side) and doubles as a toggle for the paymentMethod filter.
          Litres are deliberately NOT shown — a split sale's litres can only be
          apportioned, which reads as a wrong number next to the table. */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {(() => {
          const allAmount = TENDER_CHIPS.reduce(
            (sum, { key }) => sum + Number(byMethod.data?.[key]?.amount ?? 0),
            0,
          );
          const active = !paymentMethod;
          return (
            <button
              type="button"
              onClick={() => update({ paymentMethod: undefined, page: undefined })}
              style={{
                cursor: 'pointer',
                textAlign: 'left',
                minWidth: 128,
                padding: '8px 12px',
                borderRadius: 10,
                border: `1.5px solid ${active ? '#64748b' : 'var(--gray-a5)'}`,
                background: active ? '#64748b18' : 'var(--color-panel-solid)',
                boxShadow: active ? '0 0 0 1px #64748b40' : 'var(--shadow-1)',
                transition: 'border-color .12s, background .12s, box-shadow .12s',
              }}
            >
              <Flex align="center" gap="2" mb="1">
                <span
                  style={{ width: 8, height: 8, borderRadius: 99, background: '#64748b', flexShrink: 0 }}
                />
                <Text size="1" weight="medium" style={{ color: active ? '#64748b' : 'var(--gray-11)' }}>
                  {t('common.all')}
                </Text>
              </Flex>
              <Text as="div" size="3" weight="bold" className="text-mono">
                {fmt(allAmount)}
              </Text>
            </button>
          );
        })()}
        {TENDER_CHIPS.map(({ key, accent }) => {
          const v = byMethod.data?.[key] ?? { liters: 0, amount: 0, count: 0 };
          const active = paymentMethod === key;
          const empty = !v.amount && !v.count;
          return (
            <button
              key={key}
              type="button"
              onClick={() =>
                update({ paymentMethod: active ? undefined : key, page: undefined })
              }
              title={`${t(`common.${key}`)} — ${v.count} ${t('common.transactions')}`}
              style={{
                cursor: 'pointer',
                textAlign: 'left',
                minWidth: 128,
                padding: '8px 12px',
                borderRadius: 10,
                border: `1.5px solid ${active ? accent : 'var(--gray-a5)'}`,
                background: active ? `${accent}18` : 'var(--color-panel-solid)',
                boxShadow: active ? `0 0 0 1px ${accent}40` : 'var(--shadow-1)',
                opacity: empty && !active ? 0.55 : 1,
                transition: 'border-color .12s, background .12s, box-shadow .12s',
              }}
            >
              <Flex align="center" gap="2" mb="1">
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 99,
                    background: accent,
                    flexShrink: 0,
                  }}
                />
                <Text size="1" weight="medium" style={{ color: active ? accent : 'var(--gray-11)' }}>
                  {t(`common.${key}`)}
                </Text>
              </Flex>
              <Text as="div" size="3" weight="bold" className="text-mono">
                {fmt(v.amount)}
              </Text>
            </button>
          );
        })}
      </div>

      <Card>
        <Box style={{ overflowX: 'auto' }}>
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('common.time')}</th>
                <th>№</th>
                <th>{t('common.operator')}</th>
                <th>{t('common.client')}</th>
                <th>{t('common.plate')}</th>
                <th>{t('common.payment')}</th>
                <th>{t('common.fillSource')}</th>
                {!policy.hide902 && <th className="text-right">902</th>}
                <th className="text-right">{t('common.liters')}</th>
                <th className="text-right">{t('common.amount')}</th>
                <th className="text-right">{t('common.price')}/L</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {(list.data?.items ?? []).map((s) => {
                // Where the fill was driven from. 'trk' (and the older
                // pult_initiated/wire_gap synonyms) → physical pult; 'pos'
                // (and the older target/manual_stop synonyms) → ERP modal.
                // null → pre-feature row, leave the cell empty.
                // 'lost' → a counter gap recovered at Sbros (pump dispensed
                // while the ERP was offline). Flagged distinctly so admin can
                // attribute/audit it.
                const isLost = s.reason === 'lost';
                const isTrk =
                  s.reason === 'trk' ||
                  s.reason === 'pult_initiated' ||
                  s.reason === 'wire_gap';
                const isPos =
                  s.reason === 'pos' ||
                  s.reason === 'target' ||
                  s.reason === 'manual_stop';
                return (
                  <tr key={s.id}>
                    <td>{new Date(s.soldAt).toLocaleString()}</td>
                    <td>
                      <Badge>№{s.columnNumber}</Badge>
                      {s.fuelCode && <Badge color="green" ml="1">{s.fuelCode}</Badge>}
                    </td>
                    <td>{s.operatorName ?? '—'}</td>
                    <td>
                      {s.clientName ? (
                        <Badge color="iris" variant="soft">
                          {s.clientName}
                        </Badge>
                      ) : (
                        <span className="text-mono">—</span>
                      )}
                    </td>
                    <td className="text-mono">{s.vehiclePlate ?? '—'}</td>
                    <td>
                      <PaymentBadge sale={s} />
                    </td>
                    <td>
                      {isLost && (
                        <Badge color="red" variant="soft">
                          {t('common.fillSourceLost')}
                        </Badge>
                      )}
                      {isTrk && (
                        <Badge color="amber" variant="soft">
                          {t('common.fillSourceTrk')}
                        </Badge>
                      )}
                      {isPos && (
                        <Badge color="blue" variant="soft">
                          {t('common.fillSourcePos')}
                        </Badge>
                      )}
                      {!isLost && !isTrk && !isPos && (
                        <span className="text-mono">—</span>
                      )}
                    </td>
                    {!policy.hide902 && (
                      <td className="text-right text-mono">
                        {s.lifetimeCounterL != null ? (
                          fmt902(s.lifetimeCounterL)
                        ) : s.derived902 != null ? (
                          <span style={{ color: 'var(--gray-11)' }} title={t('sales.derived902Tip')}>
                            ≈ {fmt902(s.derived902)}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                    )}
                    <td className="text-right text-mono">{Number(s.liters).toFixed(2)}</td>
                    <td className="text-right text-mono">{Number(s.amount).toLocaleString()}</td>
                    <td className="text-right text-mono">
                      {Number(s.pricePerLiter).toLocaleString()}
                    </td>
                    <td className="text-right">
                      <Flex gap="2" justify="end">
                        {/* Corporate rows are editable too — the linked refuel's
                            settlement flag moves with the tender server-side.
                            'lost' (reconcile-recovered) rows are minted at shift
                            CLOSE with no payment, so they stay editable after the
                            shift closes (the backend exempts them from the lock
                            too); a past-shift row only explains why it cannot. */}
                        {canEditPay && (
                          <IconButton
                            size="1"
                            variant="soft"
                            title={t('common.edit')}
                            style={rowEditable(s, isLost) ? undefined : { opacity: 0.5 }}
                            onClick={() =>
                              rowEditable(s, isLost)
                                ? setEditing(s)
                                : toast.error(
                                    t('common.payShiftLockedTitle'),
                                    t('common.payShiftLocked'),
                                  )
                            }
                          >
                            <PencilIcon size={15} />
                          </IconButton>
                        )}
                        <IconButton
                          size="1"
                          variant="soft"
                          title={t('receipt.title')}
                          onClick={() => setReceipt(s)}
                        >
                          <ReceiptIcon size={15} />
                        </IconButton>
                      </Flex>
                    </td>
                  </tr>
                );
              })}
              {(list.data?.items.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={policy.hide902 ? 11 : 12} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
                    {t('common.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Box>
      </Card>

      <Pagination
        page={page}
        limit={limit}
        total={list.data?.total ?? 0}
        onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
        onLimitChange={(n) =>
          update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })
        }
      />

      <Receipt open={!!receipt} data={receipt} onClose={() => setReceipt(null)} />

      {/* Keyed on the row id so switching rows remounts the form with that
          sale's values instead of carrying the previous row's drafts over. */}
      {editing && (
        <SaleEditDialog
          key={editing.id}
          sale={editing}
          clients={clients}
          busy={updateSale.isPending}
          onClose={() => setEditing(null)}
          onSave={(patch) => updateSale.mutate({ id: editing.id, ...patch })}
        />
      )}
    </Box>
  );
}
