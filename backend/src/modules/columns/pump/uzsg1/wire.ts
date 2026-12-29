/**
 * The single validated exchange point with a UZSG-1 pump.
 *
 * Every request/reply in v2 flows through `Uzsg1Wire.exchange()`, which
 * validates THREE things v1 only checked on some paths:
 *   1. CRC          — a garbled frame is never surfaced as a status
 *   2. command echo — a stale reply from an earlier timed-out request (the
 *                     "2000020 L lifetime" / phantom-code incidents) is
 *                     rejected instead of being parsed as this reply
 *   3. TRK address  — a reply from another pump on a shared bus is rejected
 *
 * Framing/encoding stays in `protocol/uzsg1.ts` (native codec — do not inline
 * any wire literals here). Serialisation of exchanges is NOT this layer's job:
 * the actor's mailbox guarantees one logical operation at a time.
 */
import { Logger } from '@nestjs/common';
import { decode, encode, trkNoHex, type TrkFrame } from '../../protocol/uzsg1';
import type { ITransport } from '../transport/transport';

/** Field-proven timeouts (v1 values, live-verified on the АСКА-02 rig). */
export const TIMEOUT_DEFAULT_MS = 600;
export const TIMEOUT_COUNTER_MS = 1500;
export const TIMEOUT_SET_PRICE_MS = 2000;
/** Button-mode sequence (Ostanov / Sbros / cmd '8' / read-back Test) — aska02
 *  parity: it waited 2 s for every frame. */
export const TIMEOUT_BUTTON_MODE_MS = 2000;

export type WireFail = 'no-transport' | 'transport' | 'crc' | 'bad-echo' | 'echo';

export type WireResult =
  | { ok: true; frame: TrkFrame; tx: string; rx: string }
  | { ok: false; fail: WireFail; error: string; tx: string; frame?: TrkFrame; rx?: string };

export class Uzsg1Wire {
  private readonly log = new Logger('Uzsg1Wire');
  private readonly trkNo: string;

  constructor(
    private readonly getTransport: () => ITransport | null,
    address: number,
    private readonly label: string,
  ) {
    this.trkNo = trkNoHex(address);
  }

  /** Send one command frame and return the validated reply. Never throws. */
  async exchange(
    command: string,
    price = '000000',
    volume = '000000',
    timeoutMs = TIMEOUT_DEFAULT_MS,
  ): Promise<WireResult> {
    const txBuf = encode({ trkNo: this.trkNo, command, price, volume, error: '00', code: '00' });
    const tx = txBuf.toString('hex');
    const transport = this.getTransport();
    if (!transport) return { ok: false, fail: 'no-transport', error: 'not connected', tx };

    let rxBuf: Buffer;
    try {
      rxBuf = await transport.request(txBuf, timeoutMs);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log.debug(`RX[${command}] ${this.label} failed: ${error}`);
      return { ok: false, fail: 'transport', error, tx };
    }
    const rx = rxBuf.toString('hex');

    // Loopback guard: a mis-wired / echo-back USB adapter returns OUR OWN
    // bytes, which pass CRC (we computed it) and the command/address echo —
    // the only tell is byte-identity. A real reply always differs (the pump
    // sets the code field to a live status 01–07; we send '00'). Without this
    // an echoing adapter "handshakes" and the column shows connected to
    // nothing.
    if (rx === tx) {
      return { ok: false, fail: 'echo', error: 'adapter echoed our own frame back (loopback)', tx, rx };
    }

    let frame: TrkFrame;
    let crcOk: boolean;
    try {
      ({ frame, crcOk } = decode(rxBuf));
    } catch {
      return { ok: false, fail: 'crc', error: `undecodable reply (${rxBuf.length}B)`, tx, rx };
    }
    if (!crcOk) {
      return { ok: false, fail: 'crc', error: `CRC fail (${rxBuf.length}B)`, tx, frame, rx };
    }
    // Stale-reply guard: the pump always echoes the command char and its own
    // address. Anything else is a late frame from a previous request or
    // another pump — proves nothing about THIS request.
    if (frame.command !== command || frame.trkNo.toUpperCase() !== this.trkNo) {
      return {
        ok: false,
        fail: 'bad-echo',
        error: `stale reply: echoed cmd='${frame.command}' trk='${frame.trkNo}' (want '${command}'/'${this.trkNo}')`,
        tx,
        frame,
        rx,
      };
    }
    return { ok: true, frame, tx, rx };
  }
}
