/**
 * DartBus — ONE serial port shared by every DART pump address on it.
 *
 * RS-485 is a multi-drop line: a Real-Tech RT-C366 puts six nozzles (six pump
 * addresses) on one A/B pair. Each nozzle is its own `DartPumpDriver`, but only
 * one thing may talk on the wire at a time — so the port, the polling loop and
 * the link dialect live here, once per port, and the drivers are "endpoints"
 * that queue commands and receive their own address's transactions.
 *
 * Master/slave discipline (the pump never speaks first):
 *   POLL  → EOT (nothing to say) | DATA block (we ACK it)
 *   DATA  → ACK | NAK
 * Everything runs in ONE async loop, so two exchanges can never overlap.
 */
import { Logger } from '@nestjs/common';
import {
  Ctrl,
  DIALECTS,
  FrameSplitter,
  adrOf,
  decodeFrame,
  dialectName,
  encodeDataClean,
  nextSeq,
  encodeShort,
  hex,
  type Frame,
  type LinkDialect,
  type Transaction,
} from './dart-codec';

/** Raw byte link (a serial port in production, an in-memory pipe in tests). */
export interface DartLink {
  open(): Promise<void>;
  /** Deliberate close — must NOT fire the onClose callback. */
  close(): Promise<void>;
  write(data: Buffer): Promise<void>;
  onData(cb: (chunk: Buffer) => void): void;
  /** Unexpected death only (USB unplug, adapter reset). */
  onClose(cb: (err?: Error) => void): void;
}
export type DartLinkFactory = (opts: { path: string; baudRate: number }) => DartLink;

/** What a pump driver registers on the bus. */
export interface DartEndpoint {
  /** Pump number 1..32 (address byte 50h + pump − 1). */
  readonly pump: number;
  /** Transactions the pump sent in one DATA block. */
  onTransactions(txs: Transaction[]): void;
  /** Link supervision: the address started / stopped answering. `fatal` = the
   *  port itself died (every endpoint gets it; the bus is gone). */
  onLink(online: boolean, fatal?: string): void;
}

interface Slot {
  ep: DartEndpoint;
  adr: number;
  queue: Array<{ txs: Transaction[]; resolve: (ok: boolean) => void }>;
  /** Next block sequence: 0 for the very first block, then 1..15 round. */
  seq: number;
  online: boolean;
  lastHeard: number;
  /** Earliest time a silent address is polled again (offline back-off). */
  nextTry: number;
  lastRx?: { seq: number; raw: string; at: number };
}

/** Bluesky quotes up to ~200 ms response delay on multi-gun controllers. */
const REPLY_TIMEOUT_MS = Number(process.env.DART_REPLY_TIMEOUT_MS) || 300;
/** Line turnaround before we transmit (RS-485 transceivers need a moment). */
const TURNAROUND_MS = 4;
/** An address that has not answered for this long is reported offline. */
const OFFLINE_AFTER_MS = 3500;
/** A silent address is retried this often, so it cannot stall its neighbours. */
const OFFLINE_RETRY_MS = 1500;
const CYCLE_PAUSE_MS = 15;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TRACE = String(process.env.DART_TRACE || '').toLowerCase();

export class DartBus {
  private static readonly buses = new Map<string, DartBus>();

  /** Get (or open) the bus of a port. Every acquire() needs one release(). */
  static async acquire(path: string, baudRate: number, linkFactory: DartLinkFactory): Promise<DartBus> {
    const key = path.toUpperCase();
    let bus = DartBus.buses.get(key);
    if (!bus) {
      bus = new DartBus(path, baudRate, linkFactory);
      DartBus.buses.set(key, bus);
    } else if (bus.baudRate !== baudRate) {
      bus.log.warn(`${path}: already open at ${bus.baudRate} baud — ignoring ${baudRate} asked by another nozzle`);
    }
    bus.refs++;
    try {
      await bus.ensureOpen();
    } catch (e) {
      bus.refs--;
      if (bus.refs <= 0) DartBus.buses.delete(key);
      throw e;
    }
    return bus;
  }

  private readonly log = new Logger('DartBus');
  private readonly link: DartLink;
  private readonly splitter = new FrameSplitter();
  private readonly slots = new Map<number, Slot>();
  private refs = 0;
  private opening: Promise<void> | null = null;
  private opened = false;
  private dead = false;
  private looping = false;

  /** Line dialect in use (null until a frame or an ACK settles it). */
  private dialect: LinkDialect | null = null;
  /** True once one of the PUMP's own blocks checked out under `dialect`. An ACK
   *  alone is not proof: the Real-Tech (Bluesky) controller ACKs a block whose
   *  CRC is wrong (2026-12-28: it ACKed a crc16-kermit block while its own
   *  blocks carry crc16-arc — every block it then sent was NAKed as corrupt). */
  private dialectProven = false;
  /** Candidate tried next while nothing is confirmed. */
  private candidate = 0;
  private badInARow = 0;
  /** Blocks ACKed under a dialect that is only assumed, with no block back. */
  private unansweredAcks = 0;

  private inbox: Frame[] = [];
  private waiter: (() => void) | null = null;
  /** Raw bytes we just transmitted — a 2-wire adapter may echo them back. */
  private echo: string | null = null;

  private constructor(
    readonly path: string,
    readonly baudRate: number,
    linkFactory: DartLinkFactory,
  ) {
    this.link = linkFactory({ path, baudRate });
    this.link.onData((chunk) => this.onBytes(chunk));
    this.link.onClose((err) => this.onLinkDeath(err?.message ?? 'port closed'));
  }

  get dialectText(): string {
    return this.dialect ? dialectName(this.dialect) : 'not detected yet';
  }

  private ensureOpen(): Promise<void> {
    if (this.opened) return Promise.resolve();
    if (!this.opening) {
      this.opening = this.link.open().then(
        () => {
          this.opened = true;
          this.opening = null;
          this.log.log(`${this.path}: DART line open (${this.baudRate} 8O1)`);
          void this.loop();
        },
        (e) => {
          this.opening = null;
          throw e;
        },
      );
    }
    return this.opening;
  }

  attach(ep: DartEndpoint): void {
    if (this.slots.has(ep.pump)) throw new Error(`${this.path}: DART address ${ep.pump} is already in use by another nozzle`);
    this.slots.set(ep.pump, { ep, adr: adrOf(ep.pump), queue: [], seq: 0, online: false, lastHeard: 0, nextTry: 0 });
  }

  /** Detach an endpoint and drop one reference; the port closes with the last. */
  async release(ep: DartEndpoint): Promise<void> {
    const slot = this.slots.get(ep.pump);
    if (slot?.ep === ep) {
      this.slots.delete(ep.pump);
      for (const c of slot.queue) c.resolve(false);
    }
    this.refs--;
    if (this.refs <= 0 && !this.dead) {
      this.dead = true;
      DartBus.buses.delete(this.path.toUpperCase());
      this.wake();
      await this.link.close().catch(() => undefined);
      this.log.log(`${this.path}: DART line closed`);
    }
  }

  /** Queue one DATA block for a pump. Resolves true once the pump ACKed it,
   *  false when it never did (silent / NAK / line closed). */
  send(pump: number, txs: Transaction[]): Promise<boolean> {
    const slot = this.slots.get(pump);
    if (!slot || this.dead) return Promise.resolve(false);
    return new Promise((resolve) => slot.queue.push({ txs, resolve }));
  }

  // ── Receive path ──────────────────────────────────────────────────────────
  private onBytes(chunk: Buffer): void {
    for (const raw of this.splitter.push(chunk)) {
      const h = hex(raw);
      if (this.echo === h) {
        this.echo = null; // our own transmission coming back — not a reply
        continue;
      }
      let f = decodeFrame(raw, this.dialect);
      if (f.kind === 'bad' && this.dialect && !this.dialectProven) {
        // The dialect was only guessed from an ACK. A block that checks out
        // under another one is the pump telling us which it really speaks.
        const g = decodeFrame(raw);
        if (g.kind === 'data') {
          this.lock(g.dialect, `a block from address byte ${g.adr.toString(16)}h (the earlier ACK proved nothing)`, true);
          f = g;
        }
      }
      if (f.kind === 'short' && f.ctrl === Ctrl.POLL) continue; // only a master polls
      this.inbox.push(f);
    }
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  /** Next frame from `adr`, or null on timeout. Frames of other addresses are
   *  stale by definition (only the polled pump may answer) and are dropped. */
  private async frameFrom(adr: number, timeoutMs: number): Promise<Frame | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.inbox.length) {
        const f = this.inbox.shift()!;
        if (f.adr === adr) return f;
      }
      const left = deadline - Date.now();
      if (left <= 0 || this.dead) return null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          if (this.waiter === done) this.waiter = null;
          resolve();
        }, left);
        const done = () => {
          clearTimeout(t);
          resolve();
        };
        this.waiter = done;
      });
    }
  }

  private async transmit(frame: Buffer, note: string): Promise<void> {
    await sleep(TURNAROUND_MS);
    this.inbox = []; // anything still here predates this exchange
    this.splitter.reset(); // …and so does half a frame (noise must not swallow the reply)
    this.echo = hex(frame);
    if (TRACE === 'all' || (TRACE === 'on' && note !== 'POLL')) this.log.log(`${this.path} TX ${note} [${hex(frame)}]`);
    await this.link.write(frame);
  }

  private traceRx(f: Frame): void {
    if (TRACE === 'all' || (TRACE === 'on' && !(f.kind === 'short' && f.ctrl === Ctrl.EOT))) {
      this.log.log(`${this.path} RX ${f.kind === 'bad' ? `BAD(${f.reason})` : f.kind} [${hex(f.raw)}]`);
    }
  }

  // ── The loop ──────────────────────────────────────────────────────────────
  private async loop(): Promise<void> {
    if (this.looping) return;
    this.looping = true;
    try {
      while (!this.dead) {
        const slots = [...this.slots.values()];
        if (slots.length === 0) {
          await sleep(50);
          continue;
        }
        for (const slot of slots) {
          if (this.dead) break;
          if (this.slots.get(slot.ep.pump) !== slot) continue; // detached meanwhile
          const now = Date.now();
          // A silent address is only retried every OFFLINE_RETRY_MS — unless a
          // command is waiting for it — so one dead nozzle cannot starve five.
          if (!slot.online && slot.queue.length === 0 && now < slot.nextTry) continue;
          await this.service(slot);
        }
        await sleep(CYCLE_PAUSE_MS);
      }
    } catch (e) {
      this.onLinkDeath(e instanceof Error ? e.message : String(e));
    } finally {
      this.looping = false;
    }
  }

  private heard(slot: Slot): void {
    slot.lastHeard = Date.now();
    if (!slot.online) {
      slot.online = true;
      slot.ep.onLink(true);
    }
  }

  private missed(slot: Slot): void {
    const now = Date.now();
    slot.nextTry = now + OFFLINE_RETRY_MS;
    if (slot.online && now - slot.lastHeard > OFFLINE_AFTER_MS) {
      slot.online = false;
      this.log.warn(`${this.path}: DART address ${slot.ep.pump} stopped answering`);
      slot.ep.onLink(false);
    }
  }

  private async service(slot: Slot): Promise<void> {
    const cmd = slot.queue.shift();
    if (cmd) cmd.resolve(await this.exchangeData(slot, cmd.txs));
    // Drain what the pump has to say (a status change may come as several blocks).
    for (let i = 0; i < 4 && !this.dead; i++) {
      await this.transmit(encodeShort(slot.adr, Ctrl.POLL), 'POLL');
      const f = await this.frameFrom(slot.adr, REPLY_TIMEOUT_MS);
      if (!f) {
        this.missed(slot);
        return;
      }
      this.traceRx(f);
      this.heard(slot);
      if (f.kind === 'data') {
        await this.acceptData(slot, f);
        continue; // it may have more
      }
      if (f.kind === 'bad') {
        await this.rejectData(slot, f);
        continue;
      }
      return; // EOT (or any other short frame): nothing more to say
    }
  }

  private async acceptData(slot: Slot, f: Extract<Frame, { kind: 'data' }>): Promise<void> {
    this.badInARow = 0;
    this.unansweredAcks = 0;
    if (!this.dialect) this.lock(f.dialect, `a block from address ${slot.ep.pump}`, true);
    else this.dialectProven = true; // a block that checks out under the dialect in use
    await this.transmit(encodeShort(slot.adr, Ctrl.ACK, f.seq), 'ACK');
    // A block repeated with the same sequence means our ACK was lost: ACK it
    // again (done above) but do not deliver it twice.
    const raw = hex(f.raw);
    const dup = slot.lastRx && slot.lastRx.seq === f.seq && slot.lastRx.raw === raw && Date.now() - slot.lastRx.at < 2000;
    slot.lastRx = { seq: f.seq, raw, at: Date.now() };
    if (!dup) {
      try {
        slot.ep.onTransactions(f.transactions);
      } catch (e) {
        this.log.error(`${this.path}: address ${slot.ep.pump} handler failed: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  private async rejectData(slot: Slot, f: Extract<Frame, { kind: 'bad' }>): Promise<void> {
    this.badInARow++;
    // A confirmed dialect that keeps failing was confirmed wrongly (or the
    // controller was swapped): start detecting again.
    if (this.dialect && this.badInARow >= 3) {
      this.log.warn(`${this.path}: ${this.badInARow} unreadable blocks in a row (${f.reason}) — re-detecting the line dialect`);
      this.dialect = null;
      this.dialectProven = false;
      this.badInARow = 0;
    }
    await this.transmit(encodeShort(slot.adr, Ctrl.NAK), 'NAK');
  }

  private lock(d: LinkDialect, why: string, proven: boolean): void {
    this.dialect = d;
    this.dialectProven = proven;
    this.candidate = Math.max(0, DIALECTS.indexOf(d));
    this.log.log(`${this.path}: DART line dialect ${proven ? 'confirmed' : 'assumed'} by ${why}: ${dialectName(d)}`);
  }

  /** Send one DATA block and wait for the pump's ACK. While no dialect is set,
   *  each attempt tries the next candidate; the one the pump ACKs is ASSUMED
   *  (not proven — see `dialectProven`) until one of the pump's own blocks
   *  confirms or corrects it. */
  private async exchangeData(slot: Slot, txs: Transaction[]): Promise<boolean> {
    // An ACK-anything controller ACKs a dialect it cannot read and then does
    // nothing. Every driver command is answered with a block sooner or later
    // (the first one is RETURN_STATUS), so a run of ACKs with no block at all
    // means the assumed dialect is wrong: move on to the next candidate.
    if (this.dialect && !this.dialectProven && this.unansweredAcks >= 2) {
      this.log.warn(`${this.path}: ${this.unansweredAcks} blocks ACKed under ${dialectName(this.dialect)} but nothing came back — trying the next line dialect`);
      this.dialect = null;
      this.candidate++;
      this.unansweredAcks = 0;
    }
    const attempts = this.dialect ? 3 : DIALECTS.length;
    for (let i = 0; i < attempts && !this.dead; i++) {
      const d = this.dialect ?? DIALECTS[this.candidate % DIALECTS.length];
      let frame: Buffer;
      let seq: number;
      try {
        ({ frame, seq } = encodeDataClean(slot.adr, slot.seq, txs, d));
      } catch (e) {
        this.log.error(`${this.path}: cannot encode a block for address ${slot.ep.pump}: ${e instanceof Error ? e.message : e}`);
        return false;
      }
      await this.transmit(frame, `DATA#${seq}`);
      // The pump may answer a block with a block of its own before the ACK.
      for (let hop = 0; hop < 3; hop++) {
        const f = await this.frameFrom(slot.adr, REPLY_TIMEOUT_MS);
        if (!f) break;
        this.traceRx(f);
        this.heard(slot);
        if (f.kind === 'data') {
          await this.acceptData(slot, f);
          continue;
        }
        if (f.kind === 'short' && (f.ctrl === Ctrl.ACK || f.ctrl === Ctrl.ACKPOLL)) {
          if (!this.dialect) this.lock(d, `an ACK from address ${slot.ep.pump}`, false);
          if (!this.dialectProven) this.unansweredAcks++;
          slot.seq = nextSeq(seq);
          return true;
        }
        break; // NAK / EOT / unreadable: not accepted
      }
      if (!this.dialect) this.candidate++;
    }
    if (!slot.online) this.missed(slot);
    return false;
  }

  private onLinkDeath(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    DartBus.buses.delete(this.path.toUpperCase());
    this.log.warn(`${this.path}: DART line lost (${reason})`);
    this.wake();
    void this.link.close().catch(() => undefined);
    for (const slot of this.slots.values()) {
      for (const c of slot.queue) c.resolve(false);
      slot.queue = [];
      slot.online = false;
      slot.ep.onLink(false, reason);
    }
  }
}

/** A frame is a few dozen bytes — milliseconds at 9600 baud. A write the OS has
 *  not completed by now never will: the adapter died mid-write, or the runtime's
 *  serial write path is broken. Without the limit the poll loop waits forever and
 *  the line merely looks "silent". */
const WRITE_TIMEOUT_MS = 2000;

/** serialport's Windows write never completes on Node 26 (seen 2026-12-27 on
 *  v26.13 with serialport 12 and 13: the callback never fires; Node 22 — the
 *  packaged exe's runtime — writes in 1 ms on the same adapter). Name it, or the
 *  operator hunts for a wiring fault that is not there. */
function stalledWriteReason(): string {
  const major = Number(process.versions.node.split('.')[0]);
  const hint =
    process.platform === 'win32' && major > 22
      ? ` — this is Node ${process.versions.node}: serialport cannot write to a COM port on Node 26, run the station on Node 22`
      : '';
  return `serial write did not complete in ${WRITE_TIMEOUT_MS} ms${hint}`;
}

/** The production link: a local serial port, 8 data bits, ODD parity, 1 stop. */
export const serialDartLink: DartLinkFactory = ({ path, baudRate }) => {
  let port: any = null;
  let deliberate = false;
  let onData: (c: Buffer) => void = () => undefined;
  let onClose: (e?: Error) => void = () => undefined;
  let closedOnce = false;
  const died = (e?: Error) => {
    if (deliberate || closedOnce) return;
    closedOnce = true;
    onClose(e);
  };
  return {
    async open() {
      const { SerialPort } = await import('serialport');
      port = new SerialPort({ path, baudRate, dataBits: 8, parity: 'odd', stopBits: 1, autoOpen: false });
      await new Promise<void>((res, rej) => port.open((e: Error | null) => (e ? rej(e) : res())));
      port.on('data', (c: Buffer) => onData(c));
      port.on('close', () => died(new Error('port closed')));
      port.on('error', (e: Error) => died(e));
    },
    async close() {
      deliberate = true;
      if (!port?.isOpen) return;
      await new Promise<void>((res) => port.close(() => res()));
    },
    write(data) {
      return new Promise<void>((res, rej) => {
        if (!port?.isOpen) return rej(new Error('port not open'));
        let settled = false;
        const fail = (e: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // A USB adapter that died mid-write often never fires 'close'.
          died(e);
          rej(e);
        };
        const timer = setTimeout(() => fail(new Error(stalledWriteReason())), WRITE_TIMEOUT_MS);
        port.write(data, (e: Error | null | undefined) => {
          if (e) return fail(e);
          port.drain(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            res();
          });
        });
      });
    },
    onData(cb) {
      onData = cb;
    },
    onClose(cb) {
      onClose = cb;
    },
  };
};
