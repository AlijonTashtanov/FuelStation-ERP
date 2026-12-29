/**
 * Wayne DART pump interface — the wire codec (pure functions, no I/O).
 *
 * Real-Tech RT-C dispensers carry a Bluesky LT-B Pro controller whose RS-485
 * port speaks, by keypad choice, the Bluesky protocol or "Wayne Dart (886)".
 * DART is the documented one, so that is what Benzin ERP drives.
 *
 * ── HONESTY NOTE ──────────────────────────────────────────────────────────
 * This file is written from the published DART framing (address 50h–6Fh,
 * control nibbles, TRANS/LNG transactions, CRC-16, ETX + FAh stop flag).
 * CONFIRMED on a real Real-Tech dispenser (2026-12-28, keypad value 6501,
 * 9600 8O1): POLL → EOT, and DATA blocks carrying DC1 status, e.g.
 * `50 30 01 01 05 5F 5F 03 FA` / `50 31 01 01 05 5E A3 03 FA` — that is the
 * dialect crc16-arc / low byte first. NOT yet exercised on hardware: every
 * master → pump command (authorize, preset, price, totals, reset, stop), the
 * DC2/DC3/DC101 layouts and the DLE rule. Two details differ
 * between descriptions of the protocol, so they are DETECTED at run time
 * instead of assumed (see `LinkDialect`):
 *   • the CRC-16 variant and its byte order on the wire;
 *   • which bytes get a DLE (10h) inserted before them.
 * The first frame that checks out under exactly one dialect locks it in.
 * Everything else here (command numbers, status codes, BCD layouts) is the
 * standard DART vocabulary; if a dispenser deviates, the hex trace
 * (DART_TRACE=on) shows the bytes to fix against.
 */

export const SF = 0xfa; // stop flag — ends every frame
export const ETX = 0x03; // precedes SF in a DATA frame
export const DLE = 0x10; // transparency escape

/** Address byte of pump `n` (1..32): 50h..6Fh. */
export const ADR_BASE = 0x50;
export const MAX_PUMPS = 32;
export const adrOf = (pump: number): number => ADR_BASE + pump - 1;
export const pumpOf = (adr: number): number => adr - ADR_BASE + 1;
export const isAdr = (b: number): boolean => b >= ADR_BASE && b < ADR_BASE + MAX_PUMPS;

/** High nibble of the control byte; the low nibble is the block sequence. */
export const Ctrl = {
  POLL: 0x20,
  DATA: 0x30,
  NAK: 0x50,
  EOT: 0x70,
  ACK: 0xc0,
  ACKPOLL: 0xe0,
} as const;

// ── Master → pump transactions (CDx) ────────────────────────────────────────
export const Cd = {
  COMMAND: 0x01, // CD1: one command byte (Dcc)
  ALLOWED_NOZZLES: 0x02, // CD2: nozzle numbers allowed for the next fill
  PRESET_VOLUME: 0x03, // CD3: 4 BCD bytes
  PRESET_AMOUNT: 0x04, // CD4: 4 BCD bytes
  PRICE_UPDATE: 0x05, // CD5: 3 BCD bytes per nozzle, nozzle 1 first
  REQUEST_TOTALS: 0x65, // CD101: one counter number
} as const;

/** CD1 command byte. */
export const Dcc = {
  RETURN_STATUS: 0x00,
  RETURN_PARAMETERS: 0x02,
  RETURN_IDENTITY: 0x03,
  RETURN_FILLING_INFO: 0x04,
  RESET: 0x05,
  AUTHORIZE: 0x06,
  STOP: 0x08,
  SWITCH_OFF: 0x0a,
} as const;

// ── Pump → master transactions (DCx) ────────────────────────────────────────
export const Dc = {
  STATUS: 0x01, // DC1: one status byte
  FILLING_INFO: 0x02, // DC2: volume (4 BCD) + amount (4 BCD)
  NOZZLE_PRICE: 0x03, // DC3: price (3 BCD) + nozzle byte
  ALARM: 0x05, // DC5: one alarm code
  PARAMETERS: 0x07,
  IDENTITY: 0x09,
  TOTALS: 0x65, // DC101: counter number + 5 BCD total (+ 2 more 5-byte totals)
} as const;

/** DC1 status byte. */
export const PumpStatus = {
  NOT_PROGRAMMED: 0x00, // no price loaded yet — needs CD5
  RESET: 0x01, // idle, ready for an authorize
  AUTHORIZED: 0x02, // released, waiting for the nozzle / first drop
  FILLING: 0x04,
  FILLING_COMPLETED: 0x05, // fill ended, figures held until RESET
  MAX_REACHED: 0x06, // preset reached, nozzle still out
  SWITCHED_OFF: 0x07,
} as const;

export const STATUS_NAMES: Record<number, string> = {
  0x00: 'NOT_PROGRAMMED',
  0x01: 'RESET',
  0x02: 'AUTHORIZED',
  0x04: 'FILLING',
  0x05: 'FILLING_COMPLETED',
  0x06: 'MAX_REACHED',
  0x07: 'SWITCHED_OFF',
};

// ── CRC-16 ──────────────────────────────────────────────────────────────────
export type CrcAlgo = 'kermit' | 'arc' | 'xmodem';

/** CRC-16 over `data`, initial value 0000h. kermit = CCITT polynomial
 *  (x16+x12+x5+1) bit-reflected; arc = x16+x15+x2+1 bit-reflected; xmodem =
 *  CCITT polynomial MSB-first. */
export function crc16(data: Uint8Array, algo: CrcAlgo): number {
  let crc = 0;
  if (algo === 'xmodem') {
    for (const b of data) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }
  const poly = algo === 'kermit' ? 0x8408 : 0xa001;
  for (const b of data) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ poly : crc >>> 1;
  }
  return crc & 0xffff;
}

/**
 * The two wire details that are detected, not assumed.
 *  - crc/lowFirst: which CRC-16 and which of its bytes goes out first;
 *  - dleAll: false → a DLE precedes only an FAh inside the block;
 *            true  → a DLE precedes FAh, 03h and 10h alike.
 */
export interface LinkDialect {
  crc: CrcAlgo;
  lowFirst: boolean;
  dleAll: boolean;
}

/** Tried in this order until one is confirmed. The first is what the real
 *  Real-Tech (Bluesky) controller speaks (2026-12-28): CRC-16/ARC, low byte
 *  first. It must stay first — that controller ACKs a block whatever its CRC,
 *  so the first guess is the one that goes out until the pump's own block
 *  corrects it. The second is the most widely described form (CCITT reflected). */
export const DIALECTS: ReadonlyArray<LinkDialect> = [
  { crc: 'arc', lowFirst: true, dleAll: false },
  { crc: 'kermit', lowFirst: true, dleAll: false },
  { crc: 'xmodem', lowFirst: false, dleAll: false },
  { crc: 'kermit', lowFirst: false, dleAll: false },
  { crc: 'xmodem', lowFirst: true, dleAll: false },
  { crc: 'arc', lowFirst: false, dleAll: false },
  { crc: 'kermit', lowFirst: true, dleAll: true },
  { crc: 'arc', lowFirst: true, dleAll: true },
  { crc: 'xmodem', lowFirst: false, dleAll: true },
];

export const dialectName = (d: LinkDialect): string =>
  `crc16-${d.crc}/${d.lowFirst ? 'low-first' : 'high-first'}/${d.dleAll ? 'dle-all' : 'dle-fa'}`;

// ── Transactions ────────────────────────────────────────────────────────────
export interface Transaction {
  trans: number;
  data: Buffer;
}

export function encodeTransactions(txs: Transaction[]): Buffer {
  return Buffer.concat(txs.map((t) => Buffer.concat([Buffer.from([t.trans, t.data.length]), t.data])));
}

/** Split a block body into transactions. Returns null when the TRANS/LNG chain
 *  does not land exactly on the end of the body (a corrupt or misframed block). */
export function decodeTransactions(body: Buffer): Transaction[] | null {
  const out: Transaction[] = [];
  let i = 0;
  while (i < body.length) {
    if (i + 2 > body.length) return null;
    const trans = body[i];
    const len = body[i + 1];
    if (i + 2 + len > body.length) return null;
    out.push({ trans, data: body.subarray(i + 2, i + 2 + len) });
    i += 2 + len;
  }
  return out;
}

// ── Frames ──────────────────────────────────────────────────────────────────
export function encodeShort(adr: number, ctrl: number, seq = 0): Buffer {
  return Buffer.from([adr, ctrl | (seq & 0x0f), SF]);
}

function escape(bytes: Buffer, dleAll: boolean): Buffer {
  const out: number[] = [];
  for (const b of bytes) {
    if (b === SF || (dleAll && (b === ETX || b === DLE))) out.push(DLE);
    out.push(b);
  }
  return Buffer.from(out);
}

/** ADR · CTRL · transactions · CRC · ETX · SF. The CRC covers ADR through the
 *  last transaction byte and is computed BEFORE DLE insertion. */
export function encodeData(adr: number, seq: number, txs: Transaction[], d: LinkDialect): Buffer {
  const head = Buffer.concat([Buffer.from([adr, Ctrl.DATA | (seq & 0x0f)]), encodeTransactions(txs)]);
  const crc = crc16(head, d.crc);
  const crcBytes = d.lowFirst ? [crc & 0xff, crc >>> 8] : [crc >>> 8, crc & 0xff];
  const inner = Buffer.concat([head.subarray(2), Buffer.from(crcBytes)]);
  return Buffer.concat([head.subarray(0, 2), escape(inner, d.dleAll), Buffer.from([ETX, SF])]);
}

export const nextSeq = (seq: number): number => (seq >= 15 ? 1 : seq + 1); // 0 only for the first block ever

/**
 * `encodeData`, but on a sequence number whose block holds no stop-flag byte
 * (FAh) — so no DLE is needed at all. The Real-Tech (Bluesky) controller has no
 * DLE: a block with an FA in its CRC is ACKed and then DROPPED, escaped or not
 * (hardware, 2026-12-28: price 14400 as block #2 → CRC FA 93 → ignored; the same
 * price as #3 → taken). It does not mind a skipped number, and a pump that does
 * speak DLE loses nothing by never being sent one. Only the CRC can hold an FA
 * in a master block (BCD data and command bytes cannot), so the next number or
 * two always gives a clean one; the escaped form is the fallback.
 */
export function encodeDataClean(
  adr: number,
  seq: number,
  txs: Transaction[],
  d: LinkDialect,
): { frame: Buffer; seq: number } {
  let s = seq;
  for (let i = 0; i < 4; i++, s = nextSeq(s)) {
    const frame = encodeData(adr, s, txs, d);
    if (!frame.subarray(2, frame.length - 2).includes(SF)) return { frame, seq: s };
  }
  return { frame: encodeData(adr, seq, txs, d), seq };
}

export interface ShortFrame {
  kind: 'short';
  adr: number;
  ctrl: number; // high nibble (Ctrl.*)
  seq: number;
  raw: Buffer;
}
export interface DataFrame {
  kind: 'data';
  adr: number;
  seq: number;
  transactions: Transaction[];
  dialect: LinkDialect;
  raw: Buffer;
}
export interface BadFrame {
  kind: 'bad';
  adr: number;
  reason: string;
  raw: Buffer;
}
export type Frame = ShortFrame | DataFrame | BadFrame;

function unescape(bytes: Buffer, dleAll: boolean): Buffer {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const next = bytes[i + 1];
    if (b === DLE && i + 1 < bytes.length && (next === SF || (dleAll && (next === ETX || next === DLE)))) {
      out.push(next);
      i++;
    } else out.push(b);
  }
  return Buffer.from(out);
}

/**
 * Decode one complete raw frame (ADR … SF). `locked` = the dialect already
 * confirmed on this line; without it every candidate is tried and the frame is
 * accepted only if at least one validates (the first match is reported).
 */
export function decodeFrame(raw: Buffer, locked?: LinkDialect | null): Frame {
  const adr = raw[0];
  if (raw.length === 3) {
    return { kind: 'short', adr, ctrl: raw[1] & 0xf0, seq: raw[1] & 0x0f, raw };
  }
  if (raw.length < 6 || raw[raw.length - 2] !== ETX) return { kind: 'bad', adr, reason: 'no ETX before the stop flag', raw };
  if ((raw[1] & 0xf0) !== Ctrl.DATA) return { kind: 'bad', adr, reason: `long frame with control ${raw[1].toString(16)}`, raw };
  const seq = raw[1] & 0x0f;
  const inner = raw.subarray(2, raw.length - 2);
  for (const d of locked ? [locked] : DIALECTS) {
    // As sent first: a controller without DLE (Real-Tech) puts an FA — or a
    // 10h FAh pair — into a block as it is. Then with the DLE bytes removed.
    const stripped = unescape(inner, d.dleAll);
    for (const plain of stripped.length === inner.length ? [inner] : [inner, stripped]) {
      if (plain.length < 2) continue;
      const body = plain.subarray(0, plain.length - 2);
      const crc = crc16(Buffer.concat([raw.subarray(0, 2), body]), d.crc);
      const [a, b] = [plain[plain.length - 2], plain[plain.length - 1]];
      const got = d.lowFirst ? a | (b << 8) : (a << 8) | b;
      if (got !== crc) continue;
      const transactions = decodeTransactions(body);
      if (!transactions) continue;
      return { kind: 'data', adr, seq, transactions, dialect: d, raw };
    }
  }
  return { kind: 'bad', adr, reason: 'CRC mismatch', raw };
}

/** Do the transaction lengths in `inner` (transactions + 2 CRC bytes) fit it?
 *  False only when they ask for MORE bytes than are there — the block is not
 *  complete yet. Anything else (exact, or malformed) is left to `decodeFrame`. */
function lengthsFit(inner: Uint8Array): boolean {
  const end = inner.length - 2;
  let i = 0;
  while (i < end) {
    if (i + 1 >= end) return true;
    i += 2 + inner[i + 1];
  }
  return i === end;
}

/**
 * Cuts a byte stream into raw frames. A frame starts at an address byte. A
 * short frame is three bytes (ADR CTRL SF); a block ends at ETX SF. An FAh
 * anywhere else is data: DLE-escaped by a pump that follows the book, and sent
 * AS IT IS by the Real-Tech (Bluesky) controller, which has no DLE (hardware,
 * 2026-12-28: `50 34 02 08 00×8 EC FA 03 FA` — the CRC's own FA; cutting there
 * loses the block for good, since a repeat carries the same bytes). "ETX SF"
 * can itself be CRC bytes, so a block is closed only when its transaction
 * lengths do not ask for more. Leading noise is dropped.
 */
export class FrameSplitter {
  private buf: number[] = [];

  push(chunk: Uint8Array): Buffer[] {
    const frames: Buffer[] = [];
    for (const b of chunk) {
      if (this.buf.length === 0 && !isAdr(b)) continue; // resync: wait for an address
      this.buf.push(b);
      const n = this.buf.length;
      if (b === SF && this.ends(n)) {
        frames.push(Buffer.from(this.buf));
        this.buf = [];
      } else if (n > 300) {
        this.buf = []; // runaway — no DART block is this long
      }
    }
    return frames;
  }

  /** Is the FAh just pushed (byte n-1) the end of the frame in `buf`? */
  private ends(n: number): boolean {
    if (n < 3) return false;
    if (n === 3) return true; // ADR CTRL SF
    if (this.buf[n - 2] === DLE) return false; // an escaped FA
    if (n < 6) return true; // too short for a block: noise — hand it over, resync
    if (this.buf[n - 2] !== ETX) return false; // a bare FA inside the block
    const inner = Buffer.from(this.buf.slice(2, n - 2));
    return lengthsFit(inner) || lengthsFit(unescape(inner, false)) || lengthsFit(unescape(inner, true));
  }

  reset(): void {
    this.buf = [];
  }

  /** Bytes of an unfinished frame (diagnostics). */
  get pending(): number {
    return this.buf.length;
  }
}

// ── Packed BCD ──────────────────────────────────────────────────────────────
/** Non-negative integer → `bytes` packed-BCD bytes, most significant first. */
export function toBcd(value: number, bytes: number): Buffer {
  const max = 10 ** (bytes * 2) - 1;
  const v = Math.round(value);
  if (!Number.isFinite(v) || v < 0 || v > max) throw new Error(`value ${value} does not fit ${bytes * 2} BCD digits`);
  const digits = String(v).padStart(bytes * 2, '0');
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) out[i] = (Number(digits[i * 2]) << 4) | Number(digits[i * 2 + 1]);
  return out;
}

/** Packed BCD → integer; null when a nibble is not a decimal digit. */
export function fromBcd(buf: Uint8Array): number | null {
  let v = 0;
  for (const b of buf) {
    const hi = b >>> 4;
    const lo = b & 0x0f;
    if (hi > 9 || lo > 9) return null;
    v = v * 100 + hi * 10 + lo;
  }
  return v;
}

export const hex = (buf: Uint8Array): string =>
  [...buf].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');

// ── Transaction builders / readers ──────────────────────────────────────────
export const cdCommand = (dcc: number): Transaction => ({ trans: Cd.COMMAND, data: Buffer.from([dcc]) });
export const cdAllowedNozzles = (nozzles: number[]): Transaction => ({
  trans: Cd.ALLOWED_NOZZLES,
  data: Buffer.from(nozzles),
});
/** `raw` = the value already scaled to the pump's decimals (integer). */
export const cdPresetVolume = (raw: number): Transaction => ({ trans: Cd.PRESET_VOLUME, data: toBcd(raw, 4) });
export const cdPresetAmount = (raw: number): Transaction => ({ trans: Cd.PRESET_AMOUNT, data: toBcd(raw, 4) });
/** One 3-byte BCD price per nozzle, nozzle 1 first. */
export const cdPriceUpdate = (rawPrices: number[]): Transaction => ({
  trans: Cd.PRICE_UPDATE,
  data: Buffer.concat(rawPrices.map((p) => toBcd(p, 3))),
});
export const cdRequestTotals = (counter: number): Transaction => ({
  trans: Cd.REQUEST_TOTALS,
  data: Buffer.from([counter]),
});

export interface FillingInfo {
  volumeRaw: number;
  amountRaw: number;
}
export function readFillingInfo(t: Transaction): FillingInfo | null {
  if (t.data.length < 8) return null;
  const volumeRaw = fromBcd(t.data.subarray(0, 4));
  const amountRaw = fromBcd(t.data.subarray(4, 8));
  return volumeRaw == null || amountRaw == null ? null : { volumeRaw, amountRaw };
}

export interface NozzlePrice {
  priceRaw: number;
  nozzle: number; // 0 = none selected
  nozzleOut: boolean;
}
export function readNozzlePrice(t: Transaction): NozzlePrice | null {
  if (t.data.length < 4) return null;
  const priceRaw = fromBcd(t.data.subarray(0, 3));
  if (priceRaw == null) return null;
  const io = t.data[3];
  return { priceRaw, nozzle: io & 0x0f, nozzleOut: (io & 0x10) !== 0 };
}

export interface Totals {
  counter: number;
  totalRaw: number;
}
export function readTotals(t: Transaction): Totals | null {
  if (t.data.length < 6) return null;
  const totalRaw = fromBcd(t.data.subarray(1, 6));
  return totalRaw == null ? null : { counter: t.data[0], totalRaw };
}
