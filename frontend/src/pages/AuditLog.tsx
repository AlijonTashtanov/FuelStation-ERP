import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Dialog, Flex, Heading, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import DateRangePicker, {
  DateRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';

interface AuditRow {
  id: string; createdAt: string;
  username: string; userId?: string | null;
  method: string; path: string;
  ip?: string | null; userAgent?: string | null;
  durationMs: number; payload?: string | null;
}

const methodColor: Record<string, any> = {
  POST: 'green', PATCH: 'blue', PUT: 'blue', DELETE: 'red', GET: 'gray',
};

function DetailRow({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null;
  return (
    <Box mb="2">
      <Text size="1" color="gray" weight="medium">{label}</Text>
      <Text as="div" size="2" style={{ wordBreak: 'break-all', fontFamily: 'monospace' }}>
        {value}
      </Text>
    </Box>
  );
}

export default function AuditLog() {
  const { t } = useTranslation();
  const { sp, update } = useUrlState();

  const dayDefault = useMemo(() => presetRange('day'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || dayDefault.from),
    to: fromInputFormat(sp.get('to') || dayDefault.to),
  };
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [selected, setSelected] = useState<AuditRow | null>(null);

  const { data, isLoading } = useQuery<{ items: AuditRow[]; total: number; page: number; limit: number }>({
    queryKey: ['audit', range, page, limit],
    queryFn: () => api.get('/audit', {
      params: { from: range.from, to: range.to, page, limit },
    }).then((r) => r.data),
  });

  const formatPayload = (raw?: string | null) => {
    if (!raw) return null;
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  };

  return (
    <Box>
      <Heading size="6" mb="3">{t('audit.title')}</Heading>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" wrap="wrap" align="center">
          <DateRangePicker
            value={range}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
          />
        </Flex>
      </Card>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('common.date')}</th>
                <th>{t('audit.user')}</th>
                <th>{t('audit.method')}</th>
                <th>{t('audit.path')}</th>
                <th>{t('audit.ip')}</th>
                <th className="text-right">{t('audit.duration')}</th>
                <th>{t('common.payload')}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.items ?? []).map((r) => (
                <tr
                  key={r.id}
                  className="cursor-pointer"
                  onClick={() => setSelected(r)}
                >
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                  <td>{r.username}</td>
                  <td><Badge color={methodColor[r.method] ?? 'gray'}>{r.method}</Badge></td>
                  <td className="text-mono" style={{ fontSize: 12 }}>{r.path}</td>
                  <td className="text-mono" style={{ fontSize: 12 }}>{r.ip ?? '—'}</td>
                  <td className="text-right text-mono">{r.durationMs} ms</td>
                  <td>
                    <Text size="1" color="gray" style={{
                      display: 'inline-block', maxWidth: 320, overflow: 'hidden',
                      textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'middle',
                    }}>
                      {r.payload ?? '—'}
                    </Text>
                  </td>
                </tr>
              ))}
              {(data?.items.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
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

      <Dialog.Root open={!!selected} onOpenChange={(o) => { if (!o) setSelected(null); }}>
        <Dialog.Content maxWidth="600px">
          <Dialog.Title>
            <Flex align="center" gap="2">
              <Badge color={methodColor[selected?.method ?? ''] ?? 'gray'} size="2">
                {selected?.method}
              </Badge>
              <Text size="3" style={{ fontFamily: 'monospace' }}>{selected?.path}</Text>
            </Flex>
          </Dialog.Title>

          <Box mt="3">
            <DetailRow label={t('common.date')} value={selected ? new Date(selected.createdAt).toLocaleString() : null} />
            <DetailRow label={t('audit.user')} value={selected?.username} />
            <DetailRow label={t('audit.userId')} value={selected?.userId} />
            <DetailRow label={t('audit.ip')} value={selected?.ip} />
            <DetailRow
              label={t('audit.duration')}
              value={selected ? `${selected.durationMs} ms` : null}
            />
            <DetailRow label={t('audit.userAgent')} value={selected?.userAgent} />

            {selected?.payload && (
              <Box mt="2">
                <Text size="1" color="gray" weight="medium">{t('common.payload')}</Text>
                <Box
                  mt="1"
                  p="3"
                  style={{
                    background: 'var(--gray-2)',
                    border: '1px solid var(--gray-4)',
                    borderRadius: 10,
                    maxHeight: 300,
                    overflowY: 'auto',
                  }}
                >
                  <pre style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    {formatPayload(selected.payload)}
                  </pre>
                </Box>
              </Box>
            )}
          </Box>

          <Flex justify="end" mt="4">
            <Dialog.Close>
              <Button variant="soft" color="gray">{t('common.close')}</Button>
            </Dialog.Close>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>
    </Box>
  );
}
