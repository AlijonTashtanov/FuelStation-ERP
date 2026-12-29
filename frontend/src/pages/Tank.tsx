import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Progress, Select, Text, TextArea, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import NumberField from '@/components/NumberField';
import StatCard from '@/components/StatCard';
import { DropletIcon, TagIcon, MoneyIcon, PlusIcon } from '@/components/statIcons';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import DateRangePicker, {
  DateRange,
  fromInputFormat,
  presetRange,
} from '@/components/DateRangePicker';
import { useUrlState } from '@/hooks/useUrlState';
import { fmtLiters, fmtTons, litersToTons, round2, round3, tonsToLiters } from '@/utils/format';

interface TankSnapshot {
  tankLiters: number;
  tankCapacityLiters: number;
  lpgLitersPerKg: number;
  pricePerLiter: number;
  /** Benzin ERP: one row per storage tank (empty on a station with none yet). */
  tanks?: {
    id: string; number: number; name: string; active: boolean;
    liters: number; capacityLiters: number; pricePerLiter: number;
    fuelCode: string | null; fuelColor: string | null;
    /** "1 kg = ? L" of the tank's product; null → the Settings coefficient. */
    litersPerKg?: number | null;
  }[];
}
interface TankEvent {
  id: string; createdAt: string;
  /** Benzin ERP: the tank this event moved + its product (snapshots). */
  tankId?: string | null; tankName?: string | null; fuelCode?: string | null;
  type: 'delivery'|'manual_adjust'|'inventory';
  liters: number; litersBefore: number; litersAfter: number; costAmount: number;
  /** Litres-per-kg coefficient snapshot at record time; NULL on legacy rows → current settings value. */
  litersPerKg?: number | string | null;
  supplier?: string|null; documentNumber?: string|null;
  authorName: string; note?: string|null;
  /** Set when this row is a reversing entry (storno) — the corrected event's
   *  syncId. Storno rows are not themselves correctable, so the action is hidden. */
  reversalOf?: string|null;
  /** A CEO-panel row this station has not booked yet: level fields are 0 and the
   *  ledger has not moved. Shown as "Yozilmoqda"; not correctable until booked. */
  pending?: boolean;
  /** Remote stock-take only: the level the director reported as measured. */
  measuredLiters?: number | string | null;
}

interface TankEventsPage {
  items: TankEvent[];
  total: number;
  page: number;
  limit: number;
}

export default function Tank() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();

  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();
  const monthDefault = useMemo(() => presetRange('month'), []);
  const range: DateRange = {
    from: fromInputFormat(sp.get('from') || monthDefault.from),
    to: fromInputFormat(sp.get('to') || monthDefault.to),
  };

  const [dlg, setDlg] = useState(false);
  // pricePerLiter is local-only — it isn't sent to the backend (which stores
  // costAmount as the total). We track it so the three fields stay in sync:
  // editing any one of (liters, pricePerLiter, costAmount) recomputes the
  // others. This avoids the "operator typed 5000 thinking per-liter, system
  // stored as total" class of bugs that produced avgCostPerLiter = 0.5.
  // pricePerTon is ALSO local-only state (not derived from pricePerLiter on
  // render): a derived value prop would fight NumberField's resync while the
  // operator is typing — round2 on the per-litre side quantises to ~18-so'm
  // steps per tonne, so the round-trip is not identity and keystrokes would
  // get snapped mid-entry. Keeping it in state means the field always shows
  // exactly what was typed; the OTHER fields are recomputed from it.
  const [form, setForm] = useState<any>({
    liters: 0,
    pricePerLiter: 0,
    pricePerTon: 0,
    costAmount: 0,
  });

  const { data: rawSnap } = useQuery<TankSnapshot>({
    queryKey: ['tank'],
    queryFn: () => api.get('/tank').then((r) => r.data),
    refetchInterval: 10_000,
  });
  // Benzin ERP: the page works on ONE selected storage tank — its level, its
  // capacity, its product's price, its history, and deliveries go into it. A
  // station with no tanks configured keeps the legacy single-tank view.
  const tanks = useMemo(() => (rawSnap?.tanks ?? []).filter((x) => x.active), [rawSnap]);
  const [pickedTankId, setPickedTankId] = useState<string | null>(null);
  const selTank = tanks.find((x) => String(x.id) === pickedTankId) ?? tanks[0] ?? null;
  const tankId = selTank ? String(selTank.id) : undefined;
  const snap: TankSnapshot | undefined =
    rawSnap && selTank
      ? {
          ...rawSnap,
          tankLiters: Number(selTank.liters),
          tankCapacityLiters: Number(selTank.capacityLiters),
          pricePerLiter: Number(selTank.pricePerLiter),
        }
      : rawSnap;
  const { data, isLoading } = useQuery<TankEventsPage>({
    queryKey: ['tank-events', range, page, limit, tankId ?? null],
    queryFn: () => api.get('/tank/events', {
      params: { from: range.from, to: range.to, page, limit, tankId },
    }).then((r) => r.data),
  });
  const events = data?.items ?? [];

  const addMut = useApiMutation<any, TankEvent>({
    mutationFn: (p) => api.post('/tank/events', p).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['tank-events'], ['tank'], ['settings'], ['fuel']],
    onSuccess: () => {
      setDlg(false);
      setForm({ liters: 0, pricePerLiter: 0, pricePerTon: 0, costAmount: 0 });
    },
  });

  // The terminal enters DELIVERIES only (the paperwork at the tank). A stock-take
  // is the director's entry from the CEO panel; corrections go through the row's
  // "Tuzatish" (storno).
  const submit = () => {
    if (!form.liters || Number(form.liters) === 0) {
      return toast.error(t('common.error'), t('tank.litersNonZero'));
    }
    // Sanity guard: a per-litre price under 100 so'm/L is almost certainly an
    // operator mistake (e.g. typed 5000 in the "total amount" field instead of
    // the per-litre price). Refuse and ask them to double-check — this exact
    // bug produced avgCostPerLiter = 0.5 once.
    if (Number(form.costAmount) > 0 && Number(form.liters) > 0) {
      const perL = Number(form.costAmount) / Number(form.liters);
      if (perL < 100) {
        return toast.error(
          t('common.error'),
          t('tank.pricePerLTooLow', { v: perL.toFixed(2) }),
        );
      }
    }
    addMut.mutate({
      type: 'delivery',
      tankId, // undefined on a station with no tanks → the legacy single tank
      liters: Number(form.liters),
      costAmount: Number(form.costAmount) || 0,
      supplier: form.supplier || undefined,
      documentNumber: form.documentNumber || undefined,
      note: form.note || undefined,
    });
  };

  // Correction (storno): the event being corrected + the dialog form. A mistaken
  // event is never edited/deleted — we POST a reversing entry so the balance
  // self-adjusts and both rows stay in history (and sync to the cloud).
  const [correctFor, setCorrectFor] = useState<TankEvent | null>(null);
  const [correctForm, setCorrectForm] = useState<{ reason: string; correctLiters: string }>({
    reason: '', correctLiters: '',
  });
  const resetCorrect = () => { setCorrectFor(null); setCorrectForm({ reason: '', correctLiters: '' }); };

  const correctMut = useApiMutation<{ id: string; body: any }, any>({
    mutationFn: (p) => api.post(`/tank/events/${p.id}/correct`, p.body).then((r) => r.data),
    successTitle: t('tank.corrected'),
    invalidate: [['tank-events'], ['tank'], ['settings']],
    onSuccess: resetCorrect,
  });

  const submitCorrect = () => {
    if (!correctForm.reason.trim()) {
      return toast.error(t('common.error'), t('tank.correctReasonRequired'));
    }
    const body: any = { reason: correctForm.reason.trim() };
    if (correctForm.correctLiters !== '' && Number(correctForm.correctLiters) !== 0) {
      body.correctLiters = Number(correctForm.correctLiters);
    }
    correctMut.mutate({ id: correctFor!.id, body });
  };

  // Clamp to [0, 100]: the level is an unclamped ledger balance and can go
  // negative (deficit) — the bar bottoms out at 0, the litre figure keeps the sign.
  const pct = snap?.tankCapacityLiters
    ? Math.min(100, Math.max(0, (Number(snap.tankLiters) / Number(snap.tankCapacityLiters)) * 100))
    : 0;
  const deficit = Number(snap?.tankLiters ?? 0) < 0;
  // Litres ↔ tonnes coefficient (invoice-style "1 kg = ? L") of the SELECTED
  // tank's product — petrol and diesel differ — else the Settings one (the
  // legacy tank / a product with none set). The dialog's tonne/price-per-tonne
  // fields are DERIVED views: the backend still receives litres + total cost.
  const coef = Number(selTank?.litersPerKg) || Number(snap?.lpgLitersPerKg) || 1.85;
  // Whole-litre display for the KPI cards ("30,000" not "30,000.00") — the
  // history table below keeps full 2-decimal precision for reconciliation.
  const fmtL0 = (n: number | string | null | undefined) =>
    Math.round(Number(n ?? 0)).toLocaleString();
  // Compact litres for glance summaries: grouped, trailing ".00" dropped
  // (1200 → "1,200") but real fractions kept (1200.5 → "1,200.5"). The history
  // table keeps fixed 2dp via fmtLiters for reconciliation.
  const fmtLc = (n: number | string | null | undefined) =>
    Number(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 });

  // A delivery that would push the level past the physical tank capacity is
  // almost always a mistyped amount — surface a soft, non-blocking warning
  // under the litres/tonnes row (recomputed every keystroke via form.liters;
  // the tonne field recomputes litres too, so this one check covers both).
  // Grounded on the configured capacity (default 10,000 L); skipped when
  // capacity is unset (0) or the entry is not a positive delivery.
  const enteredL = Number(form.liters) || 0;
  const projectedAfterL = (Number(snap?.tankLiters) || 0) + enteredL;
  const overCapacity =
    Number(snap?.tankCapacityLiters) > 0 &&
    enteredL > 0 &&
    projectedAfterL > Number(snap?.tankCapacityLiters);

  // Correction re-entry: a magnitude beyond the physical tank capacity is almost
  // always a mistyped amount. Non-blocking warning only — negative is NOT blocked
  // here (correcting a negative manual_adjust/inventory row is legitimate; the
  // re-entry is booked as `liters: cl` verbatim, see TankService.correct).
  const correctTooLarge =
    Number(snap?.tankCapacityLiters) > 0 &&
    Math.abs(Number(correctForm.correctLiters) || 0) > Number(snap?.tankCapacityLiters);

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Flex align="center" gap="3" wrap="wrap">
          <Heading size="6">{t('menu.tank')}</Heading>
          {tanks.length > 0 && selTank && (
            <Select.Root size="3" value={String(selTank.id)} onValueChange={setPickedTankId}>
              <Select.Trigger aria-label={t('fuel.selectTank')} />
              <Select.Content>
                {tanks.map((x) => (
                  <Select.Item key={x.id} value={String(x.id)}>
                    №{x.number} — {x.name}{x.fuelCode ? ` · ${x.fuelCode}` : ''}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          )}
        </Flex>
        {hasPerm('tank.write') && <Button onClick={() => setDlg(true)}><PlusIcon /> {t('tank.addEvent')}</Button>}
      </Flex>

      <Grid columns="3" gap="3" mb="3">
        <div className="azs-kpi">
          <div className="azs-kpi__head">
            <span className="azs-kpi__chip" style={{ background: '#3b82f622', color: '#3b82f6' }}>
              <DropletIcon />
            </span>
            <span className="azs-kpi__label">{t('tank.currentLevel')}</span>
          </div>
          {/* Litres AND tonnes both value-sized — the tonne figure is what gets
              reconciled against supplier invoices, so it must be readable at a
              glance, not a footnote. */}
          <Flex align="baseline" gap="3" wrap="wrap">
            <div className="azs-kpi__value" style={deficit ? { color: 'var(--red-11)' } : undefined}>
              {fmtL0(snap?.tankLiters)}<span className="unit">L</span>
            </div>
            <div className="azs-kpi__value" style={{ fontSize: 18, color: deficit ? 'var(--red-11)' : 'var(--blue-11)' }}>
              {fmtTons(litersToTons(snap?.tankLiters, coef))}<span className="unit">t</span>
            </div>
          </Flex>
          <Progress value={pct} />
          <div className="azs-kpi__sub">
            {pct.toFixed(1)}% — {t('common.tankCapacity')}: {fmtL0(snap?.tankCapacityLiters)} L ({fmtTons(litersToTons(snap?.tankCapacityLiters, coef))} t)
          </div>
        </div>
        {/* Price card carries BOTH quote forms (per litre for the pump, per
            tonne for supplier paperwork) plus the coefficient — instead of one
            lonely number in an otherwise empty card. */}
        <div className="azs-kpi">
          <div className="azs-kpi__head">
            <span className="azs-kpi__chip" style={{ background: '#f59e0b22', color: '#f59e0b' }}>
              <TagIcon />
            </span>
            <span className="azs-kpi__label">{t('common.price')}</span>
          </div>
          <div className="azs-kpi__value">
            {Math.round(Number(snap?.pricePerLiter ?? 0)).toLocaleString()}
            <span className="unit">{t('common.currencyUnit')}/L</span>
          </div>
          <div className="azs-kpi__value" style={{ fontSize: 18, color: 'var(--amber-11)' }}>
            {Math.round(Number(snap?.pricePerLiter ?? 0) * coef * 1000).toLocaleString()}
            <span className="unit">{t('common.currencyUnit')}/t</span>
          </div>
          <div className="azs-kpi__sub">1 kg = {coef} L · 1 t = {fmtL0(coef * 1000)} L</div>
        </div>
        <StatCard
          label={t('common.current_tank_level')}
          value={Number(snap?.tankLiters ?? 0) * Number(snap?.pricePerLiter ?? 0)}
          accent="#10b981"
          icon={<MoneyIcon />}
          sub={`${fmtL0(snap?.tankLiters)} L × ${Math.round(Number(snap?.pricePerLiter ?? 0)).toLocaleString()} ${t('common.currencyUnit')}`}
        />
      </Grid>

      <Card mb="3">
        <Flex className="azs-filter-row" gap="3" align="center" wrap="wrap">
          <DateRangePicker
            value={range}
            onChange={(r) => update({ from: r.from, to: r.to, page: undefined })}
          />
        </Flex>
      </Card>

      <Card>
        <Heading size="3" mb="2">{t('common.history')}</Heading>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead><tr>
              <th>{t('common.time')}</th><th>{t('common.type')}</th>
              <th className="text-right">{t('common.litr')}</th>
              <th className="text-right">{t('common.before')}</th>
              <th className="text-right">{t('common.after')}</th>
              <th className="text-right">{t('common.price')}</th>
              <th>{t('tank.supplier')}</th><th>{t('common.document')}</th><th>{t('common.author')}</th><th>{t('common.comment')}</th>
              {hasPerm('tank.write') && <th className="text-right">{t('common.actions')}</th>}
            </tr></thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td>{new Date(e.createdAt).toLocaleString()}</td>
                  <td>
                    <Badge color={e.type === 'delivery' ? 'green' : e.type === 'inventory' ? 'blue' : 'amber'}>
                      {t(`tank.${e.type === 'manual_adjust' ? 'manualAdjust' : e.type}`)}
                    </Badge>
                    {/* A CEO-panel row not booked here yet: the ledger has not
                        moved, so its level columns are shown blank below. */}
                    {e.pending && (
                      <Badge color="amber" variant="soft" style={{ marginLeft: 6 }}>{t('tank.pending')}</Badge>
                    )}
                  </td>
                  <td className="text-right text-mono" style={{ color: Number(e.liters) >= 0 ? 'var(--green-11)' : 'var(--red-11)' }}>
                    {e.pending && e.type === 'inventory' && e.measuredLiters != null ? (
                      /* Pending stock-take: no delta yet — show the reported reading. */
                      <span style={{ color: 'var(--gray-11)' }}>→ {fmtLiters(e.measuredLiters)}</span>
                    ) : (
                      <>
                        {Number(e.liters) >= 0 ? '+' : ''}{fmtLiters(e.liters)}
                        {/* Tonnes at the coefficient IN FORCE when the row was
                            written — a later seasonal change never rewrites
                            delivered history. Legacy NULL rows fall back to the
                            1.85 default INSIDE litersToTons — the same fallback
                            the CEO panel applies, so owner and operator always
                            reconcile identical tonne figures. */}
                        <div style={{ fontSize: 12, color: 'var(--gray-11)' }}>
                          {Number(e.liters) >= 0 ? '+' : ''}{fmtTons(litersToTons(e.liters, e.litersPerKg))} t
                        </div>
                      </>
                    )}
                  </td>
                  <td className="text-right text-mono" style={{ color: 'var(--gray-11)' }}>
                    {e.pending ? '—' : fmtLiters(e.litersBefore)}
                  </td>
                  <td className="text-right text-mono" style={{ fontWeight: 600 }}>
                    {e.pending ? '—' : (
                      <>
                        {fmtLiters(e.litersAfter)}
                        <div style={{ fontSize: 12, fontWeight: 400, color: 'var(--gray-11)' }}>
                          {fmtTons(litersToTons(e.litersAfter, e.litersPerKg))} t
                        </div>
                      </>
                    )}
                  </td>
                  <td className="text-right text-mono">{Number(e.costAmount).toLocaleString()}</td>
                  <td>{e.supplier ?? '—'}</td>
                  <td>{e.documentNumber ?? '—'}</td>
                  <td>{e.authorName}</td>
                  <td>{e.note ?? '—'}</td>
                  {hasPerm('tank.write') && (
                    <td className="text-right">
                      {e.pending ? (
                        <Text size="1" color="gray">{t('tank.pending')}</Text>
                      ) : e.reversalOf == null ? (
                        <Button size="1" variant="soft" color="amber" onClick={() => setCorrectFor(e)}>
                          ↩ {t('tank.correct')}
                        </Button>
                      ) : (
                        <Text size="1" color="gray">{t('tank.stornoRow')}</Text>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {events.length === 0 && (
                <tr><td colSpan={hasPerm('tank.write') ? 11 : 10} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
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

      <Dialog.Root
        open={dlg}
        onOpenChange={(o) => {
          setDlg(o);
          if (!o) setForm({ type: 'delivery', liters: 0, pricePerLiter: 0, pricePerTon: 0, costAmount: 0 });
        }}
      >
        <Dialog.Content maxWidth="460px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('tank.addEvent')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-blue"><DropletIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('tank.addEvent')}</Text>
              <Text as="div" size="1" color="gray">{t('menu.tank')}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            {/* The terminal enters DELIVERIES only (the paperwork at the tank), so
                there is no type picker. A stock-take is the director's entry from
                the CEO panel; corrections go through the row's "Tuzatish"
                (storno), which writes the manual_adjust rows itself with a reason
                and an audit link. */}
            {/* Litres and tonnes are the SAME quantity through the settings
                coefficient — editing either recomputes the other (and the
                total). Only litres + total cost are sent to the backend. */}
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.liters')} (L)</label>
                <NumberField
                  size="3"
                  nonNegative
                  value={form.liters}
                  onChange={(liters) => {
                    const price = Number(form.pricePerLiter) || 0;
                    setForm({
                      ...form,
                      liters,
                      costAmount: +(liters * price).toFixed(2),
                    });
                  }}
                  autoFocus
                />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.tons')} (t)</label>
                <NumberField
                  size="3"
                  nonNegative
                  value={round3(litersToTons(form.liters, coef))}
                  onChange={(tons) => {
                    const liters = round2(tonsToLiters(tons, coef));
                    const price = Number(form.pricePerLiter) || 0;
                    setForm({
                      ...form,
                      liters,
                      costAmount: +(liters * price).toFixed(2),
                    });
                  }}
                />
              </div>
            </Grid>
            {overCapacity && (
              <span className="azs-form-hint" style={{ color: 'var(--red-11)' }}>
                ⚠ {t('tank.overCapacityWarn', {
                  after: fmtLc(projectedAfterL),
                  capacity: fmtLc(Number(snap?.tankCapacityLiters)),
                  over: fmtLc(projectedAfterL - Number(snap?.tankCapacityLiters)),
                })}
              </span>
            )}
            <span className="azs-form-hint">
              {t('common.for_delivey_active_and_for_manual_adjust_negative')} · 1 t = {fmtL0(tonsToLiters(1, coef))} L
            </span>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.price')} (1 L)</label>
                <NumberField
                  size="3"
                  nonNegative
                  value={form.pricePerLiter}
                  onChange={(price) => {
                    const liters = Number(form.liters) || 0;
                    setForm({
                      ...form,
                      pricePerLiter: price,
                      pricePerTon: round2(price * coef * 1000),
                      costAmount: +(liters * price).toFixed(2),
                    });
                  }}
                />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.price')} (1 t)</label>
                <NumberField
                  size="3"
                  nonNegative
                  value={form.pricePerTon}
                  onChange={(priceT) => {
                    // Supplier invoices quote per tonne — derive per-litre back
                    // (canonical: 1 t = coef × 1000 litres) and keep the total
                    // in sync. The typed per-tonne value itself is kept
                    // verbatim in state (see form comment).
                    const price = round2(priceT / (coef * 1000));
                    const liters = Number(form.liters) || 0;
                    setForm({
                      ...form,
                      pricePerTon: priceT,
                      pricePerLiter: price,
                      costAmount: +(liters * price).toFixed(2),
                    });
                  }}
                />
              </div>
            </Grid>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.amount')} (UZS)</label>
              <NumberField
                size="3"
                nonNegative
                value={form.costAmount}
                onChange={(cost) => {
                  // Operator overrode the total — derive per-liter (and per-tonne)
                  // back so all fields stay consistent.
                  const liters = Number(form.liters) || 0;
                  const price = liters > 0 ? +(cost / liters).toFixed(2) : 0;
                  setForm({
                    ...form,
                    costAmount: cost,
                    pricePerLiter: price,
                    pricePerTon: round2(price * coef * 1000),
                  });
                }}
              />
            </div>
            {Number(form.liters) > 0 && Number(form.pricePerLiter) > 0 && (
              <span className="azs-form-hint">
                {Number(form.liters).toLocaleString()} L ({fmtTons(litersToTons(form.liters, coef))} t) × {Number(form.pricePerLiter).toLocaleString()} = {Number(form.costAmount).toLocaleString()} UZS
              </span>
            )}
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('tank.supplier')}</label>
                <TextField.Root size="3" value={form.supplier ?? ''}
                  onChange={(e) => setForm({ ...form, supplier: e.target.value })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('tank.documentNumber')}</label>
                <TextField.Root size="3" value={form.documentNumber ?? ''}
                  onChange={(e) => setForm({ ...form, documentNumber: e.target.value })} />
              </div>
            </Grid>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.comment')}</label>
              <TextField.Root size="3" value={form.note ?? ''}
                onChange={(e) => setForm({ ...form, note: e.target.value })} />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={submit} size="2" disabled={addMut.isPending}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Correction (storno) dialog — reverses a mistaken event, optionally
          re-entering the correct quantity. Reason is required. */}
      <Dialog.Root open={!!correctFor} onOpenChange={(o) => { if (!o) resetCorrect(); }}>
        <Dialog.Content maxWidth="480px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('tank.correctTitle')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-amber"><DropletIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('tank.correctTitle')}</Text>
              <Text as="div" size="1" color="gray">{t('menu.tank')}</Text>
            </div>
          </div>

          {correctFor && (
            <div className="azs-form-fields" style={{ marginTop: 20, gap: 20 }}>
              {/* Original event — read-only context for what is being reversed.
                  Stacked (not a cramped wrapping row): type + amount on one line,
                  when/who muted underneath. */}
              <Card variant="surface">
                <Text as="div" size="1" color="gray" mb="2">{t('tank.original')}</Text>
                <Flex align="center" gap="3" mb="1">
                  <Badge size="2" color={correctFor.type === 'delivery' ? 'green' : correctFor.type === 'inventory' ? 'blue' : 'amber'}>
                    {t(`tank.${correctFor.type === 'manual_adjust' ? 'manualAdjust' : correctFor.type}`)}
                  </Badge>
                  <Text size="5" weight="bold" className="text-mono" style={{ color: Number(correctFor.liters) >= 0 ? 'var(--green-11)' : 'var(--red-11)' }}>
                    {Number(correctFor.liters) >= 0 ? '+' : ''}{fmtLc(correctFor.liters)} L
                  </Text>
                </Flex>
                <Text as="div" size="1" color="gray">
                  {new Date(correctFor.createdAt).toLocaleString()} · {correctFor.authorName}
                </Text>
              </Card>

              {/* Optional: replace with the right amount in one action. Empty =
                  pure reversal. Placed above the reason so the flow reads
                  "what's wrong → what's right → why". */}
              <div className="azs-form-field">
                <label className="azs-form-label">{t('tank.correctValue')}</label>
                {/* Litres and tonnes are the SAME quantity via the settings
                    coefficient — editing either recomputes the other. Only
                    `correctLiters` is sent to the backend; tonne is a derived
                    view. Negative stays allowed (correcting a negative adjust). */}
                <Grid columns="2" gap="3">
                  <div className="azs-form-field">
                    <label className="azs-form-label">{t('common.liters')} (L)</label>
                    <NumberField
                      size="3"
                      value={correctForm.correctLiters === '' ? 0 : Number(correctForm.correctLiters)}
                      onChange={(v) => setCorrectForm({ ...correctForm, correctLiters: v === 0 ? '' : String(v) })}
                    />
                  </div>
                  <div className="azs-form-field">
                    <label className="azs-form-label">{t('common.tons')} (t)</label>
                    <NumberField
                      size="3"
                      value={round3(litersToTons(Number(correctForm.correctLiters) || 0, coef))}
                      onChange={(tons) => {
                        const liters = round2(tonsToLiters(tons, coef));
                        setCorrectForm({ ...correctForm, correctLiters: liters === 0 ? '' : String(liters) });
                      }}
                    />
                  </div>
                </Grid>
                {correctTooLarge && (
                  <span className="azs-form-hint" style={{ color: 'var(--red-11)' }}>
                    ⚠ {t('tank.correctTooLarge', {
                      v: fmtLc(Number(correctForm.correctLiters)),
                      capacity: fmtLc(Number(snap?.tankCapacityLiters)),
                    })}
                  </span>
                )}
                <span className="azs-form-hint">{t('tank.correctValueHint')}</span>
              </div>

              {/* Reason — required, at the bottom (last thing before confirm). A
                  textarea gives room for a real explanation. */}
              <div className="azs-form-field">
                <label className="azs-form-label">{t('tank.correctReason')} *</label>
                <TextArea
                  size="3"
                  rows={3}
                  placeholder={t('tank.correctReasonPlaceholder')}
                  value={correctForm.reason}
                  onChange={(e) => setCorrectForm({ ...correctForm, reason: e.target.value })}
                />
              </div>
            </div>
          )}

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={submitCorrect} size="2" color="amber" disabled={correctMut.isPending || !correctForm.reason.trim()}>
              {t('tank.correct')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </Box>
  );
}
