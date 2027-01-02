/**
 * DartPumpDriver — one NOZZLE of a Real-Tech / Bluesky dispenser speaking
 * Wayne DART, behind the same IPumpDriver the bus uses for every pump.
 *
 * Several nozzles share one RS-485 port: each is its own driver with its own
 * DART address, and they all talk through the port's single `DartBus`.
 *
 * How the DART pump states map onto what the bus / dashboard expect:
 *
 *   NOT_PROGRAMMED  the pump has no price → we load it (CD5), then it is RESET
 *   RESET           idle ('idle', cleanIdle when the nozzle is hung up)
 *   AUTHORIZED      released, waiting for the nozzle  → 'idle' + doseArmed
 *   FILLING         → 'filling', ticks with the running litres
 *   FILLING_COMPLETED / MAX_REACHED
 *                   figures held on the display → hasFillOnTablo, until the
 *                   ERP «Saqlash va Sbros» (sbros()) sends RESET and the fill
 *                   is emitted as `completed` — the single sale event.
 *
 * Two kinds of fill:
 *   • ERP order   startFill() sends price + allowed nozzle + preset + AUTHORIZE.
 *   • "pult" fill nobody ordered it in the ERP: the attendant just lifted the
 *                 nozzle. With DART_AUTO_AUTHORIZE (default on) the driver
 *                 authorizes it, and when the nozzle is hung up it finalises
 *                 the fill by itself (`pult_initiated` → the bus books it as a
 *                 'trk' sale), so EVERY dispensed litre is recorded even when
 *                 the operator never touches the screen.
 *
 * Money: a sale is litres × the ERP price (the bus derives it). The amount the
 * pump shows is only traced, never booked — so the pump's amount decimals
 * cannot corrupt the books.
 */
import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import type { IPumpDriver, PumpSession } from '../pump-driver.interface';
import type {
  ButtonMode,
  ButtonModeResult,
  CloseShiftResult,
  CompletionReason,
  CountersResult,
  LiveState,
  OpResult,
  PumpCompleted,
  PumpTick,
  RegisterDumpResult,
  SbrosResult,
  SetPriceResult,
  ShiftCounterResetResult,
  TestResult,
} from '../pump-events';
import { CODE_NAMES, StatusCode } from '../status-codes';
import { amountFor, roundLiters } from '../units';
import { DartBus, serialDartLink, type DartEndpoint, type DartLinkFactory } from './dart-bus';
import {
  Dc,
  Cd,
  Dcc,
  MAX_PUMPS,
  PumpStatus,
  STATUS_NAMES,
  cdAllowedNozzles,
  cdCommand,
  cdPresetVolume,
  cdPriceUpdate,
  cdRequestTotals,
  readFillingInfo,
  readNozzlePrice,
  readTotals,
  type Transaction,
} from './dart-codec';

const envInt = (name: string, dflt: number): number => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : dflt;
};
/** Decimal places of the pump's BCD fields: as many as its own display shows. The
 *  Real-Tech controller — the one proven on hardware — counts millilitres (10.000 L),
 *  hence 3; a by-the-book DART pump counts centilitres (10.00 L) and needs both at 2.
 *  Off by one, every order is poured and every fill booked TEN TIMES wrong. The price
 *  is whole so'm on an 8-8-6 so'm display. Overridable per station. */
const VOLUME_DECIMALS = envInt('DART_VOLUME_DECIMALS', 3);
const PRICE_DECIMALS = envInt('DART_PRICE_DECIMALS', 0);
const TOTAL_DECIMALS = envInt('DART_TOTAL_DECIMALS', 3);
const AUTO_AUTHORIZE = String(process.env.DART_AUTO_AUTHORIZE ?? 'on').toLowerCase() !== 'off';

const scale = (decimals: number) => 10 ** decimals;

interface Order {
  /** true = nobody ordered it in the ERP (attendant-started / found running). */
  pult: boolean;
  /** Per-litre price locked for this fill (whole so'm). */
  priceLock: number;
  /** The pump has been seen AUTHORIZED / FILLING for this order. */
  seenActive: boolean;
}

export interface DartDriverDeps {
  linkFactory?: DartLinkFactory;
}

export class DartPumpDriver extends EventEmitter implements IPumpDriver, DartEndpoint {
  private readonly log = new Logger('DartPump');
  readonly pump: number;
  private readonly nozzle: number;
  private readonly linkFactory: DartLinkFactory;

  private bus: DartBus | null = null;
  private opened = false;
  private online = false;
  private timer: NodeJS.Timeout | null = null;

  // ── What the pump last told us ──
  private status: number | null = null;
  private nozzleOut = false;
  /** The pump has told us the nozzle position at least once. Until then
   *  `nozzleOut = false` is only a default, not "hung up". */
  private nozzleSeen = false;
  private lastNozzleAskAt = 0;
  /** When the nozzle position was last told, and when the last fill ended. */
  private nozzleAt = 0;
  private endedAt = 0;
  /** Litres of the current / last fill as the pump reports them. */
  private liters = 0;
  private fillInfoAt = 0;
  /** When the pump last REPORTED its status (even an unchanged one). */
  private statusAt = 0;
  private totals: { counter: number; liters: number; at: number } | null = null;

  // ── Prices (whole so'm per litre) ──
  /** The pump's own price, wire-confirmed (DC3, or an ACKed price update). */
  private priceSom = 0;
  private seedSom = 0;
  private ledgerSom = 0;

  private order: Order | null = null;
  private lastTick: PumpTick | null = null;

  /** Explicit operations and automatic reactions run one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private reactQueued = false;
  private waiters: Array<() => void> = [];
  private lastProgramAt = 0;
  private lastAuthorizeAt = 0;
  private lastFillPollAt = 0;
  private idleAuthorizedSince = 0;

  // ── Telling a status ANSWER from a status the pump reports by itself ──
  /** RETURN_STATUS blocks sent whose answer is still due, and when the last went out. */
  private statusDue = 0;
  private statusAskedAt = 0;
  /** This pump answers RETURN_STATUS with FILLING_COMPLETED in every state
   *  (Real-Tech / Bluesky, hardware 2026-12-28: idle after an ACKed RESET and
   *  released after an AUTHORIZE both answered 05 + the price block). Its real
   *  state is what it reports by itself: 01 after RESET, 02 after AUTHORIZE. */
  private replyStuck = false;
  /** The nozzle has been in its holster while the pump was idle, since the
   *  last release. A lifted nozzle is released on its own only then: a nozzle
   *  still in the customer's hand when an ERP fill is closed (or when this
   *  backend starts) would otherwise be released again at once, without limit. */
  private nozzleRested = false;
  private lastPriceSyncAt = 0;
  /** RETURN_FILLING_INFO blocks whose answer is still due, and the arrival times of
   *  the fill figures nobody asked for (see `pumping`). */
  private fillDue = 0;
  private fillAskedAt = 0;
  private streamAt: number[] = [];
  private lastHaltAt = 0;
  /** May a lifted nozzle be released with no ERP order (the row's terminalFill)? */
  private terminalFill: boolean;
  private lastNeedsOrder = false;
  /** The nozzle was seen out since the pump was last released. */
  private liftedSinceRelease = false;
  /** The pump's fill figure as first read after the release — on a Real-Tech
   *  controller the PREVIOUS fill's litres, which it keeps through RESET and
   *  AUTHORIZE until the new fill starts counting (null: not read yet). */
  private litersAtRelease: number | null = null;
  /** A fill figure different from `litersAtRelease` was read since the release:
   *  the pump is counting (the Real-Tech controller never says "filling" — it
   *  stays "released" and streams its fill figures). */
  private countedSinceRelease = false;
  /** A booked fill still stands on the pump's own display. The Real-Tech controller
   *  keeps its litres through our RESET and does not report the keypad's «Clear», so
   *  they are asked for: 'asked' = not seen standing yet, 'seen' = a 0 now is a «Clear». */
  private displayed: 'asked' | 'seen' | null = null;
  /** This fill's release / flow was seen by this driver (not found standing). */
  private fillSeenLive = false;

  constructor(
    readonly session: PumpSession,
    deps: DartDriverDeps = {},
  ) {
    super();
    this.pump = Number(session.address);
    this.nozzle = Number(session.nozzle) > 0 ? Number(session.nozzle) : 1;
    this.linkFactory = deps.linkFactory ?? serialDartLink;
    this.terminalFill = AUTO_AUTHORIZE && session.terminalFill !== false;
  }

  // ── Read surface ──────────────────────────────────────────────────────────
  get liveState(): LiveState {
    return this.opened && this.status === PumpStatus.FILLING ? 'filling' : 'idle';
  }
  get state(): LiveState {
    return this.liveState;
  }
  private get onDisplay(): boolean {
    return this.status === PumpStatus.FILLING_COMPLETED || this.status === PumpStatus.MAX_REACHED;
  }
  get hasFillOnTablo(): boolean {
    return this.opened && this.onDisplay && this.liters > 0;
  }
  get nozzleHung(): boolean {
    // On the Real-Tech controller a position told before the fill ended is the
    // holster BEFORE the fill (a short one is over between two questions).
    if (this.replyStuck && this.onDisplay && this.nozzleAt <= this.endedAt) return false;
    return this.opened && this.online && this.nozzleSeen && !this.nozzleOut;
  }
  /** The Real-Tech controller is running: released with the nozzle out, it streams
   *  its fill figures unasked, ~11 a second, litres moving or not — and nothing of
   *  the kind with the nozzle out and no release (hardware, 2026-12-29). */
  private get pumping(): boolean {
    const from = Date.now() - 1000;
    return this.replyStuck && this.streamAt.filter((t) => t > from).length >= 3;
  }
  get needsOrder(): boolean {
    return this.opened && this.online && !this.terminalFill && this.status === PumpStatus.RESET && this.nozzleSeen && this.nozzleOut && !this.order;
  }
  get doseArmed(): boolean {
    return this.opened && this.status === PumpStatus.AUTHORIZED && !!this.order && !this.order.pult;
  }
  get isPultFill(): boolean {
    return !!this.order?.pult;
  }
  get pumpPrice(): number {
    return this.priceSom;
  }
  get buttonMode(): ButtonMode | null {
    return null; // DART has no local-button mode
  }
  get buttonModeSupported(): boolean {
    return false;
  }
  get cleanIdle(): boolean {
    return this.opened && this.online && this.status === PumpStatus.RESET && !this.nozzleOut && !this.order;
  }
  get operatorDose(): null {
    return null;
  }
  get sumDoseSupported(): boolean {
    return false; // every order goes out as a litre preset
  }
  get shiftCounterSupported(): boolean {
    return false;
  }
  get fwUpdateSupported(): boolean {
    return false;
  }
  /** For logs / the connection test: the line dialect the port settled on. */
  get dialect(): string {
    return this.bus?.dialectText ?? 'closed';
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  async open(): Promise<void> {
    if (this.opened) return;
    if (!Number.isInteger(this.pump) || this.pump < 1 || this.pump > MAX_PUMPS) {
      throw new Error(`DART address ${this.session.address} is out of range 1..${MAX_PUMPS}`);
    }
    const bus = await DartBus.acquire(this.session.comPort, this.session.baudRate || 9600, this.linkFactory);
    try {
      bus.attach(this);
    } catch (e) {
      await bus.release(this);
      throw e;
    }
    this.bus = bus;
    // First contact: ask for the status; any reply at all proves the address.
    this.statusDue = 1;
    this.statusAskedAt = Date.now();
    void bus.send(this.pump, [cdCommand(Dcc.RETURN_STATUS)]);
    const answered = await this.waitFor(() => this.online, 4000);
    if (!answered) {
      // close() came while we waited and has given our place on the bus back already —
      // a second release would close the line under the other nozzles.
      if (this.bus !== bus) throw new Error(`${this.session.comPort}: DART address ${this.pump} closed while connecting`);
      this.bus = null;
      await bus.release(this);
      throw new Error(
        `${this.session.comPort}: DART address ${this.pump} does not answer — check that the dispenser keypad is set to the Wayne DART protocol with this address, and the A/B wiring`,
      );
    }
    this.opened = true;
    this.timer = setInterval(() => this.scheduleReact(), 500);
    this.timer.unref?.();
    this.log.log(`${this.label}: DART pump answered (line ${bus.dialectText})`);
    this.emit('connected', {});
    await this.waitFor(() => this.status != null, 1500);
    this.emitTickIfChanged();
    this.scheduleReact();
  }

  async close(): Promise<void> {
    if (!this.opened && !this.bus) return;
    await this.teardown();
    this.emit('disconnected', {});
  }

  private async teardown(): Promise<void> {
    this.opened = false;
    this.online = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const bus = this.bus;
    this.bus = null;
    this.notify();
    if (bus) await bus.release(this).catch(() => undefined);
  }

  // ── DartEndpoint ──────────────────────────────────────────────────────────
  onLink(online: boolean, fatal?: string): void {
    this.online = online;
    this.notify();
    if (online || !this.opened) return;
    // The address went silent (dispenser off, cable out) or the port died.
    // Release our place on the bus FIRST: the columns bus opens a fresh driver
    // for this nozzle after `lost`, and it must find the address free.
    void this.teardown().then(() => this.emit('lost', { error: fatal ?? 'the pump stopped answering' }));
  }

  onTransactions(txs: Transaction[]): void {
    const withPrice = txs.some((t) => t.trans === Dc.NOZZLE_PRICE);
    for (const t of txs) {
      if (t.trans === Dc.STATUS && t.data.length >= 1) {
        // The Real-Tech answer to RETURN_STATUS is status + price block in one;
        // a status it reports by itself comes alone.
        const answer = withPrice && this.statusDue > 0 && Date.now() - this.statusAskedAt < 3000;
        if (answer) this.statusDue--;
        this.statusAt = Date.now();
        if (!answer) this.streamAt = []; // a change of state: figures after it count anew
        this.onStatus(t.data[0], answer);
      } else if (t.trans === Dc.FILLING_INFO) {
        const f = readFillingInfo(t);
        if (f) {
          this.liters = f.volumeRaw / scale(VOLUME_DECIMALS);
          this.fillInfoAt = Date.now();
          if (this.fillDue > 0 && this.fillInfoAt - this.fillAskedAt < 3000) this.fillDue--;
          else this.streamAt = [...this.streamAt.slice(-9), this.fillInfoAt];
          if (this.displayed && this.status === PumpStatus.RESET) {
            if (this.liters > 0) this.displayed = 'seen';
            else if (this.displayed === 'seen') {
              this.displayed = null;
              this.log.log(`${this.label}: the last fill was cleared on the pump`);
              this.emit('displayCleared', {});
            }
          }
          if (this.status === PumpStatus.AUTHORIZED) {
            if (this.litersAtRelease == null) this.litersAtRelease = this.liters;
            else if (this.liters !== this.litersAtRelease) this.countedSinceRelease = true;
          }
        }
      } else if (t.trans === Dc.NOZZLE_PRICE) {
        const n = readNozzlePrice(t);
        if (n) {
          this.nozzleOut = n.nozzleOut;
          this.nozzleSeen = true;
          this.nozzleAt = Date.now();
          if (n.nozzleOut && this.status === PumpStatus.AUTHORIZED) this.liftedSinceRelease = true;
          const som = Math.round(n.priceRaw / scale(PRICE_DECIMALS));
          if (som > 0) this.priceSom = som;
        }
      } else if (t.trans === Dc.TOTALS) {
        const tot = readTotals(t);
        if (tot) this.totals = { counter: tot.counter, liters: tot.totalRaw / scale(TOTAL_DECIMALS), at: Date.now() };
      } else if (t.trans === Dc.ALARM && t.data.length >= 1) {
        this.log.warn(`${this.label}: pump alarm code ${t.data[0]}`);
      }
    }
    const idleNow = this.status === PumpStatus.RESET || this.status === PumpStatus.NOT_PROGRAMMED;
    if (!idleNow) this.nozzleRested = false;
    else if (this.nozzleSeen && !this.nozzleOut) this.nozzleRested = true;
    this.emitTickIfChanged();
    this.notify();
    this.scheduleReact();
  }

  /**
   * "Filling completed" that is not a completed fill. Three cases, all seen on
   * the Real-Tech controller (and none possible on a pump that follows the book):
   *  - straight from idle: a pump cannot finish a fill it was never released
   *    for (its answer to RETURN_STATUS, and what it reports after a PRESET);
   *  - the answer to RETURN_STATUS once that answer is known to be stuck at 05;
   *  - while released, with the nozzle never lifted and no litres counted.
   * Taking any of them for a fill RESETs the pump — in a loop when idle, and
   * out of a standing release when not.
   */
  private phantomCompleted(prev: number, answer: boolean): boolean {
    if (prev === PumpStatus.RESET || prev === PumpStatus.NOT_PROGRAMMED) {
      if (answer && !this.replyStuck) {
        this.replyStuck = true;
        this.log.warn(
          `${this.label}: this pump answers RETURN_STATUS with FILLING_COMPLETED while idle — its status answers are ignored, the statuses it reports by itself are used`,
        );
      }
      return true;
    }
    if (this.replyStuck && answer) return true;
    return prev === PumpStatus.AUTHORIZED && !this.liftedSinceRelease && !this.countedSinceRelease;
  }

  private onStatus(next: number, answer = false): void {
    const prev = this.status;
    if (prev === next) return;
    if (next === PumpStatus.FILLING_COMPLETED && prev != null && this.phantomCompleted(prev, answer)) return;
    this.status = next;
    if (next === PumpStatus.FILLING_COMPLETED) this.endedAt = Date.now();
    if (next === PumpStatus.AUTHORIZED) this.liftedSinceRelease = this.nozzleOut;
    this.log.log(`${this.label}: ${prev == null ? '—' : this.statusName(prev)} → ${this.statusName(next)}`);
    // A fresh release starts a fresh fill: the previous fill's litres are history.
    if (next === PumpStatus.AUTHORIZED && prev !== PumpStatus.FILLING) this.liters = 0;
    if (next === PumpStatus.AUTHORIZED) {
      this.displayed = null;
      this.litersAtRelease = null;
      this.countedSinceRelease = false;
    }
    if (next === PumpStatus.AUTHORIZED || next === PumpStatus.FILLING || next === PumpStatus.MAX_REACHED) this.fillSeenLive = true;
    if ((next === PumpStatus.AUTHORIZED || next === PumpStatus.FILLING) && this.order) this.order.seenActive = true;
    if (next !== PumpStatus.AUTHORIZED) this.idleAuthorizedSince = 0;
  }

  // ── Automatic reactions (serialised with the explicit operations) ─────────
  private scheduleReact(): void {
    if (this.reactQueued || !this.opened) return;
    this.reactQueued = true;
    void this.run(async () => {
      this.reactQueued = false;
      if (this.opened && this.online) await this.react();
    }).catch((e) => this.log.warn(`${this.label}: reaction failed: ${e instanceof Error ? e.message : e}`));
  }

  private async react(): Promise<void> {
    const now = Date.now();
    const price = this.ledgerSom || this.seedSom;

    // 0. Online but the status never came (the first request was ACKed by a
    //    controller that could not read it): keep asking.
    if (this.status == null) {
      if (now - this.statusAskedAt > 1000) await this.askStatus();
      return;
    }

    // 1. No price in the pump → load it; the pump then leaves NOT_PROGRAMMED.
    if (this.status === PumpStatus.NOT_PROGRAMMED) {
      if (price > 0 && now - this.lastProgramAt > 3000) {
        this.lastProgramAt = now;
        if (await this.send([this.priceTx(price)])) this.priceSom = price;
        await this.askStatus();
      }
      return;
    }

    // 2. A fill is running that nobody staged (attendant-started, or it was
    //    already running when this backend came up) → it is a pult fill.
    if (this.status === PumpStatus.FILLING) {
      if (!this.order) this.order = { pult: true, priceLock: price, seenActive: true };
      // Keep the live figures moving even if the pump does not volunteer them.
      if (now - this.fillInfoAt > 600 && now - this.lastFillPollAt > 600) {
        this.lastFillPollAt = now;
        await this.askFill();
      }
      return;
    }

    // 3. Nozzle lifted on an idle pump with no ERP order → release it.
    if (this.status === PumpStatus.RESET) {
      // Position not told yet (a book pump volunteers it only when it changes,
      // the Real-Tech's first answer after power-up lacks it) → ask both ways:
      // it comes with the fill info on the former, with the status on the latter.
      if (!this.nozzleSeen && now - this.lastNozzleAskAt > 1000) {
        this.lastNozzleAskAt = now;
        await this.askStatus();
        await this.askFill();
        await this.waitFor(() => this.nozzleSeen, 800);
        if (this.status !== PumpStatus.RESET) return;
      }
      if (this.pumping) {
        this.adoptRunning();
        return;
      }
      // The Real-Tech controller does not report a lifted nozzle by itself:
      // the position is in its status answer only (hardware, 2026-12-28).
      if (this.replyStuck && now - this.statusAskedAt > 1000) {
        await this.statusAnswer(800);
        if (this.status !== PumpStatus.RESET) return;
      }
      if (this.displayed && now - this.lastFillPollAt > 3000) {
        this.lastFillPollAt = now;
        await this.askFill();
        if (this.status !== PumpStatus.RESET) return;
      }
      if (this.order?.seenActive && !this.order.pult) {
        // The ERP order was cleared on the pump itself with nothing dispensed.
        this.order = null;
        this.emit('orderVoid', {});
        this.emitTickIfChanged();
      } else if (this.order?.pult && !this.nozzleOut) {
        this.order = null;
      }
      // The ERP price is the price: a pump that holds another one (after a
      // power cut, a keypad change, a price set while it was off line) gets it
      // back as soon as it stands idle with the nozzle hung up.
      if (!this.order && !this.nozzleOut && price > 0 && this.priceSom > 0 && this.priceSom !== price && now - this.lastPriceSyncAt > 10000) {
        this.lastPriceSyncAt = now;
        this.log.warn(`${this.label}: the pump holds ${this.priceSom} so'm/L, the ERP price is ${price} — sending the ERP price`);
        if (await this.send([this.priceTx(price)])) {
          // An ACK is not "taken" on a Real-Tech controller: its next status answer says.
          if (this.replyStuck) await this.statusAnswer(1500);
          else this.priceSom = price;
        }
        return;
      }
      if (this.terminalFill && !this.order && this.nozzleOut && this.nozzleRested && price > 0 && now - this.lastAuthorizeAt > 2000) {
        this.lastAuthorizeAt = now;
        // Release on an answer given NOW: the nozzle may be back already, and
        // the first status answer after a connect is also what tells a
        // Real-Tech controller apart (its order must go out block by block —
        // 2026-12-28: released half a second after the connect, as one block,
        // the pump took the price and never released).
        const fresh = await this.statusAnswer(1500);
        if (!fresh || this.status !== PumpStatus.RESET || !this.nozzleOut) return;
        const ok = await this.sendOrder([this.priceTx(price), cdAllowedNozzles([this.nozzle]), cdCommand(Dcc.AUTHORIZE)]);
        // An ACK is not a release (this controller ACKs what it then ignores):
        // the pump is released when it SAYS so.
        const released =
          ok &&
          (await this.waitFor(
            () => this.status === PumpStatus.AUTHORIZED || this.status === PumpStatus.FILLING,
            this.replyStuck ? 7000 : 2500,
          ));
        if (released) {
          this.order = { pult: true, priceLock: price, seenActive: true };
          this.priceSom = price;
          this.log.log(`${this.label}: nozzle lifted with no ERP order — released (auto-authorize) @ ${price} so'm/L`);
        } else {
          this.log.warn(`${this.label}: nozzle lifted with no ERP order — the pump did not take the release (still ${this.statusName(this.status)})`);
        }
      }
      return;
    }

    // 4a. Released: watch the litres. A pump that counts without having said
    //     "filling" is filling all the same.
    if (this.status === PumpStatus.AUTHORIZED) {
      if (now - this.lastFillPollAt > 1000) {
        this.lastFillPollAt = now;
        await this.askFill();
        if (this.status === PumpStatus.AUTHORIZED && this.countedSinceRelease && this.liters > 0) this.onStatus(PumpStatus.FILLING);
        // The Real-Tech controller tells the nozzle position only in its
        // status answer — ask, or a hung-up nozzle is never noticed.
        else if (this.replyStuck) await this.askStatus();
        if (this.status !== PumpStatus.AUTHORIZED) return;
      }
    }

    // 4. A pult release whose nozzle went back without a drop → take it back.
    //    A release nobody here is waiting for (it landed after its order was
    //    given up, or was made on the pump) is a pult release too.
    if (this.status === PumpStatus.AUTHORIZED && !this.order) this.order = { pult: true, priceLock: price, seenActive: true };
    if (this.status === PumpStatus.AUTHORIZED && this.order?.pult && !this.terminalFill) {
      // Locked, and a release nobody ordered stands (given just before the lock,
      // or landed late): take it back whatever the nozzle does — but never over a
      // fill that has begun, so only once the litres at release are known and a
      // reading taken NOW shows them unmoved.
      if (this.litersAtRelease == null) return;
      if (this.pumping) {
        if (now - this.lastHaltAt < 5000) return;
        this.lastHaltAt = now;
        if (!(await this.halt())) this.log.error(`${this.label}: running without an ERP order (terminal fills are off) and does not obey STOP — hang up the nozzle`);
        return; // what it dispensed, if anything, is finalised below at the next pass
      }
      const fresh = await this.refresh();
      if (this.status !== PumpStatus.AUTHORIZED) return;
      if (this.countedSinceRelease && this.liters > 0) this.onStatus(PumpStatus.FILLING);
      else if (fresh.status && fresh.fill && (await this.resetPump())) {
        this.order = null;
        this.log.log(`${this.label}: terminal fills are off — a release without an ERP order was taken back`);
        this.emitTickIfChanged();
      }
      return;
    }
    if (this.status === PumpStatus.AUTHORIZED && this.order?.pult) {
      if (this.nozzleOut) this.idleAuthorizedSince = 0;
      else if (!this.idleAuthorizedSince) this.idleAuthorizedSince = now;
      else if (now - this.idleAuthorizedSince > 3000) {
        this.idleAuthorizedSince = 0;
        // RESET wipes the pump's figures, so only on a status read just now.
        const fresh = await this.refresh();
        if (fresh.status && this.status === PumpStatus.AUTHORIZED && !this.nozzleOut) {
          await this.send([cdCommand(Dcc.RESET)]);
          this.order = null;
        }
      }
      return;
    }

    // 5. The fill ended and its figures stand on the display.
    if (this.status === PumpStatus.FILLING_COMPLETED || (this.status === PumpStatus.MAX_REACHED && !this.nozzleOut)) {
      if (!this.order) this.order = { pult: true, priceLock: price, seenActive: true };
      if (this.order.pult) {
        // Nobody will press «Saqlash va Sbros» for a fill the ERP never ordered:
        // finalise it here, so the pump is free and the sale is booked.
        await this.finishFill('pult_initiated');
      } else if (this.liters > 0) {
        // An ERP fill waits here to be saved — by itself once the nozzle is hung up
        // (`nozzleHung`), and the Real-Tech controller tells that only when asked.
        if (this.replyStuck && !this.nozzleHung && now - this.statusAskedAt > 1000) await this.askStatus();
      } else if (this.status === PumpStatus.FILLING_COMPLETED) {
        // ERP order, nozzle lifted and hung up without dispensing: nothing to
        // sell — clear the pump and void the order. "Nothing dispensed" must be
        // the pump's answer to a question asked NOW: the status block can reach
        // us before the litres do, and a RESET would wipe an unrecorded fill.
        const fresh = await this.refresh();
        if (fresh.status && fresh.fill && this.liters <= 0 && this.status === PumpStatus.FILLING_COMPLETED) {
          if (await this.resetPump()) {
            this.order = null;
            this.emit('orderVoid', {});
            this.emitTickIfChanged();
          }
        }
      }
    }
  }

  // ── Fill control ──────────────────────────────────────────────────────────
  startFill(opts: {
    liters?: number;
    amount?: number;
    pricePerLiter: number;
    safetyCapLiters?: number;
    sumDose?: boolean;
  }): Promise<void> {
    return this.run(async () => {
      if (!this.opened || !this.online) throw new Error(`Column ${this.session.comPort} not connected`);
      if (opts.amount && opts.liters) throw new Error('Specify only one target');
      // Decide on what the pump says NOW — an order may reset a standing
      // release below, and a RESET on a stale picture would wipe a fill.
      await this.refresh();
      if (this.status === PumpStatus.FILLING) throw new Error('Already filling');
      if (this.hasFillOnTablo) throw new Error('Tabloda quyilgan doza bor — «Saqlash va Sbros» qiling');

      const ppl = Math.round(opts.pricePerLiter) || 0;
      const priceLock = ppl > 0 ? ppl : this.ledgerSom || this.priceSom || this.seedSom;
      if (!(priceLock > 0)) throw new Error('Narx (1 L) sozlanmagan');
      // The pump presets in its own volume resolution; never round a sum UP into
      // more fuel than was paid for.
      const step = scale(VOLUME_DECIMALS);
      const liters =
        opts.liters != null
          ? Math.floor(opts.liters * step + 1e-6) / step
          : opts.amount
            ? Math.floor((opts.amount / priceLock) * step) / step
            : opts.safetyCapLiters;
      if (liters != null && !(liters > 0)) throw new Error('liters must be > 0');

      // The pump must be idle to take an order: load the price into a pump
      // that has none, and take back a release that is still standing.
      if (this.status === PumpStatus.NOT_PROGRAMMED) {
        await this.send([this.priceTx(priceLock)]);
        await this.askStatus();
        await this.waitFor(() => this.status === PumpStatus.RESET, 2000);
      } else if (this.status === PumpStatus.AUTHORIZED || this.onDisplay) {
        if (!(await this.resetPump())) throw new Error(`Kolonka band (holat ${this.statusName(this.status)}) — avval «Sbros» qiling`);
      }

      const txs: Transaction[] = [this.priceTx(priceLock), cdAllowedNozzles([this.nozzle])];
      if (liters != null) txs.push(cdPresetVolume(Math.round(liters * step)));
      txs.push(cdCommand(Dcc.AUTHORIZE));
      this.order = { pult: false, priceLock, seenActive: false };
      this.liters = 0;
      if (!(await this.sendOrder(txs))) {
        this.order = null;
        throw new Error('Kolonka buyruqni qabul qilmadi (aloqa yo‘q)');
      }
      this.priceSom = priceLock;
      await this.askStatus();
      const released = await this.waitFor(
        () => this.status === PumpStatus.AUTHORIZED || this.status === PumpStatus.FILLING,
        this.replyStuck ? 7000 : 2500, // the Real-Tech controller reports a release up to ~3.5 s late
      );
      if (!released) {
        // The release may still land (seen 3.3 s after the command): take it
        // back now; one that lands later still is adopted as a pult release.
        await this.send([cdCommand(Dcc.RESET)]);
        this.order = null;
        throw new Error(`Kolonka ruxsatni qabul qilmadi (holat ${this.statusName(this.status)})`);
      }
      this.log.log(
        `${this.label}: released — ${liters != null ? `preset ${liters} L` : 'no preset'} @ ${priceLock} so'm/L, waiting for the nozzle`,
      );
      this.emitTickIfChanged();
    });
  }

  /** «To'xtatish»: stop a running fill (it stays on the display for Sbros), or
   *  take back a release whose fill has not begun — otherwise lifting the nozzle
   *  after Stop would still pump (2026-12-29). Throws when the pump did not obey:
   *  the operator must never read "stopped" off a pump that is still released. */
  stop(_reason = 'manual_stop'): Promise<void> {
    return this.run(async () => {
      if (this.status !== PumpStatus.FILLING && this.status !== PumpStatus.AUTHORIZED) return; // nothing to stop
      // Decided on answers given NOW: the fill may have just begun or ended, and
      // a RESET would wipe it.
      const fresh = await this.refresh();
      if (this.status === PumpStatus.AUTHORIZED && this.countedSinceRelease && this.liters > 0) this.onStatus(PumpStatus.FILLING);
      if (this.status === PumpStatus.FILLING || this.pumping) {
        const halted = await this.halt();
        this.emitTickIfChanged();
        if (!halted) throw new Error('kolonka to‘xtash buyrug‘ini bajarmadi — pistoletni joyiga iling');
        if (this.liters > 0) return; // stays on the display for «Saqlash va Sbros»
      } else if (this.status === PumpStatus.AUTHORIZED && (!fresh.status || !fresh.fill)) {
        throw new Error('kolonka holatini bildirmadi');
      }
      // Nothing dispensed: take the release back.
      if (this.status !== PumpStatus.AUTHORIZED && !this.onDisplay) return;
      if (this.onDisplay && this.liters > 0) return; // it ended by itself meanwhile
      if (!(await this.resetPump())) throw new Error('kolonka ruxsatni bekor qilmadi — pistoletni joyiga iling');
      this.order = null;
      this.log.log(`${this.label}: stopped before the fill began — release taken back`);
      this.emitTickIfChanged();
    });
  }

  async resume(): Promise<void> {
    if (!this.opened || !this.online) throw new Error(`Column ${this.session.comPort} not connected`);
    // A released pump simply keeps waiting for the nozzle; a running one runs.
    if (this.status === PumpStatus.FILLING || this.status === PumpStatus.AUTHORIZED) return;
    // DART cannot restart a stopped fill: the stop completes it.
    if (this.onDisplay) throw new Error('Quyish yakunlangan — «Saqlash va Sbros» qiling');
    throw new Error('Tabloda davom ettiriladigan quyish yo‘q');
  }

  /** «Saqlash va Sbros»: stop a running pump, take the final litres, send
   *  RESET, and emit `completed` (tick first) once the pump is idle again. */
  sbros(): Promise<SbrosResult> {
    return this.run(async () => {
      if (!this.opened || !this.online) {
        return { ok: false, error: `column ${this.session.comPort} not connected`, hadFill: false };
      }
      // Everything below is decided on a status read NOW. Our picture can lag
      // the pump by a poll cycle; a Sbros that took "released, nothing
      // dispensed" from a stale picture would RESET a finished fill away.
      if (!(await this.refresh()).status) {
        return { ok: false, error: 'the pump did not report its status', hadFill: false };
      }
      const recovered = this.status === PumpStatus.FILLING || this.pumping;
      if (recovered) {
        if (!(await this.halt())) return { ok: false, error: 'the pump did not stop', hadFill: false, recovered };
      }
      if (this.onDisplay) {
        const reason: CompletionReason = this.order?.pult ? 'pult_initiated' : 'target';
        const r = await this.finishFill(reason);
        return { ...r, recovered };
      }
      // Nothing dispensed: clear a standing release, if any.
      if (this.status === PumpStatus.AUTHORIZED && !(await this.resetPump())) {
        // It may have started pumping in that very moment — then there IS a
        // fill, and it stays on the pump for the next Sbros.
        return { ok: false, error: `the pump stayed ${this.statusName(this.status)}`, hadFill: false, recovered };
      }
      this.order = null;
      this.emitTickIfChanged();
      return { ok: true, code: StatusCode.SbrosDozyNet, hadFill: false, recovered };
    });
  }

  async closeShift(_opts?: { resetShiftCounter?: boolean }): Promise<CloseShiftResult> {
    if (!this.opened) return { ok: false, error: `column ${this.session.comPort} not connected` };
    const sbros = await this.sbros();
    return { ok: sbros.ok, sbros };
  }

  async resetShiftCounter(): Promise<ShiftCounterResetResult> {
    return { ok: false, litersBefore: null, reason: null, error: 'unsupported' };
  }

  /** Read the final figures, RESET the pump, then emit the fill. A failed
   *  RESET keeps the fill on the display and emits nothing (no sale). */
  private async finishFill(reason: CompletionReason): Promise<SbrosResult> {
    const before = Date.now();
    if (await this.askFill()) {
      await this.waitFor(() => this.fillInfoAt >= before, 1000);
    }
    const liters = roundLiters(this.liters);
    const priceLock = this.order?.priceLock || this.ledgerSom || this.priceSom || this.seedSom;
    if (!(await this.resetPump())) {
      return {
        ok: false,
        error: `the pump stayed ${this.statusName(this.status)} — hang up the nozzle and try again`,
        hadFill: false,
      };
    }
    let done: PumpCompleted | null =
      liters > 0 ? { liters, amount: amountFor(liters, priceLock), reason, ...(this.fillSeenLive ? {} : { foundAtConnect: true }) } : null;
    if (done && !this.fillSeenLive && this.replyStuck) {
      // Figures this driver never saw being dispensed, on a controller that
      // says "completed" in every state and keeps its last fill on show for
      // good: there is no telling a fill made while we were away from one
      // booked a week ago. Booking it on the 902 guard alone double-booked two
      // fills on hardware (2026-12-28, when the totalizer scale was corrected
      // between two starts). Litres dispensed while the backend was away are
      // recovered by the bus's lifetime-counter reconcile, which needs no
      // "completed" from here.
      this.log.log(`${this.label}: ${liters} L standing on the pump from before this connection — not reported as a fill (the lifetime counter covers anything dispensed while away)`);
      done = null;
    }
    this.fillSeenLive = false;
    this.order = null;
    this.liters = 0;
    this.log.log(`${this.label}: RESET ok` + (done ? ` — fill complete ${done.liters} L (${reason})` : ''));
    this.emitTickIfChanged(); // tick lands before completed (bus ordering)
    if (done && this.replyStuck) this.displayed = 'asked';
    if (done) this.emit('completed', done);
    return { ok: true, code: StatusCode.SbrosDozyNet, hadFill: !!done };
  }

  /** Ask the pump for its status and its fill figures and wait for the answers
   *  (each flag says whether that answer actually arrived). Called before any
   *  step that could destroy an unrecorded fill. */
  private async refresh(): Promise<{ status: boolean; fill: boolean }> {
    const before = Date.now();
    await this.askStatus();
    const status = await this.waitFor(() => this.statusAt >= before, 1500);
    await this.askFill();
    const fill = await this.waitFor(() => this.fillInfoAt >= before, 1000);
    this.emitTickIfChanged();
    return { status, fill };
  }

  /**
   * Send the transactions of one order. A pump that follows the book takes
   * them as one block. The Real-Tech controller carries out only the start of a
   * block of several (hardware, 2026-12-28: price + preset + authorize in one
   * block → the price changed, the pump was never released; nozzles + price →
   * the price did not change), so it gets one transaction per block — and
   * time: commands 70 ms apart were reported done 0.6–3.3 s late, 2 s apart
   * within 100 ms. After a PRESET it reports a status; that is the cue.
   */
  private async sendOrder(txs: Transaction[]): Promise<boolean> {
    if (!this.replyStuck) return this.send(txs);
    for (let i = 0; i < txs.length; i++) {
      const before = Date.now();
      if (!(await this.send([txs[i]]))) return false;
      if (i === txs.length - 1) break;
      const preset = txs[i].trans === Cd.PRESET_VOLUME || txs[i].trans === Cd.PRESET_AMOUNT;
      if (preset) await this.waitFor(() => this.statusAt >= before, 2000);
      else await this.waitFor(() => false, 300);
    }
    return true;
  }

  /** RETURN_FILLING_INFO, counted — so its answer can be told from the stream of a
   *  running pump (see `pumping`). */
  private askFill(): Promise<boolean> {
    const now = Date.now();
    this.fillDue = now - this.fillAskedAt > 3000 ? 1 : Math.min(2, this.fillDue + 1);
    this.fillAskedAt = now;
    return this.send([cdCommand(Dcc.RETURN_FILLING_INFO)]);
  }

  /** RETURN_STATUS, counted — so its answer can be told from a status the pump
   *  reports by itself (see `replyStuck`). */
  private askStatus(): Promise<boolean> {
    const now = Date.now();
    if (now - this.statusAskedAt > 3000) this.statusDue = 0;
    this.statusDue++;
    this.statusAskedAt = now;
    return this.send([cdCommand(Dcc.RETURN_STATUS)]);
  }

  /** RETURN_STATUS and its answer: true once a status block arrived AFTER the
   *  request was ACKed (a status the pump reported on its own just before —
   *  the 01 that follows a RESET — is not the answer). */
  private async statusAnswer(timeoutMs: number): Promise<boolean> {
    if (!(await this.askStatus())) return false;
    const acked = Date.now();
    return this.waitFor(() => this.statusAt >= acked, timeoutMs);
  }

  private async resetPump(): Promise<boolean> {
    const idle = () => this.status === PumpStatus.RESET || this.status === PumpStatus.NOT_PROGRAMMED;
    if (this.pumping) return false;
    for (let i = 0; i < 2 && !idle(); i++) {
      await this.send([cdCommand(Dcc.RESET)]);
      // Wait for the ANSWER too, not only for "idle": the first answer after a
      // RESET is what tells a Real-Tech controller apart (`replyStuck`), and
      // the callers decide on that.
      await this.statusAnswer(1500);
      await this.waitFor(idle, 500);
    }
    // The Real-Tech controller reports "RESET" to a RESET sent while it runs —
    // and runs on (hardware, 2026-12-29: an ERP Stop with the nozzle out). Idle
    // is believed only once its stream of fill figures stays silent.
    if (idle() && this.replyStuck && this.nozzleOut) {
      this.streamAt = [];
      await this.waitFor(() => this.pumping, 700);
      if (this.pumping) {
        this.adoptRunning();
        return false;
      }
    }
    return idle();
  }

  /** The pump runs although our picture says idle: follow it as a release, so its
   *  litres are watched and booked and a Stop goes out as a STOP. */
  private adoptRunning(): void {
    this.log.warn(`${this.label}: reported idle but is running — followed as a running release`);
    this.onStatus(PumpStatus.AUTHORIZED);
    this.liftedSinceRelease = true;
    this.emitTickIfChanged();
    this.scheduleReact();
  }

  /** STOP a running pump and wait until it really stands still. True = it does;
   *  the fill is then FILLING_COMPLETED (its litres may be 0). */
  private async halt(): Promise<boolean> {
    const live = () => this.status === PumpStatus.FILLING || this.status === PumpStatus.AUTHORIZED;
    for (let i = 0; i < 2; i++) {
      await this.send([cdCommand(Dcc.STOP)]);
      for (const until = Date.now() + 2500; Date.now() < until; ) {
        await this.waitFor(() => !live(), 250);
        if (!live()) return true;
        // Silent without having said "completed": it stands still all the same.
        if (this.replyStuck && !this.pumping) {
          await this.refresh(); // the final litres
          if (this.pumping) continue;
          if (live()) this.onStatus(PumpStatus.FILLING_COMPLETED);
          if (!live()) return true;
          // (a completed never lifted / counted is a phantom — nothing ran)
          return true;
        }
      }
    }
    return false;
  }

  // ── Dose preview (the pump has none) ──────────────────────────────────────
  // UZSG-1 shows a typed dose on the pump before the fill starts; DART has no
  // such thing — the preset travels with the authorize. Reported as done so
  // the fill dialog works unchanged; nothing goes on the wire.
  async previewLoadLiters(_liters: number): Promise<OpResult> {
    return this.opened ? { ok: true, code: StatusCode.SbrosDozyNet } : { ok: false, error: 'not connected' };
  }
  async previewLoadAmount(_amount: number, _pricePerLiter: number): Promise<OpResult> {
    return { ok: false, error: 'the device has no SUM_DOSE capability' };
  }
  async previewClear(): Promise<OpResult> {
    return this.opened ? { ok: true, code: StatusCode.SbrosDozyNet } : { ok: false, error: 'not connected' };
  }

  // ── Price ─────────────────────────────────────────────────────────────────
  setPrice(priceValue: number): Promise<SetPriceResult> {
    return this.run(async () => {
      if (!this.opened || !this.online) return { ok: false, error: `column ${this.session.comPort} not connected` };
      if (!Number.isInteger(priceValue) || priceValue <= 0 || priceValue * scale(PRICE_DECIMALS) > 999999) {
        return { ok: false, error: `price value ${priceValue} out of pump range` };
      }
      if (this.status === PumpStatus.FILLING || this.onDisplay) {
        return { ok: false, error: `fill in progress (${this.statusName(this.status)})` };
      }
      if (!(await this.send([this.priceTx(priceValue)]))) return { ok: false, error: 'the pump did not accept the price' };
      this.priceSom = priceValue;
      const code = this.code();
      return { ok: true, code, codeName: CODE_NAMES[code], priceEcho: priceValue };
    });
  }

  seedPricePerLiter(somPerLiter: number): void {
    const v = Math.round(somPerLiter);
    if (v > 0 && this.seedSom === 0) this.seedSom = v;
    this.scheduleReact(); // a pump waiting for its first price can have it now
  }

  setLedgerPricePerLiter(somPerLiter: number): void {
    const v = Math.round(somPerLiter);
    if (v > 0) this.ledgerSom = v;
    this.scheduleReact();
  }

  /** The row's «Terminaldan quyishga ruxsat», changed on a live column. A running
   *  fill is left to finish and is booked as always. */
  setTerminalFill(allowed: boolean): void {
    const next = AUTO_AUTHORIZE && allowed;
    if (next === this.terminalFill) return;
    this.terminalFill = next;
    // Unlocking must not release a nozzle that is in someone's hand right now:
    // it has to be hung up and lifted again.
    if (next && this.nozzleOut) this.nozzleRested = false;
    this.log.log(`${this.label}: fills without an ERP order are ${next ? 'allowed' : 'OFF'}`);
    this.emitTickIfChanged();
    this.scheduleReact();
  }

  private priceTx(som: number): Transaction {
    // CD5 carries one price per nozzle, nozzle 1 first; this nozzle is the last.
    return cdPriceUpdate(Array(this.nozzle).fill(Math.round(som * scale(PRICE_DECIMALS))));
  }

  // ── Local buttons — not a DART concept ────────────────────────────────────
  async setButtonMode(mode: ButtonMode): Promise<ButtonModeResult> {
    return { ok: false, mode, reported: null, error: 'unsupported' };
  }

  // ── Diagnostics / counters ────────────────────────────────────────────────
  async test(): Promise<TestResult> {
    if (!this.opened || !this.online) return { responded: false, error: 'not connected' };
    const code = this.code();
    return { responded: true, code, codeName: CODE_NAMES[code] };
  }

  /** The nozzle's volume totalizer (CD101 → DC101). Not valid while pumping. */
  readCounters(_opts?: { shiftCounter?: boolean }): Promise<CountersResult> {
    return this.run(async () => {
      const empty = { shiftLiters: null, lifetimeLiters: null, shiftVolumeLiters: null, totalCount: null };
      if (!this.opened || !this.online) return { ...empty, error: `column ${this.session.comPort} not connected` };
      if (this.status === PumpStatus.FILLING) return { ...empty, error: 'not idle (filling)' };
      const before = Date.now();
      if (!(await this.send([cdRequestTotals(this.nozzle)]))) return { ...empty, error: 'the pump did not accept the totals request' };
      const got = await this.waitFor(() => !!this.totals && this.totals.at >= before, 1500);
      if (!got || !this.totals) return { ...empty, error: 'no totals reply' };
      const l = Math.round(this.totals.liters * 1000) / 1000; // the Real-Tech totalizer counts millilitres
      return { shiftLiters: l, lifetimeLiters: Math.floor(l), shiftVolumeLiters: null, totalCount: null };
    });
  }

  async readCounterRegisters(): Promise<RegisterDumpResult> {
    return { connected: this.opened && this.online, registers: [] };
  }

  // ── Internals ─────────────────────────────────────────────────────────────
  private get label(): string {
    const where = `${this.session.comPort} addr ${this.pump}`;
    return this.session.columnNumber != null ? `column ${this.session.columnNumber} (${where})` : `column ${where}`;
  }

  private statusName(s: number | null): string {
    return s == null ? 'unknown' : (STATUS_NAMES[s] ?? `0x${s.toString(16)}`);
  }

  /** The UZSG-style reply code the bus understands for the current state. */
  private code(): string {
    if (this.status === PumpStatus.FILLING) return StatusCode.Pusk;
    if (this.onDisplay) return StatusCode.Ostanov;
    if (this.status === PumpStatus.AUTHORIZED) return StatusCode.GotovnostKPusku;
    return StatusCode.SbrosDozyNet;
  }

  private send(txs: Transaction[]): Promise<boolean> {
    return this.bus ? this.bus.send(this.pump, txs) : Promise.resolve(false);
  }

  /** Run `fn` after everything queued before it (one wire conversation at a
   *  time per nozzle: an order, a Sbros and a reaction never interleave). */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private notify(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  /** Resolve true as soon as `pred` holds, false after `timeoutMs`. Re-checked
   *  on every block from the pump and every link change. */
  private waitFor(pred: () => boolean, timeoutMs: number): Promise<boolean> {
    if (pred()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const deadline = setTimeout(() => finish(false), timeoutMs);
      const check = () => {
        if (pred()) finish(true);
        else this.waiters.push(check);
      };
      const finish = (ok: boolean) => {
        clearTimeout(deadline);
        const i = this.waiters.indexOf(check);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(ok);
      };
      this.waiters.push(check);
    });
  }

  private emitTickIfChanged(): void {
    if (!this.opened) return;
    if (this.needsOrder !== this.lastNeedsOrder) {
      this.lastNeedsOrder = this.needsOrder;
      this.emit('needsOrder', { on: this.lastNeedsOrder });
    }
    const showing = this.status === PumpStatus.FILLING || this.onDisplay;
    const liters = showing ? roundLiters(this.liters) : 0;
    const price = this.order?.priceLock || this.ledgerSom || this.priceSom || this.seedSom;
    const tick: PumpTick = { liters, amount: amountFor(liters, price), state: this.liveState };
    const l = this.lastTick;
    if (l && l.liters === tick.liters && l.amount === tick.amount && l.state === tick.state) return;
    this.lastTick = tick;
    this.emit('tick', tick);
  }
}
