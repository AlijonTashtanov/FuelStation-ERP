import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, IconButton, Select, Switch, Tabs, Text, TextField, Tooltip, Callout, RadioGroup } from '@radix-ui/themes';
import { api } from '@/api/client';
import { fmt902 } from '@/utils/format';
import NumberField from '@/components/NumberField';
import { GaugeIcon, AlertIcon, WrenchIcon, ClipboardIcon, ResetIcon, CheckIcon, PlusIcon, PencilIcon, XIcon, PowerIcon } from '@/components/statIcons';
import ConfirmDialog from '@/components/ConfirmDialog';
import ConnectPumps from '@/components/ConnectPumps';
import { useAuthStore } from '@/store/auth';
import { useApiMutation } from '@/hooks/useApiMutation';
import { toast, toastApiError } from '@/store/toast';

interface Column {
  id: string; number: number; name: string;
  comPort: string; baudRate: number; deviceAddress: number;
  /** null = by the port's USB identity (UZSG board / MA112); 'dart' = Wayne DART. */
  protocol?: 'dart' | null;
  /** Benzin ERP: one row = one nozzle — its dispenser grouping, product and tank. */
  dispenserNumber?: number | null; nozzleNumber?: number | null;
  fuelTypeId?: string | null; tankId?: string | null;
  fuelCode?: string | null; fuelColor?: string | null;
  active: boolean; deactivationReason?: string | null;
  terminalFill?: boolean;
  connected: boolean; status: 'idle'|'filling'|'paused'|'error';
  /** Pult 902 baseline (lifetime L) — decimal, arrives as a string. */
  lastLifetimeCounterL?: string | number | null;
  // Device identity (manual) + anti-tamper monitoring.
  serialNumber?: string | null;
  firmwareVersion?: string | null;
  /** USB dongle identity from its HELLO (backend-written on every connect). */
  dongleSerial?: string | null; dongleFirmware?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  deviceSealNo?: string | null;
  lastLifetimeSeen?: string | number | null;
  /** Local-button mode the pump last reported (null = not reported yet). */
  buttonMode?: ButtonMode | null;
  /** False when the column's dongle firmware predates 111/222/333 (needs fw 0.04). */
  buttonModeSupported?: boolean;
  /** v1.5 (hybrid pult bridge only): the device can read / reset the pult's 901 (shift litres). */
  shiftCounterSupported?: boolean;
  /** The pult's 901 as the backend last read it (null = not read since the last fill / connect). */
  shiftCounter?: { liters: number; at: string } | null;
  /** Live litres on the tablo (same list payload): a fill not yet Sbros'd blocks the 901 keys. */
  liveLiters?: number | string;
}

/** The column's local-button mode — the pult's gestures, as in aska02 (live-
 *  verified): 111 = ВКЛ (TRK buttons unblocked), 222 = ВЫКЛ (TRK buttons
 *  blocked), 333 = БЛОК (only СБРОС blocked). Manual §15.4.8–9 has 222/333
 *  swapped — don't follow it. `mode` is the API value. */
type ButtonMode = 'enable' | 'disable' | 'block';
const BUTTON_MODES = [
  { code: '111', mode: 'enable', color: 'green' },
  { code: '222', mode: 'disable', color: 'red' },
  { code: '333', mode: 'block', color: 'orange' },
] as const;
type ButtonModeOption = (typeof BUTTON_MODES)[number];
const buttonModeOption = (mode?: ButtonMode | null): ButtonModeOption | null =>
  BUTTON_MODES.find((b) => b.mode === mode) ?? null;
const ChevronRightIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><polyline points="9 6 15 12 9 18" /></svg>
);

interface DeviceEvent {
  id: string;
  columnId: string;
  columnNumber: number;
  type: 'counter_drop' | 'tank_mismatch' | 'board_replaced';
  severity: 'info' | 'warn' | 'critical';
  lifetimeBefore?: string | number | null;
  lifetimeAfter?: string | number | null;
  deltaL?: string | number | null;
  detail?: string | null;
  resolvedAt?: string | null;
  resolvedByName?: string | null;
  note?: string | null;
  createdAt: string;
  // Trace anchors (from column_device_events).
  shiftId?: string | null;
  operatorName?: string | null;
  saleId?: string | null;
}

export default function Columns() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const [dlg, setDlg] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<any>({});
  const [deactivate, setDeactivate] = useState<Column | null>(null);
  const [reason, setReason] = useState('');
  const [testing, setTesting] = useState(false);
  const [finding, setFinding] = useState(false);
  // Pult 902 (lifetime L) captured by the last "test connection" in this modal.
  // Shown to the operator and saved to the column's lastLifetimeCounterL baseline.
  const [testedLifetime, setTestedLifetime] = useState<number | null>(null);
  // A new address / port: another physical nozzle (its own 902), or the same one?
  const [otherNozzle, setOtherNozzle] = useState<boolean | null>(null);
  // Sbros (hard reset) from the edit modal — sends the pump's real Sbros.
  const [sbrosing, setSbrosing] = useState(false);
  const [sbrosConfirm, setSbrosConfirm] = useState(false);
  // The pult's 901 (shift litres, hybrid boards only): the row being read, the row whose reset
  // awaits the confirm, and the in-flight guard of the reset.
  const [reading901, setReading901] = useState<string | null>(null);
  const [reset901, setReset901] = useState<Column | null>(null);
  const [resetting901, setResetting901] = useState(false);
  // Local-button mode modal (111 / 222 / 333): its column, the option awaiting
  // confirmation, and the in-flight guard (validation + send).
  const [btnColId, setBtnColId] = useState<string | null>(null);
  const [btnConfirm, setBtnConfirm] = useState<ButtonModeOption | null>(null);
  const [btnBusy, setBtnBusy] = useState(false);
  const qc = useQueryClient();

  const { data: list = [], isLoading } = useQuery<Column[]>({
    queryKey: ['columns'],
    queryFn: () => api.get('/columns').then((r) => r.data),
    refetchInterval: 5_000,
  });
  // Benzin ERP: products and tanks a nozzle can be bound to.
  const { data: fuelTypes = [] } = useQuery<{ id: string; code: string; name: string; color: string }[]>({
    queryKey: ['fuel', 'types'],
    queryFn: () => api.get('/fuel/types').then((r) => r.data),
  });
  const { data: fuelTanks = [] } = useQuery<{ id: string; number: number; name: string; fuelTypeId: string | null }[]>({
    queryKey: ['fuel', 'tanks'],
    queryFn: () => api.get('/fuel/tanks').then((r) => r.data),
    enabled: hasPerm('tank.read'),
  });
  // The modal follows the live row, so its «current mode» refreshes with the list.
  const btnCol = useMemo(() => list.find((c) => c.id === btnColId) ?? null, [list, btnColId]);
  const btnCur = buttonModeOption(btnCol?.buttonMode);

  interface PortInfo { path: string; label: string; inUse: boolean }
  // Ports come from the current branch's station agent (cloud) or this backend
  // host (local) — resolved server-side from the session. No client input.
  const portsQuery = useQuery<PortInfo[]>({
    queryKey: ['columns', 'ports'],
    queryFn: () => api.get('/columns/ports').then((r) => r.data),
    enabled: dlg, // fetch when the modal is open
  });
  // Show available ports + keep the column's current port even if unplugged.
  const portOptions = useMemo<PortInfo[]>(() => {
    const arr = [...(portsQuery.data ?? [])];
    const cur = (form.comPort ?? '').toUpperCase();
    if (cur && !arr.some((p) => p.path.toUpperCase() === cur)) {
      arr.unshift({ path: form.comPort, label: `${form.comPort} (${t('common.portUnavailable')})`, inUse: false });
    }
    return arr;
  }, [portsQuery.data, form.comPort, t]);

  const createMut = useApiMutation<any, Column>({
    mutationFn: (payload) => api.post('/columns', payload).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['columns']],
    onSuccess: () => setDlg(false),
  });
  const updateMut = useApiMutation<{ id: string; payload: any }, Column>({
    mutationFn: ({ id, payload }) => api.patch(`/columns/${id}`, payload).then((r) => r.data),
    successTitle: t('common.updated'),
    invalidate: [['columns']],
    onSuccess: () => { setDlg(false); setDeactivate(null); setReason(''); },
  });

  // ── Device-event journal (board-swap / counter-drop alerts) ──
  const { data: events = [] } = useQuery<DeviceEvent[]>({
    queryKey: ['columns', 'device-events'],
    queryFn: () => api.get('/columns/device-events').then((r) => r.data),
    refetchInterval: 10_000,
  });
  // Column ids with an UNREVIEWED alert (e.g. a counter drop / board-swap signal).
  // Non-blocking now — just a visual flag prompting an admin to review the
  // device journal. Fills are NOT blocked.
  const alertedColumns = useMemo(
    () => new Set(events.filter((e) => !e.resolvedAt && e.type !== 'board_replaced').map((e) => e.columnId)),
    [events],
  );
  const unresolvedCount = useMemo(() => events.filter((e) => !e.resolvedAt).length, [events]);

  const [replaceCol, setReplaceCol] = useState<Column | null>(null);
  const [replaceForm, setReplaceForm] = useState<{ serialNumber?: string; firmwareVersion?: string; deviceSealNo?: string; note?: string }>({});


  const replaceMut = useApiMutation<{ id: string; payload: any }, any>({
    mutationFn: ({ id, payload }) => api.post(`/columns/${id}/replace-board`, payload).then((r) => r.data),
    successTitle: t('columns.boardReplaced'),
    invalidate: [['columns'], ['columns', 'device-events']],
    onSuccess: () => { setReplaceCol(null); setReplaceForm({}); },
  });
  const resolveMut = useApiMutation<string, any>({
    mutationFn: (id) => api.post(`/columns/device-events/${id}/resolve`).then((r) => r.data),
    successTitle: t('common.done'),
    invalidate: [['columns', 'device-events']],
  });

  /** READ-ONLY counter preview shown in a modal. Triggers GET
   *  /columns/counter-preview (creates no Sales, touches no other data) and
   *  stashes the result so the modal can render a per-column diff table. */
  interface PreviewRow {
    columnId: string;
    columnNumber: number;
    comPort: string;
    baseline: number | null;
    current: number | null;
    delta: number | null;
    status:
      | 'ok'
      | 'gap'
      | 'sanity_capped'
      | 'counter_reset'
      | 'no_baseline'
      | 'no_driver'
      | 'read_failed';
    note?: string;
  }
  // Unified "Qurilma" centre: counter-check tab + event-journal tab.
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [deviceTab, setDeviceTab] = useState<'counters' | 'journal'>('counters');
  const [previewRows, setPreviewRows] = useState<PreviewRow[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [savingBaselines, setSavingBaselines] = useState(false);
  const loadPreview = async () => {
    setPreviewLoading(true);
    setPreviewRows(null);
    try {
      const rows = await api.get<PreviewRow[]>('/columns/counter-preview').then((r) => r.data);
      setPreviewRows(rows);
    } catch (e: any) {
      toast.error(t('common.error'), e?.message ?? t('common.failed'));
    } finally {
      setPreviewLoading(false);
    }
  };
  const openDevice = (tab: 'counters' | 'journal' = 'counters') => {
    setDeviceTab(tab);
    setDeviceOpen(true);
    loadPreview();
  };

  /** Snapshot every row that has a real `current` reading as the new baseline.
   *  Skips disconnected / read-failed rows. After save, re-runs the preview so
   *  the table refreshes and every saved row flips to "OK" (delta = 0). */
  const saveBaselines = async () => {
    if (!previewRows) return;
    const items = previewRows
      .filter((r) => r.current != null)
      .map((r) => ({ columnId: r.columnId, value: r.current as number }));
    if (items.length === 0) {
      toast.error(t('common.error'), t('common.nothingToSave'));
      return;
    }
    setSavingBaselines(true);
    try {
      await api.post('/columns/save-baselines', { items });
      toast.success(t('common.saved'), `${items.length} ${t('common.items')}`);
      // Refresh the table — saved rows should now show delta 0.
      await loadPreview();
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setSavingBaselines(false);
    }
  };

  const open = (c?: Column) => {
    setEditId(c?.id ?? null);
    setForm(
      c ?? { number: list.length + 1, name: '', comPort: '', baudRate: 9600, deviceAddress: 1, active: true, protocol: 'dart' },
    );
    setTestedLifetime(null);
    setOtherNozzle(null);
    setSbrosConfirm(false);
    setDlg(true);
  };

  // Asked only of a row that has a counter to lose. The ERP cannot tell by the figures:
  // two nozzles may stand a few dozen litres apart.
  const editRow = editId ? list.find((c) => c.id === editId) : undefined;
  const askNozzle =
    !!editRow?.comPort &&
    editRow.lastLifetimeCounterL != null &&
    form.protocol === 'dart' &&
    !!form.comPort &&
    ((Number(form.deviceAddress) || 1) !== Number(editRow.deviceAddress) ||
      form.comPort.toUpperCase() !== editRow.comPort.toUpperCase());

  const save = () => {
    if (!form.name) { toast.error(t('common.error'), t('common.enterName')); return; }
    // COM port is optional — a column can be saved unassigned ("tanlanmagan").
    // Accept Windows (COM1..COM999), Linux (/dev/tty*, /dev/aska*, etc.) paths,
    // and the virtual SIM ports used by simulated (demo) tenants (SIM1..SIM999).
    if (form.comPort && !/^(COM\d{1,3}|SIM\d{1,3}|\/dev\/[A-Za-z0-9_-]+)$/i.test(form.comPort)) {
      toast.error(t('common.error'), t('columns.invalidComPort')); return;
    }
    if (askNozzle && otherNozzle == null) { toast.error(t('common.error'), t('columns.nozzleAskFirst')); return; }
    // Only persist a 902 baseline that was just read via the test button —
    // omit it otherwise so we never clobber the stored value with nothing.
    const baseline = testedLifetime != null ? { lastLifetimeCounterL: testedLifetime } : {};
    const identity = {
      serialNumber: form.serialNumber || undefined,
      firmwareVersion: form.firmwareVersion || undefined,
      manufacturer: form.manufacturer || undefined,
      model: form.model || undefined,
      deviceSealNo: form.deviceSealNo || undefined,
    };
    // Benzin ERP: the nozzle's dispenser grouping, product and tank. null clears.
    const fuel = {
      // Pump protocol: 'dart' = Wayne DART, where deviceAddress is the nozzle's own
      // address on the shared port; null = not set (only a demo tenant's virtual pump runs).
      protocol: form.protocol ?? null,
      ...(form.protocol === 'dart' ? { deviceAddress: Number(form.deviceAddress) || 1, terminalFill: form.terminalFill !== false } : {}),
      dispenserNumber: Number(form.dispenserNumber) > 0 ? Number(form.dispenserNumber) : null,
      nozzleNumber: Number(form.nozzleNumber) > 0 ? Number(form.nozzleNumber) : null,
      fuelTypeId: form.fuelTypeId != null ? String(form.fuelTypeId) : null,
      tankId: form.tankId != null ? String(form.tankId) : null,
    };
    if (editId) {
      // baudRate (9600) & deviceAddress (1) are fixed for this hardware — not
      // sent, so the backend keeps the existing/default values.
      updateMut.mutate({
        id: editId,
        payload: { name: form.name, comPort: form.comPort, ...fuel, ...baseline, ...identity, ...(askNozzle ? { otherNozzle } : {}) },
      });
    } else {
      createMut.mutate({
        number: Number(form.number),
        name: form.name,
        comPort: form.comPort,
        active: true,
        ...fuel,
        ...baseline,
        ...identity,
      });
    }
  };

  const doScan = async () => {
    const res = await portsQuery.refetch();
    toast.info(t('common.scanPorts'), t('common.scanResult', { count: res.data?.length ?? 0 }));
  };

  // Benzin ERP: DART addresses other ACTIVE rows hold on a port → the row's number.
  const dartUsed = (port?: string) =>
    new Map(
      list
        .filter((c) => c.id !== editId && c.active && c.protocol === 'dart' && c.comPort && c.comPort.toUpperCase() === port?.toUpperCase())
        .map((c) => [Number(c.deviceAddress), c.number] as const),
    );
  const freeDartAddress = (port?: string) => {
    const used = dartUsed(port);
    for (let n = 1; n <= 32; n++) if (!used.has(n)) return n;
    return 1;
  };

  // Ask every address nobody uses; put the first pump that answers into the form.
  const findDart = async () => {
    if (!form.comPort) return;
    setFinding(true);
    setTestedLifetime(null);
    try {
      const r = await api.post('/columns/scan-dart', { comPort: form.comPort }).then((x) => x.data);
      const found: { address: number; lifetimeLiters: number | null }[] = r.found ?? [];
      if (found.length === 0) {
        toast.error(t('fuel.dartFindNone'), t('fuel.dartFindNoneHint', { used: (r.used ?? []).join(', ') || '—' }));
        return;
      }
      setForm((f: any) => ({ ...f, deviceAddress: found[0].address }));
      setTestedLifetime(found[0].lifetimeLiters);
      toast.success(
        t('fuel.dartFound', { a: found[0].address }),
        found.length > 1 ? t('fuel.dartFoundMore', { list: found.slice(1).map((x) => x.address).join(', ') }) : undefined,
      );
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setFinding(false);
    }
  };

  const doTest = async () => {
    if (!form.comPort) return;
    // Another nozzle's address would answer as THAT pump and pass for the new one.
    const owner = form.protocol === 'dart' ? dartUsed(form.comPort).get(Number(form.deviceAddress) || 1) : undefined;
    if (owner !== undefined) {
      setTestedLifetime(null);
      toast.error(t('fuel.dartAddressTaken', { a: Number(form.deviceAddress) || 1, n: owner }), t('fuel.dartAddressTakenHint'));
      return;
    }
    setTesting(true);
    try {
      const r = await api
        .post('/columns/test-connection', {
          comPort: form.comPort,
          // A DART port is shared by several nozzles — say which address.
          protocol: form.protocol ?? undefined,
          deviceAddress: Number(form.deviceAddress) || 1,
        })
        .then((x) => x.data);
      if (r.responded) {
        const base = r.codeName && r.codeName !== 'Unknown' ? r.codeName : `kod ${r.code ?? '?'}`;
        const state = r.dongle ? `${base} · v${r.dongle.firmware}` : base;
        toast.success(t('common.testConnOk', { state }));
        // Stash the pult 902 so the modal shows it and save() can persist it.
        setTestedLifetime(typeof r.lifetimeLiters === 'number' ? r.lifetimeLiters : null);
        // Backend returns null 902 when the pump isn't in clean idle (a fill is
        // still on the tablo pre-Sbros) — its register would echo the last sale.
        if (typeof r.lifetimeLiters !== 'number') {
          toast.info(t('common.lifetimeUnavailable'));
        }
      } else {
        toast.error(t('common.testConnFail'), r.error);
        setTestedLifetime(null);
      }
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setTesting(false);
    }
  };

  // Sbros = the pump's real reset (cmd '7', wire-verified), BY PORT — the same
  // path as «Ulanish testi», so it works wherever the connection test does. On
  // an idle port it is a pure hardware reset; if a live column already holds the
  // port it settles any fill on the tablo (never loses fuel). The backend
  // refuses a pump that is actively pumping.
  const doSbros = async () => {
    if (!form.comPort) return;
    setSbrosing(true);
    try {
      const r = await api
        .post('/columns/hard-reset', {
          comPort: form.comPort,
          protocol: form.protocol ?? undefined,
          deviceAddress: Number(form.deviceAddress) || 1,
        })
        .then((x) => x.data);
      toast.success(
        t('columns.sbrosOk'),
        r?.recovered ? t('columns.sbrosRecovered') : r?.hadFill ? t('columns.sbrosBooked') : undefined,
      );
      qc.invalidateQueries({ queryKey: ['columns'] });
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setSbrosing(false);
    }
  };

  // «901» column (hybrid pult bridge): «Ko'rish» reads the pult's shift litres once (two keys on
  // the pult, idle only); the value is then a button → confirm → the pult's 901 → 0. The backend
  // keeps the last value and forgets it when a fill completes, so the row shows «Ko'rish» again.
  const idleFor901 = (c: Column) => c.connected && c.status === 'idle' && !(Number(c.liveLiters) > 0);
  const read901 = async (c: Column) => {
    setReading901(c.id);
    try {
      await api.get(`/columns/${c.id}/shift-counter`);
      qc.invalidateQueries({ queryKey: ['columns'] });
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setReading901(null);
    }
  };
  const doReset901 = async () => {
    const c = reset901;
    if (!c) return;
    setResetting901(true);
    try {
      const r = await api.post(`/columns/${c.id}/reset-shift-counter`).then((x) => x.data);
      toast.success(t('columns.reset901Done', { n: c.number, liters: fmt902(r?.litersBefore ?? c.shiftCounter?.liters ?? 0) }));
      qc.invalidateQueries({ queryKey: ['columns'] });
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setResetting901(false);
      setReset901(null);
    }
  };

  // 111 / 222 / 333 click → idle validation (fresh from the live driver) → confirm popup.
  const pickButtonMode = async (b: ButtonModeOption) => {
    if (!btnCol) return;
    setBtnBusy(true);
    try {
      const s = await api
        .get<{ connected: boolean; idle: boolean }>(`/columns/${btnCol.id}/button-mode`)
        .then((r) => r.data);
      if (!s.connected) { toast.error(t('common.error'), t('errors.column_not_connected')); return; }
      if (!s.idle) { toast.error(t('common.error'), t('errors.column_not_idle')); return; }
      setBtnConfirm(b);
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setBtnBusy(false);
    }
  };

  // Confirmed → send. The backend re-checks clean idle on the wire and reads the
  // mode back from the pump's reply.
  const sendButtonMode = async () => {
    const b = btnConfirm;
    const col = btnCol;
    setBtnConfirm(null);
    if (!b || !col) return;
    setBtnBusy(true);
    try {
      const r = await api.post(`/columns/${col.id}/button-mode`, { mode: b.mode }).then((x) => x.data);
      const name = t(`columns.btnMode.${b.mode}.name`);
      if (r?.ok) {
        toast.success(t('columns.btnMode.applied', { column: col.number, code: b.code, name }));
        setBtnColId(null);
      } else {
        const rep = buttonModeOption(r?.reported);
        toast.warning(
          t('columns.btnMode.notConfirmed', { column: col.number, code: b.code }),
          rep ? t('columns.btnMode.reported', { code: rep.code, name: t(`columns.btnMode.${rep.mode}.name`) }) : undefined,
        );
      }
      qc.invalidateQueries({ queryKey: ['columns'] });
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      setBtnBusy(false);
    }
  };

  // Blok holati chip: the column's local-button mode as the pump reported it
  // (LED + pult code + mode name). Unknown (not reported on this connection yet)
  // shows the default 111, muted. With onClick it is a button (opens the modal).
  const modeChip = (mode: ButtonMode | null | undefined, onClick?: () => void) => {
    const cur = buttonModeOption(mode);
    const shown = cur ?? BUTTON_MODES[0];
    const props = {
      className: cur ? 'azs-mode-chip' : 'azs-mode-chip is-unknown',
      'data-accent-color': cur ? shown.color : 'gray',
    };
    const body = (
      <>
        <span className="azs-mode-chip__led" />
        <span className="azs-mode-chip__code">{shown.code}</span>
        {cur && <span className="azs-mode-chip__sep" />}
        {cur && <span className="azs-mode-chip__name">{t(`columns.btnMode.${cur.mode}.name`)}</span>}
        {onClick && <span className="azs-mode-chip__chev"><ChevronRightIcon /></span>}
      </>
    );
    return onClick
      ? <button type="button" {...props} onClick={onClick}>{body}</button>
      : <span {...props}>{body}</span>;
  };
  const buttonModeBadge = (c: Column) => {
    const cur = buttonModeOption(c.buttonMode);
    if (c.buttonModeSupported === false) {
      // The dongle's firmware cannot run the command: visible, muted, not clickable.
      return (
        <Tooltip content={t('columns.btnMode.unsupported', { fw: c.dongleFirmware ?? '?' })}>
          <span className="azs-mode-chip is-unknown is-unsupported" data-accent-color="gray">
            <span className="azs-mode-chip__led" />
            <span className="azs-mode-chip__code">111</span>
          </span>
        </Tooltip>
      );
    }
    return (
      <Tooltip content={cur ? t(`columns.btnMode.${cur.mode}.tip`) : t('columns.btnMode.unknown')}>
        {modeChip(c.buttonMode, hasPerm('columns.write') ? () => setBtnColId(c.id) : undefined)}
      </Tooltip>
    );
  };

  const toggleActive = (c: Column) => {
    if (c.active) { setDeactivate(c); setReason(''); }
    else updateMut.mutate({ id: c.id, payload: { active: true, deactivationReason: null } });
  };
  const submitDeactivate = () => {
    if (!deactivate) return;
    updateMut.mutate({ id: deactivate.id, payload: { active: false, deactivationReason: reason || undefined } });
  };

  return (
    <Box>
      <Flex justify="between" mb="3" gap="2" wrap="wrap">
        <Heading size="6">{t('menu.columns')}</Heading>
        <Flex gap="2">
          {hasPerm('columns.read') && (
            <Button
              variant="soft"
              color={unresolvedCount > 0 ? 'amber' : 'gray'}
              onClick={() => openDevice('counters')}
            >
              {unresolvedCount > 0 ? <AlertIcon size={15} /> : <WrenchIcon size={15} />} {t('columns.deviceCenter')}
              {unresolvedCount > 0 && <Badge color="amber" ml="1">{unresolvedCount}</Badge>}
            </Button>
          )}
          {hasPerm('columns.write') && (
            <Button onClick={() => setConnecting(true)}><PlusIcon /> {t('connect.title')}</Button>
          )}
        </Flex>
      </Flex>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead>
              <tr><th>№</th><th>{t('common.name')}</th><th>{t('columns.colCom')}</th><th>{t('columns.colButtons')}</th>
                <th style={{ textAlign: 'right' }}>901</th>
                <th style={{ textAlign: 'right' }}>902</th>
                <th>{t('columns.colConn')}</th><th>{t('common.status')}</th><th>{t('common.active')}</th>
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th></tr>
            </thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id}>
                  <td>
                    <strong>№{c.number}</strong>
                    {alertedColumns.has(c.id) && (
                      <Badge color="amber" ml="1" title={t('columns.tamperAlert')}>⚠</Badge>
                    )}
                  </td>
                  <td>
                    {c.name}
                    {c.fuelCode && (
                      <span
                        style={{
                          background: c.fuelColor ?? 'var(--accent-9)', color: '#fff', borderRadius: 6,
                          padding: '1px 7px', fontSize: 12, fontWeight: 700, marginLeft: 8, whiteSpace: 'nowrap',
                        }}
                      >
                        {c.fuelCode}
                      </span>
                    )}
                    {c.dispenserNumber != null && (
                      <Text size="1" color="gray" as="div">
                        {t('fuel.dispenser')} {c.dispenserNumber}
                        {c.nozzleNumber != null ? ` · ${t('fuel.nozzle')} ${c.nozzleNumber}` : ''}
                      </Text>
                    )}
                    {c.serialNumber && (
                      <Text size="1" color="gray" as="div" className="text-mono">SN: {c.serialNumber}</Text>
                    )}
                  </td>
                  <td className="text-mono">
                    {c.comPort}
                    {c.dongleFirmware && (
                      <Text size="1" color="gray" as="div">
                        v{c.dongleFirmware}{c.dongleSerial ? ` · ${c.dongleSerial}` : ''}
                      </Text>
                    )}
                  </td>
                  <td>{buttonModeBadge(c)}</td>
                  <td className="text-mono" style={{ textAlign: 'right' }}>
                    {!c.shiftCounterSupported ? (
                      '—'
                    ) : c.shiftCounter ? (
                      <Tooltip content={t('columns.reset901Tip', { at: new Date(c.shiftCounter.at).toLocaleTimeString() })}>
                        <span style={{ display: 'inline-block' }}>
                          <Button
                            size="1"
                            variant="soft"
                            color="amber"
                            disabled={!hasPerm('columns.write') || !idleFor901(c) || resetting901}
                            onClick={() => setReset901(c)}
                          >
                            {fmt902(c.shiftCounter.liters)} L
                          </Button>
                        </span>
                      </Tooltip>
                    ) : (
                      <Button size="1" variant="ghost" disabled={!idleFor901(c) || reading901 === c.id} onClick={() => read901(c)}>
                        {reading901 === c.id ? '…' : t('columns.view901')}
                      </Button>
                    )}
                  </td>
                  <td className="text-mono" style={{ textAlign: 'right' }}>
                    {c.lastLifetimeCounterL != null
                      ? `${fmt902(c.lastLifetimeCounterL)} L`
                      : '—'}
                  </td>
                  <td>{c.connected ? <Badge color="green">●</Badge> : <Badge color="gray">○</Badge>}</td>
                  <td><Badge>{t(`dashboard.${c.status}`, { defaultValue: c.status })}</Badge>
                    {c.protocol === 'dart' && c.terminalFill === false && <Badge color="orange" ml="1">{t('fuel.terminalLocked')}</Badge>}
                  </td>
                  <td>
                    {hasPerm('columns.write') ? (
                      <Switch checked={c.active} onCheckedChange={() => toggleActive(c)} />
                    ) : (
                      <Badge color={c.active ? 'green' : 'gray'}>{c.active ? '✓' : '×'}</Badge>
                    )}
                    {!c.active && c.deactivationReason && (
                      <Text size="1" color="gray" as="div">{c.deactivationReason}</Text>
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <Flex gap="1" justify="end">
                      {hasPerm('columns.write') && (
                        <Button
                          size="1"
                          variant="soft"
                          color="orange"
                          title={t('columns.replaceBoard')}
                          onClick={() => { setReplaceCol(c); setReplaceForm({ serialNumber: c.serialNumber ?? '', firmwareVersion: c.firmwareVersion ?? '', deviceSealNo: c.deviceSealNo ?? '' }); }}
                        >
                          <WrenchIcon size={14} />
                        </Button>
                      )}
                      {hasPerm('columns.write') && (
                        <Button size="1" variant="soft" onClick={() => open(c)}><PencilIcon size={14} /></Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr><td colSpan={10} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>{t('common.empty')}</td></tr>
              )}
            </tbody>
          </table>
        )}
      </Card>

      {connecting && (
        <ConnectPumps
          columns={list}
          fuelTypes={fuelTypes}
          tanks={fuelTanks}
          onClose={() => setConnecting(false)}
          onManual={() => { setConnecting(false); open(); }}
        />
      )}

      {/* Create / Edit */}
      <Dialog.Root open={dlg} onOpenChange={(o) => { setDlg(o); if (!o) setSbrosConfirm(false); }}>
        <Dialog.Content maxWidth="460px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {editId ? t('common.edit') : t('common.create')}
          </Dialog.Title>
          <Dialog.Close>
            <IconButton
              variant="ghost"
              color="gray"
              size="2"
              aria-label={t('common.close')}
              style={{ position: 'absolute', top: 10, right: 10 }}
            >
              <XIcon size={16} />
            </IconButton>
          </Dialog.Close>

          <div className="azs-form-head">
            <div className="azs-form-avatar"><GaugeIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{editId ? t('common.edit') : t('common.create')}</Text>
              <Text as="div" size="1" color="gray">
                {editId && form.name ? `№${form.number} · ${form.name}` : t('menu.columns')}
              </Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <Grid columns={editId ? '1' : '2'} gap="3">
              {!editId && (
                <div className="azs-form-field">
                  <label className="azs-form-label">№</label>
                  <NumberField size="3" value={form.number}
                    onChange={(number) => setForm({ ...form, number })} />
                </div>
              )}
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.name')}</label>
                <TextField.Root size="3" value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
            </Grid>
            {/* Benzin ERP: the pump protocol. With Wayne DART several nozzles share
                one RS-485 port, so each row carries its own address on that port. */}
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('fuel.protocol')}</label>
                <Select.Root
                  size="3"
                  value={form.protocol ?? '__auto'}
                  onValueChange={(v) => {
                    setTestedLifetime(null);
                    setForm({
                      ...form,
                      protocol: v === '__auto' ? null : v,
                      ...(v === 'dart' && dartUsed(form.comPort).has(Number(form.deviceAddress) || 1)
                        ? { deviceAddress: freeDartAddress(form.comPort) }
                        : {}),
                    });
                  }}
                >
                  <Select.Trigger style={{ width: '100%' }} />
                  <Select.Content>
                    <Select.Item value="__auto">{t('fuel.protocolAuto')}</Select.Item>
                    <Select.Item value="dart">{t('fuel.protocolDart')}</Select.Item>
                  </Select.Content>
                </Select.Root>
              </div>
              {form.protocol === 'dart' && (
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('fuel.dartAddress')}</label>
                  <NumberField size="3" nonNegative value={form.deviceAddress ?? 1}
                    onChange={(deviceAddress) => { setForm({ ...form, deviceAddress }); setTestedLifetime(null); }} />
                </div>
              )}
            </Grid>
            {form.protocol === 'dart' && (
              <Flex direction="column" gap="2" align="start">
                <span className="azs-form-hint">{t('fuel.dartHint')}</span>
                <Button variant="soft" type="button" onClick={findDart} disabled={finding || testing || sbrosing || !form.comPort}>
                  {finding ? t('fuel.dartFinding') : t('fuel.dartFind')}
                </Button>
                <Text as="label" size="3" weight="medium">
                  <Flex gap="2" align="center">
                    <Switch checked={form.terminalFill !== false} onCheckedChange={(terminalFill) => setForm({ ...form, terminalFill })} />
                    {t('fuel.terminalFill')}
                  </Flex>
                </Text>
                <span className="azs-form-hint">{t('fuel.terminalFillHint')}</span>
              </Flex>
            )}
            {/* Benzin ERP: which dispenser this nozzle hangs on, what it sells, and
                which tank it draws from. A tank is offered only for its own product. */}
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('fuel.dispenser')}</label>
                <NumberField size="3" nonNegative value={form.dispenserNumber ?? ''}
                  onChange={(dispenserNumber) => setForm({ ...form, dispenserNumber: dispenserNumber || null })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('fuel.nozzle')}</label>
                <NumberField size="3" nonNegative value={form.nozzleNumber ?? ''}
                  onChange={(nozzleNumber) => setForm({ ...form, nozzleNumber: nozzleNumber || null })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('fuel.fuelType')}</label>
                <Select.Root
                  size="3"
                  value={form.fuelTypeId != null ? String(form.fuelTypeId) : '__none'}
                  onValueChange={(v) => {
                    const fuelTypeId = v === '__none' ? null : v;
                    // Keep the tank only if it holds the newly chosen product.
                    const keep = fuelTanks.some(
                      (x) => String(x.id) === String(form.tankId ?? '') && String(x.fuelTypeId ?? '') === String(fuelTypeId ?? ''),
                    );
                    setForm({ ...form, fuelTypeId, tankId: keep ? form.tankId : null });
                  }}
                >
                  <Select.Trigger style={{ width: '100%' }} />
                  <Select.Content>
                    <Select.Item value="__none">{t('fuel.noFuelType')}</Select.Item>
                    {fuelTypes.map((f) => (
                      <Select.Item key={f.id} value={String(f.id)}>{f.code} — {f.name}</Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('fuel.tank')}</label>
                <Select.Root
                  size="3"
                  disabled={form.fuelTypeId == null}
                  value={form.tankId != null ? String(form.tankId) : '__none'}
                  onValueChange={(v) => setForm({ ...form, tankId: v === '__none' ? null : v })}
                >
                  <Select.Trigger style={{ width: '100%' }} />
                  <Select.Content>
                    <Select.Item value="__none">{t('fuel.noFuelType')}</Select.Item>
                    {fuelTanks
                      .filter((x) => String(x.fuelTypeId ?? '') === String(form.fuelTypeId ?? ''))
                      .map((x) => (
                        <Select.Item key={x.id} value={String(x.id)}>№{x.number} — {x.name}</Select.Item>
                      ))}
                  </Select.Content>
                </Select.Root>
              </div>
            </Grid>
            <div className="azs-form-field">
              <Flex justify="between" align="center">
                <label className="azs-form-label">{t('columns.comPort')}</label>
                <Button size="1" variant="soft" type="button" onClick={doScan} disabled={portsQuery.isFetching}>
                  {portsQuery.isFetching ? '…' : t('common.scanPorts')}
                </Button>
              </Flex>
              <Select.Root
                size="3"
                value={form.comPort || '__none'}
                onValueChange={(v) => {
                  // Block picking a port already assigned to ANOTHER active column.
                  // The column being edited keeps its own port (it shows as "band"
                  // because it's assigned to itself) — that re-selection is allowed.
                  if (v !== '__none') {
                    const picked = portOptions.find((p) => p.path === v);
                    const ownPort = list.find((c) => c.id === editId)?.comPort?.toUpperCase();
                    // A Wayne DART port is SHARED by the dispenser's nozzles (each
                    // with its own address) — the backend checks the address clash.
                    if (picked?.inUse && v.toUpperCase() !== ownPort && form.protocol !== 'dart') {
                      toast.error(t('common.error'), t('common.portInUseError'));
                      return;
                    }
                  }
                  setForm({
                    ...form,
                    comPort: v === '__none' ? '' : v,
                    ...(form.protocol === 'dart' && dartUsed(v).has(Number(form.deviceAddress) || 1)
                      ? { deviceAddress: freeDartAddress(v) }
                      : {}),
                  });
                  setTestedLifetime(null); // 902 belongs to a specific port
                }}
              >
                <Select.Trigger placeholder={t('columns.comPort')} style={{ width: '100%' }} />
                <Select.Content position="popper">
                  <Select.Item value="__none">— {t('common.notSelected')} —</Select.Item>
                  {portOptions.map((p) => (
                    <Select.Item key={p.path} value={p.path}>
                      {p.label}{p.inUse ? ` • ${t('common.portInUse')}` : ''}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
              {form.protocol === 'dart' && <span className="azs-form-hint">Wayne DART (RS-485, 9600 8-O-1)</span>}
            </div>
            {askNozzle && (
              <Callout.Root color="amber">
                <div>
                  <Text as="div" weight="bold" mb="2">{t('columns.nozzleAsk')}</Text>
                  <RadioGroup.Root
                    value={otherNozzle == null ? '' : otherNozzle ? 'other' : 'same'}
                    onValueChange={(v) => setOtherNozzle(v === 'other')}
                  >
                    <RadioGroup.Item value="other">{t('columns.nozzleOther')}</RadioGroup.Item>
                    <RadioGroup.Item value="same">{t('columns.nozzleSame')}</RadioGroup.Item>
                  </RadioGroup.Root>
                </div>
              </Callout.Root>
            )}
            {testedLifetime != null && (
              <Flex justify="between" align="center">
                <Text size="2" color="gray">902 ({t('common.lifetimeCounter')})</Text>
                <Badge color="green" size="2">{fmt902(testedLifetime)} L</Badge>
              </Flex>
            )}
            {testedLifetime != null && form.protocol === 'dart' && (
              <span className="azs-form-hint">{t('columns.compareCounter')}</span>
            )}

            {/* Device identity — manual, from the board sticker / service menu.
                Used for the equipment log + anti-tamper (board-swap) audit. */}
            <div className="azs-form-section">
              <div className="azs-form-section-title"><WrenchIcon size={15} /> {t('columns.deviceIdentity')}</div>
              <Grid columns="2" gap="3">
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('columns.serialNumber')}</label>
                  <TextField.Root size="3" value={form.serialNumber ?? ''} placeholder="SN-…"
                    onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} />
                </div>
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('columns.sealNo')}</label>
                  <TextField.Root size="3" value={form.deviceSealNo ?? ''} placeholder="№…"
                    onChange={(e) => setForm({ ...form, deviceSealNo: e.target.value })} />
                </div>
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('columns.firmware')}</label>
                  <TextField.Root size="3" value={form.firmwareVersion ?? ''}
                    onChange={(e) => setForm({ ...form, firmwareVersion: e.target.value })} />
                </div>
                <div className="azs-form-field">
                  <label className="azs-form-label">{t('columns.model')}</label>
                  <TextField.Root size="3" value={form.model ?? ''} placeholder="UZSG-01"
                    onChange={(e) => setForm({ ...form, model: e.target.value })} />
                </div>
              </Grid>
            </div>
          </div>

          <div className="azs-form-foot" style={{ justifyContent: 'space-between' }}>
            <Flex gap="2" align="center">
              <Button variant="soft" color="blue" type="button" onClick={doTest} disabled={testing || finding || sbrosing || !form.comPort}>
                {testing ? '…' : t('common.testConnBtn')}
              </Button>
              <Button
                variant="soft"
                color="orange"
                type="button"
                onClick={() => setSbrosConfirm(true)}
                disabled={testing || sbrosing || !form.comPort}
                title={t('columns.sbrosHint')}
              >
                {sbrosing ? '…' : <><ResetIcon size={15} /> {t('columns.sbros')}</>}
              </Button>
            </Flex>
            <Button onClick={save} size="2" disabled={createMut.isPending || updateMut.isPending}>
              {(createMut.isPending || updateMut.isPending) ? '…' : t('common.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Sbros (hard reset) confirmation — sends the pump's real Sbros command. */}
      <ConfirmDialog
        open={sbrosConfirm}
        title={t('columns.sbrosConfirmTitle')}
        description={t('columns.sbrosConfirmDesc')}
        confirmText={t('columns.sbros')}
        destructive
        onConfirm={doSbros}
        onClose={() => setSbrosConfirm(false)}
      />

      {/* The pult's 901 → 0 (hybrid pult bridge) — confirmed per row. */}
      <ConfirmDialog
        open={!!reset901}
        title={t('columns.reset901Title', { n: reset901?.number ?? '' })}
        description={t('columns.reset901Desc', { liters: fmt902(reset901?.shiftCounter?.liters ?? 0) })}
        confirmText={t('columns.reset901Confirm')}
        destructive
        onConfirm={doReset901}
        onClose={() => setReset901(null)}
      />

      {/* Local-button mode (the pult's 111 / 222 / 333) — opened from the row badge. */}
      <Dialog.Root open={!!btnCol} onOpenChange={(o) => { if (!o) { setBtnColId(null); setBtnConfirm(null); } }}>
        <Dialog.Content maxWidth="460px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('columns.btnMode.title')}
          </Dialog.Title>
          <Dialog.Close>
            <IconButton
              variant="ghost"
              color="gray"
              size="2"
              aria-label={t('common.close')}
              style={{ position: 'absolute', top: 10, right: 10 }}
            >
              <XIcon size={16} />
            </IconButton>
          </Dialog.Close>

          <div className="azs-form-head">
            <div className="azs-form-avatar"><PowerIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('columns.btnMode.title')}</Text>
              <Text as="div" size="1" color="gray">№{btnCol?.number} · {btnCol?.name}</Text>
            </div>
          </div>

          <Flex align="center" gap="2" mt="4">
            <Text size="2" color="gray">{t('columns.btnMode.current')}:</Text>
            {modeChip(btnCol?.buttonMode)}
            {!btnCur && <Text size="1" color="gray">{t('columns.btnMode.unknownShort')}</Text>}
          </Flex>

          <Grid columns="3" gap="2" mt="3">
            {BUTTON_MODES.map((b) => (
              <Tooltip
                key={b.code}
                content={<>{t(`columns.btnMode.${b.mode}.tip`)}<br />{t('columns.btnMode.tipNote')}</>}
                style={{ maxWidth: 280 }}
              >
                <Button
                  size="3"
                  color={b.color}
                  variant={btnCur?.mode === b.mode ? 'solid' : 'soft'}
                  disabled={btnBusy}
                  onClick={() => pickButtonMode(b)}
                  style={{ height: 'auto', paddingBlock: 10, flexDirection: 'column', gap: 2 }}
                >
                  <Text size="5" weight="bold">{b.code}</Text>
                  <Text size="1">{t(`columns.btnMode.${b.mode}.name`)}</Text>
                </Button>
              </Tooltip>
            ))}
          </Grid>

          <Text as="div" size="1" color="gray" mt="3">{t('columns.btnMode.tipNote')}</Text>
        </Dialog.Content>
      </Dialog.Root>

      {/* 111 / 222 / 333 confirmation — shown only after the idle validation passed. */}
      <ConfirmDialog
        open={!!btnConfirm}
        title={btnConfirm && btnCol
          ? t('columns.btnMode.confirmTitle', { column: btnCol.number, code: btnConfirm.code, name: t(`columns.btnMode.${btnConfirm.mode}.name`) })
          : ''}
        description={btnConfirm ? `${t(`columns.btnMode.${btnConfirm.mode}.tip`)}\n\n${t('columns.btnMode.confirmNote')}` : undefined}
        onConfirm={sendButtonMode}
        onClose={() => setBtnConfirm(null)}
      />

      {/* Deactivation reason */}
      <Dialog.Root open={!!deactivate} onOpenChange={(o) => !o && setDeactivate(null)}>
        <Dialog.Content maxWidth="430px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('columns.deactivateTitle')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-red"><AlertIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('columns.deactivateTitle')}</Text>
              <Text as="div" size="1" color="gray">№{deactivate?.number} {deactivate?.name}</Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('columns.deactivateReason')}</label>
              <TextField.Root size="3" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button color="red" size="2" onClick={submitDeactivate} disabled={updateMut.isPending}>
              {t('common.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <Dialog.Root open={deviceOpen} onOpenChange={setDeviceOpen}>
        <Dialog.Content maxWidth="760px">
          <Dialog.Title>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <WrenchIcon size={17} /> {t('columns.deviceCenter')}
            </span>
          </Dialog.Title>
          <Tabs.Root value={deviceTab} onValueChange={(v) => setDeviceTab(v as 'counters' | 'journal')} mt="2">
            <Tabs.List>
              <Tabs.Trigger value="counters">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                  <ResetIcon size={15} /> {t('columns.counterCheck')}
                </span>
              </Tabs.Trigger>
              <Tabs.Trigger value="journal">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                  <ClipboardIcon size={15} /> {t('columns.deviceJournal')}
                </span>
                {unresolvedCount > 0 && <Badge color="amber" ml="2">{unresolvedCount}</Badge>}
              </Tabs.Trigger>
            </Tabs.List>

            <Tabs.Content value="counters">
              <Text size="2" color="gray" as="div" mt="3" mb="3">{t('columns.counterCheckDesc')}</Text>
              {previewLoading || !previewRows ? (
                <Text color="gray">{t('common.loading')}</Text>
              ) : previewRows.length === 0 ? (
                <Text color="gray">{t('common.empty')}</Text>
              ) : (
                <>
                  <Flex gap="3" wrap="wrap">
                    {previewRows.map((r) => {
                      const st =
                        r.status === 'ok'
                          ? { e: '✅', label: t('columns.csOk'), a: 'var(--green-9)', bg: 'var(--green-2)', b: 'var(--green-6)' }
                          : r.status === 'gap'
                          ? { e: '⚠️', label: t('columns.csGap'), a: 'var(--amber-9)', bg: 'var(--amber-2)', b: 'var(--amber-6)' }
                          : r.status === 'counter_reset' || r.status === 'sanity_capped'
                          ? { e: '🔧', label: t('columns.csSwap'), a: 'var(--blue-9)', bg: 'var(--blue-2)', b: 'var(--blue-6)' }
                          : r.status === 'no_baseline'
                          ? { e: '🆕', label: t('columns.csNew'), a: 'var(--gray-9)', bg: 'var(--gray-2)', b: 'var(--gray-6)' }
                          : r.status === 'no_driver'
                          ? { e: '🔌', label: t('columns.csOffline'), a: 'var(--gray-9)', bg: 'var(--gray-2)', b: 'var(--gray-6)' }
                          : { e: '❓', label: t('columns.csUnknown'), a: 'var(--gray-9)', bg: 'var(--gray-2)', b: 'var(--gray-6)' };
                      return (
                        <Box
                          key={r.columnId}
                          style={{
                            flex: '1 1 150px', minWidth: 150, maxWidth: 230,
                            background: st.bg, border: `1px solid ${st.b}`,
                            borderTop: `4px solid ${st.a}`, borderRadius: 12, padding: 14,
                          }}
                        >
                          <Flex justify="between" align="center">
                            <Text weight="bold" size="4">№{r.columnNumber}</Text>
                            <Text size="6">{st.e}</Text>
                          </Flex>
                          <Text weight="medium" size="2" as="div" mt="1">{st.label}</Text>
                          {r.current != null && (
                            <Text size="1" color="gray" as="div" mt="2">902: {fmt902(r.current)} L</Text>
                          )}
                          {r.status === 'gap' && r.delta != null && (
                            <Text size="1" weight="medium" as="div" style={{ color: 'var(--amber-11)' }}>
                              {t('columns.csGapAmount', { v: `${r.delta > 0 ? '+' : ''}${r.delta.toFixed(1)}` })}
                            </Text>
                          )}
                        </Box>
                      );
                    })}
                  </Flex>

                  {previewRows.some((r) => r.status === 'gap' || r.status === 'counter_reset' || r.status === 'sanity_capped') && (
                    <div className="azs-alert azs-alert--warn" style={{ marginTop: 12 }}>
                      <span className="azs-alert__icon"><AlertIcon size={17} /></span>
                      <div className="azs-alert__body">
                        <div className="azs-alert__text">{t('columns.counterProblemHint')}</div>
                      </div>
                    </div>
                  )}

                  {hasPerm('columns.write') && (
                    <Flex justify="end" mt="3">
                      <Button
                        variant="soft"
                        color="blue"
                        onClick={saveBaselines}
                        disabled={savingBaselines || previewLoading || !previewRows?.some((r) => r.current != null)}
                        title={t('common.saveBaselinesHint')}
                      >
                        {savingBaselines ? '…' : <><CheckIcon size={15} /> {t('columns.confirmCounters')}</>}
                      </Button>
                    </Flex>
                  )}
                </>
              )}
            </Tabs.Content>

            <Tabs.Content value="journal">
              <Text size="2" color="gray" as="div" mt="3" mb="3">{t('columns.deviceJournalDesc')}</Text>
              {events.length === 0 ? (
                <Flex direction="column" align="center" gap="1" py="5">
                  <Text size="6">✅</Text>
                  <Text color="gray" size="2">{t('columns.journalEmpty')}</Text>
                </Flex>
              ) : (
                <Flex direction="column" gap="2" style={{ maxHeight: 420, overflowY: 'auto' }}>
                  {events.map((e) => {
                    const m =
                      e.type === 'counter_drop' ? { e: '⚠️', label: t('columns.evtCounterDrop'), c: 'amber' } :
                      e.type === 'tank_mismatch' ? { e: '🛢️', label: t('columns.evtTankMismatch'), c: 'amber' } :
                      { e: '🔧', label: t('columns.evtBoardReplaced'), c: 'blue' };
                    return (
                      <Box
                        key={e.id}
                        className="azs-event"
                        style={{ borderLeftColor: `var(--${m.c}-9)`, opacity: e.resolvedAt ? 0.6 : 1 }}
                      >
                        <Flex justify="between" align="center" gap="2" wrap="wrap">
                          <Flex align="center" gap="2">
                            <Text size="4">{m.e}</Text>
                            <Text weight="medium" size="2">№{e.columnNumber} · {m.label}</Text>
                          </Flex>
                          <Text size="1" color="gray">{new Date(e.createdAt).toLocaleString()}</Text>
                        </Flex>
                        <Text size="2" color="gray" as="div" mt="1">{e.detail}</Text>
                        {/* Trace anchors — the shift / operator / last sale at event time. */}
                        {(e.operatorName || e.shiftId || e.saleId) && (
                          <Flex gap="3" wrap="wrap" mt="1">
                            {e.operatorName && <Text size="1" color="gray">👤 {e.operatorName}</Text>}
                            {e.shiftId && <Text size="1" color="gray">🗓 {t('columns.traceShift')} #{e.shiftId}</Text>}
                            {e.saleId && <Text size="1" color="gray">🧾 {t('columns.traceSale')} #{e.saleId}</Text>}
                          </Flex>
                        )}
                        {e.resolvedAt ? (
                          <Text size="1" color="green" as="div" mt="1">
                            ✓ {t('columns.markReviewed')} — {e.resolvedByName}
                            {e.note ? ` · ${e.note}` : ''}
                          </Text>
                        ) : hasPerm('columns.write') ? (
                          <Flex mt="2">
                            <Button size="1" variant="soft" disabled={resolveMut.isPending}
                              onClick={() => resolveMut.mutate(e.id)}>
                              <CheckIcon size={14} /> {t('columns.markReviewed')}
                            </Button>
                          </Flex>
                        ) : null}
                      </Box>
                    );
                  })}
                </Flex>
              )}
            </Tabs.Content>
          </Tabs.Root>

          <Flex justify="end" mt="4">
            <Dialog.Close><Button variant="soft" color="gray">{t('common.close')}</Button></Dialog.Close>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      {/* Replace board (legitimate swap) — re-baselines 902 + clears the alert */}
      <Dialog.Root open={!!replaceCol} onOpenChange={(o) => !o && setReplaceCol(null)}>
        <Dialog.Content maxWidth="460px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('columns.replaceBoard')} — №{replaceCol?.number}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-amber"><GaugeIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">{t('columns.replaceBoard')}</Text>
              <Text as="div" size="1" color="gray">№{replaceCol?.number} · {replaceCol?.name}</Text>
            </div>
          </div>

          <Text as="p" size="2" color="gray" style={{ marginTop: 10 }}>
            {t('columns.replaceBoardDesc')}
          </Text>

          <div className="azs-form-fields" style={{ marginTop: 14 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('columns.serialNumber')}</label>
              <TextField.Root size="3" value={replaceForm.serialNumber ?? ''} placeholder="SN-…"
                onChange={(e) => setReplaceForm({ ...replaceForm, serialNumber: e.target.value })} />
            </div>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('columns.firmware')}</label>
                <TextField.Root size="3" value={replaceForm.firmwareVersion ?? ''}
                  onChange={(e) => setReplaceForm({ ...replaceForm, firmwareVersion: e.target.value })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('columns.sealNo')}</label>
                <TextField.Root size="3" value={replaceForm.deviceSealNo ?? ''} placeholder="№…"
                  onChange={(e) => setReplaceForm({ ...replaceForm, deviceSealNo: e.target.value })} />
              </div>
            </Grid>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('columns.replaceReason')}</label>
              <TextField.Root size="3" value={replaceForm.note ?? ''}
                onChange={(e) => setReplaceForm({ ...replaceForm, note: e.target.value })} />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button
              color="orange"
              size="2"
              disabled={replaceMut.isPending}
              onClick={() => replaceCol && replaceMut.mutate({ id: replaceCol.id, payload: replaceForm })}
            >
              {replaceMut.isPending ? '…' : t('columns.confirmReplace')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>


    </Box>
  );
}
