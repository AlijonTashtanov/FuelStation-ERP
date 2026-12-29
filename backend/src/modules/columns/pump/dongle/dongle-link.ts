/**
 * DongleLink — the byte-level seam between the proxy (`DonglePumpDriver`) and a
 * dongle: opens the CDC port, frames bytes into protocol frames (frame.ts),
 * delivers frames to ONE consumer and signals an unexpected death exactly once.
 * Knows nothing about opcodes or sessions.
 *
 * Two adapters:
 *   - SerialDongleLink — the real USB-CDC COM port (serialport), mirroring
 *     the former COM transport's death handling (error + close, write failure, handle release)
 *   - FakeDongleLink   — an in-memory pair for tests and the TS reference dongle,
 *     delivering in USB-sized chunks so the parser's reassembly is exercised
 */
import { Logger } from '@nestjs/common';
import { FrameParser, type Frame, type FrameParserStats } from './frame';

export interface DongleLinkOptions {
  /** Device node: 'COM11', '/dev/ttyACM0', or a fake path. */
  path: string;
  /** Line coding the host applies to the CDC port. The firmware re-programs the
   *  PUMP UART from it while TRANSPARENT, so the host always uses the pump's
   *  baud here (never an arbitrary 115200). */
  baudRate: number;
  /** Fired ONCE when the link dies unexpectedly — never on a deliberate close(). */
  onClose: (err?: Error) => void;
}

export interface IDongleLink {
  open(): Promise<void>;
  /** Deliberate close. Safe when already closed; must NOT fire onClose. */
  close(): Promise<void>;
  /** Write one complete frame. Rejects when the link is dead. */
  send(frame: Buffer): Promise<void>;
  /** Register the single frame consumer (later calls replace it). */
  onFrame(handler: (f: Frame) => void): void;
  /** Drop a stale partial frame (PROTOCOL.md §2 gap rule). */
  flushGap(nowMs: number): void;
  readonly parserStats: FrameParserStats;
  readonly isOpen: boolean;
}

export type DongleLinkFactory = (opts: DongleLinkOptions) => IDongleLink;

// ─── Serial (USB-CDC) adapter ───────────────────────────────────────────────

type SerialPortLike = {
  isOpen: boolean;
  on(ev: 'data', cb: (chunk: Buffer) => void): unknown;
  on(ev: 'error', cb: (err: Error) => void): unknown;
  on(ev: 'close', cb: (err?: Error | null) => void): unknown;
  open(cb: (err?: Error | null) => void): void;
  close(cb: (err?: Error | null) => void): void;
  write(data: Buffer, cb: (err?: Error | null) => void): unknown;
  removeAllListeners(ev?: string): unknown;
};

export class SerialDongleLink implements IDongleLink {
  private readonly log = new Logger(SerialDongleLink.name);
  private readonly parser = new FrameParser();
  private port: SerialPortLike | null = null;
  private handler: ((f: Frame) => void) | null = null;
  private closing = false;
  private closeNotified = false;

  constructor(private readonly opts: DongleLinkOptions) {}

  get parserStats(): FrameParserStats {
    return this.parser.stats;
  }
  get isOpen(): boolean {
    return !!this.port?.isOpen;
  }

  onFrame(handler: (f: Frame) => void): void {
    this.handler = handler;
  }

  flushGap(nowMs: number): void {
    this.parser.flushGap(nowMs);
  }

  async open(): Promise<void> {
    // Lazy import: `serialport` is optional in dev (Linux/Mac CI).
    const { SerialPort } = await import('serialport');
    return new Promise<void>((resolve, reject) => {
      const port = new SerialPort({
        path: this.opts.path,
        baudRate: this.opts.baudRate,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        autoOpen: false,
      }) as unknown as SerialPortLike;
      port.on('data', (chunk: Buffer) => this.onData(chunk));
      port.on('error', (err: Error) => {
        this.log.error(`port error: ${err.message}`);
        if (!port.isOpen) this.notifyClose(err); // an error that leaves the port closed IS a disconnect
      });
      port.on('close', (err?: Error | null) => {
        if (this.closing) return; // our own close()
        this.log.warn(`port ${this.opts.path} closed unexpectedly${err ? `: ${err.message}` : ''}`);
        this.notifyClose(err ?? undefined);
      });
      port.open((err) => {
        if (err) return reject(err);
        this.port = port;
        this.log.log(`dongle link opened on ${this.opts.path} @ ${this.opts.baudRate}`);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    const p = this.port;
    this.port = null;
    if (!p || !p.isOpen) return;
    await new Promise<void>((resolve, reject) => p.close((err) => (err ? reject(err) : resolve())));
  }

  async send(frame: Buffer): Promise<void> {
    const p = this.port;
    if (!p || !p.isOpen) throw new Error('dongle link not open');
    await new Promise<void>((resolve, reject) => {
      p.write(frame, (err) => {
        if (!err) return resolve();
        reject(err);
        // A failed write is proof the link is dead (ERROR_DEVICE_NOT_CONNECTED
        // often comes with NO 'close' event) — tear down + notify, idempotent.
        this.notifyClose(err);
      });
    });
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.parser.push(chunk, Date.now());
    } catch (e) {
      this.log.warn(`parser fault: ${(e as Error).message}`);
      return;
    }
    for (const f of frames) this.handler?.(f);
  }

  /** Unexpected death: release the OS handle (so the reconnect open() doesn't
   *  hit "Access denied"), then tell the owner exactly once. */
  private notifyClose(err?: Error): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    try {
      const p = this.port;
      this.port = null;
      if (p) {
        p.removeAllListeners('data');
        if (p.isOpen) p.close(() => {});
      }
    } catch {
      /* best-effort handle release */
    }
    this.opts.onClose(err);
  }
}

// ─── In-memory fake (tests, TS reference dongle) ────────────────────────────

export interface FakeLinkHooks {
  /** Inspect / alter / drop (return null) a host→device write. */
  hostToDevice?: (frame: Buffer) => Buffer | null;
  /** Inspect / alter / drop (return null) a device→host write. */
  deviceToHost?: (frame: Buffer) => Buffer | null;
}

export interface FakeDonglePairOptions {
  /** Delivery chunk size (USB full-speed bulk packet = 64). */
  chunk?: number;
  hooks?: FakeLinkHooks;
  now?: () => number;
}

/** The DEVICE side of a fake link — what a ReferenceDongle attaches to. */
export class FakeDevicePort {
  private bytesHandler: ((chunk: Buffer, nowMs: number) => void) | null = null;
  private hostOpenFlag = false;
  private queue = new AsyncFifo();

  constructor(
    private readonly toHost: (chunk: Buffer) => void,
    private readonly killHost: (err?: Error) => void,
    private readonly cfg: Required<FakeDonglePairOptions>,
  ) {}

  /** True while the host side has the link open. */
  get hostOpen(): boolean {
    return this.hostOpenFlag;
  }
  /** @internal */
  _setHostOpen(v: boolean): void {
    this.hostOpenFlag = v;
  }

  /** Bytes from the host arrive here (already chunked). */
  onBytes(handler: (chunk: Buffer, nowMs: number) => void): void {
    this.bytesHandler = handler;
  }
  /** @internal */
  _deliverFromHost(chunk: Buffer): void {
    this.bytesHandler?.(chunk, this.cfg.now());
  }

  /** Device → host, in order, in USB-sized chunks. */
  writeToHost(buf: Buffer): void {
    if (!this.hostOpenFlag) return; // nobody listening (host closed) — bytes vanish like on a real bus
    const b = this.cfg.hooks.deviceToHost ? this.cfg.hooks.deviceToHost(buf) : buf;
    if (!b) return;
    for (let i = 0; i < b.length; i += this.cfg.chunk) {
      const part = Buffer.from(b.subarray(i, i + this.cfg.chunk));
      this.queue.push(() => this.toHost(part));
    }
  }

  /** Simulate the USB cable being pulled: the host link dies with `err`. */
  dropConnection(err: Error = new Error('fake USB disconnect')): void {
    this.queue.push(() => this.killHost(err));
  }
}

/** The HOST side of a fake link — an IDongleLink. */
export class FakeDongleLink implements IDongleLink {
  private readonly parser = new FrameParser();
  private handler: ((f: Frame) => void) | null = null;
  private opened = false;
  private closeNotified = false;
  private queue = new AsyncFifo();
  /** @internal set by createFakeDonglePair */
  _device!: FakeDevicePort;

  constructor(
    private readonly opts: DongleLinkOptions,
    private readonly cfg: Required<FakeDonglePairOptions>,
  ) {}

  get parserStats(): FrameParserStats {
    return this.parser.stats;
  }
  get isOpen(): boolean {
    return this.opened;
  }
  onFrame(handler: (f: Frame) => void): void {
    this.handler = handler;
  }
  flushGap(nowMs: number): void {
    this.parser.flushGap(nowMs);
  }

  async open(): Promise<void> {
    if (this.opened) throw new Error(`fake link ${this.opts.path} already open`);
    this.opened = true;
    this.closeNotified = false;
    this._device._setHostOpen(true);
  }

  async close(): Promise<void> {
    this.opened = false;
    this._device._setHostOpen(false);
  }

  async send(frame: Buffer): Promise<void> {
    if (!this.opened) throw new Error('dongle link not open');
    const b = this.cfg.hooks.hostToDevice ? this.cfg.hooks.hostToDevice(frame) : frame;
    if (!b) return;
    for (let i = 0; i < b.length; i += this.cfg.chunk) {
      const part = Buffer.from(b.subarray(i, i + this.cfg.chunk));
      this.queue.push(() => this._device._deliverFromHost(part));
    }
  }

  /** @internal device → host bytes */
  _fromDevice(chunk: Buffer): void {
    if (!this.opened) return;
    for (const f of this.parser.push(chunk, this.cfg.now())) this.handler?.(f);
  }

  /** @internal the device pulled the plug */
  _die(err?: Error): void {
    if (!this.opened || this.closeNotified) return;
    this.closeNotified = true;
    this.opened = false;
    this._device._setHostOpen(false);
    this.opts.onClose(err);
  }
}

/** Ordered asynchronous delivery (one macrotask per item, strictly FIFO). */
class AsyncFifo {
  private items: Array<() => void> = [];
  private scheduled = false;
  push(fn: () => void): void {
    this.items.push(fn);
    if (!this.scheduled) {
      this.scheduled = true;
      setImmediate(() => this.drain());
    }
  }
  private drain(): void {
    this.scheduled = false;
    const batch = this.items;
    this.items = [];
    for (const fn of batch) fn();
    if (this.items.length) {
      this.scheduled = true;
      setImmediate(() => this.drain());
    }
  }
}

/**
 * Build a connected fake pair. `linkFactory` is what the proxy / factory take;
 * `device` is what a ReferenceDongle attaches to. One pair = one dongle.
 */
export function createFakeDonglePair(opts: FakeDonglePairOptions = {}): {
  linkFactory: DongleLinkFactory;
  device: FakeDevicePort;
  /** The link instance once the factory has been called (tests peek at stats). */
  link: () => FakeDongleLink | null;
} {
  const cfg: Required<FakeDonglePairOptions> = {
    chunk: opts.chunk ?? 64,
    hooks: opts.hooks ?? {},
    now: opts.now ?? (() => Date.now()),
  };
  let link: FakeDongleLink | null = null;
  const device = new FakeDevicePort(
    (chunk) => link?._fromDevice(chunk),
    (err) => link?._die(err),
    cfg,
  );
  const linkFactory: DongleLinkFactory = (o) => {
    link = new FakeDongleLink(o, cfg);
    link._device = device;
    return link;
  };
  return { linkFactory, device, link: () => link };
}
