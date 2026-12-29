import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Flex, Heading, Text } from '@radix-ui/themes';
import { SearchSelect } from '@/components/SearchSelect';
import { LogInIcon, LogOutIcon, PauseIcon, PlayIcon } from '@/components/statIcons';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import { toast } from '@/store/toast';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';
import DateRangePicker, {
  DateRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';

interface User {
  id: string;
  fullName: string;
}
interface AttRecord {
  id: string;
  userId: string;
  userName: string;
  kind: 'check_in' | 'check_out' | 'break_start' | 'break_end';
  at: string;
  recordedByName: string;
}

const KIND_COLOR: Record<string, any> = {
  check_in: 'green',
  check_out: 'red',
  break_start: 'amber',
  break_end: 'blue',
};

export default function Attendance() {
  const { t } = useTranslation();
  const { sp, update } = useUrlState();

  const userId = sp.get('userId') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const dayDefault = useMemo(() => presetRange('day'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || dayDefault.from),
    to: fromInputFormat(sp.get('to') || dayDefault.to),
  };

  const { data: users } = useQuery<{ items: User[] }>({
    queryKey: ['users'],
    queryFn: () => api.get('/users?limit=200').then((r) => r.data),
  });

  const { data: attData } = useQuery<{
    items: AttRecord[];
    total: number;
    page: number;
    limit: number;
  }>({
    queryKey: ['attendance', userId, range, page, limit],
    queryFn: () =>
      api
        .get('/attendance', {
          params: {
            userId: userId || undefined,
            from: range.from,
            to: range.to,
            page,
            limit,
          },
        })
        .then((r) => r.data),
    refetchInterval: 10_000,
  });

  const records = attData?.items ?? [];
  // records dan har xodimning oxirgi holati
  const lastKindByUser = new Map<string, AttRecord>();
  for (const r of records) {
    const prev = lastKindByUser.get(r.userId);
    if (!prev || new Date(r.at) > new Date(prev.at)) {
      lastKindByUser.set(r.userId, r);
    }
  }

  const [reportYear, setReportYear] = useState(new Date().getFullYear());
  const [reportMonth, setReportMonth] = useState(new Date().getMonth() + 1);

  const prevMonth = () => {
    if (reportMonth === 1) {
      setReportYear(reportYear - 1);
      setReportMonth(12);
    } else setReportMonth(reportMonth - 1);
  };
  const nextMonth = () => {
    const now = new Date();
    if (reportYear === now.getFullYear() && reportMonth === now.getMonth() + 1) return;
    if (reportMonth === 12) {
      setReportYear(reportYear + 1);
      setReportMonth(1);
    } else setReportMonth(reportMonth + 1);
  };

  const isCurrentMonth =
    reportYear === new Date().getFullYear() && reportMonth === new Date().getMonth() + 1;

  const recordMut = useApiMutation<{ userId: string; kind: AttRecord['kind'] }, AttRecord>({
    mutationFn: (p) => api.post('/attendance/record', p).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['attendance'], ['attendance-report']],
  });

  const record = (kind: AttRecord['kind']) => {
    if (!userId) {
      toast.error(t('common.error'), t('common.selectEmployee'));
      return;
    }
    recordMut.mutate({ userId, kind });
  };
  const { data: report = [] } = useQuery<{ userId: string; name: string; hours: number }[]>({
    queryKey: ['attendance-report', reportYear, reportMonth],
    queryFn: () =>
      api
        .get(`/attendance/report/monthly?year=${reportYear}&month=${reportMonth}`)
        .then((r) => r.data),
  });

  return (
    <Box>
      <Heading size="6" mb="3">
        {t('menu.attendance')}
      </Heading>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
          />
        </Flex>
      </Card>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <SearchSelect
            options={(users?.items ?? []).map((u) => ({ value: u.id, label: u.fullName }))}
            value={userId}
            onChange={(v) => update({ userId: v || undefined, page: undefined })}
            placeholder={t('common.select_user')}
            searchPlaceholder={t('common.search_user')}
            width={260}
          />
          <Button
            color="green"
            disabled={!userId || recordMut.isPending}
            onClick={() => record('check_in')}
          >
            <LogInIcon /> {t('common.check_in')}
          </Button>
          <Button
            color="red"
            disabled={!userId || recordMut.isPending}
            onClick={() => record('check_out')}
          >
            <LogOutIcon /> {t('common.check_out')}
          </Button>
          <Button
            color="amber"
            variant="soft"
            disabled={!userId || recordMut.isPending}
            onClick={() => record('break_start')}
          >
            <PauseIcon /> {t('common.start_break')}
          </Button>
          <Button
            variant="soft"
            disabled={!userId || recordMut.isPending}
            onClick={() => record('break_end')}
          >
            <PlayIcon /> {t('common.end_break')}
          </Button>
        </Flex>
      </Card>

      <Flex gap="3" align="start">
        <Card style={{ flex: 1 }}>
          <Heading size="3" mb="2">
            {t('common.recent_records')}
          </Heading>
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('common.time')}</th>
                <th>{t('common.user')}</th>
                <th>{t('common.type')}</th>
                <th>{t('common.recorded_by')}</th>
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r) => {
                const isLast = lastKindByUser.get(r.userId)?.id === r.id;
                return (
                  <tr key={r.id}>
                    <td>{new Date(r.at).toLocaleString()}</td>
                    <td>{r.userName}</td>
                    <td>
                      <Badge color={KIND_COLOR[r.kind]}>{t(`common.${r.kind}`)}</Badge>
                    </td>
                    <td>{r.recordedByName}</td>
                    <td style={{ textAlign: 'right' }}>
                      {isLast && r.kind === 'check_in' && (
                        <Button
                          size="1"
                          color="red"
                          variant="soft"
                          disabled={recordMut.isPending}
                          onClick={() => recordMut.mutate({ userId: r.userId, kind: 'check_out' })}
                        >
                          <LogOutIcon /> {t('common.check_out')}
                        </Button>
                      )}
                      {isLast && r.kind === 'break_start' && (
                        <Button
                          size="1"
                          color="blue"
                          variant="soft"
                          disabled={recordMut.isPending}
                          onClick={() => recordMut.mutate({ userId: r.userId, kind: 'break_end' })}
                        >
                          <PlayIcon /> {t('common.end_break')}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {records.length === 0 && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
                    {t('common.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>

          <Pagination
            page={page}
            limit={limit}
            total={attData?.total ?? 0}
            onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
            onLimitChange={(n) =>
              update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })
            }
          />
        </Card>
        <Card style={{ width: 340 }}>
          <Flex align="center" justify="between" mb="2">
            <Heading size="3">{t('common.monthly_hours')}</Heading>
            <Flex gap="1" align="center">
              <Button variant="ghost" size="1" onClick={prevMonth}>
                ‹
              </Button>
              <Text size="2" style={{ minWidth: 60, textAlign: 'center' }}>
                {reportYear}/{String(reportMonth).padStart(2, '0')}
              </Text>
              <Button variant="ghost" size="1" onClick={nextMonth} disabled={isCurrentMonth}>
                ›
              </Button>
            </Flex>
          </Flex>

          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('common.user')}</th>
                <th className="text-right">{t('common.hours')}</th>
              </tr>
            </thead>
            <tbody>
              {report.map((r) => (
                <tr key={r.userId}>
                  <td>{r.name}</td>
                  <td className="text-right text-mono">{r.hours}</td>
                </tr>
              ))}
              {report.length === 0 && (
                <tr>
                  <td colSpan={2} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
                    {t('common.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      </Flex>
    </Box>
  );
}
