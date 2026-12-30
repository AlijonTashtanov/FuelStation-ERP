import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Flex, Heading, Select, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import { toast } from '@/store/toast';
import { useAuthStore } from '@/store/auth';
import { fmtDate } from '@/utils/format';

interface LicenseStatus {
  ok: boolean;
  code: string;
  enforcing: boolean;
  fillialCode: string | null;
  paidUntil: string | null;
  daysRemaining: number | null;
}
interface SystemInfo {
  appVersion: string | null;
  isEdge: boolean;
  syncConfigured: boolean;
}
interface UpdateCheck {
  current: string | null;
  latest: string | null;
  available: boolean;
  reachable: boolean;
}

/**
 * Settings card: license status + edge app version + one-click "check / install
 * update". The install button just asks the backend to drop a flag the Tauri
 * shell's updater polls — it then shows the operator the standard OTA prompt.
 * Naturally inert on a non-edge build (isEdge:false hides the version/update part;
 * the license endpoint returns `none`).
 */
// Known coded errors from POST /system/send-logs → user-facing i18n keys.
const SEND_LOGS_ERR: Record<string, string> = {
  logs_busy: 'system.sendLogsBusy',
  logs_cooldown: 'system.sendLogsCooldown',
};

export function SystemSettingsCard() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [checkResult, setCheckResult] = useState<UpdateCheck | null>(null);
  const [sendingLogs, setSendingLogs] = useState(false);
  const [logDays, setLogDays] = useState('1'); // last N days of logs to ship (1..7)

  const { data: lic } = useQuery<LicenseStatus>({
    queryKey: ['license', 'status'],
    queryFn: () => api.get('/license/status').then((r) => r.data),
    staleTime: 60 * 60_000,
    refetchOnWindowFocus: false,
  });
  const { data: sys } = useQuery<SystemInfo>({
    queryKey: ['system', 'info'],
    queryFn: () => api.get('/system/info').then((r) => r.data),
    staleTime: Infinity,
  });

  const licenseBadge = () => {
    if (!lic?.enforcing) return <Badge color="gray">{t('system.licenseOff')}</Badge>;
    if (lic.ok) return <Badge color="green">{t('system.licenseActive')}</Badge>;
    return <Badge color="red">{t('system.licenseInactive')}</Badge>;
  };

  const checkUpdate = async () => {
    setChecking(true);
    setCheckResult(null);
    try {
      const r = await api.get<UpdateCheck>('/system/check-update');
      setCheckResult(r.data);
      if (!r.data.reachable) toast.error(t('system.updateOffline'));
      else if (r.data.available) toast.info(t('system.updateAvailable', { version: r.data.latest }));
      else toast.success(t('system.updateUpToDate'));
    } catch {
      toast.error(t('system.updateOffline'));
    } finally {
      setChecking(false);
    }
  };

  // Synchronous guard: a ref flips immediately, so a rapid double-click (before
  // React re-renders the button into its disabled/loading state) can't fire a
  // second request. The `disabled`+`loading` on the button covers the rest.
  const installBusy = useRef(false);
  const installUpdate = async () => {
    if (installBusy.current) return;
    installBusy.current = true;
    setInstalling(true);
    try {
      const r = await api.post<{ ok: boolean }>('/system/request-update');
      if (r.data.ok) toast.info(t('system.updateRequested'));
      else toast.error(t('common.error'));
    } catch {
      toast.error(t('common.error'));
    } finally {
      setInstalling(false);
      installBusy.current = false;
    }
  };

  // Ship the station's edge.log + error.log to the admin Telegram topic (via the
  // cloud relay). The backend uploads each file; the toast reports how many sent.
  const sendLogs = async () => {
    if (sendingLogs) return;
    setSendingLogs(true);
    try {
      const r = await api.post<{ sent: number; failed: number; total: number }>('/system/send-logs', {
        days: Number(logDays),
      });
      const { sent, total } = r.data;
      if (sent === 0) toast.error(t('system.sendLogsNone'));
      else if (sent < total) toast.success(t('system.sendLogsPartial', { sent, total }));
      else toast.success(t('system.sendLogsOk', { sent }));
    } catch (e: any) {
      const code = e?.response?.data?.message;
      const key = (typeof code === 'string' && SEND_LOGS_ERR[code]) || 'system.sendLogsErr';
      toast.error(t(key));
    } finally {
      setSendingLogs(false);
    }
  };

  return (
    <Card>
      <Heading size="3" mb="3">
        {t('system.title')}
      </Heading>
      <Flex direction="column" gap="4">
        {/* License */}
        <Box>
          <Text size="2" weight="medium" as="div" mb="1">
            {t('system.license')}
          </Text>
          <Flex align="center" gap="2" wrap="wrap">
            {licenseBadge()}
            {lic?.enforcing && lic.paidUntil && (
              <Text size="2" color="gray">
                {t('system.paidUntil')}: {fmtDate(lic.paidUntil)}
                {lic.daysRemaining != null && lic.daysRemaining >= 0
                  ? ` (${t('system.daysLeft', { days: lic.daysRemaining })})`
                  : ''}
              </Text>
            )}
          </Flex>
        </Box>

        {/* Version + update (edge only) */}
        {sys?.isEdge && (
          <Box>
            <Text size="2" weight="medium" as="div" mb="1">
              {t('system.version')}
            </Text>
            <Flex align="center" gap="3" wrap="wrap">
              <Text size="2">{sys.appVersion ?? '—'}</Text>
              <Button size="1" variant="soft" onClick={checkUpdate} loading={checking} disabled={checking || installing}>
                {t('system.checkUpdate')}
              </Button>
              {checkResult?.available && (
                <Button size="1" color="green" onClick={installUpdate} loading={installing} disabled={installing}>
                  {t('system.installUpdate', { version: checkResult.latest })}
                </Button>
              )}
            </Flex>
            {checkResult && (
              <Text size="1" color="gray" as="div" mt="1">
                {!checkResult.reachable
                  ? t('system.updateOffline')
                  : checkResult.available
                    ? t('system.updateAvailable', { version: checkResult.latest })
                    : t('system.updateUpToDate')}
              </Text>
            )}
          </Box>
        )}

        {/* Send logs to admin (edge + sync-configured + settings.write only) */}
        {sys?.isEdge && sys?.syncConfigured && hasPerm('settings.write') && (
          <Box>
            <Text size="2" weight="medium" as="div" mb="1">
              {t('system.sendLogs')}
            </Text>
            <Flex align="center" gap="2" wrap="wrap">
              <Select.Root size="1" value={logDays} onValueChange={setLogDays} disabled={sendingLogs}>
                <Select.Trigger />
                <Select.Content>
                  {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                    <Select.Item key={d} value={String(d)}>
                      {t('system.lastNDays', { days: d })}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
              <Button
                size="1"
                variant="soft"
                onClick={sendLogs}
                loading={sendingLogs}
                disabled={sendingLogs}
              >
                {t('system.sendLogsBtn')}
              </Button>
            </Flex>
            <Text size="1" color="gray" as="div" mt="1">
              {t('system.sendLogsHint')}
            </Text>
          </Box>
        )}
      </Flex>
    </Card>
  );
}
