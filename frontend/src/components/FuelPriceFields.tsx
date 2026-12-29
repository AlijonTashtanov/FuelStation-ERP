import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertDialog, Box, Button, Flex, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import { useApiMutation } from '@/hooks/useApiMutation';
import NumberField from '@/components/NumberField';

export interface PricedFuelType {
  id: string;
  code: string;
  name: string;
  pricePerLiter: number | string;
  active: boolean;
}

/**
 * Settings → «Litr narxi» on a station with products: one price per fuel type.
 * Every change goes through POST /fuel/types/:id/price — the only path that is
 * guarded against unfinished fills, audited and pushed to that product's nozzles.
 * Renders direct <Box> children for the `.azs-settings-fields` grid.
 */
export default function FuelPriceFields({
  types,
  columns,
}: {
  types: PricedFuelType[];
  columns: Array<{ number: number; status: string; liveLiters: number | string; fuelTypeId?: string | null }>;
}) {
  const { t } = useTranslation();
  const canWrite = useAuthStore((s) => s.hasPerm)('fuel.write');
  const [draft, setDraft] = useState<Record<string, number>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const setPrice = useApiMutation<
    { id: string; pricePerLiter: number },
    { fuelType: PricedFuelType; hardware: { ok: boolean }[] }
  >({
    mutationFn: ({ id, pricePerLiter }) => api.post(`/fuel/types/${id}/price`, { pricePerLiter }).then((r) => r.data),
    successTitle: t('fuel.priceSaved'),
    successDescription: (r) =>
      `${r.fuelType.code}: ` +
      (r.hardware.length
        ? t('fuel.pricePushed', { ok: r.hardware.filter((h) => h.ok).length, n: r.hardware.length })
        : t('fuel.priceNoHardware')),
    invalidate: [['fuel'], ['tank'], ['columns'], ['price-history']],
  });

  const current = (f: PricedFuelType) => Math.round(Number(f.pricePerLiter) || 0);
  const changes = types
    .filter((f) => draft[f.id] !== undefined && Math.round(draft[f.id]) !== current(f))
    .map((f) => ({ type: f, from: current(f), to: Math.round(draft[f.id]) }));

  const request = () => {
    if (changes.some((c) => !(c.to > 0))) {
      toast.error(t('common.error'), t('dashboard.priceNotSet'));
      return;
    }
    // Same rule as the server guard: only this product's own nozzles block it.
    const ids = new Set(changes.map((c) => String(c.type.id)));
    const busy = columns.filter(
      (c) => ids.has(String(c.fuelTypeId)) && (c.status === 'filling' || Number(c.liveLiters) > 0),
    );
    if (busy.length > 0) {
      toast.error(t('common.error'), t('errors.price_locked_filling', { ids: busy.map((c) => c.number).join(', ') }));
      return;
    }
    setConfirmOpen(true);
  };

  const save = async () => {
    setConfirmOpen(false);
    setSaving(true);
    for (const c of changes) {
      try {
        await setPrice.mutateAsync({ id: c.type.id, pricePerLiter: c.to });
      } catch {
        // The hook has shown the error; a refused product keeps its typed value.
      }
    }
    setSaving(false);
  };

  return (
    <>
      {types.map((f) => (
        <Box key={f.id}>
          <Text size="2" weight="bold">{f.name && f.name.toLowerCase() !== f.code.toLowerCase() ? `${f.code} · ${f.name}` : f.code}</Text>
          <NumberField
            nonNegative
            value={draft[f.id] ?? current(f)}
            onChange={(v) => setDraft((d) => ({ ...d, [f.id]: v }))}
            disabled={!canWrite || saving}
            aria-label={`${f.code} — ${t('common.pricePerLiter')}`}
          />
        </Box>
      ))}
      <Text size="1" color="gray">
        {t('common.priceLockedDuringFill')}. {t('common.priceSyncHint')}.
      </Text>
      <Flex justify="end">
        <Button onClick={request} disabled={!canWrite || saving || changes.length === 0}>
          {saving ? '…' : t('common.save')}
        </Button>
      </Flex>

      <AlertDialog.Root open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialog.Content maxWidth="480px">
          <AlertDialog.Title>{t('common.priceConfirmTitle')}</AlertDialog.Title>
          <AlertDialog.Description size="2">{t('common.priceConfirmProducts')}</AlertDialog.Description>
          <Flex direction="column" gap="1" mt="3">
            {changes.map((c) => (
              <Text key={c.type.id} size="3">
                <b>{c.type.code}</b>: {c.from.toLocaleString()} → <b>{c.to.toLocaleString()}</b> {t('common.currencyUnit')}
              </Text>
            ))}
          </Flex>
          <Flex gap="2" mt="4" justify="end">
            <AlertDialog.Cancel>
              <Button variant="soft" color="gray">{t('common.cancel')}</Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button onClick={save}>{t('common.save')}</Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}
