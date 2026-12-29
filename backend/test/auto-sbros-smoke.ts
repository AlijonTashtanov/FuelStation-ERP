/**
 * AutoSbrosService against a fake bus, a fake clock and fake settings — every rule of the
 * owner's design (2026-11-05): what qualifies, when the clock starts / restarts, the last
 * look before the wire, and the one-retry failure path.
 *   npx ts-node --transpile-only test/auto-sbros-smoke.ts      (from backend/)
 */
import { AutoSbrosService } from '../src/modules/columns/serial/auto-sbros.service';

let allOk = true;
const t = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✓' : '✗ FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`);
  allOk = allOk && ok;
};
const MIN = 60_000;

interface World {
  svc: AutoSbrosService;
  driver: any;
  cand: any;
  bus: any;
  col: any;
  settings: any;
  calls: any[];
  audits: any[];
  errors: string[];
  at: (ms: number) => Promise<void>;
}

/** One column with an ERP order finished on the tablo; `over` tweaks the starting state. */
function world(over: { settings?: any; driver?: any; cand?: any; liveLiters?: number } = {}): World {
  let now = 1_000_000;
  const driver = { hasFillOnTablo: true, liveState: 'paused', isPultFill: false, operatorDose: null, ...over.driver };
  const cand = { key: 'db::1', columnId: '1', columnNumber: 2, driver, litersTarget: 10, fullFill: false, pricePerLiter: 7400, payments: null, bookingInFlight: false, ...over.cand };
  const calls: any[] = [];
  const audits: any[] = [];
  const errors: string[] = [];
  const bus: any = {
    shiftClosing: false,
    failures: 0,
    hadFill: true,
    autoSbrosCandidates: () => [cand],
    sbros: async (id: string, patch: unknown, opts: unknown) => {
      calls.push({ id, patch, opts });
      if (bus.failures > 0) {
        bus.failures--;
        throw new Error('Sbros tasdiqlanmadi (no_reply)');
      }
      cand.driver.hasFillOnTablo = false; // the tablo is cleared, the sale is booked
      return { ok: true, hadFill: bus.hadFill };
    },
  };
  const col = { id: '1', fillialId: '5', liveLiters: over.liveLiters ?? 10 };
  const settings = { autoSbrosMinutes: 2, autoSbrosFull: true, autoSbrosDose: true, pricePerLiter: 8000, ...over.settings };
  const tdb: any = { multiTenant: false, repoSync: () => ({ findOne: async () => col }) };
  const svc = new AutoSbrosService(bus, { get: async () => settings } as any, { write: async (e: any) => audits.push(e) } as any, tdb);
  svc.now = () => now;
  (svc as any).log = { log: () => undefined, warn: () => undefined, error: (m: string) => errors.push(m) };
  return {
    svc, driver, cand, bus, col, settings, calls, audits, errors,
    /** Move the clock to `ms` after the start and run one sweep. */
    at: async (ms: number) => {
      now = 1_000_000 + ms;
      await svc.sweep();
    },
  };
}

(async () => {
  // 1. Off (0 minutes): nothing, ever.
  {
    const w = world({ settings: { autoSbrosMinutes: 0 } });
    await w.at(0);
    await w.at(120 * MIN);
    t('1 minutes = 0 → never', w.calls.length === 0);
  }
  // 2. A dose that reached its target: saved after exactly N minutes, as a bare Sbros.
  {
    const w = world();
    await w.at(0);
    await w.at(2 * MIN - 1);
    const early = w.calls.length;
    await w.at(2 * MIN);
    t('2a not before N minutes', early === 0);
    t('2b fires at N minutes, once, with no patch (staged tender/client/plate)', w.calls.length === 1 && w.calls[0].patch === undefined && w.calls[0].opts?.autoMinutes === 2, JSON.stringify(w.calls));
    t('2c audit row written as the system', w.audits.length === 1 && w.audits[0].username === 'system:auto-sbros' && w.audits[0].action === 'auto-sbros');
    await w.at(10 * MIN);
    t('2d nothing more once the tablo is clear', w.calls.length === 1);
  }
  // 3. A dose stopped part-way (7 of 10 L) is resumable — never touched.
  {
    const w = world({ liveLiters: 7 });
    await w.at(0);
    await w.at(60 * MIN);
    t('3 dose stopped part-way → never', w.calls.length === 0);
  }
  // 3b. Dose within the 0.005 L tolerance counts as reached.
  {
    const w = world({ liveLiters: 9.996 });
    await w.at(0);
    await w.at(2 * MIN);
    t('3b dose reached within 0.005 L → saved', w.calls.length === 1);
  }
  // 4. Full-tank order follows its own flag.
  {
    const off = world({ cand: { fullFill: true, litersTarget: null }, settings: { autoSbrosFull: false }, liveLiters: 33 });
    await off.at(0);
    await off.at(30 * MIN);
    const on = world({ cand: { fullFill: true, litersTarget: null }, liveLiters: 33 });
    await on.at(0);
    await on.at(2 * MIN);
    t('4a full tank, flag off → never', off.calls.length === 0);
    t('4b full tank, flag on → saved (any stop)', on.calls.length === 1);
  }
  // 5. Dose flag off.
  {
    const w = world({ settings: { autoSbrosDose: false } });
    await w.at(0);
    await w.at(30 * MIN);
    t('5 dose, flag off → never', w.calls.length === 0);
  }
  // 6. A pult (keypad) fill without a dose, 7. a pump still pumping, 7b. no ERP order staged.
  {
    const pult = world({ driver: { isPultFill: true } });
    const pumping = world({ driver: { liveState: 'filling' } });
    const noOrder = world({ cand: { litersTarget: null, fullFill: false } });
    for (const w of [pult, pumping, noOrder]) {
      await w.at(0);
      await w.at(30 * MIN);
    }
    t('6 pult fill without a dose → never', pult.calls.length === 0);
    t('7 pumping → never', pumping.calls.length === 0);
    t('7b no staged ERP order (staging lost) → never', noOrder.calls.length === 0);
  }
  // 7c. A pump that reports its nozzle (DART): hanging it up saves the ERP order at once.
  {
    const off = { autoSbrosMinutes: 0, autoSbrosFull: false, autoSbrosDose: false };
    const w = world({ settings: off, driver: { nozzleHung: false } });
    await w.at(0);
    await w.at(30 * MIN);
    const lifted = w.calls.length;
    w.driver.nozzleHung = true;
    await w.at(30 * MIN + 2_000);
    t('7c nozzle still out → waits; hung up → saved at the next sweep, setting off', lifted === 0 && w.calls.length === 1 && w.calls[0].patch === undefined && w.calls[0].opts?.autoMinutes === undefined);
    const part = world({ settings: off, driver: { nozzleHung: true }, liveLiters: 7 });
    await part.at(0);
    t('7d a dose cut short is saved too once hung up', part.calls.length === 1);
    const pult = world({ settings: off, driver: { nozzleHung: true, isPultFill: true } });
    await pult.at(0);
    t('7e a pult fill is not this service’s business (the driver books it)', pult.calls.length === 0);
    const held = world({ settings: off, driver: { nozzleHung: true } });
    held.svc.hold('1');
    await held.at(20_000);
    const during = held.calls.length;
    await held.at(26_000);
    t('7f an open fill dialog defers it, and it is saved after the dialog closes', during === 0 && held.calls.length === 1);
    const fail = world({ settings: off, driver: { nozzleHung: true } });
    fail.bus.failures = 1;
    await fail.at(0);
    await fail.at(2_000);
    const early = fail.calls.length;
    await fail.at(30_000);
    t('7g a refused save is retried once after 30 s', early === 1 && fail.calls.length === 2);
  }
  // 8. The open dialog holds the clock: a hold at 1:30 moves the deadline to 3:30.
  {
    const w = world();
    await w.at(0);
    await w.at(90_000);
    w.svc.hold('1');
    await w.at(2 * MIN);
    const atTwo = w.calls.length;
    await w.at(90_000 + 2 * MIN - 1);
    const justBefore = w.calls.length;
    await w.at(90_000 + 2 * MIN);
    t('8 hold restarts the clock (not at 2:00, not at 3:29.999, at 3:30)', atTwo === 0 && justBefore === 0 && w.calls.length === 1, `${atTwo}/${justBefore}/${w.calls.length}`);
  }
  // 9. Last look: a dose typed on the pult, a booking in flight, a shift close — postponed, then saved.
  {
    const w = world({ driver: { operatorDose: { state: 'entry', unit: 'liters', value: 5 } } });
    await w.at(0);
    await w.at(2 * MIN);
    const typing = w.calls.length;
    w.driver.operatorDose = null;
    w.cand.bookingInFlight = true;
    await w.at(2 * MIN + 5_000);
    const booking = w.calls.length;
    w.cand.bookingInFlight = false;
    w.bus.shiftClosing = true;
    await w.at(2 * MIN + 10_000);
    const closing = w.calls.length;
    w.bus.shiftClosing = false;
    await w.at(2 * MIN + 15_000);
    t('9 postponed while a pult dose is typed / a booking runs / a shift closes, then saved', typing === 0 && booking === 0 && closing === 0 && w.calls.length === 1, `${typing}/${booking}/${closing}/${w.calls.length}`);
  }
  // 10. Failure: one retry after 30 s, then give up with an error (→ Telegram).
  {
    const w = world();
    w.bus.failures = 5;
    await w.at(0);
    await w.at(2 * MIN);
    await w.at(2 * MIN + 29_000);
    const beforeRetry = w.calls.length;
    await w.at(2 * MIN + 30_000);
    await w.at(3 * 60 * MIN);
    t('10a one retry, not before 30 s, then no more', beforeRetry === 1 && w.calls.length === 2, `${beforeRetry}/${w.calls.length}`);
    t('10b gave up with an error log', w.errors.length === 1 && /failed twice/.test(w.errors[0]), JSON.stringify(w.errors));
    // The operator saves it by hand; the next finished order gets a fresh clock.
    w.driver.hasFillOnTablo = false;
    await w.at(3 * 60 * MIN + 5_000);
    w.driver.hasFillOnTablo = true;
    w.bus.failures = 0;
    await w.at(3 * 60 * MIN + 10_000);
    await w.at(3 * 60 * MIN + 10_000 + 2 * MIN);
    t('10c a new fill after the give-up gets a fresh clock', w.calls.length === 3);
  }
  // 11. Reconnect / backend restart: the bus builds a fresh entry — a new driver and no staged
  //     order (tender, client gone) — so the fill is left for the operator (owner D2, 2026-11-05).
  {
    const w = world();
    await w.at(0);
    await w.at(90_000);
    w.cand.driver = { ...w.driver };
    w.cand.litersTarget = null;
    w.cand.fullFill = false;
    w.cand.payments = null;
    await w.at(95_000);
    await w.at(60 * MIN);
    t('11 after a reconnect the fill (no staged order) is never auto-saved', w.calls.length === 0, `${w.calls.length}`);
  }
  // 13. A staged split (owner D1, 2026-11-05): 10 L × 7400 = 74 000 booked.
  {
    const misfit = world({ cand: { payments: [{ method: 'cash', amount: 80_000 }, { method: 'card', amount: 0 }] } });
    const exact = world({ cand: { payments: [{ method: 'cash', amount: 74_000 }, { method: 'card', amount: 0 }] } });
    const fits = world({ cand: { payments: [{ method: 'cash', amount: 50_000 }, { method: 'card', amount: 24_000 }] } });
    const single = world({ cand: { payments: [{ method: 'click', amount: 74_000 }] } });
    for (const w of [misfit, exact, fits, single]) {
      await w.at(0);
      await w.at(30 * MIN);
    }
    t('13a split whose first tender covers the amount → never (the dialog refuses it too)', misfit.calls.length === 0 && exact.calls.length === 0, `${misfit.calls.length}/${exact.calls.length}`);
    t('13b split that leaves a remainder → saved', fits.calls.length === 1);
    t('13c one-line payments → saved', single.calls.length === 1);
  }
  // 14. Our Sbros found the tablo already clear (a keypad Sbros won the race): no audit row.
  {
    const w = world();
    w.bus.hadFill = false;
    await w.at(0);
    await w.at(2 * MIN);
    await w.at(10 * MIN);
    t('14 tablo already clear → one Sbros, no audit row, no retry', w.calls.length === 1 && w.audits.length === 0 && w.errors.length === 0, `${w.calls.length}/${w.audits.length}/${w.errors.length}`);
  }
  // 15. A pult dose the hybrid board reports (owner Q1–Q3, 2026-11-05 second round):
  //     the Dashboard's green-card rule, under the «Doza» flag; booked as a pult Sbros (no patch).
  {
    const pultCand = { litersTarget: null, fullFill: false };
    const dose = (unit: 'liters' | 'sum', value: number, state: 'fill' | 'entry' = 'fill') => ({ state, unit, value });
    const reached = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2) }, cand: pultCand, liveLiters: 2 });
    const over = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2) }, cand: pultCand, liveLiters: 2.03 });
    const short = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2) }, cand: pultCand, liveLiters: 1.98 });
    // 16 000 so'm at 8000 = 2.00 L; 17 000 at 8000 → floor(2.125) = 2.12 L
    const sum = world({ driver: { isPultFill: true, operatorDose: dose('sum', 16_000) }, cand: pultCand, liveLiters: 2 });
    const sumShort = world({ driver: { isPultFill: true, operatorDose: dose('sum', 17_000) }, cand: pultCand, liveLiters: 2.1 });
    const flagOff = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2) }, cand: pultCand, liveLiters: 2, settings: { autoSbrosDose: false } });
    const typing = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2, 'entry') }, cand: pultCand, liveLiters: 2 });
    for (const w of [reached, over, short, sum, sumShort, flagOff, typing]) {
      await w.at(0);
      await w.at(2 * MIN);
      await w.at(30 * MIN);
    }
    t('15a pult litre dose reached → saved once at N minutes, as a bare Sbros', reached.calls.length === 1 && reached.calls[0].patch === undefined);
    t('15b pult dose overshot (2.03 of 2 L) → saved', over.calls.length === 1);
    t('15c pult dose stopped short (1.98 of 2 L) → never', short.calls.length === 0);
    t('15d pult sum dose reached (16 000 so‘m = 2.00 L) → saved', sum.calls.length === 1);
    t('15e pult sum dose short (2.10 of 2.12 L) → never', sumShort.calls.length === 0);
    t('15f «Doza» flag off → pult dose never', flagOff.calls.length === 0);
    t('15g a dose still being typed on the pult → never', typing.calls.length === 0);
    t('15h audit marks the pult dose', reached.audits.length === 1 && JSON.parse(reached.audits[0].payload).order === 'pult-dose', reached.audits[0]?.payload);
    // The operator starts typing a new dose on the pult right at the deadline → postponed, then saved.
    const w = world({ driver: { isPultFill: true, operatorDose: dose('liters', 2) }, cand: pultCand, liveLiters: 2 });
    await w.at(0);
    w.driver.operatorDose = dose('liters', 5, 'entry');
    await w.at(2 * MIN);
    const whileTyping = w.calls.length;
    t('15i last look: a dose typed on the pult at the deadline → not saved', whileTyping === 0);
  }
  // 12. The cloud (multi-tenant) never starts the timer.
  {
    const svc = new AutoSbrosService({} as any, {} as any, {} as any, { multiTenant: true } as any);
    svc.onModuleInit();
    t('12 multi-tenant → no timer', (svc as any).timer === null);
  }

  console.log(`\n=== RESULT: ${allOk ? 'ALL PASS' : 'FAILURES ABOVE'} ===`);
  process.exit(allOk ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
