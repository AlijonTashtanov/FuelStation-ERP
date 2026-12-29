import { Logger } from '@nestjs/common';
import { TrkDriver } from '../src/modules/columns/serial/driver.interface';
import {
  Command,
  MAGIC_READ_DISPENSE_COUNT,
  MAGIC_READ_LIFETIME_VOLUME,
  MAGIC_READ_PRICE,
  MAGIC_READ_SHIFT_VOLUME,
  MAGIC_SET_PRICE,
  StatusCode,
  decode,
  encode,
  pad,
  type TrkFrame,
} from '../src/modules/columns/protocol/uzsg1';

export interface SimulatorSerialOptions {
  /** Bare column id — for logging only. */
  columnId: string;
  /** Synthetic port label (e.g. "SIM1"), for logging/parity with real ports. */
  path: string;
  /** Seed for the 902 (lifetime) counter, in litres. Taken from the column's
   *  stored baseline so the counter stays MONOTONIC across backend restarts —
   *  resetting to 0 would look like a board swap to the anti-tamper check
   *  (checkDeviceIntegrity) and block fills on the demo tenant. */
  initialLifetimeL?: number;
  /** Fill speed in litres/second (how fast the virtual pump dispenses). */
  litersPerSecond?: number;
  /** Safety cap (L) for a "free" (no-preset) fill so it eventually auto-stops. */
  freeCapLiters?: number;
  /** Unused for the simulator (the virtual port never dies) — kept for TrkDriver
   *  factory parity with the real/remote transports. */
  onClose?: (err?: Error) => void;
}

/**
 * A fully in-memory {@link TrkDriver} that speaks the UZSG-1 wire protocol like a
 * real dispenser, but with NO serial port and NO station agent. Used by the
 * `demo` (simulated) tenant so the whole fill flow — dose/limit enforcement,
 * live ticks, completion, sale recording and 902 reconcile — runs end-to-end
 * against a virtual pump.
 *
 * Faithful by design: it fakes only the WIRE. The `Uzsg1Driver` protocol state
 * machine and `ColumnsBusService` business logic above it are byte-for-byte the
 * same as for a real column, so a demo behaves exactly like production.
 *
 * Behaviour mirrors the firmware:
 *   Sbros → Doza(price, dose) → Pusk → [Test polls show volume rising] →
 *   auto-stop at the dose (limit liter) → Sbros (records the sale).
 */
export class SimulatorSerialDriver implements TrkDriver {
  private readonly log = new Logger('SimulatorSerialDriver');

  /** Current pump status code (UZSG-1). '05' = clean idle (Sbros done, no dose). */
  private code: string = StatusCode.SbrosDozyNet;
  /** Armed dose in millilitres (0 = no preset → "free"/full-tank fill). */
  private dozeMl = 0;
  /** Per-litre price in whole so'm (echoed on idle polls; set by Doza/SetPrice). */
  private priceSom = 0;
  /** Wall-clock ms when the current Pusk started; null when not pumping. */
  private fillStartMs: number | null = null;
  /** Frozen live volume (ml) after an Ostanov stop; null while actively pumping. */
  private frozenMl: number | null = null;
  /** Committed lifetime volume (ml) — the 902 counter, baked in at each Sbros. */
  private committedLifetimeMl: number;
  /** Number of completed (Sbros'd) fills — surfaced as the dispense count. */
  private dispenseCount = 0;
  private open_ = false;

  /** ml dispensed per millisecond of pumping. */
  private readonly ratePerMs: number;
  private readonly freeCapMl: number;

  constructor(private readonly opts: SimulatorSerialOptions) {
    this.committedLifetimeMl = Math.round((opts.initialLifetimeL ?? 0) * 1000);
    const lps = opts.litersPerSecond && opts.litersPerSecond > 0 ? opts.litersPerSecond : 3;
    this.ratePerMs = lps; // L/s == ml/ms
    this.freeCapMl = Math.round((opts.freeCapLiters ?? 200) * 1000);
  }

  async open(): Promise<void> {
    this.open_ = true;
    this.log.debug(`simulator opened for column ${this.opts.columnId} (${this.opts.path})`);
  }

  async close(): Promise<void> {
    this.open_ = false;
  }

  /** Live dispensed millilitres for the current fill (capped at the dose, or at
   *  the free-fill safety cap when there's no preset). */
  private liveMl(): number {
    if (this.fillStartMs == null) return this.frozenMl ?? 0;
    if (this.frozenMl != null) return this.frozenMl;
    const elapsed = Date.now() - this.fillStartMs;
    let ml = Math.round(this.ratePerMs * elapsed);
    const cap = this.dozeMl > 0 ? this.dozeMl : this.freeCapMl;
    if (ml >= cap) ml = cap;
    return ml;
  }

  /** Resolve the pump's status code + live volume for a status poll, applying
   *  the firmware auto-stop: once the dose (or free-fill cap) is reached the
   *  pump sits in Ostanov (code 04) until a Sbros clears it. */
  private currentStatus(): { code: string; ml: number } {
    if (this.code === StatusCode.SbrosDozyNet) return { code: StatusCode.SbrosDozyNet, ml: 0 };
    const ml = this.liveMl();
    if (this.fillStartMs != null && this.frozenMl == null) {
      const cap = this.dozeMl > 0 ? this.dozeMl : this.freeCapMl;
      if (ml >= cap) return { code: StatusCode.Ostanov, ml: cap }; // reached limit → auto-stop
      return { code: StatusCode.Pusk, ml }; // pumping
    }
    return { code: StatusCode.Ostanov, ml: this.frozenMl ?? ml }; // manually stopped, awaiting Sbros
  }

  private reply(req: TrkFrame, code: string, price = 0, volume = 0): Buffer {
    return encode({
      trkNo: req.trkNo,
      command: req.command,
      price: pad(Math.max(0, Math.round(price)), 6),
      volume: pad(Math.max(0, Math.round(volume)), 6),
      error: '00',
      code,
    });
  }

  async request(frame: Buffer, _timeoutMs = 2000): Promise<Buffer> {
    if (!this.open_) throw new Error('simulator port not open');
    const { frame: req } = decode(frame);

    switch (req.command) {
      case Command.Test: {
        // Status poll. Idle → echo the per-litre price (the pump reports it in
        // code 05); filling → report the live dispensed millilitres.
        const s = this.currentStatus();
        this.code = s.code;
        const price = s.code === StatusCode.SbrosDozyNet ? this.priceSom : 0;
        return this.reply(req, s.code, price, s.ml);
      }

      // Both the legacy Doza ('1') and the by-volume dose ('9' = DoPolnogoBaka,
      // now used for every limit fill AND the «limit yukla» НАБОР preview) arm a
      // dose the same way (Price=kopecks, Volume=ml).
      case Command.Doza:
      case Command.DoPolnogoBaka: {
        // Arm a dose: Price=kopecks (so'm×100), Volume=millilitres.
        const kop = parseInt(req.price, 10) || 0;
        const ml = parseInt(req.volume, 10) || 0;
        this.priceSom = Math.round(kop / 100) || this.priceSom;
        this.dozeMl = ml;
        this.fillStartMs = null;
        this.frozenMl = null;
        this.code = StatusCode.GotovnostKPusku; // dose armed, ready to start
        return this.reply(req, this.code, this.priceSom);
      }

      case Command.Pusk: {
        // Start pumping. A re-Pusk after a manual stop resumes from the frozen
        // volume by back-dating the start clock.
        const resumeMl = this.frozenMl ?? 0;
        this.fillStartMs = Date.now() - Math.round(resumeMl / this.ratePerMs);
        this.frozenMl = null;
        this.code = StatusCode.Pusk;
        return this.reply(req, this.code, 0, resumeMl);
      }

      case Command.Ostanov: {
        // Stop (pause): freeze the live volume; the dose stays on the tablo.
        this.frozenMl = this.liveMl();
        this.code = StatusCode.Ostanov;
        return this.reply(req, this.code, 0, this.frozenMl);
      }

      case Command.Sbros: {
        // Reset to idle. Bake the dispensed fuel into the lifetime counter so
        // the 902 advances exactly like real hardware, then clear fill state.
        const dispensed = this.liveMl();
        if (dispensed > 0) {
          this.committedLifetimeMl += dispensed;
          this.dispenseCount += 1;
        }
        this.dozeMl = 0;
        this.fillStartMs = null;
        this.frozenMl = null;
        this.code = StatusCode.SbrosDozyNet;
        return this.reply(req, this.code, this.priceSom);
      }

      case Command.Magic: {
        return this.handleMagic(req);
      }

      default:
        // Unknown command — reply with the current state, like a tolerant pump.
        return this.reply(req, this.code);
    }
  }

  /** cmd '8' — counters & price. The sub-opcode rides in the Price field. */
  private handleMagic(req: TrkFrame): Buffer {
    const op = req.price;
    // Lifetime in centilitres = ml / 10. Include the in-progress fill so a
    // mid-fill read stays consistent (matches firmware behaviour).
    const lifetimeCl = Math.round((this.committedLifetimeMl + this.liveMl()) / 10);

    switch (op) {
      case MAGIC_SET_PRICE: {
        // Persist a new per-litre price; the pump echoes it back in the Price field.
        const newPrice = parseInt(req.volume, 10) || 0;
        if (newPrice > 0) this.priceSom = newPrice;
        return this.reply(req, this.code, this.priceSom);
      }
      case MAGIC_READ_PRICE:
        return this.reply(req, this.code, this.priceSom);
      case MAGIC_READ_SHIFT_VOLUME: // 000011 — used as the precise 902 source
      case MAGIC_READ_LIFETIME_VOLUME: { // 000019 — pult's 902 display
        // Real firmware SPLITS the centilitre counter across two fields: HIGH
        // digits in Price, LOW 6 digits in Volume (so values past 999999 cl =
        // 9999.99 L still fit). Mirror that so readCounters' recombine
        // (price*1e6 + volume) reconstructs the full value.
        const hi = Math.floor(lifetimeCl / 1_000_000);
        const lo = lifetimeCl % 1_000_000;
        return this.reply(req, this.code, hi, lo);
      }
      case MAGIC_READ_DISPENSE_COUNT:
        return this.reply(req, this.code, 0, this.dispenseCount);
      default:
        return this.reply(req, this.code);
    }
  }
}
