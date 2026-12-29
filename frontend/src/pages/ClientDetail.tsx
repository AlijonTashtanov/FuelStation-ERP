import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Select, Tabs, Text, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import NumberField from '@/components/NumberField';
import StatCard from '@/components/StatCard';
import { WalletIcon, MoneyIcon, AlertIcon, CarIcon, DropletIcon, PlusIcon, PencilIcon, TrashIcon, ArrowLeftIcon } from '@/components/statIcons';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';

interface Client { id: string; name: string; inn?: string; phone?: string; contactPerson?: string;
  totalCharged: number; totalPaid: number; balanceDebt: number; totalLiters?: number; active: boolean; }
interface Vehicle { id: string; plate: string; model?: string; driverName?: string; }
interface Payment { id: string; amount: number; method: string; paidAt: string; recordedByName: string; note?: string; }
interface Refuel { id: string; vehiclePlate: string; filledAt: string; liters: number; amount: number;
  paymentStatus: 'paid'|'debt'; recordedByName: string; }

export default function ClientDetail() {
  const { id = '' } = useParams();
  const { t } = useTranslation();
  const nav = useNavigate();
  const hasPerm = useAuthStore((s) => s.hasPerm);

  const [vehDlg, setVehDlg] = useState(false);
  const [vehForm, setVehForm] = useState<{ plate: string; model?: string; driverName?: string }>({ plate: '' });
  /** Non-null while the dialog is editing an existing vehicle instead of adding
   *  one — the two share the form, only the submit target differs. */
  const [vehEdit, setVehEdit] = useState<Vehicle | null>(null);
  const [vehDel, setVehDel] = useState<Vehicle | null>(null);

  const openVehAdd = () => { setVehEdit(null); setVehForm({ plate: '' }); setVehDlg(true); };
  const openVehEdit = (v: Vehicle) => {
    setVehEdit(v);
    setVehForm({ plate: v.plate, model: v.model ?? '', driverName: v.driverName ?? '' });
    setVehDlg(true);
  };

  const [payDlg, setPayDlg] = useState(false);
  const [payForm, setPayForm] = useState<{ amount: number; method: 'cash'|'card'|'click'|'payme'|'oson'|'humo'|'transfer'; note?: string }>({
    amount: 0, method: 'transfer',
  });

  const client = useQuery<Client>({
    queryKey: ['client', id], queryFn: () => api.get(`/clients/${id}`).then((r) => r.data),
  });
  const vehicles = useQuery<Vehicle[]>({
    queryKey: ['client-vehicles', id], queryFn: () => api.get(`/clients/${id}/vehicles`).then((r) => r.data),
  });
  const payments = useQuery<Payment[]>({
    queryKey: ['client-payments', id], queryFn: () => api.get(`/clients/${id}/payments`).then((r) => r.data),
  });
  const refuels = useQuery<{ items: Refuel[]; total: number }>({
    queryKey: ['client-refuels', id],
    queryFn: () => api.get(`/refuels?clientId=${id}&limit=200`).then((r) => r.data),
  });

  const addVehMut = useApiMutation<typeof vehForm, Vehicle>({
    mutationFn: (p) => api.post(`/clients/${id}/vehicles`, p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['client-vehicles', id]],
    onSuccess: () => { setVehDlg(false); setVehForm({ plate: '' }); },
  });
  const updVehMut = useApiMutation<typeof vehForm, Vehicle>({
    mutationFn: (p) => api.patch(`/clients/vehicles/${vehEdit?.id}`, p).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['client-vehicles', id]],
    onSuccess: () => { setVehDlg(false); setVehEdit(null); setVehForm({ plate: '' }); },
  });
  const delVehMut = useApiMutation<string, any>({
    mutationFn: (vid) => api.delete(`/clients/vehicles/${vid}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['client-vehicles', id]],
    onSuccess: () => setVehDel(null),
  });
  const addPayMut = useApiMutation<typeof payForm, Payment>({
    mutationFn: (p) => api.post(`/clients/${id}/payments`, p).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['client-payments', id], ['client', id], ['clients-stats'], ['clients']],
    onSuccess: () => { setPayDlg(false); setPayForm({ amount: 0, method: 'transfer' }); },
  });

  if (client.isLoading) return <Text>{t('common.loading')}</Text>;
  if (!client.data) return <Text>{t('common.empty')}</Text>;
  const c = client.data;

  return (
    <Box>
      <Flex align="center" gap="3" mb="3" wrap="wrap">
        <Button variant="soft" onClick={() => nav('/clients')}><ArrowLeftIcon size={15} /> {t('common.back')}</Button>
        <Box style={{ minWidth: 0 }}>
          <Flex align="center" gap="2">
            <Heading size="6">{c.name}</Heading>
            <Badge color={c.active ? 'green' : 'gray'}>{c.active ? t('common.active') : t('common.inactive')}</Badge>
          </Flex>
          {(c.inn || c.phone) && (
            <Text size="2" color="gray">
              {[c.inn && `${t('common.inn')}: ${c.inn}`, c.phone].filter(Boolean).join('  ·  ')}
            </Text>
          )}
        </Box>
      </Flex>

      <div className="azs-kpi-row" style={{ marginBottom: 12 }}>
        <StatCard
          label={t('common.charged')}
          value={Number(c.totalCharged)}
          accent="#3b82f6"
          icon={<WalletIcon />}
        />
        <StatCard
          label={t('common.paid')}
          value={Number(c.totalPaid)}
          accent="#10b981"
          valueColor="var(--green-11)"
          icon={<MoneyIcon />}
        />
        <StatCard
          label={t('common.debt')}
          value={Number(c.balanceDebt)}
          accent="#f43f5e"
          valueColor="var(--red-11)"
          icon={<AlertIcon />}
        />
        <StatCard
          label={`${t('common.total')} ${t('common.liters')}`}
          value={Number(c.totalLiters ?? 0)}
          format={(n) => n.toFixed(2)}
          accent="#0ea5e9"
          icon={<DropletIcon />}
        />
      </div>

      <Tabs.Root defaultValue="vehicles">
        <Tabs.List>
          <Tabs.Trigger value="vehicles">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <CarIcon size={15} /> {t('common.vehicles')} ({vehicles.data?.length ?? 0})
            </span>
          </Tabs.Trigger>
          <Tabs.Trigger value="refuels">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <DropletIcon size={15} /> {t('common.refuels')} ({refuels.data?.total ?? 0})
            </span>
          </Tabs.Trigger>
          <Tabs.Trigger value="payments">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <MoneyIcon size={15} /> {t('common.payments')} ({payments.data?.length ?? 0})
            </span>
          </Tabs.Trigger>
        </Tabs.List>

        <Box mt="3">
          <Tabs.Content value="vehicles">
            <Card>
              <Flex justify="between" mb="2">
                <Heading size="3">{t('common.vehicles')}</Heading>
                {hasPerm('clients.write') && <Button size="2" onClick={openVehAdd}><PlusIcon /> {t('common.add')}</Button>}
              </Flex>
              <table className="azs-table">
                <thead><tr><th>{t('common.vehicle_plate')}</th><th>{t('common.model')}</th><th>{t('common.driver')}</th>
                  <th style={{ textAlign: 'right' }}>{t('common.actions')}</th></tr></thead>
                <tbody>
                  {(vehicles.data ?? []).map((v) => (
                    <tr key={v.id}>
                      <td className="text-mono">{v.plate}</td>
                      <td>{v.model ?? '—'}</td>
                      <td>{v.driverName ?? '—'}</td>
                      <td style={{ textAlign: 'right' }}>
                        {hasPerm('clients.write') && (
                          <Flex gap="2" justify="end">
                            <Button size="1" variant="soft" onClick={() => openVehEdit(v)}><PencilIcon size={14} /></Button>
                            <Button size="1" variant="soft" color="red" onClick={() => setVehDel(v)}><TrashIcon size={14} /></Button>
                          </Flex>
                        )}
                      </td>
                    </tr>
                  ))}
                  {(vehicles.data?.length ?? 0) === 0 && (
                    <tr><td colSpan={4} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
                  )}
                </tbody>
              </table>
            </Card>
          </Tabs.Content>

          <Tabs.Content value="refuels">
            <Card>
              <table className="azs-table">
                <thead><tr>
                  <th>{t('common.date')}</th><th>{t('common.vehicle_plate')}</th>
                  <th className="text-right">L</th>
                  <th className="text-right">{t('common.amount')}</th>
                  <th>{t('common.status')}</th><th>{t('common.recorded_by')}</th>
                </tr></thead>
                <tbody>
                  {(refuels.data?.items ?? []).map((r) => (
                    <tr key={r.id}>
                      <td>{new Date(r.filledAt).toLocaleString()}</td>
                      <td>{r.vehiclePlate}</td>
                      <td className="text-right text-mono">{Number(r.liters).toFixed(2)}</td>
                      <td className="text-right text-mono">{Number(r.amount).toLocaleString()}</td>
                      <td><Badge color={r.paymentStatus === 'paid' ? 'green' : 'red'}>{r.paymentStatus}</Badge></td>
                      <td>{r.recordedByName}</td>
                    </tr>
                  ))}
                  {(refuels.data?.items.length ?? 0) === 0 && (
                    <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
                  )}
                </tbody>
              </table>
            </Card>
          </Tabs.Content>

          <Tabs.Content value="payments">
            <Card>
              <Flex justify="between" mb="2">
                <Heading size="3">{t('common.payments')}</Heading>
                {hasPerm('clients.write') && <Button size="2" onClick={() => setPayDlg(true)}><PlusIcon /> {t('common.add_payment')}</Button>}
              </Flex>
              <table className="azs-table">
                <thead><tr>
                  <th>{t('common.date')}</th>
                  <th className="text-right">{t('common.amount')}</th>
                  <th>{t('common.method')}</th><th>{t('common.comment')}</th><th>{t('common.recorded_by')}</th>
                </tr></thead>
                <tbody>
                  {(payments.data ?? []).map((p) => (
                    <tr key={p.id}>
                      <td>{new Date(p.paidAt).toLocaleString()}</td>
                      <td className="text-right text-mono">{Number(p.amount).toLocaleString()}</td>
                      <td>{p.method ? t(`common.${p.method}`) : '—'}</td>
                      <td>{p.note ?? '—'}</td>
                      <td>{p.recordedByName}</td>
                    </tr>
                  ))}
                  {(payments.data?.length ?? 0) === 0 && (
                    <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
                  )}
                </tbody>
              </table>
            </Card>
          </Tabs.Content>

        </Box>
      </Tabs.Root>

      <Dialog.Root
        open={vehDlg}
        onOpenChange={(o) => { setVehDlg(o); if (!o) { setVehEdit(null); setVehForm({ plate: '' }); } }}
      >
        <Dialog.Content maxWidth="420px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {vehEdit ? t('common.edit') : t('common.add_vehicle')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-blue"><CarIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{vehEdit ? t('common.edit') : t('common.add_vehicle')}</Text>
              <Text as="div" size="1" color="gray">{c.name}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.vehicle_plate')}</label>
              <TextField.Root size="3" placeholder="01 A 123 BC" value={vehForm.plate}
                onChange={(e) => setVehForm({ ...vehForm, plate: e.target.value.toUpperCase() })} autoFocus />
            </div>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.model')}</label>
                <TextField.Root size="3" value={vehForm.model ?? ''} onChange={(e) => setVehForm({ ...vehForm, model: e.target.value })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.driver')}</label>
                <TextField.Root size="3" value={vehForm.driverName ?? ''} onChange={(e) => setVehForm({ ...vehForm, driverName: e.target.value })} />
              </div>
            </Grid>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button size="2" onClick={() => {
              if (!vehForm.plate) return toast.error(t('common.error'), t('common.plateRequired'));
              if (vehEdit) updVehMut.mutate(vehForm);
              else addVehMut.mutate(vehForm);
            }} disabled={addVehMut.isPending || updVehMut.isPending}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <Dialog.Root open={payDlg} onOpenChange={setPayDlg}>
        <Dialog.Content maxWidth="420px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('common.add_payment')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-green"><MoneyIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('common.add_payment')}</Text>
              <Text as="div" size="1" color="gray">{c.name}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.amount')}</label>
              <NumberField size="3" value={payForm.amount}
                onChange={(amount) => setPayForm({ ...payForm, amount })}
                autoFocus />
            </div>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.method')}</label>
              <Select.Root size="3" value={payForm.method} onValueChange={(v) => setPayForm({ ...payForm, method: v as any })}>
                <Select.Trigger />
                <Select.Content>
                  <Select.Item value="cash">{t('common.cash')}</Select.Item>
                  <Select.Item value="card">{t('common.card')}</Select.Item>
                  <Select.Item value="click">{t('common.click')}</Select.Item>
                  <Select.Item value="payme">{t('common.payme')}</Select.Item>
                  <Select.Item value="oson">{t('common.oson')}</Select.Item>
                  <Select.Item value="humo">{t('common.humo')}</Select.Item>
                  <Select.Item value="transfer">{t('common.transfer')}</Select.Item>
                </Select.Content>
              </Select.Root>
            </div>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.comment')}</label>
              <TextField.Root size="3" value={payForm.note ?? ''} onChange={(e) => setPayForm({ ...payForm, note: e.target.value })} />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button size="2" color="green" onClick={() => {
              if (payForm.amount <= 0) return toast.error(t('common.error'), t('common.amountPositive'));
              addPayMut.mutate(payForm);
            }} disabled={addPayMut.isPending}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!vehDel}
        title={t('common.deleteConfirm')}
        description={vehDel?.plate}
        destructive
        onConfirm={() => vehDel && delVehMut.mutate(vehDel.id)}
        onClose={() => setVehDel(null)}
      />
    </Box>
  );
}
