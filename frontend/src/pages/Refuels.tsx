import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Select, Text, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import NumberField from '@/components/NumberField';
import { SearchSelect } from '@/components/SearchSelect';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import DateRangePicker, {
  DateRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import { useUrlState } from '@/hooks/useUrlState';
import StatCard from '@/components/StatCard';
import { DropletIcon, PlusIcon, CheckIcon, MoneyIcon, AlertIcon } from '@/components/statIcons';


interface Refuel {
  id: string; clientId: string; clientName: string; vehiclePlate: string;
  filledAt: string; liters: number; amount: number;
  paymentStatus: 'paid' | 'debt';
  /** Settlement tender ('mixed' for splits); null while owed / legacy rows. */
  paymentMethod?: string | null;
  recordedByName: string;
  /** Set when this refuel originated from a column-driven sale (the dashboard
   *  Filling Order popup), null for manually-added entries. */
  saleId?: string | null;
  /** Benzin ERP: the product refuelled ("AI-92"); null on the legacy path. */
  fuelCode?: string | null;
}

interface Client { id: string; name: string }

/** A tank a manual refuel can be taken from (GET /refuels/tanks). */
interface TankOption {
  id: string; number: number; name: string;
  fuelCode: string; fuelName: string | null; pricePerLiter: number; liters: number;
}

interface RefuelsPage {
  items: Refuel[];
  total: number;
  page: number;
  limit: number;
}

export default function Refuels() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();

  const clientId = sp.get('clientId') || '';
  const status = sp.get('status') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();
  const monthDefault = useMemo(() => presetRange('month'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || monthDefault.from),
    to: fromInputFormat(sp.get('to') || monthDefault.to),
  };

  const [dlg, setDlg] = useState(false);
  const [form, setForm] = useState<any>({ paymentStatus: 'debt' });

  const { data: clients = { items: [] } } = useQuery<{ items: Client[] }>({
    queryKey: ['clients'], queryFn: () => api.get('/clients?limit=500').then((r) => r.data),
  });
  const { data, isLoading } = useQuery<RefuelsPage>({
    queryKey: ['refuels', clientId, status, range, page, limit],
    queryFn: () => api.get('/refuels', {
      params: {
        clientId: clientId || undefined,
        status: status || undefined,
        from: range.from,
        to: range.to,
        page,
        limit,
      },
    }).then((r) => r.data),
  });
  const list = data?.items ?? [];

  // KPI aggregates over the SAME filter set as the table (date range + client +
  // status) — totals for the whole filtered window, not just the current page.
  const totals = useQuery<{ liters: number; amount: number; paidAmount: number; debtAmount: number; count: number }>({
    // Prefixed under ['refuels'] so every existing invalidate([['refuels']]) —
    // create, mark-paid, sale edits — refreshes the KPI row too.
    queryKey: ['refuels', 'totals', clientId, status, range],
    queryFn: () => api.get('/refuels/totals', {
      params: {
        clientId: clientId || undefined,
        status: status || undefined,
        from: range.from,
        to: range.to,
      },
    }).then((r) => r.data),
  });

  const { data: vehicles = [] } = useQuery<{ id: string; plate: string; model?: string; driverName?: string }[]>({
    queryKey: ['client-vehicles-v2', form.clientId],
    queryFn: () => api.get(`/clients/${form.clientId}/vehicles`).then((r) => r.data),
    enabled: !!form.clientId,
  });

  // Benzin ERP: tanks the fuel can be taken from. Empty on a station still on
  // the legacy single tank — the picker is then hidden and nothing is sent.
  const { data: tankOptions = [] } = useQuery<TankOption[]>({
    queryKey: ['refuels', 'tanks'],
    queryFn: () => api.get('/refuels/tanks').then((r) => r.data),
    enabled: dlg,
  });
  const pickedTank = tankOptions.find((x) => String(x.id) === String(form.tankId));

  const createMut = useApiMutation<any, Refuel>({
    mutationFn: (p) => api.post('/refuels', p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['refuels'], ['clients'], ['clients-stats']],
    onSuccess: () => { setDlg(false); setForm({ paymentStatus: 'debt' }); },
  });
  const markPaidMut = useApiMutation<{ id: string; method: string }, any>({
    mutationFn: ({ id, method }) => api.post(`/refuels/${id}/mark-paid`, { method }).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['refuels'], ['clients'], ['clients-stats']],
  });
  const [markPaidId, setMarkPaidId] = useState<string | null>(null);
  // Settlement tender for the mark-paid confirm.
  const [markPaidMethod, setMarkPaidMethod] = useState('cash');
  const submit = () => {
    if (!form.clientId) return toast.error(t('common.error'), t('common.selectClient'));
    if (!form.vehiclePlate) return toast.error(t('common.error'), t('common.plateRequired'));
    if (tankOptions.length > 0 && !form.tankId) return toast.error(t('common.error'), t('errors.refuel_tank_required'));
    if ((!form.liters || form.liters <= 0) && (!form.amount || form.amount <= 0)) {
      return toast.error(t('common.error'), t('common.enterAmountOrLiters'));
    }
    createMut.mutate({
      clientId: form.clientId,
      vehiclePlate: form.vehiclePlate,
      tankId: form.tankId || undefined,
      liters: form.liters || undefined,
      amount: form.amount || undefined,
      paymentStatus: form.paymentStatus,
      method: form.paymentStatus === 'paid' ? (form.method || 'cash') : undefined,
      note: form.note || undefined,
    });
  };

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.refuels')}</Heading>
        {hasPerm('refuels.write') && <Button onClick={() => setDlg(true)}><PlusIcon /> {t('common.add')}</Button>}
      </Flex>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
          />
          <SearchSelect
            options={clients.items.map((c) => ({ value: c.id, label: c.name }))}
            value={clientId}
            onChange={(v) => update({ clientId: v || undefined, page: undefined })}
            placeholder={t('common.client')}
            searchPlaceholder={t('common.search_client')}
            width={220}
          />
          <Box>
            <Text size="2">{t('common.status')}</Text>
            <Select.Root
              value={status || 'all'}
              onValueChange={(v) =>
                update({ status: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                <Select.Item value="paid">{t('common.paid')}</Select.Item>
                <Select.Item value="debt">{t('common.debt')}</Select.Item>
              </Select.Content>
            </Select.Root>
          </Box>
        </Flex>
      </Card>

      <div className="azs-kpi-row" style={{ marginBottom: 12 }}>
        <StatCard
          label={`${t('common.total')} ${t('common.liters')}`}
          value={Number(totals.data?.liters ?? 0)}
          format={(n) => n.toFixed(2)}
          accent="#3b82f6"
          icon={<DropletIcon />}
        />
        <StatCard
          label={t('common.charged')}
          value={Number(totals.data?.amount ?? 0)}
          accent="#8b5cf6"
          icon={<MoneyIcon />}
        />
        <StatCard
          label={t('common.paid')}
          value={Number(totals.data?.paidAmount ?? 0)}
          accent="#10b981"
          icon={<CheckIcon />}
        />
        <StatCard
          label={t('common.debt')}
          value={Number(totals.data?.debtAmount ?? 0)}
          accent="#f43f5e"
          valueColor="var(--red-11)"
          icon={<AlertIcon />}
        />
      </div>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead><tr>
              <th>{t('common.date')}</th>
              <th>{t('common.source')}</th>
              <th>{t('common.client')}</th><th>{t('common.vehicle_plate')}</th>
              <th>{t('fuel.fuelType')}</th>
              <th className="text-right">{t('common.liters')}</th>
              <th className="text-right">{t('common.amount')}</th>
              <th>{t('common.status')}</th>
              <th>{t('common.method')}</th>
              <th>{t('common.recorded_by')}</th>
              <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
            </tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id}>
                  <td>{new Date(r.filledAt).toLocaleString()}</td>
                  <td>
                    {r.saleId ? (
                      <Badge color="blue" variant="soft"><DropletIcon size={13} /> {t('common.source_pump')}</Badge>
                    ) : (
                      <Badge color="gray" variant="soft">{t('common.source_manual')}</Badge>
                    )}
                  </td>
                  <td>{r.clientName}</td>
                  <td className="text-mono">{r.vehiclePlate ?? '—'}</td>
                  <td>{r.fuelCode ? <Badge color="green">{r.fuelCode}</Badge> : '—'}</td>
                  <td className="text-right text-mono">{Number(r.liters).toFixed(2)}</td>
                  <td className="text-right text-mono">{Number(r.amount).toLocaleString()}</td>
                  <td><Badge color={r.paymentStatus === 'paid' ? 'green' : 'red'}>{t(`common.${r.paymentStatus}`)}</Badge></td>
                  <td>{r.paymentMethod ? t(`common.${r.paymentMethod}`) : '—'}</td>
                  <td>{r.recordedByName}</td>
                  <td style={{ textAlign: 'right' }}>
                    {r.paymentStatus === 'debt' && hasPerm('admin') && (
                      <Button size="1" color="green" variant="soft"
                        onClick={() => setMarkPaidId(r.id)}>
                        <CheckIcon size={14} /> {t('common.mark_paid')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr><td colSpan={11} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
              )}
            </tbody>
          </table>
        )}
      </Card>

      <Pagination
        page={page}
        limit={limit}
        total={data?.total ?? 0}
        onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
        onLimitChange={(n) =>
          update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })
        }
      />

      <Dialog.Root open={dlg} onOpenChange={(o) => { setDlg(o); if (!o) setForm({ paymentStatus: 'debt' }); }}>
        <Dialog.Content maxWidth="500px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('common.add')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-blue"><DropletIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('menu.refuels')}</Text>
              <Text as="div" size="1" color="gray">{t('common.add')}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.client')}</label>
              <SearchSelect
                options={clients.items.map((c) => ({ value: c.id, label: c.name }))}
                value={form.clientId ?? ''}
                onChange={(v) => setForm({ ...form, clientId: v, vehiclePlate: '' })}
                placeholder={t('common.select_client')}
                searchPlaceholder={t('common.search_client')}
              />
            </div>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.vehicle_plate')}</label>
              {vehicles.length > 0 ? (
                <SearchSelect
                  options={vehicles.map((v) => ({
                    value: v.plate,
                    label: v.model ? `${v.plate} — ${v.model}` : v.plate,
                  }))}
                  value={form.vehiclePlate ?? ''}
                  onChange={(v) => setForm({ ...form, vehiclePlate: v })}
                  placeholder={t('common.select_plate')}
                  searchPlaceholder={t('common.search_plate')}
                  disabled={!form.clientId}
                />
              ) : (
                <TextField.Root
                  size="3"
                  value={form.vehiclePlate ?? ''}
                  placeholder={
                    form.clientId
                      ? t('common.type_plate')
                      : t('common.select_client_first')
                  }
                  onChange={(e) =>
                    setForm({ ...form, vehiclePlate: e.target.value.toUpperCase() })
                  }
                />
              )}
            </div>
            {tankOptions.length > 0 && (
              <div className="azs-form-field">
                <label className="azs-form-label">
                  {t('fuel.tank')}
                  {pickedTank && (
                    <span style={{ color: 'var(--gray-10)', fontWeight: 400 }}>
                      {' '}· {Number(pickedTank.pricePerLiter).toLocaleString()} {t('common.currencyUnit')} / L
                    </span>
                  )}
                </label>
                <Select.Root size="3" value={form.tankId ? String(form.tankId) : undefined} onValueChange={(v) => setForm({ ...form, tankId: v })}>
                  <Select.Trigger placeholder={t('fuel.selectTank')} />
                  <Select.Content>
                    {tankOptions.map((x) => (
                      <Select.Item key={x.id} value={String(x.id)}>
                        №{x.number} — {x.name} · {x.fuelCode}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </div>
            )}
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.liters')}</label>
                <NumberField size="3" step="0.01" value={form.liters}
                  onChange={(liters) => setForm({ ...form, liters })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.amount')}</label>
                <NumberField size="3" value={form.amount}
                  onChange={(amount) => setForm({ ...form, amount })} />
              </div>
            </Grid>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.status')}</label>
                <Select.Root size="3" value={form.paymentStatus} onValueChange={(v) => setForm({ ...form, paymentStatus: v })}>
                  <Select.Trigger />
                  <Select.Content>
                    <Select.Item value="paid">{t('common.paid')}</Select.Item>
                    <Select.Item value="debt">{t('common.debt')}</Select.Item>
                  </Select.Content>
                </Select.Root>
              </div>
              {form.paymentStatus === 'paid' && (
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('common.method')}</label>
                  <Select.Root size="3" value={form.method ?? 'cash'} onValueChange={(v) => setForm({ ...form, method: v })}>
                    <Select.Trigger />
                    <Select.Content>
                      <Select.Item value="cash">{t('common.cash')}</Select.Item>
                      <Select.Item value="card">{t('common.card')}</Select.Item>
                      <Select.Item value="click">{t('common.click')}</Select.Item>
                      <Select.Item value="payme">{t('common.payme')}</Select.Item>
                      <Select.Item value="oson">{t('common.oson')}</Select.Item>
                      <Select.Item value="humo">{t('common.humo')}</Select.Item>
                      <Select.Item value="transfer">{t('common.transfer')}</Select.Item>
                    </Select.Content>
                  </Select.Root>
                </div>
              )}
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.comment')}</label>
                <TextField.Root size="3" value={form.note ?? ''} onChange={(e) => setForm({ ...form, note: e.target.value })} />
              </div>
            </Grid>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={submit} size="2" disabled={createMut.isPending}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
      <ConfirmDialog
        open={!!markPaidId}
        title={t('common.pay_confirm')}
        description={t('common.pay_confirm_desc')}
        onConfirm={() => {
          if (markPaidId) markPaidMut.mutate({ id: markPaidId, method: markPaidMethod });
          setMarkPaidId(null);
        }}
        onClose={() => setMarkPaidId(null)}
      >
        <div className="azs-form-field">
          <label className="azs-form-label">{t('common.method')}</label>
          <Select.Root size="2" value={markPaidMethod} onValueChange={setMarkPaidMethod}>
            <Select.Trigger />
            <Select.Content>
              <Select.Item value="cash">{t('common.cash')}</Select.Item>
              <Select.Item value="card">{t('common.card')}</Select.Item>
              <Select.Item value="click">{t('common.click')}</Select.Item>
              <Select.Item value="payme">{t('common.payme')}</Select.Item>
              <Select.Item value="oson">{t('common.oson')}</Select.Item>
              <Select.Item value="humo">{t('common.humo')}</Select.Item>
              <Select.Item value="transfer">{t('common.transfer')}</Select.Item>
            </Select.Content>
          </Select.Root>
        </div>
      </ConfirmDialog>
    </Box>
  );
}
