import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Select, Text, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import NumberField from '@/components/NumberField';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import { SearchSelect } from '@/components/SearchSelect';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';
import { DocIcon, ClockIcon, PlusIcon, PencilIcon, TrashIcon } from '@/components/statIcons';

interface Contract {
  id: string; number: string; clientId: string; clientName: string;
  validFrom: string; validTo: string; status: 'draft' | 'active' | 'expired' | 'terminated';
  agreedPricePerLiter?: number | null; creditLimit: number; terms?: string | null;
}

interface ContractsPage {
  items: Contract[];
  total: number;
  page: number;
  limit: number;
}

export default function Contracts() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();

  const filterStatus = sp.get('status') || '';
  const filterClientId = sp.get('clientId') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [dlg, setDlg] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<any>({ status: 'active', creditLimit: 0 });
  const [clientId, setClientId] = useState('');
  const [confirm, setConfirm] = useState<Contract | null>(null);

  const { data: clients = { items: [] } } = useQuery<{ items: { id: string; name: string }[] }>({
    queryKey: ['clients'],
    queryFn: () => api.get('/clients?limit=500').then((r) => r.data),
  });
  const { data, isLoading } = useQuery<ContractsPage>({
    queryKey: ['contracts', filterStatus, filterClientId, page, limit],
    queryFn: () =>
      api
        .get('/contracts', {
          params: {
            status: filterStatus || undefined,
            clientId: filterClientId || undefined,
            page,
            limit,
          },
        })
        .then((r) => r.data),
  });
  const list = data?.items ?? [];
  const { data: upcoming = [] } = useQuery<Contract[]>({
    queryKey: ['contracts-upcoming'],
    queryFn: () => api.get('/contracts/upcoming?days=30').then((r) => r.data),
  });

  const createMut = useApiMutation<any, Contract>({
    mutationFn: (p) => api.post('/contracts', p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['contracts'], ['contracts-upcoming']],
    onSuccess: () => { setDlg(false); },
  });
  const updateMut = useApiMutation<{ id: string; payload: any }, Contract>({
    mutationFn: ({ id, payload }) => api.patch(`/contracts/${id}`, payload).then((r) => r.data),
    successTitle: t('common.updated'),
    invalidate: [['contracts'], ['contracts-upcoming']],
    onSuccess: () => { setDlg(false); },
  });
  const deleteMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/contracts/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['contracts'], ['contracts-upcoming']],
    onSuccess: () => setConfirm(null),
  });

  const open = (c?: Contract) => {
    setEditId(c?.id ?? null);
    setForm(c ? { ...c } : { status: 'active', creditLimit: 0 });
    setClientId(c?.clientId ?? '');
    setDlg(true);
  };

  const save = () => {
    if (!editId && (!form.number || !clientId || !form.validFrom || !form.validTo)) {
      return toast.error(t('common.error'), t('common.fillAllFields'));
    }
    if (editId) {
      updateMut.mutate({
        id: editId,
        payload: {
          number: form.number,
          validFrom: form.validFrom,
          validTo: form.validTo,
          status: form.status,
          creditLimit: Number(form.creditLimit) || 0,
          agreedPricePerLiter: form.agreedPricePerLiter ? Number(form.agreedPricePerLiter) : undefined,
          terms: form.terms,
        },
      });
    } else {
      createMut.mutate({
        number: form.number,
        clientId,
        validFrom: form.validFrom,
        validTo: form.validTo,
        status: form.status,
        creditLimit: Number(form.creditLimit) || 0,
        agreedPricePerLiter: form.agreedPricePerLiter ? Number(form.agreedPricePerLiter) : undefined,
        terms: form.terms,
      });
    }
  };

  const STATUS_COLOR: Record<string, any> = {
    active: 'green', expired: 'red', terminated: 'red', draft: 'gray',
  };

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.contracts')}</Heading>
        {hasPerm('contracts.write') && (
          <Button onClick={() => open()}><PlusIcon /> {t('common.create')}</Button>
        )}
      </Flex>

      {upcoming.length > 0 && (
        <div className="azs-alert azs-alert--warn" style={{ marginBottom: 12 }}>
          <span className="azs-alert__icon"><ClockIcon size={17} /></span>
          <div className="azs-alert__body">
            <div className="azs-alert__title">
              {t('common.upcoming_contracts')} ({upcoming.length})
            </div>
            <div className="azs-alert__text">
              {upcoming.map((c) => (
                <div key={c.id}>№{c.number} — {c.clientName} ({c.validTo})</div>
              ))}
            </div>
          </div>
        </div>
      )}

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" wrap="wrap" align="center">
          <Box>
            <Text size="2">{t('common.status')}</Text>
            <Select.Root
              value={filterStatus || 'all'}
              onValueChange={(v) =>
                update({ status: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                <Select.Item value="draft">{t('contracts.status.draft')}</Select.Item>
                <Select.Item value="active">{t('contracts.status.active')}</Select.Item>
                <Select.Item value="expired">{t('contracts.status.expired')}</Select.Item>
                <Select.Item value="terminated">{t('contracts.status.terminated')}</Select.Item>
              </Select.Content>
            </Select.Root>
          </Box>
          <SearchSelect
            options={clients.items.map((c) => ({ value: c.id, label: c.name }))}
            value={filterClientId}
            onChange={(v) => update({ clientId: v || undefined, page: undefined })}
            placeholder={t('common.client')}
            searchPlaceholder={t('common.search_client')}
            width={220}
          />
        </Flex>
      </Card>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead>
              <tr>
                <th>№</th>
                <th>{t('common.clients')}</th>
                <th>{t('common.valid_from')}</th>
                <th>{t('common.valid_to')}</th>
                <th>{t('common.status')}</th>
                <th className="text-right">{t('common.credit_limit')}</th>
                <th className="text-right">{t('common.price_per_liter')}</th>
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id}>
                  <td className="text-mono">{c.number}</td>
                  <td>{c.clientName}</td>
                  <td>{c.validFrom}</td>
                  <td>{c.validTo}</td>
                  <td><Badge color={STATUS_COLOR[c.status] ?? 'gray'}>{t(`contracts.status.${c.status}`, { defaultValue: c.status })}</Badge></td>
                  <td className="text-right text-mono">{Number(c.creditLimit).toLocaleString()}</td>
                  <td className="text-right text-mono">
                    {c.agreedPricePerLiter ? Number(c.agreedPricePerLiter).toLocaleString() : '—'}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <Flex gap="2" justify="end">
                      {hasPerm('contracts.write') && (
                        <Button size="1" variant="soft" onClick={() => open(c)}><PencilIcon size={14} /></Button>
                      )}
                      {hasPerm('contracts.delete') && (
                        <Button size="1" variant="soft" color="red" onClick={() => setConfirm(c)}><TrashIcon size={14} /></Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
                    {t('common.empty')}
                  </td>
                </tr>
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

      <Dialog.Root open={dlg} onOpenChange={(o) => { setDlg(o); if (!o) { setClientId(''); } }}>
        <Dialog.Content maxWidth="500px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {editId ? t('common.edit') : t('common.create')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-violet"><DocIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">
                {editId ? t('common.edit') : t('common.create')}
              </Text>
              <Text as="div" size="1" color="gray">
                {editId && form.number ? `№${form.number}` : t('menu.contracts')}
              </Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <Grid columns={editId ? '1' : '2'} gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">№</label>
                <TextField.Root
                  size="3"
                  value={form.number ?? ''}
                  onChange={(e) => setForm({ ...form, number: e.target.value })}
                />
              </div>
              {!editId && (
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('common.clients')}</label>
                  <SearchSelect
                    options={clients.items.map((c) => ({ value: c.id, label: c.name }))}
                    value={clientId}
                    onChange={setClientId}
                    placeholder={t('common.select_client')}
                    searchPlaceholder={t('common.search_client')}
                  />
                </div>
              )}
            </Grid>

            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.valid_from')}</label>
                <TextField.Root
                  size="3"
                  type="date"
                  value={form.validFrom ?? ''}
                  onChange={(e) => setForm({ ...form, validFrom: e.target.value })}
                />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.valid_to')}</label>
                <TextField.Root
                  size="3"
                  type="date"
                  value={form.validTo ?? ''}
                  onChange={(e) => setForm({ ...form, validTo: e.target.value })}
                />
              </div>
            </Grid>

            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.status')}</label>
              <Select.Root
                size="3"
                value={form.status ?? 'active'}
                onValueChange={(v) => setForm({ ...form, status: v })}
              >
                <Select.Trigger />
                <Select.Content>
                  <Select.Item value="draft">{t('contracts.status.draft')}</Select.Item>
                  <Select.Item value="active">{t('contracts.status.active')}</Select.Item>
                  <Select.Item value="expired">{t('contracts.status.expired')}</Select.Item>
                  <Select.Item value="terminated">{t('contracts.status.terminated')}</Select.Item>
                </Select.Content>
              </Select.Root>
            </div>

            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.credit_limit')}</label>
                <NumberField
                  size="3"
                  value={form.creditLimit}
                  onChange={(creditLimit) => setForm({ ...form, creditLimit })}
                />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.price_per_liter')}</label>
                <NumberField
                  size="3"
                  value={form.agreedPricePerLiter}
                  onChange={(agreedPricePerLiter) => setForm({ ...form, agreedPricePerLiter })}
                />
              </div>
            </Grid>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close>
              <Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button>
            </Dialog.Close>
            <Button onClick={save} size="2" disabled={createMut.isPending || updateMut.isPending}>
              {(createMut.isPending || updateMut.isPending) ? '…' : t('common.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        title={t('common.deleteConfirm')}
        description={confirm ? `№${confirm.number} — ${confirm.clientName}` : undefined}
        destructive
        onConfirm={() => confirm && deleteMut.mutate(confirm.id)}
        onClose={() => setConfirm(null)}
      />
    </Box>
  );
}
