import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Select, Text, TextArea, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import NumberField from '@/components/NumberField';
import { WalletIcon, PlusIcon, TrashIcon } from '@/components/statIcons';
import { useAuthStore } from '@/store/auth';
import { toast, toastApiError } from '@/store/toast';
import DateRangePicker, {
  DateRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';

const CATS = ['utility', 'salary', 'maintenance', 'supplies', 'tax', 'kamomat', 'oshiqcha', 'other'] as const;
type Cat = typeof CATS[number];

interface Expense {
  id: string; spentAt: string; category: string; title: string;
  amount: number; authorName: string; note?: string;
}

interface ExpensesPage {
  items: Expense[];
  total: number;
  page: number;
  limit: number;
}

interface CategoryTotal { category: Cat; amount: number; count: number; }

export default function Expenses() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();

  const monthDefault = useMemo(() => presetRange('month'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || monthDefault.from),
    to: fromInputFormat(sp.get('to') || monthDefault.to),
  };
  const category = sp.get('category') || '';
  const shiftId = sp.get('shiftId') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [dlg, setDlg] = useState(false);
  const [confirm, setConfirm] = useState<Expense | null>(null);
  const [form, setForm] = useState<any>({ category: 'other', amount: 0 });

  // Shift dropdown source — fetched in the active date window so the operator
  // only picks from relevant shifts. Same pattern as Statistics page.
  const shiftList = useQuery<{ items: { id: string; openedAt: string; openedByName: string; status: string }[] }>({
    queryKey: ['expenses-shift-list', range],
    queryFn: () => api
      .get('/shifts', {
        params: {
          from: new Date(range.from).toISOString(),
          to: new Date(range.to).toISOString(),
          limit: 200,
        },
      })
      .then((r) => r.data),
  });

  const { data, isLoading } = useQuery<ExpensesPage>({
    queryKey: ['expenses', range, category, shiftId, page, limit],
    queryFn: () => api.get('/expenses', {
      params: {
        from: range.from,
        to: range.to,
        category: category || undefined,
        shiftId: shiftId || undefined,
        page,
        limit,
      },
    }).then((r) => r.data),
  });
  const list = data?.items ?? [];

  const catTotals = useQuery<CategoryTotal[]>({
    queryKey: ['expenses-cat-totals', range, shiftId],
    queryFn: () => api.get('/expenses/category-totals', {
      params: { from: range.from, to: range.to, shiftId: shiftId || undefined },
    }).then((r) => r.data),
  });

  const totalsByCat = new Map<Cat, CategoryTotal>((catTotals.data ?? []).map((r) => [r.category, r]));
  const grandTotal = (catTotals.data ?? []).reduce((s, r) => s + r.amount, 0);
  const grandCount = (catTotals.data ?? []).reduce((s, r) => s + r.count, 0);

  const createMut = useApiMutation<any, Expense>({
    mutationFn: (p) => api.post('/expenses', p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['expenses'], ['expenses-cat-totals']],
    onSuccess: () => { setDlg(false); setForm({ category: 'other', amount: 0 }); },
  });
  const deleteMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/expenses/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['expenses'], ['expenses-cat-totals']],
    onSuccess: () => setConfirm(null),
  });

  const submit = () => {
    if (!form.title) return toast.error(t('common.error'), t('common.enterTitle'));
    if (!form.amount || Number(form.amount) <= 0) return toast.error(t('common.error'), t('common.amountPositive'));
    createMut.mutate({ ...form, amount: Number(form.amount) });
  };

  /** POST the active filter + i18n labels and trigger a blob download. POST
   *  (not GET+href) so the workbook's column headers come back in the user's
   *  language without packing labels into the URL. */
  const handleExportXlsx = async () => {
    // Category column in the DB is an enum (`utility`, `salary`, ...); the
    // backend has no i18n so we hand it the translation map for every value.
    const categoryMap = Object.fromEntries(
      CATS.map((c) => [c, t(`expense.cat.${c}`)]),
    );
    try {
      const response = await api.post(
        '/expenses/export.xlsx',
        {
          from: range.from,
          to: range.to,
          category: category || undefined,
          shiftId: shiftId || undefined,
          labels: {
            sheet: t('export.sheetExpensesList'),
            date: t('export.date'),
            category: t('export.category'),
            title: t('export.title'),
            amount: t('export.amount'),
            author: t('export.author'),
            note: t('export.note'),
          },
          categoryMap,
        },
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
      a.download = `${t('export.fileNameExpenses')}-${range.from}_${range.to}${category ? `_${category}` : ''}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      // A failed export POST used to reject silently — no file, no toast. Surface it.
      toastApiError(e, t('common.error'));
    }
  };

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.expenses')}</Heading>
        {hasPerm('expenses.write') && <Button onClick={() => setDlg(true)}><PlusIcon /> {t('common.create')}</Button>}
      </Flex>
      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" wrap="wrap" align="center">
          <DateRangePicker
            value={range}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
          />
          <Box>
            <Text size="2">{t('common.category')}</Text>
            <Select.Root
              value={category || 'all'}
              onValueChange={(v) =>
                update({ category: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                {CATS.map((c) => (
                  <Select.Item key={c} value={c}>{t(`expense.cat.${c}`)}</Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </Box>
          <Box>
            <Text size="2">{t('menu.shifts')}</Text>
            <Select.Root
              value={shiftId || 'all'}
              onValueChange={(v) =>
                update({ shiftId: v === 'all' ? undefined : v, page: undefined })
              }
            >
              <Select.Trigger placeholder={t('common.all')} />
              <Select.Content>
                <Select.Item value="all">{t('common.all')}</Select.Item>
                {(shiftList.data?.items ?? []).map((s) => (
                  <Select.Item key={s.id} value={s.id}>
                    #{s.id} · {new Date(s.openedAt).toLocaleDateString()}{' '}
                    {new Date(s.openedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ·{' '}
                    {s.openedByName} ({s.status === 'open' ? t('common.open') : t('common.closed')})
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </Box>
          <Box ml="auto">
            <Button variant="soft" color="green" onClick={handleExportXlsx}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18M3 15h18M9 3v18M15 3v18" />
              </svg>
              Excel
            </Button>
          </Box>
        </Flex>
      </Card>

      <Flex gap="3" wrap="wrap" align="stretch" mb="5">
        <Card
          size="1"
          className="azs-clickable-card"
          style={{ minWidth: 140, cursor: 'pointer' }}
          onClick={() => update({ category: undefined, page: undefined })}
        >
          <Text size="2" color="gray">{t('common.total')}</Text>
          <Heading size="6" color="red">{grandTotal.toLocaleString()}</Heading>
          <Text size="2" color="gray">{grandCount} {t('common.items')}</Text>
        </Card>
        {CATS.map((c) => {
          const row = totalsByCat.get(c);
          if (!row || row.amount === 0) return null;
          const active = category === c;
          return (
            <Card
              key={c}
              size="1"
              className="azs-clickable-card"
              style={{ minWidth: 120, cursor: 'pointer' }}
              onClick={() => update({ category: active ? undefined : c, page: undefined })}
            >
              <Text size="1" color="gray">{t(`expense.cat.${c}`)}</Text>
              <Heading size="4">{row.amount.toLocaleString()}</Heading>
              <Text size="1" color="gray">{row.count} {t('common.items')}</Text>
            </Card>
          );
        })}
      </Flex>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead><tr>
              <th>{t('common.time')}</th><th>{t('common.title')}</th>
              <th className="text-right">{t('common.amount')}</th><th>{t('common.author')}</th>
              <th>{t('common.comment')}</th>
              <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
            </tr></thead>
            <tbody>
              {list.map((e) => (
                <tr key={e.id}>
                  <td>{new Date(e.spentAt).toLocaleString()}</td>
                  <td>{e.title}</td>
                  <td className="text-right text-mono">{Number(e.amount).toLocaleString()}</td>
                  <td>{e.authorName}</td>
                  <td style={{ fontSize: 12, color: 'var(--gray-10)', whiteSpace: 'pre-wrap' }}>{e.note ?? ''}</td>
                  <td style={{ textAlign: 'right' }}>
                    {hasPerm('expenses.delete') && (
                      <Button size="1" variant="soft" color="red" onClick={() => setConfirm(e)}><TrashIcon size={14} /></Button>
                    )}
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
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

      <Dialog.Root open={dlg} onOpenChange={(o) => { setDlg(o); if (!o) setForm({ category: 'other', amount: 0 }); }}>
        <Dialog.Content maxWidth="440px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('common.create')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-amber"><WalletIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('common.create')}</Text>
              <Text as="div" size="1" color="gray">{t('menu.expenses')}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.title')}</label>
              <TextField.Root size="3" value={form.title ?? ''}
                onChange={(e) => setForm({ ...form, title: e.target.value })} autoFocus />
            </div>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.category')}</label>
                <Select.Root
                  size="3"
                  value={form.category ?? 'other'}
                  onValueChange={(v) => setForm({ ...form, category: v })}
                >
                  <Select.Trigger />
                  <Select.Content>
                    {CATS.map((c) => (
                      <Select.Item key={c} value={c}>{t(`expense.cat.${c}`)}</Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.amount')}</label>
                <NumberField size="3" value={form.amount}
                  onChange={(amount) => setForm({ ...form, amount })} />
              </div>
            </Grid>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.comment')}</label>
              <TextArea
                size="3"
                value={form.note ?? ''}
                onChange={(e) => setForm({ ...form, note: e.target.value })}
                rows={3}
              />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={submit} size="2" disabled={createMut.isPending}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        title={t('common.deleteConfirm')}
        description={confirm ? `${confirm.title} (${Number(confirm.amount).toLocaleString()})` : undefined}
        destructive
        onConfirm={() => confirm && deleteMut.mutate(confirm.id)}
        onClose={() => setConfirm(null)}
      />
    </Box>
  );
}
