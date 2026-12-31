import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Dialog, Flex, Heading, Select, Switch, Text, TextField } from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import { PlusIcon, PencilIcon, TrashIcon } from '@/components/statIcons';

/**
 * Benzin ERP — products and storage tanks.
 *
 * A fuel type carries the retail price; a tank holds one fuel type; a nozzle
 * (Columns page) points at both. The price changes only through the dedicated
 * dialog (audited + pushed to the dispensers); a tank's level only through the
 * Tank page (delivery / stock-take) and sales.
 */

interface FuelType {
  id: string;
  code: string;
  name: string;
  color: string;
  pricePerLiter: number;
  /** "1 kg = ? L" for this product; null → the Settings coefficient. */
  litersPerKg?: number | string | null;
  sortOrder: number;
  active: boolean;
}

interface TankRow {
  id: string;
  number: number;
  name: string;
  fuelTypeId: string | null;
  fuelCode: string | null;
  fuelColor: string | null;
  capacityLiters: number;
  liters: number;
  minLevelLiters: number;
  avgCostPerLiter: number;
  active: boolean;
}

const NONE = 'none';
const num = (s: string) => Number(String(s).replace(/\s/g, '').replace(',', '.'));
const fmt = (n: number | string | null | undefined, digits = 0) =>
  Number(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: digits });

export function FuelBadge({ code, color }: { code: string | null | undefined; color?: string | null }) {
  if (!code) return <Text color="gray">—</Text>;
  return (
    <span
      style={{
        background: color ?? 'var(--accent-9)',
        color: '#fff',
        borderRadius: 6,
        padding: '2px 8px',
        fontSize: 13,
        fontWeight: 700,
        whiteSpace: 'nowrap',
      }}
    >
      {code}
    </span>
  );
}

export default function FuelPage() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const canWrite = hasPerm('fuel.write');
  const canDelete = hasPerm('fuel.delete');

  const { data: types = [], isLoading: typesLoading } = useQuery<FuelType[]>({
    queryKey: ['fuel', 'types'],
    queryFn: () => api.get('/fuel/types').then((r) => r.data),
  });
  const { data: tanks = [], isLoading: tanksLoading } = useQuery<TankRow[]>({
    queryKey: ['fuel', 'tanks'],
    queryFn: () => api.get('/fuel/tanks').then((r) => r.data),
    enabled: hasPerm('tank.read'),
    refetchInterval: 15_000,
  });

  // Everything a fuel/tank change can make stale elsewhere in the app.
  const INVALIDATE = [['fuel'], ['tank'], ['columns']] as const;

  // ── Fuel type dialog ──
  const emptyType = { code: '', name: '', color: '#2563eb', pricePerLiter: '', litersPerKg: '', sortOrder: '0', active: true };
  const [typeDlg, setTypeDlg] = useState<{ id: string | null; form: typeof emptyType } | null>(null);
  const saveType = useApiMutation<{ id: string | null; form: typeof emptyType }, FuelType>({
    mutationFn: ({ id, form }) => {
      const base = {
        code: form.code.trim(),
        name: form.name.trim(),
        color: form.color,
        // Empty = the server writes the standard one of the grade.
        litersPerKg: form.litersPerKg.trim() === '' ? null : num(form.litersPerKg),
        sortOrder: Math.max(0, Math.round(num(form.sortOrder) || 0)),
        active: form.active,
      };
      return id
        ? api.patch(`/fuel/types/${id}`, base).then((r) => r.data)
        : api.post('/fuel/types', { ...base, pricePerLiter: num(form.pricePerLiter) || 0 }).then((r) => r.data);
    },
    successTitle: t('common.saved'),
    invalidate: [...INVALIDATE],
    onSuccess: () => setTypeDlg(null),
  });
  const submitType = () => {
    if (!typeDlg) return;
    if (!typeDlg.form.code.trim() || !typeDlg.form.name.trim()) {
      toast.error(t('common.error'), t('common.enterName'));
      return;
    }
    // "1 kg = ? L" is 1–3; a density (0.75) typed here is the common mistake.
    const coef = typeDlg.form.litersPerKg.trim() === '' ? null : num(typeDlg.form.litersPerKg);
    if (coef != null && !(coef >= 1 && coef <= 3)) {
      toast.error(t('common.error'), t('fuel.litersPerKgInvalid'));
      return;
    }
    saveType.mutate(typeDlg);
  };

  // ── Price dialog ──
  const [priceDlg, setPriceDlg] = useState<{ type: FuelType; value: string } | null>(null);
  const setPrice = useApiMutation<
    { id: string; pricePerLiter: number },
    { fuelType: FuelType; hardware: { ok: boolean }[] }
  >({
    mutationFn: ({ id, pricePerLiter }) => api.post(`/fuel/types/${id}/price`, { pricePerLiter }).then((r) => r.data),
    successTitle: t('fuel.priceSaved'),
    successDescription: (res) =>
      res.hardware.length
        ? t('fuel.pricePushed', { ok: res.hardware.filter((h) => h.ok).length, n: res.hardware.length })
        : t('fuel.priceNoHardware'),
    invalidate: [...INVALIDATE, ['price-history']],
    onSuccess: () => setPriceDlg(null),
  });

  // ── Tank dialog ──
  const emptyTank = { number: '', name: '', fuelTypeId: NONE, capacityLiters: '10000', minLevelLiters: '0', active: true };
  const [tankDlg, setTankDlg] = useState<{ id: string | null; form: typeof emptyTank } | null>(null);
  const saveTank = useApiMutation<{ id: string | null; form: typeof emptyTank }, TankRow>({
    mutationFn: ({ id, form }) => {
      const base = {
        name: form.name.trim(),
        fuelTypeId: form.fuelTypeId === NONE ? null : form.fuelTypeId,
        capacityLiters: Math.max(0, num(form.capacityLiters) || 0),
        minLevelLiters: Math.max(0, num(form.minLevelLiters) || 0),
        active: form.active,
      };
      return id
        ? api.patch(`/fuel/tanks/${id}`, base).then((r) => r.data)
        : api.post('/fuel/tanks', { ...base, number: Math.round(num(form.number)) }).then((r) => r.data);
    },
    successTitle: t('common.saved'),
    invalidate: [...INVALIDATE],
    onSuccess: () => setTankDlg(null),
  });
  const submitTank = () => {
    if (!tankDlg) return;
    const n = Math.round(num(tankDlg.form.number));
    if (!tankDlg.id && !(n >= 1 && n <= 99)) {
      toast.error(t('common.error'), t('fuel.tankNumber'));
      return;
    }
    if (!tankDlg.form.name.trim()) {
      toast.error(t('common.error'), t('common.enterName'));
      return;
    }
    saveTank.mutate(tankDlg);
  };

  // ── Delete ──
  const [confirm, setConfirm] = useState<{ kind: 'types' | 'tanks'; id: string; label: string } | null>(null);
  const remove = useApiMutation<{ kind: 'types' | 'tanks'; id: string }, unknown>({
    mutationFn: ({ kind, id }) => api.delete(`/fuel/${kind}/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [...INVALIDATE],
    onSuccess: () => setConfirm(null),
    onError: () => setConfirm(null),
  });

  return (
    <Box>
      <Heading size="6" mb="3">{t('fuel.title')}</Heading>

      {/* ── Fuel types ── */}
      <Card mb="4">
        <Flex justify="between" align="center" mb="3">
          <Heading size="4">{t('fuel.types')}</Heading>
          {canWrite && (
            <Button onClick={() => setTypeDlg({ id: null, form: { ...emptyType, sortOrder: String(types.length + 1) } })}>
              <PlusIcon /> {t('fuel.addType')}
            </Button>
          )}
        </Flex>
        {typesLoading ? (
          <Text color="gray">{t('common.loading')}</Text>
        ) : types.length === 0 ? (
          <Text color="gray">{t('fuel.emptyTypes')}</Text>
        ) : (
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('fuel.code')}</th>
                <th>{t('fuel.name')}</th>
                <th style={{ textAlign: 'right' }}>{t('fuel.price')}</th>
                <th style={{ textAlign: 'right' }}>{t('fuel.litersPerKgShort')}</th>
                <th>{t('common.status')}</th>
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {types.map((f) => (
                <tr key={f.id}>
                  <td><FuelBadge code={f.code} color={f.color} /></td>
                  <td>{f.name}</td>
                  <td style={{ textAlign: 'right' }}>
                    <Text weight="bold" size="3">{fmt(f.pricePerLiter)}</Text>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {Number(f.litersPerKg) > 0 ? fmt(f.litersPerKg, 4) : <Text color="gray">—</Text>}
                  </td>
                  <td>
                    <Badge color={f.active ? 'green' : 'gray'}>{f.active ? t('fuel.active') : t('fuel.inactive')}</Badge>
                  </td>
                  <td>
                    <Flex gap="2" justify="end">
                      {canWrite && (
                        <Button size="1" variant="soft" color="green" onClick={() => setPriceDlg({ type: f, value: String(Number(f.pricePerLiter) || '') })}>
                          {t('fuel.setPrice')}
                        </Button>
                      )}
                      {canWrite && (
                        <Button
                          size="1"
                          variant="soft"
                          onClick={() =>
                            setTypeDlg({
                              id: f.id,
                              form: {
                                code: f.code, name: f.name, color: f.color, pricePerLiter: '',
                                litersPerKg: Number(f.litersPerKg) > 0 ? String(Number(f.litersPerKg)) : '',
                                sortOrder: String(f.sortOrder), active: f.active,
                              },
                            })
                          }
                        >
                          <PencilIcon />
                        </Button>
                      )}
                      {canDelete && (
                        <Button size="1" variant="soft" color="red" onClick={() => setConfirm({ kind: 'types', id: f.id, label: f.code })}>
                          <TrashIcon />
                        </Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {/* ── Tanks ── */}
      {hasPerm('tank.read') && (
        <Card>
          <Flex justify="between" align="center" mb="1">
            <Heading size="4">{t('fuel.tanks')}</Heading>
            {canWrite && (
              <Button onClick={() => setTankDlg({ id: null, form: { ...emptyTank, number: String(tanks.length + 1) } })}>
                <PlusIcon /> {t('fuel.addTank')}
              </Button>
            )}
          </Flex>
          <Text as="div" size="1" color="gray" mb="3">{t('fuel.levelHint')}</Text>
          {tanksLoading ? (
            <Text color="gray">{t('common.loading')}</Text>
          ) : tanks.length === 0 ? (
            <Text color="gray">{t('fuel.emptyTanks')}</Text>
          ) : (
            <table className="azs-table">
              <thead>
                <tr>
                  <th>№</th>
                  <th>{t('fuel.name')}</th>
                  <th>{t('fuel.fuelType')}</th>
                  <th style={{ textAlign: 'right' }}>{t('fuel.level')}</th>
                  <th style={{ textAlign: 'right' }}>{t('fuel.capacity')}</th>
                  <th style={{ textAlign: 'right' }}>{t('fuel.avgCost')}</th>
                  <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {tanks.map((x) => {
                  const low = Number(x.liters) < 0 || (Number(x.minLevelLiters) > 0 && Number(x.liters) <= Number(x.minLevelLiters));
                  return (
                    <tr key={x.id} style={{ opacity: x.active ? 1 : 0.55 }}>
                      <td>{x.number}</td>
                      <td>{x.name}</td>
                      <td><FuelBadge code={x.fuelCode} color={x.fuelColor} /></td>
                      <td style={{ textAlign: 'right' }}>
                        <Text weight="bold" color={low ? 'red' : undefined}>{fmt(x.liters, 2)}</Text>
                      </td>
                      <td style={{ textAlign: 'right' }}>{fmt(x.capacityLiters)}</td>
                      <td style={{ textAlign: 'right' }}>{fmt(x.avgCostPerLiter, 2)}</td>
                      <td>
                        <Flex gap="2" justify="end">
                          {canWrite && (
                            <Button
                              size="1"
                              variant="soft"
                              onClick={() =>
                                setTankDlg({
                                  id: x.id,
                                  form: {
                                    number: String(x.number),
                                    name: x.name,
                                    fuelTypeId: x.fuelTypeId != null ? String(x.fuelTypeId) : NONE,
                                    capacityLiters: String(Number(x.capacityLiters)),
                                    minLevelLiters: String(Number(x.minLevelLiters)),
                                    active: x.active,
                                  },
                                })
                              }
                            >
                              <PencilIcon />
                            </Button>
                          )}
                          {canDelete && (
                            <Button size="1" variant="soft" color="red" onClick={() => setConfirm({ kind: 'tanks', id: x.id, label: `№${x.number} ${x.name}` })}>
                              <TrashIcon />
                            </Button>
                          )}
                        </Flex>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      )}

      {/* ── Fuel type dialog ── */}
      <Dialog.Root open={!!typeDlg} onOpenChange={(o) => !o && setTypeDlg(null)}>
        <Dialog.Content maxWidth="460px">
          <Dialog.Title>{typeDlg?.id ? t('fuel.editType') : t('fuel.addType')}</Dialog.Title>
          {typeDlg && (
            <Flex direction="column" gap="3">
              <label>
                <Text as="div" size="2" mb="1">{t('fuel.code')}</Text>
                <TextField.Root
                  autoFocus
                  maxLength={16}
                  placeholder={t('fuel.codeHint')}
                  value={typeDlg.form.code}
                  onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, code: e.target.value } })}
                />
              </label>
              <label>
                <Text as="div" size="2" mb="1">{t('fuel.name')}</Text>
                <TextField.Root
                  maxLength={64}
                  value={typeDlg.form.name}
                  onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, name: e.target.value } })}
                />
              </label>
              {!typeDlg.id && (
                <label>
                  <Text as="div" size="2" mb="1">{t('fuel.price')}</Text>
                  <TextField.Root
                    inputMode="numeric"
                    value={typeDlg.form.pricePerLiter}
                    onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, pricePerLiter: e.target.value } })}
                  />
                </label>
              )}
              <label>
                <Text as="div" size="2" mb="1">{t('fuel.litersPerKg')}</Text>
                <TextField.Root
                  inputMode="decimal"
                  placeholder={t('fuel.litersPerKgAuto')}
                  value={typeDlg.form.litersPerKg}
                  onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, litersPerKg: e.target.value } })}
                />
                <Text as="div" size="1" color="gray" mt="1">
                  {t('fuel.litersPerKgHint')}
                  {num(typeDlg.form.litersPerKg) >= 1 && num(typeDlg.form.litersPerKg) <= 3 &&
                    ` ${t('fuel.density', { v: (1 / num(typeDlg.form.litersPerKg)).toFixed(3) })}`}
                </Text>
              </label>
              <Flex gap="4" align="end">
                <label>
                  <Text as="div" size="2" mb="1">{t('fuel.color')}</Text>
                  <input
                    type="color"
                    value={typeDlg.form.color}
                    onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, color: e.target.value } })}
                    style={{ width: 56, height: 32, padding: 0, border: 'none', background: 'none' }}
                  />
                </label>
                <label style={{ width: 90 }}>
                  <Text as="div" size="2" mb="1">{t('fuel.sortOrder')}</Text>
                  <TextField.Root
                    inputMode="numeric"
                    value={typeDlg.form.sortOrder}
                    onChange={(e) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, sortOrder: e.target.value } })}
                  />
                </label>
                <Flex align="center" gap="2" mb="1">
                  <Switch
                    checked={typeDlg.form.active}
                    onCheckedChange={(v) => setTypeDlg({ ...typeDlg, form: { ...typeDlg.form, active: v } })}
                  />
                  <Text size="2">{t('fuel.active')}</Text>
                </Flex>
              </Flex>
              <Flex gap="2" justify="end" mt="2">
                <Button variant="soft" color="gray" onClick={() => setTypeDlg(null)}>{t('common.cancel')}</Button>
                <Button onClick={submitType} disabled={saveType.isPending}>{t('common.save')}</Button>
              </Flex>
            </Flex>
          )}
        </Dialog.Content>
      </Dialog.Root>

      {/* ── Price dialog ── */}
      <Dialog.Root open={!!priceDlg} onOpenChange={(o) => !o && setPriceDlg(null)}>
        <Dialog.Content maxWidth="380px">
          <Dialog.Title>
            {t('fuel.setPrice')} — {priceDlg?.type.code}
          </Dialog.Title>
          {priceDlg && (
            <Flex direction="column" gap="3">
              <label>
                <Text as="div" size="2" mb="1">{t('fuel.newPrice')}</Text>
                <TextField.Root
                  autoFocus
                  size="3"
                  inputMode="numeric"
                  value={priceDlg.value}
                  onChange={(e) => setPriceDlg({ ...priceDlg, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && num(priceDlg.value) > 0) {
                      setPrice.mutate({ id: priceDlg.type.id, pricePerLiter: num(priceDlg.value) });
                    }
                  }}
                />
              </label>
              <Flex gap="2" justify="end">
                <Button variant="soft" color="gray" onClick={() => setPriceDlg(null)}>{t('common.cancel')}</Button>
                <Button
                  color="green"
                  disabled={setPrice.isPending || !(num(priceDlg.value) > 0)}
                  onClick={() => setPrice.mutate({ id: priceDlg.type.id, pricePerLiter: num(priceDlg.value) })}
                >
                  {t('common.save')}
                </Button>
              </Flex>
            </Flex>
          )}
        </Dialog.Content>
      </Dialog.Root>

      {/* ── Tank dialog ── */}
      <Dialog.Root open={!!tankDlg} onOpenChange={(o) => !o && setTankDlg(null)}>
        <Dialog.Content maxWidth="460px">
          <Dialog.Title>{tankDlg?.id ? t('fuel.editTank') : t('fuel.addTank')}</Dialog.Title>
          {tankDlg && (
            <Flex direction="column" gap="3">
              <Flex gap="3">
                <label style={{ width: 110 }}>
                  <Text as="div" size="2" mb="1">{t('fuel.tankNumber')}</Text>
                  <TextField.Root
                    inputMode="numeric"
                    disabled={!!tankDlg.id}
                    value={tankDlg.form.number}
                    onChange={(e) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, number: e.target.value } })}
                  />
                </label>
                <label style={{ flex: 1 }}>
                  <Text as="div" size="2" mb="1">{t('fuel.name')}</Text>
                  <TextField.Root
                    autoFocus
                    maxLength={64}
                    value={tankDlg.form.name}
                    onChange={(e) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, name: e.target.value } })}
                  />
                </label>
              </Flex>
              <label>
                <Text as="div" size="2" mb="1">{t('fuel.fuelType')}</Text>
                <Select.Root
                  value={tankDlg.form.fuelTypeId}
                  onValueChange={(v) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, fuelTypeId: v } })}
                >
                  <Select.Trigger style={{ width: '100%' }} />
                  <Select.Content>
                    <Select.Item value={NONE}>{t('fuel.noFuelType')}</Select.Item>
                    {types.map((f) => (
                      <Select.Item key={f.id} value={String(f.id)}>
                        {f.code} — {f.name}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </label>
              <Flex gap="3">
                <label style={{ flex: 1 }}>
                  <Text as="div" size="2" mb="1">{t('fuel.capacity')}</Text>
                  <TextField.Root
                    inputMode="decimal"
                    value={tankDlg.form.capacityLiters}
                    onChange={(e) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, capacityLiters: e.target.value } })}
                  />
                </label>
                <label style={{ flex: 1 }}>
                  <Text as="div" size="2" mb="1">{t('fuel.minLevel')}</Text>
                  <TextField.Root
                    inputMode="decimal"
                    value={tankDlg.form.minLevelLiters}
                    onChange={(e) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, minLevelLiters: e.target.value } })}
                  />
                </label>
              </Flex>
              <Flex align="center" gap="2">
                <Switch
                  checked={tankDlg.form.active}
                  onCheckedChange={(v) => setTankDlg({ ...tankDlg, form: { ...tankDlg.form, active: v } })}
                />
                <Text size="2">{t('fuel.active')}</Text>
              </Flex>
              <Flex gap="2" justify="end" mt="2">
                <Button variant="soft" color="gray" onClick={() => setTankDlg(null)}>{t('common.cancel')}</Button>
                <Button onClick={submitTank} disabled={saveTank.isPending}>{t('common.save')}</Button>
              </Flex>
            </Flex>
          )}
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        destructive
        title={t('common.deleteConfirm')}
        description={confirm?.label}
        onConfirm={() => confirm && remove.mutate({ kind: confirm.kind, id: confirm.id })}
        onClose={() => setConfirm(null)}
      />
    </Box>
  );
}
