import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, IconButton, Select, Text, TextArea, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import NumberField from '@/components/NumberField';
import { PlusIcon, TrashIcon } from '@/components/statIcons';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import DateRangePicker, { DateRange, fromInputFormat, presetRange } from '@/components/DateRangePicker';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';

const TYPES = ['gas', 'stationery', 'spare_parts', 'other'] as const;
type ReqType = typeof TYPES[number];
const STATUSES = ['new', 'reviewed', 'approved', 'rejected', 'done'] as const;
type ReqStatus = typeof STATUSES[number];
const UNITS = ['liter', 'tonne', 'kg', 'dona', 'komplekt', 'quti', 'metr'] as const;
type ReqUnit = typeof UNITS[number];

interface ReqItem { name: string; qty: number; unitPrice: number; source?: string }
interface StationRequest {
  id: string; type: ReqType; priority: 'normal' | 'urgent'; title: string;
  quantityValue: number | null; quantityUnit: ReqUnit | null;
  items: ReqItem[] | null; totalAmount: number; note: string | null;
  authorName: string; status: ReqStatus; reviewedAt: string | null;
  reviewedByName: string | null; decisionNote: string | null; createdAt: string;
}
interface ReqPage { items: StationRequest[]; total: number; page: number; limit: number }

// Waiting is blue (not an error), red is kept for the one negative outcome.
const STATUS_COLOR: Record<ReqStatus, 'red' | 'blue' | 'green' | 'gray' | 'amber'> = {
  new: 'blue', reviewed: 'amber', approved: 'green', rejected: 'red', done: 'gray',
};

type FormState = {
  type: ReqType;
  priority: 'normal' | 'urgent';
  title: string;
  quantityValue: string;
  quantityUnit: ReqUnit;
  note: string;
  items: ReqItem[];
};

const emptyForm = (): FormState => ({
  type: 'gas', priority: 'normal', title: '', quantityValue: '', quantityUnit: 'liter', note: '',
  items: [{ name: '', qty: 1, unitPrice: 0 }],
});

export default function Requests() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();

  const monthDefault = useMemo(() => presetRange('month'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || monthDefault.from),
    to: fromInputFormat(sp.get('to') || monthDefault.to),
  };
  const type = sp.get('type') || '';
  const status = sp.get('status') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [dlg, setDlg] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<StationRequest | null>(null);
  const [sendConfirm, setSendConfirm] = useState(false);
  const [form, setForm] = useState<FormState>(emptyForm());

  const { data, isLoading } = useQuery<ReqPage>({
    queryKey: ['requests', range, type, status, page, limit],
    queryFn: () => api.get('/requests', {
      params: {
        from: range.from, to: range.to,
        type: type || undefined, status: status || undefined, page, limit,
      },
    }).then((r) => r.data),
    // The CEO's decision lands through the sync pull (~30 s); poll at the same
    // cadence as the sidebar badge so an open page shows it without a reload.
    refetchInterval: 30_000,
  });
  const list = data?.items ?? [];

  const itemsTotal = form.items.reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.unitPrice) || 0), 0);

  const buildPayload = () => {
    const base: any = { type: form.type, priority: form.priority, title: form.title.trim(), note: form.note || undefined };
    if (form.type === 'gas') {
      // The amount is optional (the operator may not know it). On an edit, null
      // clears one that was entered before.
      const q = Number(form.quantityValue);
      if (q > 0) {
        base.quantityValue = q;
        base.quantityUnit = form.quantityUnit;
      } else if (editId) {
        base.quantityValue = null;
      }
    } else if (form.type === 'stationery' || form.type === 'spare_parts') {
      base.items = form.items
        .filter((it) => it.name.trim())
        .map((it) => ({
          name: it.name.trim(), qty: Number(it.qty), unitPrice: Number(it.unitPrice),
          ...(form.type === 'spare_parts' && it.source?.trim() ? { source: it.source.trim() } : {}),
        }));
    }
    return base;
  };

  const createMut = useApiMutation<any, StationRequest>({
    mutationFn: (p) => api.post('/requests', p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['requests'], ['requests-pending-count']],
    onSuccess: () => { setDlg(false); setForm(emptyForm()); setEditId(null); },
  });
  const updateMut = useApiMutation<{ id: string; body: any }, StationRequest>({
    mutationFn: ({ id, body }) => api.patch(`/requests/${id}`, body).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['requests'], ['requests-pending-count']],
    onSuccess: () => { setDlg(false); setForm(emptyForm()); setEditId(null); },
  });
  const deleteMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/requests/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['requests'], ['requests-pending-count']],
    onSuccess: () => setConfirm(null),
  });

  const openCreate = () => { setEditId(null); setForm(emptyForm()); setDlg(true); };
  const openEdit = (r: StationRequest) => {
    setEditId(r.id);
    setForm({
      type: r.type,
      priority: r.priority,
      title: r.title,
      quantityValue: r.quantityValue != null ? String(r.quantityValue) : '',
      quantityUnit: r.quantityUnit ?? 'liter',
      note: r.note ?? '',
      items: r.items?.length ? r.items.map((it) => ({ ...it })) : [{ name: '', qty: 1, unitPrice: 0 }],
    });
    setDlg(true);
  };

  const submit = () => {
    // A gas request speaks for itself — its title is optional.
    if (form.type !== 'gas' && !form.title.trim()) return toast.error(t('common.error'), t('requests.titleRequired'));
    if ((form.type === 'stationery' || form.type === 'spare_parts') && !form.items.some((it) => it.name.trim())) {
      return toast.error(t('common.error'), t('requests.itemRequired'));
    }
    if (editId) {
      // `type` is immutable on edit (the select is disabled) and is NOT part of
      // the update DTO — sending it trips the backend's forbidNonWhitelisted
      // validation ("property type should not exist"). Strip it.
      const { type: _omit, ...editBody } = buildPayload();
      updateMut.mutate({ id: editId, body: editBody });
    } else {
      // A new request reaches the CEO at once (bell + Telegram) — ask first.
      setSendConfirm(true);
    }
  };

  const setItem = (i: number, patch: Partial<ReqItem>) =>
    setForm((f) => ({ ...f, items: f.items.map((it, idx) => (idx === i ? { ...it, ...patch } : it)) }));
  const addItem = () => setForm((f) => ({ ...f, items: [...f.items, { name: '', qty: 1, unitPrice: 0 }] }));
  const rmItem = (i: number) => setForm((f) => ({ ...f, items: f.items.filter((_, idx) => idx !== i) }));

  const amountLine = (r: StationRequest) => {
    if (r.type === 'gas') {
      if (r.quantityValue == null) return '—';
      return `${Number(r.quantityValue).toLocaleString()} ${t(`requests.unit.${r.quantityUnit ?? 'liter'}`)}`;
    }
    if (r.type === 'stationery' || r.type === 'spare_parts') {
      return `${Number(r.totalAmount).toLocaleString()} · ${r.items?.length ?? 0} ${t('common.items')}`;
    }
    return '—';
  };

  return (
    <Box>
      <Flex justify="between" mb="3" align="center">
        <Heading size="6">{t('menu.requests')}</Heading>
        {hasPerm('requests.write') && (
          <Button onClick={openCreate}><PlusIcon /> {t('requests.new')}</Button>
        )}
      </Flex>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" wrap="wrap" align="center">
          <DateRangePicker value={range} onChange={(r) => update({ from: r.from, to: r.to, page: undefined })} />
          <Box>
            <Text size="2">{t('requests.typeLabel')}</Text>
            <Select.Root value={type || 'all'} onValueChange={(v) => update({ type: v === 'all' ? undefined : v, page: undefined })}>
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                {TYPES.map((c) => <Select.Item key={c} value={c}>{t(`requests.type.${c}`)}</Select.Item>)}
              </Select.Content>
            </Select.Root>
          </Box>
          <Box>
            <Text size="2">{t('requests.status')}</Text>
            <Select.Root value={status || 'all'} onValueChange={(v) => update({ status: v === 'all' ? undefined : v, page: undefined })}>
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                {STATUSES.map((s) => <Select.Item key={s} value={s}>{t(`requests.st.${s}`)}</Select.Item>)}
              </Select.Content>
            </Select.Root>
          </Box>
        </Flex>
      </Card>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead><tr>
              <th>{t('common.time')}</th><th>{t('requests.typeLabel')}</th><th>{t('common.title')}</th>
              <th>{t('requests.amount')}</th><th>{t('common.author')}</th><th>{t('requests.status')}</th>
              <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
            </tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id} className={r.status === 'new' ? 'azs-req-new' : undefined}>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                  <td>
                    {t(`requests.type.${r.type}`)}
                    {r.priority === 'urgent' && <Badge color="red" ml="1" variant="soft">{t('requests.urgent')}</Badge>}
                  </td>
                  <td>
                    {r.title || (r.note ? null : '—')}
                    {r.note && <Text as="div" size="1" color="gray" style={{ whiteSpace: 'pre-wrap' }}>{r.note}</Text>}
                  </td>
                  <td className="text-mono">{amountLine(r)}</td>
                  <td>{r.authorName}</td>
                  <td>
                    <Badge color={STATUS_COLOR[r.status]} variant="soft">{t(`requests.st.${r.status}`)}</Badge>
                    {r.reviewedByName && (
                      <Text as="div" size="1" color="gray">{r.reviewedByName}</Text>
                    )}
                    {r.decisionNote && (
                      <Text as="div" size="1" style={{ color: 'var(--gray-11)', whiteSpace: 'pre-wrap' }}>“{r.decisionNote}”</Text>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {hasPerm('requests.write') && r.status === 'new' && (
                      <Button size="1" variant="soft" mr="1" onClick={() => openEdit(r)}>{t('common.edit')}</Button>
                    )}
                    {hasPerm('requests.delete') && r.status === 'new' && (
                      <Button size="1" variant="soft" color="red" onClick={() => setConfirm(r)}><TrashIcon size={14} /></Button>
                    )}
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
              )}
            </tbody>
          </table>
        )}
      </Card>

      <Pagination
        page={page} limit={limit} total={data?.total ?? 0}
        onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
        onLimitChange={(n) => update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })}
      />

      <Dialog.Root open={dlg} onOpenChange={(o) => { setDlg(o); if (!o) { setForm(emptyForm()); setEditId(null); } }}>
        <Dialog.Content maxWidth="640px">
          <Dialog.Title>{editId ? t('common.edit') : t('requests.new')}</Dialog.Title>

          <div className="azs-form-fields" style={{ marginTop: 12 }}>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('requests.typeLabel')}</label>
                <Select.Root
                  size="3"
                  value={form.type}
                  onValueChange={(v) => setForm((f) => ({ ...f, type: v as ReqType }))}
                  disabled={!!editId}
                >
                  <Select.Trigger />
                  <Select.Content>
                    {TYPES.map((c) => <Select.Item key={c} value={c}>{t(`requests.type.${c}`)}</Select.Item>)}
                  </Select.Content>
                </Select.Root>
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('requests.priority')}</label>
                <Select.Root size="3" value={form.priority} onValueChange={(v) => setForm((f) => ({ ...f, priority: v as 'normal' | 'urgent' }))}>
                  <Select.Trigger />
                  <Select.Content>
                    <Select.Item value="normal">{t('requests.pr.normal')}</Select.Item>
                    <Select.Item value="urgent">{t('requests.pr.urgent')}</Select.Item>
                  </Select.Content>
                </Select.Root>
              </div>
            </Grid>

            <div className="azs-form-field">
              <label className="azs-form-label">{form.type === 'gas' ? t('requests.titleOptional') : t('common.title')}</label>
              <TextField.Root size="3" value={form.title} placeholder={t('requests.titlePh')}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} autoFocus />
            </div>

            {form.type === 'gas' && (
              <Grid columns="2" gap="3">
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('requests.qty')}</label>
                  <NumberField value={form.quantityValue} onChange={(v) => setForm((f) => ({ ...f, quantityValue: String(v) }))} nonNegative />
                </div>
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('requests.unitLabel')}</label>
                  <Select.Root size="3" value={form.quantityUnit} onValueChange={(v) => setForm((f) => ({ ...f, quantityUnit: v as ReqUnit }))}>
                    <Select.Trigger />
                    <Select.Content>
                      {UNITS.map((u) => <Select.Item key={u} value={u}>{t(`requests.unit.${u}`)}</Select.Item>)}
                    </Select.Content>
                  </Select.Root>
                </div>
              </Grid>
            )}

            {(form.type === 'stationery' || form.type === 'spare_parts') && (
              <div className="azs-form-field">
                <Flex justify="between" align="center" mb="1">
                  <label className="azs-form-label" style={{ margin: 0 }}>{t('requests.items')}</label>
                  <Button size="1" variant="soft" onClick={addItem}><PlusIcon /> {t('requests.addItem')}</Button>
                </Flex>
                {/* Column headers so each field stays labelled even when filled. */}
                <Flex gap="2" align="center" px="1" mb="1" style={{ fontSize: 11, color: 'var(--gray-10)', fontWeight: 600 }}>
                  <span style={{ flex: '2 1 130px' }}>{t('requests.itemName')}</span>
                  <span style={{ flex: '1 1 60px' }}>{t('requests.itemQty')}</span>
                  <span style={{ flex: '1 1 90px' }}>{t('requests.itemPrice')}</span>
                  {form.type === 'spare_parts' && <span style={{ flex: '1 1 110px' }}>{t('requests.itemSource')}</span>}
                  <span style={{ flex: '1 1 90px', textAlign: 'right' }}>{t('requests.total')}</span>
                  <span style={{ width: 28 }} />
                </Flex>
                <Flex direction="column" gap="2">
                  {form.items.map((it, i) => (
                    <Flex key={i} gap="2" align="center" wrap="wrap">
                      <TextField.Root style={{ flex: '2 1 130px' }} placeholder={t('requests.itemName')} value={it.name}
                        onChange={(e) => setItem(i, { name: e.target.value })} />
                      <TextField.Root style={{ flex: '1 1 60px' }} type="number" placeholder={t('requests.itemQty')} value={String(it.qty)}
                        onChange={(e) => setItem(i, { qty: Number(e.target.value) })} />
                      <TextField.Root style={{ flex: '1 1 90px' }} type="number" placeholder={t('requests.itemPrice')} value={String(it.unitPrice)}
                        onChange={(e) => setItem(i, { unitPrice: Number(e.target.value) })} />
                      {form.type === 'spare_parts' && (
                        <TextField.Root style={{ flex: '1 1 110px' }} placeholder={t('requests.itemSource')} value={it.source ?? ''}
                          onChange={(e) => setItem(i, { source: e.target.value })} />
                      )}
                      <span style={{ flex: '1 1 90px', textAlign: 'right', fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>
                        {((Number(it.qty) || 0) * (Number(it.unitPrice) || 0)).toLocaleString()}
                      </span>
                      <IconButton size="1" variant="soft" color="red" onClick={() => rmItem(i)} disabled={form.items.length === 1}>
                        <TrashIcon size={13} />
                      </IconButton>
                    </Flex>
                  ))}
                </Flex>
                <Text as="div" size="2" mt="2" weight="bold">
                  {t('requests.total')}: {itemsTotal.toLocaleString()}
                </Text>
              </div>
            )}

            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.comment')}</label>
              <TextArea value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} />
            </div>
          </div>

          <Flex gap="3" mt="4" justify="end">
            <Dialog.Close><Button variant="soft" color="gray">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={submit} loading={createMut.isPending || updateMut.isPending}>{t('common.save')}</Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        title={t('requests.deleteTitle')}
        description={confirm ? confirm.title || t(`requests.type.${confirm.type}`) : ''}
        confirmText={t('common.delete')}
        destructive
        onConfirm={() => confirm && deleteMut.mutate(confirm.id)}
        onClose={() => setConfirm(null)}
      />

      <ConfirmDialog
        open={sendConfirm}
        title={t('requests.sendTitle')}
        description={t('requests.sendConfirm')}
        confirmText={t('requests.send')}
        onConfirm={() => createMut.mutate(buildPayload())}
        onClose={() => setSendConfirm(false)}
      />
    </Box>
  );
}
