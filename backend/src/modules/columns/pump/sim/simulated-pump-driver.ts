/**
 * SimulatedPumpDriver — an in-memory virtual pump that implements IPumpDriver
 * DIRECTLY, for SIMULATED_TENANTS demo tenants (the web demo) and bus-level
 * tests. It models what a pump DOES (a dose fills at a fixed rate, stops at
 * its target, waits on the tablo for Sbros, counters grow) — never how a pump
 * TALKS: there is no wire protocol, no frame, no command here. The UZSG-1
 * protocol lives only in the dongle firmware (`../azs-erp-firmware`).
 *
 * The behaviour mirrors the former in-process adapter's contract (state
 * projections, result shapes, error texts, event order: tick before
 * `completed`, `completed` emitted synchronously inside sbros()) so the bus,
 * the dashboard and the sale pipeline see no difference between adapters.
 */
import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import type { IPumpDriver, PumpSession } from '../pump-driver.interface';
import type {
  ButtonMode,
  ButtonModeResult,
  CloseShiftResult,
  ShiftCounterResetResult,
  CountersResult,
  LiveState,
  OpResult,
  PumpCompleted,
  PumpTick,
  RegisterDumpResult,
  SbrosResult,
  SetPriceResult,
  TestResult,
} from '../pump-events';
import { CODE_NAMES, StatusCode } from '../status-codes';
import { amountFor, roundLiters } from '../units';

/** Tolerance (L) for "the dose reached its target" — a real pump lands within a few ml. */
const DOSE_COMPLETE_EPSILON_L = 0.005;
/** Default safety cap (L) for a free (no-preset) fill so it eventually auto-stops. */
const DEFAULT_FREE_CAP_L = 200;
/** Dashboard tick cadence while pumping (the real driver polls at 200 ms). */
const TICK_MS = 200;
/** An armed preview dose is auto-cleared when no fill follows (НАБОР watchdog). */
const PREVIEW_TTL_MS = 3 * 60_000;

interface Fill {
  mode: 'dose' | 'free';
  /** Dose target (L), or the free-fill safety cap. */
  capL: number;
  /** Per-litre price locked for this fill (whole so'm). */
  priceLock: number;
  /** Litres as of the last tick (frozen while paused / on the tablo). */
  liters: number;
  amount: number;
  /** Litres already dispensed when the current run (start / resume) began. */
  baseL: number;
  /** Wall-clock start of the current run. */
  startedAt: number;
}

type State =
  | { kind: 'idle' }
  | { kind: 'previewArmed'; liters: number }
  | { kind: 'filling'; fill: Fill }
  | { kind: 'paused'; fill: Fill }
  | { kind: 'retained'; fill: Fill; complete: boolean };

/** Centilitre resolution, like the pump's lifetime register. */
const round2 = (v: number): number => Math.round(v * 100) / 100;

export class SimulatedPumpDriver extends EventEmitter implements IPumpDriver {
  private readonly log = new Logger('SimulatedPump');
  private readonly lps: number;
  private st: State = { kind: 'idle' };
  private opened = false;
  private timer: NodeJS.Timeout | null = null;
  private previewWatchdog: NodeJS.Timeout | null = null;
  private lastTick: PumpTick | null = null;
  /** The pump's own per-litre price (what a real pump echoes at idle): set by
   *  the dose command and by setPrice; 0 = unknown. Never the settings seed. */
  private priceSom = 0;
  /** Settings seed — only a fallback for amount → litres while the pump price is unknown. */
  private seedSom = 0;
  /** The 902 lifetime counter (L), baked at each Sbros like the real register. */
  private lifetimeL: number;
  /** The per-shift 901 volume (L), cleared by closeShift. */
  private shiftVolumeL = 0;
  private fillCount = 0;
  /** Local-button mode (the pult's 111/222/333) the demo pump "latched"; a real
   *  pump reports it at the first idle poll, so open() starts it as ВКЛ. */
  private buttonModeLatched: ButtonMode | null = null;

  constructor(readonly session: PumpSession) {
    super();
    const sim = session.simulated;
    this.lps = sim && sim.litersPerSecond > 0 ? sim.litersPerSecond : 3;
    this.lifetimeL = sim && sim.initialLifetimeL > 0 ? sim.initialLifetimeL : 0;
  }

  // ── Read surface ──────────────────────────────────────────────────────────
  get liveState(): LiveState {
    return this.st.kind === 'filling' ? 'filling' : 'idle';
  }
  get state(): LiveState {
    return this.liveState;
  }
  get hasFillOnTablo(): boolean {
    const f = this.fillOf();
    return this.liveState !== 'filling' && !!f && f.liters > 0;
  }
  get doseArmed(): boolean {
    return this.st.kind === 'paused' && this.st.fill.liters === 0;
  }
  get isPultFill(): boolean {
    return false; // the simulator never produces keypad fills
  }
  get pumpPrice(): number {
    return this.priceSom;
  }
  get buttonMode(): ButtonMode | null {
    return this.opened ? this.buttonModeLatched : null;
  }
  get buttonModeSupported(): boolean {
    return true;
  }
  get cleanIdle(): boolean {
    return this.opened && this.st.kind === 'idle';
  }
  get operatorDose(): null {
    return null; // the simulator has no keypad
  }
  get sumDoseSupported(): boolean {
    return false; // litres only: every order is a litre dose
  }
  get fwUpdateSupported(): boolean {
    return false;
  }

  get shiftCounterSupported(): boolean {
    return false; // no pult: the 901 UI stays hidden for a simulated column
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  async open(): Promise<void> {
    if (this.opened) return;
    this.opened = true;
    this.buttonModeLatched = 'enable';
    this.log.log(`${this.colLabel}: simulated pump ready (${this.lps} L/s, 902 seed ${this.lifetimeL} L)`);
    this.emit('connected', {});
    this.emitTickIfChanged();
  }

  async close(): Promise<void> {
    if (!this.opened) return;
    this.freezeRun();
    this.clearPreviewWatchdog();
    this.opened = false;
    this.emit('disconnected', {});
  }

  // ── Fill control ──────────────────────────────────────────────────────────
  async startFill(opts: {
    liters?: number;
    amount?: number;
    pricePerLiter: number;
    safetyCapLiters?: number;
    sumDose?: boolean; // never asked of the simulator (sumDoseSupported is false)
  }): Promise<void> {
    if (!this.opened) throw new Error(`Column ${this.session.comPort} not connected`);
    if (this.liveState === 'filling') throw new Error('Already filling');
    if (opts.amount && opts.liters) throw new Error('Specify only one target');
    if (this.hasFillOnTablo) throw new Error('Tabloda quyilgan doza bor — «Saqlash va Sbros» qiling');

    const ppl = Math.round(opts.pricePerLiter) || 0;
    // The dose command carries the price; a real pump echoes it from then on.
    if (ppl > 0) this.priceSom = ppl;
    const priceLock = ppl > 0 ? ppl : this.priceSom > 0 ? this.priceSom : this.seedSom;
    const liters =
      opts.liters ?? (opts.amount && priceLock > 0 ? roundLiters(opts.amount / priceLock) : undefined);
    if (liters != null && !(liters > 0)) throw new Error('liters must be > 0');

    const fill: Fill = {
      mode: liters != null ? 'dose' : 'free',
      capL: liters ?? (opts.safetyCapLiters ?? DEFAULT_FREE_CAP_L),
      priceLock,
      liters: 0,
      amount: 0,
      baseL: 0,
      startedAt: Date.now(),
    };
    this.clearPreviewWatchdog();
    this.st = { kind: 'filling', fill };
    this.log.log(
      `${this.colLabel}: fill start — ${fill.mode === 'dose' ? `dose ${fill.capL} L` : `free (cap ${fill.capL} L)`} @ ${priceLock} so'm/L`,
    );
    this.emitTickIfChanged(); // dashboard flips to 'filling' immediately
    this.startTimer();
  }

  async stop(_reason = 'manual_stop'): Promise<void> {
    if (this.st.kind !== 'filling') return; // nothing running — no-op
    this.freezeRun();
    const f = this.fillOf();
    this.log.log(`${this.colLabel}: stopped at ${f ? f.liters : 0} L — kept on the tablo`);
    this.emitTickIfChanged();
  }

  async resume(): Promise<void> {
    if (!this.opened) throw new Error(`Column ${this.session.comPort} not connected`);
    const s = this.st;
    if (s.kind === 'filling') return; // already running
    if (s.kind === 'retained' && s.complete) throw new Error('Quyish yakunlangan — «Saqlash va Sbros» qiling');
    if (s.kind !== 'paused') throw new Error('Tabloda davom ettiriladigan quyish yo‘q');
    const fill = s.fill;
    fill.baseL = fill.liters;
    fill.startedAt = Date.now();
    this.st = { kind: 'filling', fill };
    this.emitTickIfChanged(); // dashboard flips back to 'filling'
    this.startTimer();
  }

  /** Sbros — the ERP completion point. A running pump is stopped first
   *  (`recovered`); a fill with litres on the tablo is booked into the 902 and
   *  emitted as `completed` (tick first, then completed, before we return). */
  async sbros(): Promise<SbrosResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected`, hadFill: false };
    const recovered = this.st.kind === 'filling';
    this.freezeRun();
    const fill = this.fillOf();
    const hadFill = !!fill && fill.liters > 0;
    const done: PumpCompleted | null = hadFill ? { liters: fill!.liters, amount: fill!.amount, reason: 'target' } : null;
    if (done) {
      this.lifetimeL = round2(this.lifetimeL + done.liters);
      this.shiftVolumeL = round2(this.shiftVolumeL + done.liters);
      this.fillCount += 1;
    }
    this.clearPreviewWatchdog();
    this.st = { kind: 'idle' };
    this.log.log(
      `${this.colLabel}: SBROS ok${recovered ? ' (pump was running — stopped)' : ''}` +
        (done ? ` — fill complete ${done.liters} L / ${done.amount} so'm` : ''),
    );
    this.emitTickIfChanged(); // tick lands before completed (bus ordering)
    if (done) this.emit('completed', done);
    return { ok: true, code: StatusCode.SbrosDozyNet, hadFill, recovered };
  }

  async closeShift(_opts?: { resetShiftCounter?: boolean }): Promise<CloseShiftResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected` };
    const sbros = await this.sbros();
    this.shiftVolumeL = 0; // the per-shift 901 starts over
    return { ok: sbros.ok, sbros };
  }

  async resetShiftCounter(): Promise<ShiftCounterResetResult> {
    return { ok: false, litersBefore: null, reason: null, error: 'unsupported' };
  }

  // ── НАБОР preview ─────────────────────────────────────────────────────────
  async previewLoadLiters(liters: number): Promise<OpResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected` };
    if (!(liters > 0)) return { ok: false, error: 'liters must be > 0' };
    if (liters > 999.999) return { ok: false, error: 'liters too large (max 999.999 L)' };
    if (this.st.kind !== 'idle' && this.st.kind !== 'previewArmed') return { ok: false, error: 'fill on tablo' };
    this.st = { kind: 'previewArmed', liters: roundLiters(liters) };
    this.armPreviewWatchdog();
    return { ok: true, code: StatusCode.GotovnostKPusku };
  }

  async previewLoadAmount(_amount: number, _pricePerLiter: number): Promise<OpResult> {
    return { ok: false, error: 'the device has no SUM_DOSE capability' };
  }

  async previewClear(): Promise<OpResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected` };
    if (this.hasFillOnTablo) return { ok: false, error: 'fill on tablo' };
    this.clearPreviewWatchdog();
    if (this.st.kind === 'previewArmed') this.st = { kind: 'idle' };
    return { ok: true, code: StatusCode.SbrosDozyNet };
  }

  // ── Price ─────────────────────────────────────────────────────────────────
  async setPrice(priceValue: number): Promise<SetPriceResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected` };
    if (!Number.isInteger(priceValue) || priceValue <= 0 || priceValue > 999999) {
      const error = `price value ${priceValue} out of pump range 1..999999`;
      this.log.warn(`set price ${this.session.comPort}: ${error}`);
      return { ok: false, error };
    }
    this.priceSom = priceValue;
    const code = this.currentCode();
    return { ok: true, code, codeName: CODE_NAMES[code], priceEcho: priceValue };
  }

  seedPricePerLiter(somPerLiter: number): void {
    const v = Math.round(somPerLiter);
    if (v > 0 && this.seedSom === 0) this.seedSom = v;
  }

  // ── Local buttons (the pult's 111 / 222 / 333) ────────────────────────────
  /** Clean idle only, like the real sequence; the demo pump just latches the
   *  mode and reports it back (Err[0] 0x50 / 0x10 / 0x70 as a real pump would). */
  async setButtonMode(mode: ButtonMode): Promise<ButtonModeResult> {
    if (!this.opened) return { ok: false, mode, reported: null, error: 'not_connected' };
    if (this.st.kind !== 'idle') return { ok: false, mode, reported: null, error: 'not_idle', detail: `state=${this.st.kind}` };
    this.buttonModeLatched = mode;
    const statusByte = mode === 'enable' ? '50' : mode === 'disable' ? '10' : '70';
    return { ok: true, mode, reported: mode, statusByte };
  }

  setLedgerPricePerLiter(_somPerLiter: number): void {
    // The ledger price only prices keypad fills, which the simulator never produces.
  }

  // ── Diagnostics / counters ────────────────────────────────────────────────
  async test(): Promise<TestResult> {
    if (!this.opened) return { responded: false, error: 'not connected' };
    const code = this.currentCode();
    return { responded: true, code, codeName: CODE_NAMES[code] };
  }

  /** Idle-gated like the real read: counters are only valid at clean idle. */
  async readCounters(_opts?: { shiftCounter?: boolean }): Promise<CountersResult> {
    const empty = { shiftLiters: null, lifetimeLiters: null, shiftVolumeLiters: null, totalCount: null };
    if (!this.opened) return { ...empty, error: `column ${this.session.comPort} not connected` };
    if (this.st.kind !== 'idle') return { ...empty, error: `not idle (code ${this.currentCode()})` };
    return {
      shiftLiters: round2(this.lifetimeL), // the precise 902
      lifetimeLiters: Math.floor(this.lifetimeL), // the whole-litre alternate register
      shiftVolumeLiters: round2(this.shiftVolumeL), // the per-shift 901
      totalCount: this.fillCount,
    };
  }

  async readCounterRegisters(): Promise<RegisterDumpResult> {
    return { connected: this.opened, registers: [] }; // no register-level knowledge here
  }

  // ── Internals ─────────────────────────────────────────────────────────────
  private get colLabel(): string {
    return this.session.columnNumber != null
      ? `column ${this.session.columnNumber} (${this.session.comPort})`
      : `column ${this.session.comPort}`;
  }

  private fillOf(): Fill | null {
    const s = this.st;
    return s.kind === 'filling' || s.kind === 'paused' || s.kind === 'retained' ? s.fill : null;
  }

  /** The pump's reply code for the current state (what a Test poll would show). */
  private currentCode(): string {
    switch (this.st.kind) {
      case 'filling':
        return StatusCode.Pusk;
      case 'paused':
      case 'retained':
        return StatusCode.Ostanov;
      case 'previewArmed':
        return StatusCode.GotovnostKPusku;
      default:
        return StatusCode.SbrosDozyNet;
    }
  }

  /** Stop the timer and freeze a running fill at its last ticked litres. */
  private freezeRun(): void {
    this.stopTimer();
    if (this.st.kind === 'filling') this.st = { kind: 'paused', fill: this.st.fill };
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => this.onTick(), TICK_MS);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private onTick(): void {
    if (this.st.kind !== 'filling') {
      this.stopTimer();
      return;
    }
    const fill = this.st.fill;
    const run = ((Date.now() - fill.startedAt) / 1000) * this.lps;
    fill.liters = Math.min(fill.capL, roundLiters(fill.baseL + run));
    fill.amount = amountFor(fill.liters, fill.priceLock);
    if (fill.liters >= fill.capL - DOSE_COMPLETE_EPSILON_L) {
      fill.liters = fill.capL;
      fill.amount = amountFor(fill.capL, fill.priceLock);
      this.stopTimer();
      this.st = { kind: 'retained', fill, complete: true };
      this.log.log(
        `${this.colLabel}: ${fill.mode === 'dose' ? 'dose reached' : 'free-fill cap reached'} — ` +
          `${fill.liters} L / ${fill.amount} so'm on the tablo, awaiting Sbros`,
      );
    }
    this.emitTickIfChanged();
  }

  private emitTickIfChanged(): void {
    const f = this.fillOf();
    const tick: PumpTick = { liters: f ? f.liters : 0, amount: f ? f.amount : 0, state: this.liveState };
    const l = this.lastTick;
    if (l && l.liters === tick.liters && l.amount === tick.amount && l.state === tick.state) return;
    this.lastTick = tick;
    this.emit('tick', tick);
  }

  private armPreviewWatchdog(): void {
    this.clearPreviewWatchdog();
    this.previewWatchdog = setTimeout(() => {
      this.previewWatchdog = null;
      if (this.st.kind !== 'previewArmed') return;
      this.log.warn(`${this.colLabel}: preview dose still armed after 3 min with no fill — auto-clearing`);
      this.st = { kind: 'idle' };
    }, PREVIEW_TTL_MS);
    this.previewWatchdog.unref?.();
  }

  private clearPreviewWatchdog(): void {
    if (this.previewWatchdog) {
      clearTimeout(this.previewWatchdog);
      this.previewWatchdog = null;
    }
  }
}
