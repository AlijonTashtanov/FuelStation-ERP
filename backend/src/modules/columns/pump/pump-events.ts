/**
 * Typed events and result DTOs for the pump driver — the exact surface the bus
 * (`columns-bus.service.ts`) consumes today. Shapes are BYTE-COMPATIBLE with
 * v1 (`TrkTick` / `TrkCompleted` / method results) so swapping the driver does
 * not touch the sale-recording or reconcile chain.
 */
/** The projected coarse state the dashboard/DB row understands. MUST stay
 *  these literals — the bus writes it to `fuel_columns.status` and the
 *  frontend switches on it (frozen contract). NB: v1 never actually emitted
 *  'paused' (code 04 mapped to 'idle'); kept in the type for compat.
 *  Declared here (not in an implementation folder) because it is part of the
 *  IPumpDriver read surface every adapter must produce. */
export type LiveState = 'idle' | 'filling' | 'paused' | 'error';

/** Completion cause. MUST stay these literals — the bus maps 'pult_initiated'
 *  → sale reason 'trk', everything else → 'pos' (frozen contract). */
export type CompletionReason = 'target' | 'manual_stop' | 'error' | 'pult_initiated';

/** A live tick — the pump's readout mirrored to the dashboard (v1 TrkTick). */
export interface PumpTick {
  liters: number;
  amount: number;
  state: LiveState;
}

/** A fill finished and was cleared (Sbros — physical or ERP). The single
 *  sale-emitting event; exactly one per fill (v1 TrkCompleted). */
export interface PumpCompleted {
  liters: number;
  amount: number;
  reason: CompletionReason;
  /** The figures were already standing on the pump when the driver connected:
   *  a fill that ran while the backend was away — or one booked long ago that
   *  the pump still shows (the Real-Tech controller keeps the last fill's
   *  litres through RESET). The lifetime counter decides which; a duplicate
   *  found this way is expected, not an incident. */
  foundAtConnect?: boolean;
}

/** A dose that stands on the column and is NOT this host's order (protocol v1.3,
 *  capability OPERATOR_DOSE): typed on the pult keypad or set on the TRK and not
 *  started yet ('entry'), or the dose of a fill that is the operator's own or was
 *  found standing on the tablo ('fill'). Display only — never an order, never money. */
export interface OperatorDose {
  state: 'entry' | 'fill';
  unit: 'liters' | 'sum';
  /** Litres for a litre dose, so'm for a sum dose. */
  value: number;
}

/** The driver's typed event map. */
export interface PumpDriverEvents {
  /** Handshake succeeded — a real pump answered. */
  connected: Record<string, never>;
  /** Deliberate close() teardown. */
  disconnected: Record<string, never>;
  /** Unexpected transport death — the bus reconnects after a delay. */
  /** `expected`: the board restarts on purpose (a firmware update) — the bus reconnects quietly. */
  lost: { error?: string; expected?: boolean };
  /** The device had dropped our session (host silence ≥ 3 s) and the driver ATTACHed again on the
   *  open port — no `lost`, no re-open. The device's actor restarted with the session, so the bus
   *  treats the column exactly as after a re-open (reconcile armed, staged order dropped). */
  reattached: { reason: string };
  tick: PumpTick;
  completed: PumpCompleted;
  /** An ERP order (armed dose / 0 L fill) was cleared EXTERNALLY (keypad
   *  Sbros) with nothing dispensed — no `completed` follows; the bus voids
   *  the staged order so the dashboard badge doesn't outlive the dose.
   *  (Additive v2 event — v1 had no equivalent; its badge stuck too.) */
  orderVoid: Record<string, never>;
  /** The operator's dose changed (null = nothing stands there any more). Only
   *  from a device with the OPERATOR_DOSE capability; others never emit it. */
  operatorDose: { dose: OperatorDose | null };
  /** A locked pump (terminalFill off): its nozzle was lifted with no ERP order /
   *  the nozzle is back or an order came. Only DART emits it. */
  needsOrder: { on: boolean };
  /** The figures of the last, already booked fill were cleared on the pump itself
   *  (keypad «Clear»). Only the Real-Tech DART driver emits it. */
  displayCleared: Record<string, never>;
}

// ─── Command result DTOs (v1-compatible shapes) ──────────────────────────────

/** Result of an ERP-initiated verified Sbros. */
export interface SbrosResult {
  ok: boolean;
  code?: string;
  error?: string;
  /** True when a fill was finalised (completion emitted) — tells the bus not
   *  to double-reconcile the same window. */
  hadFill?: boolean;
  /** True when the pump was found RUNNING and had to be Ostanov'd first (the
   *  keypad-Pusk race happened and was stopped). */
  recovered?: boolean;
}

/** Result of a persistent set-price. */
export interface SetPriceResult {
  ok: boolean;
  code?: string;
  codeName?: string;
  priceEcho?: number;
  error?: string;
}

/** Result of a local-button mode write (the pult's 111 / 222 / 333). */
/** The column's local-button mode — the pult's 111 (enable ВКЛ) / 222 (disable
 *  ВЫКЛ) / 333 (block БЛОК). API value only: the wire (cmd '8' magics, Err[0]
 *  read-back) lives in the dongle firmware, never in this repo. */
export type ButtonMode = 'enable' | 'disable' | 'block';

export interface ButtonModeResult {
  ok: boolean;
  mode: ButtonMode;
  /** Mode the confirming Test reply reports (null = unrecognised / not read). */
  reported: ButtonMode | null;
  /** That reply's raw Err[0] byte as 2 hex chars (diagnostics). */
  statusByte?: string;
  /** Why nothing was confirmed: refused before touching the wire
   *  (not_connected / not_idle), a frame went unanswered (no_reply), or the
   *  attached dongle's firmware predates the command (unsupported, fw < 0.04). */
  error?: 'not_connected' | 'not_idle' | 'no_reply' | 'unsupported';
  /** Detail for the logs (the wire error, the refusing state/code). */
  detail?: string;
}

/** Result of a preview arm/clear (НАБОР) or other simple wire op. */
export interface OpResult {
  ok: boolean;
  code?: string;
  error?: string;
}

/** Result of a connection test (state poll). */
export interface TestResult {
  responded: boolean;
  code?: string;
  codeName?: string;
  error?: string;
}

/** Result of the idle-gated counter read (v1-compatible shape — the bus
 *  consumes exactly these fields). Litres, already converted from the wire's
 *  centilitres; null = not readable this time (see `error`). */
export interface CountersResult {
  /** The precise 902 lifetime register (L). */
  shiftLiters: number | null;
  /** The alternate (whole-litre) lifetime register (L). */
  lifetimeLiters: number | null;
  /** The per-shift 901 register (L). */
  shiftVolumeLiters: number | null;
  /** The dispense-count register. */
  totalCount: number | null;
  error?: string;
}

/** Result of close-shift on the pump side (v1 shape). */
export interface CloseShiftResult {
  ok: boolean;
  sbros?: SbrosResult;
  error?: string;
}

/** v1.5: the pult's 901 (shift litres) reset alone (RESET_SHIFT_COUNTER, capability SHIFT_COUNTER).
 *  `litersBefore` = what the counter showed before the reset; `reason` as the device's LOG 50
 *  (0 done · 1 the key did not go out · 2 no 901 message · 3 not confirmed); `error` 'unsupported' |
 *  'not_connected' | 'not_idle' | 'not_confirmed' | a text. */
export interface ShiftCounterResetResult {
  ok: boolean;
  litersBefore: number | null;
  reason: number | null;
  error?: string;
}

/** One register of the diagnostic dump (readCounterRegisters). */
export interface RegisterProbe {
  magic: string;
  ok: boolean;
  stable: boolean;
  priceField: string | null;
  volumeField: string | null;
  combinedL: number | null;
  volumeOnlyL: number | null;
}

/** Result of the diagnostic register dump. */
export interface RegisterDumpResult {
  connected: boolean;
  registers: RegisterProbe[];
}

// ── v1.6: the board firmware update (PROTOCOL-A5 §19) ─────────────────────────
export type FwUpdateStep = 'precheck' | 'detach' | 'begin' | 'chunk' | 'end' | 'apply';
export interface FwUpdateProgress {
  sent: number;
  total: number;
}
export interface FwUpdateResult {
  ok: boolean;
  /** The version the board confirmed at UPDATE_END (BCD as text, e.g. "0.11"). */
  stagedVersion?: string;
  step?: FwUpdateStep;
  /** precheck: not_connected · not_supported · bad_image · chip_mismatch · not_idle; later steps: the board's err or a link fault. For logs. */
  error?: string;
  /** The RESULT byte when the board refused the request itself (frame.ts Result, e.g. ERR_BUSY = on trial / a face owns the column). */
  resultCode?: number;
  /** The `err` byte of an UPDATE_* response (frame.ts FwupErr, e.g. ROLLED_BACK = the board's record refuses this version). */
  errCode?: number;
}
export interface FwStatus {
  available: boolean;
  /** 0 nothing staged · 1 pending for the boot · 2 dealt with (installed — on trial or confirmed —, rolled back or dropped) */
  staged: number;
  stagedVersion: string | null;
  bootResult: number;
  bootResultName: string;
  bootVersion: number;
  fromVersion: string | null;
  toVersion: string | null;
  /** v1.7: 0 no trial · 1 the running app is on trial, not confirmed yet · 2 confirmed (it stays). 0 on a v1.6 board. */
  trial: number;
  /** v1.7: the trial start this boot is (1..3) while on trial, else 0. */
  attempt: number;
  /** v1.7: the version the boot rolled back on this board before the running app came back (its app
   *  record remembers it); UPDATE_BEGIN refuses exactly that version. null = none / a v1.6 board. */
  rolledBackVersion: string | null;
  /** The same as BCD (0 = none): what the updater compares with the catalog. */
  rolledBackBcd: number;
}
