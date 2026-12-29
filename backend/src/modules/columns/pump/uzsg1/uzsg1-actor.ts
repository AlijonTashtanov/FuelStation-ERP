/**
 * Uzsg1PumpActor — the v2 UZSG-1 driver: a single-threaded ACTOR over the pure
 * FSM in `uzsg1-session.ts`.
 *
 * THE core idea (and the whole reason v1's flag zoo existed): every logical
 * operation — a status poll, a startFill sequence, a verified Sbros — runs as
 * ONE mailbox job, strictly one at a time. A poll can never observe a command
 * half-way through its awaits, so the races v1 patched with `sbrosInProgress`,
 * `sawFilling`, freeze flags etc. cannot happen by construction.
 *
 * The public surface (methods, getters, events, result shapes) is v1
 * `Uzsg1Driver`-compatible so the bus and its sale/reconcile chain are
 * untouched. See V2-PLAN.md for the invariants.
 */
import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import {
  CODE_NAMES,
  Command,
  MAGIC_BUTTONS_BLOCK,
  MAGIC_BUTTONS_DISABLE,
  MAGIC_BUTTONS_ENABLE,
  MAGIC_READ_LIFETIME_VOLUME,
  MAGIC_SET_PRICE,
  StatusCode,
  buttonModeOf,
  pad,
  type ButtonMode,
} from '../../protocol/uzsg1';
import type {
  ButtonModeResult,
  CloseShiftResult,
  OpResult,
  PumpCompleted,
  PumpTick,
  SbrosResult,
  SetPriceResult,
  ShiftCounterResetResult,
  TestResult,
} from '../pump-events';
import type { IPumpDriver, PumpSession } from '../pump-driver.interface';
import type { ITransport } from '../transport/transport';
import { readCountersIdleGated, dumpCounterRegisters, type CountersResult } from './counters';
import type { RegisterDumpResult } from '../pump-events';
import { litersToMl, roundLiters, somToKopecks } from './dose';
import {
  INITIAL_PUMP_STATE,
  amountOf,
  fillOf,
  hasFillOnTablo,
  isDoseArmed,
  isPultFill,
  litersOf,
  liveStateOf,
  type FillSession,
  type LiveState,
  type PumpState,
} from './pump-state';
import { applyPultLive, applyStatus, pultRePusk, type Effect, type StatusReading } from './uzsg1-session';
import { TIMEOUT_BUTTON_MODE_MS, TIMEOUT_SET_PRICE_MS, Uzsg1Wire } from './wire';

export class Uzsg1PumpActor extends EventEmitter implements IPumpDriver {
  /** Info/warn chatter is dev-only (floods the PM2 log in production); frame
   *  traces live in wire.ts at debug; errors always pass through. */
  private readonly log = ((dev: boolean) => {
    const base = new Logger('Uzsg1Pump');
    return {
      log: (m: string) => { if (dev) base.log(m); },
      warn: (m: string) => { if (dev) base.warn(m); },
      error: (m: string) => base.error(m),
    };
  })(process.env.NODE_ENV !== 'production');

  private transport: ITransport | null = null;
  private readonly wire: Uzsg1Wire;

  /** THE state — one value, only mutated inside mailbox jobs. */
  private st: PumpState = INITIAL_PUMP_STATE;

  // Price cache (config/cache, not fill state — same split as v1).
  private pumpPricePerLiter = 0;
  private pumpPriceFromWire = false;
  /** Wire-price debounce: a candidate value seen on the LAST idle poll,
   *  awaiting a second agreeing observation — see runEffects 'priceObserved'. */
  private pendingWirePrice: number | null = null;
  private ledgerPricePerLiter = 0;
  /** Local-button mode (111 / 222 / 333) from the last clean-idle poll. The
   *  pult gesture only works from ready mode, so a code-05 reply always carries
   *  the current one. null until first reported on this connection. */
  private btnMode: ButtonMode | null = null;

  private lastTick = { liters: -1, amount: -1, state: '', doseArmed: false };
  private fillSeq = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollQueued = false;
  private previewWatchdog: NodeJS.Timeout | null = null;
  private consecutivePollFails = 0;

  constructor(public readonly session: PumpSession) {
    super();
    this.wire = new Uzsg1Wire(() => this.transport, session.address, this.colLabel);
  }

  private get colLabel(): string {
    return this.session.columnNumber != null
      ? `column ${this.session.columnNumber} (${this.session.comPort})`
      : this.session.comPort;
  }

  // ── Mailbox ────────────────────────────────────────────────────────────────
  private chain: Promise<unknown> = Promise.resolve();
  /** Run `job` after every previously enqueued job. All state mutation and all
   *  wire sequences happen inside jobs — the serialisation guarantee. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── Read surface (v1-compatible) ───────────────────────────────────────────
  get liveState(): LiveState {
    return liveStateOf(this.st);
  }
  /** v1 exposed the same value under both names; both are consumed by the bus. */
  get state(): LiveState {
    return liveStateOf(this.st);
  }
  get hasFillOnTablo(): boolean {
    return hasFillOnTablo(this.st);
  }
  get doseArmed(): boolean {
    return isDoseArmed(this.st);
  }
  get isPultFill(): boolean {
    return isPultFill(this.st);
  }
  /** Wire-confirmed price only (0 = unknown) — the mismatch check keys on this. */
  get pumpPrice(): number {
    return this.pumpPriceFromWire ? this.pumpPricePerLiter : 0;
  }
  get buttonMode(): ButtonMode | null {
    return this.btnMode;
  }
  /** Strict clean idle (FSM `idle`) — see IPumpDriver.cleanIdle. */
  get cleanIdle(): boolean {
    return this.st.kind === 'idle';
  }
  // Capability flags the interface gained after this driver left the edge. A
  // plain COM adapter has no board behind it, so only the button mode (which
  // this driver speaks itself) is available.
  get buttonModeSupported(): boolean {
    return true;
  }
  get operatorDose(): null {
    return null;
  }
  get sumDoseSupported(): boolean {
    return false;
  }
  get shiftCounterSupported(): boolean {
    return false;
  }
  get fwUpdateSupported(): boolean {
    return false;
  }

  seedPricePerLiter(somPerLiter: number): void {
    if (somPerLiter > 0 && this.pumpPricePerLiter === 0) this.pumpPricePerLiter = Math.round(somPerLiter);
  }
  setLedgerPricePerLiter(somPerLiter: number): void {
    const v = Math.round(Number(somPerLiter));
    if (v > 0) this.ledgerPricePerLiter = v;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  async open(): Promise<void> {
    const onClose = (err?: Error) => this.handleTransportLost(err);
    let transport: ITransport;
    if (this.session.transportFactory) {
      transport = this.session.transportFactory({
        path: this.session.comPort,
        baudRate: this.session.baudRate,
        onClose,
      });
    } else {
      // Lazy-import: `serialport` is optional in dev (Linux/Mac CI).
      const { SerialDriver } = await import('../../serial/serial-driver');
      transport = new SerialDriver({
        path: this.session.comPort,
        baudRate: this.session.baudRate as 2400 | 4800 | 9600,
        onClose,
      });
    }
    await transport.open();
    // An OS-level open is NOT proof a pump is there (an onboard COM opens fine
    // with nothing wired). Require a protocol handshake before reporting
    // connected — a silent port throws and the bus keeps the column offline.
    this.transport = transport;
    let answered = false;
    for (let attempt = 0; attempt < 3 && !answered; attempt++) {
      const r = await this.wire.exchange(Command.Test);
      answered = r.ok;
    }
    if (!answered) {
      this.transport = null;
      await transport.close().catch(() => undefined);
      throw new Error(`no pump reply on ${this.session.comPort} — port opened but device silent (not a TRK port?)`);
    }
    this.emit('connected', {});
    this.schedulePoll(0);
  }

  async close(): Promise<void> {
    this.clearTimers();
    const t = this.transport;
    this.transport = null;
    if (t) await t.close().catch(() => undefined);
    this.emit('disconnected', {});
  }

  /** The transport died unexpectedly (USB unplug / adapter reset / agent
   *  offline). Tear down and signal 'lost' so the bus reconnects. */
  private handleTransportLost(err?: Error): void {
    if (!this.transport) return;
    const t = this.transport;
    this.transport = null;
    this.clearTimers();
    this.consecutivePollFails = 0;
    this.st = INITIAL_PUMP_STATE;
    this.log.warn(`transport lost on ${this.session.comPort}${err ? `: ${err.message}` : ''}`);
    t.close().catch(() => undefined);
    this.emit('lost', { error: err?.message });
  }

  private clearTimers(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.previewWatchdog) clearTimeout(this.previewWatchdog);
    this.previewWatchdog = null;
  }

  // ── Polling ────────────────────────────────────────────────────────────────
  // Field-proven cadence (env-overridable like v1): tight while anything is
  // live on the pump, relaxed at rest so the bus/log isn't hammered.
  // 200 ms (was v1's 300): a keypad Sbros→Pusk double-press opens only a brief
  // code-05 window on the wire — the tighter cadence catches it more often, so
  // the paused-pult "book & new session" policy (the correctness net for a
  // MISSED window) fires more rarely. ~2 frames/cycle ≈ 50 ms of 9600-baud
  // line time — comfortably within budget on a dedicated per-column port.
  private static get POLL_MS_ACTIVE(): number {
    return Number(process.env.POLL_MS_ACTIVE) || 200;
  }
  private static get POLL_MS_IDLE(): number {
    return Number(process.env.POLL_MS_IDLE) || 2000;
  }

  private get quiet(): boolean {
    const k = this.st.kind;
    return k === 'idle' || k === 'unknown' || k === 'pultArming' || k === 'previewArmed';
  }

  private schedulePoll(delay: number): void {
    if (!this.transport) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.pollQueued || !this.transport) return; // coalesce queued polls
      this.pollQueued = true;
      void this.enqueue(async () => {
        this.pollQueued = false;
        if (!this.transport) return;
        await this.pollOnce();
      }).finally(() => {
        this.schedulePoll(this.quiet ? Uzsg1PumpActor.POLL_MS_IDLE : Uzsg1PumpActor.POLL_MS_ACTIVE);
      });
    }, delay);
  }

  /** Cancel the pending wait and poll now (after a state-changing command). */
  private bumpPoll(): void {
    if (!this.transport) return;
    this.schedulePoll(0);
  }

  /** Silent-port detection (the col-6 / bench blok-pitaniye case): the pump's
   *  power can die while the USB adapter stays alive, so the OS port never
   *  closes and no 'lost' fires — v1 polled a silent line forever while the
   *  dashboard showed a healthy idle column. After this many CONSECUTIVE
   *  unanswered polls the link is declared lost; the bus's normal reconnect
   *  loop then retries, and the open() handshake only succeeds once the pump
   *  actually answers again. A live fill gets a longer leash so transient bus
   *  noise can't tear down mid-fill tracking (its fuel would still be safe —
   *  recovered dose + 902 reconcile — but don't give up early). */
  private static readonly SILENT_LOST_FAILS_IDLE = 6;
  private static readonly SILENT_LOST_FAILS_FILL = 20;

  private async pollOnce(): Promise<void> {
    const r = await this.wire.exchange(Command.Test);
    if (!r.ok) {
      this.consecutivePollFails++;
      if (this.consecutivePollFails === 5) {
        this.log.warn(`${this.colLabel}: 5 consecutive poll failures (${r.error}) — pump silent or bus noisy`);
      }
      const limit = fillOf(this.st)
        ? Uzsg1PumpActor.SILENT_LOST_FAILS_FILL
        : Uzsg1PumpActor.SILENT_LOST_FAILS_IDLE;
      if (this.consecutivePollFails >= limit) {
        this.log.error(
          `${this.colLabel}: pump silent for ${this.consecutivePollFails} consecutive polls ` +
            `(port open, no replies — power off / wiring?) — declaring link lost`,
        );
        this.handleTransportLost(new Error('pump silent (no reply to polls)'));
      }
      return;
    }
    if (this.consecutivePollFails >= 5) this.log.log(`${this.colLabel}: pump replying again`);
    this.consecutivePollFails = 0;
    // The local-button mode rides in every reply's Err[0]; take it only at clean
    // idle (05) — the one state it can change in, and the one it was verified in.
    if (r.frame.code === StatusCode.SbrosDozyNet) {
      this.btnMode = buttonModeOf(Buffer.from(r.rx, 'hex')) ?? this.btnMode;
    }
    const testVolumeMl = parseInt(r.frame.volume, 10) || 0;
    await this.applyReading({
      code: r.frame.code,
      volumeMl: testVolumeMl,
      priceField: parseInt(r.frame.price, 10) || 0,
    });
    // Pult fills: on some firmware the Test Volume field stays 0 (no preset
    // loaded), so mirror live litres from the lifetime register, which reports
    // the live dispensed MILLILITRES of the current segment while in Pusk (v1
    // rule). Skipped when Test already carried the live volume — fewer wire
    // ops, and vendor docs warn counter reads blink the tablo.
    const s = this.st;
    if (s.kind === 'filling' && s.fill.source === 'pult' && testVolumeMl === 0) {
      const lr = await this.wire.exchange(Command.Magic, MAGIC_READ_LIFETIME_VOLUME, '000000', 1000);
      if (lr.ok) {
        const ml = parseInt(lr.frame.volume, 10);
        const t = applyPultLive(this.st, ml);
        this.st = t.next;
        await this.runEffects(t.effects);
        this.emitTickIfChanged();
      }
    }
  }

  /** Run one validated status reply through the pure FSM and execute effects. */
  private async applyReading(reading: StatusReading): Promise<void> {
    const prevKind = this.st.kind;
    const t = applyStatus(this.st, reading, {
      ledgerPrice: this.ledgerPricePerLiter,
      pumpPrice: this.pumpPricePerLiter,
      newFillId: () => `${this.session.columnId}-${Date.now().toString(36)}-${++this.fillSeq}`,
    });
    this.st = t.next;
    // 902-style quiescence gate for the price (user rule, 2026-07-19): the
    // price counts ONLY at SUSTAINED clean idle — a 05 frame that *ends* a
    // fill/keypad interaction (prev state not idle) is a transition frame,
    // exactly where the keyed-dose leak lives ("7200 → 200" bench log). With
    // the actor-side 2-consecutive debounce this means the observed leak
    // shape (transition frame + at most one trailing poll) can never reach
    // the cache; a real price change at rest still lands in ~2 polls.
    const effects =
      prevKind === 'idle' ? t.effects : t.effects.filter((e) => e.t !== 'priceObserved');
    await this.runEffects(effects);
    this.emitTickIfChanged();
  }

  private async runEffects(effects: Effect[]): Promise<void> {
    const completions: PumpCompleted[] = [];
    for (const e of effects) {
      switch (e.t) {
        case 'log':
          this.log[e.level](`${this.colLabel}: ${e.msg}`);
          break;
        case 'priceObserved': {
          // Two-consecutive-agreeing debounce (same proven rule as the counter
          // reads): even a fully-validated 05 frame can carry a keyed DOSE in
          // its Price field during keypad interaction (log-proven 2026-07-19:
          // "7200 → 200" in the Sbros→Pusk window; AGZS-5 production "1000" =
          // 10.00 L) — ONE sample must never (re)write the cache. A genuine
          // price change (board swap / ЗАПИСЬ) repeats on every idle poll and
          // lands within ~2 polls (~4 s). The CHANGED warn fires only on
          // acceptance, so the false-alert class dies with it.
          const v = e.somPerLiter;
          if (this.pumpPriceFromWire && v === this.pumpPricePerLiter) {
            this.pendingWirePrice = null; // steady state re-confirmed
            break;
          }
          if (this.pendingWirePrice === v) {
            if (this.pumpPriceFromWire) {
              this.log.warn(
                `${this.colLabel}: pump wire price CHANGED ${this.pumpPricePerLiter} → ${v} so'm/L ` +
                  `(ledger ${this.ledgerPricePerLiter})`,
              );
            }
            this.pumpPricePerLiter = v;
            this.pumpPriceFromWire = true;
            this.pendingWirePrice = null;
          } else {
            if (this.pumpPriceFromWire) {
              this.log.log(
                `${this.colLabel}: transient wire price ${v} (cache ${this.pumpPricePerLiter}) — needs a 2nd agreeing poll`,
              );
            }
            this.pendingWirePrice = v;
          }
          break;
        }
        case 'ostanov':
          await this.wire.exchange(Command.Ostanov);
          break;
        case 'orderVoid':
          this.emit('orderVoid', {});
          break;
        case 'completed':
          completions.push({ liters: e.liters, amount: e.amount, reason: e.reason });
          break;
      }
    }
    if (completions.length) {
      this.emitTickIfChanged(); // tick lands before completed (v1 ordering)
      for (const c of completions) this.emit('completed', c);
    }
  }

  private emitTickIfChanged(): void {
    const tick: PumpTick = { liters: litersOf(this.st), amount: amountOf(this.st), state: liveStateOf(this.st) };
    const doseArmed = isDoseArmed(this.st);
    if (
      tick.liters === this.lastTick.liters &&
      tick.amount === this.lastTick.amount &&
      tick.state === this.lastTick.state &&
      doseArmed === this.lastTick.doseArmed
    ) {
      return;
    }
    this.lastTick = { ...tick, doseArmed };
    this.emit('tick', tick);
  }

  // ── Fill control ───────────────────────────────────────────────────────────
  async startFill(opts: {
    liters?: number;
    amount?: number;
    pricePerLiter: number;
    safetyCapLiters?: number;
  }): Promise<void> {
    return this.enqueue(async () => {
      if (!this.transport) throw new Error(`Column ${this.session.comPort} not connected`);
      if (liveStateOf(this.st) === 'filling') throw new Error('Already filling');
      if (opts.amount && opts.liters) throw new Error('Specify only one target');

      const ppl = Math.round(opts.pricePerLiter) || 0;
      if (this.pumpPricePerLiter === 0 && ppl > 0) this.pumpPricePerLiter = ppl;
      const priceLock = ppl > 0 ? ppl : this.pumpPricePerLiter;
      const liters =
        opts.liters ?? (opts.amount && priceLock > 0 ? roundLiters(opts.amount / priceLock) : undefined);

      const fill: FillSession = {
        fillId: `${this.session.columnId}-${Date.now().toString(36)}-${++this.fillSeq}`,
        source: 'erp',
        mode: liters != null ? 'dose' : 'free',
        targetL: liters ?? null,
        safetyCapL: opts.safetyCapLiters ?? 200,
        priceLock,
        liters: 0,
        amount: 0,
      };

      if (fill.mode === 'free') {
        // «To'liq quyish»: just start the pump — no preset (a '9' with
        // Volume=0 arms a stuck НАБОР dose on this firmware, so never that).
        this.st = { kind: 'filling', fill };
        this.emitTickIfChanged();
        await this.wire.exchange(Command.Pusk);
        this.bumpPoll();
        return;
      }

      // «limit yukla → pusk»: if the SAME dose is already preview-armed, just
      // Pusk it — a re-Sbros would clear the working register (v1/aska02 rule).
      const reuseArmed =
        this.st.kind === 'previewArmed' && Math.abs(this.st.liters - (liters as number)) < 0.001;
      this.clearPreviewWatchdog();

      this.st = { kind: 'erpArmed', fill, stalled: false };
      this.emitTickIfChanged(); // dashboard flips to 'filling' immediately (v1 parity)

      if (reuseArmed) {
        const t = await this.wire.exchange(Command.Test);
        if (t.ok && t.frame.code === StatusCode.GotovnostKPusku) {
          await this.wire.exchange(Command.Pusk);
          this.bumpPoll();
          return;
        }
        // Preview lost (rare) — fall through to a fresh arm.
      }

      await this.wire.exchange(Command.Sbros); // clean register for a fresh dose
      const armed = await this.armDose(somToKopecks(priceLock || 1), litersToMl(liters as number));
      if (!armed) {
        this.log.warn(
          `dose not confirmed armed on ${this.session.comPort} — starting anyway; software cap will enforce the target`,
        );
      }
      await this.wire.exchange(Command.Pusk);
      this.bumpPoll();
    });
  }

  /** Send the by-volume dose ('9' — the only opcode that engages the exact
   *  hardware auto-stop on this firmware) and confirm the pump armed it
   *  (code 01). Bounded retries so a dead pump can't hang startFill. */
  private async armDose(priceKopecks: number, volumeMl: number): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.wire.exchange(Command.DoPolnogoBaka, pad(priceKopecks, 6), pad(volumeMl, 6));
      if (r.ok && r.frame.code === StatusCode.GotovnostKPusku) return true;
      // Some firmware acks Doza echoing the prior state; re-poll briefly for 01.
      for (let i = 0; i < 4; i++) {
        const t = await this.wire.exchange(Command.Test);
        if (t.ok && t.frame.code === StatusCode.GotovnostKPusku) return true;
      }
    }
    return false;
  }

  async stop(_reason = 'manual_stop'): Promise<void> {
    return this.enqueue(async () => {
      const s = this.st;
      if (s.kind === 'filling') {
        await this.wire.exchange(Command.Ostanov);
        this.st = { kind: 'paused', fill: s.fill };
      } else if (s.kind === 'erpArmed' && !s.stalled) {
        await this.wire.exchange(Command.Ostanov);
        this.st = { ...s, stalled: true };
      } else {
        return; // nothing running — v1 no-op
      }
      this.emitTickIfChanged();
    });
  }

  /** «Davom ettirish»: re-Pusk a paused/armed dose — same transaction, NO
   *  Sbros/Doza (the retained register continues; totals carry over). */
  async resume(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.transport) throw new Error(`Column ${this.session.comPort} not connected`);
      const s = this.st;
      if (s.kind === 'filling') return; // already running
      if (s.kind === 'retained' && s.complete) {
        // v1 allowed this and re-ran a COMPLETED dose (the replay class of
        // incidents). Refuse: the operator must Sbros (book) the finished fill.
        throw new Error('Quyish yakunlangan — «Saqlash va Sbros» qiling');
      }
      const resumable = s.kind === 'paused' || (s.kind === 'erpArmed' && s.stalled);
      if (!resumable) throw new Error('Tabloda davom ettiriladigan quyish yo‘q');
      if (s.kind === 'paused') {
        // A pult register restarts per Pusk — apply the FSM's own re-Pusk fold
        // so the accumulator's first reading decides restart-vs-continuation.
        const fill = s.fill.source === 'pult' ? pultRePusk(s.fill) : s.fill;
        this.st = { kind: 'filling', fill };
      } else {
        this.st = { ...s, stalled: false };
      }
      this.emitTickIfChanged(); // dashboard flips back before the first poll
      await this.wire.exchange(Command.Pusk);
      this.bumpPoll();
    });
  }

  // ── Sbros (the ERP completion point) ───────────────────────────────────────
  async sbros(): Promise<SbrosResult> {
    return this.enqueue(() => this.sbrosInternal());
  }

  private async sbrosInternal(): Promise<SbrosResult> {
    if (!this.transport) {
      return { ok: false, error: `column ${this.session.comPort} not connected`, hadFill: false };
    }
    // Snapshot the fill BEFORE touching the wire — this Sbros is the
    // completion point, so these are the litres the sale books.
    const fill = fillOf(this.st);
    const hadFill = !!fill && fill.liters > 0 && fill.source !== 'recovered';
    const done: PumpCompleted | null = hadFill
      ? {
          liters: fill!.liters,
          amount: fill!.amount,
          reason: fill!.source === 'pult' ? 'pult_initiated' : 'target',
        }
      : null;

    const v = await this.verifiedSbros();
    if (!v.ok) {
      this.log.error(
        `${this.colLabel}: ERP SBROS FAILED after ${v.attempts} attempts ` +
          `(code=${v.code ?? 'no reply'}${v.recovered ? ', pump was running — stopped' : ''}) — ` +
          `fill kept on tablo, sale NOT recorded`,
      );
      return { ok: false, code: v.code, error: v.error ?? 'sbros not confirmed', hadFill: false };
    }
    this.log.log(
      `${this.colLabel}: ERP SBROS ok (attempts=${v.attempts}${v.recovered ? ', recovered from keypad re-Pusk' : ''})` +
        (done ? ` — fill complete ${done.liters} L / ${done.amount} so'm` : ''),
    );
    this.clearPreviewWatchdog();
    this.st = { kind: 'idle' };
    this.emitTickIfChanged();
    if (done) this.emit('completed', done);
    return { ok: true, code: v.code, hadFill, recovered: v.recovered };
  }

  /** Wire-VERIFIED Sbros. A plain ACK proves nothing (bench 2026-07-11: a
   *  Sbros while PUMPING is ACKed with code 03 and silently ignored — the
   *  stale-dose incident). Success requires a confirming Test that reads clean
   *  idle (05); a code-03 answer means the pump is running → Ostanov first,
   *  then re-Sbros. Bounded cycles so a dead line can't hang the request. */
  private async verifiedSbros(): Promise<{
    ok: boolean;
    code?: string;
    attempts: number;
    recovered: boolean;
    error?: string;
  }> {
    let recovered = false;
    let lastCode: string | undefined;
    let lastErr: string | undefined;
    const MAX_CYCLES = 3;
    for (let attempt = 1; attempt <= MAX_CYCLES; attempt++) {
      const r = await this.wire.exchange(Command.Sbros);
      if (!r.ok) lastErr = r.error;
      if (r.ok) {
        lastCode = r.frame.code;
        if (r.frame.code === StatusCode.Pusk) {
          recovered = true;
          this.log.warn(
            `${this.colLabel}: Sbros rejected while pumping (code 03) — Ostanov, then re-Sbros (stale-dose guard)`,
          );
          await this.wire.exchange(Command.Ostanov);
          continue;
        }
      }
      // Ground truth: one confirming Test must read clean idle (05).
      const t = await this.wire.exchange(Command.Test);
      if (t.ok) {
        lastCode = t.frame.code;
        if (t.frame.code === StatusCode.SbrosDozyNet) {
          return { ok: true, code: t.frame.code, attempts: attempt, recovered };
        }
        if (t.frame.code === StatusCode.Pusk) {
          recovered = true;
          this.log.warn(`${this.colLabel}: pump still pumping after Sbros (Test code 03) — Ostanov, then re-Sbros`);
          await this.wire.exchange(Command.Ostanov);
        }
      }
    }
    return {
      ok: false,
      code: lastCode,
      attempts: MAX_CYCLES,
      recovered,
      error: lastErr ?? `pump not at clean idle (code=${lastCode ?? 'no reply'})`,
    };
  }

  /** Shift-close on the pump side: Sbros only (finalises any retained fill and
   *  clears the pult's 901 display). NEVER a cmd-'8' write magic — the wire
   *  counter is the reconcile baseline. This pump answers intermittently, so
   *  retry, plus one extra idempotent Sbros to make the 901 reset stick. */
  async closeShift(): Promise<CloseShiftResult> {
    return this.enqueue(async () => {
      if (!this.transport) return { ok: false, error: `column ${this.session.comPort} not connected` };
      let sbros = await this.sbrosInternal();
      for (let attempt = 0; attempt < 3 && !sbros.ok; attempt++) {
        this.log.warn(`closeShift ${this.session.comPort}: sbros retry ${attempt + 1} (prev: ${sbros.error ?? 'fail'})`);
        sbros = await this.sbrosInternal();
      }
      if (sbros.ok) await this.sbrosInternal().catch(() => undefined);
      this.log.log(`closeShift ${this.session.comPort}: sbros=${sbros.ok ? 'OK' : 'FAIL'} (pult 901 cleared)`);
      return { ok: sbros.ok, sbros };
    });
  }

  /** Not available on this link (`shiftCounterSupported` is false). */
  async resetShiftCounter(): Promise<ShiftCounterResetResult> {
    return { ok: false, litersBefore: null, reason: null, error: 'unsupported' };
  }

  // ── НАБОР preview ──────────────────────────────────────────────────────────
  /** An armed preview dose is a REAL dose in the pump's register — auto-clear
   *  it if the modal never followed up (lost HTTP call / crashed frontend). */
  private static readonly PREVIEW_TTL_MS = 3 * 60_000;

  private armPreviewWatchdog(): void {
    this.clearPreviewWatchdog();
    this.previewWatchdog = setTimeout(() => {
      this.previewWatchdog = null;
      void this.enqueue(async () => {
        if (this.st.kind !== 'previewArmed') return;
        this.log.warn(`${this.colLabel}: preview dose still armed after 3 min with no fill — auto-clearing (НАБОР watchdog)`);
        await this.previewClearInternal();
      });
    }, Uzsg1PumpActor.PREVIEW_TTL_MS);
    this.previewWatchdog.unref?.();
  }

  private clearPreviewWatchdog(): void {
    if (this.previewWatchdog) clearTimeout(this.previewWatchdog);
    this.previewWatchdog = null;
  }

  /** Preview-arm a dose BY LITRES on the tablo (НАБОР), no fill — the live
   *  «limit yukla» while the operator types. Wire: Sbros then '9'
   *  (Price=000000, Volume=ml). No Pusk. */
  async previewLoadLiters(liters: number): Promise<OpResult> {
    return this.enqueue(async () => {
      if (!this.transport) return { ok: false, error: `column ${this.session.comPort} not connected` };
      if (!(liters > 0)) return { ok: false, error: 'liters must be > 0' };
      const ml = litersToMl(liters);
      if (ml > 999999) return { ok: false, error: 'liters too large (max 999.999 L)' };
      // Refuse over ANY live session, not just filling/on-tablo: a stalled
      // armed dose (erpArmed/paused at 0 L — doseArmed) or an operator keying
      // on the pump's own pult (pultArming) would be silently WIPED by our
      // Sbros below and replaced with the preview — the ordered dose vanishes.
      const s = this.st;
      if (liveStateOf(s) === 'filling' || hasFillOnTablo(s) || fillOf(s) !== null || s.kind === 'pultArming') {
        return { ok: false, error: 'fill in progress' };
      }
      await this.wire.exchange(Command.Sbros);
      const r = await this.wire.exchange(Command.DoPolnogoBaka, '000000', pad(ml, 6));
      if (!r.ok) {
        // The '9' reply was LOST — the pump may still have armed the dose.
        // Best-effort sweep so a ghost НАБОР can't sit on the tablo waiting
        // for a keypad Pusk we'd then track as an unattributed pult fill.
        await this.wire.exchange(Command.Sbros);
        return { ok: false, error: r.error };
      }
      const armed = r.frame.code === StatusCode.GotovnostKPusku;
      if (armed) {
        this.st = { kind: 'previewArmed', liters };
        this.armPreviewWatchdog();
      }
      return { ok: armed, code: r.frame.code };
    });
  }

  /** Not available on this link (`sumDoseSupported` is false). */
  async previewLoadAmount(_amount: number, _pricePerLiter: number): Promise<OpResult> {
    return { ok: false, error: 'the device has no SUM_DOSE capability' };
  }

  /** Clear a preview-armed dose: plain Sbros, NO sale. Refuses if a real fill
   *  sits on the tablo (the proper sbros() records that). */
  async previewClear(): Promise<OpResult> {
    return this.enqueue(() => this.previewClearInternal());
  }

  private async previewClearInternal(): Promise<OpResult> {
    this.clearPreviewWatchdog();
    if (!this.transport) return { ok: false, error: `column ${this.session.comPort} not connected` };
    if (hasFillOnTablo(this.st)) return { ok: false, error: 'fill on tablo' };
    const r = await this.wire.exchange(Command.Sbros);
    if (!r.ok) return { ok: false, error: r.error };
    // code 03 = the previewed dose was just Pusk'd on the keypad and the
    // firmware ignored our Sbros — NOT a clean clear; the poll takes over.
    const ok = r.frame.code !== StatusCode.Pusk;
    if (ok) {
      this.st = { kind: 'idle' };
      this.emitTickIfChanged();
    }
    return { ok, code: r.frame.code };
  }

  // ── Price ──────────────────────────────────────────────────────────────────
  /** Persistently set the pump's per-litre price (cmd '8' + SetPrice magic;
   *  survives Sbros/power-cycle). Value is written RAW into the 6-digit field.
   *  The range check also guarantees we never send Volume=000000 — that would
   *  set the persistent price to 0 (aska02 hard warning). */
  async setPrice(priceValue: number): Promise<SetPriceResult> {
    return this.enqueue(async () => {
      if (!this.transport) return { ok: false, error: `column ${this.session.comPort} not connected` };
      if (!Number.isInteger(priceValue) || priceValue <= 0 || priceValue > 999999) {
        const error = `price value ${priceValue} out of pump range 1..999999`;
        this.log.warn(`set price ${this.session.comPort}: ${error}`);
        return { ok: false, error };
      }
      const r = await this.wire.exchange(Command.Magic, MAGIC_SET_PRICE, pad(priceValue, 6), TIMEOUT_SET_PRICE_MS);
      if (!r.ok) return { ok: false, error: r.error };
      // Success: the pump echoes the new price back in the Price field.
      const echo = parseInt(r.frame.price, 10);
      const ok = echo === priceValue;
      if (ok) {
        this.pumpPricePerLiter = priceValue;
        this.pumpPriceFromWire = true;
        this.pendingWirePrice = null; // echo-verified command outranks any pending observation
      }
      this.log.log(`set price ${this.session.comPort}: echo=${echo} code=${r.frame.code} ${ok ? 'OK' : 'MISMATCH'}`);
      return {
        ok,
        code: r.frame.code,
        codeName: CODE_NAMES[r.frame.code] ?? 'Unknown',
        priceEcho: echo,
      };
    });
  }

  // ── Local buttons (the pult's «111 / 222 / 333») ───────────────────────────
  /** Set the column's local-BUTTON mode over the wire — aska02 6c4b41e
   *  TrkService.setButtonMode, live-verified on COM9 (2026-09-23):
   *    enable  → ВКЛ  (every keypad button works)
   *    disable → ВЫКЛ (keypad buttons off)
   *    block   → БЛОК (only the keypad СБРОС is dead)
   *  Wire, verbatim: Ostanov → Sbros → cmd '8' + mode magic (Volume 000003 — a
   *  don't-care, never 000000) → Test, whose Err[0] reports the latched mode.
   *  The mode only latches from ready/idle, and that Ostanov + Sbros would wipe
   *  whatever sits on the tablo (a keypad fill, an armed dose, a НАБОР preview)
   *  with no sale — so it runs ONLY at clean idle: the FSM must be `idle` AND a
   *  fresh Test must read code 05 right now. Otherwise nothing is written. */
  async setButtonMode(mode: ButtonMode): Promise<ButtonModeResult> {
    return this.enqueue(async () => {
      const fail = (error: NonNullable<ButtonModeResult['error']>, detail?: string): ButtonModeResult => ({
        ok: false,
        mode,
        reported: null,
        error,
        detail,
      });
      try {
        if (!this.transport) return fail('not_connected');
        if (this.st.kind !== 'idle') return fail('not_idle', `state=${this.st.kind}`);
        // Fresh wire check: the last poll can be POLL_MS_IDLE old, and a keypad
        // dose may have been keyed since.
        const t0 = await this.wire.exchange(Command.Test);
        if (!t0.ok) return fail('no_reply', t0.error);
        if (t0.frame.code !== StatusCode.SbrosDozyNet) return fail('not_idle', `code=${t0.frame.code}`);

        // From here every frame waits up to 2 s, as aska02 did — a slow reply
        // must not abort the sequence half-way.
        const os = await this.wire.exchange(Command.Ostanov, '000000', '000000', TIMEOUT_BUTTON_MODE_MS);
        if (!os.ok) return fail('no_reply', os.error);
        const sb = await this.wire.exchange(Command.Sbros, '000000', '000000', TIMEOUT_BUTTON_MODE_MS);
        if (!sb.ok) return fail('no_reply', sb.error);
        // Code 03 = pumping (a Sbros while pumping is ACKed and ignored): never
        // latch a mode over a live dispense.
        if (sb.frame.code === StatusCode.Pusk) return fail('not_idle', 'pumping after Sbros (code 03)');
        const modeMagic =
          mode === 'enable' ? MAGIC_BUTTONS_ENABLE : mode === 'disable' ? MAGIC_BUTTONS_DISABLE : MAGIC_BUTTONS_BLOCK;
        const w = await this.wire.exchange(Command.Magic, modeMagic, pad(3, 6), TIMEOUT_BUTTON_MODE_MS);
        if (!w.ok) return fail('no_reply', w.error);
        const t = await this.wire.exchange(Command.Test, '000000', '000000', TIMEOUT_BUTTON_MODE_MS);
        if (!t.ok) return fail('no_reply', t.error);

        const rx = Buffer.from(t.rx, 'hex');
        const reported = buttonModeOf(rx);
        if (reported) this.btnMode = reported;
        const statusByte = rx[17].toString(16).padStart(2, '0');
        const ok = reported === mode;
        this.log.log(
          `${this.colLabel}: button mode ${mode} → pump reports ${reported ?? 'unknown'} (Err[0]=0x${statusByte})` +
            (ok ? '' : ' — NOT CONFIRMED'),
        );
        return { ok, mode, reported, statusByte };
      } finally {
        this.bumpPoll();
      }
    });
  }

  // ── Diagnostics / counters ─────────────────────────────────────────────────
  async test(): Promise<TestResult> {
    return this.enqueue(async () => {
      const r = await this.wire.exchange(Command.Test);
      if (!r.ok) {
        return { responded: false, error: r.fail === 'no-transport' ? 'not connected' : r.error };
      }
      return { responded: true, code: r.frame.code, codeName: CODE_NAMES[r.frame.code] ?? 'Unknown' };
    });
  }

  /** Counter read — STRUCTURALLY idle-gated (the hard rule: a 902 read
   *  anywhere but clean idle returns garbage and corrupts the whole reconcile
   *  chain). The gate lives on the WIRE, in counters.ts: a code-05 probe
   *  before the reads AND a code-05 re-probe after them (a keypad dose armed
   *  mid-batch folds a constant offset into the registers that the
   *  two-agreeing-reads guard alone cannot catch). Runs as one mailbox job,
   *  so no ERP command interleaves with the batch. */
  async readCounters(): Promise<CountersResult> {
    return this.enqueue(async () => {
      if (!this.transport) {
        return {
          shiftLiters: null,
          lifetimeLiters: null,
          shiftVolumeLiters: null,
          totalCount: null,
          error: `column ${this.session.comPort} not connected`,
        };
      }
      return readCountersIdleGated(this.wire);
    });
  }

  async readCounterRegisters(): Promise<RegisterDumpResult> {
    return this.enqueue(async () => {
      if (!this.transport) return { connected: false, registers: [] };
      return dumpCounterRegisters(this.wire);
    });
  }
}
