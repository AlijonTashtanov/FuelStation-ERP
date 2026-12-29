/**
 * Pump driver v2 CHAOS test — adversarial, non-standard scenarios exercised
 * against the real actor + simulator through a fault-injecting transport:
 *
 *   1. stale-reply aliasing (the weekly false "wrong price" case) — wire unit
 *   2. TRK-6 case: COM silent, many KEYPAD transactions offline, then signal
 *      returns → no phantom sale, clean idle, 902 carries the offline litres
 *   3. COM port DIES mid-ERP-fill → lost, no sale; reconnect recovers the
 *      retained dose; its Sbros books NO sale (902 reconcile's job)
 *   4. CRC-garbled replies (noisy bus) → no state corruption, self-recovery
 *   5. Pusk frame lost → 0 L stall → doseArmed → ERP Resume completes normally
 *   6. keypad dose armed DURING a counter batch → closing re-probe discards it
 *   7. pump dies MID-command → every command fails FAST (latency budget: the
 *      mailbox is never starved ~20 s behind a corpse)
 *   8. loopback/echo adapter returns our own bytes → rejected, never "connected"
 *   9. preview guards: refused over an armed 0 L dose (would wipe it);
 *      lost '9' reply → ghost НАБОР swept with a best-effort Sbros
 *  10. keypad dose digits leaking into a VALID 05 frame's Price field (the
 *      "200"/"1000" false wrong-price class) → debounced + self-healing
 *
 * Run:  npx ts-node -r tsconfig-paths/register test/pump-v2-chaos.ts   (from backend/)
 */
process.env.POLL_MS_IDLE = '250';
process.env.POLL_MS_ACTIVE = '150';

import { Command, StatusCode, decode, encode, pad, trkNoHex } from '../src/modules/columns/protocol/uzsg1';
import { SimulatorSerialDriver } from './simulator-serial-driver';
import { Uzsg1PumpActor } from '../src/modules/columns/pump/uzsg1/uzsg1-actor';
import type { ITransport } from '../src/modules/columns/pump/transport/transport';
import { Uzsg1Wire } from '../src/modules/columns/pump/uzsg1/wire';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  OK   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await sleep(40);
  }
  console.error(`  FAIL timeout waiting for: ${what}`);
  failures++;
  return false;
}

type ChaosMode = 'normal' | 'silent' | 'garble' | 'dropPusk' | 'eatNineReply';

/** Fault-injecting transport between the actor and the simulator. */
class ChaosTransport implements ITransport {
  mode: ChaosMode = 'normal';
  onClose?: (err?: Error) => void;
  /** Called with (cmdChar) after each request reaches the sim. */
  afterRequest?: (cmd: string) => void;
  /** While > 0, rewrite this many code-05 Test replies' Price field to
   *  '000200' (re-encoded, VALID CRC) — models the keypad dose-digit leak
   *  (log-proven 2026-07-19: a real 05 frame carried the keyed 2.00 L as
   *  "price 200"). */
  poison05Price = 0;
  constructor(private readonly sim: SimulatorSerialDriver) {}

  async open(): Promise<void> {
    return this.sim.open();
  }
  async close(): Promise<void> {
    /* deliberate close — never fire onClose */
  }
  fireLost(): void {
    this.onClose?.(new Error('chaos: adapter died'));
  }
  async request(frame: Buffer, timeoutMs?: number): Promise<Buffer> {
    const cmd = String.fromCharCode(frame[3]);
    if (this.mode === 'silent') {
      // Model a REAL dead line: the caller's timeout must elapse before the
      // failure surfaces — otherwise the S7 latency-budget checks would be
      // measuring an instant throw, not the accumulated serial timeouts.
      await new Promise((r) => setTimeout(r, timeoutMs ?? 600));
      throw new Error('TRK reply timeout (chaos: silent line)');
    }
    if (this.mode === 'dropPusk' && cmd === Command.Pusk) {
      throw new Error('TRK reply timeout (chaos: Pusk frame lost)');
    }
    if (this.mode === 'eatNineReply' && cmd === Command.DoPolnogoBaka) {
      // The pump RECEIVED the '9' (and armed the dose) — only the reply is lost.
      await this.sim.request(frame, timeoutMs);
      throw new Error('TRK reply timeout (chaos: 9-reply eaten)');
    }
    const reply = await this.sim.request(frame, timeoutMs);
    this.afterRequest?.(cmd);
    if (this.poison05Price > 0 && cmd === Command.Test) {
      const { frame: f, crcOk } = decode(reply);
      if (crcOk && f.code === StatusCode.SbrosDozyNet) {
        this.poison05Price--;
        return encode({ trkNo: f.trkNo, command: f.command, price: pad(200, 6), volume: f.volume, error: f.error, code: f.code });
      }
    }
    if (this.mode === 'garble') {
      const bad = Buffer.from(reply);
      bad[8] ^= 0x5a; // corrupt a payload byte → CRC mismatch
      return bad;
    }
    return reply;
  }
}

// ─── Scenario 1: stale cmd-'8' reply aliased onto a Test poll ───────────────
// The exact mechanism behind the weekly false "wrong price" alerts: v1 parsed
// it as a status (code 05, Price = counter HIGH DIGITS) and cached "price 77".
// v2's wire must reject it as bad-echo so the price cache is untouchable.
async function scenarioStaleReply(): Promise<void> {
  console.log('S1: stale magic reply against a Test poll (false wrong-price)');
  const staleMagicReply = encode({
    trkNo: trkNoHex(1),
    command: Command.Magic, // late counter reply, NOT a Test echo
    price: pad(77, 6), // counter high digits — v1 cached this as the "price"
    volume: pad(616927, 6),
    error: '00',
    code: StatusCode.SbrosDozyNet, // echoes idle — looked exactly like a status
  });
  const fake: ITransport = {
    open: async () => undefined,
    close: async () => undefined,
    request: async () => staleMagicReply,
  };
  const wire = new Uzsg1Wire(() => fake, 1, 'chaos-wire');
  const r = await wire.exchange(Command.Test);
  check('stale magic reply REJECTED as bad-echo', !r.ok && (r as { fail?: string }).fail === 'bad-echo');
}

// ─── Scenarios 2-6: actor over the chaos transport ──────────────────────────
async function scenarios(): Promise<void> {
  const sim = new SimulatorSerialDriver({ columnId: 'c6', path: 'SIM6', initialLifetimeL: 500, litersPerSecond: 5 });
  const chaos = new ChaosTransport(sim);
  const mkActor = () =>
    new Uzsg1PumpActor({
      columnId: 'c6',
      comPort: 'SIM6',
      baudRate: 9600,
      address: 1,
      columnNumber: 6,
      transportFactory: (opts) => {
        chaos.onClose = opts.onClose;
        return chaos;
      },
    });
  const inject = (cmd: string, price = '000000', volume = '000000') =>
    sim.request(encode({ trkNo: trkNoHex(1), command: cmd, price, volume, error: '00', code: '00' }));
  /** One full KEYPAD transaction directly on the pump (actor can't see it). */
  const keypadFill = async (runMs: number) => {
    await inject(Command.Pusk);
    await sleep(runMs);
    await inject(Command.Ostanov);
    await inject(Command.Sbros);
  };

  let actor = mkActor();
  let completions: Array<{ liters: number; amount: number; reason: string }> = [];
  let lostEvents = 0;
  const hook = (a: Uzsg1PumpActor) => {
    a.on('completed', (c) => completions.push(c));
    a.on('lost', () => lostEvents++);
  };
  hook(actor);
  await actor.open();
  actor.setLedgerPricePerLiter(7000);
  await actor.setPrice(7000);
  const base = await actor.readCounters();
  check('baseline 902 read', base.shiftLiters !== null, base.error);

  // ── S2: TRK-6 case — pump power dies (port stays open), keypad transactions
  //        happen offline, then power returns. The silent-port detector must
  //        declare the link LOST (bench 2026-07-19: dashboard used to keep
  //        showing "Bo'sh/Ulangan" forever); the bus then reconnects and the
  //        offline litres arrive via 902 for the wire-gap reconcile. ──
  console.log('S2: pump power off (silent port) → lost declared; keypad fills offline; reconnect (TRK-6)');
  chaos.mode = 'silent';
  await waitFor(() => lostEvents === 1, 8000, 'silent-port detector declares lost');
  check('sustained silence → link declared LOST (dashboard goes disconnected)', lostEvents === 1);
  check('no phantom activity while silent', completions.length === 0);
  await keypadFill(300); // ~1.5 L — pump runs on its own power/keypad
  await keypadFill(300); // ~1.5 L
  await keypadFill(400); // ~2.0 L — "orada ko'p transaksiya bo'ldi"
  chaos.mode = 'normal'; // power returns
  // The bus would reopen the driver on its 3s/10s sweep — emulate the reconnect.
  actor = mkActor();
  hook(actor);
  await actor.open();
  actor.setLedgerPricePerLiter(7000);
  await waitFor(() => actor.liveState === 'idle', 3000, 'clean idle after reconnect');
  await sleep(400);
  check('NO phantom completed for offline fills (driver level)', completions.length === 0, JSON.stringify(completions));
  const after = await actor.readCounters();
  const delta = (after.shiftLiters ?? 0) - (base.shiftLiters ?? 0);
  check('902 carries the offline litres for bus reconcile', delta > 4.5 && delta < 6.5, `delta=${delta.toFixed(2)} L`);
  // (bus side: pendingReconcile/anchoredGap books this delta as ONE 'lost'
  //  sale at settings price — gap ≤ GAP_SANITY_CAP_L (5000 L, raised from 100
  //  on 2026-07-19 so POS-down keypad selling always books) auto; above it
  //  error-logged + admin review. See columns-bus.service.ts recordLostSale.)

  // ── S3: port DIES mid-ERP-fill, reconnect recovers the retained dose ──
  console.log('S3: adapter dies mid-ERP-fill → lost; reconnect → recovered dose, no phantom sale');
  completions = [];
  const before3 = after.shiftLiters ?? 0;
  const lostBefore = lostEvents;
  await actor.startFill({ liters: 3, pricePerLiter: 7000 });
  await waitFor(() => actor.liveState === 'filling', 2000, 'fill running');
  await sleep(250); // ~1.2 L dispensed
  chaos.fireLost(); // USB adapter died
  check('lost emitted once, no completion', lostEvents === lostBefore + 1 && completions.length === 0);
  await sleep(800); // pump finishes the 3 L dose on its own (hardware autonomy)
  // reconnect = the bus opens a NEW driver on the same pump
  actor = mkActor();
  completions = [];
  hook(actor);
  await actor.open();
  actor.setLedgerPricePerLiter(7000);
  await waitFor(() => actor.hasFillOnTablo, 2000, 'retained dose discovered after reconnect');
  const sb = await actor.sbros();
  check('recovered dose Sbros: ok but NO sale invented (hadFill=false)', sb.ok === true && sb.hadFill === false);
  check('no completed for recovered fill', completions.length === 0, JSON.stringify(completions));
  const after3 = await actor.readCounters();
  const delta3 = (after3.shiftLiters ?? 0) - before3;
  check('902 carries the full 3 L for bus reconcile', Math.abs(delta3 - 3) < 0.05, `delta=${delta3.toFixed(3)} L`);

  // ── S4: noisy bus (CRC-garbled replies) ──
  console.log('S4: CRC-garbled replies (noisy bus)');
  chaos.mode = 'garble';
  await sleep(700); // several garbled polls
  check('garbage never applied (still clean idle, 0 L)', actor.liveState === 'idle' && completions.length === 0);
  chaos.mode = 'normal';
  await waitFor(() => actor.liveState === 'idle', 1500, 'recovery after noise');
  // The reconnected actor's first CLEAN code-05 poll is its first chance to
  // observe the wire price — it must read exactly the firmware's 7000, never
  // a garbage value leaked through the noise window.
  await waitFor(() => actor.pumpPrice === 7000, 2000, 'wire price observed clean after noise');
  check('pumpPrice observed clean (7000), never poisoned', actor.pumpPrice === 7000, `pumpPrice=${actor.pumpPrice}`);

  // ── S5: Pusk frame lost → 0 L stall → doseArmed → Resume completes ──
  console.log('S5: Pusk lost → 0 L stall (doseArmed) → ERP Resume');
  completions = [];
  chaos.mode = 'dropPusk';
  await actor.startFill({ liters: 2, pricePerLiter: 7000 }); // arm ok, Pusk lost
  await waitFor(() => actor.doseArmed, 3000, '0 L stall detected (doseArmed)');
  check('stall reports idle + doseArmed (Resume/Cancel card)', actor.liveState === 'idle' && actor.doseArmed);
  chaos.mode = 'normal';
  await actor.resume();
  await waitFor(() => actor.hasFillOnTablo && !actor.doseArmed, 3000, 'dose completes after resume');
  const sb5 = await actor.sbros();
  check(
    'resumed dose books exactly ONE sale of 2 L',
    sb5.ok === true && sb5.hadFill === true && completions.length === 1 && Math.abs(completions[0].liters - 2) < 0.01,
    JSON.stringify(completions),
  );

  // ── S6: keypad dose armed DURING a counter batch → batch discarded ──
  console.log('S6: keypad arms a dose mid-counter-read → closing re-probe discards');
  let magicSeen = 0;
  chaos.afterRequest = (cmd) => {
    if (cmd === Command.Magic && ++magicSeen === 3) {
      // operator arms 5 L on the pult in the middle of our register batch
      void inject(Command.DoPolnogoBaka, '000000', pad(5000, 6));
    }
  };
  const dirty = await actor.readCounters();
  chaos.afterRequest = undefined;
  check(
    'mid-batch keypad arming → counters DISCARDED (typed refusal)',
    dirty.shiftLiters === null && !!dirty.error && /left clean idle|not at clean idle/.test(dirty.error ?? ''),
    dirty.error,
  );
  await inject(Command.Sbros); // clean up the armed preview
  await waitFor(() => actor.liveState === 'idle', 1500, 'idle after cleanup');
  const clean = await actor.readCounters();
  check('clean read works again after cleanup', clean.shiftLiters !== null, clean.error);

  // ── S7: pump dies MID-command → commands fail FAST (mailbox never starved) ──
  // Pre-fix a dying pump burned 3×1.5 s per register × 4 registers ≈ 20 s
  // inside ONE mailbox job — dashboard ticks and queued commands frozen behind
  // it. The fail-fast must abort the batch on 2 consecutive unanswered reads.
  console.log('S7: pump dies mid-command → latency budget (fail-fast, no 20 s stall)');
  const lostBefore7 = lostEvents;
  let magics7 = 0;
  chaos.afterRequest = (cmd) => {
    if (cmd === Command.Magic && ++magics7 === 2) chaos.mode = 'silent'; // dies mid-batch
  };
  const t7a = Date.now();
  const dead7 = await actor.readCounters();
  const counterMs = Date.now() - t7a;
  chaos.afterRequest = undefined;
  check(
    'mid-batch death → counters aborted, typed error',
    dead7.shiftLiters === null && /aborted|not at clean idle/.test(dead7.error ?? ''),
    dead7.error,
  );
  check(`counter abort within budget (${counterMs} ms < 8000)`, counterMs < 8000);
  const t7b = Date.now();
  const sb7 = await actor.sbros(); // full silence: verified-sbros must give up bounded
  const sbrosMs = Date.now() - t7b;
  check('sbros on dead pump fails (no fake ok)', sb7.ok === false);
  check(`sbros failure within budget (${sbrosMs} ms < 8000)`, sbrosMs < 8000);
  chaos.mode = 'normal';
  await waitFor(() => actor.liveState === 'idle', 3000, 'recovery after S7');
  check('no lost/teardown from the bounded failures', lostEvents === lostBefore7, `lost=${lostEvents}`);

  // ── S8: loopback/echo adapter (mis-wired USB) returns OUR OWN frame ──
  // Passes CRC and command/address echo — byte-identity is the only tell. Must
  // be rejected so a column never shows "connected" to a mirror.
  console.log('S8: echo adapter → rejected, never connected');
  const echoFake: ITransport = {
    open: async () => undefined,
    close: async () => undefined,
    request: async (frame: Buffer) => Buffer.from(frame),
  };
  const echoWire = new Uzsg1Wire(() => echoFake, 1, 'chaos-echo');
  const er = await echoWire.exchange(Command.Test);
  check('echoed frame rejected as echo', !er.ok && (er as { fail?: string }).fail === 'echo');

  // ── S9: preview guards ──
  console.log('S9: preview refused over armed dose; lost 9-reply → ghost НАБОР swept');
  completions = [];
  chaos.mode = 'dropPusk';
  await actor.startFill({ liters: 2, pricePerLiter: 7000 }); // arm ok, Pusk lost → 0 L stall
  await waitFor(() => actor.doseArmed, 3000, 'armed 0 L stall for S9');
  chaos.mode = 'normal';
  const pv9 = await actor.previewLoadLiters(9);
  check('preview REFUSED over the armed dose (would wipe it)', pv9.ok === false, pv9.error);
  check('armed dose survived the preview attempt', actor.doseArmed);
  await actor.sbros(); // cancel the armed dose (0 L → no sale)
  check('cancelling the 0 L dose books no sale', completions.length === 0, JSON.stringify(completions));
  await waitFor(() => actor.liveState === 'idle' && !actor.doseArmed, 2000, 'idle after cancel');
  chaos.mode = 'eatNineReply'; // pump arms the preview but the reply is lost
  const pv9b = await actor.previewLoadLiters(5);
  chaos.mode = 'normal';
  check('lost 9-reply → previewLoad reports failure', pv9b.ok === false);
  const t9 = await actor.test();
  check(
    'ghost НАБОР swept (pump back at clean idle, not armed)',
    t9.responded === true && t9.code === StatusCode.SbrosDozyNet,
    `code=${t9.code}`,
  );

  // ── S10: keypad dose-digit leak into the 05 Price field (the "200"/"1000"
  //         false wrong-price class, log-proven on the real bench + AGZS-5
  //         production). ONE valid frame carrying it must never poison the
  //         cache; only 2 consecutive agreeing polls change the price; and a
  //         poisoned cache self-heals from the next quiet polls. ──
  console.log('S10: dose-digit "price 200" in a valid 05 frame → debounced, self-healing');
  await waitFor(() => actor.pumpPrice === 7000, 3000, 'steady wire price before S10');
  chaos.poison05Price = 1; // a single Sbros→Pusk window poll
  await sleep(900); // several idle polls at 250 ms
  check('single poisoned frame REJECTED (cache still 7000)', actor.pumpPrice === 7000, `pumpPrice=${actor.pumpPrice}`);
  chaos.poison05Price = 2; // two QUIESCENT-idle samples in a row — the accept boundary
  await waitFor(() => actor.pumpPrice === 200, 3000, 'two agreeing samples accepted');
  check('two consecutive samples DO change the cache (real-change path works)', actor.pumpPrice === 200);
  await waitFor(() => actor.pumpPrice === 7000, 3000, 'self-heal from the next quiet polls');
  check('cache self-heals back to the real 7000', actor.pumpPrice === 7000);

  // The REAL leak shape (bench log 15:39:34): the poisoned 05 arrives as the
  // TRANSITION frame that ends a keypad interaction (prev state ≠ idle) plus
  // at most one trailing poll. The quiescence gate filters the transition
  // frame and the debounce holds the trailing one — the cache must survive
  // even TWO consecutive leaked frames in this shape.
  await inject(Command.Pusk); // keypad fill
  await waitFor(() => actor.liveState === 'filling', 2000, 'pult fill for the leak-shape test');
  await sleep(250);
  await inject(Command.Ostanov);
  chaos.poison05Price = 2;
  await inject(Command.Sbros); // next polls: leaked 05 ×2 (first is the transition frame)
  await waitFor(() => actor.liveState === 'idle', 2000, 'idle after keypad sbros');
  await sleep(900); // let the leaked + following clean polls all land
  check(
    'transition-shaped leak (2 frames) NEVER poisons the cache',
    actor.pumpPrice === 7000,
    `pumpPrice=${actor.pumpPrice}`,
  );

  await actor.close();
}

(async () => {
  await scenarioStaleReply();
  await scenarios();
  console.log(failures === 0 ? '\nALL CHAOS CHECKS PASSED' : `\n${failures} CHAOS CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('chaos test crashed:', e);
  process.exit(1);
});
