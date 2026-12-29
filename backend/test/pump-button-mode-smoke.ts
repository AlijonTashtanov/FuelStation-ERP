/**
 * Local-button mode (Columns page 111 / 222 / 333) — Uzsg1PumpActor.setButtonMode
 * run against the in-memory SimulatorSerialDriver (the demo tenant's pump).
 *
 * Checks the order of commands the actor sends, the clean-idle guard (nothing is
 * sent unless the pump is idle) and the Err[0] mode parser. The simulator does
 * not model button modes, so the read-back there is null by design; the real
 * read-back is proven on the bench.
 *
 * Run:  npx ts-node test/pump-button-mode-smoke.ts      (from backend/)
 */
process.env.POLL_MS_IDLE = '600000'; // keep background polls out of the recorded windows
process.env.POLL_MS_ACTIVE = '600000';

import { Command, MAGIC_BUTTONS_BLOCK, buttonModeOf, decode } from '../src/modules/columns/protocol/uzsg1';
import { SimulatorSerialDriver } from './simulator-serial-driver';
import { Uzsg1PumpActor } from '../src/modules/columns/pump/uzsg1/uzsg1-actor';
import { TIMEOUT_BUTTON_MODE_MS, TIMEOUT_DEFAULT_MS } from '../src/modules/columns/pump/uzsg1/wire';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  OK   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parserChecks(): void {
  console.log('Err[0] mode parser:');
  const at = (b17: number) => {
    const b = Buffer.alloc(23);
    b[17] = b17;
    return b;
  };
  check('0x50 → enable', buttonModeOf(at(0x50)) === 'enable');
  check('0x10 → disable', buttonModeOf(at(0x10)) === 'disable');
  check('0x70 → block', buttonModeOf(at(0x70)) === 'block');
  check('0x5a → enable (low nibble ignored)', buttonModeOf(at(0x5a)) === 'enable');
  check("0x30 ('0', demo simulator) → null", buttonModeOf(at(0x30)) === null);
  check('wrong length → null', buttonModeOf(Buffer.alloc(10)) === null);
}

async function actorChecks(): Promise<void> {
  console.log('Actor + simulator:');
  const sim = new SimulatorSerialDriver({ columnId: 'btn', path: 'SIM9' });
  const sent: { command: string; price: string; volume: string; timeoutMs?: number }[] = [];
  const request = sim.request.bind(sim);
  sim.request = (frame: Buffer, timeoutMs?: number) => {
    const { frame: f } = decode(frame);
    sent.push({ command: f.command, price: f.price, volume: f.volume, timeoutMs });
    return request(frame, timeoutMs);
  };
  const actor = new Uzsg1PumpActor({
    columnId: 'btn',
    comPort: 'SIM9',
    baudRate: 9600,
    address: 1,
    columnNumber: 9,
    transportFactory: () => sim,
  });
  let completions = 0;
  actor.on('completed', () => completions++);
  await actor.open();
  await sleep(100); // first poll
  check('clean idle after connect', actor.cleanIdle === true);

  // Guard: a НАБОР preview armed on the tablo → refused before any command.
  const pv = await actor.previewLoadLiters(5);
  check('preview armed', pv.ok === true, JSON.stringify(pv));
  check('previewArmed is not clean idle', actor.cleanIdle === false);
  let before = sent.length;
  let r = await actor.setButtonMode('block');
  check('refused while a preview is armed (not_idle)', r.ok === false && r.error === 'not_idle', JSON.stringify(r));
  check('nothing sent while not idle', sent.length === before, `sent ${sent.length - before}`);
  await actor.previewClear();
  await sleep(100);
  check('clean idle again after previewClear', actor.cleanIdle === true);

  // At clean idle: Test → Ostanov → Sbros → cmd '8' (Volume 000003) → Test.
  before = sent.length;
  r = await actor.setButtonMode('block');
  const seq = sent.slice(before, before + 5);
  check('5 commands sent', seq.length === 5, `got ${seq.length}`);
  check(
    'order: Test, Ostanov, Sbros, Magic, Test',
    seq.map((s) => s.command).join() ===
      [Command.Test, Command.Ostanov, Command.Sbros, Command.Magic, Command.Test].join(),
    seq.map((s) => s.command).join(),
  );
  check('Magic carries the БЛОК sub-opcode', seq[3]?.price === MAGIC_BUTTONS_BLOCK, seq[3]?.price);
  check('Magic Volume is 000003 (never 000000)', seq[3]?.volume === '000003', seq[3]?.volume);
  check(
    'timeouts: fresh Test default, then 2 s per frame (aska02 parity)',
    seq.map((s) => s.timeoutMs).join() ===
      [TIMEOUT_DEFAULT_MS, ...Array(4).fill(TIMEOUT_BUTTON_MODE_MS)].join(),
    seq.map((s) => s.timeoutMs).join(),
  );
  check('simulator has no mode byte → not confirmed, reported null', r.ok === false && r.reported === null, JSON.stringify(r));
  check('no refusal code at clean idle', r.error === undefined, String(r.error));
  await sleep(100);
  check('still clean idle afterwards', actor.cleanIdle === true);
  check('no sale emitted', completions === 0, `completed x${completions}`);

  await actor.close();
  before = sent.length;
  r = await actor.setButtonMode('enable');
  check('refused when not connected', r.ok === false && r.error === 'not_connected', JSON.stringify(r));
  check('nothing sent when not connected', sent.length === before);
}

(async () => {
  parserChecks();
  await actorChecks();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
