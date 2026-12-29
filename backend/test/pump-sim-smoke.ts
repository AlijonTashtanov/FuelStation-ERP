/**
 * SimulatedPumpDriver smoke — the in-memory demo pump behind IPumpDriver, plus
 * the factory's adapter choice (simulated → simulator without touching ports;
 * the MA112 adapter → the in-process UZSG-1 driver; a board that does not
 * answer HELLO, an unknown serial device, or a port the OS does not list fails
 * closed with a readable reason — a board never falls back to the in-process
 * driver).
 *
 * Run:  npx ts-node test/pump-sim-smoke.ts      (from backend/)
 */
import 'reflect-metadata';
import { createPumpDriver } from '../src/modules/columns/pump';
import { SimulatedPumpDriver } from '../src/modules/columns/pump/sim/simulated-pump-driver';
import { StatusCode } from '../src/modules/columns/pump/status-codes';
import type { PumpCompleted, PumpTick } from '../src/modules/columns/pump/pump-events';

let passed = 0;
let failed = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name} ${detail}`);
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
async function throws(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

async function main(): Promise<void> {
  // 1. factory: a simulated session gets the simulator and never enumerates ports
  let listPortsCalled = false;
  const driver = await createPumpDriver(
    {
      columnId: 'c1',
      comPort: 'SIM1',
      baudRate: 9600,
      address: 1,
      columnNumber: 1,
      simulated: { litersPerSecond: 50, initialLifetimeL: 1000 },
    },
    {
      listPorts: async () => {
        listPortsCalled = true;
        return [];
      },
    },
  );
  check('factory → SimulatedPumpDriver for a simulated session', driver instanceof SimulatedPumpDriver);
  check('factory never enumerates ports for a simulated session', !listPortsCalled);

  const events: string[] = [];
  const ticks: PumpTick[] = [];
  const completed: PumpCompleted[] = [];
  driver.on('connected', () => events.push('connected'));
  driver.on('disconnected', () => events.push('disconnected'));
  driver.on('tick', (t) => {
    events.push('tick');
    ticks.push(t);
  });
  driver.on('completed', (c) => {
    events.push('completed');
    completed.push(c);
  });

  // 2. open
  await driver.open();
  check(
    'open → connected, then an idle 0 L tick',
    events[0] === 'connected' && events[1] === 'tick' && ticks[0].state === 'idle' && ticks[0].liters === 0,
  );
  const t0 = await driver.test();
  check(
    'test() at idle → SbrosDozyNet',
    t0.responded && t0.code === StatusCode.SbrosDozyNet && t0.codeName === 'SbrosDozyNet',
  );
  const c0 = await driver.readCounters();
  check(
    'counters seeded from the stored 902 (1000 L), shift 0, count 0',
    c0.shiftLiters === 1000 && c0.lifetimeLiters === 1000 && c0.shiftVolumeLiters === 0 && c0.totalCount === 0,
  );
  check('pumpPrice unknown before any dose / setPrice', driver.pumpPrice === 0);

  // 3. dose fill: 2 L @ 7000
  await driver.startFill({ liters: 2, pricePerLiter: 7000 });
  check('startFill → state filling', driver.state === 'filling' && driver.liveState === 'filling');
  check('pumpPrice follows the dose price', driver.pumpPrice === 7000);
  check(
    'startFill while filling → Already filling',
    (await throws(() => driver.startFill({ liters: 1, pricePerLiter: 7000 }))) === 'Already filling',
  );
  const reached = await waitFor(() => driver.hasFillOnTablo);
  check('dose reaches its target and waits on the tablo (state idle)', reached && driver.state === 'idle');
  const fillingTicks = ticks.filter((t) => t.state === 'filling');
  check(
    'ticks emitted while filling, never above the dose',
    fillingTicks.length >= 1 && fillingTicks.every((t) => t.liters <= 2),
  );
  const onTablo = ticks[ticks.length - 1];
  check(
    "final tick shows the dose on the tablo: idle, 2 L, 14000 so'm",
    onTablo.state === 'idle' && onTablo.liters === 2 && onTablo.amount === 14000,
  );
  const tOn = await driver.test();
  check('test() with a dose on the tablo → Ostanov', tOn.code === StatusCode.Ostanov);
  const cGate = await driver.readCounters();
  check('counters are idle-gated (fill on tablo → error, nulls)', cGate.shiftLiters === null && !!cGate.error);
  check(
    'resume of a completed dose → «Saqlash va Sbros»',
    /Quyish yakunlangan/.test((await throws(() => driver.resume())) ?? ''),
  );
  check(
    'startFill over a tablo fill is refused',
    /Sbros/.test((await throws(() => driver.startFill({ liters: 1, pricePerLiter: 7000 }))) ?? ''),
  );

  // 4. sbros books the fill
  const evBefore = events.length;
  const sb = await driver.sbros();
  check(
    'sbros → ok, hadFill, not recovered, code SbrosDozyNet',
    sb.ok && sb.hadFill === true && sb.recovered === false && sb.code === StatusCode.SbrosDozyNet,
  );
  const tail = events.slice(evBefore);
  check(
    'sbros emits tick(0 L, idle) then completed — in that order, before returning',
    tail[0] === 'tick' && tail[1] === 'completed' && ticks[ticks.length - 1].liters === 0,
  );
  check(
    "completed = 2 L / 14000 so'm / reason target",
    completed.length === 1 && completed[0].liters === 2 && completed[0].amount === 14000 && completed[0].reason === 'target',
  );
  const c1 = await driver.readCounters();
  check(
    '902 grew by the fill (1002), 901 = 2, count = 1',
    c1.shiftLiters === 1002 && c1.lifetimeLiters === 1002 && c1.shiftVolumeLiters === 2 && c1.totalCount === 1,
  );
  check('clean idle after sbros', driver.state === 'idle' && !driver.hasFillOnTablo && !driver.doseArmed);

  // 5. amount fill: 3500 so'm @ 7000 → 0.5 L
  await driver.startFill({ amount: 3500, pricePerLiter: 7000 });
  await waitFor(() => driver.hasFillOnTablo);
  const sb2 = await driver.sbros();
  check("amount fill books 0.5 L / 3500 so'm", sb2.ok && completed[1]?.liters === 0.5 && completed[1]?.amount === 3500);

  // 6. free fill: stop / resume / safety cap
  await driver.startFill({ pricePerLiter: 7000, safetyCapLiters: 100 });
  await sleep(250); // ≥ one tick at 50 L/s → ~10 L
  await driver.stop('manual_stop');
  check(
    'stop → paused on the tablo with litres > 0 (not doseArmed)',
    driver.state === 'idle' && driver.hasFillOnTablo && !driver.doseArmed,
  );
  const frozen = ticks[ticks.length - 1].liters;
  await sleep(250);
  check('paused litres stay frozen', ticks[ticks.length - 1].liters === frozen && frozen > 0 && frozen < 100);
  await driver.resume();
  check('resume → filling again', driver.state === 'filling');
  await waitFor(() => driver.hasFillOnTablo, 4000);
  const sb3 = await driver.sbros();
  check(
    "free fill auto-stops at the safety cap and books 100 L / 700000 so'm",
    sb3.ok && completed[2]?.liters === 100 && completed[2]?.amount === 700000,
  );

  // 7. the 0 L stall: stop before the first tick → doseArmed; sbros → no sale
  await driver.startFill({ liters: 5, pricePerLiter: 7000 });
  await driver.stop();
  check(
    'stop at 0 L → doseArmed (Resume/Cancel UI), nothing on the tablo',
    driver.doseArmed && !driver.hasFillOnTablo && driver.state === 'idle',
  );
  const nBefore = completed.length;
  const sb4 = await driver.sbros();
  check(
    'sbros of an armed 0 L dose → ok, hadFill=false, no completed',
    sb4.ok && sb4.hadFill === false && completed.length === nBefore,
  );

  // 8. sbros while pumping → stopped first (recovered) and booked
  await driver.startFill({ liters: 1000, pricePerLiter: 7000 });
  await sleep(250);
  const sb5 = await driver.sbros();
  check(
    'sbros while pumping → recovered=true, booked',
    sb5.ok && sb5.recovered === true && sb5.hadFill === true && completed.length === nBefore + 1,
  );

  // 9. НАБОР preview
  const p1 = await driver.previewLoadLiters(3);
  const tp = await driver.test();
  check('previewLoadLiters(3) → ok, test() → GotovnostKPusku', p1.ok && tp.code === StatusCode.GotovnostKPusku);
  const p2 = await driver.previewClear();
  const tp2 = await driver.test();
  check('previewClear → ok, back to SbrosDozyNet', p2.ok && tp2.code === StatusCode.SbrosDozyNet);
  const p3 = await driver.previewLoadLiters(0);
  check('previewLoadLiters(0) refused', !p3.ok);

  // 10. price
  const sp0 = await driver.setPrice(0);
  check('setPrice(0) refused with the range error', !sp0.ok && /out of pump range/.test(sp0.error ?? ''));
  const sp1 = await driver.setPrice(7500);
  check(
    'setPrice(7500) → ok, echo 7500, pumpPrice 7500',
    sp1.ok && sp1.priceEcho === 7500 && driver.pumpPrice === 7500 && sp1.codeName === 'SbrosDozyNet',
  );
  check(
    'startFill with two targets → Specify only one target',
    (await throws(() => driver.startFill({ liters: 1, amount: 100, pricePerLiter: 7000 }))) === 'Specify only one target',
  );

  // 11. closeShift + diagnostics
  const cs = await driver.closeShift();
  const c2 = await driver.readCounters();
  check(
    'closeShift → ok with its sbros; 901 cleared, 902 kept',
    cs.ok && !!cs.sbros?.ok && c2.shiftVolumeLiters === 0 && (c2.shiftLiters ?? 0) > 1000,
  );
  const regs = await driver.readCounterRegisters();
  check('readCounterRegisters → connected, no registers (no register knowledge)', regs.connected && regs.registers.length === 0);
  check('isPultFill is always false', driver.isPultFill === false);

  // 11b. local-button mode (the pult's 111 / 222 / 333): idle-only, latched, reported back
  check(
    'buttonMode after open = enable (ВКЛ), supported, cleanIdle',
    driver.buttonMode === 'enable' && driver.buttonModeSupported === true && driver.cleanIdle === true,
  );
  const bm = await driver.setButtonMode('block');
  check(
    'setButtonMode(block) at clean idle → ok, reported block, Err[0] 70, latched',
    bm.ok && bm.reported === 'block' && bm.statusByte === '70' && driver.buttonMode === 'block',
  );
  await driver.previewLoadLiters(5);
  const bmBusy = await driver.setButtonMode('enable');
  check(
    'setButtonMode while a НАБОР preview is armed → not_idle, mode unchanged',
    !bmBusy.ok && bmBusy.error === 'not_idle' && driver.buttonMode === 'block' && driver.cleanIdle === false,
  );
  await driver.previewClear();
  check('cleanIdle again after previewClear', driver.cleanIdle === true);

  // 12. close
  await driver.close();
  check('close → disconnected', events[events.length - 1] === 'disconnected');
  const tc = await driver.test();
  check('test() after close → not responded', !tc.responded);
  const bmClosed = await driver.setButtonMode('enable');
  check('setButtonMode after close → not_connected, buttonMode null', bmClosed.error === 'not_connected' && driver.buttonMode === null);
  check(
    'startFill after close → not connected',
    /not connected/.test((await throws(() => driver.startFill({ liters: 1, pricePerLiter: 7000 }))) ?? ''),
  );

  // 13. factory: the port's USB identity picks the adapter
  const plain = await createPumpDriver(
    { columnId: 'c2', comPort: 'COM99', baudRate: 9600, address: 1 },
    { listPorts: async () => [{ path: 'COM99', vendorId: '0e6a', productId: '0122' }] },
  );
  check(
    'MA112 adapter → the in-process UZSG-1 driver (constructed, not opened)',
    plain.constructor.name === 'Uzsg1PumpActor' && plain.liveState === 'idle',
    plain.constructor.name,
  );
  const foreign = await throws(() =>
    createPumpDriver(
      { columnId: 'c6', comPort: 'COM95', baudRate: 9600, address: 1 },
      { listPorts: async () => [{ path: 'COM95', vendorId: '0403', productId: '6001' }] },
    ),
  );
  check('unknown serial device → fail-closed error, nothing opened', /neither a UZSG board nor an MA112/.test(foreign ?? ''), foreign ?? '');
  // A board (dongle VID/PID) that stays silent must fail closed — never the in-process driver.
  const silentLink = {
    open: async () => undefined,
    close: async () => undefined,
    send: async () => undefined,
    onFrame: () => undefined,
    flushGap: () => undefined,
    parserStats: {} as never,
    isOpen: true,
  };
  const silentBoard = await throws(() =>
    createPumpDriver(
      { columnId: 'c5', comPort: 'COM96', baudRate: 9600, address: 1 },
      {
        listPorts: async () => [{ path: 'COM96', vendorId: '0483', productId: '5740' }],
        dongleLinkFactory: () => silentLink,
      },
    ),
  );
  check('silent board → fail-closed error, no fallback', /no protocol HELLO/.test(silentBoard ?? ''), silentBoard ?? '');
  const unlisted = await throws(() =>
    createPumpDriver({ columnId: 'c3', comPort: 'COM98', baudRate: 9600, address: 1 }, { listPorts: async () => [] }),
  );
  check('unlisted port → readable fail-closed error', /not in the OS port list/.test(unlisted ?? ''), unlisted ?? '');
  const remote = await throws(() =>
    createPumpDriver({
      columnId: 'c4',
      comPort: 'COM97',
      baudRate: 9600,
      address: 1,
      transportFactory: (() => null) as never,
    }),
  );
  check('agent-tunnelled port → readable fail-closed error', /agent-tunnelled/.test(remote ?? ''), remote ?? '');

  console.log(`\n${failed === 0 ? 'ALL SIM CHECKS PASSED' : `${failed} FAILED`} (${passed} passed)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
