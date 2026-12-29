/**
 * Edge ↔ dongle wire protocol — the pure codec (azs-erp-firmware/PROTOCOL.md v1.0).
 *
 * No I/O, no timers, no logging. Byte layout, CRC, a resynchronising stream
 * parser and the typed payload readers/writers shared by the proxy
 * (`DonglePumpDriver`), the TypeScript reference dongle and the tests. Every
 * constant here is normative: the C firmware carries the same numbers.
 *
 *   ┌──────┬─────┬─────┬─────┬──────────────┬───────────┐
 *   │ 0xA5 │ LEN │ SEQ │ OP  │ PAYLOAD[LEN] │ CRC16 lo,hi│   CRC-16/CCITT-FALSE over LEN..PAYLOAD
 *   └──────┴─────┴─────┴─────┴──────────────┴───────────┘
 *
 * All multi-byte integers are little-endian.
 */
import type { ButtonMode, LiveState } from '../pump-events';

// ─── Constants ──────────────────────────────────────────────────────────────

// major.minor — v1.1 adds SET_BUTTON_MODE (2026-09-25); v1.3 adds the operator's dose and the
// sum dose (2026-10-05, azs-erp-firmware-hybrid docs/PROTOCOL-A5.md §17). Only the major must
// match a device's; every feature past v1.0 is gated on its own capability bit (Caps).
export const PROTO_VERSION = 0x0108; // v1.8 — READ_COUNTERS flags bit 1 appends the 902 as u64 (cap COUNTERS_WIDE, PROTOCOL-A5 §20); v1.7 = the firmware update's trial / rollback (UPDATE_STATUS trial · attempt; v1.6 = UPDATE_* 0x20-0x24)
export const FRAME_START = 0xa5;
export const FRAME_MAX_PAYLOAD = 247;
export const FRAME_OVERHEAD = 6; // START LEN SEQ OP + CRC16
export const FRAME_MAX = FRAME_MAX_PAYLOAD + FRAME_OVERHEAD;
export const INTERBYTE_GAP_MS = 50;
export const SNAPSHOT_LEN = 16;
export const WIRE_FAIL_LEN = 6;
export const UID_LEN = 12;
export const STATS_COUNT = 12;
export const MAX_LOG_ARGS = 6;
/** A "no status code" marker in u8 code fields. */
export const CODE_NONE = 0xff;

/** Requests (host → dongle). Response OP = request OP | RESPONSE_FLAG. */
export const Op = {
  HELLO: 0x01,
  ATTACH: 0x02,
  DETACH: 0x03,
  KEEPALIVE: 0x04,
  GET_STATS: 0x05,
  START_FILL: 0x10,
  STOP: 0x11,
  RESUME: 0x12,
  SBROS: 0x13,
  CLOSE_SHIFT: 0x14,
  PREVIEW_LOAD: 0x15,
  PREVIEW_CLEAR: 0x16,
  SET_PRICE: 0x17,
  SEED_PRICE: 0x18,
  SET_LEDGER_PRICE: 0x19,
  TEST: 0x1a,
  READ_COUNTERS: 0x1b,
  READ_REGISTERS: 0x1c,
  SET_BUTTON_MODE: 0x1d, // v1.1 — the pult's 111 / 222 / 333
  PREVIEW_LOAD_SUM: 0x1e, // v1.3 — preview a SUM dose (caps.SUM_DOSE)
  RESET_SHIFT_COUNTER: 0x1f, // v1.5 — the pult's 901 (shift litres) → 0 alone (caps.SHIFT_COUNTER)
  UPDATE_BEGIN: 0x20, // v1.6 — the 64 B .pbfw header: erases the staging sector, DETACHED only (caps.FW_UPDATE)
  UPDATE_CHUNK: 0x21, // v1.6 — offset u32 · ≤ 240 B of ciphertext, in order
  UPDATE_END: 0x22, // v1.6 — the 64 B signature: the board verifies the staged image
  UPDATE_APPLY: 0x23, // v1.6 — answers, then resets into the boot which installs it
  UPDATE_STATUS: 0x24, // v1.6 — staging state + the boot's last verdict
  SIM_ATTACH: 0x30,
  SIM_STATUS: 0x31,
} as const;
export type Op = (typeof Op)[keyof typeof Op];
export const RESPONSE_FLAG = 0x40;

/** Events (dongle → host). */
export const Ev = {
  CONNECTED: 0x80,
  DISCONNECTED: 0x81,
  LOST: 0x82,
  TICK: 0x83,
  COMPLETED: 0x84,
  ORDER_VOID: 0x85,
  LOG: 0x86,
  OPERATOR_DOSE: 0x87, // v1.3 — a dose on the column that is not ours (caps.OPERATOR_DOSE)
  SIM_WIRE: 0x88,
} as const;
export type Ev = (typeof Ev)[keyof typeof Ev];

export const isRequestOp = (op: number): boolean => op >= 0x01 && op <= 0x3f;
export const isResponseOp = (op: number): boolean => op >= 0x41 && op <= 0x7f;
export const isEventOp = (op: number): boolean => op >= 0x80 && op <= 0xbf;

/** Response header RESULT byte (PROTOCOL.md §8 table A). */
export const Result = {
  OK: 0,
  ERR_UNKNOWN_OP: 1,
  ERR_BAD_LENGTH: 2,
  ERR_NOT_ATTACHED: 3,
  ERR_ALREADY_ATTACHED: 4,
  ERR_BAD_PARAM: 5,
  ERR_NO_PUMP_REPLY: 6,
  ERR_NOT_CONNECTED: 7,
  ERR_ALREADY_FILLING: 8,
  ERR_TWO_TARGETS: 9,
  ERR_RESUME_COMPLETED: 10,
  ERR_NOTHING_TO_RESUME: 11,
  ERR_UNSUPPORTED: 12,
  ERR_BUSY: 13,
} as const;
export type Result = (typeof Result)[keyof typeof Result];

/** Body-level error ids for `{ ok: false, error }` results (§8 table B). */
export const ErrId = {
  NONE: 0,
  NOT_CONNECTED: 20,
  LITERS_NOT_POSITIVE: 21,
  LITERS_TOO_LARGE: 22,
  FILL_IN_PROGRESS: 23,
  FILL_ON_TABLO: 24,
  PRICE_OUT_OF_RANGE: 25,
  WIRE: 26,
  SBROS_NOT_CONFIRMED: 27,
  COUNTERS_NOT_IDLE: 28,
  COUNTERS_LEFT_IDLE: 29,
  COUNTERS_DEAD: 30,
  NOT_IDLE: 31, // v1.1: SET_BUTTON_MODE refused before any write
  COUNTERS_RANGE: 32, // fw 0.18: the 902 is past the u32 hundredths field (> 42 949 672.95 L) and this read did not ask the wide reply (v1.8)
} as const;
export type ErrId = (typeof ErrId)[keyof typeof ErrId];

/** Link (wire exchange) failure classes (§8 table C). */
export const WireFailKind = {
  NONE: 0,
  TIMEOUT: 1,
  TRANSPORT: 2,
  CRC: 3,
  UNDECODABLE: 4,
  BAD_ECHO: 5,
  ECHO: 6,
  NO_TRANSPORT: 7,
  /** Link: bytes arrived but no full frame before the timeout. */
  PARTIAL: 8,
} as const;
export type WireFailKind = (typeof WireFailKind)[keyof typeof WireFailKind];

/** INFO capability bits (§13). */
export const Caps = {
  NATIVE_SESSION: 1 << 0,
  TRANSPARENT: 1 << 1,
  SIM_HOOKS: 1 << 2,
  STATS: 1 << 3,
  CONTINUITY: 1 << 4,
  DTR_DETECT: 1 << 5,
  BUTTON_MODE: 1 << 6, // v1.1: SET_BUTTON_MODE answered + snapshot bits 6–7 meaningful (fw 0.04+)
  PULT_LINK: 1 << 7, // v1.2: the column is reached through the pult's bus (the pult bridge)
  OPERATOR_DOSE: 1 << 8, // v1.3: EVT OPERATOR_DOSE — the dose the operator set on the keypad / the TRK
  SUM_DOSE: 1 << 9, // v1.3: START_FILL flag SUM_DOSE + PREVIEW_LOAD_SUM — the column doses by sum
  SHIFT_COUNTER: 1 << 10, // v1.5: READ_COUNTERS flags bit 0 reads the pult's 901 into shiftVolume, CLOSE_SHIFT flags bit 0 resets it after the Sbros, RESET_SHIFT_COUNTER resets it alone
  FW_UPDATE: 1 << 11, // v1.6: the board carries the boot and a staging sector — UPDATE_* answered (PROTOCOL-A5 §19)
  COUNTERS_WIDE: 1 << 12, // v1.8: READ_COUNTERS flags bit 1 → the reply ends with the 902 as u64 hundredths — a totalizer of any size (PROTOCOL-A5 §20)
} as const;

/** START_FILL `flags` bits (§6; bit 3 is v1.3 and honoured only with caps.SUM_DOSE). */
export const FillFlag = {
  HAS_LITERS: 1 << 0,
  HAS_AMOUNT: 1 << 1,
  HAS_SAFETY_CAP: 1 << 2,
  SUM_DOSE: 1 << 3,
} as const;

/** EVT OPERATOR_DOSE body codes (v1.3): `state u8 · unit u8 · value u32`. */
export const OperatorDoseState = { NONE: 0, ENTRY: 1, FILL: 2 } as const;
/** `value` is millilitres for LITERS, so'm for SUM. */
export const OperatorDoseUnit = { LITERS: 0, SUM: 1 } as const;

/** READ_COUNTERS `flags` (v1.5, an optional body byte; absent = the 902 alone, as before). */
export const CountersFlag = {
  WITH_SHIFT: 1 << 0,
  WIDE: 1 << 1, // v1.8 (caps.COUNTERS_WIDE): append the 902 as u64 — the u32 pair saturates at 0xFFFFFFFF past 42 949 672.95 L
} as const;
/** CLOSE_SHIFT `flags` (v1.5, an optional body byte; absent = the Sbros alone, as before). */
export const CloseShiftFlag = { RESET_SHIFT: 1 << 0 } as const;

/** Board ids in INFO. */
export const Board = { UNKNOWN: 0, F103C8: 1, F411CE: 2, TS_REFERENCE: 0xfe } as const;

/** Snapshot flag bits (§4). */
export const SnapFlag = {
  HAS_FILL_ON_TABLO: 1 << 0,
  DOSE_ARMED: 1 << 1,
  IS_PULT_FILL: 1 << 2,
  PUMP_PRICE_FROM_WIRE: 1 << 3,
  ATTACHED: 1 << 4,
  PUMP_SILENT_WARN: 1 << 5,
} as const;

/** Snapshot flag bits 6–7 (v1.1): the column's local-button mode, latched by the
 *  dongle from every code-05 poll reply. 0 = not reported yet. */
export const SNAP_BUTTON_MODE_SHIFT = 6;
export const SNAP_BUTTON_MODE_MASK = 3 << SNAP_BUTTON_MODE_SHIFT;
/** Wire codes of the local-button mode (the pult's 111 / 222 / 333) ↔ the API values. */
export const BUTTON_MODES_BY_CODE: readonly (ButtonMode | null)[] = [null, 'enable', 'disable', 'block'];
export const buttonModeCode = (mode: ButtonMode): number => BUTTON_MODES_BY_CODE.indexOf(mode);
export const buttonModeOfSnapshotFlags = (flags: number): ButtonMode | null =>
  BUTTON_MODES_BY_CODE[(flags & SNAP_BUTTON_MODE_MASK) >>> SNAP_BUTTON_MODE_SHIFT] ?? null;

export const LIVE_STATES: readonly LiveState[] = ['idle', 'filling', 'paused', 'error'];
export const liveStateCode = (s: LiveState): number => LIVE_STATES.indexOf(s);

export const FSM_KINDS = [
  'unknown',
  'idle',
  'previewArmed',
  'pultArming',
  'erpArmed',
  'filling',
  'paused',
  'retained',
  'fault',
] as const;
export type FsmKindName = (typeof FSM_KINDS)[number];
export const fsmKindCode = (k: FsmKindName): number => FSM_KINDS.indexOf(k);

export const COMPLETION_REASONS = ['target', 'manual_stop', 'error', 'pult_initiated'] as const;
export type CompletionReasonName = (typeof COMPLETION_REASONS)[number];

export const LOG_LEVELS = ['log', 'warn', 'error'] as const;
export type LogLevelName = (typeof LOG_LEVELS)[number];

export const LostCause = { PORT: 0, SILENT: 1 } as const;

/** LOG message ids (§9). Texts live on the host (dongle-texts.ts). */
export const MsgId = {
  PULT_REGISTER_CONTINUED: 1,
  DOSE_CAP_REACHED: 2,
  PULT_FILL_STARTED: 3,
  RECOVERED_FOUND: 4,
  PULT_FILL_STARTED_ARMED: 5,
  PREVIEW_PUSKD: 6,
  ERP_DOSE_STALL: 7,
  ARMED_DOSE_CLEARED: 8,
  PHYSICAL_SBROS_COMPLETE: 9,
  ERP_FILL_VOID_0L: 10,
  AVARIYA_MID_FILL: 11,
  PULT_FILL_RESUMED: 12,
  REPLAY_GUARD: 13,
  RECOVERED_CONTINUED: 14,
  RECOVERED_CLEARED: 15,
  LEFT_AVARIYA: 16,
  POLL_FAILURES_5: 22,
  PUMP_NOT_ANSWERING: 23,
  PUMP_REPLYING_AGAIN: 24,
  WIRE_PRICE_CHANGED: 25,
  WIRE_PRICE_TRANSIENT: 26,
  DOSE_NOT_CONFIRMED_ARMED: 27,
  ERP_SBROS_FAILED: 28,
  ERP_SBROS_OK: 29,
  SBROS_REJECTED_PUMPING: 30,
  STILL_PUMPING_AFTER_SBROS: 31,
  CLOSE_SHIFT_RETRY: 32,
  CLOSE_SHIFT_RESULT: 33,
  PREVIEW_WATCHDOG: 34,
  SET_PRICE_OUT_OF_RANGE: 35,
  SET_PRICE_RESULT: 36,
  BUTTON_MODE_RESULT: 37, // v1.1
  SUM_DOSE_AS_LITERS: 49, // v1.3 — a sum dose was asked but the prices differ: typed as litres
  SHIFT_RESET: 50, // v1.5 — the pult's 901 reset: [ok, litres before (cl), reason 0 done · 1 key · 2 no message · 3 not confirmed]
  COLUMN_HEAD: 51, // fw 0.16 — the pult bridge: the head byte that opens the column's messages (0x13 / 0x10 / 0x00 seen), once per attach
  COUNTERS_RANGE: 52, // fw 0.18 — a 902 past the u32 field: [hi u32, lo u32] of the hundredths
} as const;

/** Host-side request timeouts, ms, measured from send (§10). */
export const REQUEST_TIMEOUT_MS: Record<Op, number> = {
  // No pump traffic of their own, but a request that lands while the dongle is mid-exchange with the pump
  // waits behind it (≤ 600 ms) — the SEED_PRICE lesson below. GET_STATS now runs every 10 s while attached
  // (the session watchdog) and HELLO can meet a dongle still polling for a previous host (the ATTACH
  // takeover), so 500 ms would drop healthy links.
  [Op.HELLO]: 2500,
  [Op.ATTACH]: 4000,
  [Op.DETACH]: 1000,
  [Op.KEEPALIVE]: 0, // no response
  [Op.GET_STATS]: 2500,
  [Op.START_FILL]: 15000,
  [Op.STOP]: 3000,
  [Op.RESUME]: 3000,
  [Op.SBROS]: 8000,
  [Op.CLOSE_SHIFT]: 40000,
  [Op.PREVIEW_LOAD]: 4000,
  [Op.PREVIEW_CLEAR]: 4000,
  [Op.SET_PRICE]: 4000,
  // No pump traffic of their own, but the dongle runs one job at a time: sent right after ATTACH they
  // wait behind a poll that blocks on the pump (≤ 600 ms per exchange). 500 ms dropped a healthy
  // К ПК 0.04 link three times at a station restart (2026-11-07, the reply came late as 0x58).
  [Op.SEED_PRICE]: 2500,
  [Op.SET_LEDGER_PRICE]: 2500,
  [Op.TEST]: 2500,
  [Op.READ_COUNTERS]: 25000,
  [Op.READ_REGISTERS]: 25000,
  [Op.SET_BUTTON_MODE]: 10000, // Test 600 + 4 × 2000 (Ostanov, Sbros, magic, Test) + margin
  [Op.PREVIEW_LOAD_SUM]: 4000, // as PREVIEW_LOAD
  [Op.RESET_SHIFT_COUNTER]: 8000, // the key spacing + three keys × 1.5 s + one retry
  [Op.UPDATE_BEGIN]: 10000, // the staging erase stalls the board 1-2 s
  [Op.UPDATE_CHUNK]: 2000,
  [Op.UPDATE_END]: 10000, // the Ed25519 verify on the board (~ 0.5 s at 72 MHz)
  [Op.UPDATE_APPLY]: 2000,
  [Op.UPDATE_STATUS]: 2000,
  [Op.SIM_ATTACH]: 1000,
  [Op.SIM_STATUS]: 1000,
};

/** v1.6 — UPDATE_CHUNK data bytes per request (PROTOCOL-A5 §19: 4 ≤ n ≤ 240, n % 4 = 0). */
export const FWUP_CHUNK_MAX = 240;

/** v1.6 — the `err` byte every UPDATE_* response body starts with (0 = done). */
export const FwupErr = {
  OK: 0,
  MAGIC: 1,
  HDRVER: 2,
  CHIP: 3,
  LEN: 4,
  RESERVED: 5,
  SIG: 6,
  FLASH: 0x10,
  SEQUENCE: 0x11,
  NOT_OPEN: 0x12,
  NOT_STAGED: 0x13,
  /** v1.7: the version this board rolled back earlier (its app record remembers it) — refused before anything is erased. */
  ROLLED_BACK: 0x14,
} as const;
export function fwupErrText(err: number): string {
  const name = (Object.entries(FwupErr).find(([, v]) => v === err) ?? ['?'])[0];
  return `err ${err} (${name})`;
}

// ─── CRC ────────────────────────────────────────────────────────────────────

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no xorout.
 *  crc16("123456789") === 0x29B1. */
export function crc16(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffff;
  for (let i = start; i < end; i++) {
    c ^= buf[i]! << 8;
    for (let k = 0; k < 8; k++) {
      c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
    }
  }
  return c;
}

// ─── Frames ─────────────────────────────────────────────────────────────────

export interface Frame {
  seq: number;
  op: number;
  payload: Buffer;
}

export class FrameError extends Error {}

/** Build one frame. Throws on an oversized payload (a programming error). */
export function encodeFrame(seq: number, op: number, payload: Uint8Array = EMPTY): Buffer {
  if (payload.length > FRAME_MAX_PAYLOAD) {
    throw new FrameError(`payload too long (${payload.length} > ${FRAME_MAX_PAYLOAD})`);
  }
  if (seq < 0 || seq > 0xff || op < 0 || op > 0xff) throw new FrameError('seq/op out of range');
  const out = Buffer.allocUnsafe(FRAME_OVERHEAD + payload.length);
  out[0] = FRAME_START;
  out[1] = payload.length;
  out[2] = seq;
  out[3] = op;
  out.set(payload, 4);
  const c = crc16(out, 1, 4 + payload.length);
  out[4 + payload.length] = c & 0xff;
  out[5 + payload.length] = c >>> 8;
  return out;
}

const EMPTY = new Uint8Array(0);

export interface FrameParserStats {
  frames: number;
  /** Bytes skipped while hunting for a start byte. */
  noiseBytes: number;
  badCrc: number;
  badLength: number;
  gapAborts: number;
}

/**
 * Resynchronising stream parser (PROTOCOL.md §2). Feed it chunks with a
 * timestamp; it returns every complete, CRC-valid frame. On a CRC or length
 * error it discards ONE byte (the start byte) and rescans from the next, so a
 * corrupted frame never swallows the frame behind it. A partial frame older
 * than `gapMs` is dropped when the next bytes arrive (or on `flushGap`).
 */
export class FrameParser {
  readonly stats: FrameParserStats = { frames: 0, noiseBytes: 0, badCrc: 0, badLength: 0, gapAborts: 0 };
  private buf: Buffer = Buffer.alloc(0);
  private lastByteAt = 0;

  constructor(private readonly gapMs: number = INTERBYTE_GAP_MS) {}

  /** Bytes of an incomplete frame currently held. */
  get pending(): number {
    return this.buf.length;
  }

  /** Drop a stale partial frame. Returns true when something was dropped. */
  flushGap(nowMs: number): boolean {
    if (this.buf.length > 0 && nowMs - this.lastByteAt > this.gapMs) {
      this.buf = Buffer.alloc(0);
      this.stats.gapAborts++;
      return true;
    }
    return false;
  }

  push(chunk: Uint8Array, nowMs: number): Frame[] {
    if (chunk.length === 0) return [];
    this.flushGap(nowMs);
    this.lastByteAt = nowMs;
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
    const out: Frame[] = [];
    for (;;) {
      // Hunt for the start byte; everything before it is noise.
      const start = this.buf.indexOf(FRAME_START);
      if (start < 0) {
        this.stats.noiseBytes += this.buf.length;
        this.buf = Buffer.alloc(0);
        return out;
      }
      if (start > 0) {
        this.stats.noiseBytes += start;
        this.buf = this.buf.subarray(start);
      }
      if (this.buf.length < 4) return out; // need LEN SEQ OP
      const len = this.buf[1]!;
      if (len > FRAME_MAX_PAYLOAD) {
        this.stats.badLength++;
        this.buf = this.buf.subarray(1); // drop the start byte, rescan
        continue;
      }
      const total = FRAME_OVERHEAD + len;
      if (this.buf.length < total) return out; // partial — wait (gap rule applies)
      const want = this.buf[4 + len]! | (this.buf[5 + len]! << 8);
      if (crc16(this.buf, 1, 4 + len) !== want) {
        this.stats.badCrc++;
        this.buf = this.buf.subarray(1);
        continue;
      }
      out.push({ seq: this.buf[2]!, op: this.buf[3]!, payload: Buffer.from(this.buf.subarray(4, 4 + len)) });
      this.stats.frames++;
      this.buf = this.buf.subarray(total);
      if (this.buf.length === 0) {
        this.buf = Buffer.alloc(0);
        return out;
      }
    }
  }
}

// ─── Payload readers / writers ──────────────────────────────────────────────

const U32_MAX = 0xffffffff;

export class Writer {
  private parts: number[] = [];

  u8(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new RangeError(`u8 out of range: ${v}`);
    this.parts.push(v);
    return this;
  }
  u16(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new RangeError(`u16 out of range: ${v}`);
    this.parts.push(v & 0xff, v >>> 8);
    return this;
  }
  u32(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > U32_MAX) throw new RangeError(`u32 out of range: ${v}`);
    this.parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  bytes(b: Uint8Array): this {
    for (const x of b) this.parts.push(x);
    return this;
  }
  /** Fixed-width ASCII, NUL-padded / truncated to `len`. */
  ascii(s: string, len: number): this {
    for (let i = 0; i < len; i++) this.parts.push(i < s.length ? s.charCodeAt(i) & 0x7f : 0);
    return this;
  }
  get length(): number {
    return this.parts.length;
  }
  toBuffer(): Buffer {
    return Buffer.from(this.parts);
  }
}

export class Reader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }
  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new FrameError(`short payload: need ${n} more at ${this.pos}/${this.buf.length}`);
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n: number): Buffer {
    this.need(n);
    const b = Buffer.from(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    return b;
  }
  ascii(len: number): string {
    const b = this.bytes(len);
    const end = b.indexOf(0);
    return b.subarray(0, end < 0 ? len : end).toString('ascii');
  }
  /** Reject trailing garbage — a length mismatch is a protocol error. */
  /** v1.8: a little-endian u64 as a JS number — exact below 2^53 (90 071 992 547 409.91 L in hundredths). */
  u64(): number {
    this.need(8);
    const lo = this.buf.readUInt32LE(this.pos);
    const hi = this.buf.readUInt32LE(this.pos + 4);
    this.pos += 8;
    if (hi >= 0x200000) throw new Error('u64 beyond 2^53');
    return hi * 0x100000000 + lo;
  }
  expectEnd(): void {
    if (this.pos !== this.buf.length) throw new FrameError(`trailing ${this.buf.length - this.pos} byte(s) in payload`);
  }
}

// ─── Snapshot (§4) ──────────────────────────────────────────────────────────

export interface Snapshot {
  liveState: LiveState;
  flags: number;
  fsmKind: number;
  /** 0..99 or CODE_NONE. */
  lastCode: number;
  litersMl: number;
  amountSom: number;
  pumpPrice: number;
}

export const EMPTY_SNAPSHOT: Readonly<Snapshot> = Object.freeze({
  liveState: 'idle',
  flags: 0,
  fsmKind: 0,
  lastCode: CODE_NONE,
  litersMl: 0,
  amountSom: 0,
  pumpPrice: 0,
});

export function writeSnapshot(w: Writer, s: Snapshot): Writer {
  return w
    .u8(liveStateCode(s.liveState))
    .u8(s.flags & 0xff)
    .u8(s.fsmKind)
    .u8(s.lastCode)
    .u32(s.litersMl)
    .u32(s.amountSom)
    .u32(s.pumpPrice);
}

export function readSnapshot(r: Reader): Snapshot {
  const live = r.u8();
  if (live >= LIVE_STATES.length) throw new FrameError(`bad liveState ${live}`);
  return {
    liveState: LIVE_STATES[live]!,
    flags: r.u8(),
    fsmKind: r.u8(),
    lastCode: r.u8(),
    litersMl: r.u32(),
    amountSom: r.u32(),
    pumpPrice: r.u32(),
  };
}

// ─── wireFail (§8 table C) ──────────────────────────────────────────────────

export interface WireFail {
  kind: number;
  arg1: number;
  arg2: number;
}
export const NO_WIRE_FAIL: Readonly<WireFail> = Object.freeze({ kind: 0, arg1: 0, arg2: 0 });

export function writeWireFail(w: Writer, f: WireFail): Writer {
  return w.u8(f.kind).u16(f.arg1).u16(f.arg2).u8(0);
}
export function readWireFail(r: Reader): WireFail {
  const f = { kind: r.u8(), arg1: r.u16(), arg2: r.u16() };
  r.u8(); // pad
  return f;
}

// ─── Status code helpers ────────────────────────────────────────────────────

/** '05' → 5; undefined/garbage → CODE_NONE. */
export function codeToU8(code: string | undefined | null): number {
  if (code == null) return CODE_NONE;
  const n = Number(code);
  return Number.isInteger(n) && n >= 0 && n <= 99 ? n : CODE_NONE;
}
/** 5 → '05'; CODE_NONE → undefined. */
export function codeToStr(code: number): string | undefined {
  return code === CODE_NONE ? undefined : String(code).padStart(2, '0');
}
