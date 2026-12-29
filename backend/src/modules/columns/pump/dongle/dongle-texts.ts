/**
 * Host-side texts for the dongle protocol (PROTOCOL.md §8–§9).
 *
 * The dongle never sends strings; it sends ids and numeric arguments. This
 * module rebuilds EXACTLY the texts the former in-process actor produced, so
 * the bus, the logs and the operator saw no difference when the protocol
 * moved into the dongle. The templates were copied from that actor (archived
 * in `azs-erp-firmware/reference-ts`); the firmware's LOG ids map onto them.
 */
import { BUTTON_MODES_BY_CODE, ErrId, MsgId, Result, WireFailKind, codeToStr, type WireFail } from './frame';
import { mlToLiters } from '../units';

export interface TextCtx {
  /** The session's COM port, e.g. 'COM11'. */
  comPort: string;
  /** `column N (COMx)` or `COMx` — the actor's colLabel. */
  colLabel: string;
  /** The pump address as the 2-hex-char TRK string the wire uses. */
  trkNo: string;
}

/** RESULT ≠ 0 → the text the actor would have thrown (table A). */
export function resultText(result: number, ctx: TextCtx): string {
  switch (result) {
    case Result.ERR_NO_PUMP_REPLY:
      return `no pump reply on ${ctx.comPort} — port opened but device silent (not a TRK port?)`;
    case Result.ERR_NOT_CONNECTED:
    case Result.ERR_NOT_ATTACHED:
      return `Column ${ctx.comPort} not connected`;
    case Result.ERR_ALREADY_FILLING:
      return 'Already filling';
    case Result.ERR_TWO_TARGETS:
      return 'Specify only one target';
    case Result.ERR_RESUME_COMPLETED:
      return 'Quyish yakunlangan — «Saqlash va Sbros» qiling';
    case Result.ERR_NOTHING_TO_RESUME:
      return 'Tabloda davom ettiriladigan quyish yo‘q';
    case Result.ERR_UNKNOWN_OP:
    case Result.ERR_BAD_LENGTH:
    case Result.ERR_ALREADY_ATTACHED:
    case Result.ERR_BAD_PARAM:
    case Result.ERR_UNSUPPORTED:
    case Result.ERR_BUSY:
    default:
      return `dongle protocol error (RESULT ${result})`;
  }
}

/** wireFail → the link-failure error text (table C). */
export function wireFailText(f: WireFail, ctx: TextCtx): string {
  switch (f.kind) {
    case WireFailKind.TIMEOUT:
      return `TRK reply timeout after ${f.arg1}ms`;
    case WireFailKind.TRANSPORT:
      return 'transport error';
    case WireFailKind.CRC:
      return `CRC fail (${f.arg1}B)`;
    case WireFailKind.UNDECODABLE:
      return `undecodable reply (${f.arg1}B)`;
    case WireFailKind.BAD_ECHO: {
      const echoedCmd = String.fromCharCode(f.arg1 & 0xff);
      const wantCmd = String.fromCharCode(f.arg1 >>> 8);
      const trk = String.fromCharCode(f.arg2 >>> 8) + String.fromCharCode(f.arg2 & 0xff);
      return `stale reply: echoed cmd='${echoedCmd}' trk='${trk}' (want '${wantCmd}'/'${ctx.trkNo}')`;
    }
    case WireFailKind.ECHO:
      return 'adapter echoed our own frame back (loopback)';
    case WireFailKind.NO_TRANSPORT:
      return 'not connected';
    case WireFailKind.PARTIAL:
      return `TRK partial reply (${f.arg1}/23 bytes) after ${f.arg2}ms`;
    default:
      return `wire failure (${f.kind})`;
  }
}

export interface ErrCtx extends TextCtx {
  /** Extra fields a body carries next to the errId. */
  code?: number; // u8 status code or CODE_NONE
  value?: number; // e.g. the rejected price value (from the request)
  wireFail?: WireFail;
  /** TEST's not-connected text differs from the other methods'. */
  forTest?: boolean;
}

/** errId → the `error` string of an `{ ok: false }` result (table B). */
export function errText(errId: number, ctx: ErrCtx): string {
  switch (errId) {
    case ErrId.NOT_CONNECTED:
      return ctx.forTest ? 'not connected' : `column ${ctx.comPort} not connected`;
    case ErrId.LITERS_NOT_POSITIVE:
      return 'liters must be > 0';
    case ErrId.LITERS_TOO_LARGE:
      return 'liters too large (max 999.999 L)';
    case ErrId.FILL_IN_PROGRESS:
      return 'fill in progress';
    case ErrId.FILL_ON_TABLO:
      return 'fill on tablo';
    case ErrId.PRICE_OUT_OF_RANGE:
      return `price value ${ctx.value} out of pump range 1..999999`;
    case ErrId.WIRE:
      return wireFailText(ctx.wireFail ?? { kind: 0, arg1: 0, arg2: 0 }, ctx);
    case ErrId.SBROS_NOT_CONFIRMED:
      return `pump not at clean idle (code=${codeToStr(ctx.code ?? 0xff) ?? 'no reply'})`;
    case ErrId.COUNTERS_NOT_IDLE:
      return `counters skipped: pump not at clean idle (code=${codeToStr(ctx.code ?? 0xff) ?? 'no-reply'})`;
    case ErrId.COUNTERS_LEFT_IDLE:
      return `counters discarded: pump left clean idle during read (code=${codeToStr(ctx.code ?? 0xff) ?? 'no-reply'})`;
    case ErrId.COUNTERS_DEAD:
      return 'counters aborted: pump stopped answering mid-read';
    case ErrId.NOT_IDLE:
      return `pump not at clean idle (code=${codeToStr(ctx.code ?? 0xff) ?? 'no reply'})`;
    case ErrId.COUNTERS_RANGE:
      return 'counters: the 902 is beyond 42 949 672.95 L and this read did not ask the wide reply (device fw 0.18+, host v1.8)';
    default:
      return `dongle error ${errId}`;
  }
}

/** Human text for a LOST event's `error` field — the actor's own Error texts. */
export function lostText(cause: number): string {
  return cause === 1 ? 'pump silent (no reply to polls)' : 'port closed';
}

const L = (ml: number) => `${mlToLiters(ml)}`;
const codeOr = (c: number, none: string) => codeToStr(c) ?? none;

/**
 * LOG event → the exact text the actor logs (§9). Templates marked "inline
 * port" in the spec embed the port themselves; all others get the actor's
 * colLabel prefix here.
 */
export function formatLog(msgId: number, a: number[], ctx: TextCtx): string {
  const p = `${ctx.colLabel}: `;
  const A = (i: number) => a[i] ?? 0;
  switch (msgId) {
    case MsgId.PULT_REGISTER_CONTINUED:
      return `${p}pult live register continued across Pusk — no base offset`;
    case MsgId.DOSE_CAP_REACHED:
      return `${p}dose cap reached (${L(A(0))} ≥ ${L(A(1))} L) — sending Ostanov`;
    case MsgId.PULT_FILL_STARTED:
      return `${p}pult (kolonka) fill STARTED — dispensing from the pump keypad`;
    case MsgId.RECOVERED_FOUND:
      return `${p}found ${L(A(0))} L retained on tablo with no tracked fill — recovered (books via 902 reconcile at Sbros)`;
    case MsgId.PULT_FILL_STARTED_ARMED:
      return `${p}pult fill STARTED (armed dose Pusk'd on the keypad)`;
    case MsgId.PREVIEW_PUSKD:
      return `${p}preview dose Pusk'd on the keypad — tracking as pult fill`;
    case MsgId.ERP_DOSE_STALL:
      return `${p}ERP dose armed but no flow — 0 L stall (doseArmed)`;
    case MsgId.ARMED_DOSE_CLEARED:
      return `${p}armed ERP dose cleared externally (keypad Sbros) — no fuel dispensed`;
    case MsgId.PHYSICAL_SBROS_COMPLETE:
      return `${p}SBROS — fill complete ${L(A(0))} L / ${A(1)} so'm (physical)`;
    case MsgId.ERP_FILL_VOID_0L:
      return `${p}ERP fill cleared externally at 0 L (keypad Sbros) — order void`;
    case MsgId.AVARIYA_MID_FILL:
      return `${p}pump AVARIYA (code 06) mid-fill at ${L(A(0))} L`;
    case MsgId.PULT_FILL_RESUMED:
      return `${p}pult fill RESUMED (carrying ${L(A(0))} L from earlier segments)`;
    case MsgId.REPLAY_GUARD:
      return `${p}keypad Pusk re-started the COMPLETED ${L(A(0))} L dose — sending Ostanov (replay guard)`;
    case MsgId.RECOVERED_CONTINUED:
      return `${p}recovered fill continued from keypad — tracking as pult session`;
    case MsgId.RECOVERED_CLEARED:
      return `${p}recovered fill cleared — 902 wire-gap reconcile books the fuel`;
    case MsgId.LEFT_AVARIYA:
      return `${p}pump left AVARIYA (code ${codeOr(A(0), '??')})`;
    case MsgId.POLL_FAILURES_5:
      return `${p}5 consecutive poll failures (${wireFailText({ kind: A(0), arg1: A(1), arg2: A(2) }, ctx)}) — pump silent or bus noisy`;
    case MsgId.PUMP_NOT_ANSWERING:
      return (
        `${p}pump not answering — ${A(0)} consecutive silent polls with the port open: ` +
        `check the RJ11 cable or the pump power supply (PSU); declaring link lost`
      );
    case MsgId.PUMP_REPLYING_AGAIN:
      return `${p}pump replying again`;
    case MsgId.WIRE_PRICE_CHANGED:
      return `${p}pump wire price CHANGED ${A(0)} → ${A(1)} so'm/L (ledger ${A(2)})`;
    case MsgId.WIRE_PRICE_TRANSIENT:
      return `${p}transient wire price ${A(0)} (cache ${A(1)}) — needs a 2nd agreeing poll`;
    case MsgId.DOSE_NOT_CONFIRMED_ARMED:
      return `dose not confirmed armed on ${ctx.comPort} — starting anyway; software cap will enforce the target`;
    case MsgId.ERP_SBROS_FAILED:
      return (
        `${p}ERP SBROS FAILED after ${A(0)} attempts (code=${codeOr(A(1), 'no reply')}` +
        `${A(2) ? ', pump was running — stopped' : ''}) — fill kept on tablo, sale NOT recorded`
      );
    case MsgId.ERP_SBROS_OK:
      return (
        `${p}ERP SBROS ok (attempts=${A(0)}${A(1) ? ', recovered from keypad re-Pusk' : ''})` +
        (A(2) ? ` — fill complete ${L(A(3))} L / ${A(4)} so'm` : '')
      );
    case MsgId.SBROS_REJECTED_PUMPING:
      return `${p}Sbros rejected while pumping (code 03) — Ostanov, then re-Sbros (stale-dose guard)`;
    case MsgId.STILL_PUMPING_AFTER_SBROS:
      return `${p}pump still pumping after Sbros (Test code 03) — Ostanov, then re-Sbros`;
    case MsgId.CLOSE_SHIFT_RETRY: {
      const prev = A(1) ? errText(A(1), { ...ctx, code: A(2), wireFail: { kind: A(3), arg1: A(4), arg2: A(5) } }) : 'fail';
      return `closeShift ${ctx.comPort}: sbros retry ${A(0)} (prev: ${prev})`;
    }
    case MsgId.CLOSE_SHIFT_RESULT:
      return `closeShift ${ctx.comPort}: sbros=${A(0) ? 'OK' : 'FAIL'} (pult 901 cleared)`;
    case MsgId.PREVIEW_WATCHDOG:
      return `${p}preview dose still armed after 3 min with no fill — auto-clearing (НАБОР watchdog)`;
    case MsgId.SET_PRICE_OUT_OF_RANGE:
      return `set price ${ctx.comPort}: price value ${A(0)} out of pump range 1..999999`;
    case MsgId.SET_PRICE_RESULT:
      return `set price ${ctx.comPort}: echo=${A(0)} code=${codeOr(A(1), '??')} ${A(2) ? 'OK' : 'MISMATCH'}`;
    case MsgId.BUTTON_MODE_RESULT: {
      // v1.1 — the actor's own line: `button mode block → pump reports block (Err[0]=0x70)`
      const btn = (c: number) => BUTTON_MODES_BY_CODE[c] ?? 'unknown';
      return `${p}button mode ${btn(A(0))} → pump reports ${btn(A(1))} (Err[0]=0x${A(2).toString(16).padStart(2, '0')})${A(3) ? '' : ' — NOT CONFIRMED'}`;
    }
    case MsgId.SUM_DOSE_AS_LITERS:
      // v1.3 — the price rule of a sum dose (PROTOCOL-A5 §17)
      return `${p}sum dose not used: column price ${A(0) ? `${A(0)} so'm/L` : 'not read yet'} ≠ ERP price ${A(1)} so'm/L — typed as the litre dose the sum buys`;
    case MsgId.SHIFT_RESET: {
      // v1.5 — the pult's 901 (shift litres) reset after a close-shift / on request (PROTOCOL-A5 §18)
      const why = ['', 'the 901 key did not go out (pult not on its idle screen)', 'no 901 message from the column', 'not confirmed by the column'][A(2)] ?? `reason ${A(2)}`;
      return `${p}pult 901 (shift litres) reset ${A(0) ? 'done' : 'FAILED'}: was ${(A(1) / 100).toFixed(2)} L${A(0) ? '' : ` — ${why}`}`;
    }
    case MsgId.COLUMN_HEAD:
      // fw 0.16 — the pult bridge: the column's own number opens its messages (0x13 / 0x10 / 0x00 seen, PROTOCOL-A5 §16)
      return `${p}column message head 0x${A(0).toString(16).padStart(2, '0')}`;
    case MsgId.COUNTERS_RANGE:
      // fw 0.18 — the 902 is past READ_COUNTERS' u32 field: [hi, lo] of the hundredths (PROTOCOL-A5 §20)
      return `${p}902 = ${((A(0) * 0x100000000 + A(1)) / 100).toFixed(2)} L — beyond the u32 field (42 949 672.95 L); read it with the wide reply (v1.8)`;
    default:
      return `${p}dongle log #${msgId} [${a.join(', ')}]`;
  }
}
