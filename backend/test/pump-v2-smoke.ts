/**
 * Pump driver v2 smoke test — pure FSM unit checks + an end-to-end run of the
 * Uzsg1PumpActor against the in-memory SimulatorSerialDriver (the same class
 * the demo tenant uses, speaking real UZSG-1 frames).
 *
 * Run:  npx ts-node test/pump-v2-smoke.ts      (from backend/)
 */
process.env.POLL_MS_IDLE = '300'; // keep the test fast (default 2000)
process.env.POLL_MS_ACTIVE = '150';

import { Command, StatusCode, encode, trkNoHex } from '../src/modules/columns/protocol/uzsg1';
import { SimulatorSerialDriver } from './simulator-serial-driver';
import { Uzsg1PumpActor } from '../src/modules/columns/pump/uzsg1/uzsg1-actor';
import { applyPultLive, applyStatus, type SessionCtx } from '../src/modules/columns/pump/uzsg1/uzsg1-session';
import {
  INITIAL_PUMP_STATE,
  isDoseArmed,
  liveStateOf,
  litersOf,
  type PumpState,
} from '../src/modules/columns/pump/uzsg1/pump-state';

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
    await sleep(50);
  }
  console.error(`  FAIL timeout waiting for: ${what}`);
  failures++;
  return false;
}

// ─── Part 1: pure FSM unit checks ───────────────────────────────────────────
function fsmChecks(): void {
  console.log('FSM unit checks:');
  let idSeq = 0;
  const ctx: SessionCtx = { ledgerPrice: 7000, pumpPrice: 7000, newFillId: () => `f${++idSeq}` };
  const S = (code: string, volumeMl = 0, priceField = 0) => ({ code, volumeMl, priceField });

  // 1. phantom-НАБОР guard: keypad-armed dose reports idle, no litres.
  let t = applyStatus({ kind: 'idle' }, S(StatusCode.GotovnostKPusku, 61_000), ctx);
  check('phantom-НАБОР: code 01 from idle → pultArming, 0 L, idle', t.next.kind === 'pultArming' && litersOf(t.next) === 0 && liveStateOf(t.next) === 'idle');

  // 2. keypad Pusk after arming → pult fill.
  t = applyStatus(t.next, S(StatusCode.Pusk, 500), ctx);
  check('pultArming → flow = pult fill', t.next.kind === 'filling' && t.next.kind === 'filling' && litersOf(t.next) === 0.5);

  // 3. 0 L stall: ERP armed, pump stops with nothing flowed → doseArmed.
  const erpFill = {
    fillId: 'e1', source: 'erp' as const, mode: 'dose' as const, targetL: 10, safetyCapL: 200,
    priceLock: 7000, liters: 0, amount: 0,
  };
  let st: PumpState = { kind: 'erpArmed', fill: erpFill, stalled: false };
  t = applyStatus(st, S(StatusCode.Ostanov, 0), ctx);
  check('0 L stall → erpArmed{stalled} + doseArmed', t.next.kind === 'erpArmed' && isDoseArmed(t.next) && liveStateOf(t.next) === 'idle');

  // 4. replay guard: completed retained dose + new flow → Ostanov, totals frozen.
  const doneFill = { ...erpFill, targetL: 2, liters: 2, amount: 14000 };
  st = { kind: 'retained', fill: doneFill, complete: true };
  t = applyStatus(st, S(StatusCode.Pusk, 120), ctx);
  check('replay guard: retained{complete} + code 03 → ostanov effect, frozen 2 L',
    t.next.kind === 'retained' && litersOf(t.next) === 2 && t.effects.some((e) => e.t === 'ostanov' && e.why === 'replay-guard'));

  // 5. settle window: overshoot corrects to the settled dose; a restart (low) reading stays blocked.
  st = { kind: 'retained', fill: { ...doneFill, liters: 2.03, amount: 14210 }, complete: true };
  t = applyStatus(st, S(StatusCode.Ostanov, 2000), ctx);
  check('settle: 2.03 → settled 2.000 accepted', litersOf(t.next) === 2);
  t = applyStatus(st, S(StatusCode.Ostanov, 100), ctx);
  check('settle: restart reading 0.1 L blocked (frozen 2.03)', litersOf(t.next) === 2.03);

  // 6. recovered fill: restart with dose on tablo → retained, Sbros gives NO completed.
  t = applyStatus(INITIAL_PUMP_STATE, S(StatusCode.Ostanov, 1500), ctx);
  check('restart recovery: 04/1.5 L from unknown → retained{complete:false}', t.next.kind === 'retained' && litersOf(t.next) === 1.5);
  t = applyStatus(t.next, S(StatusCode.SbrosDozyNet), ctx);
  check('recovered + Sbros → idle, NO completed (books via 902 reconcile)',
    t.next.kind === 'idle' && !t.effects.some((e) => e.t === 'completed'));

  // 7. physical Sbros of a live fill → exactly one completed, correct reason.
  st = { kind: 'paused', fill: { ...erpFill, targetL: null, mode: 'free', liters: 3, amount: 21000 } };
  t = applyStatus(st, S(StatusCode.SbrosDozyNet), ctx);
  const completions = t.effects.filter((e) => e.t === 'completed');
  check('paused + Sbros → ONE completed (target/pos)', completions.length === 1 && (completions[0] as any).reason === 'target' && (completions[0] as any).liters === 3);

  // 8. pult accumulator: register restart across re-Pusk folds segments into
  //    ONE sale (v1-parity; the "book segment at re-Pusk" policy was tried and
  //    UNDONE 2026-07-19 — see V2-PLAN.md).
  t = applyStatus({ kind: 'idle' }, S(StatusCode.Pusk, 0), ctx); // pult fill starts (Test volume 0)
  let p = applyPultLive(t.next, 1000); // segment 1: 1.0 L
  check('pult live: 1.0 L', litersOf(p.next) === 1);
  p = applyStatus(p.next, S(StatusCode.Ostanov, 0), ctx); // pause (keeps 1.0)
  p = applyStatus(p.next, S(StatusCode.Pusk, 0), ctx); // keypad re-Pusk
  p = applyPultLive(p.next, 200); // register RESTARTED at 0.2 → total 1.2
  check('pult accumulator: restart → 1.0 + 0.2 = 1.2 L', litersOf(p.next) === 1.2);
  const done = applyStatus(p.next, S(StatusCode.SbrosDozyNet), ctx);
  const pc = done.effects.filter((e) => e.t === 'completed');
  check('pult session → ONE completed, pult_initiated, 1.2 L', pc.length === 1 && (pc[0] as any).reason === 'pult_initiated' && (pc[0] as any).liters === 1.2);

  // 9. continuation probe: register that CONTINUES across Pusk is not double-counted.
  t = applyStatus({ kind: 'idle' }, S(StatusCode.Pusk, 0), ctx);
  p = applyPultLive(t.next, 1000); // 1.0 L
  p = applyStatus(p.next, S(StatusCode.Ostanov, 0), ctx);
  p = applyStatus(p.next, S(StatusCode.Pusk, 0), ctx);
  p = applyPultLive(p.next, 1300); // register CONTINUED (1.3 ≥ 1.0)
  check('pult continuation: 1.3 L total (no base double-count)', litersOf(p.next) === 1.3);

  // 10. dry-run: ERP dose Pusk'd but the valve never opened — pump reports flow
  //     then stop, all at 0 L. Must KEEP the Resume/Cancel affordance
  //     (doseArmed), not hide the live order behind a plain idle; and a keypad
  //     Sbros of it must void the order with NO sale (bench 2026-07-19).
  st = { kind: 'erpArmed', fill: erpFill, stalled: false };
  t = applyStatus(st, S(StatusCode.Pusk, 0), ctx);
  check('dry-run: erpArmed + flow(0 ml) → filling 0 L', t.next.kind === 'filling' && litersOf(t.next) === 0);
  t = applyStatus(t.next, S(StatusCode.Ostanov, 0), ctx);
  check('dry-run stop → paused{0 L} + doseArmed (Resume stays available)',
    t.next.kind === 'paused' && isDoseArmed(t.next) && liveStateOf(t.next) === 'idle');
  t = applyStatus(t.next, S(StatusCode.SbrosDozyNet), ctx);
  check('dry-run + keypad Sbros → idle, orderVoid, NO completed',
    t.next.kind === 'idle' && t.effects.some((e) => e.t === 'orderVoid') && !t.effects.some((e) => e.t === 'completed'));

  // 11. same affordance for full-tank (free) 0 L; armed-dose keypad Sbros voids
  //     the order; a pult 0 L pause stays a plain idle (erp-only affordance).
  const freeFill = { ...erpFill, mode: 'free' as const, targetL: null };
  t = applyStatus({ kind: 'filling', fill: freeFill }, S(StatusCode.Ostanov, 0), ctx);
  check('full-tank dry-run stop → doseArmed too', t.next.kind === 'paused' && isDoseArmed(t.next));
  t = applyStatus({ kind: 'erpArmed', fill: erpFill, stalled: true }, S(StatusCode.SbrosDozyNet), ctx);
  check('armed dose + keypad Sbros → idle + orderVoid', t.next.kind === 'idle' && t.effects.some((e) => e.t === 'orderVoid'));
  t = applyStatus({ kind: 'idle' }, S(StatusCode.Pusk, 0), ctx);
  t = applyStatus(t.next, S(StatusCode.Ostanov, 0), ctx);
  check('pult 0 L pause is NOT doseArmed (no phantom Resume for keypad flows)',
    t.next.kind === 'paused' && !isDoseArmed(t.next));

  // 12. price is trusted only from a TRUE clean-idle frame: code 05 with an
  //     EMPTY Volume register. A keypad-window frame (dose digits leaking into
  //     Price, volume busy) must not emit priceObserved (bench 2026-07-19).
  t = applyStatus({ kind: 'idle' }, S(StatusCode.SbrosDozyNet, 200, 200), ctx);
  check('05 with busy Volume → NO priceObserved (keypad dose leak)',
    !t.effects.some((e) => e.t === 'priceObserved'));
  t = applyStatus({ kind: 'idle' }, S(StatusCode.SbrosDozyNet, 0, 7200), ctx);
  check('true clean idle → priceObserved 7200',
    t.effects.some((e) => e.t === 'priceObserved' && (e as any).somPerLiter === 7200));
}

// ─── Part 2: actor + simulator end-to-end ───────────────────────────────────
async function e2e(): Promise<void> {
  console.log('Actor + simulator E2E:');
  const sim = new SimulatorSerialDriver({
    columnId: 'c1',
    path: 'SIM1',
    initialLifetimeL: 100,
    litersPerSecond: 5,
  });
  const actor = new Uzsg1PumpActor({
    columnId: 'c1',
    comPort: 'SIM1',
    baudRate: 9600,
    address: 1,
    columnNumber: 1,
    transportFactory: () => sim,
  });

  const completions: Array<{ liters: number; amount: number; reason: string }> = [];
  const ticks: Array<{ liters: number; amount: number; state: string }> = [];
  let connected = false;
  actor.on('connected', () => (connected = true));
  actor.on('completed', (c) => completions.push(c));
  actor.on('tick', (t) => ticks.push(t));

  const inject = (cmd: string, price = '000000', volume = '000000') =>
    sim.request(encode({ trkNo: trkNoHex(1), command: cmd, price, volume, error: '00', code: '00' }));

  await actor.open();
  check('open + handshake → connected', connected);
  actor.setLedgerPricePerLiter(7000);
  actor.seedPricePerLiter(7000);

  // setPrice → firmware echo + wire-confirmed pumpPrice
  const sp = await actor.setPrice(7000);
  check('setPrice ok + echo', sp.ok && sp.priceEcho === 7000);
  check('pumpPrice now wire-confirmed', actor.pumpPrice === 7000);

  // ── ERP dose fill 2 L ──
  await actor.startFill({ liters: 2, pricePerLiter: 7000 });
  check('startFill → immediate filling tick', actor.liveState === 'filling');
  await waitFor(() => actor.hasFillOnTablo && actor.liveState !== 'filling', 4000, 'dose auto-stop (retained)');
  check('dose retained ≈2 L on tablo', Math.abs(2 - (ticks.at(-1)?.liters ?? 0)) < 0.01, `last tick ${JSON.stringify(ticks.at(-1))}`);
  check('no completion before Sbros', completions.length === 0);

  // counters must be REFUSED while not clean-idle (dose retained on tablo)
  const cBusy = await actor.readCounters();
  check('readCounters refused while dose retained', cBusy.shiftLiters === null && !!cBusy.error, cBusy.error);

  // resume() must REFUSE a completed retained dose (the stale-dose replay
  // class — v1 allowed this and re-ran the finished dose). Steered to Sbros.
  const rej = await actor.resume().then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
  check('resume REFUSED on completed retained dose', rej !== null && /yakunlangan/i.test(rej ?? ''), rej ?? 'resolved');

  const sb = await actor.sbros();
  check('ERP sbros ok + hadFill', sb.ok === true && sb.hadFill === true);
  check('exactly ONE completed (target, ≈2 L, 14000 so\'m)',
    completions.length === 1 && completions[0].reason === 'target' && Math.abs(completions[0].liters - 2) < 0.01 && completions[0].amount === Math.round(completions[0].liters * 7000),
    JSON.stringify(completions));
  check('post-sbros tick 0/0/idle', ticks.at(-1)?.liters === 0 && ticks.at(-1)?.state === 'idle');

  // second sbros is a harmless no-op (no double completion)
  const sb2 = await actor.sbros();
  check('re-sbros idempotent (no 2nd completion)', sb2.ok === true && sb2.hadFill === false && completions.length === 1);

  // ── counters at clean idle: 902 advanced by the dispensed 2 L ──
  const c1 = await actor.readCounters();
  check('902 read at idle = 100 + 2 L', c1.shiftLiters !== null && Math.abs(c1.shiftLiters - 102) < 0.02, `got ${c1.shiftLiters}`);

  // ── pult (keypad) fill: Pusk → pause → continue → Sbros = ONE sale (v1-parity) ──
  completions.length = 0;
  await inject(Command.Pusk); // keypad Pusk — free flow starts
  await waitFor(() => actor.isPultFill && actor.liveState === 'filling', 3000, 'pult fill detected');
  await sleep(400); // let some fuel flow
  await inject(Command.Ostanov); // keypad pause
  await waitFor(() => actor.liveState !== 'filling' && actor.hasFillOnTablo, 3000, 'pult fill paused');
  const pausedL = litersOfActor(actor);
  check('pult paused with litres on tablo', pausedL > 0.1, `${pausedL} L`);
  await inject(Command.Pusk); // keypad continue (sim register CONTINUES)
  await waitFor(() => actor.liveState === 'filling', 3000, 'pult fill resumed');
  await sleep(400);
  // Realistic keypad sequence: Ostanov FIRST, then Sbros. (Real firmware
  // IGNORES a Sbros while pumping — bench-proven; the simulator doesn't model
  // that quirk, so a mid-flow Sbros would bake more litres than the last poll
  // saw. The 0.x L difference would land in the 902 reconcile as designed,
  // but here we test the clean path.)
  await inject(Command.Ostanov);
  await waitFor(() => actor.liveState !== 'filling', 3000, 'pult fill stopped before sbros');
  await inject(Command.Sbros); // keypad Sbros — books the session
  await waitFor(() => completions.length === 1, 3000, 'pult completion');
  const pcE = completions[0];
  check('pult session → ONE completed, pult_initiated', completions.length === 1 && pcE?.reason === 'pult_initiated');
  check('pult litres > paused litres (no segment lost)', (pcE?.liters ?? 0) >= pausedL - 0.01, `${pcE?.liters} vs ${pausedL}`);
  check('pult amount = litres × ledger 7000', pcE != null && pcE.amount === Math.round(pcE.liters * 7000), JSON.stringify(pcE));

  // 902 advanced by the pult session too
  await waitFor(() => actor.liveState === 'idle', 2000, 'idle after pult sbros');
  const c2 = await actor.readCounters();
  check('902 advanced by pult litres', c2.shiftLiters !== null && pcE != null && Math.abs(c2.shiftLiters - (102 + pcE.liters)) < 0.05, `got ${c2.shiftLiters}, want ≈${102 + (pcE?.liters ?? 0)}`);

  // ── preview НАБОР arm + clear (no sale) ──
  completions.length = 0;
  const pv = await actor.previewLoadLiters(5);
  check('previewLoadLiters ok (code 01)', pv.ok === true, pv.error);
  const pvc = await actor.previewClear();
  check('previewClear ok, no sale', pvc.ok === true && completions.length === 0, pvc.error);

  // ── close ──
  await actor.close();
  check('close clean', true);
}

function litersOfActor(a: Uzsg1PumpActor): number {
  // read via the public tick surface: last emitted totals live on the tablo
  return (a as unknown as { st: PumpState }).st ? litersOf((a as unknown as { st: PumpState }).st) : 0;
}

(async () => {
  fsmChecks();
  await e2e();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('smoke test crashed:', e);
  process.exit(1);
});
