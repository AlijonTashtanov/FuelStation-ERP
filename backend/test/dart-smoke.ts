/**
 * Wayne DART driver smoke — the codec, the shared-port bus and the per-nozzle
 * driver, against fake pumps on an in-memory RS-485 line (dart-sim-line.ts).
 *
 * What it proves: six nozzles work on ONE port without cross-talk; an ERP order
 * and an attendant-started ("pult") fill both end in exactly one `completed`
 * with the pump's own litres; the line dialect (CRC variant / byte order) is
 * detected rather than assumed; a silent or lost address never stalls the rest.
 * What it cannot prove: that a real Real-Tech dispenser frames bytes this way.
 *
 * Run:  npx ts-node test/dart-smoke.ts      (from backend/)
 */
// The fake pumps below count centilitres (read by the driver when it is loaded).
process.env.DART_VOLUME_DECIMALS = '2';
process.env.DART_TOTAL_DECIMALS = '2';
import 'reflect-metadata';
import { createPumpDriver } from '../src/modules/columns/pump';
import type { IPumpDriver } from '../src/modules/columns/pump';
import type { PumpCompleted, PumpTick } from '../src/modules/columns/pump/pump-events';
import {
  Cd,
  DIALECTS,
  FrameSplitter,
  encodeDataClean,
  encodeTransactions,
  readFillingInfo,
  PumpStatus,
  cdCommand,
  cdPriceUpdate,
  crc16,
  decodeFrame,
  dialectName,
  encodeData,
  encodeShort,
  fromBcd,
  toBcd,
  Ctrl,
  Dcc,
  SF,
  DLE,
} from '../src/modules/columns/pump/dart/dart-codec';
import { FakeDartLine, FakeDartPump } from '../src/modules/columns/pump/dart/dart-sim-line';
import { amountFor, litersForSum } from '../src/modules/columns/pump/units';
import { isLpgDevicePort } from '../src/modules/columns/pump/pump-driver.factory';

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
async function waitFor(cond: () => boolean, timeoutMs = 6000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await sleep(15);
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

const PRICES = [11500, 11500, 13200, 13200, 12800, 12800];

async function main(): Promise<void> {
  // ── 0. Money ──────────────────────────────────────────────────────────────
  // Real fills ordered by sum at the pump (a station, 2027-01-02, 13 000 so'm/L): litres by the meter → the sum paid.
  const paid: Array<[number, number]> = [[2.307, 30000], [3.846, 50000], [5.384, 70000], [6.923, 90000], [7.692, 100000], [11.538, 150000], [15.384, 200000], [10, 130000]];
  check('a fill ordered by sum is booked at that sum (was 30 030, 99 970, 150 020 …)', paid.every(([l, som]) => amountFor(l, 13000) === som && litersForSum(som, 13000) === l));
  check('…any other fill at litres × price', amountFor(33.717, 13000) === 438321 && amountFor(5, 12077) === 60385);
  // ── 1. Codec ──────────────────────────────────────────────────────────────
  console.log('codec');
  check('CRC-16/KERMIT check value', crc16(Buffer.from('123456789'), 'kermit') === 0x2189);
  check('CRC-16/ARC check value', crc16(Buffer.from('123456789'), 'arc') === 0xbb3d);
  check('CRC-16/XMODEM check value', crc16(Buffer.from('123456789'), 'xmodem') === 0x31c3);
  check('BCD round trip', fromBcd(toBcd(1234567, 4)) === 1234567 && toBcd(11500, 3).toString('hex') === '011500');
  check('BCD rejects a non-decimal nibble', fromBcd(Buffer.from([0x1a])) === null);
  check('POLL frame is ADR 20 FA', encodeShort(0x50, Ctrl.POLL).toString('hex') === '5020fa');

  let allDialects = true;
  for (const d of DIALECTS) {
    const raw = encodeData(0x52, 3, [cdPriceUpdate([11500]), cdCommand(Dcc.AUTHORIZE)], d);
    const f = decodeFrame(raw, d);
    if (f.kind !== 'data' || f.seq !== 3 || f.transactions.length !== 2 || f.transactions[1].data[0] !== Dcc.AUTHORIZE) allDialects = false;
  }
  check('a block round-trips under every dialect', allDialects);

  // Find a block whose CRC contains the stop flag FAh: it must go out escaped
  // and come back intact.
  let escaped: Buffer | null = null;
  for (let p = 1; p < 60000 && !escaped; p++) {
    const raw = encodeData(0x50, 1, [cdPriceUpdate([p])], DIALECTS[0]);
    const inner = raw.subarray(2, raw.length - 2);
    for (let i = 0; i + 1 < inner.length; i++) if (inner[i] === DLE && inner[i + 1] === SF) escaped = raw;
  }
  const back = escaped ? decodeFrame(escaped, DIALECTS[0]) : null;
  check('an FAh inside a block is DLE-escaped and decodes', !!escaped && back?.kind === 'data');
  const sp = new FrameSplitter();
  const frames = escaped
    ? sp.push(Buffer.concat([Buffer.from([0x00, 0xff]), escaped, encodeShort(0x51, Ctrl.EOT)]))
    : [];
  check('splitter: noise dropped, escaped FAh not taken for the stop flag', frames.length === 2 && frames[0].equals(escaped!) && frames[1].length === 3);

  // The Real-Tech (Bluesky) controller has no DLE. Captured 2026-12-28: a fill
  // info block whose CRC is FAEC — the FA goes out as it is.
  const bare = Buffer.from('50 34 02 08 00 00 00 00 00 00 00 00 EC FA 03 FA'.split(' ').map((h) => parseInt(h, 16)));
  const sp2 = new FrameSplitter();
  const whole = sp2.push(Buffer.concat([bare, encodeShort(0x50, Ctrl.EOT)]));
  const bareF = whole[0] ? decodeFrame(whole[0], DIALECTS[0]) : null;
  check(
    'splitter: a bare FAh inside a block (Real-Tech, no DLE) does not cut it',
    whole.length === 2 && whole[0].equals(bare) && bareF?.kind === 'data' && readFillingInfo(bareF.transactions[0])?.volumeRaw === 0,
    whole.map((w) => w.toString('hex')).join(' | '),
  );
  const sp3 = new FrameSplitter();
  const trickled: Buffer[] = [];
  for (const b of bare) trickled.push(...sp3.push(Buffer.from([b])));
  check('…nor when the bytes arrive one at a time', trickled.length === 1 && trickled[0].equals(bare));
  // "ETX SF" as the CRC itself: the block ends at the SECOND 03 FA.
  let etxCrc: Buffer | null = null;
  for (let v = 0; v < 400_000 && !etxCrc; v++) {
    for (let q = 0; q < 16 && !etxCrc; q++) {
      const head = Buffer.concat([
        Buffer.from([0x50, 0x30 | q]),
        encodeTransactions([{ trans: 0x02, data: Buffer.concat([toBcd(v, 4), toBcd(v * 13, 4)]) }]),
      ]);
      if (crc16(head, 'arc') === 0xfa03) etxCrc = Buffer.concat([head, Buffer.from([0x03, 0xfa, 0x03, 0xfa])]);
    }
  }
  const sp4 = new FrameSplitter();
  const etxFrames = etxCrc ? sp4.push(etxCrc) : [];
  check(
    'splitter: a CRC that reads "ETX SF" is not taken for the end of the block',
    !!etxCrc && etxFrames.length === 1 && decodeFrame(etxFrames[0], DIALECTS[0]).kind === 'data',
  );
  // Captured: price 14400 as block #2 has CRC FA 93 and the pump dropped it;
  // as #3 (CRC FB 42) it was taken.
  const clean = encodeDataClean(0x50, 2, [cdPriceUpdate([14400])], DIALECTS[0]);
  check(
    'a block whose CRC would hold an FAh goes out on the next sequence number instead',
    clean.seq === 3 && clean.frame.toString('hex') === '50330503014400fb4203fa',
    `${clean.seq} ${clean.frame.toString('hex')}`,
  );
  const corrupt = Buffer.from(encodeData(0x50, 1, [cdCommand(Dcc.RESET)], DIALECTS[0]));
  corrupt[3] ^= 0x01;
  check('a corrupted block is rejected', decodeFrame(corrupt).kind === 'bad');

  // ── 2. Six nozzles on one port ────────────────────────────────────────────
  console.log(`six nozzles on one port (pump dialect: ${dialectName(DIALECTS[1])}, adapter echo on)`);
  // A NON-default dialect + an echoing adapter: both must be coped with.
  const line = new FakeDartLine(DIALECTS[1], { echo: true });
  const pumps = [1, 2, 3, 4, 5, 6].map((n) => line.add(new FakeDartPump(n)));
  const drivers: IPumpDriver[] = [];
  const completed: PumpCompleted[][] = [];
  const ticks: PumpTick[][] = [];
  const lost: boolean[] = [];
  for (let i = 0; i < 6; i++) {
    const d = await createPumpDriver(
      { columnId: `c${i + 1}`, comPort: 'COM77', baudRate: 9600, address: i + 1, columnNumber: i + 1, protocol: 'dart', nozzle: 1 },
      { dartLinkFactory: line.factory },
    );
    completed.push([]);
    ticks.push([]);
    lost.push(false);
    d.on('completed', (c) => completed[i].push(c));
    d.on('tick', (t) => ticks[i].push(t));
    d.on('lost', () => (lost[i] = true));
    drivers.push(d);
  }
  await Promise.all(drivers.map((d) => d.open()));
  check('all six opened on ONE serial handle', line.opens === 1, `opens=${line.opens}`);
  drivers.forEach((d, i) => {
    d.seedPricePerLiter(PRICES[i]);
    d.setLedgerPricePerLiter(PRICES[i]);
  });
  check(
    'pumps without a price get it loaded and become idle',
    await waitFor(() => pumps.every((p, i) => p.status === PumpStatus.RESET && p.priceRaw === PRICES[i]) && drivers.every((d) => d.cleanIdle)),
    pumps.map((p) => `${p.status}/${p.priceRaw}`).join(' '),
  );
  check('the line dialect was detected, not assumed', (drivers[0] as any).dialect === dialectName(DIALECTS[1]), (drivers[0] as any).dialect);

  // ── 3. ERP order on nozzle 2 ──────────────────────────────────────────────
  console.log('ERP order');
  await drivers[1].startFill({ liters: 5, pricePerLiter: 11500 });
  check('order released: armed, not yet filling', drivers[1].doseArmed && drivers[1].liveState === 'idle' && pumps[1].status === PumpStatus.AUTHORIZED);
  check('the pump got the preset 5.00 L', pumps[1].presetCl === 500, String(pumps[1].presetCl));
  pumps[1].liftNozzle();
  check('nozzle lifted → filling', await waitFor(() => drivers[1].liveState === 'filling'));
  check('preset reached → stops on the display', await waitFor(() => pumps[1].status === PumpStatus.MAX_REACHED && drivers[1].hasFillOnTablo));
  check('no sale before «Saqlash va Sbros»', completed[1].length === 0);
  const early = await drivers[1].sbros();
  check('Sbros with the nozzle still out is refused, fill kept', !early.ok && drivers[1].hasFillOnTablo && completed[1].length === 0, JSON.stringify(early));
  pumps[1].hangNozzle();
  await waitFor(() => pumps[1].status === PumpStatus.FILLING_COMPLETED);
  const sb = await drivers[1].sbros();
  check('Sbros → exactly one completed, 5 L × 11500', sb.ok && sb.hadFill === true && completed[1].length === 1 && completed[1][0].liters === 5 && completed[1][0].amount === 57500 && completed[1][0].reason === 'target', JSON.stringify([sb, completed[1]]));
  check('running litres were ticked', ticks[1].some((t) => t.state === 'filling' && t.liters > 0 && t.liters < 5));
  check('idle again after Sbros', drivers[1].cleanIdle && !drivers[1].hasFillOnTablo && pumps[1].status === PumpStatus.RESET);
  const c = await drivers[1].readCounters();
  check('totalizer read: 5.00 L', c.shiftLiters === 5 && c.lifetimeLiters === 5, JSON.stringify(c));
  check('starting over a fill on the display is refused', (await (async () => {
    await drivers[1].startFill({ liters: 1, pricePerLiter: 11500 });
    pumps[1].liftNozzle();
    await waitFor(() => pumps[1].status === PumpStatus.MAX_REACHED);
    return throws(() => drivers[1].startFill({ liters: 1, pricePerLiter: 11500 }));
  })()) !== null);
  pumps[1].hangNozzle();
  await waitFor(() => pumps[1].status === PumpStatus.FILLING_COMPLETED);
  await drivers[1].sbros();
  check('second fill booked: 1 L, total 6 L', completed[1].length === 2 && completed[1][1].liters === 1 && pumps[1].totalCl === 600);

  // ── 4. Two fills at once, different prices ────────────────────────────────
  console.log('simultaneous fills');
  await Promise.all([
    drivers[0].startFill({ liters: 3, pricePerLiter: 11500 }),
    drivers[2].startFill({ amount: 26400, pricePerLiter: 13200 }), // = 2.00 L
  ]);
  pumps[0].liftNozzle();
  pumps[2].liftNozzle();
  check('both stop at their own preset', await waitFor(() => pumps[0].status === PumpStatus.MAX_REACHED && pumps[2].status === PumpStatus.MAX_REACHED));
  pumps[0].hangNozzle();
  pumps[2].hangNozzle();
  await waitFor(() => drivers[0].hasFillOnTablo && drivers[2].hasFillOnTablo && pumps[0].status === PumpStatus.FILLING_COMPLETED && pumps[2].status === PumpStatus.FILLING_COMPLETED);
  await Promise.all([drivers[0].sbros(), drivers[2].sbros()]);
  check('no cross-talk: 3 L @ 11500 and 2 L @ 13200', completed[0].length === 1 && completed[0][0].liters === 3 && completed[0][0].amount === 34500 && completed[2].length === 1 && completed[2][0].liters === 2 && completed[2][0].amount === 26400, JSON.stringify([completed[0], completed[2]]));
  check('the idle nozzles saw nothing', completed[3].length === 0 && completed[4].length === 0 && completed[5].length === 0);

  // ── 5. Attendant-started fill nobody ordered ──────────────────────────────
  console.log('pult fill (no ERP order)');
  pumps[3].liftNozzle();
  check('nozzle lifted with no order → released and filling', await waitFor(() => pumps[3].status === PumpStatus.FILLING && drivers[3].liveState === 'filling' && drivers[3].isPultFill));
  await waitFor(() => pumps[3].volumeCl >= 150);
  pumps[3].hangNozzle();
  const dispensed = pumps[3].volumeCl / 100;
  check('hung up → booked by itself as pult_initiated with the pump litres', await waitFor(() => completed[3].length === 1) && completed[3][0].reason === 'pult_initiated' && completed[3][0].liters === dispensed && completed[3][0].amount === Math.round(dispensed * 13200), JSON.stringify([completed[3], dispensed]));
  check('pump free again after the pult fill', await waitFor(() => drivers[3].cleanIdle && pumps[3].status === PumpStatus.RESET));
  pumps[4].liftNozzle();
  await waitFor(() => pumps[4].status === PumpStatus.AUTHORIZED || pumps[4].status === PumpStatus.FILLING);
  await sleep(30);
  // (the fake pump flows as soon as it is released with the nozzle out — let it
  // run a moment, then hang up: still exactly one sale)
  pumps[4].hangNozzle();
  check('a second pult fill on another nozzle is booked once', await waitFor(() => completed[4].length === 1) && completed[4][0].reason === 'pult_initiated');

  // ── 6. Price change for one nozzle ────────────────────────────────────────
  console.log('price');
  drivers[5].setLedgerPricePerLiter(12950); // else the driver rightly puts the old ERP price back
  const pr = await drivers[5].setPrice(12950);
  check('setPrice reaches only its own pump', pr.ok && pumps[5].priceRaw === 12950 && pumps[4].priceRaw === PRICES[4] && drivers[5].pumpPrice === 12950, JSON.stringify(pr));
  check('an out-of-range price is refused without touching the wire', !(await drivers[5].setPrice(1234567)).ok && pumps[5].priceRaw === 12950);

  // ── 7. Address clashes and silent addresses ───────────────────────────────
  console.log('addresses');
  const dupe = await createPumpDriver(
    { columnId: 'dupe', comPort: 'COM77', baudRate: 9600, address: 1, protocol: 'dart' },
    { dartLinkFactory: line.factory },
  );
  const dupeErr = await throws(() => dupe.open());
  check('a second driver on a used address is refused', !!dupeErr && /already in use/.test(dupeErr), String(dupeErr));
  const ghost = await createPumpDriver(
    { columnId: 'ghost', comPort: 'COM77', baudRate: 9600, address: 9, protocol: 'dart' },
    { dartLinkFactory: line.factory },
  );
  const t0 = Date.now();
  const ghostErr = await throws(() => ghost.open());
  check('an address nobody answers on fails with a readable reason', !!ghostErr && /does not answer/.test(ghostErr) && Date.now() - t0 < 6000, String(ghostErr));
  check('…and the others kept working meanwhile', drivers.every((d) => (d as any).online === true));
  const bad = await createPumpDriver({ columnId: 'bad', comPort: 'COM77', baudRate: 9600, address: 40, protocol: 'dart' }, { dartLinkFactory: line.factory });
  check('address 40 is out of the DART range', /out of range/.test((await throws(() => bad.open())) ?? ''));

  // ── 8. One pump loses power ───────────────────────────────────────────────
  console.log('lost pump');
  pumps[5].powered = false;
  check('the silent pump is reported lost', await waitFor(() => lost[5], 9000));
  await drivers[0].startFill({ liters: 1, pricePerLiter: 11500 });
  pumps[0].liftNozzle();
  await waitFor(() => pumps[0].status === PumpStatus.MAX_REACHED);
  pumps[0].hangNozzle();
  await waitFor(() => pumps[0].status === PumpStatus.FILLING_COMPLETED);
  const sbN = await drivers[0].sbros();
  check('its neighbours still fill', completed[0].length === 2 && completed[0][1].liters === 1, JSON.stringify([sbN, completed[0], pumps[0].status, pumps[0].volumeCl]));
  pumps[5].powered = true;
  const again = await createPumpDriver(
    { columnId: 'c6', comPort: 'COM77', baudRate: 9600, address: 6, columnNumber: 6, protocol: 'dart' },
    { dartLinkFactory: line.factory },
  );
  check('after power returns a fresh driver takes the same address', (await throws(() => again.open())) === null && (await again.test()).responded);

  // ── 8b. A pump that ACKs any CRC (the real Real-Tech controller) ─────────
  // 2026-12-28: it ACKed a block in the wrong CRC variant, the bus took that
  // ACK as proof and then NAKed every block the pump sent in its own variant.
  // It ACKs such a block and does NOTHING with it — so an assumed dialect that
  // brings no block back is dropped for the next candidate.
  console.log('pump that ACKs any CRC');
  const lenientLine = new FakeDartLine(DIALECTS[2]);
  const lenientPump = lenientLine.add(new FakeDartPump(1));
  lenientPump.acksAnyCrc = true;
  const lenient = await createPumpDriver(
    { columnId: 'c-lenient', comPort: 'COM78', baudRate: 9600, address: 1, columnNumber: 1, protocol: 'dart', nozzle: 1 },
    { dartLinkFactory: lenientLine.factory },
  );
  await lenient.open();
  lenient.seedPricePerLiter(11500);
  lenient.setLedgerPricePerLiter(11500);
  check(
    'a dialect guessed from an ACK is dropped when nothing comes back, down to the right one',
    await waitFor(() => (lenient as any).dialect === dialectName(DIALECTS[2]), 15000),
    (lenient as any).dialect,
  );
  check(
    '…and the pump is then read and driven normally',
    await waitFor(() => lenientPump.status === PumpStatus.RESET && lenientPump.priceRaw === 11500 && lenient.cleanIdle, 10000),
    `${lenientPump.status}/${lenientPump.priceRaw}`,
  );
  // Before the fix the bus recovered only after NAKing three good blocks.
  check(
    '…without rejecting (NAK) a single good block on the way',
    lenientLine.written.every((w) => !(w.length === 3 && (w[1] & 0xf0) === Ctrl.NAK)),
  );
  await lenient.close();
  lenientLine.dispose();

  // ── 8c. The Real-Tech (Bluesky) controller, as captured on hardware ──────
  // Its answer to RETURN_STATUS is "FILLING_COMPLETED" in every state; before
  // the fix the driver RESET an idle pump twice a second, forever, and would
  // have RESET a standing release away.
  console.log('Real-Tech controller (status answer stuck at 05, no DLE)');
  const rtLine = new FakeDartLine(DIALECTS[0]);
  const rtPump = rtLine.add(new FakeDartPump(1));
  rtPump.realTech = true;
  rtPump.status = PumpStatus.RESET;
  rtPump.priceRaw = 13000;
  rtPump.totalCl = 855348;
  const rt = await createPumpDriver(
    { columnId: 'c-rt', comPort: 'COM79', baudRate: 9600, address: 1, columnNumber: 1, protocol: 'dart', nozzle: 1 },
    { dartLinkFactory: rtLine.factory },
  );
  const rtDone: PumpCompleted[] = [];
  rt.on('completed', (c: PumpCompleted) => rtDone.push(c));
  let rtCleared = 0;
  rt.on('displayCleared', () => rtCleared++);
  await rt.open();
  rt.seedPricePerLiter(13000);
  rt.setLedgerPricePerLiter(13000);
  const rtResets = () => rtPump.received.filter((b) => b.some((t) => t.trans === Cd.COMMAND && t.data[0] === Dcc.RESET)).length;
  check('the pump settles idle', await waitFor(() => rt.cleanIdle), String(rtPump.status));
  await sleep(2500);
  check('…and is not RESET in a loop', rtResets() <= 1 && rt.cleanIdle, `${rtResets()} RESETs`);
  const rtTotals = await rt.readCounters();
  await sleep(400);
  check(
    'totals are read; the nozzle out/in pair that follows releases nothing',
    rtTotals.lifetimeLiters === 8553 && rtPump.status === PumpStatus.RESET,
    JSON.stringify(rtTotals),
  );
  // An idle Sbros: status answer = block #3, fill info 0/0 = block #4 → CRC FAEC, the bare FA.
  rtPump.seq = 3;
  const rtIdleSb = await rt.sbros();
  check('a block with a bare FAh from the pump is read, not rejected', rtIdleSb.ok && !rtIdleSb.hadFill, JSON.stringify(rtIdleSb));
  check(
    'an ERP order releases the pump (one transaction per block — it drops the rest of a longer one)',
    (await throws(() => rt.startFill({ liters: 1, pricePerLiter: 13000 }))) === null && rt.doseArmed && rtPump.received.every((b) => b.length === 1),
  );
  await sleep(2500);
  check('…and the release stands (the stuck status answer does not take it back)', rtPump.status === PumpStatus.AUTHORIZED && rt.doseArmed);
  rtPump.liftNozzle();
  check('the fill stands on the display for «Saqlash va Sbros»', await waitFor(() => rtPump.status === PumpStatus.FILLING_COMPLETED && rt.hasFillOnTablo));
  // The customer still holds the nozzle when the fill is closed: no second, unlimited release.
  const rtSb = await rt.sbros();
  await sleep(2500);
  check('a nozzle still out when the fill is closed is NOT released again', rtPump.status === PumpStatus.RESET, String(rtPump.status));
  rtPump.hangNozzle();
  await sleep(1300);
  check(
    'Sbros books it once, with the pump\'s litres',
    rtSb.ok && !!rtSb.hadFill && rtDone.length === 1 && rtDone[0].liters === 1 && rtDone[0].reason === 'target' && (await waitFor(() => rt.cleanIdle)),
    JSON.stringify([rtSb, rtDone]),
  );
  // It keeps showing that 1 L: a second order must not take the old figure for a running fill.
  check('the next order is released', (await throws(() => rt.startFill({ liters: 2, pricePerLiter: 13000 }))) === null && rt.doseArmed);
  await sleep(2500);
  check(
    "…and the previous fill's litres, still in the pump, are not taken for this one",
    rt.liveState !== 'filling' && rt.doseArmed && rtPump.volumeCl === 100,
    `${rt.liveState} ${rtPump.volumeCl}`,
  );
  const rtCancel = await rt.sbros();
  check('…and the unused release is taken back without a sale', rtCancel.ok && !rtCancel.hadFill && rtDone.length === 1 && (await waitFor(() => rt.cleanIdle)), JSON.stringify(rtCancel));
  // «To'xtatish» before the nozzle is lifted (2026-12-29, the station: Stop did
  // nothing and the pump stayed released until Sbros).
  await rt.startFill({ liters: 5, pricePerLiter: 13000 });
  await rt.stop();
  check(
    'Stop on an order whose fill has not begun takes the release back',
    rtPump.status === PumpStatus.RESET && !rt.doseArmed && rt.cleanIdle && rtDone.length === 1,
    `pump=${rtPump.status} armed=${rt.doseArmed} done=${rtDone.length}`,
  );
  if (rtPump.status !== PumpStatus.RESET) await rt.sbros();
  rtPump.liftNozzle();
  check('a nozzle lifted with no order is released and counted', await waitFor(() => rt.liveState === 'filling'));
  await sleep(150);
  rtPump.hangNozzle();
  check(
    '…and booked as a pult fill on hang-up',
    (await waitFor(() => rtDone.length === 2)) && rtDone[1].reason === 'pult_initiated' && rtDone[1].liters > 0 && (await waitFor(() => rt.cleanIdle)),
    JSON.stringify(rtDone),
  );
  // The booked fill still stands on the pump: «Clear» there is told to the card, once.
  await sleep(4500);
  check('the booked fill stands on the pump: not reported as cleared', rtCleared === 0 && rtPump.volumeCl > 0, `${rtCleared} ${rtPump.volumeCl}`);
  rtPump.volumeCl = 0;
  check('…cleared on the pump → told', await waitFor(() => rtCleared === 1, 6000));
  await sleep(3500);
  check('…once, and nothing is booked', rtCleared === 1 && rtDone.length === 2 && rt.cleanIdle);
  rtPump.volumeCl = 50; // the restart below needs a fill standing on the pump
  check('no good block was rejected (NAK)', rtLine.written.every((w) => !(w.length === 3 && (w[1] & 0xf0) === Ctrl.NAK)));
  check('no block with an FAh inside was ever sent to it', rtLine.written.every((w) => w.length === 3 || !w.subarray(2, w.length - 2).includes(SF)));
  await rt.close();
  // A restart: the pump still shows its last fill — and says "completed", as
  // it does in every state. That is not a fill: on hardware it was booked a
  // second time. Nothing is reported; the lifetime counter covers a real gap.
  const rt2 = await createPumpDriver(
    { columnId: 'c-rt', comPort: 'COM79', baudRate: 9600, address: 1, columnNumber: 1, protocol: 'dart', nozzle: 1 },
    { dartLinkFactory: rtLine.factory },
  );
  const rt2Done: PumpCompleted[] = [];
  rt2.on('completed', (c: PumpCompleted) => rt2Done.push(c));
  await rt2.open();
  rt2.seedPricePerLiter(13000);
  check('after a restart the pump settles idle', await waitFor(() => rt2.cleanIdle));
  await sleep(1500);
  check(
    "…and the last fill's figures, still on the pump, are not reported as a fill again",
    rt2Done.length === 0 && rtPump.volumeCl > 0 && !rtDone[0].foundAtConnect && !rtDone[1].foundAtConnect,
    JSON.stringify([rt2Done, rtPump.volumeCl]),
  );
  await rt2.close();
  // The nozzle is already out when a driver connects: nothing is released
  // until it has been hung up once. Then a lift is released — block by block
  // (on hardware the first release after a connect went out as ONE block,
  // before the driver knew the controller, and was ignored).
  rtPump.liftNozzle();
  rtPump.bareFirstAnswer = true; // the position is unknown at first — not "hung up"
  const rt3 = await createPumpDriver(
    { columnId: 'c-rt', comPort: 'COM79', baudRate: 9600, address: 1, columnNumber: 1, protocol: 'dart', nozzle: 1 },
    { dartLinkFactory: rtLine.factory },
  );
  await rt3.open();
  rt3.seedPricePerLiter(13000);
  rt3.setLedgerPricePerLiter(13000);
  check('the pump settles idle with the nozzle out', await waitFor(() => (rt3 as any).replyStuck === true && rtPump.status === PumpStatus.RESET));
  await sleep(2500);
  check('a nozzle already lifted at connect is not released', rtPump.status === PumpStatus.RESET, String(rtPump.status));
  rtPump.hangNozzle();
  await sleep(1500);
  rtPump.liftNozzle();
  check(
    '…once hung up and lifted again it is — one transaction per block',
    (await waitFor(() => rtPump.status === PumpStatus.FILLING && rt3.liveState === 'filling')) && rtPump.received.every((b) => b.length === 1),
    `${rtPump.status} ${rt3.liveState} ${rtPump.received.filter((b) => b.length !== 1).length} long blocks`,
  );
  rtPump.hangNozzle();
  check('…and its fill ends cleanly', await waitFor(() => rt3.cleanIdle));

  // «Terminaldan quyishga ruxsat» off: only an ERP order releases the pump.
  const needs: boolean[] = [];
  const lockDone: PumpCompleted[] = [];
  rt3.on('needsOrder', (e: { on: boolean }) => needs.push(e.on));
  rt3.on('completed', (c: PumpCompleted) => lockDone.push(c));
  rt3.setTerminalFill!(false);
  await sleep(1500);
  rtPump.received.length = 0;
  rtPump.liftNozzle();
  check('locked: a lifted nozzle asks for an ERP order', await waitFor(() => rt3.needsOrder === true && needs.join() === 'true'));
  await sleep(3000);
  const sentAuthorize = () => rtPump.received.flat().some((t) => t.trans === Cd.COMMAND && t.data[0] === Dcc.AUTHORIZE);
  check('…and is never released', rtPump.status === PumpStatus.RESET && !sentAuthorize(), String(rtPump.status));
  rt3.setTerminalFill!(true);
  await sleep(3000);
  check('unlocked with the nozzle still in the hand: not released, nothing asked for', rtPump.status === PumpStatus.RESET && !sentAuthorize() && needs.join() === 'true,false', needs.join());
  rtPump.hangNozzle();
  await sleep(1500);
  rt3.setTerminalFill!(false);
  await rt3.startFill({ liters: 1, pricePerLiter: 13000 });
  check('locked: an ERP order is released as always, and stays released', rtPump.status === PumpStatus.AUTHORIZED && !rt3.needsOrder);
  await sleep(2500);
  rtPump.liftNozzle();
  check('…and runs to its preset', await waitFor(() => rt3.hasFillOnTablo && rtPump.volumeCl === 100), String(rtPump.volumeCl));
  await sleep(3000);
  check('the customer takes his time: not hung up yet', rt3.nozzleHung === false);
  rtPump.hangNozzle();
  check('…and hanging up seconds after the end is noticed', await waitFor(() => rt3.nozzleHung === true));
  rtPump.hangNozzle();
  check('…and is saved', (await rt3.sbros()).ok && lockDone.length === 1 && lockDone[0].reason === 'target' && lockDone[0].liters === 1, JSON.stringify(lockDone));
  // The lock switched on while a release of the driver's own is standing.
  rt3.setTerminalFill!(true);
  await sleep(1500);
  rtPump.holdTrigger = true;
  rtPump.liftNozzle();
  check('unlocked again: a lift is released', await waitFor(() => rtPump.status === PumpStatus.FILLING && rt3.isPultFill));
  rt3.setTerminalFill!(false);
  check('locked meanwhile: the pump is STOPPED, the nozzle still out', await waitFor(() => rtPump.status === PumpStatus.RESET && rt3.needsOrder === true), String(rtPump.status));
  check('…with nothing booked', lockDone.length === 1);
  rtPump.hangNozzle();
  check('nozzle back: nothing is asked for', await waitFor(() => rt3.needsOrder === false && needs[needs.length - 1] === false));

  // Stop with the nozzle out and the motor on, 0 L (hardware 2026-12-29: the ERP
  // sent RESET, the pump answered "idle" and ran on until the nozzle was hung up).
  await sleep(1200);
  await rt3.startFill({ liters: 5, pricePerLiter: 13000 });
  rtPump.liftNozzle();
  await sleep(2000);
  check('running at 0 L with the trigger closed', rtPump.status === PumpStatus.FILLING && rtPump.volumeCl === 0);
  const stopErr0 = await throws(() => rt3.stop());
  check('Stop really stops it, and the order is gone', stopErr0 === null && rtPump.status === PumpStatus.RESET && !rt3.doseArmed && !rt3.hasFillOnTablo && lockDone.length === 1, `${stopErr0} ${rtPump.status}`);
  rtPump.hangNozzle();
  await sleep(1500);
  rtPump.holdTrigger = false;
  await rt3.startFill({ liters: 50, pricePerLiter: 13000 });
  rtPump.liftNozzle();
  await waitFor(() => rt3.liveState === 'filling');
  const stopErr1 = await throws(() => rt3.stop());
  check('Stop in the middle of a fill keeps its litres for Sbros', stopErr1 === null && rtPump.status === PumpStatus.FILLING_COMPLETED && rt3.hasFillOnTablo && rtPump.volumeCl > 0 && rtPump.volumeCl < 5000, `${stopErr1} ${rtPump.status} ${rtPump.volumeCl}`);
  rtPump.hangNozzle();
  check('…which books exactly them', (await rt3.sbros()).ok && lockDone.length === 2 && lockDone[1].liters === rtPump.volumeCl / 100, JSON.stringify([lockDone[1], rtPump.volumeCl]));
  await sleep(1200);
  // A pump that does not obey: the ERP must not say "stopped", nor lose the fill.
  rtPump.ignoresStop = true;
  rtPump.holdTrigger = true;
  await rt3.startFill({ liters: 1, pricePerLiter: 13000 });
  rtPump.liftNozzle();
  await sleep(2000);
  const stopErr2 = await throws(() => rt3.stop());
  check('a pump that ignores STOP: the ERP says so', stopErr2 !== null && rtPump.status === PumpStatus.FILLING, String(stopErr2));
  rtPump.holdTrigger = false;
  check('…and still follows the fill', await waitFor(() => rt3.hasFillOnTablo && rtPump.volumeCl === 100));
  rtPump.hangNozzle();
  check('…and books it', (await rt3.sbros()).ok && lockDone.length === 3 && lockDone[2].liters === 1, JSON.stringify(lockDone[2]));
  rtPump.ignoresStop = false;
  await rt3.close();
  rtLine.dispose();

  // ── 9. Shutdown ───────────────────────────────────────────────────────────
  console.log('shutdown');
  for (const d of [...drivers.slice(0, 5), again]) await d.close();
  check('the port closes with its last nozzle', line.closed === true);
  check('nothing was ever written but frames to addresses 50h..6Fh', line.written.every((w) => w[0] >= 0x50 && w[0] <= 0x6f));
  line.dispose();

  // One monoblock may run the LPG app too: its devices are never offered as ports.
  check(
    'the LPG app\'s boards are not ports of this app; any other adapter is',
    isLpgDevicePort({ vendorId: '0483', productId: '5740' }) && isLpgDevicePort({ vendorId: '0E6A', productId: '0122' }) &&
      !isLpgDevicePort({ vendorId: '1a86', productId: '7523' }) && !isLpgDevicePort({}),
  );

  console.log(failed === 0 ? `\nALL DART CHECKS PASSED (${passed} passed)` : `\n${failed} FAILED, ${passed} passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('dart-smoke crashed:', e);
  process.exit(1);
});
