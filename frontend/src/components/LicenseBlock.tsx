import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Card, Flex, Heading, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import { toast } from '@/store/toast';
import { useAuthStore } from '@/store/auth';
import { AlertIcon } from '@/components/statIcons';

interface LicenseStatus {
  ok: boolean;
  code: string;
  enforcing: boolean;
  fillialCode: string | null;
  paidUntil: string | null;
  daysRemaining: number | null;
}

/**
 * Full-screen hard block shown AFTER login when this edge station is enforcing
 * licensing and the lease is not valid (expired / unpaid / hw-mismatch / …).
 * It replaces the whole app — the operator cannot reach the panel until the
 * lease becomes valid again (payment lands, or an admin re-binds/un-revokes).
 *
 * Gated by the caller on `enforcing && !ok`, so it can NEVER trigger on a
 * non-edge (cloud/admin) build or when LICENSE_ENFORCE is off. Offline is safe:
 * the backend's getStatus() reports `ok` while the stored lease is inside its
 * offline-grace window, so a paid-but-offline station is not blocked.
 */
export function LicenseBlock({ status }: { status: LicenseStatus }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const setUser = useAuthStore((s) => s.setUser);
  const [busy, setBusy] = useState(false);

  // Reuse the existing per-reason strings (errors.license_*) already localized in
  // uz/ru — same wording the fill error shows, so the message is consistent.
  const reasonKey = `errors.license_${status.code}`;
  const reason = t(reasonKey);
  const message = reason === reasonKey ? t('errors.license_none') : reason; // fallback

  const recheck = async () => {
    setBusy(true);
    try {
      const r = await api.post('/license/recheck');
      qc.setQueryData(['license', 'status'], r.data);
      await qc.invalidateQueries({ queryKey: ['license', 'status'] });
    } catch {
      // Silent before: a failed "Recheck" click gave no feedback. Offline is the
      // usual cause — tell the operator so the dead button doesn't look broken.
      toast.error(t('errors.license_recheck_failed'));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* ignore — clear locally regardless */
    }
    setUser(null);
  };

  return (
    <Flex align="center" justify="center" style={{ height: '100vh', padding: 16 }}>
      <Card size="4" style={{ maxWidth: 460, width: '100%' }}>
        <Flex direction="column" align="center" gap="3">
          <span style={{ color: 'var(--red-9)', display: 'flex' }}>
            <AlertIcon size={40} />
          </span>
          <Heading size="5" align="center">
            {t('license.blockedTitle')}
          </Heading>
          <Text size="2" align="center" color="gray">
            {message}
          </Text>
          {status.fillialCode && (
            <Text size="2" align="center">
              {t('license.station')}: <strong>{status.fillialCode}</strong>
            </Text>
          )}
          <Flex gap="3" mt="2" width="100%" justify="center">
            <Button onClick={recheck} loading={busy}>
              {t('license.recheck')}
            </Button>
            <Button variant="soft" color="gray" onClick={logout} disabled={busy}>
              {t('auth.logout')}
            </Button>
          </Flex>
        </Flex>
      </Card>
    </Flex>
  );
}
