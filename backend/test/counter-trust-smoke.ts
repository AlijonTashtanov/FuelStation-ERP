// @ts-nocheck
/* eslint-disable no-console */
/**
 * Smoke test for the counter-trust filter (firmware garbage rejection).
 *
 * Calls the REAL `ColumnsBusService.readTrustedCounter` (no logic copy → no
 * drift) with a fake driver + fake column repo, covering the cases that broke
 * reconcile on the flaky UZSG-1 firmware:
 *   1. stable normal read        → accepted
 *   2. stable 800 000 L garbage  → rejected (null) — the observed pm2-log case
 *   3. transient (non-repeating) → rejected (null)
 *   4. genuine board-swap (lower)→ accepted (passed through for re-baseline)
 *   5. single successful read    → accepted (plausibility still guards)
 *   6. no anchor (first reading) → accepted
 *   9–11. keypad Pusk mid-read   → TWO+ confirmed samples in hand are KEPT
 *                                  (the Sales-table "902 = —" cause, 2026-09-30);
 *                                  a lone sample is still refused (null)
 *
 *   npx ts-node --transpile-only test/counter-trust-smoke.ts
 */
import 'reflect-metadata';
import { ColumnsBusService } from '../src/modules/columns/serial/columns-bus.service';

const method = (ColumnsBusService as any).prototype.readTrustedCounter as (
  this: any,
  columnId: string,
  driver: any,
) => Promise<number | null>;

const fakeLog = { warn: (m: string) => console.log('    · rejected:', m) };

/** Column row the method reads for its known-good anchor. */
function col(seen: number | null, baseline: number | null) {
  return { number: 5, lastLifetimeSeen: seen, lastLifetimeCounterL: baseline };
}
/** Driver whose readCounters replays `seq` (throws on null-as-error marker). */
function driver(seq: Array<number | null | 'throw'>) {
  let i = 0;
  return {
    async readCounters() {
      const v = seq[Math.min(i++, seq.length - 1)];
      if (v === 'throw') throw new Error('transient read failure');
      return { shiftLiters: v, lifetimeLiters: v };
    },
  };
}
/** Driver that answers `value` at clean idle, then flips to 'filling' once
 *  `goodBatches` batches are in hand — the keypad Pusk right after Sbros. */
function driverThenPusk(goodBatches: number, value: number) {
  let reads = 0;
  const d: any = {
    state: goodBatches === 0 ? 'filling' : 'idle',
    async readCounters() {
      if (++reads >= goodBatches) d.state = 'filling';
      return { shiftLiters: value, lifetimeLiters: value };
    },
  };
  return d;
}

async function runDrv(name: string, colRow: any, drv: any, expect: number | null) {
  const self = { log: fakeLog, repo: { findOne: async () => colRow } };
  const got = await method.call(self, '1', drv);
  const ok =
    expect === null ? got === null : got !== null && Math.abs(got - expect) < 0.001;
  console.log(`${ok ? '✓' : '✗ FAIL'}  ${name}  → got ${got}, expected ${expect}`);
  return ok;
}
async function run(name: string, colRow: any, seq: any[], expect: number | null) {
  return runDrv(name, colRow, driver(seq), expect);
}

async function main() {
  let allOk = true;
  const t = async (...a: Parameters<typeof run>) => {
    allOk = (await run(...a)) && allOk;
  };
  const td = async (...a: Parameters<typeof runDrv>) => {
    allOk = (await runDrv(...a)) && allOk;
  };

  // anchor = max(seen, baseline). Window = COUNTER_MAX_ADVANCE_L (2000 L since 5ab9870, 2026-07-25).
  await t('1 stable normal (765 → 770)', col(765, 760), [770, 770, 770], 770);
  await t('2 stable 800 000 L garbage', col(765, 760), [814955.49, 814955.49, 814955.49], null);
  // 3 rounds x 3 samples since the retry rounds were added: garbage that never agrees in ANY round.
  await t('3 transient garbage (non-repeating)', col(765, 760), [765.0, 814955.49, 766.5, 765.0, 814955.49, 766.5, 765.0, 814955.49, 766.5], null);
  await t('4 board-swap (stable lower 400)', col(765, 760), [400, 400, 400], 400);
  await t('5 single good read (2 fail)', col(765, 760), ['throw', 'throw', 770], 770);
  await t('6 first-ever read (no anchor)', col(null, null), [999999, 999999, 999999], 999999);
  await t('7 just under window (+2000 ok)', col(765, 760), [2765, 2765, 2765], 2765);
  await t('8 just over window (+2000.5 rejected)', col(765, 760), [2765.5, 2765.5, 2765.5], null);

  // Keypad Pusk mid-read: two+ samples confirmed at clean idle (batch probe +
  // re-probe) survive; a lone sample does not; further sampling stops.
  await td('9 Pusk after 2 confirmed samples → kept', col(1398, 1398), driverThenPusk(2, 1398.32), 1398.32);
  // A lone sample is never trusted: the row keeps a NULL 902 and the Sales list
  // derives a value for it at read time from the measured neighbours (sales902).
  await td('10 Pusk after 1 confirmed sample → null (derived at read time)', col(1398, 1398), driverThenPusk(1, 1398.32), null);
  await td('11 Pusk before any sample → null', col(1398, 1398), driverThenPusk(0, 1398.32), null);

  console.log(`\n=== RESULT: ${allOk ? 'ALL PASS' : 'FAILURES ABOVE'} ===`);
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('\nFATAL:', e);
  process.exit(2);
});
