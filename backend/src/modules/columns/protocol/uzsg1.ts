/**
 * UZSG-1 / Techno-UZSG-01 wire protocol (Iskra 1.72 universal, 23-byte frames).
 *
 * Ported verbatim from the proven `trk-server` implementation (live-verified on
 * real АСКА-02 + UZSG-01 hardware, COM8 @ 9600 8-N-1). See
 * `protokol/UZSG1-PROTOCOL-FULL.md`.
 *
 *   Layout: SOH | TRK(2) | Cmd(1) | STX | Price(6) | Volume(6) | Err(2) | Code(2) | ETX | CRC
 *   CRC = XOR of all bytes from TRK..ETX (i.e. bytes[1..21], excluding SOH).
 *
 * Set-price (cmd '8') swaps the Price/Volume semantics vs. the standard spec:
 *   Price field = the SetPrice magic (constant trigger), Volume field = new
 *   price (kopecks).
 */

import * as nodePath from 'path';

export const SOH = 0x01;
export const STX = 0x02;
export const ETX = 0x03;
export const FRAME_LENGTH = 23;

// ─── Native codec loader ────────────────────────────────────────────────────
// The compiled addon (native/uzsg1/build/Release/uzsg1_codec.node) carries the
// crown-jewel wire logic: frame assembly, XOR-CRC, and every wire token —
// command chars, status codes and the cmd-'8' magic opcode VALUES are all
// formatted there from small integers, so none of them appear as string
// literals in the shipped JS bundle.
interface NativeCodec {
  encode(trk: string, cmd: string, price: string, volume: string, err: string, code: string): Buffer;
  decode(buf: Buffer): {
    trkNo: string; command: string; price: string; volume: string; error: string; code: string; crcOk: boolean;
  };
  magic(opcode: number): string;
  fmt(n: number, width: number): string;
}
let _native: NativeCodec | null = null;
try {
  const p = nodePath.join(__dirname, '..', '..', '..', '..', 'native', 'uzsg1', 'build', 'Release', 'uzsg1_codec.node');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  _native = require(p);
} catch {
  _native = null;
}

// Dev/CI fallback: the pure-TS reference codec lives in uzsg1-dev-fallback.ts and
// is required LAZILY so the packaged exe (where build:exe deletes that file from
// dist) never carries the plaintext frame logic.
interface DevFallback {
  encodeTs(frame: TrkFrame): Buffer;
  decodeTs(buf: Buffer): DecodeResult;
}
let _fallback: DevFallback | null = null;
if (!_native) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    _fallback = require('./uzsg1-dev-fallback');
  } catch {
    _fallback = null;
  }
}

// Fail closed exactly where it matters: inside the packaged edge exe
// (`process.pkg`) the native addon is REQUIRED — the TS reference is deleted
// from that bundle, and we refuse to boot without the compiled codec. Outside
// pkg (dev, CI, the cloud VPS) the fallback keeps `npm run dev` working without
// MSVC. NB: keyed on process.pkg, NOT NODE_ENV — the cloud VPS runs
// NODE_ENV=production with no node-gyp toolchain and must keep booting from
// the fallback (it never opens a COM port anyway).
if (!_native && ((process as unknown as { pkg?: unknown }).pkg || !_fallback)) {
  throw new Error(
    'uzsg1: native codec is required (packaged exe, or fallback missing) but failed to load — ' +
      'build it with `npm run build:native` (needs MSVC).',
  );
}

/** True when the compiled native codec is in use (false → pure-TS fallback). */
export const usingNativeCodec = !!_native;

/** Zero-padded decimal wire token of the given width. Formatted by the native
 *  addon when available, so the emitted JS carries only small integers next to
 *  readable names — never the pre-baked wire strings. */
const fmt = (n: number, width: number): string =>
  _native ? _native.fmt(n, width) : n.toString().padStart(width, '0');

/** cmd '8' magic sub-opcode as a 6-digit string. Exported so one-off callers
 *  (diagnostics) avoid hard-coding the wire value too. */
export const magic = (opcode: number | Op): string => fmt(opcode as number, 6);

/** cmd '8' magic sub-opcode ids. A `const enum` so the readable names live ONLY
 *  in source — tsc inlines each to its bare integer in the emitted JS, so the
 *  shipped bundle carries neither the name nor the 6-digit wire value. Call as
 *  `magic(Op.SetPrice)` for readability without leaking either. */
export const enum Op {
  ReadPrice = 10,
  ReadShiftVolume = 11,
  ReadShiftTotal = 12,
  ReadReg13 = 13,
  ReadDispenseCount = 14,
  SetPrice = 15,
  ButtonsEnable = 16,
  ButtonsDisable = 17,
  ButtonsBlock = 18,
  ReadLifetimeVolume = 19,
}

/** Wire command chars (the Cmd byte). Values are computed at module init via
 *  `fmt` (native when built) — the shipped JS holds names + small integers, not
 *  the wire characters. Value semantics are unchanged: `Command.Pusk === '5'`. */
export const Command = {
  Doza: fmt(1, 1), // load dose (Price=kop, Volume=ml)
  Ustanovka: fmt(3, 1),
  Test: fmt(4, 1), // poll status
  Pusk: fmt(5, 1), // start pump
  Ostanov: fmt(6, 1), // stop pump
  Sbros: fmt(7, 1), // reset to idle
  Magic: fmt(8, 1), // read/write counters & price
  DoPolnogoBaka: fmt(9, 1), // до полного бака
} as const;
/** Erased-enum back-compat so `cmd: Command` annotations keep compiling. */
export type Command = (typeof Command)[keyof typeof Command];

/** Pump status codes (the Code field). Same computed-at-init scheme as Command. */
export const StatusCode = {
  GotovnostKPusku: fmt(1, 2),
  OstatokDozy: fmt(2, 2),
  Pusk: fmt(3, 2),
  Ostanov: fmt(4, 2),
  SbrosDozyNet: fmt(5, 2),
  Avariya: fmt(6, 2),
  DoPolnogoBakaOstanov: fmt(7, 2),
} as const;
export type StatusCode = (typeof StatusCode)[keyof typeof StatusCode];

/** cmd '8' magic sub-opcodes (go in the Price field). Values come from the
 *  native codec via `magic()` above — no 6-digit wire literal is baked into this
 *  shipped source. */
export const MAGIC_READ_PRICE = magic(Op.ReadPrice);
/** WARNING — misnamed for historical reasons: on the live АСКА/ASKA rigs this
 *  register's COMBINED value (Price*1e6 + Volume) equals the pult's 902 LIFETIME
 *  exactly, NOT the shift counter. The true per-shift 901 lives on magic 000012
 *  (see MAGIC_READ_SHIFT_TOTAL). Kept as the 902 source; don't repurpose. */
export const MAGIC_READ_SHIFT_VOLUME = magic(Op.ReadShiftVolume);
/** Smena (shift) counter — the register the pult's "901 / smena" display reads.
 *  The VOLUME field is the shift volume in centilitres (÷100 → L); verified live
 *  2026-06-23 (pult 901=63.61 L ↔ magic 000012 Volume=006362 cl=63.62 L). The
 *  Price field carries a shift currency total (don't trust its scale yet). Reads
 *  the VOLUME field ONLY — its combined value is meaningless here. */
export const MAGIC_READ_SHIFT_TOTAL = magic(Op.ReadShiftTotal);
/** Umrbod (lifetime) volume in centiliters — divide by 100 → L. This is the
 *  register that matches the pult's 902 display and never resets. Doubles
 *  as the live-dispensed millilitres source DURING a Pusk (see
 *  Uzsg1Driver.pollPultLifetimeCounter), so don't repurpose it. */
export const MAGIC_READ_LIFETIME_VOLUME = magic(Op.ReadLifetimeVolume);
/** Dispense count — number of completed fills the pump has tracked. Reverse-
 *  engineered from TopazAZS ReadAdder; reads Volume field as the count (no
 *  unit conversion). Surfaced on the dashboard as the per-column transaction
 *  counter. */
export const MAGIC_READ_DISPENSE_COUNT = magic(Op.ReadDispenseCount);
/** Back-compat alias — the older code referenced READ_VOLUME generically. */
export const MAGIC_READ_VOLUME = MAGIC_READ_SHIFT_VOLUME;
export const MAGIC_SET_PRICE = magic(Op.SetPrice);
/** Column local-BUTTON mode writes — the pult's «111 / 222 / 333» gesture over the
 *  wire (aska02 6c4b41e, live-verified on COM9 2026-09-23): ВКЛ = every keypad
 *  button works, ВЫКЛ = keypad buttons off, БЛОК = only the keypad СБРОС is dead.
 *  Counters and price untouched; Volume is a don't-care (sent 000003, never
 *  000000). 000016 was once read as a counter reset — it is the ВКЛ write.
 *  Sent only by Uzsg1PumpActor.setButtonMode, at clean idle. */
export const MAGIC_BUTTONS_ENABLE = magic(Op.ButtonsEnable);
export const MAGIC_BUTTONS_DISABLE = magic(Op.ButtonsDisable);
export const MAGIC_BUTTONS_BLOCK = magic(Op.ButtonsBlock);

/** Column local-button mode (the pult's 111 / 222 / 333). */
export type ButtonMode = 'enable' | 'disable' | 'block';

/** The button mode a reply reports in its Err[0] byte (frame offset 17). Every
 *  reply type carries it (aska02 live log 2026-09-23: Test, Ostanov, Sbros and
 *  cmd-'8' replies alike). Test replies read exactly 0x50 ВКЛ / 0x10 ВЫКЛ /
 *  0x70 БЛОК; counter reads vary only the LOW nibble (0x5A…), so only the high
 *  nibble is compared. null = none of the three (e.g. the demo simulator's '00'). */
export function buttonModeOf(reply: Buffer): ButtonMode | null {
  if (reply.length !== FRAME_LENGTH) return null;
  switch (reply[17] & 0xf0) {
    case 0x50:
      return 'enable';
    case 0x10:
      return 'disable';
    case 0x70:
      return 'block';
    default:
      return null;
  }
}

export const CODE_NAMES: Record<string, string> = {
  [StatusCode.GotovnostKPusku]: 'GotovnostKPusku',
  [StatusCode.OstatokDozy]: 'OstatokDozy',
  [StatusCode.Pusk]: 'Pusk',
  [StatusCode.Ostanov]: 'Ostanov',
  [StatusCode.SbrosDozyNet]: 'SbrosDozyNet',
  [StatusCode.Avariya]: 'Avariya',
  [StatusCode.DoPolnogoBakaOstanov]: 'DoPolnogoBakaOstanov',
};

/** Pump status code → driver state. */
export const STATE_BY_CODE: Record<string, 'idle' | 'filling' | 'paused' | 'error'> = {
  [StatusCode.GotovnostKPusku]: 'filling', // ready / dose armed
  [StatusCode.OstatokDozy]: 'filling', // dose remainder
  [StatusCode.Pusk]: 'filling', // pumping
  [StatusCode.Ostanov]: 'idle', // stop
  [StatusCode.SbrosDozyNet]: 'idle', // idle, no gas
  [StatusCode.Avariya]: 'error', // avariya
  [StatusCode.DoPolnogoBakaOstanov]: 'idle', // до полного бака — finished
};

/** Live-dispense reply VOLUME field → liters. During Pusk the pump reports
 *  millilitres, so ÷1000 (matches trk-server). NB: the shift-volume *counter*
 *  (magic 000011) is centilitres ÷100 — a different field, don't confuse them. */
export const LIVE_VOLUME_DIVISOR = 1000;

export interface TrkFrame {
  trkNo: string;
  command: string;
  price: string;
  volume: string;
  error: string;
  code: string;
}

export function pad(value: string | number, len: number, ch = '0'): string {
  const s = typeof value === 'number' ? value.toString() : value;
  if (s.length > len) throw new Error(`value "${s}" exceeds width ${len}`);
  return s.padStart(len, ch);
}

/** TRK address as 2 uppercase hex ASCII chars ('01'..'7F'). */
export function trkNoHex(no: number): string {
  if (no < 0 || no > 0x7f) throw new Error(`TRK number out of range: ${no}`);
  return pad(no.toString(16), 2).toUpperCase();
}

export interface DecodeResult {
  frame: TrkFrame;
  crcOk: boolean;
  raw: Buffer;
}

// ─── Codec entry points ─────────────────────────────────────────────────────
// Native when built (machine code, no wire literals); otherwise the dev/CI
// fallback loaded above (absent from the packaged exe — see the fail-closed
// check). The non-secret width padding stays here in JS.

export function encode(frame: TrkFrame): Buffer {
  if (!_native) return _fallback!.encodeTs(frame);
  return _native.encode(
    pad(frame.trkNo, 2).toUpperCase(),
    frame.command,
    pad(frame.price, 6),
    pad(frame.volume, 6),
    pad(frame.error, 2).toUpperCase(),
    pad(frame.code, 2).toUpperCase(),
  );
}

export function decode(buf: Buffer): DecodeResult {
  if (!_native) return _fallback!.decodeTs(buf);
  const f = _native.decode(buf);
  return {
    frame: { trkNo: f.trkNo, command: f.command, price: f.price, volume: f.volume, error: f.error, code: f.code },
    crcOk: f.crcOk,
    raw: buf,
  };
}
