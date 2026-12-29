/**
 * DonglePumpDriver — the IPumpDriver adapter for an STM32 dongle that runs the
 * UZSG-1 protocol itself (azs-erp-firmware/PROTOCOL.md v1.0).
 *
 * A pure PROXY: no protocol knowledge, no state machine. One request per
 * interface method, one event per interface event, and a 16-byte snapshot in
 * every response/event that is applied BEFORE the awaited promise resolves —
 * so the bus reads exactly the same getters, in the same order, as with the
 * in-process actor. Texts (errors, logs) are rebuilt from ids in
 * dongle-texts.ts so operators see no difference between adapters.
 *
 * Session semantics: ADR-0001 (ATTACH = today's open(), DETACH = close()). A session the dongle dropped
 * on host silence is ATTACHed again on the open port (reattachInPlace); the port is closed only when it
 * is really gone.
 */
import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import type {
  ButtonMode,
  ButtonModeResult,
  CloseShiftResult,
  CountersResult,
  LiveState,
  OperatorDose,
  OpResult,
  PumpCompleted,
  PumpTick,
  RegisterDumpResult,
  SbrosResult,
  SetPriceResult,
  ShiftCounterResetResult,
  TestResult,
  FwStatus,
  FwUpdateProgress,
  FwUpdateResult,
  FwUpdateStep,
} from '../pump-events';
import type { IPumpDriver, PumpSession } from '../pump-driver.interface';
import { CODE_NAMES } from '../status-codes';
import { clToLiters, litersToMl, mlToLiters } from '../units';
import {
  BUTTON_MODES_BY_CODE,
  COMPLETION_REASONS,
  Caps,
  CloseShiftFlag,
  CountersFlag,
  EMPTY_SNAPSHOT,
  ErrId,
  FSM_KINDS,
  Ev,
  FillFlag,
  FrameError,
  LOG_LEVELS,
  Op,
  OperatorDoseState,
  OperatorDoseUnit,
  PROTO_VERSION,
  REQUEST_TIMEOUT_MS,
  RESPONSE_FLAG,
  Reader,
  Result,
  STATS_COUNT,
  SnapFlag,
  UID_LEN,
  Writer,
  codeToStr,
  encodeFrame,
  isEventOp,
  isResponseOp,
  buttonModeCode,
  buttonModeOfSnapshotFlags,
  readSnapshot,
  readWireFail,
  type Frame,
  type Snapshot,
  type WireFail,
} from './frame';
import { FWUP_CHUNK_MAX, fwupErrText } from './frame';
import { BOOT_RESULT_NAMES, parsePbfw, PBFW_HDR_SIZE, PBFW_SIG_SIZE } from './pbfw';
import type { DongleLinkFactory, IDongleLink } from './dongle-link';
import { errText, formatLog, lostText, resultText, type TextCtx } from './dongle-texts';

/** Session watchdog (PROTOCOL.md §5). The dongle drops the session after 3000 ms without a host frame
 *  and sends nothing; a keepalive that fires this much late means the backend stood still that long. */
const KEEPALIVE_LATE_MS = 1000;
/** How often an attached driver asks the dongle (GET_STATS) whether it still holds the session. */
const PROBE_PERIOD_MS = 10_000;
/** A request timer that fires this much after its deadline fired LATE: the event loop stood still (a
 *  synchronous DB write, …) and the answer may already sit in the port buffer — Node runs due timers
 *  BEFORE it reads the port. Such a timer gives the answer one grace instead of declaring the link dead
 *  (bench 2026-11-10: a 2.6 s stall with a 2.5 s request in flight killed a healthy link 5/5 on a К ПК
 *  0.04 and a hybrid 0.16; asaka 50 of 61 losses in 2.5 days were this). A coalesced Windows timer
 *  (1–16 ms late) counts as late too — the grace is cheap (a dead request takes 200 ms longer to fail). */
const TIMER_LATE_MS = 10;
const TIMEOUT_GRACE_MS = 200;
/** Unanswered session checks in a row before the link is declared dead — one miss is a late keepalive or
 *  a slow board, not a dead link (komakay 2026-11-08: 32 links killed on a single unanswered check). */
const PROBE_MISSES_LOST = 2;

export interface LogSink {
  log(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface DonglePumpDriverOptions {
  linkFactory: DongleLinkFactory;
  /** Keepalive period while attached (PROTOCOL.md §5). 0 disables (tests only). */
  keepaliveMs?: number;
  /** A keepalive firing this much later than its period = the event loop stood still that long; the
   *  session is checked at once (default 1000 ms; tests shorten it). */
  keepaliveLateMs?: number;
  /** Session check period while attached: GET_STATS, its `autoDetach` compared with the value read
   *  after ATTACH (default 10 000 ms; 0 disables — tests only). */
  probeMs?: number;
  /** Per-request timeout overrides (tests). */
  timeouts?: Partial<Record<Op, number>>;
  /** Log sink; default = Nest Logger with the actor's dev-only gating. */
  log?: LogSink;
  now?: () => number;
}

/** Decoded INFO body (HELLO response). */
export interface DongleInfo {
  protoVer: number;
  fwVer: number;
  caps: number;
  mode: number;
  pumpAddr: number;
  baud: number;
  uptimeMs: number;
  uid: string;
  board: number;
}

export function decodeInfo(r: Reader): DongleInfo {
  const info = {
    protoVer: r.u16(),
    fwVer: r.u16(),
    caps: r.u32(),
    mode: r.u8(),
    pumpAddr: r.u8(),
    baud: r.u32(),
    uptimeMs: r.u32(),
    uid: r.ascii(UID_LEN),
    board: r.u8(),
  };
  r.expectEnd();
  return info;
}

/** True when this dongle can run a native session for protocol v1 hosts. */
/** `fwVer` (BCD, e.g. 0x0003) as the text the logs and the column record show: "0.03". */
export function fwVersionText(fwVer: number): string {
  return `${(fwVer >>> 8).toString(16)}.${(fwVer & 0xff).toString(16).padStart(2, '0')}`;
}

/** EVT OPERATOR_DOSE body → the driver's value (protocol v1.3). null = nothing
 *  stands on the column; a state or unit this host does not know shows nothing. */
export function decodeOperatorDose(state: number, unit: number, value: number): OperatorDose | null {
  if (state !== OperatorDoseState.ENTRY && state !== OperatorDoseState.FILL) return null;
  const st = state === OperatorDoseState.ENTRY ? 'entry' : 'fill';
  if (unit === OperatorDoseUnit.LITERS) return { state: st, unit: 'liters', value: mlToLiters(value) };
  if (unit === OperatorDoseUnit.SUM) return { state: st, unit: 'sum', value };
  return null;
}

export function infoCompatible(info: DongleInfo): boolean {
  return info.protoVer >>> 8 === PROTO_VERSION >>> 8 && (info.caps & Caps.NATIVE_SESSION) !== 0;
}

interface Response {
  result: number;
  snap: Snapshot;
  body: Reader;
}

interface Pending {
  seq: number;
  op: number;
  resolve: (r: Response) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** GET_STATS body: ≥ 12 u32 (PROTOCOL.md §4; a hybrid board appends a 13th, PROTOCOL-A5 §16). The
 *  positions used here mean the same on both families (the hybrid re-uses only 1, 2, 3, 5). null when
 *  the body is shorter — a device whose stats do not carry the counts. */
export function readStatsCounters(body: Reader): number[] | null {
  if (body.remaining < STATS_COUNT * 4) return null;
  const v: number[] = [];
  while (body.remaining >= 4) v.push(body.u32());
  return v;
}
const STATS_TO_HOST = 4; // frames the device sent to the host (responses + events)
const STATS_RING_OVERFLOW = 6;
const STATS_TX_DROPPED = 7;
const STATS_HOST_FRAMES_OK = 8; // host frames its parser accepted — counted before anything is done with them
const STATS_HOST_FRAMES_BAD = 9;
const STATS_AUTO_DETACH = 11; // sessions it dropped on host silence
// toHost counts BYTES (a GET_STATS answer is 71 of them on a 12-field device, 75 on 13); the others count frames.
const statsText = (c: number[]) =>
  `ok=${c[STATS_HOST_FRAMES_OK]} bad=${c[STATS_HOST_FRAMES_BAD]} toHostBytes=${c[STATS_TO_HOST]} txDropped=${c[STATS_TX_DROPPED]} ` +
  `ringOverflow=${c[STATS_RING_OVERFLOW]} autoDetach=${c[STATS_AUTO_DETACH]}`;

/** One-shot HELLO on a bare, open link (used by the factory's detection). */

export async function helloOnce(link: IDongleLink, timeoutMs = REQUEST_TIMEOUT_MS[Op.HELLO]): Promise<DongleInfo> {
  return new Promise<DongleInfo>((resolve, reject) => {
    const seq = 1;
    const timer = setTimeout(() => reject(new Error(`HELLO timeout after ${timeoutMs}ms`)), timeoutMs);
    link.onFrame((f) => {
      if (f.seq !== seq || f.op !== (Op.HELLO | RESPONSE_FLAG)) return;
      clearTimeout(timer);
      try {
        const r = new Reader(f.payload);
        const result = r.u8();
        readSnapshot(r);
        if (result !== Result.OK) return reject(new Error(`HELLO rejected (RESULT ${result})`));
        resolve(decodeInfo(r));
      } catch (e) {
        reject(e as Error);
      }
    });
    link.send(encodeFrame(seq, Op.HELLO)).catch((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

export class DonglePumpDriver extends EventEmitter implements IPumpDriver {
  private readonly log: LogSink;
  private readonly now: () => number;

  private link: IDongleLink | null = null;
  private attached = false;
  private closing = false;
  private snap: Snapshot = { ...EMPTY_SNAPSHOT };
  private seq = 0;
  private pending: Pending | null = null;
  private keepalive: NodeJS.Timeout | null = null;
  /** Session watchdog: when the last keepalive went out, the periodic check, the one check allowed in
   *  the mailbox at a time, and the dongle's `autoDetach` count read right after ATTACH — a higher
   *  count later is the dongle itself saying it dropped our session (bench 2026-11-08: К ПК 0.04 and
   *  hybrid 0.16 both count exactly that, and nothing else moves it). */
  private lastKeepaliveAt = 0;
  private probeTimer: NodeJS.Timeout | null = null;
  private probeQueued = false;
  private probeMisses = 0;
  private autoDetachBase: number | null = null;
  /** The last answered GET_STATS (every u32 the device sent) and the host frames sent since it: the
   *  device's own count of what reached it, set against the host's count of what it sent (noteStats). */
  private lastStats: { at: number; counters: number[] } | null = null;
  private framesSent = 0;
  /** `framesSent` as it stood when the last GET_STATS request went out: the device samples its counters
   *  when it builds that answer, so a keepalive written after the request belongs to the next window. */
  private framesSentAtStats = 0;
  private lastEvseq: number | null = null;
  /** v1.3: the operator's dose as the device last told it (EVT OPERATOR_DOSE). */
  private opDose: OperatorDose | null = null;
  /** INFO from the HELLO of the last open(). */
  info: DongleInfo | null = null;

  constructor(
    public readonly session: PumpSession,
    private readonly opts: DonglePumpDriverOptions,
  ) {
    super();
    this.now = opts.now ?? (() => Date.now());
    this.log =
      opts.log ??
      ((dev: boolean) => {
        const base = new Logger('DonglePump');
        return {
          log: (m: string) => { if (dev) base.log(m); },
          warn: (m: string) => { if (dev) base.warn(m); },
          error: (m: string) => base.error(m),
        };
      })(process.env.NODE_ENV !== 'production');
  }

  // ── Labels / texts ──────────────────────────────────────────────────────────
  private get colLabel(): string {
    return this.session.columnNumber != null
      ? `column ${this.session.columnNumber} (${this.session.comPort})`
      : this.session.comPort;
  }
  private get ctx(): TextCtx {
    return {
      comPort: this.session.comPort,
      colLabel: this.colLabel,
      trkNo: this.session.address.toString(16).toUpperCase().padStart(2, '0'),
    };
  }

  // ── Mailbox (one interface operation at a time, like the actor) ────────────
  private chain: Promise<unknown> = Promise.resolve();
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── Read surface (mirrored snapshot) ───────────────────────────────────────
  get liveState(): LiveState {
    return this.snap.liveState;
  }
  get state(): LiveState {
    return this.snap.liveState;
  }
  get hasFillOnTablo(): boolean {
    return (this.snap.flags & SnapFlag.HAS_FILL_ON_TABLO) !== 0;
  }
  get doseArmed(): boolean {
    return (this.snap.flags & SnapFlag.DOSE_ARMED) !== 0;
  }
  get isPultFill(): boolean {
    return (this.snap.flags & SnapFlag.IS_PULT_FILL) !== 0;
  }
  get pumpPrice(): number {
    return (this.snap.flags & SnapFlag.PUMP_PRICE_FROM_WIRE) !== 0 ? this.snap.pumpPrice : 0;
  }
  /** Diagnostic: the dongle's FSM kind (never used for behaviour). */
  get fsmKind(): number {
    return this.snap.fsmKind;
  }
  /** v1.1: the pump's local-button mode from snapshot flag bits 6–7 — the dongle
   *  latches it at every code-05 poll; null until the pump reported one. */
  get buttonMode(): ButtonMode | null {
    return this.attached ? buttonModeOfSnapshotFlags(this.snap.flags) : null;
  }
  /** v1.1 capability of the attached dongle (fw 0.04+, HELLO caps bit 6). */
  get buttonModeSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.BUTTON_MODE) !== 0;
  }
  /** FSM idle — PROTOCOL.md §14 rule 8: the one documented use of `fsmKind`
   *  (the Columns page's pre-flight before the 111/222/333 confirm popup; the
   *  dongle re-checks on the wire regardless). */
  get cleanIdle(): boolean {
    return this.attached && FSM_KINDS[this.snap.fsmKind] === 'idle';
  }
  /** v1.3: the dose the operator set on the keypad / the TRK, or the dose of a
   *  fill that is not ours — only ever set by a device with caps.OPERATOR_DOSE. */
  get operatorDose(): OperatorDose | null {
    return this.attached ? this.opDose : null;
  }
  /** v1.3 capability of the attached device (HELLO caps bit 9). */
  get sumDoseSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.SUM_DOSE) !== 0;
  }
  /** v1.5 capability (HELLO caps bit 10): the pult's 901 shift litres can be read on request and reset. */
  get shiftCounterSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.SHIFT_COUNTER) !== 0;
  }
  /** v1.6 capability (HELLO caps bit 11): the board carries the boot and a staging sector (updateFirmware). */
  get fwUpdateSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.FW_UPDATE) !== 0;
  }
  /** v1.8 capability (HELLO caps bit 12): READ_COUNTERS appends the 902 as u64 on request — a totalizer of any size. */
  get countersWideSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.COUNTERS_WIDE) !== 0;
  }

  /** HELLO caps bit 3: GET_STATS — every К ПК dongle and hybrid board shipped so far reports it. */
  get statsSupported(): boolean {
    return !!this.info && (this.info.caps & Caps.STATS) !== 0;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  async open(): Promise<void> {
    return this.enqueue(async () => {
      if (this.link) throw new Error(`dongle driver on ${this.session.comPort} already open`);
      this.closing = false;
      const link = this.opts.linkFactory({
        path: this.session.comPort,
        baudRate: this.session.baudRate,
        onClose: (err) => this.handleLost(err, 'port'),
      });
      link.onFrame((f) => this.handleFrame(f));
      await link.open();
      this.link = link;
      this.snap = { ...EMPTY_SNAPSHOT };
      this.lastEvseq = null;
      this.opDose = null; // the device tells it again after every ATTACH
      try {
        const hello = await this.rawRequest(Op.HELLO);
        if (hello.result !== Result.OK) throw new Error(`dongle on ${this.session.comPort}: HELLO rejected (RESULT ${hello.result})`);
        const info = decodeInfo(hello.body);
        if (!infoCompatible(info)) {
          throw new Error(
            `dongle on ${this.session.comPort}: incompatible protocol v${info.protoVer >>> 8}.${info.protoVer & 0xff} ` +
              `(caps 0x${info.caps.toString(16)}) — host speaks v${PROTO_VERSION >>> 8}.${PROTO_VERSION & 0xff}`,
          );
        }
        this.info = info;
        const attach = new Writer().u8(this.session.address).u32(this.session.baudRate).toBuffer();
        let att = await this.rawRequest(Op.ATTACH, attach);
        if (att.result === Result.ERR_ALREADY_ATTACHED) {
          // The dongle still holds the session of a host that went away without DETACH (taskkill on
          // «Chiqish», a crash, an OTA restart) and has not timed it out yet. Take it over instead of
          // failing this open and waiting for the dongle's silence timeout plus the bus's 10 s sweep.
          this.log.warn(`${this.colLabel}: dongle still holds a previous host's session — DETACH, then ATTACH again`);
          await this.rawRequest(Op.DETACH);
          this.lastEvseq = null; // the event counter restarts with the new session
          att = await this.rawRequest(Op.ATTACH, attach);
        }
        if (att.result !== Result.OK) throw new Error(resultText(att.result, this.ctx));
        // EVT CONNECTED already arrived (before the response) and was emitted.
        this.attached = true;
        this.probeMisses = 0;
        this.startKeepalive();
        await this.readAutoDetachBase();
      } catch (e) {
        // Parity with the actor: a failed handshake leaves nothing open and emits nothing.
        this.link = null;
        this.attached = false;
        this.rejectPending(e instanceof Error ? e : new Error(String(e)));
        await link.close().catch(() => undefined);
        throw e;
      }
    });
  }

  /** Deliberate close = today's close(): DETACH (the dongle stops polling, sends
   *  nothing to the pump), release the port, emit `disconnected` once. Bounded:
   *  an in-flight request gets at most 3 s to finish (the actor's own close()
   *  lets a wire exchange time out in ≤ 3 s as well). */
  async close(): Promise<void> {
    this.closing = true;
    this.stopKeepalive();
    const link = this.link;
    if (link) {
      if (this.pending) await Promise.race([this.chain, sleep(3000)]);
      if (this.pending) this.rejectPending(new Error('dongle driver closed'));
      if (this.attached) await this.rawRequest(Op.DETACH).catch(() => undefined);
      this.link = null;
      this.attached = false;
      this.opDose = null;
      await link.close().catch(() => undefined);
    }
    this.emit('disconnected', {});
  }

  /** The link died (USB unplug / protocol fault / timeout) or the dongle
   *  declared the pump lost. Mirrors the actor's handleTransportLost. */
  private handleLost(err: Error | undefined, cause: 'port' | 'silent' | 'protocol'): void {
    const link = this.link;
    if (!link) return;
    this.link = null;
    this.attached = false;
    this.stopKeepalive();
    this.rejectPending(err ?? new Error('link lost'));
    this.snap = { ...EMPTY_SNAPSHOT };
    this.opDose = null;
    if (cause === 'port') {
      this.log.error(
        `${this.colLabel}: COM port lost — USB adapter unplugged or reset ` +
          `(${err?.message ?? 'port closed'}); declaring link lost`,
      );
    } else if (cause === 'protocol') {
      this.log.error(`${this.colLabel}: dongle link fault — ${err?.message ?? 'protocol error'}; declaring link lost`);
      // Best effort: tell a still-listening dongle to drop the session now
      // instead of waiting for its host-silence timeout.
      link.send(encodeFrame(this.nextSeq(), Op.DETACH)).catch(() => undefined);
    }
    this.log.warn(`transport lost on ${this.session.comPort}${err ? `: ${err.message}` : ''}`);
    link.close().catch(() => undefined);
    this.emit('lost', { error: err?.message });
  }

  // ── v1.6: the board firmware update (PROTOCOL-A5 §19) ──────────────────────
  /** Stage a .pbfw on the board and apply it: DETACH → BEGIN (the 64 B header) → CHUNK × n →
   *  END (the 64 B signature; the board verifies it) → APPLY. On success the board resets to
   *  install the image, so the link is torn down here on purpose and `lost` is emitted with
   *  `expected: true` — the bus re-opens the port when it comes back (≈ 10 s) and HELLO shows
   *  the new version. On any refusal the board is re-ATTACHed and keeps its firmware. */
  async updateFirmware(image: Buffer, onProgress?: (p: FwUpdateProgress) => void): Promise<FwUpdateResult> {
    return this.enqueue(async () => {
      const hdr = parsePbfw(image);
      if (!this.link || !this.attached || !this.info) return { ok: false, step: 'precheck', error: 'not_connected' };
      if (!this.fwUpdateSupported) return { ok: false, step: 'precheck', error: 'not_supported' };
      if (!hdr) return { ok: false, step: 'precheck', error: 'bad_image' };
      if (hdr.chip !== this.info.board) return { ok: false, step: 'precheck', error: 'chip_mismatch' };
      if (!this.cleanIdle) return { ok: false, step: 'precheck', error: 'not_idle' };
      const total = hdr.imageLen;
      let step: FwUpdateStep = 'detach';
      this.stopKeepalive();
      try {
        const det = await this.rawRequest(Op.DETACH);
        if (det.result !== Result.OK) return this.fwReattach(step, `RESULT ${det.result}`, { resultCode: det.result });
        this.attached = false;
        step = 'begin';
        let r = await this.rawRequest(Op.UPDATE_BEGIN, image.subarray(0, PBFW_HDR_SIZE));
        let err = this.fwErr(r);
        if (err) return this.fwReattach(step, err.text, err);
        step = 'chunk';
        for (let off = 0; off < total; off += FWUP_CHUNK_MAX) {
          const n = Math.min(FWUP_CHUNK_MAX, total - off);
          const data = image.subarray(PBFW_HDR_SIZE + off, PBFW_HDR_SIZE + off + n);
          r = await this.rawRequest(Op.UPDATE_CHUNK, new Writer().u32(off).bytes(data).toBuffer());
          err = this.fwErr(r);
          if (err) return this.fwReattach(step, err.text, err);
          const next = r.body.remaining >= 4 ? r.body.u32() : -1; // fwErr() consumed the err byte
          if (next !== off + n) return this.fwReattach(step, `next ${next} ≠ ${off + n}`);
          onProgress?.({ sent: off + n, total });
        }
        step = 'end';
        r = await this.rawRequest(Op.UPDATE_END, image.subarray(PBFW_HDR_SIZE + total, PBFW_HDR_SIZE + total + PBFW_SIG_SIZE));
        err = this.fwErr(r);
        if (err) return this.fwReattach(step, err.text, err);
        const stagedVersion = r.body.remaining >= 2 ? fwVersionText(r.body.u16()) : hdr.fwVersion;
        step = 'apply';
        r = await this.rawRequest(Op.UPDATE_APPLY);
        err = this.fwErr(r);
        if (err) return this.fwReattach(step, err.text, err);
        // The board resets ~300 ms after answering: drop the link deliberately (no error log),
        // tell the bus it is expected; the port comes back with the new firmware in ≈ 10 s.
        const link = this.link;
        this.link = null;
        this.attached = false;
        this.snap = { ...EMPTY_SNAPSHOT };
        this.opDose = null;
        await link.close().catch(() => undefined);
        this.log.log(`${this.colLabel}: firmware ${stagedVersion} staged and applied — the board restarts to install it`);
        this.emit('lost', { error: 'firmware update: the board restarts', expected: true });
        return { ok: true, stagedVersion };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (this.link && !this.closing) this.handleLost(e instanceof Error ? e : new Error(msg), 'protocol');
        return { ok: false, step, error: `link: ${msg}` };
      }
    });
  }

  /** The `err` byte of an UPDATE_* response (null = done), or the RESULT when the request itself was
   *  refused — as a code the caller decides on, with the text for its log. */
  private fwErr(r: Response): { text: string; resultCode?: number; errCode?: number } | null {
    if (r.result !== Result.OK) return { text: `RESULT ${r.result} (${resultText(r.result, this.ctx)})`, resultCode: r.result };
    const e = r.body.remaining >= 1 ? r.body.u8() : 0;
    return e === 0 ? null : { text: fwupErrText(e), errCode: e };
  }

  /** A refusal mid-update: the board keeps its firmware; ATTACH again so the column goes on working. */
  private async fwReattach(step: FwUpdateStep, error: string, codes: { resultCode?: number; errCode?: number } = {}): Promise<FwUpdateResult> {
    this.log.warn(`${this.colLabel}: firmware update refused at ${step}: ${error} — the board keeps its firmware`);
    try {
      const att = await this.rawRequest(Op.ATTACH, new Writer().u8(this.session.address).u32(this.session.baudRate).toBuffer());
      if (att.result !== Result.OK) throw new Error(resultText(att.result, this.ctx));
      this.attached = true;
      this.startKeepalive();
      await this.readAutoDetachBase();
    } catch (e) {
      if (this.link && !this.closing) this.handleLost(e instanceof Error ? e : new Error(String(e)), 'protocol');
    }
    return { ok: false, step, error, ...codes };
  }

  /** UPDATE_STATUS: the staging state and what the boot decided at the last reset. null = not supported / no link. */
  async firmwareStatus(): Promise<FwStatus | null> {
    return this.enqueue(async () => {
      if (!this.fwUpdateSupported) return null;
      const r = await this.request(Op.UPDATE_STATUS);
      if (!r || r.result !== Result.OK || r.body.remaining < 11) return null;
      const b = r.body;
      b.u8(); // err — informational on STATUS
      const available = b.u8() === 1;
      const staged = b.u8();
      const stagedVer = b.u16();
      const bootResult = b.u8();
      const bootVersion = b.u8();
      const from = b.u16();
      const to = b.u16();
      const trial = b.remaining >= 1 ? b.u8() : 0; // v1.7 (a v1.6 board stops here)
      const attempt = b.remaining >= 1 ? b.u8() : 0;
      const rolledBack = b.remaining >= 2 ? b.u16() : 0; // v1.7: the version this board rolled back, 0 none
      return {
        available,
        staged,
        stagedVersion: stagedVer ? fwVersionText(stagedVer) : null,
        bootResult,
        bootResultName: BOOT_RESULT_NAMES[bootResult] ?? `#${bootResult}`,
        bootVersion,
        fromVersion: from ? fwVersionText(from) : null,
        toVersion: to ? fwVersionText(to) : null,
        trial,
        attempt,
        rolledBackVersion: rolledBack ? fwVersionText(rolledBack) : null,
        rolledBackBcd: rolledBack,
      };
    });
  }

  // ── Keepalive + session watchdog (outside the request queue, PROTOCOL.md §3/§5) ──
  private startKeepalive(): void {
    this.stopKeepalive();
    const period = this.opts.keepaliveMs ?? 1000;
    const lateMs = this.opts.keepaliveLateMs ?? KEEPALIVE_LATE_MS;
    this.lastKeepaliveAt = this.now();
    if (period > 0) {
      this.keepalive = setInterval(() => {
        const link = this.link;
        if (!link || !this.attached) return;
        const now = this.now();
        const late = now - this.lastKeepaliveAt - period;
        this.lastKeepaliveAt = now;
        link.flushGap(now);
        this.framesSent++;
        link.send(encodeFrame(0, Op.KEEPALIVE)).catch((e: Error) => this.handleLost(e, 'port'));
        if (late >= lateMs) {
          // The timer fired late = the event loop (or the whole process) stood still that long. After
          // 3000 ms without a host frame the dongle drops the session and tells no one (§5) — ask it now
          // instead of learning it from the operator's next Stop (asaka 2026-11-08: dead until restart).
          this.log.warn(`${this.colLabel}: keepalive ${late} ms late — the backend stalled; checking the dongle session`);
          this.probeSession('stall');
        }
      }, period);
      this.keepalive.unref?.();
    }
    const probeMs = this.opts.probeMs ?? PROBE_PERIOD_MS;
    if (probeMs > 0 && this.statsSupported) {
      this.probeTimer = setInterval(() => this.probeSession('periodic'), probeMs);
      this.probeTimer.unref?.();
    }
  }
  private stopKeepalive(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
  }

  /** The dongle's `autoDetach` count for this session, read right after ATTACH. Never fails the open:
   *  without it the first periodic check takes the value. */
  private async readAutoDetachBase(): Promise<void> {
    this.autoDetachBase = null;
    if (!this.statsSupported) return;
    try {
      const r = await this.rawRequest(Op.GET_STATS);
      const c = r.result === Result.OK ? readStatsCounters(r.body) : null;
      if (c === null) this.log.warn(`${this.colLabel}: GET_STATS after ATTACH gave no auto-detach count (RESULT ${r.result}) — the first periodic check takes it`);
      this.autoDetachBase = c ? c[STATS_AUTO_DETACH]! : null;
      if (c) this.noteStats(c, 0, 'attach');
    } catch (e) {
      this.log.warn(`${this.colLabel}: GET_STATS after ATTACH failed (${(e as Error).message}) — the first periodic check takes it`);
    }
  }

  /** Ask the dongle whether it still holds our session. GET_STATS is answered in both modes and never
   *  touches the pump; its `autoDetach` counter moves only when the dongle dropped a session on host
   *  silence, so against the value read after ATTACH it is the dongle's own testimony — nothing is
   *  inferred from timing. One unanswered check is not a dead link (a late keepalive, a slow board);
   *  PROBE_MISSES_LOST in a row are. A higher count = the dongle dropped our session → ATTACH again on
   *  the open port. Runs in the mailbox behind whatever the operator asked; one at a time. */
  private probeSession(why: 'stall' | 'periodic'): void {
    if (this.probeQueued || !this.link || !this.attached || !this.statsSupported) return;
    this.probeQueued = true;
    void this.enqueue(async () => {
      this.probeQueued = false;
      if (!this.link || !this.attached) return;
      let r: Response;
      try {
        r = await this.rawRequest(Op.GET_STATS);
      } catch (e) {
        if (!this.link || this.closing) return; // torn down meanwhile (port) — nothing left to judge
        const msg = e instanceof Error ? e.message : String(e);
        this.probeMisses++;
        if (this.probeMisses >= PROBE_MISSES_LOST) {
          this.logLastStats(); // the next open's "counters at attach" line continues these numbers
          this.handleLost(new Error(`session check: ${this.probeMisses} GET_STATS in a row unanswered (${msg})`), 'protocol');
        } else {
          this.log.warn(`${this.colLabel}: session check: no answer (${msg}) — miss ${this.probeMisses} of ${PROBE_MISSES_LOST}, the link stays up`);
        }
        return;
      }
      const missed = this.probeMisses;
      this.probeMisses = 0;
      if (!this.link) return;
      if (r.result === Result.ERR_BUSY) return; // a job is running on the dongle; only an attached one runs jobs
      if (r.result !== Result.OK) {
        this.log.warn(`${this.colLabel}: session check: GET_STATS answered RESULT ${r.result} — ignored`);
        return;
      }
      const c = readStatsCounters(r.body);
      if (c === null) return;
      this.noteStats(c, missed, 'check');
      const n = c[STATS_AUTO_DETACH]!;
      if (this.autoDetachBase === null) {
        this.autoDetachBase = n;
        return;
      }
      if (n !== this.autoDetachBase && !this.closing) {
        await this.reattachInPlace(`the dongle dropped our session after host silence (autoDetach ${this.autoDetachBase} → ${n}, ${why} check)`);
      }
    }).catch(() => undefined);
  }

  /** Keep the device's counters from an answered GET_STATS and, when this answer ends a run of misses, say
   *  what the two sides counted meanwhile: the host knows how many frames it sent since the previous
   *  answer; the device's hostFramesOk says how many of them its parser took (counted before anything is
   *  done with a frame). The difference names the side that lost the check — the one thing the 1.0.54
   *  logs could not tell for Qo'rg'ontepa 2026-11-11 15:05 (three К ПК dongles unanswered for 13 s at
   *  once; no stall, no pump fault, no port error). Log only. The window closes at the GET_STATS request,
   *  not at its answer: frames written in between are carried over (bench К ПК 0.04 2026-11-11: without
   *  that, a keepalive sent in the same tick as the check hid a swallowed check — ok +7 of 7). */
  private noteStats(c: number[], missed: number, why: 'attach' | 'check'): void {
    const now = this.now();
    const prev = this.lastStats;
    const sent = this.framesSentAtStats;
    this.lastStats = { at: now, counters: c };
    this.framesSent -= sent;
    if (why === 'attach') {
      this.log.log(`${this.colLabel}: dongle counters at attach: ${statsText(c)}`);
      return;
    }
    if (missed === 0) return;
    const run = `session check answered again after ${missed} miss${missed > 1 ? 'es' : ''}`;
    if (!prev) {
      this.log.warn(`${this.colLabel}: ${run} — no earlier counters to compare (${sent} host frames sent meanwhile)`);
      return;
    }
    const d = (i: number) => c[i]! - prev.counters[i]!;
    this.log.warn(
      `${this.colLabel}: ${run}: in ${((now - prev.at) / 1000).toFixed(1)} s the host sent ${sent} frames; the dongle counted ` +
        `ok +${d(STATS_HOST_FRAMES_OK)} (expected +${sent}) bad +${d(STATS_HOST_FRAMES_BAD)}, toHost +${d(STATS_TO_HOST)} bytes, ` +
        `txDropped +${d(STATS_TX_DROPPED)}, ringOverflow +${d(STATS_RING_OVERFLOW)}, ` +
        `autoDetach ${prev.counters[STATS_AUTO_DETACH]} → ${c[STATS_AUTO_DETACH]}`,
    );
  }

  /** Before a teardown: the counters of the last answered check and what the host sent since, so the
   *  numbers can be continued by hand from the next open's "counters at attach" line. */
  private logLastStats(): void {
    const prev = this.lastStats;
    if (!prev) {
      this.log.warn(`${this.colLabel}: no session check was answered on this link (${this.framesSent} host frames sent)`);
      return;
    }
    this.log.warn(
      `${this.colLabel}: last answered session check ${((this.now() - prev.at) / 1000).toFixed(1)} s ago: ${statsText(prev.counters)}; ` +
        `${this.framesSent} host frames sent since`,
    );
  }

  /** The dongle holds no session for us any more — it dropped ours after ≥ 3000 ms of host silence and
   *  told no one (PROTOCOL.md §5) — while the port itself is fine. ATTACH again on the open link instead
   *  of tearing everything down: the old path (close → the bus's 3 s wait → re-enumerate → a new driver)
   *  cost 3–4 s and a fresh bus entry; an ATTACH on the open port answers in 57–107 ms on a К ПК 0.04 and
   *  a hybrid 0.16, mid-fill too (bench 2026-11-10). Runs inside the mailbox (every caller is a mailbox
   *  job). The dongle's actor restarts with the session (ADR-0001: ATTACH = a fresh actor), so the bus
   *  hears `reattached` and treats the column as it would after a re-open. A refused ATTACH falls back
   *  to today's teardown. */
  private async reattachInPlace(why: string): Promise<void> {
    const link = this.link;
    if (!link || this.closing) return;
    this.log.warn(`${this.colLabel}: dongle session lost — ${why}; re-attaching on the open port`);
    this.stopKeepalive();
    this.attached = false;
    this.lastEvseq = null; // the event counter restarts with the new session
    this.opDose = null; // the device tells it again after every ATTACH
    try {
      const att = await this.rawRequest(Op.ATTACH, new Writer().u8(this.session.address).u32(this.session.baudRate).toBuffer());
      if (!this.link || this.closing) return; // closed or lost while the ATTACH was in flight
      if (att.result !== Result.OK) throw new Error(resultText(att.result, this.ctx));
      this.attached = true;
      this.probeMisses = 0;
      this.startKeepalive();
      await this.readAutoDetachBase();
      this.log.log(`${this.colLabel}: dongle session re-attached on the open port`);
      this.emit('reattached', { reason: why });
    } catch (e) {
      if (this.link && !this.closing) this.handleLost(e instanceof Error ? e : new Error(String(e)), 'protocol');
    }
  }

  // ── Requests ───────────────────────────────────────────────────────────────
  private nextSeq(): number {
    this.seq = (this.seq + 1) & 0xff;
    return this.seq;
  }

  private rejectPending(err: Error): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  /** Send one request on the open link and await its response. No queueing —
   *  callers run inside the mailbox. Applies the response snapshot before
   *  resolving. Rejects on timeout / dead link / protocol fault. */
  private rawRequest(op: Op, payload: Buffer = Buffer.alloc(0)): Promise<Response> {
    const link = this.link;
    if (!link) return Promise.reject(new Error('dongle link not open'));
    if (this.pending) return Promise.reject(new Error(`request 0x${op.toString(16)} while 0x${this.pending.op.toString(16)} in flight`));
    const seq = this.nextSeq();
    const timeoutMs = this.opts.timeouts?.[op] ?? REQUEST_TIMEOUT_MS[op];
    return new Promise<Response>((resolve, reject) => {
      const sentAt = this.now();
      let graced = false;
      const onTimeout = () => {
        const p = this.pending;
        if (!p || p.seq !== seq) return;
        // A timer that fires late means the event loop stood still past the deadline; the answer may be
        // in the port buffer, which Node reads only after due timers — give it one grace before giving up.
        if (!graced && this.now() - sentAt - timeoutMs >= TIMER_LATE_MS) {
          graced = true;
          p.timer = setTimeout(onTimeout, TIMEOUT_GRACE_MS);
          p.timer.unref?.();
          return;
        }
        this.pending = null;
        reject(new Error(`dongle request 0x${op.toString(16).padStart(2, '0')} timed out after ${timeoutMs} ms`));
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      timer.unref?.();
      this.pending = { seq, op, resolve, reject, timer };
      this.framesSent++;
      if (op === Op.GET_STATS) this.framesSentAtStats = this.framesSent;
      link.send(encodeFrame(seq, op, payload)).catch((e: Error) => {
        const p = this.pending;
        if (p?.seq === seq) {
          this.pending = null;
          clearTimeout(p.timer);
        }
        reject(e);
      });
    });
  }

  /** Session request from inside a mailbox job. Resolves null when the link is
   *  gone (already torn down + `lost` emitted), so callers fall into their
   *  "not connected" branch exactly like the actor after a transport loss. */
  private async request(op: Op, payload?: Buffer): Promise<Response | null> {
    if (!this.link || !this.attached) return null;
    try {
      const r = await this.rawRequest(op, payload);
      if (r.result === Result.ERR_NOT_ATTACHED && this.link && !this.closing) {
        // Only a dongle without a session answers that: it dropped ours after ≥ 3000 ms of host silence
        // and told no one (PROTOCOL.md §5). The caller still gets the answer (its "not connected" text is
        // unchanged); the session is ATTACHed again on the open port right here, inside the caller's
        // mailbox job — ≈ 0.1 s, instead of the column staying dead until an app restart (asaka
        // 2026-11-08 07:03 → 07:13) or the 3–4 s close → re-open of 1.0.53.
        await this.reattachInPlace(`request 0x${op.toString(16)} answered ERR_NOT_ATTACHED — the dongle holds no session`);
      }
      return r;
    } catch (e) {
      if (this.link && !this.closing) this.handleLost(e instanceof Error ? e : new Error(String(e)), 'protocol');
      return null;
    }
  }

  // ── Inbound frames ─────────────────────────────────────────────────────────
  private handleFrame(f: Frame): void {
    try {
      if (isResponseOp(f.op)) return this.handleResponse(f);
      if (isEventOp(f.op)) return this.handleEvent(f);
      this.log.warn(`${this.colLabel}: unexpected frame OP 0x${f.op.toString(16)} ignored`);
    } catch (e) {
      // A malformed frame is a protocol fault — never guess at partial data.
      this.handleLost(e instanceof FrameError ? e : new Error(`bad frame: ${(e as Error).message}`), 'protocol');
    }
  }

  private handleResponse(f: Frame): void {
    const p = this.pending;
    if (!p || f.seq !== p.seq || f.op !== (p.op | RESPONSE_FLAG)) {
      this.log.warn(`${this.colLabel}: unmatched response seq=${f.seq} op=0x${f.op.toString(16)} ignored`);
      return;
    }
    const r = new Reader(f.payload);
    const result = r.u8();
    const snap = readSnapshot(r);
    this.pending = null;
    clearTimeout(p.timer);
    this.snap = snap; // BEFORE resolve — the getters the bus reads next are current
    p.resolve({ result, snap, body: r });
  }

  private handleEvent(f: Frame): void {
    const r = new Reader(f.payload);
    const evseq = r.u8();
    if (this.lastEvseq !== null && evseq !== ((this.lastEvseq + 1) & 0xff)) {
      this.log.warn(`${this.colLabel}: dongle event gap (got ${evseq}, expected ${(this.lastEvseq + 1) & 0xff})`);
    }
    this.lastEvseq = evseq;
    this.snap = readSnapshot(r);
    switch (f.op) {
      case Ev.CONNECTED:
        r.expectEnd();
        this.emit('connected', {});
        break;
      case Ev.DISCONNECTED:
        r.expectEnd(); // confirmation only — `disconnected` is emitted by close()
        break;
      case Ev.LOST: {
        const cause = r.u8();
        r.expectEnd();
        this.handleLost(new Error(lostText(cause)), cause === 1 ? 'silent' : 'port');
        break;
      }
      case Ev.TICK: {
        r.expectEnd();
        const tick: PumpTick = {
          liters: mlToLiters(this.snap.litersMl),
          amount: this.snap.amountSom,
          state: this.snap.liveState,
        };
        this.emit('tick', tick);
        break;
      }
      case Ev.COMPLETED: {
        const litersMl = r.u32();
        const amount = r.u32();
        const reason = r.u8();
        r.expectEnd();
        const done: PumpCompleted = {
          liters: mlToLiters(litersMl),
          amount,
          reason: COMPLETION_REASONS[reason] ?? 'target',
        };
        this.emit('completed', done);
        break;
      }
      case Ev.ORDER_VOID:
        r.expectEnd();
        this.emit('orderVoid', {});
        break;
      case Ev.OPERATOR_DOSE: {
        // v1.3 (caps.OPERATOR_DOSE): a dose on the column that is not ours.
        const state = r.u8();
        const unit = r.u8();
        const value = r.u32();
        r.expectEnd();
        const dose = decodeOperatorDose(state, unit, value);
        this.opDose = dose;
        this.emit('operatorDose', { dose });
        break;
      }
      case Ev.LOG: {
        const level = r.u8();
        const msgId = r.u16();
        const n = r.u8();
        const args: number[] = [];
        for (let i = 0; i < n; i++) args.push(r.u32());
        r.expectEnd();
        const text = formatLog(msgId, args, this.ctx);
        const lvl = LOG_LEVELS[level] ?? 'log';
        this.log[lvl](text);
        break;
      }
      case Ev.SIM_WIRE:
        break; // test hook — nothing to do on a production proxy
      default:
        this.log.warn(`${this.colLabel}: unknown dongle event 0x${f.op.toString(16)} ignored`);
    }
  }

  // ── Result decoding helpers ────────────────────────────────────────────────
  private notConnected(): string {
    return `column ${this.session.comPort} not connected`;
  }

  private decodeSbros(r: Reader): SbrosResult {
    const ok = r.u8() !== 0;
    const code = r.u8();
    const hadFill = r.u8() !== 0;
    const recovered = r.u8() !== 0;
    const errId = r.u8();
    const wf = readWireFail(r);
    if (!ok) {
      return { ok: false, code: codeToStr(code), error: errText(errId, { ...this.ctx, code, wireFail: wf }), hadFill: false };
    }
    return { ok: true, code: codeToStr(code), hadFill, recovered };
  }

  private decodeOp(r: Reader): OpResult {
    const ok = r.u8() !== 0;
    const code = r.u8();
    const errId = r.u8();
    const wf = readWireFail(r);
    if (errId !== 0) return { ok: false, error: errText(errId, { ...this.ctx, code, wireFail: wf }) };
    return { ok, code: codeToStr(code) };
  }

  // ── Fill control ───────────────────────────────────────────────────────────
  async startFill(opts: {
    liters?: number;
    amount?: number;
    pricePerLiter: number;
    safetyCapLiters?: number;
    sumDose?: boolean;
  }): Promise<void> {
    return this.enqueue(async () => {
      if (!this.link) throw new Error(`Column ${this.session.comPort} not connected`);
      let flags = 0;
      if (opts.liters != null) flags |= FillFlag.HAS_LITERS;
      if (opts.amount != null) flags |= FillFlag.HAS_AMOUNT;
      if (opts.safetyCapLiters != null) flags |= FillFlag.HAS_SAFETY_CAP;
      if (opts.sumDose) {
        // v1.3. Never sent to a device without the capability: it would ignore the
        // bit and turn the amount into litres by ITS rule, not the caller's.
        if (!this.sumDoseSupported) throw new Error(`Column ${this.session.comPort}: the device has no SUM_DOSE capability`);
        if (opts.amount == null || opts.liters != null) throw new Error('a sum dose takes an amount and no litres');
        flags |= FillFlag.SUM_DOSE;
      }
      const payload = new Writer()
        .u8(flags)
        .u32(opts.liters != null ? litersToMl(opts.liters) : 0)
        .u32(opts.amount != null ? Math.round(opts.amount) : 0)
        .u32(Math.round(opts.pricePerLiter) || 0)
        .u32(opts.safetyCapLiters != null ? litersToMl(opts.safetyCapLiters) : 0)
        .toBuffer();
      const r = await this.request(Op.START_FILL, payload);
      if (!r) throw new Error(`Column ${this.session.comPort} not connected`);
      if (r.result !== Result.OK) throw new Error(resultText(r.result, this.ctx));
      r.body.expectEnd();
    });
  }

  async stop(_reason = 'manual_stop'): Promise<void> {
    return this.enqueue(async () => {
      if (!this.link) return; // nothing running — the actor's no-op
      const r = await this.request(Op.STOP);
      if (r && r.result !== Result.OK) throw new Error(resultText(r.result, this.ctx));
    });
  }

  async resume(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.link) throw new Error(`Column ${this.session.comPort} not connected`);
      const r = await this.request(Op.RESUME);
      if (!r) throw new Error(`Column ${this.session.comPort} not connected`);
      if (r.result !== Result.OK) throw new Error(resultText(r.result, this.ctx));
    });
  }

  async sbros(): Promise<SbrosResult> {
    return this.enqueue(async () => {
      const r = await this.request(Op.SBROS);
      if (!r) return { ok: false, error: this.notConnected(), hadFill: false };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx), hadFill: false };
      const res = this.decodeSbros(r.body);
      r.body.expectEnd();
      return res;
    });
  }

  async closeShift(opts?: { resetShiftCounter?: boolean }): Promise<CloseShiftResult> {
    return this.enqueue(async () => {
      // v1.5: the flag byte goes only to a device with the capability — an older device answers
      // BAD_LENGTH to any body. Without the flag the body stays empty, as always.
      const payload = opts?.resetShiftCounter && this.shiftCounterSupported ? Buffer.from([CloseShiftFlag.RESET_SHIFT]) : undefined;
      const r = await this.request(Op.CLOSE_SHIFT, payload);
      if (!r) return { ok: false, error: this.notConnected() };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx) };
      const ok = r.body.u8() !== 0;
      const errId = r.body.u8();
      const sbros = this.decodeSbros(r.body);
      r.body.expectEnd();
      if (errId !== 0) return { ok: false, error: errText(errId, this.ctx) };
      return { ok, sbros };
    });
  }

  /** v1.5: the pult's 901 (shift litres) → 0 alone, without a Sbros (the Columns page). Idle only —
   *  the device refuses otherwise (errId COUNTERS_NOT_IDLE → 'not_idle'). Never sent to a device
   *  without the capability ('unsupported', nothing on the wire). */
  async resetShiftCounter(): Promise<ShiftCounterResetResult> {
    return this.enqueue(async () => {
      const none = { ok: false, litersBefore: null, reason: null };
      if (!this.shiftCounterSupported) return { ...none, error: 'unsupported' };
      const r = await this.request(Op.RESET_SHIFT_COUNTER);
      if (!r) return { ...none, error: this.notConnected() };
      if (r.result !== Result.OK) return { ...none, error: resultText(r.result, this.ctx) };
      const ok = r.body.u8() !== 0;
      const errId = r.body.u8();
      const beforeCl = r.body.u32();
      const reason = r.body.u8();
      r.body.expectEnd();
      if (errId === ErrId.COUNTERS_NOT_IDLE) return { ...none, error: 'not_idle' };
      if (errId === ErrId.NOT_CONNECTED) return { ...none, error: 'not_connected' };
      if (errId !== 0) return { ...none, error: errText(errId, this.ctx) };
      return { ok, litersBefore: clToLiters(beforeCl), reason, ...(ok ? {} : { error: 'not_confirmed' }) };
    });
  }

  // ── НАБОР preview ──────────────────────────────────────────────────────────
  async previewLoadLiters(liters: number): Promise<OpResult> {
    return this.enqueue(async () => {
      if (!this.link) return { ok: false, error: this.notConnected() };
      // Same local guards as the actor (they precede any wire traffic there too).
      if (!(liters > 0)) return { ok: false, error: 'liters must be > 0' };
      const ml = litersToMl(liters);
      if (ml > 999999) return { ok: false, error: 'liters too large (max 999.999 L)' };
      const r = await this.request(Op.PREVIEW_LOAD, new Writer().u32(ml).toBuffer());
      if (!r) return { ok: false, error: this.notConnected() };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx) };
      const res = this.decodeOp(r.body);
      r.body.expectEnd();
      return res;
    });
  }

  /** v1.3 PREVIEW_LOAD_SUM: the preview as a sum dose (so'm). The device types it
   *  as a sum only while its own price equals `pricePerLiter`; otherwise it shows
   *  the litres the sum buys at that price (and logs why). */
  async previewLoadAmount(amount: number, pricePerLiter: number): Promise<OpResult> {
    return this.enqueue(async () => {
      if (!this.link) return { ok: false, error: this.notConnected() };
      if (!this.sumDoseSupported) return { ok: false, error: 'the device has no SUM_DOSE capability' };
      const som = Math.round(Number(amount));
      if (!(som > 0)) return { ok: false, error: 'amount must be > 0' };
      if (som > 999999) return { ok: false, error: 'amount too large (max 999 999)' };
      const payload = new Writer().u32(som).u32(Math.round(Number(pricePerLiter)) || 0).toBuffer();
      const r = await this.request(Op.PREVIEW_LOAD_SUM, payload);
      if (!r) return { ok: false, error: this.notConnected() };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx) };
      const res = this.decodeOp(r.body);
      r.body.expectEnd();
      return res;
    });
  }

  async previewClear(): Promise<OpResult> {
    return this.enqueue(async () => {
      const r = await this.request(Op.PREVIEW_CLEAR);
      if (!r) return { ok: false, error: this.notConnected() };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx) };
      const res = this.decodeOp(r.body);
      r.body.expectEnd();
      return res;
    });
  }

  // ── Price ──────────────────────────────────────────────────────────────────
  async setPrice(priceValue: number): Promise<SetPriceResult> {
    return this.enqueue(async () => {
      if (!this.link) return { ok: false, error: this.notConnected() };
      if (!Number.isInteger(priceValue) || priceValue <= 0 || priceValue > 999999) {
        const error = `price value ${priceValue} out of pump range 1..999999`;
        this.log.warn(`set price ${this.session.comPort}: ${error}`);
        return { ok: false, error };
      }
      const r = await this.request(Op.SET_PRICE, new Writer().u32(priceValue).toBuffer());
      if (!r) return { ok: false, error: this.notConnected() };
      if (r.result !== Result.OK) return { ok: false, error: resultText(r.result, this.ctx) };
      const ok = r.body.u8() !== 0;
      const code = r.body.u8();
      const priceEcho = r.body.u32();
      const errId = r.body.u8();
      const wf = readWireFail(r.body);
      r.body.expectEnd();
      if (errId !== 0) return { ok: false, error: errText(errId, { ...this.ctx, code, wireFail: wf, value: priceValue }) };
      const codeStr = codeToStr(code) ?? '';
      return { ok, code: codeStr, codeName: CODE_NAMES[codeStr] ?? 'Unknown', priceEcho };
    });
  }

  // ── Local buttons (the pult's 111 / 222 / 333, PROTOCOL.md v1.1) ──────────
  /** SET_BUTTON_MODE: the dongle runs the whole sequence (clean idle only:
   *  FSM idle + a fresh Test reading 05, then Ostanov → Sbros → cmd '8' magic →
   *  Test) and reports the mode the pump read back. The dongle emits LOG 37 with
   *  the actor's own result line, so nothing is logged here. */
  async setButtonMode(mode: ButtonMode): Promise<ButtonModeResult> {
    return this.enqueue(async () => {
      const fail = (error: NonNullable<ButtonModeResult['error']>, detail?: string): ButtonModeResult => ({
        ok: false,
        mode,
        reported: null,
        error,
        detail,
      });
      if (!this.link || !this.attached) return fail('not_connected');
      if (!this.buttonModeSupported) {
        return fail('unsupported', `dongle fw ${this.info ? fwVersionText(this.info.fwVer) : '?'} has no BUTTON_MODE capability (needs 0.04+)`);
      }
      const r = await this.request(Op.SET_BUTTON_MODE, new Writer().u8(buttonModeCode(mode)).toBuffer());
      if (!r) return fail('not_connected');
      if (r.result === Result.ERR_NOT_ATTACHED) return fail('not_connected');
      if (r.result !== Result.OK) return fail('no_reply', resultText(r.result, this.ctx));
      const ok = r.body.u8() !== 0;
      r.body.u8(); // the requested mode, echoed
      const reported = BUTTON_MODES_BY_CODE[r.body.u8()] ?? null;
      const code = r.body.u8();
      const statusByte = r.body.u8().toString(16).padStart(2, '0');
      const errId = r.body.u8();
      const wf = readWireFail(r.body);
      r.body.expectEnd();
      if (errId === ErrId.NOT_CONNECTED) return fail('not_connected');
      if (errId === ErrId.NOT_IDLE) return fail('not_idle', errText(errId, { ...this.ctx, code }));
      if (errId !== ErrId.NONE) return fail('no_reply', errText(errId, { ...this.ctx, code, wireFail: wf }));
      return { ok, mode, reported, statusByte };
    });
  }

  seedPricePerLiter(somPerLiter: number): void {
    if (!(somPerLiter > 0)) return;
    void this.enqueue(async () => {
      if (!this.link) return;
      await this.request(Op.SEED_PRICE, new Writer().u32(Math.round(somPerLiter)).toBuffer());
    });
  }

  setLedgerPricePerLiter(somPerLiter: number): void {
    const v = Math.round(Number(somPerLiter));
    if (!(v > 0)) return;
    void this.enqueue(async () => {
      if (!this.link) return;
      await this.request(Op.SET_LEDGER_PRICE, new Writer().u32(v).toBuffer());
    });
  }

  // ── Diagnostics / counters ─────────────────────────────────────────────────
  async test(): Promise<TestResult> {
    return this.enqueue(async () => {
      const r = await this.request(Op.TEST);
      if (!r) return { responded: false, error: 'not connected' };
      if (r.result !== Result.OK) return { responded: false, error: resultText(r.result, this.ctx) };
      const responded = r.body.u8() !== 0;
      const code = r.body.u8();
      const errId = r.body.u8();
      const wf = readWireFail(r.body);
      r.body.expectEnd();
      if (!responded) return { responded: false, error: errText(errId, { ...this.ctx, code, wireFail: wf, forTest: true }) };
      const codeStr = codeToStr(code) ?? '';
      return { responded: true, code: codeStr, codeName: CODE_NAMES[codeStr] ?? 'Unknown' };
    });
  }

  async readCounters(opts?: { shiftCounter?: boolean }): Promise<CountersResult> {
    return this.enqueue(async () => {
      const empty = { shiftLiters: null, lifetimeLiters: null, shiftVolumeLiters: null, totalCount: null };
      // v1.5: ask for the pult's 901 view only when the caller shows it AND the device has the
      // capability (two more keys on the pult). Otherwise the body stays empty, as always.
      // v1.8: with the capability the WIDE flag goes out on every read and the reply ends with the 902
      // as u64 — the u32 pair saturates at 0xFFFFFFFF past 42 949 672.95 L, the u64 is the value.
      const wide = this.countersWideSupported;
      const flags = (opts?.shiftCounter && this.shiftCounterSupported ? CountersFlag.WITH_SHIFT : 0) | (wide ? CountersFlag.WIDE : 0);
      const payload = flags ? Buffer.from([flags]) : undefined;
      const r = await this.request(Op.READ_COUNTERS, payload);
      if (!r) return { ...empty, error: this.notConnected() };
      if (r.result !== Result.OK) return { ...empty, error: resultText(r.result, this.ctx) };
      const present = r.body.u8();
      const shiftCl = r.body.u32();
      const lifetimeCl = r.body.u32();
      const shiftVolumeCl = r.body.u32();
      const totalCount = r.body.u32();
      const errId = r.body.u8();
      const errCode = r.body.u8();
      const totalCl = wide ? r.body.u64() : null; // v1.8: only when asked — a 19-byte reply to a wide request fails expectEnd()
      r.body.expectEnd();
      if (errId !== 0) return { ...empty, error: errText(errId, { ...this.ctx, code: errCode }) };
      return {
        shiftLiters: present & 1 ? clToLiters(totalCl ?? shiftCl) : null,
        lifetimeLiters: present & 2 ? clToLiters(totalCl ?? lifetimeCl) : null,
        shiftVolumeLiters: present & 4 ? clToLiters(shiftVolumeCl) : null,
        totalCount: present & 8 ? totalCount : null,
      };
    });
  }

  async readCounterRegisters(): Promise<RegisterDumpResult> {
    return this.enqueue(async () => {
      const r = await this.request(Op.READ_REGISTERS);
      if (!r || r.result !== Result.OK) return { connected: false, registers: [] };
      const connected = r.body.u8() !== 0;
      const n = r.body.u8();
      const registers: RegisterDumpResult['registers'] = [];
      for (let i = 0; i < n; i++) {
        const magic = r.body.u32();
        const ok = r.body.u8() !== 0;
        const stable = r.body.u8() !== 0;
        const has = r.body.u8();
        const price = r.body.u32();
        const volume = r.body.u32();
        const hasPrice = (has & 1) !== 0;
        const hasVolume = (has & 2) !== 0;
        registers.push({
          magic: pad6(magic),
          ok,
          stable,
          priceField: hasPrice ? pad6(price) : null,
          volumeField: hasVolume ? pad6(volume) : null,
          combinedL: hasPrice && hasVolume ? (price * 1_000_000 + volume) / 100 : null,
          volumeOnlyL: hasVolume ? volume / 100 : null,
        });
      }
      r.body.expectEnd();
      return { connected, registers };
    });
  }
}

const pad6 = (v: number): string => String(v).padStart(6, '0');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type { WireFail };
