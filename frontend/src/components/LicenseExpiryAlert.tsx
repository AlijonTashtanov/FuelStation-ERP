import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { AlertDialog, Button, Flex } from '@radix-ui/themes';
import { api } from '@/api/client';
import { AlertIcon } from '@/components/statIcons';
import { fmtDate } from '@/utils/format';

interface LicenseStatus {
  ok: boolean;
  code: string;
  paidUntil: string | null;
  daysRemaining: number | null;
}

const STORAGE_KEY = 'azs-license-warn-shown';
const WARN_WITHIN_DAYS = 7;

/** Local calendar day (YYYY-MM-DD) — the once-per-day dedup key. */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
};

/**
 * License-expiry reminder popup. When a valid lease has ≤ 7 days left, shows a
 * blocking notice ONCE per calendar day (localStorage-gated) — a plain "license
 * is expiring" info, deliberately NO billing/payment text. Naturally inert
 * off-edge (the endpoint returns `none` there). Mounted once at the app shell.
 */
export function LicenseExpiryAlert() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<number | null>(null);
  const [until, setUntil] = useState<string | null>(null);

  const { data } = useQuery<LicenseStatus>({
    queryKey: ['license', 'status'],
    queryFn: () => api.get('/license/status').then((r) => r.data),
    staleTime: 60 * 60_000, // 1h — an expiry date doesn't move minute-to-minute
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!data?.ok) return;
    const d = data.daysRemaining;
    if (d == null || d < 0 || d > WARN_WITHIN_DAYS) return;
    if (localStorage.getItem(STORAGE_KEY) === today()) return; // already shown today
    localStorage.setItem(STORAGE_KEY, today());
    setDays(d);
    setUntil(data.paidUntil);
    setOpen(true);
  }, [data]);

  const dateStr = until ? fmtDate(until) : '';

  return (
    <AlertDialog.Root open={open} onOpenChange={setOpen}>
      <AlertDialog.Content maxWidth="440px">
        <Flex align="center" gap="2" mb="2">
          <span style={{ color: 'var(--amber-9)', display: 'flex' }}>
            <AlertIcon size={20} />
          </span>
          <AlertDialog.Title mb="0">{t('license.expiryTitle')}</AlertDialog.Title>
        </Flex>
        <AlertDialog.Description size="2">
          {t('license.expiryBody', { days, date: dateStr })}
        </AlertDialog.Description>
        <Flex justify="end" mt="4">
          <AlertDialog.Action>
            <Button variant="soft">{t('dashboard.gotIt')}</Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
