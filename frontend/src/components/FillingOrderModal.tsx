import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  Badge,
  Box,
  Button,
  Dialog,
  Flex,
  Heading,
  Select,
  Text,
  TextField,
  Tooltip,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { getSocket } from '@/api/socket';
import LiveNumber from '@/components/LiveNumber';
import { toast, toastApiError } from '@/store/toast';
import { SearchSelect } from '@/components/SearchSelect';
import { PlayIcon, StopIcon, ResetIcon, ReceiptIcon, CheckIcon } from '@/components/statIcons';
import { useAuthStore } from '@/store/auth';
import { openReceiptInNewTab } from '@/utils/receiptPrint';
import type { ReceiptData } from '@/components/Receipt';
import { PAY_METHOD } from '@/types';
import { fmtLiveAmount, fmtLiveLiters, saleAmount } from '@/utils/format';

interface Column {
  id: string;
  number: number;
  name: string;
  status: 'idle' | 'filling' | 'paused' | 'error';
  liveLiters: number;
  liveAmount: number;
  connected: boolean;
  /** A firmware dose armed but not yet dispensed (0 L stall) + its litres — from the
   *  /columns GET, so the modal can offer Resume/Cancel and warn about a keypad Pusk. */
  doseArmed?: boolean;
  orderLiters?: number | null;
  /** The column's device can arm a SUM dose (pump protocol v1.3, capability SUM_DOSE). */
  sumDoseSupported?: boolean;
}

/** Group an integer-digit string with thousands separators: "10000" → "10,000".
 *  Display-only — the raw digits stay in state and go to the backend. */
function groupThousands(digits: string): string {
  return digits ? digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '';
}

/** Like groupThousands but keeps a decimal part (dot): "1234.5" → "1,234.5".
 *  Used for the liters input, which can be fractional. The raw value (digits +
 *  dot, no commas) stays in state so `computed` parses it cleanly. */
function groupThousandsDecimal(s: string): string {
  if (!s) return '';
  const dot = s.indexOf('.');
  if (dot < 0) return groupThousands(s);
  return `${groupThousands(s.slice(0, dot))}.${s.slice(dot + 1)}`;
}

/** Amount (so'm) → litres, floored to the pump's 1 ml, so the dose never exceeds the paid
 *  amount (100 000 ÷ 7 700 → 12.987) and the sale books that very sum. With Settings →
 *  «sumRoundUp» a remainder rounds UP to 0.01 L instead (→ 12.99), so the tablo never shows less
 *  than the customer paid; the sale then books litres × price (100 023). The step check
 *  is integer arithmetic, so an exact multiple (77 000 → 10.00) never bumps to 10.01. */
function litersForAmount(amount: number, pricePerLiter: number, roundUp: boolean): number {
  if (!roundUp) return Math.floor((amount * 1000) / pricePerLiter) / 1000;
  const floored = Math.floor((amount / pricePerLiter) * 100);
  const steps = floored * pricePerLiter < amount * 100 ? floored + 1 : floored;
  return steps / 100;
}

/** 10 → "10.00", 3.846 → "3.846": the millilitres show only when there are any. */
const fmtDose = (l: number) => l.toFixed(3).replace(/0$/, '');

function FillingOrderModal({
  column,
  pricePerLiter,
  minFillLiters = 0,
  maxFillLiters = 0,
  fastLiters = [],
  fastAmounts = [],
  sumDoseEnabled = false,
  sumRoundUp = false,
  defaultPayment = PAY_METHOD.CARD,
  onClose,
}: {
  column: Column;
  pricePerLiter: number;
  minFillLiters?: number;
  maxFillLiters?: number;
  /** Quick-fill preset buttons (liters / amount) from Settings. */
  fastLiters?: number[];
  fastAmounts?: number[];
  /** Settings → «Summa doza» (pump protocol v1.3): an order driven by the summa input
   *  or a summa preset goes to the pump as a SUM dose — the pult / the TRK show the sum
   *  as the dose — on a column whose device can. Litres, limits, the sale: unchanged. */
  sumDoseEnabled?: boolean;
  /** Settings → «sumRoundUp»: a sum order's 0.01 L remainder rounds UP (12.987 → 12.99),
   *  so the tablo never shows less than the paid sum; the sale books litres × price. The
   *  Dashboard passes it only on a station WITHOUT a sum-dose (hybrid) column. */
  sumRoundUp?: boolean;
  /** Settings → «Standart to'lov turi»: the tender preselected for a new fill. */
  defaultPayment?: PAY_METHOD;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  // Which field drives the dose. Both inputs are always visible; editing or
  // tapping a preset on one makes it the active driver and the other shows the
  // derived value.
  const [mode, setMode] = useState<'amount' | 'liters'>('liters');
  // Full-fill mode: no target — the pump dispenses until Stop/Sbros. When on,
  // the litr/summa inputs + presets are disabled and the start button becomes
  // "To'liq quyish"; the start-fill API is called with NO target.
  const [fullFill, setFullFill] = useState(false);
  const [amountStr, setAmountStr] = useState('');
  // Summa input focused → it shows the typed digits; unfocused after a sumRoundUp
  // bump → the BOOKED sum (see the value expression on the field).
  const [amountFocused, setAmountFocused] = useState(false);
  const [litersStr, setLitersStr] = useState('');
  // Debounced copies — drive the green/red helper text so it doesn't flicker
  // on every keystroke. While the operator is typing the hint is hidden and
  // fades back in 0.5s after they stop (see `activeSettled` below).
  const [debAmountStr, setDebAmountStr] = useState('');
  const [debLitersStr, setDebLitersStr] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setDebAmountStr(amountStr), 500);
    return () => clearTimeout(h);
  }, [amountStr]);
  useEffect(() => {
    const h = setTimeout(() => setDebLitersStr(litersStr), 500);
    return () => clearTimeout(h);
  }, [litersStr]);
  const litersSettled = debLitersStr === litersStr;
  const amountSettled = debAmountStr === amountStr;
  // True once the active input has stopped changing for 0.5s (debounce settled) —
  // i.e. the «limit yukla» preview has had a chance to arm. The Start button is
  // gated on this so it can't fire before the dose is loaded on the pump.
  const inputSettled = mode === 'liters' ? litersSettled : amountSettled;
  const [paymentMethod, setPaymentMethod] = useState<PAY_METHOD>(defaultPayment);
  // Optional 2-way split (non-corporate): the operator types ONE tender's
  // amount and the second auto-fills the remainder — same model as the Sales
  // page payment cell. Off by default (single tender is the common case).
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitM1, setSplitM1] = useState<PAY_METHOD>(PAY_METHOD.CARD);
  const [splitM2, setSplitM2] = useState<PAY_METHOD>(PAY_METHOD.CASH);
  const [splitA1, setSplitA1] = useState(0);
  const [clientId, setClientId] = useState<string>('');
  const [vehiclePlate, setVehiclePlate] = useState('');
  const [busy, setBusy] = useState(false);

  // Corporate clients (paginated; 200 is enough for the dispatcher dropdown).
  const { data: clientsResp } = useQuery<{ items: { id: string; name: string }[] }>({
    queryKey: ['clients', 'lookup'],
    // 500 is the server's hard ceiling (PaginationDto @Max(500)). The picker's
    // search box filters CLIENT-SIDE, so anything past this window is invisible
    // to it — a client outside the first N by name simply cannot be found. Raise
    // the window to the max; the real fix is server-side search.
    queryFn: () => api.get('/clients?limit=500').then((r) => r.data),
    staleTime: 60_000,
  });
  const clients = clientsResp?.items ?? [];

  // For the receipt header/currency and the "last transaction" check button.
  const fillialName = useAuthStore((s) => s.user?.fillialName);
  const { data: settings } = useQuery<{ currency?: string; autoSbrosMinutes?: number }>({
    queryKey: ['settings'],
    queryFn: () => api.get('/settings').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
  // Most recent sale on THIS column — drives the "print last check" button.
  const { data: lastSaleResp } = useQuery<{ items: ReceiptData[] }>({
    queryKey: ['sales', 'last', column.id],
    queryFn: () =>
      api.get('/sales', { params: { columnId: column.id, limit: 1 } }).then((r) => r.data),
    staleTime: 5_000,
  });
  const lastSale = lastSaleResp?.items?.[0] ?? null;

  const printLastCheck = () => {
    if (!lastSale) {
      toast.error(t('common.error'), t('receipt.noLastSale'));
      return;
    }
    const ok = openReceiptInNewTab(lastSale, {
      company: fillialName || 'AZS',
      currency: settings?.currency || "so'm",
      t,
    });
    if (!ok) toast.error(t('common.error'), t('receipt.popupBlocked'));
  };

  // Vehicles for the picked client (only fetched when a client is selected).
  const { data: vehicles = [] } = useQuery<
    { id: string; plate: string; model: string | null; driverName: string | null }[]
  >({
    queryKey: ['client-vehicles', clientId],
    queryFn: () => api.get(`/clients/${clientId}/vehicles`).then((r) => r.data),
    enabled: !!clientId,
    staleTime: 60_000,
  });

  // Register a vehicle without leaving the pump screen. Before this, the plate
  // picker was a dropdown ONLY when the client already had vehicles and a free
  // text box otherwise — so a corporate client's brand-new truck either could
  // not be entered at all, or was typed as loose text matching no vehicle record.
  const [vehDlg, setVehDlg] = useState(false);
  const [vehForm, setVehForm] = useState<{ plate: string; model?: string; driverName?: string }>({ plate: '' });
  const [vehSaving, setVehSaving] = useState(false);

  const saveVehicle = async () => {
    const plate = vehForm.plate.trim().toUpperCase();
    if (!plate) {
      toast.error(t('common.error'), t('common.plateRequired'));
      return;
    }
    setVehSaving(true);
    try {
      const created = await api
        .post(`/clients/${clientId}/vehicles`, { ...vehForm, plate })
        .then((r) => r.data);
      await qc.invalidateQueries({ queryKey: ['client-vehicles', clientId] });
      // Auto-select it, so the operator's next action is starting the fill.
      touchedRef.current = true;
      setVehiclePlate(created?.plate ?? plate);
      setVehDlg(false);
      setVehForm({ plate: '' });
    } catch (e) {
      // A duplicate plate comes back as the `plate_exists` code, which
      // toastApiError localizes — the operator sees WHY before any fill starts.
      toastApiError(e);
    } finally {
      setVehSaving(false);
    }
  };

  const [live, setLive] = useState({
    liters: Number(column.liveLiters) || 0,
    amount: Number(column.liveAmount) || 0,
    status: column.status,
  });
  // Did THIS modal instance actually watch a fill? Set from the tick stream, and
  // deliberately NOT from the initial `column.*` snapshot: that snapshot is
  // frozen at the moment the operator tapped the card, so right after a Sbros it
  // can still carry the previous fill's litres for the second or so before the
  // zeroing tick lands. Trusting it would make a re-opened modal think the old
  // fill is its own. Only a tick received while mounted counts.
  const sawFillRef = useRef(false);
  // Captured at the moment of completion so the panel keeps showing the final
  // numbers even after `live` is reset. `null` means "no fill to summarize yet".
  const [completedSummary, setCompletedSummary] = useState<{
    liters: number;
    amount: number;
    reason: string | null;
    clientId: string | null;
    vehiclePlate: string | null;
    paymentMethod: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
  } | null>(null);

  // A finished fill still sitting on the pump tablo (not yet Sbros'd): live
  // numbers present but not actively filling, and no summary mounted. The sale
  // is only recorded at Sbros, so the operator can still amend payment/client.
  const fillOnTablo =
    live.status !== 'filling' &&
    !completedSummary &&
    (Number(live.liters) > 0 || Number(live.amount) > 0);

  // Settings → «Avto-Sbros»: while this dialog sits on a finished fill the operator may
  // still be choosing the tender / client — tell the station to hold its clock (now and
  // every 20 s; the backend restarts the N-minute wait from the last hold). Sent with the
  // setting off too: a DART pump saves an order when the nozzle is hung up (2026-12-29).
  useEffect(() => {
    if (!fillOnTablo) return;
    const hold = () => void api.post(`/columns/${column.id}/auto-sbros-hold`).catch(() => undefined);
    hold();
    const h = setInterval(hold, 20_000);
    return () => clearInterval(h);
  }, [fillOnTablo, column.id]);

  // A limit dose armed on the firmware but 0 L dispensed (the 0 L stall, proven on
  // the bench): the card looks idle but a keypad Pusk would run the 2-5 L dose.
  // Distinct from fillOnTablo (which needs live volume). Sourced from the /columns
  // GET (column.doseArmed), NOT the active-fill query, so its gating stays untouched.
  // Gives the operator a Resume (re-Pusk) / Cancel (Sbros → disarm) affordance
  // instead of a plain idle Start view that hides the armed dose.
  const armedDose =
    live.status !== 'filling' && !fillOnTablo && !completedSummary && !!column.doseArmed;

  // The retained dose has ALREADY reached its ordered target — «Davom etish»
  // would be a replay of a finished dose (the stale-dose incident class), so the
  // green button is disabled and the operator is steered to «Saqlash va Sbros».
  // Same 0.005 L tolerance as the driver's dose-complete check (firmware works
  // at 0.01 L steps). orderLiters is null for full-fill/pult/recovered fills —
  // those stay resumable here; the backend refuses its own cases regardless
  // (this is UX only, the driver is the safety gate).
  const doseCompleted =
    fillOnTablo &&
    column.orderLiters != null &&
    Number(column.orderLiters) > 0 &&
    live.liters >= Number(column.orderLiters) - 0.005;

  // When the modal is opened while a fill is already running (operator closed
  // the start dialog earlier), local state has no client/plate/payment — fetch
  // it from the backend so the summary panel can display the full context.
  const { data: activeFill, dataUpdatedAt } = useQuery<{
    /** Who commanded the fill on the wire: 'pos' = ordered from this panel (its
     *  staged attribution below is real), 'trk' = pult — nobody staged it, so the
     *  backend reports no attribution at all. */
    source?: 'pos' | 'trk';
    clientId: string | null;
    vehiclePlate: string | null;
    paymentMethod: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt' | null;
    /** The staged split (≥2 tenders) when the fill was ordered with one. */
    payments: { method: string; amount: number }[] | null;
    operatorName: string | null;
    /** Whether the on-tablo fill was a "to'liq quyish" — resume is full-fill-only. */
    fullFill?: boolean;
  } | null>({
    queryKey: ['columns', column.id, 'active-fill'],
    queryFn: () => api.get(`/columns/${column.id}/active-fill`).then((r) => r.data),
    enabled: column.status === 'filling' || live.status === 'filling' || fillOnTablo,
    // This answer describes ONE fill and must never outlive it. With the defaults
    // (staleTime 5s, gcTime 5 min) React Query kept the previous fill's payload
    // and handed it straight back on the next mount — which the one-shot seed
    // below then locked in, so a new customer's form opened pre-filled with the
    // previous customer's client. Always refetch, and drop the entry when the
    // modal closes.
    staleTime: 0,
    gcTime: 0,
  });

  // Seed the form with the pending fill's staged metadata (once) so the payment
  // Select / client reflect what's on the tablo — the operator can then switch
  // e.g. card → debt and Sbros records the sale with the new choice.
  //
  // `touchedRef` guards against a race: the operator reopens the modal and
  // immediately edits payment/client/plate, but `activeFill` (a network round-
  // trip) resolves a beat later — without this guard the late seed would clobber
  // their edits and Sbros would send the stale staged values. Once the operator
  // has touched any field we never auto-seed.
  const seededRef = useRef(false);
  const touchedRef = useRef(false);
  // When THIS modal instance opened. A response older than this describes a
  // fill this session never saw — see the freshness gate below.
  const mountedAtRef = useRef(Date.now());
  // The setting arrived after the dialog opened: still only a preselection.
  useEffect(() => {
    if (!seededRef.current && !touchedRef.current) setPaymentMethod(defaultPayment);
  }, [defaultPayment]);
  useEffect(() => {
    if (
      activeFill &&
      !seededRef.current &&
      !touchedRef.current &&
      (live.status === 'filling' || fillOnTablo) &&
      // Seed ONLY from a response fetched during this session. The seed is
      // one-shot (the guard below), so a cached payload from the PREVIOUS fill —
      // which React Query used to hand back instantly on mount — would be locked
      // in and the correct refetch could never overwrite it: the next customer's
      // form opened carrying the previous customer's client. Belt to the query's
      // own gcTime:0 above.
      dataUpdatedAt >= mountedAtRef.current
    ) {
      seededRef.current = true;
      // A pult (TRK) fill has no ERP attribution at all — the backend reports
      // source 'trk' with every field null, so nothing is seeded and the operator
      // starts from an empty form. Never infer it from anything else.
      if (activeFill.paymentMethod) setPaymentMethod(activeFill.paymentMethod as PAY_METHOD);
      if (activeFill.clientId) setClientId(activeFill.clientId);
      if (activeFill.vehiclePlate) setVehiclePlate(activeFill.vehiclePlate);
      // The SPLIT is staged with the fill too, so a re-opened modal has to show
      // it — otherwise the toggle reads OFF and the form claims the whole amount
      // goes on one tender (the staged single method, e.g. «Karta»), which is not
      // what the operator entered. Only the FIRST tender's amount is restored;
      // the second one absorbs the remainder of the ACTUAL dispensed total, the
      // same re-anchoring the backend applies at completion.
      const staged = activeFill.payments;
      if (
        Array.isArray(staged) &&
        staged.length >= 2 &&
        // Both lines must carry DISTINCT real methods — a malformed or merged
        // breakdown (same method twice, or a missing key) is semantically a
        // single tender, and seeding it would open the split UI in an invalid
        // «Ikki xil usul tanlang» state. paymentMethod (seeded above) already
        // carries the single-tender fallback, so just leave the split closed.
        staged[0]?.method &&
        staged[1]?.method &&
        staged[0].method !== staged[1].method
      ) {
        setSplitOpen(true);
        setSplitM1(staged[0].method as PAY_METHOD);
        setSplitA1(Math.round(Number(staged[0].amount) || 0));
        setSplitM2(staged[1].method as PAY_METHOD);
      }
    }
  }, [activeFill, dataUpdatedAt, fillOnTablo, live.status]);

  // Latest metadata snapshot, accessible inside the socket effect closure
  // (which has stable deps and would otherwise capture stale values).
  const metaRef = useRef({ clientId, vehiclePlate, paymentMethod, activeFill });
  useEffect(() => {
    metaRef.current = { clientId, vehiclePlate, paymentMethod, activeFill };
  }, [clientId, vehiclePlate, paymentMethod, activeFill]);

  useEffect(() => {
    const s = getSocket();
    const onTick = (p: any) => {
      // Coerce — the gateway can emit decimal values as strings; without this
      // <LiveNumber> tweens NaN. The Dashboard tick handler does the same.
      setLive({ liters: Number(p.liters) || 0, amount: Number(p.amount) || 0, status: p.state ?? 'idle' });
      // Anything on the wire — a running fill or a volume still on the tablo —
      // makes the pending completion ours to act on (see onCompleted).
      if (p.state === 'filling' || Number(p.liters) > 0 || Number(p.amount) > 0) {
        sawFillRef.current = true;
      }
      // The serial/protocol value is the source of truth. A manual Stop captures
      // an OPTIMISTIC summary at click time, but the pump keeps dispensing for a
      // beat before it halts — the settled volume arrives in these post-stop
      // ticks (state != 'filling'). Sync the manual-stop summary to them so the
      // modal matches the dashboard card. Guard on truthy liters so the later
      // Sbros tick (0) doesn't zero the summary.
      if (p.state !== 'filling' && Number(p.liters) > 0) {
        setCompletedSummary((prev) =>
          prev && prev.reason === 'manual_stop'
            ? { ...prev, liters: Number(p.liters), amount: Number(p.amount) || prev.amount }
            : prev,
        );
      }
    };
    const onCompleted = (p: any) => {
      // Does this completion belong to what the modal is SHOWING right now?
      //
      // `completed` is emitted at the very END of the post-Sbros pipeline —
      // trusted 902 read (up to 3 sampling rounds), integrity check, gap
      // reconcile, sale insert — i.e. SECONDS after the pump physically
      // finished. That is long enough for the operator to have re-opened this
      // column to place the NEXT order, and the late event would then close
      // that fresh, empty form (the same late event the Dashboard turns into
      // the "sale recorded" toast — which is why the two happen together).
      //
      // A modal that never saw a fill on the wire has nothing to finalise, so
      // the event is not ours: refresh the caches, but leave the operator's
      // screen — and everything they have typed into it — alone.
      if (!sawFillRef.current) {
        qc.invalidateQueries({ queryKey: ['tank'] });
        qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
        qc.invalidateQueries({ queryKey: ['shifts', 'today'] });
        qc.invalidateQueries({ queryKey: ['sales'] });
        qc.invalidateQueries({ queryKey: ['sales-totals'] });
        return;
      }
      setLive({ liters: Number(p.liters) || 0, amount: Number(p.amount) || 0, status: 'idle' });
      // The fill was finalised (Sbros — from this modal, the dashboard, or the
      // physical pult) while the modal is open. The «Quyish yakunlandi» summary
      // view was removed per operator feedback (2026-07-19): the Dashboard
      // completion toast is the confirmation — return to the dashboard instead.
      // Fresh onClose via kbdRef (this effect's deps deliberately exclude it).
      kbdRef.current.onClose();
      // Do NOT invalidate ['columns'] here — the Dashboard's own completed handler
      // PATCHES that cache (zeroes live values). A refetch would race it and add
      // load (and on a weak monoblock, contribute to the re-render storm).
      qc.invalidateQueries({ queryKey: ['tank'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'current'] });
      qc.invalidateQueries({ queryKey: ['shifts', 'today'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sales-totals'] });
      // NB: the per-column 902 counter re-read is handled by the Dashboard's own
      // `completed` handler (it owns the grid card's 902); the modal no longer
      // shows 902, so it doesn't invalidate that query here.
      // Completion toast is fired from the Dashboard's `column:any:completed`
      // handler so it shows even when this modal is closed.
    };
    s.on(`column:${column.id}:tick`, onTick);
    s.on(`column:${column.id}:completed`, onCompleted);
    return () => {
      s.off(`column:${column.id}:tick`, onTick);
      s.off(`column:${column.id}:completed`, onCompleted);
    };
  }, [column.id, column.number, qc]);

  const computed = useMemo<{
    liters: number;
    amount: number;
    /** Set when sumRoundUp bumped the litres: the floored value and the extra so'm. */
    roundUp?: { from: number; extra: number };
  }>(() => {
    // So'm has no decimal part — strip every separator (space, comma, dot).
    // Otherwise "10.000" (ten thousand in UZ/RU locale) would parseFloat to 10
    // and a 10-so'm dose would reach the pump as ~2 ml, causing it to drift
    // unbounded until the operator hits Stop.
    const a = parseFloat(debAmountStr.replace(/[\s,.]/g, ''));
    // Litres are decimal — keep the LAST dot (or comma) as the decimal point,
    // strip the rest as grouping characters.
    const normaliseDecimal = (s: string) => {
      const cleaned = s.replace(/\s/g, '').replace(/,/g, '.');
      const idx = cleaned.lastIndexOf('.');
      if (idx < 0) return cleaned;
      return cleaned.slice(0, idx).replace(/\./g, '') + cleaned.slice(idx);
    };
    const l = parseFloat(normaliseDecimal(debLitersStr));
    if (mode === 'amount' && a > 0 && pricePerLiter > 0) {
      // Floored, the dose never exceeds the paid amount — unless sumRoundUp bumps
      // the remainder up (litersForAmount). Rounded up,
      // the sale books litres × price, so every readout downstream (start toast,
      // card, split total, summary) carries THAT sum, not the typed one.
      const liters = litersForAmount(a, pricePerLiter, sumRoundUp);
      const floored = Math.floor((a / pricePerLiter) * 100) / 100;
      if (sumRoundUp && liters > floored) {
        const amount = Math.round(liters * pricePerLiter);
        // The badge only when the booked sum differs from the typed one: an
        // overshoot under 0.5 so'm (89 000 at 7 699 → 11.56 L = 89 000.44) rounds
        // back to the typed sum, and a «+0 so'm» badge would only confuse.
        return amount > a ? { liters, amount, roundUp: { from: floored, extra: amount - a } } : { liters, amount };
      }
      return { liters, amount: a };
    }
    if (mode === 'liters' && l > 0) {
      return { liters: l, amount: +(l * pricePerLiter).toFixed(2) };
    }
    return { liters: 0, amount: 0 };
  }, [debAmountStr, debLitersStr, mode, pricePerLiter, sumRoundUp]);

  // Limits are liters-only now (both modes resolve to a litres target). A live
  // (un-debounced) copy drives the Start button enable so a preset tap is
  // validated instantly.
  const liveLitersComputed = useMemo(() => {
    if (mode === 'liters') {
      const l = parseFloat(litersStr.replace(/,/g, ''));
      return l > 0 ? l : 0;
    }
    const a = parseFloat(amountStr.replace(/[\s,.]/g, ''));
    return a > 0 && pricePerLiter > 0 ? litersForAmount(a, pricePerLiter, sumRoundUp) : 0;
  }, [litersStr, amountStr, mode, pricePerLiter, sumRoundUp]);

  const belowMinLiters =
    minFillLiters > 0 && computed.liters > 0 && computed.liters < minFillLiters;
  const aboveMaxLiters =
    maxFillLiters > 0 && computed.liters > 0 && computed.liters > maxFillLiters;
  const liveBelowMin =
    minFillLiters > 0 && liveLitersComputed > 0 && liveLitersComputed < minFillLiters;
  const liveAboveMax = maxFillLiters > 0 && liveLitersComputed > maxFillLiters;

  // Quick-fill presets (defensive: backend already caps at 5 and drops zeros).
  const fastL = (fastLiters ?? []).filter((v) => Number(v) > 0).slice(0, 5);
  const fastA = (fastAmounts ?? []).filter((v) => Number(v) > 0).slice(0, 5);
  // Compact preset label for amounts: 50000 → "50K", 1000000 → "1M".
  const fmtFast = (v: number) => {
    if (v >= 1_000_000 && v % 1_000_000 === 0) return `${v / 1_000_000}M`;
    if (v >= 1000 && v % 1000 === 0) return `${v / 1000}K`;
    return v.toLocaleString();
  };

  // Split-payment derived state. The total is the amount the backend will
  // actually book on completion (saleAmount), NOT the typed summa: they can
  // differ (sumRoundUp, a sum that is not round). Matching it keeps the split summing to the sale total so it isn't
  // silently degraded to a single tender on the server.
  // A fill already on the tablo → the payment (single or split) applies to THAT
  // transaction, so the total is the dispensed amount, not the (disabled) input.
  const payTotal = fillOnTablo
    ? Math.round(Number(live.amount) || 0)
    : saleAmount(computed.liters, pricePerLiter) || 0;
  const splitRemainder = Math.max(0, payTotal - splitA1);
  // Split is always available: limit orders (known total), corporate clients, AND
  // full-fill. For full-fill the total isn't known until the fill ends, so the
  // operator just enters the FIRST tender's amount and the backend reanchors the
  // second tender to the actual amount at completion (reanchorSplitToTotal).
  const canSplit = fullFill || payTotal > 0;
  const splitValid =
    canSplit &&
    splitOpen &&
    splitA1 > 0 &&
    splitM1 !== splitM2 &&
    // Known total → the first tender must leave a positive remainder. Full-fill
    // (total unknown yet) → any positive first tender is valid.
    (payTotal <= 0 || splitA1 < payTotal);
  // Tenders selectable as a single payment (debt included for corporate) and
  // inside a split (debt excluded — a split is between real tenders).
  const SINGLE_TENDERS: PAY_METHOD[] = [
    PAY_METHOD.CASH,
    PAY_METHOD.CARD,
    PAY_METHOD.CLICK,
    PAY_METHOD.PAYME,
    PAY_METHOD.OSON,
    PAY_METHOD.HUMO,
    PAY_METHOD.TRANSFER,
    PAY_METHOD.DEBT,
  ];
  const SPLIT_TENDERS = SINGLE_TENDERS.filter((m) => m !== PAY_METHOD.DEBT);

  // ── THE split rule — one source of truth for every request body ──────────
  // Both start() and sbros() used to inline their own `if (splitValid)` copy,
  // and an invalid split was silently DROPPED: the operator opened the panel,
  // entered a breakdown, and the order went out as a plain single-tender sale
  // with no warning (reported 2026-08-01 — «bo'lib to'lash reset bo'lib
  // ketmoqda»). Returns:
  //   null      → panel closed: single tender, callers send payments: null
  //   PayLine[] → coherent 2-way split to put on the wire
  //   'invalid' → panel OPEN but incomplete/contradictory — callers MUST block
  //               with splitErrorText() instead of quietly discarding intent.
  const splitPayload = ():
    | { method: PAY_METHOD; amount: number }[]
    | null
    | 'invalid' => {
    if (!splitOpen || !canSplit) return null;
    if (!splitValid) return 'invalid';
    return [
      { method: splitM1, amount: splitA1 },
      { method: splitM2, amount: splitRemainder },
    ];
  };
  const splitErrorText = () =>
    splitM1 === splitM2 ? t('common.splitDistinct') : t('dashboard.splitIncomplete');

  const start = async () => {
    setBusy(true);
    try {
      const body: any = {
        paymentMethod,
        vehiclePlate: vehiclePlate || undefined,
        clientId: clientId || undefined,
      };
      // Full fill → NO target (backend dispenses until Stop/Sbros). A limit
      // order — whether the operator drove it by litres OR by summa — sends a
      // litres target: the pump is commanded by volume, so we resolve the amount
      // to litres here (computed.liters) and never send amountTarget. The one
      // exception is «summa doza» (sumDose above): then the SUM goes, and the
      // backend resolves the same litres itself for the limits and the card.
      if (!fullFill) {
        if (computed.liters <= 0) {
          toast.error(t('common.error'), t('common.enterAmountOrLiters'));
          return;
        }
        if (sumDose) {
          body.amountTarget = Math.round(computed.amount);
          body.sumDose = true;
        } else {
          body.litersTarget = computed.liters;
        }
        // Min/max are liters-only — validate the resolved litres target.
        if (minFillLiters > 0 && computed.liters < minFillLiters) {
          toast.error(t('common.error'), t('dashboard.minFillLitersError', { v: minFillLiters }));
          return;
        }
        if (maxFillLiters > 0 && computed.liters > maxFillLiters) {
          toast.error(t('common.error'), t('dashboard.maxFillLitersError', { v: maxFillLiters }));
          return;
        }
      }
      // Attach a 2-way split (limit OR full-fill). The backend marks the sale
      // 'mixed', books each tender, and reanchors the LAST tender to the ACTUAL
      // amount at completion — so a full-fill (total unknown now) splits too: the
      // first tender is fixed, the second absorbs the rest. `paymentMethod` stays
      // the first tender as a fallback if the split is later cleared.
      // An OPEN-but-invalid split BLOCKS the start — see splitPayload().
      const split = splitPayload();
      if (split === 'invalid') {
        toast.error(t('common.error'), splitErrorText());
        return;
      }
      if (split) {
        body.payments = split;
        body.paymentMethod = splitM1;
      }
      await api.post(`/columns/${column.id}/start-fill`, body);
      // The armed preview is consumed by the fill — forget it so the unmount
      // cleanup below can't fire a clear-load (wire Sbros) at the just-started
      // pump when onClose() unmounts the modal.
      lastPreviewRef.current = null;
      // Optimistically mark this column as filling AND stage the order (target
      // liters/amount, or full-fill) so the dashboard card flips + shows the
      // ordered dose immediately, even before the first tick arrives via socket.
      qc.setQueryData<any[]>(['columns'], (prev) =>
        prev
          ? prev.map((c) =>
              c.id === column.id
                ? {
                    ...c,
                    status: 'filling',
                    orderFull: fullFill,
                    orderLiters: fullFill ? null : computed.liters,
                    orderAmount: fullFill ? null : Math.round(computed.amount),
                  }
                : c,
            )
          : prev,
      );
      // Rich start-toast: target liters + amount (or "full fill"), client,
      // plate, payment.
      const lines: string[] = [
        fullFill
          ? t('dashboard.fillFully')
          : `${fmtDose(computed.liters)} L · ${computed.amount.toLocaleString()}`,
      ];
      if (clientId) {
        const name = clients.find((c) => c.id === clientId)?.name;
        if (name) lines.push(`${t('common.client')}: ${name}`);
      }
      if (vehiclePlate) {
        lines.push(`${t('common.vehicle_plate')}: ${vehiclePlate}`);
      }
      if (split) {
        lines.push(
          `${t('common.payment')}: ${t(`common.${splitM1}`)} ${splitA1.toLocaleString()} + ` +
            `${t(`common.${splitM2}`)} ${splitRemainder.toLocaleString()}`,
        );
      } else {
        lines.push(`${t('common.payment')}: ${t(`common.${paymentMethod}`)}`);
      }
      toast.info(`№${column.number}: ${t('dashboard.filling')}`, lines.join('\n'));
      // Close the modal so the operator can queue another column. The fill
      // continues in the background (driven by the backend serial bus); live
      // progress is visible on the dashboard card and re-opening this column
      // shows the Stop view via the `live.status` socket subscription.
      onClose();
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    // Stopping PAUSES the fill on the tablo (BOTH a dosed limit fill and a full-
    // fill) so the operator can «Davom etish» (resume onto the same transaction)
    // or «Saqlash va Sbros» to finalise. Optimistically flip to idle (keeping the
    // live litres) so the tablo view shows without a filling-view flash; the
    // summary is mounted only at Sbros, not on stop.
    setLive((p) => ({ ...p, status: 'idle' }));
    try {
      await api.post(`/columns/${column.id}/stop-fill`);
      // Stopped before the fill began = the order is cancelled: refresh the badge.
      qc.invalidateQueries({ queryKey: ['columns'] });
    } catch (e: any) {
      toastApiError(e, t('common.error'));
      setLive((p) => ({ ...p, status: 'filling' }));
    } finally {
      setBusy(false);
    }
  };

  // «Davom etish»: resume a fill stopped on the tablo onto the SAME transaction —
  // the pump is re-Pusk'd with NO Sbros, so litres keep climbing and ONE combined
  // sale is recorded at the eventual Sbros. Works for a dosed fill (the pump's
  // preset caps it) and a full-fill; the stop→resume cycle may repeat.
  const resume = async () => {
    setBusy(true);
    try {
      await api.post(`/columns/${column.id}/resume-fill`);
      setLive((p) => ({ ...p, status: 'filling' }));
      qc.setQueryData<any[]>(['columns'], (prev) =>
        prev ? prev.map((c) => (c.id === column.id ? { ...c, status: 'filling' } : c)) : prev,
      );
      toast.info(`№${column.number}: ${t('dashboard.filling')}`);
      // Operator preference (2026-07-19): watch the resumed fill on the
      // dashboard card — don't keep the in-modal «quyilmoqda» view open.
      onClose();
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setBusy(false);
    }
  };

  const sbros = async () => {
    setBusy(true);
    // NB (2026-07-19, operator feedback): the «Quyish yakunlandi» summary view
    // is no longer mounted — after a successful Sbros the modal just closes and
    // the Dashboard completion toast is the confirmation. Checks are printed
    // on demand from the Sales page.
    try {
      // Carry the operator's final payment / client / plate so a last-moment
      // switch (e.g. card → debt) lands on the sale the completed-handler writes.
      // The split (if set) applies to THIS on-tablo transaction — its total is the
      // dispensed amount (payTotal), so the two tenders sum to it; sending `null`
      // for a single tender clears any previously-staged split. An OPEN-but-
      // invalid split BLOCKS the save — this is the money moment, an incomplete
      // breakdown must never silently book as a single tender (splitPayload()).
      const split = splitPayload();
      if (split === 'invalid') {
        toast.error(t('common.error'), splitErrorText());
        return;
      }
      const res = await api.post(`/columns/${column.id}/sbros`, {
        paymentMethod,
        clientId: clientId || undefined,
        vehiclePlate: vehiclePlate || undefined,
        payments: split,
      });
      // The bus cleared the staged order (active.litersTarget) inside sbros().
      // Refetch /columns so the dashboard "Buyurtma" badge clears even when the
      // fill stalled at 0 L: with no dispensed litres the socket tick-sbros
      // (keys on prev liters > 0) and the 'completed' event never fire, so the
      // now-until-Sbros order badge would otherwise hang until the 60s refetch.
      qc.invalidateQueries({ queryKey: ['columns'] });
      // `recovered` — the pump was found RUNNING (keypad Pusk re-started the
      // finished dose in the race window) and was stopped before the reset.
      // Tell the operator so the attendant re-Pusks for the next customer.
      if (res.data?.recovered) {
        toast.info(
          `№${column.number}: Sbros`,
          "TRK ishlab turgan edi — to'xtatilib saqlandi. Keyingi mijoz uchun Pusk qayta bosilsin",
        );
      }
      // No plain «Bo'sh» info toast (operator feedback) — the recovered warning
      // above is the only Sbros toast worth interrupting for.
      onClose();
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setBusy(false);
    }
  };

  const isFilling = live.status === 'filling';
  const inSummary = !!completedSummary && !isFilling;

  // ── Keyboard shortcuts (Enter = start/resume, Space = Sbros), with a confirm ──
  // For the operator's quick flow: type the dose → Enter → confirm → fill starts;
  // Space → confirm → Sbros. Enter also RESUMES a stopped full-fill. The shortcuts
  // mirror the green/amber buttons and use the SAME enable conditions.
  const [confirmAction, setConfirmAction] = useState<null | 'start' | 'resume' | 'sbros'>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  // Dose inputs — for auto-focus on open + Tab (litr → summa → to'liq quyish).
  const litersInputRef = useRef<HTMLInputElement>(null);
  const amountInputRef = useRef<HTMLInputElement>(null);
  // «To'liq quyish» switch — Tab target after the summa input (and Shift+Tab back).
  const fullFillSwitchRef = useRef<HTMLButtonElement>(null);
  // ↑ / ↓ walk the same chain as Tab — Litr → Summa → To'liq quyish (owner 2026-11-05):
  // no wrap at the ends, disabled fields skipped (full fill / a fill on the tablo).
  // stopPropagation so the Dialog FocusScope can't re-wrap the focus we set.
  const moveDoseFocus = (
    e: { key: string; preventDefault(): void; stopPropagation(): void },
    from: number,
  ): boolean => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;
    e.preventDefault();
    e.stopPropagation();
    const chain = [litersInputRef.current, amountInputRef.current, fullFillSwitchRef.current];
    const step = e.key === 'ArrowDown' ? 1 : -1;
    for (let i = from + step; i >= 0 && i < chain.length; i += step) {
      const el = chain[i];
      if (el && !el.disabled) {
        el.focus();
        if (el instanceof HTMLInputElement) el.select();
        break;
      }
    }
    return true;
  };
  // Mirrors the green Start button's disabled logic (inverted).
  const canStart =
    !busy &&
    !fillOnTablo &&
    (fullFill || !(!inputSettled || liveLitersComputed <= 0 || liveBelowMin || liveAboveMax));
  // The green button is «Davom etish» (resume) instead of Start when any fill is
  // stopped on the tablo (dosed or full-fill).
  const canResume = !busy && ((fillOnTablo && !doseCompleted) || armedDose) && column.connected;
  const canSbros = !busy; // the amber Sbros button is enabled whenever not busy

  // Latest flags for the (once-bound) key handler — avoids stale closures.
  const kbdRef = useRef({
    open: false,
    isFilling: false,
    inSummary: false,
    canStart: false,
    canResume: false,
    canSbros: false,
    mode,
    onClose,
  });
  kbdRef.current = { open: !!confirmAction, isFilling, inSummary, canStart, canResume, canSbros, mode, onClose };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = kbdRef.current;
      if (k.open) return; // the confirm dialog handles its own Enter/Esc
      // Summary view («Quyish yakunlandi») — Enter OR Space closes the modal
      // (no inputs here, so Space is safe to hijack).
      if (k.inSummary) {
        if (e.key === 'Enter' || e.code === 'Space' || e.key === ' ') {
          e.preventDefault();
          k.onClose();
        }
        return;
      }
      if (k.isFilling) return; // only in the start / on-tablo view
      const ae = document.activeElement as HTMLElement | null;
      const tag = ae?.tagName;
      const inputMode = ae?.getAttribute?.('inputmode') ?? '';
      const numericInput = tag === 'INPUT' && (inputMode === 'decimal' || inputMode === 'numeric');
      // Genuine TEXT entry where a space is a real character (the vehicle-plate
      // field, e.g. "01 A 123 BC"). The numeric litr/summa inputs are NOT this —
      // Space there should still trigger Sbros (the dose input is auto-focused).
      const textEntry = (tag === 'INPUT' && !numericInput) || tag === 'TEXTAREA' || ae?.isContentEditable === true;
      const combo =
        ae?.getAttribute?.('aria-expanded') === 'true' || ae?.getAttribute?.('role') === 'combobox';
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        // Focus has left the dose chain (a preset button, the dialog body…): ↑/↓
        // bring it back to the current mode's input (owner 2026-11-20). Inside the
        // chain the inputs' own handlers walk it; where the arrows already mean
        // something (an open select, a text field being typed in) leave them alone.
        const chain = [litersInputRef.current, amountInputRef.current, fullFillSwitchRef.current];
        if (chain.includes(ae as HTMLInputElement | HTMLButtonElement | null)) return;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae?.isContentEditable || combo) return;
        const input = k.mode === 'amount' ? amountInputRef.current : litersInputRef.current;
        const target = input && !input.disabled ? input : fullFillSwitchRef.current;
        if (!target || target.disabled) return;
        e.preventDefault();
        target.focus();
        if (target instanceof HTMLInputElement) target.select();
        return;
      }
      if (e.key === 'Enter') {
        if (combo) return; // let an open select pick its option
        if (k.canResume) {
          // On-tablo / armed-dose view: Enter = «Davom etish» (resume). It opens
          // the confirm dialog («Nasos qayta ishga tushadi») with «Ha» focused, so
          // a second Enter confirms and re-Pusks. The dialog is the safety gate:
          // unlike the pre-ba51d67 single-Enter DIRECT re-Pusk, fuel now flows only
          // after the operator sees the warning and confirms. Space maps to Sbros.
          e.preventDefault();
          setConfirmAction('resume');
        } else if (k.canStart) {
          e.preventDefault();
          setConfirmAction('start');
        }
      } else if (e.code === 'Space' || e.key === ' ') {
        if (textEntry || combo || !k.canSbros) return; // don't hijack Space while typing a plate
        e.preventDefault();
        setConfirmAction('sbros');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const runConfirm = () => {
    const a = confirmAction;
    setConfirmAction(null);
    if (busy) return; // keyboard path could re-enter while a request is in flight
    if (a === 'start') start();
    else if (a === 'resume') resume();
    else if (a === 'sbros') sbros();
  };

  // «Summa doza» (pump protocol v1.3): the station enabled it, this column's device
  // can, and the operator drives the order by summa (typed or a preset). Then the
  // preview and the start send the SUM; the backend still arms it as a sum only while
  // the column's price equals the settings price, else the same litres as always.
  const sumDose = sumDoseEnabled && !!column.sumDoseSupported && mode === 'amount';

  // ── Live «limit yukla» (НАБОР preview) ──────────────────────────────────
  // As the operator types litr/summa, push the resolved litres target to the
  // pump so its physical tablo shows the preset — the same cmd '9' load the
  // aska02 trk-server «Limit yukla» does. `computed.liters` already derives from
  // the 0.5s-debounced inputs (debLitersStr / debAmountStr), so this is naturally
  // debounced. Skipped in full-fill mode, while filling, in summary, on a tablo
  // fill, over an ARMED 0 L dose (the preview's Sbros would silently wipe the
  // ordered dose — the backend refuses too, this just avoids the wire chatter),
  // or when disconnected. A ref dedups identical values so we don't re-arm
  // on every unrelated re-render. The key names the kind too (`L:2.53` / `S:20000`):
  // a sum preview over a litre one (or back) is a different number on the pump.
  const lastPreviewRef = useRef<string | null>(null);
  useEffect(() => {
    if (fullFill || isFilling || inSummary || fillOnTablo || armedDose || !column.connected) return;
    const L = computed.liters;
    // Input cleared (empty / 0) → exit НАБОР: clear the armed preview so the pump
    // tablo doesn't keep a stale preset. Only fire if we actually armed one.
    if (!(L > 0)) {
      if (lastPreviewRef.current != null) {
        lastPreviewRef.current = null;
        api.post(`/columns/${column.id}/clear-load`).catch(() => {});
      }
      return;
    }
    const amount = Math.round(computed.amount);
    const key = sumDose ? `S:${amount}` : `L:${L}`;
    if (lastPreviewRef.current === key) return;
    lastPreviewRef.current = key;
    if (sumDose) api.post(`/columns/${column.id}/load-sum`, { amount }).catch(() => {});
    else api.post(`/columns/${column.id}/load-litr`, { liters: L }).catch(() => {});
  }, [computed.liters, computed.amount, sumDose, fullFill, isFilling, inSummary, fillOnTablo, armedDose, column.connected, column.id]);

  // «To'liq quyish» toggled ON → exit НАБОР: clear any preview-armed dose (plain
  // wire Sbros, no sale). Edge-triggered so it fires once per off→on flip.
  const prevFullFillRef = useRef(fullFill);
  useEffect(() => {
    if (fullFill && !prevFullFillRef.current) {
      lastPreviewRef.current = null;
      api.post(`/columns/${column.id}/clear-load`).catch(() => {});
    }
    prevFullFillRef.current = fullFill;
  }, [fullFill, column.id]);

  // Modal closed/unmounted (Cancel, Esc, backdrop, X) with a preview still
  // armed → clear it. Without this, an abandoned typed dose stays latched in
  // the pump's register — invisible on the dashboard (code 01 is masked as
  // idle) — and the next keypad Pusk dispenses exactly those litres
  // (stale-dose incident). start() nulls the ref on success, so a fill that
  // consumed the preview is never cleared from here.
  useEffect(() => {
    return () => {
      if (lastPreviewRef.current != null) {
        api.post(`/columns/${column.id}/clear-load`).catch(() => {});
      }
    };
  }, [column.id]);

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Content
        maxWidth="830px"
        onOpenAutoFocus={(e) => {
          // Fresh order — no dose on the tablo (no ⚠ warning), not filling, not in
          // the summary: drop the cursor straight into the litr input so the
          // operator can type → Enter. Otherwise let Radix pick its default focus.
          if (!isFilling && !inSummary && !fillOnTablo) {
            e.preventDefault();
            litersInputRef.current?.focus();
          }
        }}
      >
        <Dialog.Title style={{ display: 'flex', alignItems: 'center' }}>
          №{column.number}
          <Badge color={isFilling ? 'green' : column.connected ? 'gray' : 'red'} ml="2">
            {isFilling
              ? t('dashboard.filling')
              : column.connected
                ? t('dashboard.idle')
                : t('dashboard.noActive')}
          </Badge>
        </Dialog.Title>
        {!inSummary && !column.connected && (
          <Dialog.Description size="2" color="gray">
            {t('common.disconnected')}
          </Dialog.Description>
        )}

        {!inSummary && (
          <Box my="3" className="azs-readout">
            <Flex gap="6">
              <div>
                <Text size="2" color="gray">
                  {t('common.liters')}
                </Text>
                <Heading size="7">
                  <LiveNumber value={live.liters} format={fmtLiveLiters} />
                </Heading>
              </div>
              <div>
                <Text size="2" color="gray">
                  {t('common.amount')}
                </Text>
                <Heading size="7">
                  <LiveNumber value={live.amount} format={fmtLiveAmount} />
                </Heading>
              </div>
              <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
                <Text size="2" color="gray">
                  {t('common.price')}/L
                </Text>
                <Heading size="5">{pricePerLiter.toLocaleString()}</Heading>
              </div>
            </Flex>
          </Box>
        )}

        {inSummary ? (
          <>
            <Box mt="5" p="4" style={{ background: 'var(--green-3)', borderRadius: 8 }}>
              <Text
                color="green"
                weight="medium"
                as="div"
                mb="2"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {completedSummary.reason === 'manual_stop' ? (
                  <>
                    <StopIcon size={14} /> {t('dashboard.fillStopped')}
                  </>
                ) : (
                  <>
                    <CheckIcon size={14} /> {t('dashboard.fillCompleted')}
                  </>
                )}
              </Text>
              <Flex gap="6">
                <div>
                  <Text size="2" color="gray" as="div">
                    {t('common.liters')}
                  </Text>
                  <Heading size="6">{fmtDose(completedSummary.liters)}</Heading>
                </div>
                <div>
                  <Text size="2" color="gray" as="div">
                    {t('common.amount')}
                  </Text>
                  <Heading size="6">{completedSummary.amount.toLocaleString()}</Heading>
                </div>
              </Flex>
              {(completedSummary.clientId ||
                completedSummary.vehiclePlate ||
                completedSummary.paymentMethod) && (
                <Box mt="3" pt="3" style={{ borderTop: '1px solid var(--green-6)' }}>
                  <Flex direction="column" gap="1">
                    {completedSummary.clientId && (
                      <Flex gap="2">
                        <Text size="2" color="gray" style={{ minWidth: 110 }}>
                          {t('common.client')}:
                        </Text>
                        <Text size="2" weight="medium">
                          {clients.find((c) => c.id === completedSummary.clientId)?.name ?? '—'}
                        </Text>
                      </Flex>
                    )}
                    {completedSummary.vehiclePlate && (
                      <Flex gap="2">
                        <Text size="2" color="gray" style={{ minWidth: 110 }}>
                          {t('common.vehicle_plate')}:
                        </Text>
                        <Text size="2" weight="medium">
                          {completedSummary.vehiclePlate}
                        </Text>
                      </Flex>
                    )}
                    <Flex gap="2">
                      <Text size="2" color="gray" style={{ minWidth: 110 }}>
                        {t('common.payment')}:
                      </Text>
                      <Text size="2" weight="medium">
                        {t(`common.${completedSummary.paymentMethod}`)}
                      </Text>
                    </Flex>
                  </Flex>
                </Box>
              )}
            </Box>
            <Flex gap="2" mt="4" justify="end">
              {/* Chek chop etish tugmasi yashirilgan (`false &&`) — qayta yoqish uchun olib tashlang. */}
              {false && lastSale && (
                <Button variant="soft" size="3" onClick={printLastCheck}>
                  <ReceiptIcon size={16} /> {t('receipt.printCheck')}
                </Button>
              )}
              <Button color="gray" variant="soft" size="3" onClick={onClose}>
                {t('common.close')}
              </Button>
            </Flex>
          </>
        ) : !isFilling ? (
          <>
            {/* Tabloda quyilgan (sbros qilinmagan) doza bor — yangi buyurtma
                (limit / to'liq quyish) bloklangan. «Davom ettirish» bilan shu
                quyishni davom ettirish yoki «Sbros» bilan yakunlash mumkin. */}
            {fillOnTablo && (
              <Box
                mt="3"
                p="3"
                style={{
                  background: 'var(--amber-3)',
                  border: '1px solid var(--amber-6)',
                  borderRadius: 8,
                }}
              >
                <Text size="2" color="amber" weight="medium" as="div">
                  ⚠ {doseCompleted ? t('dashboard.doseCompletedSbros') : t('dashboard.fillOnTabloWarn')}
                </Text>
              </Box>
            )}
            {/* Limit dose armed on the firmware but 0 L dispensed (0 L stall). The
                card looks idle but a keypad PUSK would run it — steer the operator
                to Resume (attributed) or Cancel (Sbros → disarm). */}
            {armedDose && (
              <Box
                mt="3"
                p="3"
                style={{
                  background: 'var(--amber-3)',
                  border: '1px solid var(--amber-6)',
                  borderRadius: 8,
                }}
              >
                <Text size="2" color="amber" weight="medium" as="div">
                  ⚠ {t('dashboard.doseArmedWarning', {
                    liters: column.orderLiters != null ? Number(column.orderLiters).toFixed(2) : '—',
                  })}
                </Text>
              </Box>
            )}
            {/* Below-min / above-max warning for a limit order. The Start button
                stays disabled until the operator corrects the litres (no auto-fix). */}
            {!fullFill && !fillOnTablo && (belowMinLiters || aboveMaxLiters) && (
              <Box
                mt="3"
                p="3"
                style={{
                  background: 'var(--amber-3)',
                  border: '1px solid var(--amber-6)',
                  borderRadius: 8,
                }}
              >
                <Text size="2" color="amber" weight="medium" as="div">
                  ⚠{' '}
                  {belowMinLiters
                    ? t('dashboard.minFillLitersError', { v: minFillLiters })
                    : t('dashboard.maxFillLitersError', { v: maxFillLiters })}
                </Text>
              </Box>
            )}
            <div className="azs-fill-panel">
              {/* ── Liter ─────────────────────────────────────────────── */}
              <div className="azs-fill-row" style={{ gap: '70px' }}>
                <div className="azs-fill-row__input">
                  <label className="azs-form-label">{t('common.liters')}</label>
                  {/* sumRoundUp bumped the litres: a CONTROLLED tooltip at the input's
                      top-right corner says so by itself — no hover (the operator is busy
                      typing the summa), no layout shift (portal). Open only while the
                      booked sum differs from the typed one (see `computed`) and the input
                      is live. The trigger is a plain span around the whole field: Radix's
                      TextField ref/props land on the inner <input>, which stops short of
                      the «L» slot, so anchoring there would miss the corner. */}
                  <Tooltip
                    className="azs-roundup-tip"
                    open={!!computed.roundUp && !fullFill && !fillOnTablo}
                    side="top"
                    align="end"
                    content={
                      computed.roundUp
                        ? t('dashboard.sumRoundUpTip', {
                            from: computed.roundUp.from.toFixed(2),
                            to: computed.liters.toFixed(2),
                            extra: computed.roundUp.extra.toLocaleString('en-US'),
                          })
                        : ''
                    }
                  >
                    <span>
                      <TextField.Root
                        ref={litersInputRef}
                        size="3"
                        placeholder={t('dashboard.litersPlaceholder')}
                        value={
                          mode === 'liters'
                            ? groupThousandsDecimal(litersStr)
                            : computed.liters > 0
                              ? fmtDose(computed.liters)
                              : ''
                        }
                        onChange={(e) => {
                          touchedRef.current = true;
                          setMode('liters');
                          setLitersStr(e.target.value.replace(/[^\d.]/g, ''));
                        }}
                        onKeyDown={(e) => {
                          if (moveDoseFocus(e, 0)) return;
                          // Tab → move the cursor to the summa input (skip the preset
                          // buttons that sit between them in the DOM). stopPropagation so
                          // Radix's Dialog FocusScope handler (which bubbles above us) can't
                          // re-wrap the focus we just set — see the summa handler below.
                          if (e.key === 'Tab' && !e.shiftKey) {
                            e.preventDefault();
                            e.stopPropagation();
                            amountInputRef.current?.focus();
                            amountInputRef.current?.select();
                          }
                        }}
                        inputMode="decimal"
                        disabled={fullFill || fillOnTablo}
                        color={litersSettled && (belowMinLiters || aboveMaxLiters) ? 'red' : undefined}
                      >
                        <TextField.Slot side="right">
                          <Text size="2" color="gray">
                            L
                          </Text>
                        </TextField.Slot>
                      </TextField.Root>
                    </span>
                  </Tooltip>
                </div>
                {fastL.length > 0 && (
                  <div
                    className={'azs-fast-btns' + (fullFill || fillOnTablo ? ' is-disabled' : '')}
                  >
                    {fastL.map((v) => (
                      <button
                        key={v}
                        type="button"
                        disabled={fullFill || fillOnTablo}
                        className={
                          'azs-fast-btn' +
                          (mode === 'liters' && Number(litersStr) === v ? ' is-active' : '')
                        }
                        onClick={() => {
                          touchedRef.current = true;
                          setMode('liters');
                          setLitersStr(String(v));
                          // Preset tap is deterministic — skip the 0.5s typing
                          // debounce so Start enables + НАБОР arms instantly.
                          setDebLitersStr(String(v));
                        }}
                      >
                        {v} L
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* ── Summa ─────────────────────────────────────────────── */}
              <div className="azs-fill-row" style={{ gap: '70px' }}>
                <div className="azs-fill-row__input">
                  <label className="azs-form-label">{t('common.amount')}</label>
                  <TextField.Root
                    ref={amountInputRef}
                    size="3"
                    placeholder={t('dashboard.amountPlaceholder')}
                    value={
                      mode === 'amount'
                        ? // sumRoundUp bumped the litres and the operator has left the
                          // field (Tab onward, a summa preset tap) → the BOOKED sum
                          // (100 023), the one every other readout carries. While the
                          // field is focused it shows the typed digits, so editing never
                          // fights a rewrite and the typed 100 000 is never lost.
                          computed.roundUp && !amountFocused && !fullFill && !fillOnTablo
                          ? Math.round(computed.amount).toLocaleString('en-US')
                          : groupThousands(amountStr)
                        : computed.amount > 0
                          ? Math.round(computed.amount).toLocaleString('en-US')
                          : ''
                    }
                    onFocus={() => setAmountFocused(true)}
                    onBlur={() => setAmountFocused(false)}
                    onChange={(e) => {
                      touchedRef.current = true;
                      setMode('amount');
                      setAmountStr(e.target.value.replace(/\D/g, ''));
                    }}
                    onKeyDown={(e) => {
                      if (moveDoseFocus(e, 1)) return;
                      if (e.key !== 'Tab') return;
                      // We set focus manually below. stopPropagation is REQUIRED: Radix's
                      // Dialog FocusScope has its own onKeyDown on the content container
                      // (which bubbles above this input). Without it, on Shift+Tab it runs
                      // AFTER us, sees the liter input we just focused (the first tabbable
                      // edge), and — because the modal loops — wraps focus to the LAST
                      // element instead. Stopping the bubble keeps our target.
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.shiftKey) {
                        // Shift+Tab → back to the litr input (skip the preset buttons
                        // that sit between them in the DOM).
                        litersInputRef.current?.focus();
                        litersInputRef.current?.select();
                      } else {
                        // Tab → jump to the «To'liq quyish» switch (skip the presets).
                        fullFillSwitchRef.current?.focus();
                      }
                    }}
                    inputMode="numeric"
                    disabled={fullFill || fillOnTablo}
                  />
                </div>
                {fastA.length > 0 && (
                  <div
                    className={'azs-fast-btns' + (fullFill || fillOnTablo ? ' is-disabled' : '')}
                  >
                    {fastA.map((v) => (
                      <button
                        key={v}
                        type="button"
                        disabled={fullFill || fillOnTablo}
                        className={
                          'azs-fast-btn' +
                          (mode === 'amount' && Number(amountStr) === v ? ' is-active' : '')
                        }
                        onClick={() => {
                          touchedRef.current = true;
                          setMode('amount');
                          setAmountStr(String(v));
                          // Preset tap is deterministic — skip the 0.5s typing
                          // debounce so Start enables + НАБОР arms instantly.
                          setDebAmountStr(String(v));
                        }}
                      >
                        {fmtFast(v)}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* ── To'liq quyish (full fill) — iOS-style switch ──────────
                  When on, the litr/summa inputs above are disabled and the
                  fill starts with no target (pump runs until Stop/Sbros). */}
              <label className="azs-fullfill">
                <span className="azs-fullfill__label">{t('dashboard.fillFully')}</span>
                <button
                  type="button"
                  role="switch"
                  ref={fullFillSwitchRef}
                  aria-checked={fullFill}
                  disabled={fillOnTablo}
                  className={
                    'azs-switch' + (fullFill ? ' is-on' : '') + (fillOnTablo ? ' is-disabled' : '')
                  }
                  onClick={() => {
                    if (fillOnTablo) return;
                    touchedRef.current = true;
                    setFullFill((v) => !v);
                  }}
                  onKeyDown={(e) => {
                    if (moveDoseFocus(e, 2)) return;
                    // ← off, → on (owner 2026-11-05); Enter / Space keep Start / Sbros.
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      e.stopPropagation();
                      if (fillOnTablo) return;
                      touchedRef.current = true;
                      setFullFill(e.key === 'ArrowRight');
                      return;
                    }
                    // Shift+Tab → back to the summa input (vice-versa of the summa
                    // Tab). Only when summa is enabled — it's disabled in full-fill /
                    // on-tablo mode, so then fall through to the browser's default order.
                    // stopPropagation so the Dialog FocusScope can't re-wrap our focus.
                    if (e.key === 'Tab' && e.shiftKey && !fullFill && !fillOnTablo) {
                      e.preventDefault();
                      e.stopPropagation();
                      amountInputRef.current?.focus();
                      amountInputRef.current?.select();
                    }
                  }}
                >
                  <span className="azs-switch__knob" />
                </button>
              </label>

              {/* ── To'lov turi (single tap, or 2-way split) — one row:
                  [label] [tenders / split] [split toggle ⟶ far right] ──────── */}
              <div className="azs-pay">
                <button
                  type="button"
                  className={
                    'azs-pay__split-toggle' +
                    (splitOpen ? ' is-active' : '') +
                    (canSplit ? '' : ' is-disabled')
                  }
                  disabled={!canSplit}
                  onClick={() => {
                    if (!canSplit) return;
                    touchedRef.current = true;
                    setSplitOpen((o) => !o);
                    // Seed the first tender from the current single choice.
                    if (!splitOpen) {
                      const m1 =
                        paymentMethod === PAY_METHOD.DEBT ? PAY_METHOD.CARD : paymentMethod;
                      setSplitM1(m1);
                      setSplitM2(m1 === PAY_METHOD.CASH ? PAY_METHOD.CARD : PAY_METHOD.CASH);
                    }
                  }}
                >
                  ➗ {t('common.splitPayment')}
                </button>
                <div className="azs-pay__body">
                  {!splitOpen || !canSplit ? (
                    <div className="azs-pay__tenders">
                      {SINGLE_TENDERS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={'azs-fast-btn' + (paymentMethod === m ? ' is-active' : '')}
                          onClick={() => {
                            touchedRef.current = true;
                            setPaymentMethod(m);
                          }}
                        >
                          {t(`common.${m}`)}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="azs-pay__split">
                      <div className="azs-pay__split-row">
                        <Select.Root
                          value={splitM1}
                          onValueChange={(v) => {
                            touchedRef.current = true;
                            setSplitM1(v as PAY_METHOD);
                          }}
                        >
                          <Select.Trigger />
                          <Select.Content>
                            {SPLIT_TENDERS.map((m) => (
                              <Select.Item key={m} value={m}>
                                {t(`common.${m}`)}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        <TextField.Root
                          size="2"
                          inputMode="numeric"
                          placeholder="0"
                          value={splitA1 ? groupThousands(String(splitA1)) : ''}
                          onChange={(e) => {
                            touchedRef.current = true;
                            const n = Math.max(0, Number(e.target.value.replace(/\D/g, '')) || 0);
                            // Cap the first tender to the total only when the total is
                            // KNOWN (>0). Capping against payTotal=0 — dose/summa not
                            // typed yet — turned every keystroke into Math.min(0, n)=0:
                            // the field silently swallowed the digits, A1 stayed 0, the
                            // split went invalid and the order used to go out WITHOUT it
                            // (the «bo'lib to'lash reset» incident). Validity is enforced
                            // at start/sbros via splitPayload(), which BLOCKS with a
                            // readable reason instead of dropping.
                            setSplitA1(!fullFill && payTotal > 0 ? Math.min(payTotal, n) : n);
                          }}
                        />
                      </div>
                      <div className="azs-pay__split-row">
                        <Select.Root
                          value={splitM2}
                          onValueChange={(v) => {
                            touchedRef.current = true;
                            setSplitM2(v as PAY_METHOD);
                          }}
                        >
                          <Select.Trigger />
                          <Select.Content>
                            {SPLIT_TENDERS.map((m) => (
                              <Select.Item key={m} value={m}>
                                {t(`common.${m}`)}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        <div className="azs-pay__remainder">
                          {/* Full-fill: total unknown until completion → 2nd tender
                              takes "the rest". Limit: show the exact remainder. */}
                          {fullFill ? t('common.remaining') : splitRemainder.toLocaleString()}
                        </div>
                      </div>
                      {!splitValid && (splitM1 === splitM2 || !fullFill) && (
                        <Text size="1" color="red">
                          {splitM1 === splitM2
                            ? t('common.splitDistinct')
                            : t('common.remaining') + ': ' + splitRemainder.toLocaleString()}
                        </Text>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <Flex gap="3" mt="3">
              <Box flexGrow="1">
                <label className="azs-form-label" style={{ display: 'block', marginBottom: 6 }}>
                  {t('common.client')}
                </label>
                <SearchSelect
                  options={clients.map((c) => ({ value: c.id, label: c.name }))}
                  value={clientId}
                  onChange={(v) => {
                    touchedRef.current = true;
                    setClientId(v);
                    setVehiclePlate('');
                    // Picking a client flips the payment to Korporativ
                    // (transfer) — the operator can still tap another tender if
                    // the driver pays at the pump. Clearing the client (✕)
                    // snaps it back to the default tender for plain (non-corp) transactions.
                    if (v) setPaymentMethod(PAY_METHOD.TRANSFER);
                    else setPaymentMethod(defaultPayment);
                  }}
                  placeholder={t('common.select_client')}
                  searchPlaceholder={t('common.search_client')}
                  width="100%"
                />
              </Box>
              <Box flexGrow="1">
                <label className="azs-form-label" style={{ display: 'block', marginBottom: 6 }}>
                  {t('common.vehicle_plate')}
                  <span style={{ color: 'var(--gray-10)', fontWeight: 400, marginLeft: 6 }}>
                    ({t('dashboard.vehiclePlateOptional')})
                  </span>
                </label>
                {clientId ? (
                  // Corporate fill: the plate must be a REGISTERED vehicle, so it
                  // is always picked from the registry — and the registry can be
                  // extended right here when a new truck shows up.
                  <Flex gap="2" align="center">
                    <Box flexGrow="1" style={{ minWidth: 0 }}>
                      <SearchSelect
                        options={vehicles.map((v) => ({
                          value: v.plate,
                          label: v.model ? `${v.plate} — ${v.model}` : v.plate,
                        }))}
                        value={vehiclePlate}
                        onChange={(v) => {
                          touchedRef.current = true;
                          setVehiclePlate(v);
                        }}
                        placeholder={t('common.select_plate')}
                        searchPlaceholder={t('common.search_plate')}
                        width="100%"
                      />
                    </Box>
                    <Button
                      size="2"
                      variant="soft"
                      title={t('common.add_vehicle')}
                      aria-label={t('common.add_vehicle')}
                      onClick={() => {
                        setVehForm({ plate: '' });
                        setVehDlg(true);
                      }}
                    >
                      +
                    </Button>
                  </Flex>
                ) : (
                  // No client = retail fill: no registry to pick from, so the
                  // plate stays free text (it is only a snapshot on the sale).
                  <TextField.Root
                    placeholder="01 A 123 BC"
                    value={vehiclePlate}
                    onChange={(e) => {
                      touchedRef.current = true;
                      setVehiclePlate(e.target.value.toUpperCase());
                    }}
                  />
                )}
              </Box>
            </Flex>

            {/* Last transaction on this column — liter, summa + print check. */}
            {lastSale && (
              <Flex
                mt="3"
                p="3"
                align="center"
                justify="between"
                gap="3"
                style={{ background: 'var(--gray-3)', borderRadius: 8 }}
              >
                <Box>
                  <Text size="1" color="gray" as="div">
                    {t('dashboard.lastTransaction')}
                  </Text>
                  <Flex gap="4" align="baseline" mt="1">
                    <Text size="4" weight="bold">
                      {Number(lastSale.liters).toFixed(2)} L
                    </Text>
                    <Text size="4" weight="bold">
                      {Number(lastSale.amount).toLocaleString()}
                    </Text>
                  </Flex>
                </Box>
                {/* Chek chop etish tugmasi yashirilgan (`false &&`). */}
                {false && (
                  <Button variant="soft" size="2" onClick={printLastCheck}>
                    <ReceiptIcon size={16} /> {t('receipt.printCheck')}
                  </Button>
                )}
              </Flex>
            )}

            <Flex gap="2" mt="4" justify="end" wrap="wrap">
              <Dialog.Close>
                <Button variant="soft" color="gray">
                  {t('common.cancel')}
                </Button>
              </Dialog.Close>
              <Button variant="soft" color="amber" onClick={sbros} disabled={busy}>
                <ResetIcon />{' '}
                {fillOnTablo ? 'Saqlash va Sbros' : armedDose ? t('dashboard.cancelOrder') : 'Sbros'}
              </Button>
              {fillOnTablo || armedDose ? (
                // A fill stopped on the tablo (dosed OR full-fill) OR a limit dose
                // armed-but-never-flowed (0 L stall). RESUME re-Pusks the SAME
                // transaction; the amber button (left) finalises/cancels it.
                <Button
                  color="green"
                  onClick={() => setConfirmAction('resume')}
                  disabled={busy || !column.connected || doseCompleted}
                >
                  <PlayIcon /> {t('dashboard.resumeFilling')}
                </Button>
              ) : (
                <Button
                  color="green"
                  onClick={start}
                  disabled={
                    busy ||
                    (!fullFill &&
                      // While the operator is typing, the 0.5s «limit yukla» preview
                      // hasn't armed yet — keep Start disabled until the input settles.
                      (!inputSettled || liveLitersComputed <= 0 || liveBelowMin || liveAboveMax))
                  }
                >
                  <PlayIcon />{' '}
                  {fullFill ? t('dashboard.fillFully') : t('dashboard.startFilling')}
                </Button>
              )}
            </Flex>
          </>
        ) : (
          <>
            <Box mt="3" p="3" style={{ background: 'var(--green-3)', borderRadius: 8 }}>
              <Text color="green" weight="medium" as="div">
                ● {t('dashboard.filling')}…
              </Text>
              {(() => {
                const cId = activeFill?.clientId ?? clientId ?? null;
                const plate = activeFill?.vehiclePlate ?? vehiclePlate ?? null;
                const pay = activeFill?.paymentMethod ?? paymentMethod;
                if (!cId && !plate && !pay) return null;
                return (
                  <Box mt="3" pt="3" style={{ borderTop: '1px solid var(--green-6)' }}>
                    <Flex direction="column" gap="1">
                      {cId && (
                        <Flex gap="2">
                          <Text size="2" color="gray" style={{ minWidth: 110 }}>
                            {t('common.client')}:
                          </Text>
                          <Text size="2" weight="medium">
                            {clients.find((c) => c.id === cId)?.name ?? '—'}
                          </Text>
                        </Flex>
                      )}
                      {plate && (
                        <Flex gap="2">
                          <Text size="2" color="gray" style={{ minWidth: 110 }}>
                            {t('common.vehicle_plate')}:
                          </Text>
                          <Text size="2" weight="medium">
                            {plate}
                          </Text>
                        </Flex>
                      )}
                      <Flex gap="2">
                        <Text size="2" color="gray" style={{ minWidth: 110 }}>
                          {t('common.payment')}:
                        </Text>
                        <Text size="2" weight="medium">
                          {t(`common.${pay}`)}
                        </Text>
                      </Flex>
                    </Flex>
                  </Box>
                );
              })()}
            </Box>
            <Flex gap="2" mt="4" justify="end">
              <Button color="red" size="3" onClick={stop} disabled={busy}>
                <StopIcon /> {t('dashboard.stopFilling')}
              </Button>
            </Flex>
          </>
        )}

        {/* Confirm for the Enter (start) / Space (Sbros) shortcuts. The action
            button is auto-focused so a second Enter/Space confirms, Esc cancels. */}
        <AlertDialog.Root
          open={!!confirmAction}
          onOpenChange={(o) => !o && setConfirmAction(null)}
        >
          <AlertDialog.Content
            maxWidth="420px"
            // Radix AlertDialog focuses the CANCEL button by default, so a plain
            // Enter would cancel (the fill never started). Move focus to the
            // confirm («Ha») button instead, so Enter/Space confirms.
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              confirmBtnRef.current?.focus();
            }}
          >
            <AlertDialog.Title size="6">
              {confirmAction === 'sbros'
                ? 'Sbros'
                : confirmAction === 'resume'
                  ? t('dashboard.resumeFilling')
                  : fullFill
                    ? t('dashboard.fillFully')
                    : t('dashboard.startFilling')}
            </AlertDialog.Title>
            <AlertDialog.Description size="6" weight="bold">
              {confirmAction === 'sbros'
                ? t('dashboard.confirmSbros')
                : confirmAction === 'resume'
                  ? t('dashboard.confirmResume')
                  : fullFill
                    ? t('dashboard.confirmFull')
                    : t('dashboard.confirmStart', {
                        l: computed.liters.toFixed(2),
                        a: Math.round(computed.amount).toLocaleString(),
                      })}
            </AlertDialog.Description>
            <Flex gap="3" mt="5" justify="end">
              <AlertDialog.Cancel>
                <Button variant="soft" color="gray" size="3">
                  {t('common.no')} (Esc)
                </Button>
              </AlertDialog.Cancel>
              <AlertDialog.Action>
                <Button
                  ref={confirmBtnRef}
                  color={confirmAction === 'sbros' ? 'amber' : 'green'}
                  size="3"
                  onClick={runConfirm}
                >
                  {t('common.yes')} (Enter)
                </Button>
              </AlertDialog.Action>
            </Flex>
          </AlertDialog.Content>
        </AlertDialog.Root>

        {/* Register a new vehicle for the selected client without leaving the
            pump screen — the operator is mid-order with a driver waiting. */}
        <Dialog.Root open={vehDlg} onOpenChange={(o) => { setVehDlg(o); if (!o) setVehForm({ plate: '' }); }}>
          <Dialog.Content maxWidth="420px">
            <Dialog.Title>{t('common.add_vehicle')}</Dialog.Title>
            <Dialog.Description size="1" color="gray" mb="3">
              {clients.find((c) => c.id === clientId)?.name ?? ''}
            </Dialog.Description>

            <Flex direction="column" gap="3">
              <Box>
                <label className="azs-form-label" style={{ display: 'block', marginBottom: 6 }}>
                  {t('common.vehicle_plate')}
                </label>
                <TextField.Root
                  size="3"
                  placeholder="01 A 123 BC"
                  value={vehForm.plate}
                  autoFocus
                  onChange={(e) => setVehForm({ ...vehForm, plate: e.target.value.toUpperCase() })}
                  onKeyDown={(e) => {
                    // Enter saves the vehicle. The parent modal treats Enter as
                    // "confirm the fill", so it must not bubble out of this form.
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      void saveVehicle();
                    }
                  }}
                />
              </Box>
              <Flex gap="3">
                <Box flexGrow="1">
                  <label className="azs-form-label" style={{ display: 'block', marginBottom: 6 }}>
                    {t('common.model')}
                  </label>
                  <TextField.Root
                    size="3"
                    value={vehForm.model ?? ''}
                    onChange={(e) => setVehForm({ ...vehForm, model: e.target.value })}
                  />
                </Box>
                <Box flexGrow="1">
                  <label className="azs-form-label" style={{ display: 'block', marginBottom: 6 }}>
                    {t('common.driver')}
                  </label>
                  <TextField.Root
                    size="3"
                    value={vehForm.driverName ?? ''}
                    onChange={(e) => setVehForm({ ...vehForm, driverName: e.target.value })}
                  />
                </Box>
              </Flex>
            </Flex>

            <Flex gap="3" mt="4" justify="end">
              <Dialog.Close>
                <Button variant="soft" color="gray" size="2">
                  {t('common.cancel')}
                </Button>
              </Dialog.Close>
              <Button size="2" onClick={() => void saveVehicle()} disabled={vehSaving}>
                {t('common.save')}
              </Button>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Memoised: the Dashboard re-renders on every fill tick of ANY column, while this
 *  modal gets fresh data from its own socket listener and queries — its props
 *  (a column snapshot, settings values, a stable onClose) do not change per tick. */
export default memo(FillingOrderModal);
