import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Box, Button, Dialog, Flex, Select, Separator,
  Text, TextArea, Tooltip,
} from '@radix-ui/themes';
import { useNavigate } from 'react-router-dom';
import { api } from '@/api/client';
import { useAuthStore } from '@/store/auth';
import { useApiMutation } from '@/hooks/useApiMutation';
import { toast, toastApiError } from '@/store/toast';
import { fmt902, fmtLiters, fmtDateTime } from '@/utils/format';
import { tankSnapLabel, type ShiftPriceSnap, type ShiftTankSnap } from '@/utils/shift';
import ConfirmDialog from '@/components/ConfirmDialog';
import {
  PowerIcon, PlusIcon, GaugeIcon, UserIcon, ClockIcon,
  DropletIcon, MoneyIcon, ReceiptIcon, WalletIcon, BoxIcon,
} from '@/components/statIcons';

// Delay before a KPI-tile tooltip opens on hover (ms) — slow enough that hints
// only surface on a genuine pause, not while glancing across the tiles.
const TIP_DELAY = 2000;

export default function ShiftDetailModal({ shiftId, onClose }: { shiftId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const nav = useNavigate();
  const { user, hasPerm, setUser } = useAuthStore();
  const [comment, setComment] = useState('');
  const [opId, setOpId] = useState('');
  const [show902, setShow902] = useState(false); // 902 panel — collapsed by default
  const [showFuel, setShowFuel] = useState(false); // tanks + prices panel — collapsed by default
  const [showComments, setShowComments] = useState(false); // comments — collapsed by default
  const [confirmClose, setConfirmClose] = useState(false); // close-shift confirm popup

  const { data: shift } = useQuery<any>({
    queryKey: ['shift', shiftId],
    queryFn: () => api.get(`/shifts/${shiftId}`).then((r) => r.data),
  });
  const { data: comments = [] } = useQuery<any[]>({
    queryKey: ['shift', shiftId, 'comments'],
    queryFn: () => api.get(`/shifts/${shiftId}/comments`).then((r) => r.data),
  });

  // Operator-role users in this branch — populates the handover picker. Only
  // fetched while the shift is open and the viewer can manage shifts.
  const { data: operators = [] } = useQuery<Array<{ id: string; fullName: string; username: string }>>({
    queryKey: ['shifts', 'operators'],
    queryFn: () => api.get('/shifts/operators').then((r) => r.data),
    enabled: shift?.status === 'open' && hasPerm('shifts.write'),
  });

  // Shift-level reconciliation: 902 dispensed (current − open) vs Sales recorded.
  // The diff is what gets auto-inserted as a 'lost' Sale when the shift closes,
  // guaranteeing open-902 ↔ close-902 matches Sales 100%.
  const { data: recon } = useQuery<{
    totalDispensed: number;
    totalRecorded: number;
    totalRecordedAmount: number;
    totalDiff: number;
    perColumn: Array<{
      columnNumber: number;
      open902: number | null;
      current902: number | null;
      dispensed: number | null;
      recorded: number;
      recordedAmount: number;
      diff: number | null;
      // Benzin ERP: the nozzle's product and the price its 902 Δ is valued at
      // (null → the shift's legacy single price below).
      fuelCode?: string | null;
      pricePerLiter?: number | null;
    }>;
  }>({
    queryKey: ['shift', shiftId, 'reconcile'],
    queryFn: () => api.get(`/shifts/${shiftId}/reconcile-preview`).then((r) => r.data),
    // Run for closed shifts too (902 open→close snapshot is an audit record); only
    // poll live while the shift is open. Each poll is a real 902 read on every idle
    // column — on a pult bridge that is two keys on the pult and a 0.2 s LCD flip
    // (PULT-ACTOR.md READ_COUNTERS), so keep it slow; the close re-reads anyway.
    enabled: !!shift,
    refetchInterval: shift?.status === 'open' ? 30_000 : false,
  });

  // Live column state — gates the close button IN the modal (the modal now
  // always opens; a toast-only refusal hid WHY the close was blocked). Mirrors
  // the backend close-precheck: an actively-filling column (closing would cut
  // the fill) or a finished fill still on the tablo awaiting Sbros (closing
  // would auto-book it as 'lost'). Polled while open so the button self-enables
  // the moment the pump goes idle — on the Dashboard the socket keeps this
  // cache live anyway; the Shifts page relies on the interval. The server
  // re-checks at close regardless (TOCTOU) — this layer is UX.
  const { data: columns = [] } = useQuery<
    Array<{ id: string; number: number; active: boolean; connected: boolean; status: string; liveLiters: number; liveAmount: number }>
  >({
    queryKey: ['columns'],
    queryFn: () => api.get('/columns').then((r) => r.data),
    enabled: shift?.status === 'open',
    refetchInterval: shift?.status === 'open' ? 4000 : false,
  });
  const blockers = useMemo(() => {
    const live = columns.filter((c) => c.connected);
    const filling = live.filter((c) => c.status === 'filling');
    const pending = live.filter(
      (c) => c.status !== 'filling' && (Number(c.liveLiters) > 0 || Number(c.liveAmount) > 0),
    );
    return { filling, pending, any: filling.length > 0 || pending.length > 0 };
  }, [columns]);
  const reconDiff = Number(recon?.totalDiff ?? 0);
  const reconWarn = reconDiff > 0.1;
  // Columns the close reconcile cannot read right now. A 902 gap on them is NOT
  // booked at close (the close snapshot falls back to the last accounted
  // position) and surfaces in the NEXT shift instead (komakay 2026-11-16,
  // 486.71 L). Warned here, never a blocker — a night operator cannot wait hours.
  // Only the `connected` flag is trusted: an empty 902 in the preview also means
  // "the operator is on another pult screen" and cannot be told apart here.
  const offline = useMemo(() => columns.filter((c) => c.active && !c.connected), [columns]);
  // Price for the "computed amount" column (902 Δ × price): the shift's close
  // price on a closed shift, else the open price while it's still running.
  const reconPrice =
    Number(shift?.pricePerLiterAtClose) > 0
      ? Number(shift.pricePerLiterAtClose)
      : Number(shift?.pricePerLiterAtOpen ?? 0);
  // Benzin ERP: every nozzle is valued at ITS product's price; a nozzle with no
  // fuel type (and the cloud, which has no nozzle rows) keeps the single price.
  // The preview carries the product's price of TODAY — a closed shift is read at
  // the price it closed with, or an old shift would change with every new price.
  type ReconRow = NonNullable<typeof recon>['perColumn'][number];
  const closePriceOf = (code?: string | null) => {
    if (!code || shift?.status === 'open') return 0;
    const snap = ((shift?.pricesAtClose ?? []) as ShiftPriceSnap[]).find((p) => p.fuelCode === code);
    return Number(snap?.pricePerLiter ?? 0);
  };
  const priceOf = (c: ReconRow) => closePriceOf(c.fuelCode) || (Number(c.pricePerLiter) > 0 ? Number(c.pricePerLiter) : reconPrice);
  const deltaOf = (c: ReconRow) =>
    c.dispensed ?? (c.open902 != null && c.current902 != null ? +(c.current902 - c.open902).toFixed(3) : null);
  // Column B, "what the counter says the money should be". A sale keeps the price
  // it was sold at, so B = the booked sales + the litres with NO sale at the
  // nozzle's price. With one price all shift long that is exactly 902 Δ × price;
  // after a price change in the middle of the shift 902 Δ × the last price would
  // call a fully booked shift a mismatch (2026-12-28).
  const calcOf = (c: ReconRow) => {
    const d = deltaOf(c);
    const price = priceOf(c);
    if (d == null || price <= 0) return null;
    const unbooked = c.diff ?? +(d - Number(c.recorded)).toFixed(3);
    return Math.round(Number(c.recordedAmount) + unbooked * price);
  };
  const reconRows = recon?.perColumn ?? [];
  const hasFuel = reconRows.some((c) => !!c.fuelCode);
  // Did a product on these nozzles change its price during the shift?
  const priceChanged = reconRows.some((c) => {
    const atOpen = ((shift?.pricesAtOpen ?? []) as ShiftPriceSnap[]).find((p) => p.fuelCode === c.fuelCode);
    return atOpen != null && Number(atOpen.pricePerLiter) !== priceOf(c);
  });
  // One price across all nozzles, unchanged since the shift opened → the header
  // names it; otherwise it just says "902 Δ × price".
  const uniformPrice =
    !priceChanged && reconRows[0] && reconRows.every((c) => priceOf(c) === priceOf(reconRows[0])) ? priceOf(reconRows[0]) : null;
  const totalCalc = reconRows.some((c) => calcOf(c) != null) ? reconRows.reduce((sum, c) => sum + (calcOf(c) ?? 0), 0) : null;
  // Reconcile mark: do the booked sales cover what the counter dispensed? Green
  // check when equal (within rounding, 0.1%), red ✕ on a real gap (duplicates,
  // unbooked fuel), dash when there's nothing to compare.
  const matchMark = (recorded: number, calc: number | null) => {
    if (calc == null || calc <= 0) return <span style={{ color: 'var(--gray-8)' }}>—</span>;
    const ok = Math.abs(Math.round(recorded) - calc) <= Math.max(1, calc * 0.001);
    return (
      <svg
        viewBox="0 0 24 24" width="17" height="17" fill="none"
        stroke={ok ? 'var(--green-11)' : 'var(--red-11)'} strokeWidth={2.5}
        strokeLinecap="round" strokeLinejoin="round"
        style={{ display: 'inline-block', verticalAlign: 'middle' }}
        aria-label={ok ? 'match' : 'mismatch'}
      >
        {ok ? <path d="M20 6 9 17l-5-5" /> : <path d="M18 6 6 18M6 6l12 12" />}
      </svg>
    );
  };

  const commentMut = useApiMutation<{ body: string }, any>({
    mutationFn: (p) => api.post(`/shifts/${shiftId}/comments`, p).then((r) => r.data),
    successTitle: t('common.saved'),
    invalidate: [['shift', shiftId, 'comments']],
    onSuccess: () => setComment(''),
  });

  const closeMut = useApiMutation<void, any>({
    mutationFn: () => api.post(`/shifts/${shiftId}/close`).then((r) => r.data),
    successTitle: t('shifts.closeShift'),
    invalidate: [['shifts'], ['shifts-list'], ['shifts', 'current'], ['shifts', 'today']],
    onSuccess: async () => {
      // A "next shift" operator was picked → auto-login as them (new cookies, so
      // /auth/me returns them and the app keeps working without a re-login).
      if (opId) {
        try {
          const r = await api.post('/auth/switch-operator', { userId: opId });
          setUser(r.data.user);
          setOpId('');
          toast.success(t('shifts.operatorSwitched'));
          onClose();
          nav('/');
          return;
        } catch (e) {
          toastApiError(e, t('common.error'));
          // fall through to the normal logout path on failure
        }
      }
      if (shift?.openedById === user?.id) {
        api.post('/auth/logout').catch(() => {});
        setUser(null);
        toast.info(t('auth.logout'));
        nav('/login');
      } else {
        onClose();
      }
    },
    onError: (e) => {
      const data = e.response?.data;
      const code = data?.code || data?.message?.code;
      if (code === 'FILLING_ACTIVE') {
        const ids =
          data.fillingColumnNumbers || data.message?.fillingColumnNumbers ||
          data.fillingColumnIds || data.message?.fillingColumnIds || [];
        toast.error(t('shifts.fillingActive', { ids: ids.join(', ') }), t('dashboard.fillingActiveAlert'));
      } else if (code === 'SBROS_PENDING') {
        const ids =
          data.sbrosPendingColumnNumbers || data.message?.sbrosPendingColumnNumbers ||
          data.sbrosPendingColumnIds || data.message?.sbrosPendingColumnIds || [];
        toast.error(t('dashboard.sbrosPending', { ids: ids.join(', ') }), t('dashboard.sbrosPendingAlert'));
      } else {
        toastApiError(e, t('common.error'));
      }
    },
  });

  if (!shift) {
    return (
      <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
        <Dialog.Content maxWidth="400px"><Text>{t('common.loading')}</Text></Dialog.Content>
      </Dialog.Root>
    );
  }

  const isOpen = shift.status === 'open';
  // Benzin ERP: per-tank levels / per-product prices at open and close. Empty on
  // a station with no tanks / fuel types — the single legacy values then apply.
  const tanksOpen: ShiftTankSnap[] = shift.tanksAtOpen ?? [];
  const tanksClose: ShiftTankSnap[] = shift.tanksAtClose ?? [];
  const pricesOpen: ShiftPriceSnap[] = shift.pricesAtOpen ?? [];
  const pricesClose: ShiftPriceSnap[] = shift.pricesAtClose ?? [];
  const sumLiters = (list: ShiftTankSnap[]) => list.reduce((sum, x) => sum + Number(x.liters), 0);
  // Closing logs the opener out unless a next-shift operator was picked (then we
  // switch to them). Warn about the logout in the confirm so it's not a surprise.
  const willLogout = !opId && shift.openedById === user?.id;
  const closeDescription =
    t('shifts.closeConfirm') + (willLogout ? ' ' + t('shifts.closeLogoutWarning') : '');

  const requestClose = async () => {
    try {
      const pre = await api.get(`/shifts/${shiftId}/close-precheck`).then((r) => r.data);
      if (!pre.ok) {
        if (pre.anyFilling) {
          const ids = (pre.fillingColumnNumbers ?? pre.fillingColumnIds ?? []).join(', ');
          toast.error(t('shifts.fillingActive', { ids }), t('dashboard.fillingActiveAlert'));
        } else {
          const ids = (pre.sbrosPendingColumnNumbers ?? pre.sbrosPendingColumnIds ?? []).join(', ');
          toast.error(t('dashboard.sbrosPending', { ids }), t('dashboard.sbrosPendingAlert'));
        }
        return;
      }
      closeMut.mutate();
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    }
  };

  const submitComment = () => {
    const body = comment.trim();
    if (!body) return;
    commentMut.mutate({ body });
  };

  const handleClose = () => {
    qc.invalidateQueries({ queryKey: ['shifts'] });
    onClose();
  };

  return (
    <>
      <Dialog.Root open onOpenChange={(o) => !o && handleClose()}>
        <Dialog.Content maxWidth="760px">
          {/* Header — title + live status pill + labeled open/close dates */}
          <Flex justify="between" align="start" gap="3" mb="3">
            <Box style={{ minWidth: 0 }}>
              <Dialog.Title mb="1" size="5">{t('dashboard.currentShift')} #{shift.id}</Dialog.Title>
              <Flex direction="column" gap="1">
                <span className="azs-shift-meta">
                  <ClockIcon size={13} />
                  <span className="lbl">{t('shifts.openedAt')}:</span>
                  <span className="val">{fmtDateTime(shift.openedAt)}</span>
                  <span className="who">· {shift.openedByName}</span>
                </span>
                {!isOpen && shift.closedAt && (
                  <span className="azs-shift-meta">
                    <PowerIcon size={13} />
                    <span className="lbl">{t('shifts.closedAt')}:</span>
                    <span className="val">{fmtDateTime(shift.closedAt)}</span>
                    <span className="who">· {shift.closedByName}</span>
                  </span>
                )}
                {shift.currentOperatorName && shift.currentOperatorName !== shift.openedByName && (
                  <span className="azs-shift-meta"><span className="who">🔁 {shift.currentOperatorName}</span></span>
                )}
              </Flex>
            </Box>
            <span className={`azs-shift-status ${isOpen ? 'is-open' : 'is-closed'}`}>
              <span className="dot" /> {isOpen ? t('common.open') : t('common.closed')}
            </span>
          </Flex>

          {/* KPI tiles — six key metrics, one accent colour each */}
          <Box mb="3">
            <div className="azs-kpi-grid">
              {/* Total dispensed litres */}
              <Tooltip content={t('shifts.tipLiters')} delayDuration={TIP_DELAY}>
                <div className="azs-kpi k-blue">
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><DropletIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('shifts.totalLiters')}</span>
                  </div>
                  <span className="azs-kpi-value">{fmtLiters(shift.totalLiters)}<span className="u">L</span></span>
                </div>
              </Tooltip>
              {/* Total sales amount */}
              <Tooltip content={t('shifts.tipAmount')} delayDuration={TIP_DELAY}>
                <div className="azs-kpi k-green">
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><MoneyIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('shifts.totalAmount')}</span>
                  </div>
                  <span className="azs-kpi-value">
                    {Math.round(Number(shift.totalAmount)).toLocaleString()}<span className="u">{t('common.currencyUnit')}</span>
                  </span>
                </div>
              </Tooltip>
              {/* Transaction count */}
              <Tooltip content={t('shifts.tipTransactions')} delayDuration={TIP_DELAY}>
                <div className="azs-kpi k-violet">
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><ReceiptIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('common.transactions')}</span>
                  </div>
                  <span className="azs-kpi-value">{shift.totalTransactions}</span>
                </div>
              </Tooltip>
              {/* Expenses */}
              <Tooltip content={t('shifts.tipExpenses')} delayDuration={TIP_DELAY}>
                <div className="azs-kpi k-red">
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><WalletIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('shifts.totalExpenses')}</span>
                  </div>
                  <span className="azs-kpi-value" style={{ color: 'var(--k)' }}>
                    {Math.round(Number(shift.totalExpenses)).toLocaleString()}<span className="u">{t('common.currencyUnit')}</span>
                  </span>
                </div>
              </Tooltip>
              {/* Tank / reservoir */}
              <Tooltip content={t('shifts.tipTank')} delayDuration={TIP_DELAY}>
                <div className="azs-kpi k-cyan">
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><BoxIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('shifts.tankAtOpen')}</span>
                  </div>
                  {tanksOpen.length > 0 ? (
                    <>
                      <span className="azs-kpi-value">{fmtLiters(sumLiters(tanksOpen))}<span className="u">L</span></span>
                      {!isOpen && tanksClose.length > 0 && (
                        <span className="azs-kpi-sub">→ {fmtLiters(sumLiters(tanksClose))} L</span>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="azs-kpi-value">{fmtLiters(shift.tankLitersAtOpen)}<span className="u">L</span></span>
                      {!isOpen && shift.tankLitersAtClose != null && (
                        <span className="azs-kpi-sub">→ {fmtLiters(shift.tankLitersAtClose)} L</span>
                      )}
                    </>
                  )}
                </div>
              </Tooltip>
              {/* Reconcile diff (902 − sales) */}
              <Tooltip content={t('shifts.tipDiff')} delayDuration={TIP_DELAY}>
                <div className={`azs-kpi ${reconWarn ? 'k-orange' : 'k-green'}`}>
                  <div className="azs-kpi-head">
                    <span className="azs-kpi-ico"><GaugeIcon size={16} /></span>
                    <span className="azs-kpi-label">{t('shifts.reconcileDiff')}</span>
                  </div>
                  <span className="azs-kpi-value" style={{ color: 'var(--k)' }}>{fmtLiters(reconDiff)}<span className="u">L</span></span>
                </div>
              </Tooltip>
            </div>
          </Box>

          {/* Benzin ERP: every tank's level and every product's price at open → close. */}
          {(tanksOpen.length > 0 || pricesOpen.length > 0) && (
            <Box mb="3">
              <div className="azs-collapse">
                <button type="button" className="azs-collapse-head" onClick={() => setShowFuel((v) => !v)} aria-expanded={showFuel}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <BoxIcon size={15} /> {t('shifts.tanksPanel')}
                  </span>
                  <span className="azs-collapse-meta">
                    <svg className={`azs-collapse-chev ${showFuel ? 'open' : ''}`} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </span>
                </button>
                <div className={`azs-collapse-wrap ${showFuel ? 'open' : ''}`}>
                  <div className="azs-collapse-inner">
                    <div className="azs-collapse-body">
                      {tanksOpen.length > 0 && (
                        <table className="azs-table" style={{ fontSize: 13 }}>
                          <thead>
                            <tr>
                              <th>{t('fuel.tank')}</th>
                              <th style={{ textAlign: 'right' }}>{t('shifts.col902Open')} (L)</th>
                              <th style={{ textAlign: 'right' }}>{t('shifts.col902Close')} (L)</th>
                              <th style={{ textAlign: 'right' }}>{t('shifts.reconcileDiff')} (L)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {tanksOpen.map((x) => {
                              const after = tanksClose.find((c) => c.tankSyncId === x.tankSyncId);
                              const d = after ? +(Number(after.liters) - Number(x.liters)).toFixed(3) : null;
                              return (
                                <tr key={x.tankSyncId || x.number}>
                                  <td>{tankSnapLabel(x)} <span style={{ color: 'var(--gray-10)' }}>{x.name}</span></td>
                                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtLiters(x.liters)}</td>
                                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{after ? fmtLiters(after.liters) : '—'}</td>
                                  <td style={{ textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: d != null && d < 0 ? 'var(--red-11)' : d ? 'var(--green-11)' : 'var(--gray-11)' }}>
                                    {d != null ? `${d > 0 ? '+' : ''}${fmtLiters(d)}` : '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                      {pricesOpen.length > 0 && (
                        <table className="azs-table" style={{ fontSize: 13, marginTop: tanksOpen.length > 0 ? 10 : 0 }}>
                          <thead>
                            <tr>
                              <th>{t('fuel.fuelType')}</th>
                              <th style={{ textAlign: 'right' }}>{t('shifts.priceAtOpen')}</th>
                              <th style={{ textAlign: 'right' }}>{t('shifts.priceAtClose')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {pricesOpen.map((x) => {
                              const after = pricesClose.find((c) => c.fuelCode === x.fuelCode);
                              const changed = after != null && Number(after.pricePerLiter) !== Number(x.pricePerLiter);
                              return (
                                <tr key={x.fuelTypeSyncId || x.fuelCode}>
                                  <td>{x.fuelCode} <span style={{ color: 'var(--gray-10)' }}>{x.fuelName}</span></td>
                                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{Number(x.pricePerLiter).toLocaleString()}</td>
                                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: changed ? 700 : 400, color: changed ? 'var(--orange-11)' : undefined }}>
                                    {after ? Number(after.pricePerLiter).toLocaleString() : '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </Box>
          )}

          {/* Per-column 902: open snapshot → live/close 902 → Δ (auto). Collapsed by default. */}
          {recon && recon.perColumn.length > 0 && (
            <Box mb="3">
              <div className="azs-collapse">
                <button type="button" className="azs-collapse-head" onClick={() => setShow902((v) => !v)} aria-expanded={show902}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <GaugeIcon size={15} /> {t('shifts.counter902')}
                  </span>
                  <span className="azs-collapse-meta">
                    <span className="azs-collapse-badge">{t('shifts.dispensed')} +{fmt902(recon.totalDispensed)} L</span>
                    <svg className={`azs-collapse-chev ${show902 ? 'open' : ''}`} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </span>
                </button>
                <div className={`azs-collapse-wrap ${show902 ? 'open' : ''}`}>
                  <div className="azs-collapse-inner">
                    <div className="azs-collapse-body">
                      <table className="azs-table" style={{ fontSize: 13 }}>
                        <thead>
                          <tr>
                            <th>№</th>
                            {hasFuel && <th>{t('fuel.fuelType')}</th>}
                            <th style={{ textAlign: 'right' }}>{t('shifts.col902Open')}</th>
                            <th style={{ textAlign: 'right' }}>{t('shifts.col902Close')}</th>
                            <th style={{ textAlign: 'right' }}>{t('common.delta902')}</th>
                            <th style={{ textAlign: 'right' }}>{t('shifts.col902Amount')}</th>
                            <th style={{ textAlign: 'right' }}>
                              {uniformPrice != null
                                ? t('shifts.col902AmountCalc', { price: uniformPrice.toLocaleString() })
                                : t('shifts.col902AmountCalcMulti')}
                            </th>
                            <th style={{ textAlign: 'center' }}>{t('shifts.col902Match')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {recon.perColumn.map((c) => {
                            const before = c.open902;
                            const after = c.current902;
                            const d = deltaOf(c);
                            const calc = calcOf(c);
                            return (
                              <tr key={c.columnNumber}>
                                <td>№{c.columnNumber}</td>
                                {hasFuel && <td>{c.fuelCode ?? '—'}</td>}
                                <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                  {before != null ? fmt902(before) : '—'}
                                </td>
                                <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                  {after != null ? fmt902(after) : '—'}
                                </td>
                                <td style={{ textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: d && d > 0.1 ? 'var(--green-11)' : 'var(--gray-11)' }}>
                                  {d != null ? `+${fmt902(d)}` : '—'}
                                </td>
                                <td style={{ textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                                  {c.recordedAmount > 0 ? c.recordedAmount.toLocaleString() : '—'}
                                </td>
                                <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--gray-11)' }}>
                                  {calc != null ? calc.toLocaleString() : '—'}
                                </td>
                                <td style={{ textAlign: 'center' }}>
                                  {matchMark(c.recordedAmount, calc)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr>
                            <td colSpan={hasFuel ? 4 : 3} style={{ textAlign: 'right', color: 'var(--gray-11)', fontWeight: 600 }}>
                              {t('common.total')}
                            </td>
                            <td style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: recon.totalDispensed > 0.1 ? 'var(--green-11)' : 'var(--gray-11)' }}>
                              +{fmt902(recon.totalDispensed)}
                            </td>
                            <td style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                              {Math.round(recon.totalRecordedAmount).toLocaleString()}
                            </td>
                            <td style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--gray-11)' }}>
                              {totalCalc != null ? totalCalc.toLocaleString() : '—'}
                            </td>
                            <td style={{ textAlign: 'center' }}>
                              {matchMark(recon.totalRecordedAmount, totalCalc)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                </div>
              </div>
            </Box>
          )}

          <Separator size="4" my="3" />

          {/* Comments — same collapse as the 902 panel, closed by default (the
              badge carries the count); the list and the input live inside. */}
          <div className="azs-collapse">
            <button type="button" className="azs-collapse-head" onClick={() => setShowComments((v) => !v)} aria-expanded={showComments}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>{t('shifts.comments')}</span>
              <span className="azs-collapse-meta">
                <span className="azs-collapse-badge">{comments.length}</span>
                <svg className={`azs-collapse-chev ${showComments ? 'open' : ''}`} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </span>
            </button>
            <div className={`azs-collapse-wrap ${showComments ? 'open' : ''}`}>
              <div className="azs-collapse-inner">
                <div className="azs-collapse-body">
                  <Flex direction="column" gap="2" style={{ maxHeight: 180, overflowY: 'auto' }}>
                    {comments.length === 0 && <Text color="gray" size="2">{t('common.empty')}</Text>}
                    {comments.map((c) => (
                      <Box key={c.id} p="2" style={{ background: 'var(--gray-2)', border: '1px solid var(--gray-4)', borderRadius: 9 }}>
                        <Text size="2" weight="medium">{c.authorName}</Text>
                        <Text size="1" color="gray"> · {new Date(c.createdAt).toLocaleString()}</Text>
                        <Box mt="1"><Text size="2">{c.body}</Text></Box>
                      </Box>
                    ))}
                  </Flex>
                  <Flex gap="2" mt="2">
                    <TextArea placeholder={t('shifts.addComment')} value={comment}
                      onChange={(e) => setComment(e.target.value)} style={{ flex: 1 }} />
                    <Button onClick={submitComment} disabled={commentMut.isPending || !comment.trim()}><PlusIcon /></Button>
                  </Flex>
                </div>
              </div>
            </div>
          </div>

          {isOpen && hasPerm('shifts.write') && (
            <div className="azs-form-section" style={{ marginTop: 12 }}>
              <div className="azs-form-section-title"><UserIcon size={15} /> {t('shifts.nextShiftTitle')}</div>
              <Text as="p" size="1" color="gray" mt="0" mb="2">{t('shifts.nextShiftHint')}</Text>
              {(() => {
                const others = operators.filter((o) => o.id !== user?.id);
                if (others.length === 0)
                  return <Text size="1" color="gray">{t('shifts.noOperators')}</Text>;
                return (
                  <Select.Root value={opId} onValueChange={setOpId}>
                    <Select.Trigger placeholder={t('shifts.selectOperator')} style={{ width: '100%' }} />
                    <Select.Content>
                      {others.map((o) => (
                        <Select.Item key={o.id} value={o.id}>{o.fullName}</Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                );
              })()}
            </div>
          )}

          {/* Close blocked while a pump is not idle — show WHY here instead of a
              toast that used to keep the modal from opening at all. Lines list
              the columns; the box disappears (and the button enables) live as
              soon as the fill ends / Sbros is pressed. */}
          {isOpen && hasPerm('shifts.write') && blockers.any && (
            <Box
              mt="4"
              p="3"
              style={{ background: 'var(--amber-3)', border: '1px solid var(--amber-6)', borderRadius: 8 }}
            >
              {blockers.filling.length > 0 && (
                <Text size="2" color="amber" weight="medium" as="div">
                  ⚠ {t('shifts.fillingActive', { ids: blockers.filling.map((c) => `№${c.number}`).join(', ') })}
                  {' — '}
                  {t('dashboard.fillingActiveAlert')}
                </Text>
              )}
              {blockers.pending.length > 0 && (
                <Text size="2" color="amber" weight="medium" as="div">
                  {/* template already carries the № prefix */}
                  ⚠ {t('dashboard.sbrosPending', { ids: blockers.pending.map((c) => c.number).join(', ') })}
                  {' — '}
                  {t('dashboard.sbrosPendingAlert')}
                </Text>
              )}
            </Box>
          )}
          {/* A column the close cannot read: warn (see `offline`), never block —
              the close button stays enabled. */}
          {isOpen && hasPerm('shifts.write') && offline.length > 0 && (
            <Box
              mt="4"
              p="3"
              style={{ background: 'var(--amber-3)', border: '1px solid var(--amber-6)', borderRadius: 8 }}
            >
              <Text size="2" color="amber" weight="medium" as="div">
                ⚠ {t('shifts.columnOffline', { ids: offline.map((c) => `№${c.number}`).join(', ') })}
              </Text>
            </Box>
          )}
          <Flex justify="end" gap="2" mt="4">
            <Dialog.Close><Button variant="soft" color="gray">{t('common.close')}</Button></Dialog.Close>
            {isOpen && hasPerm('shifts.write') && (
              <Button color="red" disabled={closeMut.isPending || blockers.any} onClick={() => setConfirmClose(true)}>
                <PowerIcon /> {t('shifts.closeShift')}
              </Button>
            )}
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={confirmClose}
        title={t('shifts.closeShift')}
        description={closeDescription}
        confirmText={t('shifts.closeShift')}
        destructive
        onConfirm={() => { setConfirmClose(false); requestClose(); }}
        onClose={() => setConfirmClose(false)}
      />
    </>
  );
}
