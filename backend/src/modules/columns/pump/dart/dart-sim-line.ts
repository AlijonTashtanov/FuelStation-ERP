/**
 * An in-memory RS-485 line with fake Wayne DART pumps on it. Two uses:
 *   • the test double behind `test/dart-smoke.ts`;
 *   • a SIMULATED PORT for bench runs without a dispenser: with DART_SIM=on a
 *     DART row whose port name contains "dartsim" (e.g. /dev/dartsim1) talks
 *     to eight fake pumps (addresses 1..8) that behave like a customer — see
 *     `simDartLinkFactory`. Never active unless that env flag is set.
 *
 * It speaks the SAME framing as `dart-codec.ts`, so it proves the driver's
 * logic (shared port, state machine, sale events) and the codec's internal
 * consistency. It CANNOT prove that a real dispenser frames its bytes this
 * way — only a capture from the hardware can.
 */
import type { DartLink, DartLinkFactory } from './dart-bus';
import {
  Cd,
  Ctrl,
  Dc,
  Dcc,
  FrameSplitter,
  PumpStatus,
  adrOf,
  decodeFrame,
  encodeData,
  encodeShort,
  encodeTransactions,
  crc16,
  ETX,
  SF,
  fromBcd,
  toBcd,
  type LinkDialect,
  type Transaction,
  DIALECTS,
} from './dart-codec';

export class FakeDartPump {
  status: number = PumpStatus.NOT_PROGRAMMED;
  nozzleOut = false;
  /** Current fill, centilitres. */
  volumeCl = 0;
  priceRaw = 0;
  /** Lifetime totalizer, centilitres. */
  totalCl = 0;
  presetCl: number | null = null;
  powered = true;
  /** Blocks received from the master (for assertions). */
  readonly received: Transaction[][] = [];

  private out: Transaction[][] = [];
  private flow: NodeJS.Timeout | null = null;

  /** Bench mode: play the customer — lift the nozzle shortly after an ERP
   *  release that carries a preset, hang it up once the preset is reached. */
  autoCustomer = false;
  /** Real-Tech after power-up: the first status answer is a lone 05, with no nozzle
   *  position in it (captured 2026-12-29). Reset once given. */
  bareFirstAnswer = false;
  /** ACK a block it cannot read (wrong CRC / CRC variant) — and then do
   *  nothing with it, as the real Real-Tech (Bluesky) controller does. */
  acksAnyCrc = false;
  /**
   * Behave like the real Real-Tech (Bluesky) controller in DART mode, as
   * captured on hardware 2026-12-28:
   *  - ACKs everything, acts only on a block with the right CRC and NO FAh
   *    byte inside (it has no DLE: escaped or not, such a block is dropped);
   *  - sends an FAh inside its own blocks as it is;
   *  - answers RETURN_STATUS with "05 FILLING_COMPLETED + price block" in
   *    every state; its real state comes only as statuses it reports by itself;
   *  - reports 05 after a PRESET, takes RESET in any state but a running fill;
   *  - of a block with several transactions carries out only the first
   *    (two CD1 commands in one block are both answered);
   *  - keeps the last fill's litres through RESET and AUTHORIZE, until the
   *    next fill starts counting;
   *  - never reports a lifted / hung-up nozzle by itself (the position is in
   *    its status answer only) and never says "filling": it stays "released"
   *    and its fill figures move;
   *  - released with the nozzle out it streams its fill figures unasked, litres
   *    moving or not; a RESET sent then is answered "01" and it RUNS ON until
   *    STOP or the nozzle is hung up (hardware 2026-12-29; its obedience to STOP
   *    is assumed — see `ignoresStop`);
   *  - the first totals request is followed by a nozzle out/in pair nobody made.
   */
  realTech = false;
  /** Bench only: a price CHANGE to a value ending in 77 makes a fake attendant
   *  lift the nozzle 1.5 s later, take `pultCl` and hang up — a fill nobody
   *  ordered in the ERP, for the end-to-end test (which has no hands). */
  simAttendant = false;
  /** The customer holds the nozzle out with the trigger closed: runs at 0 L. */
  holdTrigger = false;
  /** Bench: a controller that ACKs STOP and runs on. */
  ignoresStop = false;
  pultCl = 5000;
  private pultTargetCl: number | null = null;
  private totalsAsked = false;
  /** Sequence number of the pump's next block (settable: tests aim an FAh). */
  seq = 0;

  constructor(
    readonly pump: number,
    private readonly clPerTick = 25,
  ) {}

  get adr(): number {
    return adrOf(this.pump);
  }

  // ── Test controls ──
  liftNozzle(): void {
    this.nozzleOut = true;
    if (!this.realTech) this.queue(this.dc3());
    if (this.status === PumpStatus.AUTHORIZED) this.startFlow();
  }

  hangNozzle(): void {
    this.nozzleOut = false;
    if (!this.realTech) this.queue(this.dc3());
    if (this.status === PumpStatus.FILLING) this.endFill(PumpStatus.FILLING_COMPLETED);
    else if (this.status === PumpStatus.MAX_REACHED) this.setStatus(PumpStatus.FILLING_COMPLETED);
  }

  // ── Wire side ──
  /** Handle one frame addressed to this pump; returns the reply (or null). */
  onFrame(raw: Buffer, dialect: LinkDialect): Buffer | null {
    if (!this.powered) return null;
    const f = decodeFrame(raw, dialect);
    const lenient = this.acksAnyCrc || this.realTech;
    if (f.kind === 'bad') return lenient && raw.length > 3 ? encodeShort(this.adr, Ctrl.ACK, raw[1] & 0x0f) : encodeShort(this.adr, Ctrl.NAK);
    if (f.kind === 'short') {
      if (f.ctrl === Ctrl.POLL) {
        const head = this.out[0];
        if (!head) return encodeShort(this.adr, Ctrl.EOT);
        return this.realTech ? encodeBare(this.adr, this.seq, head, dialect) : encodeData(this.adr, this.seq, head, dialect);
      }
      if (f.ctrl === Ctrl.ACK) {
        this.out.shift();
        this.seq = this.seq >= 15 ? (this.realTech ? 0 : 1) : this.seq + 1;
      }
      return null;
    }
    // No DLE in the Real-Tech controller: a block with an FAh inside is lost.
    if (this.realTech && raw.subarray(2, raw.length - 2).includes(SF)) return encodeShort(this.adr, Ctrl.ACK, f.seq);
    this.received.push(f.transactions);
    const firstOnly = this.realTech && f.transactions.length > 1 && !f.transactions.every((t) => t.trans === Cd.COMMAND);
    for (const t of firstOnly ? f.transactions.slice(0, 1) : f.transactions) this.apply(t);
    return encodeShort(this.adr, Ctrl.ACK, f.seq);
  }

  private apply(t: Transaction): void {
    if (t.trans === Cd.PRICE_UPDATE) {
      const was = this.priceRaw;
      this.priceRaw = fromBcd(t.data.subarray(0, 3)) ?? 0;
      if (this.simAttendant && this.priceRaw !== was && this.priceRaw % 100 === 77) {
        setTimeout(() => {
          if (this.status !== PumpStatus.RESET || this.nozzleOut) return;
          this.pultTargetCl = this.pultCl;
          this.liftNozzle();
          // Never released (a locked pump) → the attendant gives up and hangs up.
          setTimeout(() => {
            if (this.status === PumpStatus.RESET && this.nozzleOut) this.hangNozzle();
          }, 9000).unref?.();
        }, 1500).unref?.();
      }
      if (this.status === PumpStatus.NOT_PROGRAMMED && this.priceRaw > 0) this.setStatus(PumpStatus.RESET);
    } else if (t.trans === Cd.PRESET_VOLUME) {
      this.presetCl = fromBcd(t.data.subarray(0, 4));
      if (this.realTech) this.queue({ trans: Dc.STATUS, data: Buffer.from([PumpStatus.FILLING_COMPLETED]) });
    } else if (t.trans === Cd.REQUEST_TOTALS) {
      this.queue({
        trans: Dc.TOTALS,
        data: Buffer.concat([Buffer.from([t.data[0]]), toBcd(this.totalCl, 5), toBcd(this.totalCl, 5), toBcd(this.totalCl, 5)]),
      });
      if (this.realTech && !this.totalsAsked) {
        this.totalsAsked = true;
        const price = toBcd(this.priceRaw, 3);
        this.queue(
          { trans: Dc.NOZZLE_PRICE, data: Buffer.concat([price, Buffer.from([0x11])]) },
          { trans: Dc.NOZZLE_PRICE, data: Buffer.concat([price, Buffer.from([0x01])]) },
        );
      }
    } else if (t.trans === Cd.COMMAND && this.realTech && t.data[0] === Dcc.RETURN_STATUS) {
      const status = { trans: Dc.STATUS, data: Buffer.from([PumpStatus.FILLING_COMPLETED]) };
      if (this.bareFirstAnswer) this.queue(status);
      else this.queue(status, this.dc3());
      this.bareFirstAnswer = false;
    } else if (t.trans === Cd.COMMAND && this.realTech && t.data[0] === Dcc.RETURN_FILLING_INFO) {
      this.queue(this.dc2());
    } else if (t.trans === Cd.COMMAND && this.realTech && t.data[0] === Dcc.RESET) {
      if (this.status !== PumpStatus.FILLING) {
        this.presetCl = null;
        this.setStatus(PumpStatus.RESET);
      } else this.queue({ trans: Dc.STATUS, data: Buffer.from([PumpStatus.RESET]) });
    } else if (t.trans === Cd.COMMAND) {
      const dcc = t.data[0];
      if (dcc === Dcc.RETURN_STATUS) this.queue(this.dc1());
      else if (dcc === Dcc.RETURN_FILLING_INFO) this.queue(this.dc2(), this.dc3());
      else if (dcc === Dcc.AUTHORIZE) {
        if (this.status === PumpStatus.RESET && this.priceRaw > 0) {
          if (!this.realTech) this.volumeCl = 0;
          this.setStatus(PumpStatus.AUTHORIZED);
          if (this.nozzleOut) this.startFlow();
        } else this.queue(this.dc1());
      } else if (dcc === Dcc.STOP) {
        if (this.status === PumpStatus.FILLING && !this.ignoresStop) this.endFill(PumpStatus.FILLING_COMPLETED);
      } else if (dcc === Dcc.RESET) {
        const held = this.status === PumpStatus.FILLING_COMPLETED || this.status === PumpStatus.AUTHORIZED;
        if (held || (this.status === PumpStatus.MAX_REACHED && !this.nozzleOut)) {
          this.volumeCl = 0;
          this.presetCl = null;
          this.setStatus(PumpStatus.RESET);
        } else this.queue(this.dc1());
      }
    }
  }

  private startFlow(): void {
    if (this.realTech) this.volumeCl = 0;
    this.setStatus(PumpStatus.FILLING);
    this.flow = setInterval(() => {
      if (!this.holdTrigger) this.volumeCl += this.clPerTick;
      if (this.presetCl != null && this.volumeCl >= this.presetCl) {
        this.volumeCl = this.presetCl;
        // The Real-Tech controller has no "max reached": the preset ends the fill.
        this.endFill(this.realTech ? PumpStatus.FILLING_COMPLETED : PumpStatus.MAX_REACHED);
        return;
      }
      if (this.pultTargetCl != null && this.volumeCl >= this.pultTargetCl) {
        this.volumeCl = this.pultTargetCl;
        this.pultTargetCl = null;
        this.hangNozzle();
        return;
      }
      this.queue(this.dc2());
    }, 10);
  }

  private endFill(next: number): void {
    if (this.flow) clearInterval(this.flow);
    this.flow = null;
    this.totalCl += this.volumeCl;
    this.queue(this.dc2());
    this.setStatus(next);
  }

  private setStatus(s: number): void {
    this.status = s;
    if (!(this.realTech && s === PumpStatus.FILLING)) this.queue(this.dc1());
    if (!this.autoCustomer) return;
    if (s === PumpStatus.AUTHORIZED && this.presetCl != null && !this.nozzleOut) {
      // Real-Tech: a customer slow enough for a Stop to land before the fill begins.
      setTimeout(() => this.status === PumpStatus.AUTHORIZED && this.liftNozzle(), this.realTech ? 4000 : 400).unref?.();
    } else if (s === PumpStatus.MAX_REACHED) {
      setTimeout(() => this.status === PumpStatus.MAX_REACHED && this.hangNozzle(), 400).unref?.();
    } else if (s === PumpStatus.FILLING_COMPLETED && this.realTech && this.nozzleOut) {
      // …and slow to hang up: the driver must keep asking for the nozzle.
      setTimeout(() => this.nozzleOut && this.hangNozzle(), 3000).unref?.();
    }
  }

  private queue(...txs: Transaction[]): void {
    // Coalesce running-volume updates the master has not fetched yet.
    const last = this.out[this.out.length - 1];
    if (this.out.length > 1 && last.length === 1 && last[0].trans === Dc.FILLING_INFO && txs.length === 1 && txs[0].trans === Dc.FILLING_INFO) {
      this.out[this.out.length - 1] = txs;
      return;
    }
    this.out.push(txs);
  }

  private dc1(): Transaction {
    return { trans: Dc.STATUS, data: Buffer.from([this.status]) };
  }
  private dc2(): Transaction {
    return { trans: Dc.FILLING_INFO, data: Buffer.concat([toBcd(this.volumeCl, 4), toBcd(0, 4)]) };
  }
  private dc3(): Transaction {
    return { trans: Dc.NOZZLE_PRICE, data: Buffer.concat([toBcd(this.priceRaw, 3), Buffer.from([(this.nozzleOut ? 0x10 : 0) | 1])]) };
  }

  dispose(): void {
    if (this.flow) clearInterval(this.flow);
    this.flow = null;
  }
}

/** A block the way the Real-Tech controller sends it: no DLE, an FAh as it is. */
function encodeBare(adr: number, seq: number, txs: Transaction[], d: LinkDialect): Buffer {
  const head = Buffer.concat([Buffer.from([adr, Ctrl.DATA | (seq & 0x0f)]), encodeTransactions(txs)]);
  const crc = crc16(head, d.crc);
  return Buffer.concat([head, Buffer.from(d.lowFirst ? [crc & 0xff, crc >>> 8] : [crc >>> 8, crc & 0xff]), Buffer.from([ETX, SF])]);
}

/** One fake RS-485 line: pumps keyed by address, one dialect, optional echo. */
export class FakeDartLine {
  readonly pumps = new Map<number, FakeDartPump>();
  opens = 0;
  closed = false;
  /** Raw frames the master wrote (for assertions). */
  readonly written: Buffer[] = [];

  constructor(
    readonly dialect: LinkDialect,
    private readonly opts: { echo?: boolean } = {},
  ) {}

  add(pump: FakeDartPump): FakeDartPump {
    this.pumps.set(pump.adr, pump);
    return pump;
  }

  readonly factory: DartLinkFactory = () => {
    let onData: (c: Buffer) => void = () => undefined;
    const splitter = new FrameSplitter();
    const link: DartLink = {
      open: async () => {
        this.opens++;
        this.closed = false;
      },
      close: async () => {
        this.closed = true;
      },
      write: async (data) => {
        if (this.closed) throw new Error('port not open');
        this.written.push(Buffer.from(data));
        if (this.opts.echo) setTimeout(() => !this.closed && onData(Buffer.from(data)), 0);
        for (const raw of splitter.push(data)) {
          const pump = this.pumps.get(raw[0]);
          const reply = pump?.onFrame(raw, this.dialect);
          if (reply) setTimeout(() => !this.closed && onData(reply), 1);
        }
      },
      onData: (cb) => {
        onData = cb;
      },
      onClose: () => undefined,
    };
    return link;
  };

  dispose(): void {
    for (const p of this.pumps.values()) p.dispose();
  }
}

/** DART_SIM: 'on' = book pumps, 'realtech' = the Real-Tech controller's behaviour. */
function simMode(): 'off' | 'on' | 'realtech' {
  const v = String(process.env.DART_SIM || '').toLowerCase();
  return v === 'on' || v === 'realtech' ? v : 'off';
}

/** Simulated ports (DART_SIM=on): one fake line per port name, kept for the
 *  life of the process so totalizers survive a driver reconnect — eight pumps
 *  (addresses 1..8, ~1 L/s) that play the customer on every ERP order. */
const simLines = new Map<string, FakeDartLine>();
export const simDartLinkFactory: DartLinkFactory = (opts) => {
  const key = opts.path.toUpperCase();
  let line = simLines.get(key);
  if (!line) {
    line = new FakeDartLine(DIALECTS[0]);
    for (let n = 1; n <= 8; n++) {
      // DART_SIM=realtech: the pumps behave like the real Real-Tech controller
      // and count millilitres (the driver's default) — ~1 L/s, a price already in
      // the pump that is not the ERP's, and a totalizer that is not zero. The book
      // pumps of DART_SIM=on count centilitres: run them with
      // DART_VOLUME_DECIMALS=2 and DART_TOTAL_DECIMALS=2.
      const pump = line.add(new FakeDartPump(n, simMode() === 'realtech' ? 10 : 1));
      pump.autoCustomer = true;
      if (simMode() === 'realtech') {
        pump.realTech = true;
        pump.simAttendant = true;
        pump.status = PumpStatus.RESET;
        pump.priceRaw = 13000;
        pump.totalCl = 855348 + (n - 1) * 1000;
      }
    }
    simLines.set(key, line);
  }
  return line.factory(opts);
};

/** True when `comPort` names a simulated DART port and simulation is enabled. */
export const isSimDartPort = (comPort: string): boolean => simMode() !== 'off' && /dartsim/i.test(comPort);
