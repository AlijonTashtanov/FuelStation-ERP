/**
 * Session watchdog on the host, without a device: the dongle drops the session after 3000 ms of host
 * silence and tells no one (PROTOCOL.md §5) — proven on the bench 2026-11-08 with a К ПК 0.04 and a
 * hybrid 0.16 (GET_STATS `autoDetach` 2 → 3 → 4 / 1 → 2 on a 4.5 s stall; the host logged nothing and
 * every request answered «Column COMx not connected» until an app restart).
 *
 * 2026-11-10 (docs/PLAN-2026-11-10-CONNECTION-STABILITY.md): the watchdog of 1.0.53 tore the link down on
 * its own — asaka 50 of 61 losses, komakay 32 of 48 were a healthy link killed by the host (a request
 * whose deadline passed while the backend stood still 2.5–3 s; the answer sat in the port buffer, which
 * Node delivers only AFTER due timers), and a real drop cost a close → 3 s → re-open while an ATTACH on the
 * open port answers in 57–107 ms on both boards, mid-fill too.
 *
 * What it pins now:
 *   A. a request timer that fires LATE (the loop stood still) gives the buffered answer one grace — no `lost`;
 *   B. one unanswered session check is not a dead link; two in a row are; an unanswered OPERATOR request still is;
 *   1. a session request answered ERR_NOT_ATTACHED → ATTACH again on the open port (`reattached`, no `lost`);
 *      the caller's text is unchanged; the next request works; keepalives flow again;
 *   2. a late keepalive / the periodic GET_STATS finding a higher `autoDetach` → the same re-attach, exactly once
 *      (the base count is re-read, so it never loops); ERR_BUSY and an unchanged count = alive;
 *   3. ATTACH answered ERR_ALREADY_ATTACHED at open (a previous host's session) → DETACH → ATTACH again;
 *   4. a device without the STATS capability is never asked and keeps the v1.1 bytes; 1. still works;
 *   5. the re-attach itself refused → today's teardown (`lost`), nothing else changes;
 *   6. close() after a re-attach still DETACHes the live session.
 *
 * Run:  npx ts-node test/dongle-session-watchdog-smoke.ts      (from backend/)
 */
import { DonglePumpDriver, readStatsCounters } from '../src/modules/columns/pump/dongle/dongle-pump-driver';
import type { IDongleLink } from '../src/modules/columns/pump/dongle/dongle-link';
import {
  Caps,
  EMPTY_SNAPSHOT,
  Ev,
  Op,
  REQUEST_TIMEOUT_MS,
  RESPONSE_FLAG,
  Reader,
  Result,
  SnapFlag,
  Writer,
  writeSnapshot,
  type Frame,
  type Snapshot,
} from '../src/modules/columns/pump/dongle/frame';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  OK   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const IDLE: Snapshot = { ...EMPTY_SNAPSHOT, flags: SnapFlag.ATTACHED | SnapFlag.PUMP_PRICE_FROM_WIRE, fsmKind: 1, lastCode: 5, pumpPrice: 7900 };
const KPK_CAPS = Caps.NATIVE_SESSION | Caps.TRANSPARENT | Caps.STATS | Caps.BUTTON_MODE; // dongle_session.c:190
const SESSION_OPS = new Set<number>([Op.START_FILL, Op.STOP, Op.RESUME, Op.SBROS, Op.CLOSE_SHIFT, Op.TEST, Op.READ_COUNTERS, Op.PREVIEW_LOAD, Op.PREVIEW_CLEAR, Op.SET_PRICE]);

/** The dongle on the other end of the USB link, with its own session state and its GET_STATS counter. */
class ScriptedDevice implements IDongleLink {
  isOpen = false;
  readonly parserStats = { frames: 0, noiseBytes: 0, badCrc: 0, badLength: 0, gapAborts: 0 };
  readonly requests: Array<{ op: number; payload: Buffer }> = [];
  keepalives = 0;
  /** The dongle's session: true = ATTACHED (a session op is served), false = TRANSPARENT (ERR_NOT_ATTACHED). */
  attached = false;
  /** stats.autoDetach — moves ONLY in dropSession(), like the firmware's auto_detach(). */
  autoDetach = 0;
  /** 12 on a К ПК dongle, 13 on a hybrid board (fw 0.16+ appends `rejected`). */
  statsFields = 12;
  /** Answer GET_STATS with ERR_BUSY (a job is running). */
  busy = false;
  /** Swallow GET_STATS (no answer at all) / swallow session ops / refuse ATTACH. */
  dropStats = false;
  dropOps = false;
  refuseAttach = false;
  /** The GET_STATS frame is lost BEFORE the device (never parsed, never counted) — the other half of a miss. */
  loseStats = false;
  /** stats.hostFramesOk (frames) / stats.toHost (BYTES) — counted where the firmware counts them (handle_frame, respond). */
  framesIn = 0;
  toHostBytes = 0;
  /** Answer GET_STATS this much later (the counters sampled at the request, as the firmware does). */
  delayStatsMs = 0;
  private handler: (f: Frame) => void = () => undefined;
  private evseq = 0;

  constructor(private readonly caps: number) {}

  async open(): Promise<void> {
    this.isOpen = true;
  }
  async close(): Promise<void> {
    this.isOpen = false;
  }
  onFrame(handler: (f: Frame) => void): void {
    this.handler = handler;
  }
  flushGap(): void {}

  /** Host silence ≥ 3000 ms as the firmware does it: session dropped, counter +1, nothing sent. */
  dropSession(): void {
    if (!this.attached) return;
    this.attached = false;
    this.autoDetach++;
  }

  private deliver(seq: number, op: number, payload: Buffer): void {
    setImmediate(() => this.handler({ seq, op, payload }));
  }
  private respond(seq: number, op: number, result: number, body?: Buffer): void {
    const head = writeSnapshot(new Writer().u8(result), IDLE).toBuffer();
    const payload = body ? Buffer.concat([head, body]) : head;
    this.toHostBytes += 6 + payload.length; // 4-byte header + payload + CRC16, as on the wire
    this.deliver(seq, op | RESPONSE_FLAG, payload);
  }
  private event(op: number): void {
    const seq = this.evseq;
    this.evseq = (this.evseq + 1) & 0xff;
    const payload = writeSnapshot(new Writer().u8(seq), IDLE).toBuffer();
    this.toHostBytes += 6 + payload.length;
    this.deliver(seq, op, payload);
  }
  private stats(): Buffer {
    const w = new Writer();
    for (let i = 0; i < this.statsFields; i++) w.u32(i === 11 ? this.autoDetach : i === 8 ? this.framesIn : i === 4 ? this.toHostBytes : 0);
    return w.toBuffer();
  }

  async send(frame: Buffer): Promise<void> {
    const len = frame[1]!;
    const seq = frame[2]!;
    const op = frame[3]!;
    const payload = Buffer.from(frame.subarray(4, 4 + len));
    if (this.loseStats && op === Op.GET_STATS) return; // never reached the device
    this.framesIn++;
    if (op === Op.KEEPALIVE) {
      this.keepalives++;
      return;
    }
    this.requests.push({ op, payload });
    switch (op) {
      case Op.HELLO:
        this.respond(seq, op, Result.OK, new Writer().u16(0x0101).u16(0x0004).u32(this.caps).u8(0).u8(0).u32(0).u32(1234).ascii('AZS0TEST0001', 12).u8(1).toBuffer());
        return;
      case Op.ATTACH:
        if (this.refuseAttach) return this.respond(seq, op, Result.ERR_BAD_LENGTH);
        if (this.attached) return this.respond(seq, op, Result.ERR_ALREADY_ATTACHED);
        this.attached = true;
        this.evseq = 0; // the event counter restarts with the session
        this.event(Ev.CONNECTED);
        return this.respond(seq, op, Result.OK);
      case Op.DETACH:
        if (this.attached) {
          this.attached = false;
          this.event(Ev.DISCONNECTED);
        }
        return this.respond(seq, op, Result.OK);
      case Op.GET_STATS: {
        if (this.dropStats) return;
        if (this.busy) return this.respond(seq, op, Result.ERR_BUSY);
        const body = this.stats(); // sampled now; a keepalive arriving before the answer goes out is not in it
        if (this.delayStatsMs) {
          setTimeout(() => this.respond(seq, op, Result.OK, body), this.delayStatsMs);
          return;
        }
        return this.respond(seq, op, Result.OK, body);
      }
      default:
        if (SESSION_OPS.has(op) && !this.attached) return this.respond(seq, op, Result.ERR_NOT_ATTACHED);
        if (this.dropOps) return;
        if (op === Op.STOP) return this.respond(seq, op, Result.OK);
        if (op === Op.TEST) return this.respond(seq, op, Result.OK, Buffer.from([1, 5, 0, 0, 0, 0, 0, 0, 0]));
        return this.respond(seq, op, Result.ERR_UNKNOWN_OP);
    }
  }
}

type Logs = { warn: string[]; error: string[]; info: string[] };
const logsOf = (): Logs & { sink: { log(m: string): void; warn(m: string): void; error(m: string): void } } => {
  const l: Logs = { warn: [], error: [], info: [] };
  return { ...l, sink: { log: (m) => l.info.push(m), warn: (m) => l.warn.push(m), error: (m) => l.error.push(m) }, warn: l.warn, error: l.error, info: l.info };
};
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ops = (d: ScriptedDevice) => d.requests.map((r) => r.op);
const count = (d: ScriptedDevice, op: number) => ops(d).filter((o) => o === op).length;
/** The event loop stands still, like the station's synchronous DB write. */
const standStill = (ms: number) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    /* busy */
  }
};
/** Fire the driver's own session check now and return once its GET_STATS is on the wire (in flight). */
async function probeInFlight(driver: DonglePumpDriver): Promise<boolean> {
  (driver as any).probeSession('periodic');
  for (let i = 0; i < 50 && !(driver as any).pending; i++) await Promise.resolve();
  return !!(driver as any).pending;
}

function driverOn(
  device: ScriptedDevice,
  logs: Logs & { sink: { log(m: string): void; warn(m: string): void; error(m: string): void } },
  extra: { keepaliveMs?: number; keepaliveLateMs?: number; probeMs?: number; timeouts?: Partial<Record<number, number>> } = {},
) {
  const lost: string[] = [];
  const reattached: string[] = [];
  const driver = new DonglePumpDriver(
    { columnId: 'c1', comPort: 'COMX', baudRate: 9600, address: 1, columnNumber: 1 },
    { linkFactory: () => device, keepaliveMs: 0, probeMs: 0, log: logs.sink, ...(extra as any) },
  );
  driver.on('lost', (info: { error?: string }) => lost.push(info?.error ?? ''));
  driver.on('reattached', (info: { reason?: string }) => reattached.push(info?.reason ?? ''));
  return { driver, lost, reattached };
}

async function main(): Promise<void> {
  // The driver's request timers are unref'd (they must not keep a shutting-down backend alive), so a test
  // that awaits an unanswered request with nothing else scheduled would let Node exit mid-await, code 0.
  const keepProcessAlive = setInterval(() => undefined, 1000);
  console.log('frame.ts:');
  check('HELLO and GET_STATS timeouts are 2500 ms (a request waits behind a pump exchange)', REQUEST_TIMEOUT_MS[Op.HELLO] === 2500 && REQUEST_TIMEOUT_MS[Op.GET_STATS] === 2500);
  {
    const twelve = new Writer();
    for (let i = 0; i < 12; i++) twelve.u32(i === 11 ? 7 : 1);
    const thirteen = new Writer();
    for (let i = 0; i < 13; i++) thirteen.u32(i === 11 ? 9 : 1);
    const eleven = new Writer();
    for (let i = 0; i < 11; i++) eleven.u32(1);
    const k = readStatsCounters(new Reader(twelve.toBuffer()));
    const h = readStatsCounters(new Reader(thirteen.toBuffer()));
    check('readStatsCounters: all 12 u32 of a К ПК body, all 13 of a hybrid body (autoDetach the 12th in both); null for a shorter body', k?.length === 12 && k[11] === 7 && h?.length === 13 && h[11] === 9 && readStatsCounters(new Reader(eleven.toBuffer())) === null);
  }

  console.log('open(): the base count is read right after ATTACH:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost } = driverOn(dev, logs);
    await driver.open();
    check('HELLO → ATTACH → GET_STATS, nothing else', JSON.stringify(ops(dev)) === JSON.stringify([Op.HELLO, Op.ATTACH, Op.GET_STATS]), JSON.stringify(ops(dev)));
    check('statsSupported from the HELLO caps', driver.statsSupported === true);
    check('no lost, no warnings', lost.length === 0 && logs.warn.length === 0, JSON.stringify(logs.warn));
    check('the device counters are logged once at attach (ok=3: HELLO, ATTACH, GET_STATS)', logs.info.filter((m) => /dongle counters at attach: ok=3 bad=0 toHostBytes=\d+ txDropped=0 ringOverflow=0 autoDetach=0$/.test(m)).length === 1, JSON.stringify(logs.info));
    await driver.close();
    check('close() still DETACHes the live session', dev.attached === false && ops(dev).at(-1) === Op.DETACH);
  }

  console.log('A. a request timer that fires late (the loop stood still) does not kill a link whose answer is buffered:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { timeouts: { [Op.GET_STATS]: 50 } });
    await driver.open();
    const sent = await probeInFlight(driver); // the device has already queued its answer (buffered I/O)
    standStill(150); // the deadline (50 ms) passes while nothing runs — asaka 11-08 12:25:54, komakay 11-08 17:32:45
    await wait(60);
    check('the check was in flight when the loop stopped', sent);
    check('no lost, no reattach — the answer was read after the late timer', lost.length === 0 && reattached.length === 0, JSON.stringify({ lost, reattached }));
    check('no "timed out" fault and no "unmatched response"', !logs.error.some((m) => /timed out/.test(m)) && !logs.warn.some((m) => /unmatched response/.test(m)), JSON.stringify({ e: logs.error, w: logs.warn }));
    check('the device still holds the session', dev.attached === true);
    await driver.close();
  }

  console.log('B. one unanswered session check is not a dead link; two in a row are; an unanswered operator request still is:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost } = driverOn(dev, logs, { timeouts: { [Op.GET_STATS]: 30 } });
    await driver.open();
    // 30 ms deadline + up to one 200 ms grace (a coalesced timer counts as late) → 300 ms per miss
    dev.dropStats = true;
    await probeInFlight(driver);
    await wait(300);
    check('1st miss: no lost, a warning names it', lost.length === 0 && logs.warn.some((m) => /session check/.test(m) && /no answer/.test(m)), JSON.stringify({ lost, w: logs.warn }));
    dev.dropStats = false;
    await probeInFlight(driver);
    await wait(60);
    // The device swallowed the check but had parsed it: both sides count 2 frames (the swallowed check + this one).
    check('answered again → both counts are logged: host sent 2, the dongle counted ok +2 (the frame reached it); toHost +71 bytes = the one earlier answer', logs.warn.filter((m) => /session check answered again after 1 miss: in [\d.]+ s the host sent 2 frames; the dongle counted ok \+2 \(expected \+2\) bad \+0, toHost \+71 bytes, txDropped \+0, ringOverflow \+0, autoDetach 0 → 0$/.test(m)).length === 1, JSON.stringify(logs.warn));
    dev.loseStats = true;
    await probeInFlight(driver);
    await wait(300);
    dev.loseStats = false;
    await probeInFlight(driver);
    await wait(60);
    // The check never reached the device: the host sent 2, the device parsed 1.
    check('a check lost before the device → ok +1 (expected +2): the host side lost it', logs.warn.filter((m) => /answered again after 1 miss: .* the host sent 2 frames; the dongle counted ok \+1 \(expected \+2\)/.test(m)).length === 1, JSON.stringify(logs.warn));
    dev.dropStats = true;
    await probeInFlight(driver);
    await wait(300);
    check('an answered check in between resets the count: the next miss is a 1st miss again', lost.length === 0, JSON.stringify(lost));
    await probeInFlight(driver);
    await wait(300);
    check('2nd miss in a row → lost, at error level', lost.length === 1 && /2 .*unanswered|unanswered.*2/.test(lost[0]!) && logs.error.some((m) => /declaring link lost/.test(m)), JSON.stringify({ lost, e: logs.error }));
    check('before the teardown: the last answered counters + the 2 frames sent since (the two unanswered checks)', logs.warn.filter((m) => /last answered session check [\d.]+ s ago: ok=\d+ bad=0 toHostBytes=\d+ txDropped=0 ringOverflow=0 autoDetach=0; 2 host frames sent since$/.test(m)).length === 1, JSON.stringify(logs.warn));
  }

  console.log('C. keepalives interleaved with the checks: the counts still agree — a frame written after a check is carried to the next window:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    dev.delayStatsMs = 45; // ~2 keepalives go out behind each request before its answer comes back
    const logs = logsOf();
    const { driver, lost } = driverOn(dev, logs, { keepaliveMs: 20, timeouts: { [Op.GET_STATS]: 120 } });
    await driver.open();
    await wait(100);
    await probeInFlight(driver);
    await wait(120); // an answered check with keepalives on both sides of it
    dev.dropStats = true;
    await probeInFlight(driver);
    await wait(400); // 120 ms deadline + up to one 200 ms grace
    dev.dropStats = false;
    await probeInFlight(driver);
    await wait(120);
    const pair = (s: string) => /the dongle counted ok \+(\d+) \(expected \+(\d+)\)/.exec(s);
    const m1 = logs.warn.map(pair).find(Boolean);
    check('the swallowed check reached the device: counted == expected (bench К ПК 11-11: a same-tick keepalive hid the loss before the carry)', !!m1 && m1[1] === m1[2] && Number(m1[1]) > 3 && lost.length === 0, JSON.stringify(logs.warn));
    dev.loseStats = true;
    await probeInFlight(driver);
    await wait(400);
    dev.loseStats = false;
    await probeInFlight(driver);
    await wait(120);
    const m2 = logs.warn.map(pair).filter(Boolean).at(-1);
    check('a check lost before the device: counted == expected − 1, keepalives notwithstanding', !!m2 && Number(m2[1]) === Number(m2[2]) - 1 && lost.length === 0, JSON.stringify(logs.warn));
    await driver.close();
  }
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost } = driverOn(dev, logs, { timeouts: { [Op.STOP]: 30 } });
    await driver.open();
    dev.dropOps = true;
    await driver.stop();
    await wait(250); // the deadline (30 ms) may get one grace

    check('an OPERATOR request unanswered still tears the link down (unchanged rule)', lost.length === 1 && /timed out/.test(lost[0]!), JSON.stringify(lost));
  }

  console.log('1. ERR_NOT_ATTACHED on a session request → ATTACH again on the open port (the caller text unchanged):');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { keepaliveMs: 20 });
    await driver.open();
    await wait(50);
    const kaBefore = dev.keepalives;
    dev.dropSession(); // the dongle timed us out silently
    let msg = '';
    try {
      await driver.stop();
    } catch (e) {
      msg = (e as Error).message;
    }
    await wait(20);
    check('stop() throws the same text as before', msg === 'Column COMX not connected', msg);
    check('no lost; reattached once, naming ERR_NOT_ATTACHED', lost.length === 0 && reattached.length === 1 && /ERR_NOT_ATTACHED/.test(reattached[0]!), JSON.stringify({ lost, reattached }));
    check('the device saw STOP → ATTACH → GET_STATS (the base count re-read), no DETACH, no HELLO', JSON.stringify(ops(dev).slice(3)) === JSON.stringify([Op.STOP, Op.ATTACH, Op.GET_STATS]), JSON.stringify(ops(dev)));
    check('the device holds our session again; the link was never closed', dev.attached === true && dev.isOpen === true);
    check('logged at warn level, not error (self-healed — no Telegram page)', logs.warn.some((m) => /dongle session lost/.test(m) && /re-attach/.test(m)) && logs.error.length === 0, JSON.stringify({ w: logs.warn, e: logs.error }));
    let second = 'resolved';
    try {
      await driver.stop();
    } catch (e) {
      second = (e as Error).message;
    }
    check('the next request works (STOP served)', second === 'resolved' && count(dev, Op.STOP) === 2);
    await wait(60);
    check('keepalives flow again after the re-attach', dev.keepalives > kaBefore + 1, `${kaBefore} → ${dev.keepalives}`);
    await driver.close();
    check('6. close() after a re-attach still DETACHes', dev.attached === false && ops(dev).at(-1) === Op.DETACH);
  }

  console.log('2a. periodic check: a higher counter → re-attach on the open port, exactly once:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { probeMs: 30 });
    await driver.open();
    await wait(100);
    check('alive: several GET_STATS, no lost, no reattach', count(dev, Op.GET_STATS) >= 2 && lost.length === 0 && reattached.length === 0, JSON.stringify(ops(dev)));
    dev.dropSession();
    await wait(150);
    check('reattached within a few periods, naming autoDetach 0 → 1 (periodic check)', reattached.length === 1 && /autoDetach 0 → 1, periodic check/.test(reattached[0]!) && lost.length === 0, JSON.stringify({ reattached, lost }));
    const attaches = count(dev, Op.ATTACH);
    await wait(150);
    check('no loop: the base count was re-read (1), later checks are quiet', attaches === 2 && count(dev, Op.ATTACH) === 2 && reattached.length === 1 && dev.attached, `${attaches} → ${count(dev, Op.ATTACH)}`);
    await driver.close();
  }

  console.log('2b. a late keepalive (the backend stalled) checks the session at once → re-attach:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { keepaliveMs: 20, keepaliveLateMs: 100, probeMs: 0 });
    await driver.open();
    await wait(80);
    const before = dev.keepalives;
    check('keepalives flow while attached', before >= 2, String(before));
    dev.dropSession(); // what the dongle does during the stall below
    standStill(250);
    await wait(60);
    check('warned about the late keepalive', logs.warn.some((m) => /keepalive \d+ ms late/.test(m)), JSON.stringify(logs.warn));
    check('re-attached at once, naming the stall check; no lost', reattached.length === 1 && /stall check/.test(reattached[0]!) && lost.length === 0 && dev.attached, JSON.stringify({ reattached, lost }));
    await driver.close();
  }

  console.log('2c. ERR_BUSY and an unchanged count mean alive:');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { probeMs: 30 });
    await driver.open();
    dev.busy = true;
    await wait(120);
    check('ERR_BUSY → no lost, no reattach', lost.length === 0 && reattached.length === 0 && count(dev, Op.GET_STATS) >= 2);
    dev.busy = false;
    await wait(120);
    check('OK with the same count → no lost, no reattach, no warnings', lost.length === 0 && reattached.length === 0 && logs.warn.length === 0, JSON.stringify(logs.warn));
    await driver.close();
  }

  console.log('3. ATTACH answered ERR_ALREADY_ATTACHED at open → DETACH → ATTACH (takeover):');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    dev.attached = true; // a previous host's session, not timed out yet
    const logs = logsOf();
    const { driver, lost } = driverOn(dev, logs);
    await driver.open();
    check('HELLO → ATTACH → DETACH → ATTACH → GET_STATS', JSON.stringify(ops(dev)) === JSON.stringify([Op.HELLO, Op.ATTACH, Op.DETACH, Op.ATTACH, Op.GET_STATS]), JSON.stringify(ops(dev)));
    check('attached, no lost, the takeover warned once', dev.attached && lost.length === 0 && logs.warn.filter((m) => /previous host/.test(m)).length === 1, JSON.stringify(logs.warn));
    check('no event-gap warning across the takeover', !logs.warn.some((m) => /event gap/.test(m)), JSON.stringify(logs.warn));
    await driver.close();
  }

  console.log('4. a device without STATS is never asked; ERR_NOT_ATTACHED still re-attaches:');
  {
    const dev = new ScriptedDevice(KPK_CAPS & ~Caps.STATS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { probeMs: 30 });
    await driver.open();
    await wait(100);
    check('HELLO → ATTACH only, no GET_STATS ever', JSON.stringify(ops(dev)) === JSON.stringify([Op.HELLO, Op.ATTACH]) && driver.statsSupported === false, JSON.stringify(ops(dev)));
    dev.dropSession();
    const t = await driver.test();
    await wait(20);
    check('test() answers not responded with the old text; re-attached, no lost, still no GET_STATS', t.responded === false && /not connected/.test(t.error ?? '') && reattached.length === 1 && lost.length === 0 && count(dev, Op.GET_STATS) === 0 && dev.attached, JSON.stringify({ t, lost, reattached, ops: ops(dev) }));
    await driver.close();
  }

  console.log('5. the re-attach itself refused → today\'s teardown (lost):');
  {
    const dev = new ScriptedDevice(KPK_CAPS);
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs);
    await driver.open();
    dev.dropSession();
    dev.refuseAttach = true;
    await driver.stop().catch(() => undefined);
    await wait(20);
    check('an ATTACH was attempted on the open port', count(dev, Op.ATTACH) === 2, JSON.stringify(ops(dev)));
    check('lost once, no reattached, logged at error level', lost.length === 1 && reattached.length === 0 && logs.error.some((m) => /declaring link lost/.test(m)), JSON.stringify({ lost, reattached, e: logs.error }));
  }

  console.log('hybrid: 13 stats fields, the count still the 12th → the same re-attach:');
  {
    const dev = new ScriptedDevice(KPK_CAPS | Caps.PULT_LINK);
    dev.statsFields = 13;
    const logs = logsOf();
    const { driver, lost, reattached } = driverOn(dev, logs, { probeMs: 30 });
    await driver.open();
    await wait(60);
    dev.dropSession();
    await wait(150);
    check('reattached naming autoDetach 0 → 1, no lost', reattached.length === 1 && /autoDetach 0 → 1/.test(reattached[0]!) && lost.length === 0 && dev.attached, JSON.stringify({ reattached, lost }));
    check('13 fields parsed: counters at attach logged at open and after the re-attach (ok=3, then the autoDetach=1 re-read)', logs.info.filter((m) => /dongle counters at attach: ok=3 bad=0 .* autoDetach=0$/.test(m)).length === 1 && logs.info.filter((m) => /dongle counters at attach: .* autoDetach=1$/.test(m)).length === 1, JSON.stringify(logs.info));
    await driver.close();
  }

  clearInterval(keepProcessAlive);
  console.log(failures ? `\n${failures} FAILED` : '\nall green');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
