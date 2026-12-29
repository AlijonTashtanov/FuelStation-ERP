import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Flex, Heading, Select, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import DateRangePicker, {
  DateRange,
  clampRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import ShiftDetailModal from '@/components/ShiftDetailModal';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';
import { useStationPolicy } from '@/hooks/useStationPolicy';
import { useAuthStore } from '@/store/auth';
import { useApiMutation } from '@/hooks/useApiMutation';
import { toast, toastApiError } from '@/store/toast';
import { isShiftStale, tankSnapLabel, type ShiftPriceSnap, type ShiftTankSnap } from '@/utils/shift';
import { fmtDateTime } from '@/utils/format';
import { AlertIcon, PlayIcon, PowerIcon } from '@/components/statIcons';

interface Shift {
  id: string; openedByName: string; openedAt: string;
  closedByName?: string|null; closedAt?: string|null;
  status: 'open'|'closing'|'closed';
  totalLiters: number; totalAmount: number; totalTransactions: number; totalExpenses: number;
  tankLitersAtOpen: number; tankLitersAtClose: number;
  pricePerLiterAtOpen: number; pricePerLiterAtClose: number;
  // Benzin ERP: per-tank levels / per-product prices. Null on a station with no
  // tanks / fuel types (and on old rows) — the single legacy values above apply.
  tanksAtOpen?: ShiftTankSnap[] | null; tanksAtClose?: ShiftTankSnap[] | null;
  pricesAtOpen?: ShiftPriceSnap[] | null; pricesAtClose?: ShiftPriceSnap[] | null;
}

/** One line per product / tank inside a table cell: a muted label, then the value. */
function SnapLines({ rows }: { rows: Array<{ key: string; label: string; value: string }> }) {
  return (
    <>
      {rows.map((r) => (
        <div key={r.key} style={{ whiteSpace: 'nowrap' }}>
          <span style={{ color: 'var(--gray-10)', marginRight: 6 }}>{r.label}</span>
          {r.value}
        </div>
      ))}
    </>
  );
}

const priceLines = (list: ShiftPriceSnap[]) =>
  list.map((p) => ({ key: p.fuelTypeSyncId || p.fuelCode, label: p.fuelCode, value: Number(p.pricePerLiter).toLocaleString() }));
const tankLines = (list: ShiftTankSnap[]) =>
  list.map((x) => ({ key: x.tankSyncId || String(x.number), label: tankSnapLabel(x), value: Number(x.liters).toFixed(2) }));

interface ShiftsPage {
  items: Shift[];
  total: number;
  page: number;
  limit: number;
}

export default function Shifts() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();
  const [selected, setSelected] = useState<string | null>(null);

  // Owner history window (station policy): clamp before the range becomes the
  // query key, so the request already respects the floor (the backend clamps too).
  const policy = useStationPolicy();
  const weekDefault = useMemo(() => presetRange('week'), []);
  const range: DateRange = clampRange(
    {
      from: fromInputFormat(sp.get('from') || weekDefault.from),
      to: fromInputFormat(sp.get('to') || weekDefault.to),
    },
    policy.historyFrom,
  );
  const status = sp.get('status') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const { data, isLoading } = useQuery<ShiftsPage>({
    queryKey: ['shifts-list', range, status, page, limit],
    queryFn: () =>
      api
        .get('/shifts', {
          params: {
            from: range.from,
            to: range.to,
            status: status || undefined,
            page,
            limit,
          },
        })
        .then((r) => r.data),
  });

  const shifts = data?.items ?? [];

  const openMut = useApiMutation<void, any>({
    mutationFn: () => api.post('/shifts/open').then((r) => r.data),
    successTitle: t('shifts.shiftOpened'),
    invalidate: [['shifts-list'], ['shifts', 'current'], ['shifts', 'today']],
    onSuccess: (res: any) => {
      // Columns whose 902 counter didn't answer at open — the shift still
      // opened; a background backfill keeps retrying. Warn the operator so
      // the column gets checked.
      const warn = res?.counterWarnings as number[] | undefined;
      if (warn?.length) {
        toast.error(
          t('shifts.counterWarnTitle'),
          t('shifts.counterWarnBody').replace('{cols}', warn.map((n) => `№${n}`).join(', ')),
        );
      }
    },
  });

  const { data: openShift } = useQuery<Shift | null>({
    queryKey: ['shifts', 'current'],
    queryFn: () => api.get('/shifts/current').then((r) => r.data),
    refetchInterval: 30_000,
  });

  const isStaleOpen = openShift ? isShiftStale(openShift.openedAt) : false;

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.shifts')}</Heading>
        {hasPerm('shifts.write') && !openShift && (
          <Button color="green" onClick={() => openMut.mutate()} disabled={openMut.isPending}>
            <PlayIcon /> {t('dashboard.openShift')}
          </Button>
        )}
      </Flex>

      {openShift ? (
        <div
          className={`azs-alert ${isStaleOpen ? 'azs-alert--danger' : 'azs-alert--success'}`}
          style={{ marginBottom: 12 }}
        >
          <span className="azs-alert__icon"><AlertIcon size={17} /></span>
          <div className="azs-alert__body">
            <div className="azs-alert__title">
              {isStaleOpen
                ? t('shifts.staleShiftAlert', {
                    by: openShift.openedByName,
                    at: new Date(openShift.openedAt).toLocaleString(),
                  })
                : t('shifts.openShiftBanner', {
                    by: openShift.openedByName,
                    at: new Date(openShift.openedAt).toLocaleString(),
                  })}
            </div>
          </div>
          {hasPerm('shifts.write') && (
            <Button
              color="red"
              variant={isStaleOpen ? 'solid' : 'soft'}
              style={{ flexShrink: 0, alignSelf: 'center' }}
              onClick={async () => {
                try {
                  const pre = await api
                    .get(`/shifts/${openShift.id}/close-precheck`)
                    .then((r) => r.data);
                  if (!pre.ok) {
                    toast.error(
                      t('shifts.fillingActive', {
                        ids: (pre.fillingColumnIds ?? []).join(', '),
                      }),
                      t('dashboard.fillingActiveAlert'),
                    );
                    return;
                  }
                  setSelected(openShift.id);
                } catch (e: any) {
                  toastApiError(e, t('common.error'));
                }
              }}
            >
              <PowerIcon /> {t('shifts.closeShift')}
            </Button>
          )}
        </div>
      ) : (
        <div className="azs-alert azs-alert--warn" style={{ marginBottom: 12 }}>
          <span className="azs-alert__icon"><AlertIcon size={17} /></span>
          <div className="azs-alert__body">
            <div className="azs-alert__title">{t('dashboard.noOpenShift')}</div>
          </div>
        </div>
      )}

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            min={policy.historyFrom}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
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
                <Select.Item value="open">{t('common.active')}</Select.Item>
                <Select.Item value="closed">{t('common.inactive')}</Select.Item>
              </Select.Content>
            </Select.Root>
          </Box>
        </Flex>
      </Card>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <div style={{ overflowX: 'auto' }}>
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('shifts.openedBy')}</th><th>{t('shifts.openedAt')}</th>
                <th>{t('shifts.closedAt')}</th><th>{t('common.status')}</th>
                <th className="text-right">{t('common.liters')}</th>
                <th className="text-right">{t('common.amount')}</th>
                <th className="text-right">{t('common.transactions')}</th>
                <th className="text-right">{t('common.expenses')}</th>
                <th className="text-right">{t('shifts.priceAtOpen')}</th>
                <th className="text-right">{t('shifts.priceAtClose')}</th>
                <th className="text-right">{t('shifts.tankAtOpen')}</th>
                <th className="text-right">{t('shifts.tankAtClose')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {shifts.map((s) => (
                <tr key={s.id}>
                  <td>{s.openedByName}</td>
                  <td>{fmtDateTime(s.openedAt)}</td>
                  <td>{fmtDateTime(s.closedAt)}</td>
                  <td><Badge color={s.status === 'open' ? 'green' : 'gray'}>{t(`shifts.st.${s.status}`, { defaultValue: s.status })}</Badge></td>
                  <td className="text-right text-mono">{Number(s.totalLiters).toFixed(2)}</td>
                  <td className="text-right text-mono">{Number(s.totalAmount).toLocaleString()}</td>
                  <td className="text-right text-mono">{s.totalTransactions}</td>
                  <td className="text-right text-mono" style={{ color: 'var(--red-11)' }}>
                    {Number(s.totalExpenses).toLocaleString()}
                  </td>
                  <td className="text-right text-mono">
                    {s.pricesAtOpen?.length
                      ? <SnapLines rows={priceLines(s.pricesAtOpen)} />
                      : Number(s.pricePerLiterAtOpen).toLocaleString()}
                  </td>
                  <td className="text-right text-mono">
                    {s.status !== 'closed'
                      ? '—'
                      : s.pricesAtClose?.length
                        ? <SnapLines rows={priceLines(s.pricesAtClose)} />
                        : Number(s.pricePerLiterAtClose).toLocaleString()}
                  </td>
                  <td className="text-right text-mono">
                    {s.tanksAtOpen?.length
                      ? <SnapLines rows={tankLines(s.tanksAtOpen)} />
                      : Number(s.tankLitersAtOpen).toFixed(2)}
                  </td>
                  <td className="text-right text-mono">
                    {s.status !== 'closed'
                      ? '—'
                      : s.tanksAtClose?.length
                        ? <SnapLines rows={tankLines(s.tanksAtClose)} />
                        : Number(s.tankLitersAtClose).toFixed(2)}
                  </td>
                  {/* stays in view when the wide table scrolls sideways */}
                  <td style={{ position: 'sticky', right: 0, background: 'var(--color-panel-solid)' }}>
                    <Button size="1" variant="soft" onClick={() => setSelected(s.id)}>
                      {t('common.details')}
                    </Button>
                  </td>
                </tr>
              ))}
              {shifts.length === 0 && (
                <tr><td colSpan={13} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
              )}
            </tbody>
          </table>
          </div>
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

      {selected && (
        <ShiftDetailModal shiftId={selected} onClose={() => setSelected(null)} />
      )}
    </Box>
  );
}
