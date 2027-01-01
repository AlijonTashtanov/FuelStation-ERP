import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  Badge,
  Box,
  Button,
  Card,
  Flex,
  Grid,
  Heading,
  Progress,
  Text,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { getSocket } from '@/api/socket';
import FillingOrderModal from '@/components/FillingOrderModal';
import ShiftDetailModal from '@/components/ShiftDetailModal';
import LiveNumber from '@/components/LiveNumber';
import { useAuthStore } from '@/store/auth';
import type { PAY_METHOD } from '@/types';
import { useApiMutation } from '@/hooks/useApiMutation';
import { useColumnCounter } from '@/hooks/useColumnCounter';
import { toast } from '@/store/toast';
import { fmt902, fmtLiveAmount, fmtLiveLiters, fmtTons, litersToTons, PETROL_LITERS_PER_KG } from '@/utils/format';
import { isShiftStale } from '@/utils/shift';
import { AlertIcon, PlayIcon, PowerIcon } from '@/components/statIcons';

interface FuelColumn {
  id: string;
  number: number;
  name: string;
  active: boolean;
  connected: boolean;
  status: 'idle' | 'filling' | 'paused' | 'error';
  liveLiters: number;
  liveAmount: number;
  /** A fill already booked by itself (terminal fill, hang-up), shown until cleared. */
  lastFill?: { liters: number; amount: number; at: string } | null;
  comPort: string;
  /** Benzin ERP: the product this nozzle sells and the price it sells at (from
   *  GET /columns). All null on a nozzle with no fuel type — it then prices from
   *  the legacy settings price. */
  fuelCode?: string | null;
  fuelName?: string | null;
  fuelColor?: string | null;
  pricePerLiter?: number | null;
  dispenserNumber?: number | null;
  nozzleNumber?: number | null;
  /** Active fill ORDER (target the operator entered in the modal). Shown on the
   *  card while the fill runs with the modal closed; cleared at Sbros. */
  orderLiters: number | null;
  orderAmount: number | null;
  orderFull: boolean;
  /** A limit dose armed on the firmware but not yet dispensed (0 L stall): the card
   *  looks idle but a keypad Pusk would run it. Lets the modal offer Resume/Cancel. */
  doseArmed?: boolean;
  /** The dose the operator set on the pult keypad / the TRK, or the dose of a fill
   *  that is not the ERP's order (pump protocol v1.3). Display only, and a SEPARATE
   *  field: nothing that keys on orderLiters (the modal's dose-reached logic, the
   *  progress tint) sees it. null = none, or the column's device cannot tell. */
  pultDose?: { state: 'entry' | 'fill'; unit: 'liters' | 'sum'; value: number } | null;
  /** Locked for the terminal (Columns → «Terminaldan quyishga ruxsat» off): the
   *  nozzle is lifted and no ERP order stands. */
  needsOrder?: boolean;
  /** The column's device can arm a sum dose (protocol v1.3, capability SUM_DOSE). */
  sumDoseSupported?: boolean;
}

interface Shift {
  id: string;
  status: 'open' | 'closing' | 'closed';
  openedByName: string;
  openedAt: string;
  totalAmount: number;
  totalLiters: number;
  totalTransactions: number;
}

interface TankInfo {
  tankLiters: number;
  tankCapacityLiters: number;
  lpgLitersPerKg: number;
  pricePerLiter: number;
  minFillLiters: number;
  maxFillLiters: number;
  /** Benzin ERP: the real stock — one row per storage tank. Empty/absent on a
   *  station with no tanks configured (the legacy single-tank fields apply). */
  tanks?: {
    id: string;
    number: number;
    name: string;
    liters: number;
    capacityLiters: number;
    minLevelLiters: number;
    fuelCode: string | null;
    fuelColor: string | null;
    /** "1 kg = ? L" of the tank's product; null → the Settings coefficient. */
    litersPerKg?: number | null;
    active: boolean;
  }[];
}

/**
 * One pump card. Memoised so a per-second tick (which replaces the columns
 * array but keeps UNCHANGED column objects by reference) re-renders ONLY the
 * column that actually changed — not all N cards. On the weak kiosk monoblock
 * this is the difference between a smooth fill and a UI freeze when several
 * columns dispense at once. Props are kept primitive/stable (the 902 value, not
 * the whole counters map; a useCallback'd onOpen) so the memo comparison holds.
 */
const ColumnCard = memo(function ColumnCard({
  column: c,
  currency,
  pricePerLiter,
  onOpen,
  t,
}: {
  column: FuelColumn;
  currency: string;
  /** Settings price — only to read a pult SUM dose as litres (see doseDone). */
  pricePerLiter: number;
  onOpen: (c: FuelColumn) => void;
  t: TFunction;
}) {
  const qc = useQueryClient();
  // Highlight the litr/summa readout while a fill is active: green while
  // dispensing, amber once it's finished and sitting on the tablo (awaiting
  // Sbros), nothing at clean idle.
  const filling = c.status === 'filling';
  const onTablo = !filling && (Number(c.liveLiters) > 0 || Number(c.liveAmount) > 0);
  const booked = !filling && !onTablo ? (c.lastFill ?? null) : null;
  const canSbros = useAuthStore((s) => s.hasPerm('sales.write'));
  const clearMut = useApiMutation<void, unknown>({
    mutationFn: () => api.post(`/columns/${c.id}/clear-last-fill`).then((r) => r.data),
    invalidate: [['columns']],
  });
  // Left-to-right fill-progress tint while dispensing. Deliberately zero-cost
  // for the GPU-less kiosk: ONE absolutely-positioned div whose scaleX simply
  // steps on each tick re-render (~3/s during a fill) — no CSS animation, no
  // transition, no timers, so nothing renders between ticks. A dosed (limit)
  // order — or a dose set on the pult / the TRK (`doseTarget` below) — fills
  // proportionally to its target; a full-tank / targetless fill shows the
  // fully-tinted card.
  const fillTarget = !c.orderFull && c.orderLiters != null ? Number(c.orderLiters) : null;
  // A dose that REACHED its target and sits on the tablo (awaiting Sbros) is tinted
  // light green; a fill stopped short of it, or a targetless fill, keeps the amber
  // "needs a look" tint. The target is the ERP order's litres, else the dose the
  // operator set on the pult / the TRK — a sum dose read as the litres it buys at the
  // settings price, floored to 0.01 L exactly as the order dialog and the pump do.
  // Display only (the sale never depends on it).
  const pultTarget =
    c.pultDose && c.pultDose.state === 'fill'
      ? c.pultDose.unit === 'liters'
        ? Number(c.pultDose.value)
        : pricePerLiter > 0
          ? Math.floor((Number(c.pultDose.value) / pricePerLiter) * 100) / 100
          : null
      : null;
  const doseTarget = fillTarget ?? pultTarget;
  const doseDone = onTablo && doseTarget != null && doseTarget > 0 && Number(c.liveLiters) + 0.005 >= doseTarget;
  const fillPct = !filling ? 0 : doseTarget && doseTarget > 0 ? Math.min(1, Number(c.liveLiters) / doseTarget) : 1;
  // Ticks arrive irregularly (300 ms polls emitted only on change + serial
  // jitter across columns), so chasing each tick with a short fixed transition
  // glides-freezes-glides. Instead: estimate the flow rate (smoothed L/s) and
  // on every tick re-aim the bar at the PREDICTED position 2 s ahead with a
  // 2 s linear transition. The browser restarts each tween from the bar's
  // CURRENT position, so motion is one continuous glide, speed re-calibrated
  // ~3×/s, and it keeps moving through tick gaps of up to 2 s. Still zero
  // per-frame JS — one CSS transition on one small layer.
  const liveL = Number(c.liveLiters);
  const flow = useRef({ t: 0, liters: 0, lps: 0 });
  useEffect(() => {
    if (!filling) {
      flow.current = { t: 0, liters: 0, lps: 0 };
      return;
    }
    const now = performance.now();
    const f = flow.current;
    if (f.t > 0 && liveL > f.liters && now > f.t) {
      const inst = ((liveL - f.liters) * 1000) / (now - f.t);
      f.lps = f.lps > 0 ? f.lps * 0.6 + inst * 0.4 : inst; // smooth the estimate
    }
    f.t = now;
    f.liters = liveL;
  }, [liveL, filling]);
  const LOOKAHEAD_MS = 2000;
  let barScale = fillPct;
  let barTransition = 'transform 0.45s linear';
  if (filling && doseTarget && doseTarget > 0 && flow.current.lps > 0.02) {
    barScale = Math.min(1, (liveL + flow.current.lps * (LOOKAHEAD_MS / 1000)) / doseTarget);
    barTransition = `transform ${LOOKAHEAD_MS}ms linear`;
  }
  const valueStyle: CSSProperties =
    filling || onTablo || booked
      ? {
          marginTop: 5,
          background: filling ? 'var(--green-5)' : doseDone || booked ? 'var(--green-4)' : 'var(--amber-5)',
          borderRadius: 6,
          padding: '2px 10px',
          display: 'inline-block',
          transition: 'background 0.2s',
        }
      : { marginTop: 5 };
  // 902 (pult lifetime): read ONCE at CLEAN IDLE (idle + connected + no dose on
  // the tablo — the pump only answers a counter read there). Re-read after a fill
  // via the parent's `completed` invalidate. No polling.
  const cleanIdle =
    c.status === 'idle' && c.connected && Number(c.liveLiters) === 0 && Number(c.liveAmount) === 0;
  const { data: counter, isFetching: counterFetching } = useColumnCounter(c.id, cleanIdle);
  // One auto-retry per clean-idle ENTRY (reconnect / power-cycle recovery): a
  // cached FAILED read (lifetimeLiters null) would otherwise stick forever
  // (staleTime Infinity) and keep the warning up until a manual click. Guarded
  // to the transition, so a still-failing pump is probed once, never in a loop.
  const prevCleanIdleRef = useRef(false);
  useEffect(() => {
    const entered = cleanIdle && !prevCleanIdleRef.current;
    prevCleanIdleRef.current = cleanIdle;
    if (entered && counter && counter.lifetimeLiters == null) {
      qc.invalidateQueries({ queryKey: ['columns', c.id, 'counter'] });
    }
  }, [cleanIdle, counter, qc, c.id]);
  // Card tint by state. Applied via Radix's OWN surface variable (not just
  // `background`): the Card surface variant paints an inset ::before layer
  // with --card-background-color, and with `isolation: isolate` on the card
  // (needed for the fill bar) that layer sits ABOVE a plain background — a
  // raw `background:` alone renders invisible (looked white).
  // Only the SPECIAL states get a tint; a plain idle/disconnected card keeps
  // the default Radix surface (undefined → variable not set).
  const cardBg =
    c.status === 'filling'
      ? 'var(--green-3)'
      : c.status === 'error'
        ? 'var(--red-3)'
        : onTablo && c.connected
          ? // finished, price on the tablo, awaiting Sbros — very light yellow, or
            // very light green when the dose reached its target (doseDone).
            // Theme-dependent shades (dark needs a step LIGHTER than the card
            // surface) — defined in global.css on .azs-pump-card.
            doseDone
            ? 'var(--azs-done-green)'
            : 'var(--azs-done-amber)'
          : undefined;
  return (
    <Card
      className="azs-pump-card"
      onClick={() => onOpen(c)}
      style={{
        borderLeft: `4px solid ${
          c.status === 'filling'
            ? 'var(--green-9)'
            : c.status === 'error'
              ? 'var(--red-9)'
              : onTablo && c.connected
                ? // finished fill awaiting Sbros — dark orange to match the amber
                  // tint background and flag "needs action" at a glance; green
                  // when the dose reached its target (doseDone).
                  doseDone
                  ? 'var(--green-9)'
                  : '#ff8f00'
                : c.connected
                  ? 'var(--blue-9)'
                  : 'var(--gray-6)'
        }`,
        background: cardBg,
        // Radix Card surface layer — see cardBg comment above.
        ['--card-background-color' as string]: cardBg,
        cursor: 'pointer',
        transition: 'box-shadow 0.15s',
        padding: 15,
        minHeight: 150,
        // Force a stacking context so the negative-z fill bar below paints
        // ABOVE this card's own background but UNDER all card content.
        isolation: 'isolate',
      }}
    >
      {filling && (
        <div
          aria-hidden
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: -1,
            pointerEvents: 'none',
            // Dosed fill (an ERP order or a pult / TRK dose): brighter toward
            // the leading edge (the gradient scales WITH the bar, so the
            // "front" always glows). Full-tank / targetless: the bar sits
            // static at 100%, where a glowing edge just looks like a stripe —
            // flat light green instead.
            background: doseTarget
              ? 'linear-gradient(to right, var(--green-a2), var(--green-a4) 80%, var(--green-a6))'
              : 'var(--green-a1)',
            transform: `scaleX(${barScale})`,
            transformOrigin: 'left',
            transition: barTransition,
            willChange: 'transform',
          }}
        />
      )}
      <Flex justify="between" align="start">
        <Flex align="center" gap="4">
          <Heading size="4">№{c.number}</Heading>
          {c.fuelCode && (
            <span
              title={c.fuelName ?? c.fuelCode}
              style={{
                background: c.fuelColor ?? 'var(--accent-9)',
                color: '#fff',
                borderRadius: 6,
                padding: '2px 8px',
                fontSize: 13,
                fontWeight: 700,
                whiteSpace: 'nowrap',
              }}
            >
              {c.fuelCode}
              {pricePerLiter > 0 ? ` · ${pricePerLiter.toLocaleString()}` : ''}
            </span>
          )}
          <Text
            size="2"
            color={c.connected && c.status !== 'filling' && c.doseArmed ? 'red' : 'gray'}
          >
            <span
              className={`led ${
                c.connected
                  ? c.status === 'filling'
                    ? 'led-green'
                    : c.doseArmed
                      ? 'led-red'
                      : 'led-amber'
                  : 'led-gray'
              }`}
            />
            {c.connected
              ? // A limit dose armed on the firmware but 0 L dispensed (0 L stall):
                // the pump reports idle, but a keypad Pusk would run the dose. Show
                // «Doza bor» instead of «Bo'sh» so the operator knows it's not empty.
                // Mutually exclusive with on-tablo (doseArmed ⟹ 0 L; on-tablo ⟹ >0 L).
                c.status !== 'filling' && c.doseArmed
                ? t('dashboard.doseArmedStatus')
                : t(`dashboard.${c.status}`)
              : t('dashboard.noActive')}
          </Text>
        </Flex>
        <Badge color={c.connected ? 'green' : 'gray'}>
          {c.connected ? t('common.connected') : t('common.disconnected')}
        </Badge>
      </Flex>
      {/* Active order — the dose the operator entered in the modal. Shown from the
          instant the fill is commanded and kept visible until Sbros, driven ONLY by
          the backend-staged order (orderLiters/orderFull, which the bus clears at
          Sbros). We deliberately do NOT hide it on "idle + 0 L + 0 amount": a fill
          can stall at 0 L — valve fault, early Stop, no flow — with the order still
          live on the tablo (not yet Sbros'd). The operator must keep seeing the
          ordered litres/summa in that state so they don't lose track of what was
          ordered. The badge is cleared at Sbros by the socket tick / completed
          handlers and the post-Sbros /columns refetch (see FillingOrderModal.sbros).
          When there's no order the badge is kept in the layout with
          visibility:hidden so the card height never jumps as fills start/finish.
          With no ERP order, the same slot shows the dose the operator set on the pult
          keypad / the TRK (pump protocol v1.3, blue) — typed and not started, or the
          dose of their own fill. It is information, not an order. */}
      <Flex justify="between" align="end" gap="2">
      {(() => {
        const showOrder = c.orderFull || c.orderLiters != null;
        const pult = !showOrder && c.pultDose ? c.pultDose : null;
        const needsOrder = !showOrder && c.connected && c.needsOrder;
        const saved = !showOrder && !needsOrder && !pult ? booked : null;
        return (
          <Badge
            color={needsOrder ? 'red' : pult ? 'blue' : 'green'}
            variant={needsOrder ? 'solid' : 'soft'}
            size="3"
            mt="4"
            radius="full"
            style={{ fontSize: 15, visibility: showOrder || needsOrder || pult || saved ? 'visible' : 'hidden' }}
          >
            {showOrder
              ? c.orderFull
                ? t('dashboard.fillFully')
                : `${t('dashboard.orderLabel')}: ${Number(c.orderLiters).toFixed(2)} L` +
                  (c.orderAmount != null
                    ? ` · ${Number(c.orderAmount).toLocaleString()} ${currency}`
                    : '')
              : needsOrder
                ? t('dashboard.needsOrder')
              : pult
                ? `${t('dashboard.pultDoseLabel')}: ${
                    pult.unit === 'sum'
                      ? `${Number(pult.value).toLocaleString()} ${currency}`
                      : `${Number(pult.value).toFixed(2)} L`
                  }`
                : saved
                  ? `✓ ${t('dashboard.lastFillSaved')} · ${new Date(saved.at).toTimeString().slice(0, 5)}`
                : ' '}
          </Badge>
        );
      })()}
      {booked && canSbros && (
        <Button
          size="2"
          variant="soft"
          color="amber"
          disabled={clearMut.isPending}
          onClick={(e) => { e.stopPropagation(); clearMut.mutate(); }}
        >
          {t('dashboard.lastFillClear')}
        </Button>
      )}
      </Flex>
      <Flex gap="5" mt="4">
        <div>
          <Text size="3" color="gray">
            {t('common.liters')}
          </Text>
          <Heading size="6" style={valueStyle}>
            <LiveNumber value={booked ? Number(booked.liters) : Number(c.liveLiters)} format={fmtLiveLiters} />
          </Heading>
        </div>
        <div>
          <Text size="3" color="gray">
            {t('common.amount')}
          </Text>
          <Heading size="6" style={valueStyle}>
            <LiveNumber value={booked ? Number(booked.amount) : Number(c.liveAmount)} format={fmtLiveAmount} />
          </Heading>
        </div>
        <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
          <Text size="3" color="gray">
            902
          </Text>
          <Heading
            size="4"
            style={{
              marginTop: 7,
              // The shown 902 is the LAST clean-idle reading (the pump refuses a
              // counter read outside idle, so nothing is read mid-fill) — dim it
              // while dispensing or disconnected so it doesn't look live.
              opacity:
                (c.status === 'filling' || !c.connected) && counter?.lifetimeLiters != null
                  ? 0.45
                  : undefined,
              transition: 'opacity 0.3s',
            }}
            color="gray"
          >
            {counter?.lifetimeLiters != null ? (
              fmt902(counter.lifetimeLiters)
            ) : counterFetching ? (
              '…'
            ) : (
              // No value (never read, or the read failed) — plain '—'. A failed
              // clean-idle read self-heals via the auto-retry on the next
              // clean-idle entry and the parent's `completed` invalidate.
              '—'
            )}
          </Heading>
        </div>
      </Flex>
    </Card>
  );
});

/** Reservoir level panel. Memoised for the same reason as ColumnCard: the
 *  Dashboard re-renders on every fill tick, while `tank` changes only on its 10 s
 *  refetch (structural sharing keeps the same object when the data is equal). */
const TankPanel = memo(function TankPanel({ tank, t }: { tank: TankInfo | undefined; t: TFunction }) {
  const tankPct = useMemo(() => {
    if (!tank?.tankCapacityLiters) return 0;
    // Clamp to [0, 100]: the level is an unclamped ledger balance and can go
    // negative (deficit) — the bar bottoms out at 0, the litre figure keeps the sign.
    return Math.min(
      100,
      Math.max(0, (Number(tank.tankLiters) / Number(tank.tankCapacityLiters)) * 100),
    );
  }, [tank]);
  // Below zero = sales outran the recorded stock (opening stock / delivery not
  // entered). Surfaced as its own red badge; settled via a measured inventory event.
  const tankDeficit = Number(tank?.tankLiters ?? 0) < 0;
  const tankLevel: 'critical' | 'low' | 'ok' =
    tankPct < 5 ? 'critical' : tankPct < 15 ? 'low' : 'ok';
  // Litres ↔ tonnes coefficient of a tank with no product: from Settings, via /tank.
  const tankCoef = Number(tank?.lpgLitersPerKg) || PETROL_LITERS_PER_KG;
  // Whole-litre display for the tank card ("30,000" not "30,000.00").
  const fmtL0 = (n: number | string | null | undefined) =>
    Math.round(Number(n ?? 0)).toLocaleString();

  // Benzin ERP: one gauge per storage tank (product badge, level, capacity).
  const tanks = (tank?.tanks ?? []).filter((x) => x.active);
  if (tanks.length > 0) {
    return (
      <Grid gap="3" style={{ marginTop: 16, marginBottom: 16, gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
        {tanks.map((x) => {
          const cap = Number(x.capacityLiters) || 0;
          const pct = cap > 0 ? Math.min(100, Math.max(0, (Number(x.liters) / cap) * 100)) : 0;
          const deficit = Number(x.liters) < 0;
          const min = Number(x.minLevelLiters) || 0;
          // A configured minimum wins; without one fall back to the 5% / 15% bands.
          const level: 'critical' | 'low' | 'ok' =
            deficit || pct < 5 ? 'critical' : (min > 0 ? Number(x.liters) <= min : pct < 15) ? 'low' : 'ok';
          return (
            <div
              key={x.id}
              className={`azs-readout${level === 'critical' ? ' azs-readout--danger' : level === 'low' ? ' azs-readout--warn' : ''}`}
            >
              <Flex justify="between" align="center" mb="1" gap="2">
                <Text size="1" color="gray">
                  №{x.number} · {x.name}
                </Text>
                {x.fuelCode && (
                  <span
                    style={{
                      background: x.fuelColor ?? 'var(--accent-9)',
                      color: '#fff',
                      borderRadius: 6,
                      padding: '1px 8px',
                      fontSize: 12,
                      fontWeight: 700,
                    }}
                  >
                    {x.fuelCode}
                  </span>
                )}
              </Flex>
              <Flex justify="between" align="baseline" gap="3" wrap="wrap">
                <Heading
                  size="4"
                  style={{ color: level === 'critical' ? 'var(--red-11)' : level === 'low' ? 'var(--amber-11)' : undefined }}
                >
                  {fmtL0(x.liters)} L
                </Heading>
                <Text size="2" color="gray">
                  {fmtTons(litersToTons(x.liters, Number(x.litersPerKg) || tankCoef))} t
                </Text>
                <Text size="1" color="gray" style={{ marginLeft: 'auto' }}>
                  {pct.toFixed(1)}% / {fmtL0(cap)} L
                </Text>
              </Flex>
              <Progress
                value={pct}
                mt="3"
                size="2"
                color={level === 'critical' ? 'red' : level === 'low' ? 'amber' : undefined}
              />
            </div>
          );
        })}
      </Grid>
    );
  }

  return (
    <div
      className={`azs-readout${
        tankLevel === 'critical'
          ? ' azs-readout--danger'
          : tankLevel === 'low'
            ? ' azs-readout--warn'
            : ''
      }`}
      style={{ marginTop: 16, marginBottom: 16 }}
    >
      <Flex justify="between" align="center" mb="1">
        <Text size="1" color="gray">
          {t('dashboard.tankLevel')}
        </Text>
        {tankDeficit ? (
          <Badge color="red">
            <AlertIcon size={13} /> {t('dashboard.tankDeficit')}
          </Badge>
        ) : tankLevel === 'critical' ? (
          <Badge color="red">
            <AlertIcon size={13} /> {t('dashboard.criticalFuel')}
          </Badge>
        ) : null}
        {tankLevel === 'low' && (
          <Badge color="amber">
            <AlertIcon size={13} /> {t('dashboard.lowFuel')}
          </Badge>
        )}
      </Flex>
      <Flex justify="between" align="baseline" gap="3" wrap="wrap">
        <Heading
          size="4"
          style={{
            color:
              tankLevel === 'critical'
                ? 'var(--red-11)'
                : tankLevel === 'low'
                  ? 'var(--amber-11)'
                  : undefined,
          }}
        >
          {fmtL0(tank?.tankLiters)} L
        </Heading>
        {/* Tonnes value-sized next to the litres — same convention as the
            /tank KPI card, readable at a glance for invoice reconciliation. */}
        <Text size="2" weight="bold" style={{ color: 'var(--blue-11)' }}>
          {fmtTons(litersToTons(tank?.tankLiters, tankCoef))} t
        </Text>
        <Text size="1" color="gray" style={{ marginLeft: 'auto' }}>
          {tankPct.toFixed(1)}% / {fmtL0(tank?.tankCapacityLiters)} L ({fmtTons(litersToTons(tank?.tankCapacityLiters, tankCoef))} t)
        </Text>
      </Flex>
      <Progress
        value={tankPct}
        mt="3"
        size="2"
        color={tankLevel === 'critical' ? 'red' : tankLevel === 'low' ? 'amber' : undefined}
      />
    </div>
  );
});

/** Stable fallback for the fill modal's preset props, so a missing layout doesn't
 *  hand the memoised modal a new [] on every tick. */
const NO_PRESETS: number[] = [];

export default function Dashboard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const [selectedColumn, setSelectedColumn] = useState<FuelColumn | null>(null);
  // Stable so the memoised FillingOrderModal skips the Dashboard's per-tick renders.
  const closeFill = useCallback(() => setSelectedColumn(null), []);
  const [selectedShift, setSelectedShift] = useState<Shift | null>(null);
  // Pump price ≠ settings price: a blocking modal (must acknowledge — it affects
  // the money each fill records). Backdrop click does NOT dismiss (AlertDialog).
  const [priceMismatch, setPriceMismatch] = useState<{
    columnNumber: number;
    pumpPrice: number;
    settingsPrice: number;
  } | null>(null);

  const { data: columns = [] } = useQuery<FuelColumn[]>({
    queryKey: ['columns'],
    queryFn: () => api.get('/columns').then((r) => r.data),
    // Live updates come from the realtime socket (see effect below). We keep a
    // slow safety-net poll only so a missed event eventually self-heals; it is
    // intentionally NOT tied to fill ticks (which can be 2–5/sec).
    refetchInterval: 60_000,
  });

  // Persistent price-drift check: the socket `price-mismatch` event is a one-shot
  // the operator misses if they weren't on the dashboard when it fired (or the
  // column was reconnecting). Pull the CURRENT state on load + every 60s so a
  // standing mismatch (e.g. a swapped board still on the old price) surfaces the
  // popup whenever the dashboard is open.
  const { data: priceStatus } = useQuery<
    Array<{
      columnId: string;
      columnNumber: number;
      pumpPrice: number;
      settingsPrice: number;
      mismatched: boolean;
    }>
  >({
    queryKey: ['columns', 'price-status'],
    queryFn: () => api.get('/columns/price-status').then((r) => r.data),
    refetchInterval: 60_000,
  });
  // Auto-show once per DISTINCT mismatch set (column+prices signature) — not
  // once per mount: a mismatch that appears later (or changes) must re-alert,
  // but a standing one the operator dismissed shouldn't re-pop every 60s poll.
  const priceMismatchSig = useRef('');
  useEffect(() => {
    const mismatched = (priceStatus ?? []).filter((x) => x.mismatched);
    const sig = mismatched
      .map((x) => `${x.columnNumber}:${x.pumpPrice}:${x.settingsPrice}`)
      .join(',');
    if (!sig || sig === priceMismatchSig.current) {
      if (!sig) priceMismatchSig.current = ''; // cleared → re-alert on next drift
      return;
    }
    priceMismatchSig.current = sig;
    const m = mismatched[0];
    setPriceMismatch({
      columnNumber: m.columnNumber,
      pumpPrice: m.pumpPrice,
      settingsPrice: m.settingsPrice,
    });
  }, [priceStatus]);

  const { data: tank } = useQuery<TankInfo>({
    queryKey: ['tank'],
    queryFn: () => api.get('/tank').then((r) => r.data),
    refetchInterval: 10_000,
  });

  // Per-liter price is shown to every role (operator needs it to drive a fill,
  // pump attendant to quote it). The full /tank snapshot is tank.read-gated,
  // so we fetch the price from a dedicated, permission-free endpoint and let
  // the rest of the tank blob be invisible to non-tank roles.
  const { data: price } = useQuery<{ pricePerLiter: number }>({
    queryKey: ['settings', 'price'],
    queryFn: () => api.get('/settings/price').then((r) => r.data),
    refetchInterval: 30_000,
  });
  const pricePerLiter = Number(price?.pricePerLiter ?? tank?.pricePerLiter ?? 0);
  // Benzin ERP: a nozzle with a fuel type sells at ITS product's price; only a
  // nozzle without one falls back to the single settings price above.
  const priceOf = useCallback(
    (c: FuelColumn) => (c.pricePerLiter != null ? Number(c.pricePerLiter) : pricePerLiter),
    [pricePerLiter],
  );
  const { data: fuelTypes = [] } = useQuery<
    { id: string; code: string; color: string; pricePerLiter: number; active: boolean }[]
  >({
    queryKey: ['fuel', 'types'],
    queryFn: () => api.get('/fuel/types').then((r) => r.data),
    refetchInterval: 30_000,
  });

  // Currency unit for money labels (configurable; defaults to so'm). Mirrors the
  // FillingOrderModal / Receipt so the order badge reads "68 000 so'm".
  const { data: settings } = useQuery<{ currency?: string }>({
    queryKey: ['settings'],
    queryFn: () => api.get('/settings').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
  const currency = settings?.currency || "so'm";

  const { data: openShift } = useQuery<Shift | null>({
    queryKey: ['shifts', 'current'],
    queryFn: () => api.get('/shifts/current').then((r) => r.data),
    refetchInterval: 10_000,
  });

  // Dashboard grid density (pump cards per row) — configured in Settings. Served
  // by a permission-free endpoint so every dashboard role can read it.
  const { data: layout } = useQuery<{
    dashboardColumnsPerRow: number;
    showInactiveColumns: boolean;
    fastLiters: number[];
    fastAmounts: number[];
    minFillLiters: number;
    maxFillLiters: number;
    /** «Summa doza» (pump protocol v1.3): a sum order is sent as a sum dose. */
    sumDoseEnabled?: boolean;
    /** Sum order: a 0.01 L remainder rounds UP (12.987 → 12.99), not down. */
    sumRoundUp?: boolean;
    defaultPaymentMethod?: PAY_METHOD;
  }>({
    queryKey: ['settings', 'layout'],
    queryFn: () => api.get('/settings/layout').then((r) => r.data),
    staleTime: 60_000,
  });
  const colsPerRow = Math.min(8, Math.max(1, Number(layout?.dashboardColumnsPerRow) || 4));
  // Hide deactivated columns from the operational grid when the operator turned
  // it off in Settings → Umumiy. Default (undefined layout / not-false) SHOWS
  // them, preserving the prior behaviour. Filtered at RENDER only — the
  // ['columns'] query cache still holds every column (socket patches, the
  // Columns admin page, etc. are untouched). An inactive column can't fill, so
  // hiding it never drops a live tick.
  const visibleColumns = useMemo(
    () => (layout?.showInactiveColumns === false ? columns.filter((c) => c.active) : columns),
    [columns, layout?.showInactiveColumns],
  );

  // NB: the per-column pult counters query (`GET /columns/counters`, the 902
  // display) was REMOVED. In cloud mode each read tunnels serial to the station
  // agent over the network (1.3–3.1s per call) and it was being refetched on
  // every Sbros/shift event — saturating the backend, which delayed /auth/refresh
  // (random operator logouts) and fed the dashboard freeze. Reconcile is
  // UNAFFECTED: the 902 anchoring / wire-gap recovery reads counters itself at
  // Sbros (driver.readCounters), independent of this UI query.

  // Cached client lookup so completion toasts can resolve client ID → name
  // without a per-toast round-trip. Kept on a long stale time since the
  // dropdown of corporate clients rarely changes mid-shift.
  const { data: clientsResp } = useQuery<{ items: { id: string; name: string }[] }>({
    queryKey: ['clients', 'lookup'],
    queryFn: () => api.get('/clients?limit=500').then((r) => r.data),
    staleTime: 60_000,
  });
  const clientsLookup = clientsResp?.items ?? [];

  // Ref so the socket effect (stable deps) can read fresh lookup data on
  // every completion event without re-binding listeners on each query update.
  const lookupRef = useRef<{ clients: { id: string; name: string }[] }>({ clients: [] });
  useEffect(() => {
    lookupRef.current.clients = clientsLookup;
  }, [clientsLookup]);

  // realtime — patch the columns cache directly from socket payloads instead
  // of invalidating + refetching. A single fill emits many ticks per second,
  // so refetching `/columns` on every tick would hammer the API (and the rate
  // limiter). The socket already carries everything we render.
  useEffect(() => {
    const s = getSocket();

    const patchColumn = (columnId: string, patch: Partial<FuelColumn>) => {
      qc.setQueryData<FuelColumn[]>(['columns'], (prev) =>
        prev ? prev.map((c) => (c.id === columnId ? { ...c, ...patch } : c)) : prev,
      );
    };

    const onTick = (p: any) => {
      if (!p?.columnId) return;
      const liters = Number(p.liters) || 0;
      const state = p.state ?? 'idle';
      // Detect Sbros: the card had live litres and just dropped to a CLEAN idle 0
      // (a fill on the tablo keeps litres > 0). Clear the order badge here too —
      // relying only on the `completed` event left it stuck when that event's
      // timing/path didn't reach the card (e.g. Sbros pressed on the physical
      // pult). Guard on prev > 0 so the optimistic order set on start (litres
      // still 0, status flips to filling) isn't wiped by a stray idle tick.
      const prev = qc.getQueryData<FuelColumn[]>(['columns'])?.find((c) => c.id === p.columnId);
      const sbros = state !== 'filling' && liters === 0 && Number(prev?.liveLiters) > 0;
      // A 0 L order dying (armed/dry-run dose keypad-Sbros'd before any fuel
      // flowed): litres never left 0, so the litres-drop heuristic above can't
      // see it and no `completed` fires for 0 L — detect it as the doseArmed
      // flag dropping while still idle at 0. The backend voids its staging in
      // the same moment (orderVoid), so the next refetch agrees. `=== false`
      // keeps ticks that omit the flag from matching.
      const armedVoid =
        state !== 'filling' && liters === 0 && p.doseArmed === false && prev?.doseArmed === true;
      patchColumn(p.columnId, {
        liveLiters: liters,
        liveAmount: Number(p.amount) || 0,
        status: state,
        // Real-time armed-dose flag (0 L dose loaded, pump idle) — drives the card's
        // "Doza bor" status and the modal's Resume affordance without a refetch. Only
        // when the tick actually carries it: recovery/manual idle ticks omit it and a
        // STOP keeps the dose on the tablo, so we must not clear a live armed flag.
        ...(p.doseArmed !== undefined ? { doseArmed: !!p.doseArmed } : {}),
        ...(sbros || armedVoid ? { orderLiters: null, orderAmount: null, orderFull: false } : {}),
      });
    };
    const onCompleted = (p: any) => {
      if (!p?.columnId) return;
      // `completed` now fires at Sbros (the pump's been reset), so the live
      // numbers are cleared — the running fill total was shown by the pause/idle
      // ticks up to this point. Zero the card; the preceding Sbros tick already
      // did this, we just make sure a late completed can't re-show stale liters.
      patchColumn(p.columnId, {
        liveLiters: 0,
        liveAmount: 0,
        status: 'idle',
        orderLiters: null,
        orderAmount: null,
        orderFull: false,
      });
      // Tank, shift and sales totals change on completion — one-shot invalidate.
      // Columns too (low-frequency: once per fill): a 60s background refetch
      // whose snapshot was taken just BEFORE Sbros can land AFTER the socket
      // clear and revive a stale order badge — an idle pump emits no ticks to
      // correct it, so it would hang until the next refetch. A fresh fetch now
      // converges the cache with the server's post-completion state.
      qc.invalidateQueries({ queryKey: ['columns'] });
      qc.invalidateQueries({ queryKey: ['tank'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'today'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      // 902 changed (a fill just landed) and the pump is back at clean idle —
      // re-read this ONE column's lifetime counter (once, not on every tick).
      qc.invalidateQueries({ queryKey: ['columns', p.columnId, 'counter'] });

      // Fire the completion toast HERE (not in the modal) so it shows even
      // when the modal is closed — the typical flow is start → modal closes
      // → fill runs in the background → target reached → user sees the toast.
      const liters = Number(p.liters) || 0;
      const amount = Number(p.amount) || 0;
      const lines: string[] = [`${liters.toFixed(2)} L · ${amount.toLocaleString()}`];
      if (p.clientId) {
        const name = lookupRef.current.clients.find((c) => c.id === p.clientId)?.name;
        if (name) lines.push(`${t('common.client')}: ${name}`);
      }
      if (p.vehiclePlate) {
        lines.push(`${t('common.vehicle_plate')}: ${p.vehiclePlate}`);
      }
      if (p.paymentMethod) {
        lines.push(`${t('common.payment')}: ${t(`common.${p.paymentMethod}`)}`);
      }
      // The station saved this fill by itself after N minutes (auto-Sbros, Settings).
      if (p.autoSbrosMinutes) lines.push(t('dashboard.autoSbrosDone', { n: p.autoSbrosMinutes }));
      const description = lines.join('\n');
      const colNum = p.columnNumber ?? '';
      if (p.reason === 'manual_stop') {
        toast.info(`№${colNum}: ${t('dashboard.fillStopped')}`, description);
      } else {
        toast.success(`№${colNum}: ${t('dashboard.fillCompleted')}`, description);
      }
      // NB: the receipt no longer auto-pops here. The operator prints the check
      // on demand from the FillingOrderModal ("last transaction" → new tab) or
      // from the Sales table, so a finished fill doesn't interrupt the screen.
    };
    // A Sbros-time reconcile found fuel dispensed while the ERP was offline and
    // recovered it as a Sale(reason='lost'). Surface it and refresh totals.
    const onLost = (p: any) => {
      if (!p?.columnId) return;
      const liters = Number(p.liters) || 0;
      toast.info(
        `№${p.columnNumber ?? ''}: ${t('dashboard.lostFillRecovered')}`,
        `${liters.toFixed(2)} L`,
      );
      qc.invalidateQueries({ queryKey: ['tank'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'today'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
    };
    const onConnected = (p: any) => {
      if (!p?.columnId) return;
      patchColumn(p.columnId, { connected: true });
    };
    const onDisconnected = (p: any) => {
      if (!p?.columnId) return;
      // A device gone is a dose we can no longer see; the device tells it again on attach.
      patchColumn(p.columnId, { connected: false, pultDose: null, needsOrder: false });
    };
    // The operator set / changed / cleared a dose on the pult keypad or the TRK (pump
    // protocol v1.3). Low-frequency; patch the card in place like a tick.
    const onOperatorDose = (p: any) => {
      if (!p?.columnId) return;
      patchColumn(p.columnId, { pultDose: p.dose ?? null });
    };
    const onNeedsOrder = (p: any) => {
      if (!p?.columnId) return;
      patchColumn(p.columnId, { needsOrder: !!p.on });
    };
    const onLastFill = (p: any) => {
      if (!p?.columnId) return;
      patchColumn(p.columnId, { lastFill: p.fill ?? null });
    };
    // A pump's own price drifted from the settings price — re-push the price
    // (setPriceAll) so the live total + the sale value match the pump.
    const onPriceMismatch = (p: any) => {
      if (!p?.columnId) return;
      setPriceMismatch({
        columnNumber: Number(p.columnNumber) || 0,
        pumpPrice: Number(p.pumpPrice) || 0,
        settingsPrice: Number(p.settingsPrice) || 0,
      });
    };
    const onTank = () => qc.invalidateQueries({ queryKey: ['tank'] });
    const onShift = () => {
      qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'today'] });
    };
    // On reconnect we may have missed events while offline — resync once.
    const onReconnect = () => {
      qc.invalidateQueries({ queryKey: ['columns'] });
      qc.invalidateQueries({ queryKey: ['tank'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
    };

    s.on('column:any:tick', onTick);
    s.on('column:any:completed', onCompleted);
    s.on('column:any:lost', onLost);
    s.on('column:any:connected', onConnected);
    s.on('column:any:disconnected', onDisconnected);
    s.on('column:any:operator-dose', onOperatorDose);
    s.on('column:any:needs-order', onNeedsOrder);
    s.on('column:any:last-fill', onLastFill);
    s.on('column:any:price-mismatch', onPriceMismatch);
    s.on('tank:update', onTank);
    s.on('shift:opened', onShift);
    s.on('shift:closed', onShift);
    s.on('connect', onReconnect);
    return () => {
      s.off('column:any:tick', onTick);
      s.off('column:any:completed', onCompleted);
      s.off('column:any:lost', onLost);
      s.off('column:any:connected', onConnected);
      s.off('column:any:disconnected', onDisconnected);
      s.off('column:any:operator-dose', onOperatorDose);
      s.off('column:any:needs-order', onNeedsOrder);
      s.off('column:any:last-fill', onLastFill);
      s.off('column:any:price-mismatch', onPriceMismatch);
      s.off('tank:update', onTank);
      s.off('shift:opened', onShift);
      s.off('shift:closed', onShift);
      s.off('connect', onReconnect);
    };
  }, [qc, t]);

  const activeFills = useMemo(() => {
    const filling = columns.filter((c) => c.status === 'filling');
    return {
      count: filling.length,
      liters: filling.reduce((sum, c) => sum + (Number(c.liveLiters) || 0), 0),
      amount: filling.reduce((sum, c) => sum + (Number(c.liveAmount) || 0), 0),
    };
  }, [columns]);

  const openShiftMut = useApiMutation<void, any>({
    mutationFn: () => api.post('/shifts/open').then((r) => r.data),
    successTitle: t('dashboard.openShift'),
    invalidate: [['shifts'], ['shifts', 'current'], ['shifts', 'today']],
    onSuccess: (res: any) => {
      // Columns whose 902 counter didn't answer at open — the shift still
      // opened; a background backfill keeps retrying. Warn the operator so
      // the column gets checked.
      const warn = res?.counterWarnings as number[] | undefined;
      if (warn?.length) {
        toast.error(
          t('shifts.counterWarnTitle'),
          t('shifts.counterWarnBody').replace('{cols}', warn.map((n) => `№${n}`).join(', ')),
        );
      }
    },
  });

  // Shared close-shift trigger: opens the detail modal (which performs the
  // actual close). Used by both the header button and the stale-shift alert
  // button. The modal now ALWAYS opens — a non-idle column no longer bounces
  // the click with a toast; instead the modal shows the warning inline and
  // keeps its close button disabled until the pump is idle (live-updating).
  // The backend close-precheck + close-time TOCTOU recheck remain the real
  // gates in ShiftDetailModal.requestClose.
  const triggerCloseShift = () => {
    if (!openShift) return;
    setSelectedShift(openShift);
  };

  // Gate the fill modal: an operator can only drive a fill when a shift is open
  // AND a per-liter price is set — otherwise the order would have no shift to
  // book against or no price to compute the amount. Inform instead of silently
  // opening a modal that can't be submitted.
  // useCallback so the memoised <ColumnCard> sees a STABLE onOpen reference and
  // doesn't re-render every card on each parent render (tick).
  const openFill = useCallback(
    (c: FuelColumn) => {
      if (!openShift) {
        toast.info(t('dashboard.noOpenShift'), t('dashboard.openShiftToFill'));
        return;
      }
      if (!(priceOf(c) > 0)) {
        toast.info(t('dashboard.priceNotSet'), t('dashboard.priceNotSetHint'));
        return;
      }
      // Bu kolonkada nasos narxi settingsdan farq qilsa — informativ alert
      // (bloklamaydi): sotuv settings narxida saqlanishini eslatadi. Alert
      // ustki qatlamda chiqadi, operator "Tushundim" bosgach fill modali qoladi.
      const drift = (priceStatus ?? []).find(
        (x) => x.columnNumber === c.number && x.mismatched,
      );
      if (drift) {
        setPriceMismatch({
          columnNumber: drift.columnNumber,
          pumpPrice: drift.pumpPrice,
          settingsPrice: drift.settingsPrice,
        });
      }
      setSelectedColumn(c);
    },
    [openShift, priceOf, priceStatus, t],
  );

  // ── Hotkeys: press 1–9 to open that column's fill modal ───────────────────
  // The dispatcher drives the pumps by keyboard — a number key mirrors clicking
  // the card (openFill runs the same shift/price gate). Space is swallowed here
  // (browser default would page-scroll). Bound ONCE and reads fresh state via a
  // ref so a per-second tick doesn't re-bind the listener.
  // Ignored while any modal is already open or while typing in a field.
  // Uses visibleColumns so a number key never opens a column hidden from the
  // grid (and an inactive column's fill would be refused by the backend anyway).
  const hotkeyRef = useRef({ columns: visibleColumns, openFill, blocked: false });
  hotkeyRef.current = {
    columns: visibleColumns,
    openFill,
    blocked: !!selectedColumn || !!selectedShift || !!priceMismatch,
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = hotkeyRef.current;
      if (st.blocked || e.ctrlKey || e.altKey || e.metaKey) return;
      const ae = document.activeElement as HTMLElement | null;
      const tag = ae?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || ae?.isContentEditable) return;
      // Space must not page-scroll the dashboard: the keyboard flow uses Space
      // inside the fill modal (= Sbros), so a stray press out here — e.g. right
      // after the modal auto-closes on Sbros — yanks the page down. Swallowed
      // only when focus is NOT on a control where Space has native meaning
      // (button/select), so those still activate normally.
      if (e.code === 'Space' || e.key === ' ') {
        const spaceControl =
          tag === 'BUTTON' || tag === 'SELECT' || ae?.getAttribute?.('role') === 'button';
        if (!spaceControl) e.preventDefault();
        return;
      }
      if (e.key >= '1' && e.key <= '9') {
        const col = st.columns.find((c) => c.number === Number(e.key));
        if (col) {
          e.preventDefault();
          st.openFill(col);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <Box>
      <Flex justify="between" align="center" gap="4" mb="3" wrap="wrap">
        <Heading size="6">{t('menu.dashboard')}</Heading>

        <Flex align="center" gap="4" wrap="wrap">
          {fuelTypes.filter((f) => f.active).length > 0 ? (
            // Benzin ERP: one price chip per product.
            <Flex align="center" gap="2" wrap="wrap">
              {fuelTypes
                .filter((f) => f.active)
                .map((f) => (
                  <span
                    key={f.id}
                    style={{
                      background: f.color,
                      color: '#fff',
                      borderRadius: 6,
                      padding: '3px 10px',
                      fontSize: 14,
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {f.code}: {Number(f.pricePerLiter).toLocaleString()}
                  </span>
                ))}
            </Flex>
          ) : (
            <Flex align="center" gap="2">
              <Text size="3" color="gray">
                {t('common.price')} (1 L):
              </Text>
              <Text size="4" weight="bold">
                {pricePerLiter.toLocaleString()}
              </Text>
            </Flex>
          )}

          {!openShift && hasPerm('shifts.write') && (
            <Button
              color="green"
              size="2"
              onClick={() => openShiftMut.mutate()}
              disabled={openShiftMut.isPending}
            >
              <PlayIcon /> {t('dashboard.openShift')}
            </Button>
          )}
          {openShift && hasPerm('shifts.write') && (
            <Button color="red" variant="soft" size="2" onClick={triggerCloseShift}>
              <PowerIcon /> {t('shifts.closeShift')}
            </Button>
          )}
        </Flex>
      </Flex>

      {/* {activeFills.count > 0 && (
        <Card mb="3" style={{ background: 'var(--green-3)', borderColor: 'var(--green-7)' }}>
          <Flex justify="between" align="center" gap="3" wrap="wrap">
            <Text color="green" weight="medium">
              ⛽ {t('dashboard.activeFills')}
            </Text>
            <Text color="green" weight="bold">
              {t('dashboard.activeFillsHint', {
                n: activeFills.count,
                l: activeFills.liters.toFixed(2),
                a: activeFills.amount.toLocaleString(),
              })}
            </Text>
          </Flex>
        </Card>
      )} */}

      {!openShift && (
        <div className="azs-alert azs-alert--warn" style={{ marginBottom: 16 }}>
          <span className="azs-alert__icon">
            <AlertIcon size={17} />
          </span>
          <div className="azs-alert__body">
            <div className="azs-alert__title">{t('dashboard.noOpenShift')}</div>
          </div>
        </div>
      )}

      {openShift && isShiftStale(openShift.openedAt) && (
        <div className="azs-alert azs-alert--danger" style={{ marginBottom: 12 }}>
          <span className="azs-alert__icon">
            <AlertIcon size={17} />
          </span>
          <div className="azs-alert__body">
            <div className="azs-alert__text">
              {t('shifts.staleShiftAlert', {
                by: openShift.openedByName,
                at: new Date(openShift.openedAt).toLocaleString(),
              })}
            </div>
          </div>
        </div>
      )}

      <Heading size="4" mb="3">
        {t('menu.columns')}
      </Heading>
      <Grid
        gap="4"
        mb="5"
        style={{
          // Card floor = 350px. Keeps the configured N-per-row on wide screens
          // (each track still gets its 1/N share), but when 1/N would squeeze a
          // card under 350px the row auto-drops to fewer cards instead of
          // shrinking them. var(--space-4) = the gap="4" width.
          gridTemplateColumns: `repeat(auto-fill, minmax(max(350px, calc((100% - ${colsPerRow - 1} * var(--space-4)) / ${colsPerRow})), 1fr))`,
        }}
      >
        {visibleColumns.map((c) => (
          <ColumnCard key={c.id} column={c} currency={currency} pricePerLiter={priceOf(c)} onOpen={openFill} t={t} />
        ))}
        {visibleColumns.length === 0 && <Text color="gray">{t('common.empty')}</Text>}
      </Grid>

      {hasPerm('tank.read') && <TankPanel tank={tank} t={t} />}

      {selectedColumn && (
        <FillingOrderModal
          column={selectedColumn}
          pricePerLiter={priceOf(selectedColumn)}
          minFillLiters={Number(layout?.minFillLiters ?? tank?.minFillLiters ?? 0)}
          maxFillLiters={Number(layout?.maxFillLiters ?? tank?.maxFillLiters ?? 0)}
          fastLiters={layout?.fastLiters ?? NO_PRESETS}
          fastAmounts={layout?.fastAmounts ?? NO_PRESETS}
          sumDoseEnabled={layout?.sumDoseEnabled === true}
          // Off on a station with ANY sum-dose (hybrid) column — the pump shows the
          // sum itself there (owner decision 2026-11-20); Settings hides the switch
          // the same way, so a stale stored `true` never applies here either.
          sumRoundUp={layout?.sumRoundUp === true && !columns.some((c) => c.sumDoseSupported === true)}
          defaultPayment={layout?.defaultPaymentMethod}
          onClose={closeFill}
        />
      )}
      {selectedShift && (
        <ShiftDetailModal
          shiftId={selectedShift.id}
          onClose={() => {
            setSelectedShift(null);
            qc.invalidateQueries({ queryKey: ['shifts'] });
          }}
        />
      )}

      {/* Pump price ≠ settings — blocking acknowledgement. AlertDialog does not
          dismiss on backdrop click; Escape is prevented, so ONLY the button closes. */}
      <AlertDialog.Root
        open={!!priceMismatch}
        onOpenChange={(o) => {
          if (!o) setPriceMismatch(null);
        }}
      >
        <AlertDialog.Content maxWidth="420px" onEscapeKeyDown={(e) => e.preventDefault()}>
          <Flex align="center" gap="3" mb="2">
            <span style={{ color: 'var(--red-9)', display: 'flex' }}>
              <AlertIcon size={22} />
            </span>
            <AlertDialog.Title mb="0">
              №{priceMismatch?.columnNumber}: {t('dashboard.priceMismatch')}
            </AlertDialog.Title>
          </Flex>
          <AlertDialog.Description size="2" color="gray">
            {t('dashboard.priceMismatchHint', {
              pump: priceMismatch?.pumpPrice,
              settings: priceMismatch?.settingsPrice,
            })}
          </AlertDialog.Description>
          <Flex justify="end" mt="4">
            <AlertDialog.Action>
              <Button color="indigo" onClick={() => setPriceMismatch(null)}>
                {t('dashboard.gotIt')}
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </Box>
  );
}
