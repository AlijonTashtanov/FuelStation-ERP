import { Injectable, Logger } from '@nestjs/common';
import { SerialPort } from 'serialport';
import { FRAME_LENGTH, SOH, STX, ETX } from '../protocol/uzsg1';
import { TrkDriver } from './driver.interface';

export interface SerialDriverOptions {
  path: string;          // e.g. 'COM3'
  baudRate?: 2400 | 4800 | 9600;
  /** Fired ONCE when the port dies unexpectedly (USB unplug, adapter reset,
   *  device re-enumeration) — NOT on an intentional close(). Lets the owner
   *  tear down and trigger a reconnect instead of polling a dead fd forever. */
  onClose?: (err?: Error) => void;
}

@Injectable()
export class SerialDriver implements TrkDriver {
  private readonly log = new Logger(SerialDriver.name);
  private port?: SerialPort;
  private rxBuffer = Buffer.alloc(0);
  /** Set while close() runs so the resulting 'close' event isn't treated as an
   *  unexpected disconnect. */
  private closing = false;
  /** Guards onClose against double-firing (error + close for the same death). */
  private closeNotified = false;
  private pending?: {
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  };

  constructor(private readonly opts: SerialDriverOptions) {}

  async open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const port = new SerialPort(
        {
          path: this.opts.path,
          baudRate: this.opts.baudRate ?? 9600,
          dataBits: 8,
          stopBits: 1,
          parity: 'none',
          autoOpen: false
        },
        (err) => {
          if (err) return reject(err);
        }
      );

      port.on('data', (chunk: Buffer) => this.onData(chunk));
      port.on('error', (err) => {
        this.log.error(`port error: ${err.message}`);
        // An error that leaves the port closed IS a disconnect — surface it.
        if (!port.isOpen) this.notifyClose(err);
      });
      // serialport emits 'close' on physical disconnect (with a Disconnect err).
      port.on('close', (err?: Error | null) => {
        if (this.closing) return; // our own close() — expected
        this.log.warn(`port ${this.opts.path} closed unexpectedly${err ? `: ${err.message}` : ''}`);
        this.notifyClose(err ?? undefined);
      });

      port.open((err) => {
        if (err) return reject(err);
        this.port = port;
        this.log.log(`SerialDriver opened on ${this.opts.path} @ ${this.opts.baudRate ?? 9600}`);
        resolve();
      });
    });
  }

  /** Tear down on unexpected death: reject any in-flight request and tell the
   *  owner (once) so it can reconnect. */
  private notifyClose(err?: Error): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      clearTimeout(p.timer);
      p.reject(err ?? new Error('serial port closed'));
    }
    // Release the OS handle on unexpected death so the owner's reconnect open()
    // doesn't hit "Access denied / busy" (a lingering fd is why a USB↔COM glitch
    // otherwise needs a full process restart to recover). Edge replacement for
    // the agent's serial recovery.
    try {
      const p = this.port;
      if (p) {
        p.removeAllListeners('data');
        if (p.isOpen) p.close(() => {});
        else (p as unknown as { destroy?: () => void }).destroy?.();
      }
    } catch {
      /* best-effort handle release */
    }
    this.opts.onClose?.(err);
  }

  async close(): Promise<void> {
    this.closing = true;
    if (!this.port || !this.port.isOpen) return;
    return new Promise((resolve, reject) => {
      this.port!.close((err) => (err ? reject(err) : resolve()));
    });
  }

  async request(frame: Buffer, timeoutMs = 2000): Promise<Buffer> {
    if (!this.port || !this.port.isOpen) {
      throw new Error('Serial port not open');
    }
    if (this.pending) {
      // Don't block: drop the stale pending and proceed with new request.
      const stale = this.pending;
      this.pending = undefined;
      clearTimeout(stale.timer);
      stale.reject(new Error('preempted by next request'));
    }

    this.rxBuffer = Buffer.alloc(0);

    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        const buf = this.rxBuffer;
        this.pending = undefined;
        // A full, SOH-aligned frame already resolves in onData; reaching the
        // timeout means only noise or a partial frame arrived. Returning that
        // would let a misframed reply masquerade as a status (e.g. a phantom
        // "code 25") — reject with the raw bytes so the caller logs a clean error.
        if (buf.length > 0) {
          reject(new Error(`TRK partial reply (${buf.length}/${FRAME_LENGTH} bytes) after ${timeoutMs}ms`));
        } else {
          reject(new Error(`TRK reply timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pending = { resolve, reject, timer };

      this.port!.write(frame, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending = undefined;
          reject(err);
          // A failed write is proof the link is (probably) dead — a flaky USB↔COM
          // adapter that drops mid-write (GetOverlappedResult error 433,
          // ERROR_DEVICE_NOT_CONNECTED) frequently NEVER emits a 'close', so the
          // reconnect must not wait for one. Tear down + notify so the owner
          // reconnects (10s bus sweep) instead of retrying a dead fd forever.
          // Idempotent (closeNotified guard) — a real 'close' later is a no-op.
          this.notifyClose(err);
        }
      });
    });
  }

  /** Send a BREAK signal (line low for ~250ms). Some firmware uses BREAK to enter service mode. */
  async sendBreak(durationMs = 250): Promise<void> {
    if (!this.port || !this.port.isOpen) throw new Error('Serial port not open');
    return new Promise((resolve, reject) => {
      this.port!.set({ brk: true }, (err) => {
        if (err) return reject(err);
        setTimeout(() => {
          this.port!.set({ brk: false }, (e2) => e2 ? reject(e2) : resolve());
        }, durationMs);
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);

    // Resync on SOH before cutting any frame. A flaky USB↔COM adapter can emit a
    // stray byte on open / line-toggle, or two pumps on a shared bus can collide;
    // taking bytes[0..23) blindly would then shift every field by one and surface
    // garbage in the status-code position (the phantom "code 25"). So: drop noise
    // up to the first SOH, require the STX/ETX markers to line up, and only then
    // hand a frame up. CRC is still verified by decode() in the protocol layer.
    for (;;) {
      const soh = this.rxBuffer.indexOf(SOH);
      if (soh < 0) {
        // No frame start buffered — everything so far is noise.
        this.rxBuffer = Buffer.alloc(0);
        return;
      }
      if (soh > 0) {
        this.log.warn(`dropped ${soh} pre-SOH byte(s)`);
        this.rxBuffer = this.rxBuffer.subarray(soh);
      }
      if (this.rxBuffer.length < FRAME_LENGTH) return; // wait for the rest

      // A byte that merely equals SOH inside noise isn't a real frame start —
      // skip it and resync rather than consuming 23 bytes from the wrong offset.
      if (this.rxBuffer[4] !== STX || this.rxBuffer[FRAME_LENGTH - 2] !== ETX) {
        this.rxBuffer = this.rxBuffer.subarray(1);
        continue;
      }

      const frame = this.rxBuffer.subarray(0, FRAME_LENGTH);
      this.rxBuffer = this.rxBuffer.subarray(FRAME_LENGTH);

      if (this.pending) {
        const p = this.pending;
        this.pending = undefined;
        clearTimeout(p.timer);
        p.resolve(frame);
      } else {
        this.log.warn(`unsolicited frame discarded (${frame.length}B)`);
      }
    }
  }
}
