import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Box,
  Button,
  Card,
  Checkbox,
  Flex,
  Grid,
  Heading,
  Select,
  Switch,
  Text,
  TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import NumberField from '@/components/NumberField';
import { SystemSettingsCard } from '@/components/SystemSettingsCard';
import { useUIStore, CHROME_COLORS, ChromeColor } from '@/store/ui';

// Toggle the "Smena jadvali" (shift schedule) settings card. Hidden per
// request; saved values are still preserved and re-sent on save.
const SHOW_SHIFT_SCHEDULE = false;

// Mirrors the backend defaults (settings.dto.ts) so a never-customised branch
// shows the same quick-fill presets the operator sees in the fill dialog.
const DEFAULT_FAST_LITERS = [5, 10, 20, 30, 50];
const DEFAULT_FAST_AMOUNTS = [50000, 100000, 150000, 200000, 300000];

interface Settings {
  companyName: string;
  minFillLiters: number;
  maxFillLiters: number;
  defaultLanguage: 'uz' | 'ru';
  shiftAutoRotate: boolean;
  shiftSchedule: string[] | null;
  dashboardColumnsPerRow: number;
  showInactiveColumns: boolean;
  /** «Summa doza» (pump protocol v1.3). Default off. */
  sumDoseEnabled: boolean;
  /** Sum order: a 0.01 L remainder rounds UP (12.987 → 12.99), not down. Default off. */
  sumRoundUp: boolean;
  /** v1.5 hybrid pult bridge: reset the pult's 901 (shift litres) when the shift closes. Default off. */
  shiftCounterResetOnClose: boolean;
  /** Preselected in the fill dialog; booked on pump-side and recovered fills. */
  defaultPaymentMethod?: string;
  /** Auto-Sbros: a finished ERP fill is saved after N minutes (0 = off, 1..60). */
  autoSbrosMinutes: number;
  autoSbrosFull: boolean;
  autoSbrosDose: boolean;
  fastLiters: number[] | null;
  fastAmounts: number[] | null;
}

export default function Settings() {
  const { t } = useTranslation();
  const [form, setForm] = useState<Partial<Settings>>({});
  const chromeColor = useUIStore((s) => s.chromeColor);
  const setChromeColor = useUIStore((s) => s.setChromeColor);

  const { data, isLoading } = useQuery<Settings>({
    queryKey: ['settings'],
    queryFn: () => api.get('/settings').then((r) => r.data),
  });

  useEffect(() => {
    if (data)
      setForm({
        ...data,
        // Prefill the defaults the fill dialog already shows when a branch
        // hasn't customised its quick-fill presets yet.
        fastLiters: data.fastLiters ?? DEFAULT_FAST_LITERS,
        fastAmounts: data.fastAmounts ?? DEFAULT_FAST_AMOUNTS,
      });
  }, [data]);

  // Each settings card saves independently (partial PATCH). Separate mutations so
  // one card's "Saqlash" shows its own pending state without disabling the others.
  const patchSettings = (p: Partial<Settings>) => api.patch('/settings', p).then((r) => r.data);
  const saveGeneralMut = useApiMutation<Partial<Settings>, Settings>({
    mutationFn: patchSettings,
    successTitle: t('common.saved'),
    invalidate: [['settings'], ['settings', 'layout'], ['tank']],
  });
  const saveFastMut = useApiMutation<Partial<Settings>, Settings>({
    mutationFn: patchSettings,
    successTitle: t('common.saved'),
    invalidate: [['settings'], ['settings', 'layout']],
  });

  const { data: columns } = useQuery<
    Array<{ number: number; status: string; liveLiters: number | string; fuelTypeId?: string | null; sumDoseSupported?: boolean; shiftCounterSupported?: boolean }>
  >({
    queryKey: ['columns'],
    queryFn: () => api.get('/columns').then((r) => r.data),
  });
  // Device capabilities decide which hardware switches make sense at this station (the hybrid
  // pult bridge reports them in HELLO): a К ПК-only station never sees them.
  const anySumDose = (columns ?? []).some((c) => c.sumDoseSupported === true);
  const anyShiftCounter = (columns ?? []).some((c) => c.shiftCounterSupported === true);

  const saveGeneral = () =>
    saveGeneralMut.mutate({
      companyName: form.companyName,
      defaultLanguage: form.defaultLanguage,
      dashboardColumnsPerRow: Number(form.dashboardColumnsPerRow) || 4,
      // Default true when the form hasn't loaded the field yet (never send
      // undefined → the switch would silently reset the DB value to false).
      showInactiveColumns: form.showInactiveColumns !== false,
      // Default OFF: only an explicit switch-on reaches the pump.
      sumDoseEnabled: form.sumDoseEnabled === true,
      sumRoundUp: form.sumRoundUp === true,
      defaultPaymentMethod: form.defaultPaymentMethod || 'card',
      shiftCounterResetOnClose: form.shiftCounterResetOnClose === true,
      minFillLiters: Number(form.minFillLiters) || 0,
      maxFillLiters: Number(form.maxFillLiters) || 0,
      // 0 = off; whole minutes 1..60 (the DTO rejects anything else).
      autoSbrosMinutes: Math.min(60, Math.max(0, Math.floor(Number(form.autoSbrosMinutes) || 0))),
      autoSbrosFull: form.autoSbrosFull !== false,
      autoSbrosDose: form.autoSbrosDose !== false,
    });

  const saveFast = () =>
    saveFastMut.mutate({
      // Drop empty/zero slots and cap at 5 — the backend enforces the same.
      fastLiters: (form.fastLiters ?? []).filter((v) => Number(v) > 0).slice(0, 5),
      fastAmounts: (form.fastAmounts ?? []).filter((v) => Number(v) > 0).slice(0, 5),
    });

  // Update one slot of a fast-button list (liters/amounts), keeping the array
  // length fixed at 5 so the editor always renders 5 inputs.
  const setFastSlot = (key: 'fastLiters' | 'fastAmounts', i: number, v: number) => {
    const arr = [...((form[key] ?? []) as number[])];
    while (arr.length < 5) arr.push(0);
    arr[i] = v;
    setForm({ ...form, [key]: arr });
  };

  if (isLoading || !data) return <Text>{t('common.loading')}</Text>;

  return (
    <Box>
      <Heading size="6" mb="3">
        {t('common.settings')}
      </Heading>

      <Grid columns="2" gap="3">
        <Card style={{ display: 'flex', flexDirection: 'column' }}>
          <Heading size="3" mb="3">
            {t('common.tabGeneral')}
          </Heading>
          <Flex className="azs-settings-fields" direction="column" gap="2" style={{ flexGrow: 1 }}>
            <Box>
              <Text size="2">{t('common.columnsPerRow')}</Text>
              <Select.Root
                value={String(form.dashboardColumnsPerRow ?? 4)}
                onValueChange={(v) => setForm({ ...form, dashboardColumnsPerRow: Number(v) })}
              >
                <Select.Trigger style={{ flex: '0 0 auto', width: 110, minWidth: 110 }} />
                <Select.Content>
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                    <Select.Item key={n} value={String(n)}>
                      {n}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
              <Text size="1" color="gray">{t('common.columnsPerRowHint')}</Text>
            </Box>
            <Box pt="2">
              <Flex align="center" justify="between" gap="3">
                <Text size="2">{t('common.showInactiveColumns')}</Text>
                <Switch
                  checked={form.showInactiveColumns !== false}
                  onCheckedChange={(v) => setForm({ ...form, showInactiveColumns: v })}
                />
              </Flex>
              <Text size="1" color="gray">{t('common.showInactiveColumnsHint')}</Text>
            </Box>
            <Box pt="2">
              <Flex align="center" justify="between" gap="3">
                <Text size="2">{t('common.defaultPayment')}</Text>
                <Select.Root
                  value={form.defaultPaymentMethod || 'card'}
                  onValueChange={(v) => setForm({ ...form, defaultPaymentMethod: v })}
                >
                  <Select.Trigger style={{ width: 110 }} />
                  <Select.Content>
                    {['cash', 'card', 'click', 'payme', 'oson', 'humo'].map((m) => (
                      <Select.Item key={m} value={m}>{t(`common.${m}`)}</Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </Flex>
              <Text size="1" color="gray">{t('common.defaultPaymentHint')}</Text>
            </Box>
            {anySumDose && (
              <Box pt="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2">{t('common.sumDoseEnabled')}</Text>
                  <Switch
                    checked={form.sumDoseEnabled === true}
                    onCheckedChange={(v) => setForm({ ...form, sumDoseEnabled: v })}
                  />
                </Flex>
                <Text size="1" color="gray">{t('common.sumDoseEnabledHint')}</Text>
              </Box>
            )}
            {/* Hidden on a station with a sum-dose (hybrid) column — there the pump
                shows the sum itself (owner decision 2026-11-20). The Dashboard gates
                the rule the same way, so a stale stored `true` never applies there. */}
            {!anySumDose && (
              <Box pt="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2">{t('common.sumRoundUp')}</Text>
                  <Switch
                    checked={form.sumRoundUp === true}
                    onCheckedChange={(v) => setForm({ ...form, sumRoundUp: v })}
                  />
                </Flex>
                <Text size="1" color="gray">{t('common.sumRoundUpHint')}</Text>
              </Box>
            )}
            {anyShiftCounter && (
              <Box pt="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2">{t('common.shiftCounterResetOnClose')}</Text>
                  <Switch
                    checked={form.shiftCounterResetOnClose === true}
                    onCheckedChange={(v) => setForm({ ...form, shiftCounterResetOnClose: v })}
                  />
                </Flex>
                <Text size="1" color="gray">{t('common.shiftCounterResetOnCloseHint')}</Text>
              </Box>
            )}
            <Box pt="2">
              <Flex align="center" justify="between" gap="3">
                <Text size="2">{t('common.autoSbros')}</Text>
                <NumberField
                  nonNegative
                  value={form.autoSbrosMinutes ?? 0}
                  onChange={(v) => setForm({ ...form, autoSbrosMinutes: Math.min(60, Math.max(0, Math.floor(v))) })}
                  style={{ width: 90 }}
                />
              </Flex>
              <Flex gap="4" mt="2">
                <Text as="label" size="2">
                  <Flex gap="2" align="center">
                    <Checkbox
                      checked={form.autoSbrosFull !== false}
                      disabled={!(Number(form.autoSbrosMinutes) > 0)}
                      onCheckedChange={(v) => setForm({ ...form, autoSbrosFull: v === true })}
                    />
                    {t('common.autoSbrosFull')}
                  </Flex>
                </Text>
                <Text as="label" size="2">
                  <Flex gap="2" align="center">
                    <Checkbox
                      checked={form.autoSbrosDose !== false}
                      disabled={!(Number(form.autoSbrosMinutes) > 0)}
                      onCheckedChange={(v) => setForm({ ...form, autoSbrosDose: v === true })}
                    />
                    {t('common.autoSbrosDose')}
                  </Flex>
                </Text>
              </Flex>
              <Text size="1" color="gray">{t('common.autoSbrosHint')}</Text>
            </Box>
            <Grid columns="2" gap="3" pt="2">
              <Box>
                <Text size="2">{t('common.minFillLiters')}</Text>
                <NumberField
                  value={form.minFillLiters}
                  onChange={(minFillLiters) => setForm({ ...form, minFillLiters })}
                />
                <Text size="1" color="gray">{t('common.minFillHint')}</Text>
              </Box>
              <Box>
                <Text size="2">{t('common.maxFillLiters')}</Text>
                <NumberField
                  value={form.maxFillLiters}
                  onChange={(maxFillLiters) => setForm({ ...form, maxFillLiters })}
                />
                <Text size="1" color="gray">{t('common.maxFillHint')}</Text>
              </Box>
            </Grid>
            {/* Panel colour — this screen's own look (applies at once, no Save). */}
            <Box pt="2">
              <Text size="2">{t('common.chromeColor')}</Text>
              <Flex gap="2" wrap="wrap" align="center">
                {CHROME_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={'azs-chrome-swatch' + (c.id === chromeColor ? ' is-active' : '')}
                    style={{ background: c.swatch }}
                    onClick={() => setChromeColor(c.id as ChromeColor)}
                    title={c.id === 'default' ? t('common.chromeColorDefault') : c.id}
                    aria-label={c.id}
                    aria-pressed={c.id === chromeColor}
                  />
                ))}
              </Flex>
              <Text size="1" color="gray">{t('common.chromeColorHint')}</Text>
            </Box>
            <Flex mt="auto" justify="end">
              <Button onClick={saveGeneral} disabled={saveGeneralMut.isPending}>
                {saveGeneralMut.isPending ? '…' : t('common.save')}
              </Button>
            </Flex>
          </Flex>
        </Card>

        <Card style={{ display: 'flex', flexDirection: 'column' }}>
          <Heading size="3" mb="3">
            {t('common.fastButtons')}
          </Heading>
          <Flex direction="column" gap="4" style={{ flexGrow: 1 }}>
            <Box>
              <Text size="2" weight="medium" as="div" mb="2">{t('common.fastLiters')}</Text>
              <div className="azs-fast-grid">
                {Array.from({ length: 5 }).map((_, i) => (
                  <NumberField
                    key={i}
                    placeholder="—"
                    value={(form.fastLiters ?? [])[i] ?? ''}
                    onChange={(v) => setFastSlot('fastLiters', i, v)}
                  />
                ))}
              </div>
              <Text size="1" color="gray" as="div" mt="2">{t('common.fastButtonsHint')}</Text>
            </Box>
            <Box>
              <Text size="2" weight="medium" as="div" mb="2">{t('common.fastAmounts')}</Text>
              <div className="azs-fast-grid">
                {Array.from({ length: 5 }).map((_, i) => (
                  <NumberField
                    key={i}
                    placeholder="—"
                    value={(form.fastAmounts ?? [])[i] ?? ''}
                    onChange={(v) => setFastSlot('fastAmounts', i, v)}
                  />
                ))}
              </div>
              <Text size="1" color="gray" as="div" mt="2">{t('common.fastButtonsHint')}</Text>
            </Box>
            <Flex mt="auto" justify="end">
              <Button onClick={saveFast} disabled={saveFastMut.isPending}>
                {saveFastMut.isPending ? '…' : t('common.save')}
              </Button>
            </Flex>
          </Flex>
        </Card>

        {/* "Smena jadvali" (shift schedule) — hidden per request. Kept in the
            tree behind a disabled flag so the saved shiftSchedule /
            shiftAutoRotate values are preserved (still sent on save) and the
            section can be brought back by flipping SHOW_SHIFT_SCHEDULE. */}
        {SHOW_SHIFT_SCHEDULE && (
          <Card>
            <Heading size="3" mb="3">
              {t('common.shiftSchedule')}
            </Heading>
            <Flex align="center" gap="2" mb="2">
              <Switch
                checked={!!form.shiftAutoRotate}
                onCheckedChange={(v) => setForm({ ...form, shiftAutoRotate: v })}
              />
              <Text size="2">{t('common.shiftAutoRotate')}</Text>
            </Flex>
            <Box>
              <Text size="2">{t('common.shiftSchedulePlaceholder')}</Text>
              <TextField.Root
                placeholder="08:00, 20:00"
                value={(form.shiftSchedule ?? []).join(', ')}
                onChange={(e) =>
                  setForm({
                    ...form,
                    shiftSchedule: e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
              />
            </Box>
          </Card>
        )}

        <SystemSettingsCard />
      </Grid>
    </Box>
  );
}
