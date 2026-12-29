// @ts-nocheck
/* eslint-disable no-console */
/**
 * Smoke test for the COM-port auto-detect guard (F1) in
 * `ColumnsBusService.resolveComPort`.
 *
 * Calls the REAL method (prototype, no logic copy) with a fake port list, fake
 * open drivers and a fake column repo. The bench incident of 2026-09-24: during
 * a PSU outage column 8 (configured COM8, absent) adopted COM10 — column 1's
 * port, whose driver was momentarily closed — ATTACHed to column 1's pump and
 * the DB was rewritten. F1: a port CONFIGURED for another active column is
 * never an auto-detect candidate.
 *
 *   npx ts-node --transpile-only test/resolve-port-smoke.ts
 */
import 'reflect-metadata';
import { ColumnsBusService } from '../src/modules/columns/serial/columns-bus.service';

const method = (ColumnsBusService as any).prototype.resolveComPort as (
  this: any,
  column: any,
  tenantDb: string,
) => Promise<string | null>;

/** Fake service: `ports` present on the PC, `open` = [columnId, comPort] of
 *  currently open drivers, `rows` = column table (find honours `active`). */
function bus(ports: string[] | Error, open: Array<[string, string]>, rows: any[]) {
  const calls = { find: 0 };
  const self = {
    log: { log: () => undefined },
    enumeratePorts: async () => {
      if (ports instanceof Error) throw ports;
      return ports;
    },
    tenantDrivers: () => open.map(([columnId, comPort], i) => [`k${i}`, { columnId, driver: { session: { comPort } } }]),
    repo: {
      find: async ({ where }: any) => {
        calls.find++;
        return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v) && !r.deletedAt);
      },
    },
  };
  return { self, calls };
}
const col = (id: string, comPort: string | null, active = true, extra: any = {}) => ({
  id,
  number: Number(id),
  comPort,
  active,
  fillialId: '1',
  deletedAt: null,
  ...extra,
});

let pass = 0;
let fail = 0;
async function t(name: string, b: ReturnType<typeof bus>, column: any, expect: string | null, findCalls?: number) {
  const got = await method.call(b.self, column, 'db');
  const okVal = got === expect;
  const okFind = findCalls === undefined || b.calls.find === findCalls;
  const ok = okVal && okFind;
  if (ok) pass++;
  else fail++;
  console.log(
    `${ok ? '  PASS' : '  FAIL'}  ${name}  → ${got}` +
      (ok ? '' : `  (expected ${expect}${okFind ? '' : `, find calls ${b.calls.find} ≠ ${findCalls}`})`),
  );
}

async function main() {
  const c1 = col('1', 'COM10');
  const c8 = col('8', 'COM8', true, { fillialId: '2' });

  console.log('normal operation (configured port present) — must be untouched:');
  await t('present port is kept', bus(['COM10', 'COM8'], [], [c1, c8]), c1, 'COM10', 0);
  await t('present port kept even if another column also lists it', bus(['COM10'], [], [c1, col('2', 'COM10')]), c1, 'COM10', 0);

  console.log('auto-detect (configured port absent):');
  await t('single unconfigured free port → adopted (plug & play)', bus(['COM13'], [], [col('1', 'COM12')]), col('1', 'COM12'), 'COM13');
  await t(
    'INCIDENT: only free port belongs to active column 1 (driver closed) → NOT adopted',
    bus(['COM10'], [], [c1, c8]),
    c8,
    'COM8',
  );
  await t('free port configured for an INACTIVE column → adopted', bus(['COM11'], [], [col('1', 'COM12'), col('5', 'COM11', false)]), col('1', 'COM12'), 'COM11');
  await t('free port configured for a SOFT-DELETED column → adopted', bus(['COM11'], [], [col('1', 'COM12'), col('5', 'COM11', true, { deletedAt: new Date() })]), col('1', 'COM12'), 'COM11');
  await t('port held by another OPEN driver → not adopted (pre-existing)', bus(['COM9'], [['2', 'COM9']], [col('1', 'COM12'), col('2', 'COM9')]), col('1', 'COM12'), 'COM12');
  await t('two free unconfigured ports → ambiguous, not adopted', bus(['COM13', 'COM14'], [], [col('1', 'COM12')]), col('1', 'COM12'), 'COM12');
  await t('case-insensitive: other column has "com10", free port COM10 → not adopted', bus(['COM10'], [], [col('1', 'COM12'), col('2', 'com10')]), col('1', 'COM12'), 'COM12');
  await t('other column with no port does not block', bus(['COM13'], [], [col('1', 'COM12'), col('2', null), col('3', '')]), col('1', 'COM12'), 'COM13');
  await t('own row in the table does not block itself', bus(['COM13'], [], [col('1', 'COM12')]), col('1', 'COM12'), 'COM13');
  await t('guard picks the one unconfigured port among a configured one', bus(['COM10', 'COM13'], [], [c1, col('8', 'COM8')]), col('8', 'COM8'), 'COM13');
  await t('non adapter-style port name ignored', bus(['LPT1'], [], [col('1', 'COM12')]), col('1', 'COM12'), 'COM12');

  console.log('edge cases:');
  await t('no configured port → null', bus(['COM13'], [], []), col('1', null), null, 0);
  await t('port enumeration fails → configured as-is', bus(new Error('agent offline'), [], [col('1', 'COM12')]), col('1', 'COM12'), 'COM12', 0);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
