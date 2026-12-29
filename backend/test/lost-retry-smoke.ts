// @ts-nocheck
/* eslint-disable no-console */
/**
 * Smoke test for the USB-loss retry path of `ColumnsBusService.openColumn`.
 *
 * Calls the REAL `openColumn` with a fake column repo, a fake pump-driver
 * factory and a stubbed port auto-detect, then fires the driver's `lost`
 * event — the bench sequence of 2026-09-24 (board swapped COM12 → COM13 at
 * 15:48 by auto-detect, USB pulled at 16:04):
 *   1. the `lost` log names the port that was actually open (COM13), not the
 *      stale configured one (COM12)
 *   2. the 3 s retry re-reads the row from the DB → reopens with COM13
 *   3. the 3 s retry does NOT resurrect a column deactivated meanwhile
 *      (closeColumn found no driver to close during the retry window)
 *   4. a failed open after auto-detect logs the attempted port (COM13)
 *   5. the driver's `reattached` (the dongle dropped the session on host silence, the driver ATTACHed
 *      again on the open port — 2026-11-10) keeps the driver and recreates the state a re-open leaves:
 *      902 reconcile armed, 901 forgotten, staged order dropped, prices re-seeded; no retry, no factory call
 *
 *   npx ts-node --transpile-only test/lost-retry-smoke.ts
 */
import 'reflect-metadata';
import { EventEmitter } from 'events';
import { ColumnsBusService } from '../src/modules/columns/serial/columns-bus.service';

// The bus imports createPumpDriver through `../pump` (a re-export getter that
// dereferences the factory module at call time), so patching the factory
// module's export is enough — no real serial port is ever touched.
const factory = require('../src/modules/columns/pump/pump-driver.factory');

const proto = (ColumnsBusService as any).prototype;
const realSetTimeout = global.setTimeout;
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

class FakeDriver extends EventEmitter {
  info = null;
  constructor(
    public session: { comPort: string },
    private failOpen = false,
  ) {
    super();
  }
  async open() {
    if (this.failOpen) throw new Error('HELLO timeout');
  }
  seeds: number[] = [];
  seedPricePerLiter(v: number) {
    this.seeds.push(v);
  }
  setLedgerPricePerLiter() {}
  async close() {
    this.emit('disconnected', {});
  }
}

function fakeRepo(rows: any[]) {
  const match = (r: any, where: any) => Object.entries(where).every(([k, v]) => r[k] === v);
  return {
    async update(criteria: any, patch: any) {
      for (const r of rows) if (match(r, criteria)) Object.assign(r, patch);
    },
    async findOne({ where }: any) {
      const r = rows.find((x) => match(x, where) && !x.deletedAt);
      return r ? { ...r } : null;
    },
    async find({ where }: any) {
      return rows.filter((x) => match(x, where)).map((r) => ({ ...r }));
    },
  };
}

/** Real openColumn on a fake service instance (single-DB, local port, no agent). */
function makeBus(rows: any[]) {
  const logs: Array<[string, string]> = [];
  const calls: any[] = [];
  const bus: any = {
    drivers: new Map(),
    failedColumns: new Set(),
    pendingReconcile: new Set(),
    shiftCounters: new Map(), // v1.5: the lost handler forgets the pult's 901
    completionChain: new Map(),
    shuttingDown: false,
    cloudMode: false,
    simFillLps: 0,
    log: {
      log: (m: string) => logs.push(['log', m]),
      warn: (m: string) => logs.push(['warn', m]),
      error: (m: string) => logs.push(['error', m]),
    },
    realtime: { emitColumn() {} },
    settings: { async get() { return { pricePerLiter: 7700 }; } },
    shifts: {},
    sales: {},
    agents: { isOnline: () => false },
    isSimulatedDb: () => false,
    actingDb: () => 'db',
    dkey: (id: string) => `db::${id}`,
    // Configured port absent, the new board is the only candidate → COM13.
    resolveComPort: async () => 'COM13',
    repo: fakeRepo(rows),
  };
  bus.openColumn = function (col: any, db: string) {
    calls.push({ ...col });
    return proto.openColumn.call(this, col, db);
  };
  return { bus, logs, calls };
}

function row() {
  return {
    id: '1',
    number: 1,
    comPort: 'COM12',
    baudRate: 9600,
    deviceAddress: 1,
    fillialId: 1,
    active: true,
    deletedAt: null,
    lastLifetimeCounterL: null,
    lastLifetimeSeen: null,
  };
}

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  ← ${detail}`}`);
}
const lastWarn = (logs: Array<[string, string]>, re: RegExp) =>
  logs.filter(([l, m]) => l === 'warn' && re.test(m)).map(([, m]) => m).pop() ?? '';

/** Capture the lost handler's 3 s retry instead of waiting for it. */
const retries: Array<() => unknown> = [];
global.setTimeout = ((fn: any, ms?: number, ...a: any[]) => {
  if (ms === 3000) {
    retries.push(fn);
    return { unref() {}, ref() {}, hasRef: () => false } as any;
  }
  return realSetTimeout(fn, ms, ...a);
}) as any;

async function main() {
  // ── 1 + 2: stale configured port after auto-detect, then USB loss ─────────
  console.log('lost after auto-detect (configured COM12, board on COM13):');
  {
    const rows = [row()];
    const { bus, logs, calls } = makeBus(rows);
    let driver = new FakeDriver({ comPort: 'COM13' });
    let factoryCalls = 0;
    factory.createPumpDriver = async (o: any) => {
      factoryCalls++;
      driver = new FakeDriver({ comPort: o.comPort });
      return driver;
    };
    await bus.openColumn({ ...rows[0] }, 'db'); // the sweep passes a DB row object
    check('auto-detect persisted COM13 to the DB', rows[0].comPort === 'COM13', rows[0].comPort);
    check('driver registered', bus.drivers.has('db::1'));

    driver.emit('lost', { error: 'Operation aborted' });
    await sleep(30);
    const lost = lastWarn(logs, /lost — will retry/);
    check('lost log names the port that was open (COM13)', /\(COM13\) lost/.test(lost), lost);
    check('one 3 s retry scheduled', retries.length === 1, `${retries.length}`);

    const retry = retries.shift();
    await retry();
    check('retry reopened the column', bus.drivers.has('db::1'));
    check('retry opened with the DB row (COM13), not the stale object', calls[1]?.comPort === 'COM13', calls[1]?.comPort);
    check('factory called twice (open + retry)', factoryCalls === 2, `${factoryCalls}`);
  }

  // ── 3: column deactivated during the 3 s window ───────────────────────────
  console.log('lost, then deactivated before the retry:');
  {
    const rows = [row()];
    const { bus } = makeBus(rows);
    let driver: FakeDriver;
    let factoryCalls = 0;
    factory.createPumpDriver = async (o: any) => {
      factoryCalls++;
      driver = new FakeDriver({ comPort: o.comPort });
      return driver;
    };
    await bus.openColumn({ ...rows[0] }, 'db');
    driver.emit('lost', {});
    await sleep(30);
    rows[0].active = false; // PATCH active=false → closeColumn finds no driver (already dropped)
    const retry = retries.shift();
    await retry();
    check('deactivated column is NOT reopened', !bus.drivers.has('db::1'));
    check('factory not called for the deactivated column', factoryCalls === 1, `${factoryCalls}`);
  }

  // ── 4: open fails after auto-detect ───────────────────────────────────────
  console.log('open fails after auto-detect:');
  {
    const rows = [row()];
    const { bus, logs } = makeBus(rows);
    factory.createPumpDriver = async (o: any) => new FakeDriver({ comPort: o.comPort }, true);
    let threw = false;
    await bus.openColumn({ ...rows[0] }, 'db').catch(() => (threw = true));
    check('openColumn rejects', threw);
    const nc = lastWarn(logs, /not connected/);
    check('not-connected log names the attempted port (COM13)', /\(COM13\) not connected/.test(nc), nc);
    check('no driver left registered', !bus.drivers.has('db::1'));
  }

  // ── 5: the driver re-attached on the open port (the dongle had dropped the session; no `lost`) ──
  console.log('reattached in place (no teardown; the state of a re-open, 2026-11-10):');
  {
    const rows = [row()];
    const { bus, logs } = makeBus(rows);
    let driver: FakeDriver;
    let factoryCalls = 0;
    factory.createPumpDriver = async (o: any) => {
      factoryCalls++;
      driver = new FakeDriver({ comPort: o.comPort });
      return driver;
    };
    await bus.openColumn({ ...rows[0] }, 'db');
    const a = bus.drivers.get('db::1');
    // an ERP order staged, as startFilling() does, and a cached 901
    Object.assign(a, { shiftId: 's1', operatorId: 'u1', operatorName: 'Op', paymentMethod: 'cash', clientId: 'c1', vehiclePlate: '01A', payments: [{ method: 'cash', amount: 1 }], pricePerLiter: 7700, litersTarget: 10, fullFill: false, fillSeq: 3 });
    bus.shiftCounters.set('db::1', { liters: 1 });
    const seedsBefore = driver.seeds.length;
    const retriesBefore = retries.length;
    driver.emit('reattached', { reason: 'autoDetach 0 → 1, periodic check' });
    await sleep(30);
    check('no teardown: the same driver stays registered, the factory was not called again', bus.drivers.get('db::1') === a && a.driver === driver && factoryCalls === 1);
    check('no 3 s retry scheduled', retries.length === retriesBefore, `${retries.length - retriesBefore}`);
    check('902 reconcile armed, the 901 cache forgotten', bus.pendingReconcile.has('db::1') && !bus.shiftCounters.has('db::1'));
    check(
      'staged order dropped to the fresh-entry defaults, fillSeq bumped',
      a.shiftId === null && a.operatorId === null && a.operatorName === null && a.clientId === null && a.vehiclePlate === null && a.payments === null && a.paymentMethod === 'card' && a.pricePerLiter === 0 && a.litersTarget === null && a.fullFill === false && a.fillSeq === 4,
      JSON.stringify(a, (k, v) => (k === 'driver' ? undefined : v)),
    );
    check('prices re-seeded from settings', driver.seeds.length === seedsBefore + 1 && driver.seeds.at(-1) === 7700, JSON.stringify(driver.seeds));
    const w = lastWarn(logs, /re-attached on the open port/);
    check('logged at warn level, naming the port and the reason', /\(COM13\)/.test(w) && /periodic check/.test(w), w);
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
