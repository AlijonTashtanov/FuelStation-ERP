/**
 * IPumpDriver — the complete typed surface the bus talks to. Every method,
 * getter and event the bus consumes is declared here, so a refactor that
 * breaks the contract fails at `tsc`, not silently in the field.
 *
 * Shapes are v1-compatible on purpose: the bus (and its sale/reconcile chain)
 * swaps drivers by changing one import. A second pump protocol later
 * implements this SAME interface.
 */
import type {
  ButtonMode,
  ButtonModeResult,
  CloseShiftResult,
  CountersResult,
  LiveState,
  OperatorDose,
  OpResult,
  PumpDriverEvents,
  RegisterDumpResult,
  SbrosResult,
  SetPriceResult,
  ShiftCounterResetResult,
  TestResult,
} from './pump-events';
import type { TransportFactory } from './transport/transport';

/** Immutable identity of a pump session (v1 `TrkSession`). */
export interface PumpSession {
  columnId: string;
  comPort: string;
  baudRate: number;
  address: number;
  /** Display number (№) — for human-readable trace logs. */
  columnNumber?: number;
  /** Benzin ERP: which pump protocol the row is configured for. 'dart' = Wayne
   *  DART on a plain RS-485 adapter (Real-Tech / Bluesky dispensers) — several
   *  rows may then share one port, each with its own `address`. Omitted = the
   *  USB identity of the port decides (board / MA112), as in the LPG edition. */
  protocol?: 'dart' | null;
  /** Nozzle number within the pump address (DART: 1 unless the controller
   *  puts several nozzles behind one address). */
  nozzle?: number | null;
  /** DART: false = release the pump on an ERP order only (FuelColumn.terminalFill). */
  terminalFill?: boolean;
  /** Optional transport override (remote agent). Omitted → a local port. */
  transportFactory?: TransportFactory;
  /** Set for a simulated (demo) tenant's column: the factory returns the
   *  in-memory SimulatedPumpDriver — no port, no protocol. */
  simulated?: { litersPerSecond: number; initialLifetimeL: number };
}

export interface IPumpDriver {
  readonly session: PumpSession;

  // ── Read surface (the bus's guards key on these) ──
  /** Instantaneous coarse state ('filling' gates counter reads, shift close…). */
  readonly liveState: LiveState;
  /** Same value as liveState — v1 exposed both names; both are consumed. */
  readonly state: LiveState;
  /** A finished/paused fill is retained on the tablo awaiting Sbros. */
  readonly hasFillOnTablo: boolean;
  /** The nozzle is back in its holder — only a driver whose pump reports the nozzle
   *  has it (DART); undefined elsewhere. A hung-up nozzle ends an ERP order for good:
   *  AutoSbrosService saves the fill then, without the N-minute wait. */
  readonly nozzleHung?: boolean;
  /** Locked for the terminal, nozzle lifted, no ERP order (DART; undefined elsewhere). */
  readonly needsOrder?: boolean;
  /** An ERP dose is loaded but nothing dispensed — the 0 L stall (Resume/Cancel UI). */
  readonly doseArmed: boolean;
  /** A keypad (pult) fill is the active/retained transaction. */
  readonly isPultFill: boolean;
  /** Wire-confirmed pump price (code-05 idle / confirmed setPrice); 0 = unknown.
   *  NEVER the settings seed — the mismatch check depends on that. */
  readonly pumpPrice: number;
  /** Local-button mode (111 / 222 / 333) as last reported by a clean-idle poll;
   *  null until the pump has reported one on this connection. */
  readonly buttonMode: ButtonMode | null;
  /** False when the attached dongle's firmware cannot run setButtonMode (fw < 0.04,
   *  no BUTTON_MODE capability): the UI shows the chip disabled with "firmware
   *  0.04 kerak" instead of sending anything. The simulator is always true. */
  readonly buttonModeSupported: boolean;
  /** FSM idle — nothing tracked on the pump (no fill, armed dose, НАБОР preview,
   *  retained fill or keypad arming). Unlike liveState 'idle', which also covers
   *  paused/retained/armed sessions. Not a wire check (a 0 L 04/07, or keypad
   *  digits the pump reports as 05, still read idle) — setButtonMode re-checks. */
  readonly cleanIdle: boolean;
  /** The dose the operator set on the pult keypad / the TRK, or the dose of a fill
   *  that is not this host's order (protocol v1.3). null = none, or the device has
   *  no OPERATOR_DOSE capability. Display only. */
  readonly operatorDose: OperatorDose | null;
  /** The device can arm an order as a SUM dose (protocol v1.3, capability
   *  SUM_DOSE). False for every device without the bit — the caller then orders
   *  litres, as always. */
  readonly sumDoseSupported: boolean;
  /** The device can read the pult's 901 (its shift-litres counter) on request and reset it
   *  (protocol v1.5, capability SHIFT_COUNTER — the hybrid pult bridge). False for every other
   *  device: the 901 UI stays hidden and nothing new is ever sent to it. */
  readonly shiftCounterSupported: boolean;
  /** v1.6 (HELLO caps bit 11): the board carries the boot and a staging sector, so a .pbfw can be
   *  staged over USB (DonglePumpDriver.updateFirmware). A К ПК dongle / the F103 bridge: false. */
  readonly fwUpdateSupported: boolean;

  // ── Lifecycle ──
  open(): Promise<void>;
  close(): Promise<void>;

  // ── Fill control ──
  startFill(opts: {
    liters?: number;
    amount?: number;
    pricePerLiter: number;
    safetyCapLiters?: number;
    /** v1.3: arm `amount` as a SUM dose on the column (its display shows the sum).
     *  Only with `amount`, no `liters`, and only when `sumDoseSupported`. */
    sumDose?: boolean;
  }): Promise<void>;
  stop(reason?: string): Promise<void>;
  resume(): Promise<void>;
  /** Verified Sbros — the ERP completion point. Emits `completed` on success;
   *  a failed Sbros keeps the fill on the tablo (no sale). */
  sbros(): Promise<SbrosResult>;
  /** `resetShiftCounter` (v1.5): after the Sbros also reset the pult's 901 — honoured only by a
   *  device with SHIFT_COUNTER; others get the plain Sbros (nothing extra on the wire). */
  closeShift(opts?: { resetShiftCounter?: boolean }): Promise<CloseShiftResult>;

  // ── НАБОР preview ──
  previewLoadLiters(liters: number): Promise<OpResult>;
  /** v1.3: preview a SUM dose (so'm). Only when `sumDoseSupported`. */
  previewLoadAmount(amount: number, pricePerLiter: number): Promise<OpResult>;
  previewClear(): Promise<OpResult>;

  // ── Price ──
  setPrice(value: number): Promise<SetPriceResult>;
  seedPricePerLiter(somPerLiter: number): void;
  setLedgerPricePerLiter(somPerLiter: number): void;
  /** Lock / unlock fills nobody ordered in the ERP, on a live column (DART only). */
  setTerminalFill?(allowed: boolean): void;

  // ── Local buttons (the pult's 111 / 222 / 333) ──
  /** Set the column's local-button mode. Clean idle only — otherwise refuses
   *  before any write (only a read-only Test is sent; its Ostanov + Sbros would
   *  wipe the tablo). */
  setButtonMode(mode: ButtonMode): Promise<ButtonModeResult>;

  // ── Diagnostics / counters (idle-gated — 902 is only valid at clean idle) ──
  test(): Promise<TestResult>;
  /** `shiftCounter` (v1.5): also read the pult's 901 into `shiftVolumeLiters` — two more keys on
   *  the pult, so only where it is shown; honoured only by a device with SHIFT_COUNTER. */
  readCounters(opts?: { shiftCounter?: boolean }): Promise<CountersResult>;
  readCounterRegisters(): Promise<RegisterDumpResult>;
  /** v1.5: the pult's 901 → 0 alone (SHIFT_COUNTER). Not-ok with `error` 'unsupported' elsewhere. */
  resetShiftCounter(): Promise<ShiftCounterResetResult>;

  // ── Events ──
  on<E extends keyof PumpDriverEvents>(event: E, handler: (payload: PumpDriverEvents[E]) => void): this;
  off<E extends keyof PumpDriverEvents>(event: E, handler: (payload: PumpDriverEvents[E]) => void): this;
}
