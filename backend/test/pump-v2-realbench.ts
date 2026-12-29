/**
 * REAL-HARDWARE bench probe for pump driver v2 — runs the actor against the
 * physical TRK on a COM port and logs EVERYTHING with timestamps:
 *   - every PumpState transition (kind + litres + pult accumulator internals)
 *   - every tick / completed / lost event
 *   - every wire TX/RX (Nest debug logs) so the raw status codes are visible
 *
 * Usage (from backend/, STOP `npm run dev` first — the COM port is exclusive):
 *   npx ts-node -r tsconfig-paths/register test/pump-v2-realbench.ts COM8 1 180
 *                                                       port ─┘   addr ┘  └─ seconds
 *
 * The operator then performs keypad scenarios on the pump (air is fine); this
 * script only WATCHES — it sends no commands, so nothing here can start a fill.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Uzsg1PumpActor } from '../src/modules/columns/pump/uzsg1/uzsg1-actor';
import type { PumpState } from '../src/modules/columns/pump/uzsg1/pump-state';

const comPort = process.argv[2] || 'COM8';
const address = Number(process.argv[3] || 1);
const seconds = Number(process.argv[4] || 180);

const logPath = path.join(__dirname, `realbench-${Date.now()}.log`);
const logStream = fs.createWriteStream(logPath, { flags: 'a' });
const t0 = Date.now();
function out(line: string): void {
  const stamp = ((Date.now() - t0) / 1000).toFixed(2).padStart(7);
  const s = `[${stamp}s] ${line}`;
  console.log(s);
  logStream.write(s + '\n');
}

// Mirror Nest's console output (wire TX/RX debug lines) into our log file too.
for (const m of ['log', 'warn', 'error', 'debug'] as const) {
  const orig = console[m].bind(console);
  console[m] = (...args: unknown[]) => {
    orig(...args);
    try {
      logStream.write(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
    } catch {
      /* best-effort */
    }
  };
}

function fmtState(s: PumpState): string {
  const f = 'fill' in s ? (s as { fill?: { liters: number; source: string; pult?: unknown } }).fill : undefined;
  const parts: string[] = [s.kind];
  if (s.kind === 'erpArmed') parts.push(`stalled=${s.stalled}`);
  if (s.kind === 'retained') parts.push(`complete=${s.complete}`);
  if (f) {
    parts.push(`${f.liters}L src=${f.source}`);
    if (f.pult) parts.push(`pult=${JSON.stringify(f.pult)}`);
  }
  return parts.join(' ');
}

(async () => {
  out(`opening ${comPort} addr=${address} for ${seconds}s — WATCH-ONLY, no commands sent`);
  const actor = new Uzsg1PumpActor({
    columnId: 'bench',
    comPort,
    baudRate: 9600,
    address,
    columnNumber: 99,
  });
  actor.on('connected', () => out('EVENT connected'));
  actor.on('disconnected', () => out('EVENT disconnected'));
  actor.on('lost', (p) => out(`EVENT lost ${p?.error ?? ''}`));
  actor.on('tick', (p) => out(`EVENT tick   ${JSON.stringify(p)} doseArmed=${actor.doseArmed}`));
  actor.on('completed', (p) => out(`EVENT COMPLETED >>> ${JSON.stringify(p)} <<<`));

  try {
    await actor.open();
  } catch (e) {
    out(`OPEN FAILED: ${e instanceof Error ? e.message : e}`);
    out('Is `npm run dev` still holding the port? Stop it and re-run.');
    process.exit(2);
  }

  // Poll the private state for transitions (read-only reflection — bench only).
  let lastState = '';
  const stateTimer = setInterval(() => {
    const st = (actor as unknown as { st: PumpState }).st;
    const s = fmtState(st);
    if (s !== lastState) {
      out(`STATE  ${lastState || '(init)'}  ->  ${s}`);
      lastState = s;
    }
  }, 60);

  out('READY. Operator: perform the keypad scenario now (e.g. Pusk → flow → Stop → Sbros → quickly Pusk → flow → Stop → Sbros).');

  setTimeout(async () => {
    clearInterval(stateTimer);
    out('time up — closing');
    await actor.close().catch(() => undefined);
    out(`log saved: ${logPath}`);
    logStream.end();
    setTimeout(() => process.exit(0), 300);
  }, seconds * 1000);
})().catch((e) => {
  out(`bench crashed: ${e instanceof Error ? e.stack ?? e.message : e}`);
  process.exit(1);
});
