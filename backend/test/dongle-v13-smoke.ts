/**
 * Protocol v1.3 on the host, without a device: the operator's dose (EVT
 * OPERATOR_DOSE, capability bit 8) and the sum dose (START_FILL flag bit 3 +
 * PREVIEW_LOAD_SUM, capability bit 9) through the real DonglePumpDriver over a
 * scripted link.
 *
 * What it pins: every use is gated on the device's capability bit — a device
 * WITH the bits (the pult bridge, fw 0.05+) is driven by the new requests; a
 * device WITHOUT them (a К ПК dongle today) is never sent one and keeps the
 * exact v1.1 bytes. The contract itself is azs-erp-firmware-hybrid
 * docs/PROTOCOL-A5.md §17; the device side is pinned by that repo's host tests
 * and its bench.
 *
 * Run:  npx ts-node test/dongle-v13-smoke.ts      (from backend/)
 */
import { DonglePumpDriver, decodeOperatorDose } from '../src/modules/columns/pump/dongle/dongle-pump-driver';
import type { IDongleLink } from '../src/modules/columns/pump/dongle/dongle-link';
import {
  Caps,
  CloseShiftFlag,
  CountersFlag,
  EMPTY_SNAPSHOT,
  Ev,
  FillFlag,
  MsgId,
  Op,
  OperatorDoseState,
  OperatorDoseUnit,
  PROTO_VERSION,
  REQUEST_TIMEOUT_MS,
  RESPONSE_FLAG,
  Result,
  SnapFlag,
  Writer,
  encodeFrame,
  writeSnapshot,
  type Frame,
  type Snapshot,
} from '../src/modules/columns/pump/dongle/frame';
import { formatLog } from '../src/modules/columns/pump/dongle/dongle-texts';
import type { OperatorDose } from '../src/modules/columns/pump/pump-events';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  OK   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const IDLE: Snapshot = { ...EMPTY_SNAPSHOT, flags: SnapFlag.ATTACHED | SnapFlag.PUMP_PRICE_FROM_WIRE, fsmKind: 1, lastCode: 5, pumpPrice: 7900 };

/** A device on the other end of the USB link: answers HELLO / ATTACH / DETACH and
 *  the two fill requests, records every request, and lets the test push events. */
class ScriptedDevice implements IDongleLink {
  isOpen = false;
  readonly parserStats = { frames: 0, noiseBytes: 0, badCrc: 0, badLength: 0, gapAborts: 0 };
  readonly requests: Array<{ op: number; payload: Buffer }> = [];
  private handler: (f: Frame) => void = () => undefined;
  private evseq = 0;

  constructor(private readonly caps: number, private readonly protoVer = 0x0103) {}

  async open(): Promise<void> {
    this.isOpen = true;
  }
  async close(): Promise<void> {
    this.isOpen = false;
  }
  onFrame(handler: (f: Frame) => void): void {
    this.handler = handler;
  }
  flushGap(): void {}

  private deliver(seq: number, op: number, payload: Buffer): void {
    setImmediate(() => this.handler({ seq, op, payload }));
  }
  private respond(seq: number, op: number, result: number, body?: Buffer): void {
    const w = writeSnapshot(new Writer().u8(result), IDLE);
    const head = w.toBuffer();
    this.deliver(seq, op | RESPONSE_FLAG, body ? Buffer.concat([head, body]) : head);
  }
  /** An event from the device (EVSEQ · snapshot · body). */
  event(op: number, body?: Buffer): void {
    const seq = this.evseq;
    this.evseq = (this.evseq + 1) & 0xff;
    const head = writeSnapshot(new Writer().u8(seq), IDLE).toBuffer();
    this.deliver(seq, op, body ? Buffer.concat([head, body]) : head);
  }

  async send(frame: Buffer): Promise<void> {
    const len = frame[1]!;
    const seq = frame[2]!;
    const op = frame[3]!;
    const payload = Buffer.from(frame.subarray(4, 4 + len));
    if (op === Op.KEEPALIVE) return;
    this.requests.push({ op, payload });
    switch (op) {
      case Op.HELLO:
        this.respond(
          seq,
          op,
          Result.OK,
          new Writer().u16(this.protoVer).u16(0x0006).u32(this.caps).u8(0).u8(0).u32(0).u32(1234).ascii('AZP0TEST0001', 12).u8(1).toBuffer(),
        );
        return;
      case Op.ATTACH:
        this.event(Ev.CONNECTED);
        this.respond(seq, op, Result.OK);
        return;
      case Op.DETACH:
        this.respond(seq, op, Result.OK);
        return;
      case Op.START_FILL:
        this.respond(seq, op, Result.OK);
        return;
      case Op.PREVIEW_LOAD:
      case Op.PREVIEW_LOAD_SUM:
        // OpResult: ok · code · errId · wireFail[6]
        this.respond(seq, op, Result.OK, Buffer.from([1, 1, 0, 0, 0, 0, 0, 0, 0]));
        return;
      case Op.READ_COUNTERS: {
        // v1.5: present · shiftCl · lifetimeCl · shiftVolumeCl · totalCount · errId · errCode — the 901 only with the flag
        const withShift = ((payload[0] ?? 0) & 1) !== 0;
        const wide = ((payload[0] ?? 0) & 2) !== 0; // v1.8: the 902 as u64 at the end — this device's is 44 083 259.72 L when wide is asked (the u32 pair saturated)
        const w = new Writer().u8(withShift ? 0x07 : 0x03).u32(wide ? 0xffffffff : 156067).u32(wide ? 0xffffffff : 156067).u32(withShift ? 561 : 0).u32(0).u8(0).u8(0xff);
        if (wide) w.u32(113358676).u32(1);
        this.respond(seq, op, Result.OK, w.toBuffer());
        return;
      }
      case Op.CLOSE_SHIFT:
        // ok · errId · SbrosResult (ok code hadFill recovered errId wireFail[6])
        this.respond(seq, op, Result.OK, Buffer.from([1, 0, 1, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
        return;
      case Op.RESET_SHIFT_COUNTER:
        // v1.5: ok · errId · litresBeforeCl · reason
        this.respond(seq, op, Result.OK, new Writer().u8(1).u8(0).u32(561).u8(0).toBuffer());
        return;
      default:
        this.respond(seq, op, Result.ERR_UNKNOWN_OP);
    }
  }
}

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const tick = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

function driverOn(device: ScriptedDevice): DonglePumpDriver {
  return new DonglePumpDriver(
    { columnId: 'c1', comPort: 'COMX', baudRate: 9600, address: 1, columnNumber: 1 },
    { linkFactory: () => device, keepaliveMs: 0, log: quiet },
  );
}

const doseBody = (state: number, unit: number, value: number) => new Writer().u8(state).u8(unit).u32(value).toBuffer();
const u32le = (b: Buffer, off: number) => b.readUInt32LE(off);

async function main(): Promise<void> {
  console.log('ids (protocol v1.3 — the TS twin of pult_ids.h, PROTOCOL-A5 §17):');
  check('protoVer 1.8 (only the major must match a device)', PROTO_VERSION === 0x0108, PROTO_VERSION.toString(16));
  check('v1.5: Caps bit 10 = SHIFT_COUNTER · Op.RESET_SHIFT_COUNTER = 0x1F · the two flag bytes', Caps.SHIFT_COUNTER === 0x400 && Op.RESET_SHIFT_COUNTER === 0x1f && CountersFlag.WITH_SHIFT === 1 && CloseShiftFlag.RESET_SHIFT === 1);
  check('host timeout of RESET_SHIFT_COUNTER is set', REQUEST_TIMEOUT_MS[Op.RESET_SHIFT_COUNTER] >= 5000);
  check('Op.PREVIEW_LOAD_SUM = 0x1E', Op.PREVIEW_LOAD_SUM === 0x1e);
  check('Ev.OPERATOR_DOSE = 0x87', Ev.OPERATOR_DOSE === 0x87);
  check('Caps bits 7 / 8 / 9 = PULT_LINK / OPERATOR_DOSE / SUM_DOSE', Caps.PULT_LINK === 0x80 && Caps.OPERATOR_DOSE === 0x100 && Caps.SUM_DOSE === 0x200);
  check('FillFlag.SUM_DOSE = bit 3, the v1.0 bits unchanged', FillFlag.SUM_DOSE === 8 && FillFlag.HAS_LITERS === 1 && FillFlag.HAS_AMOUNT === 2 && FillFlag.HAS_SAFETY_CAP === 4);
  check('OPERATOR_DOSE codes: state 0/1/2, unit 0/1', OperatorDoseState.NONE === 0 && OperatorDoseState.ENTRY === 1 && OperatorDoseState.FILL === 2 && OperatorDoseUnit.LITERS === 0 && OperatorDoseUnit.SUM === 1);
  check('host timeout of PREVIEW_LOAD_SUM = PREVIEW_LOAD', REQUEST_TIMEOUT_MS[Op.PREVIEW_LOAD_SUM] === REQUEST_TIMEOUT_MS[Op.PREVIEW_LOAD]);
  check('MsgId.SUM_DOSE_AS_LITERS = 49', MsgId.SUM_DOSE_AS_LITERS === 49);

  console.log('EVT OPERATOR_DOSE body → the value the bus gets:');
  const d1 = decodeOperatorDose(1, 0, 14210);
  check('entry, litres, 14 210 ml → 14.21 L', !!d1 && d1.state === 'entry' && d1.unit === 'liters' && d1.value === 14.21, JSON.stringify(d1));
  const d2 = decodeOperatorDose(2, 1, 9500);
  check("fill, sum, 9 500 → 9 500 so'm", !!d2 && d2.state === 'fill' && d2.unit === 'sum' && d2.value === 9500, JSON.stringify(d2));
  check('state 0 → null', decodeOperatorDose(0, 0, 0) === null);
  check('a state / unit this host does not know shows nothing', decodeOperatorDose(7, 0, 1000) === null && decodeOperatorDose(1, 5, 1000) === null);

  console.log('a device WITH the capabilities (the pult bridge: caps 0x3C9):');
  {
    const dev = new ScriptedDevice(0x3c9);
    const drv = driverOn(dev);
    const seen: Array<OperatorDose | null> = [];
    drv.on('operatorDose', (p) => seen.push(p.dose));
    await drv.open();
    check('attached; sumDoseSupported', drv.sumDoseSupported === true);
    check('no operator dose until the device tells one', drv.operatorDose === null);

    dev.event(Ev.OPERATOR_DOSE, doseBody(1, 0, 14210));
    await settle();
    check('ENTRY 14.21 L: event + getter', seen.length === 1 && seen[0]?.state === 'entry' && seen[0]?.value === 14.21 && drv.operatorDose?.value === 14.21, JSON.stringify(seen));
    dev.event(Ev.OPERATOR_DOSE, doseBody(2, 1, 9500));
    await settle();
    check("FILL, sum 9 500 so'm", seen.length === 2 && seen[1]?.state === 'fill' && seen[1]?.unit === 'sum' && drv.operatorDose?.value === 9500, JSON.stringify(seen));
    dev.event(Ev.OPERATOR_DOSE, doseBody(0, 0, 0));
    await settle();
    check('NONE → null', seen.length === 3 && seen[2] === null && drv.operatorDose === null);

    dev.requests.length = 0;
    await drv.startFill({ amount: 20000, pricePerLiter: 7900, sumDose: true });
    {
      const r = dev.requests[0];
      check('START_FILL as a sum dose: one request', dev.requests.length === 1 && r?.op === Op.START_FILL);
      check('flags 0x0A · litres 0 · amount 20 000 · price 7 900 · cap 0', !!r && r.payload.length === 17 && r.payload[0] === 0x0a && u32le(r.payload, 1) === 0 && u32le(r.payload, 5) === 20000 && u32le(r.payload, 9) === 7900 && u32le(r.payload, 13) === 0, r?.payload.toString('hex'));
    }
    dev.requests.length = 0;
    await drv.startFill({ liters: 2.53, pricePerLiter: 7900 });
    {
      const r = dev.requests[0];
      check('a litre order keeps the v1.0 bytes: flags 0x01 · 2 530 ml · 0 · 7 900 · 0', !!r && r.payload[0] === 0x01 && u32le(r.payload, 1) === 2530 && u32le(r.payload, 5) === 0 && u32le(r.payload, 9) === 7900, r?.payload.toString('hex'));
    }
    dev.requests.length = 0;
    const pv = await drv.previewLoadAmount(20000, 7900);
    {
      const r = dev.requests[0];
      check('PREVIEW_LOAD_SUM: op 0x1E · amount 20 000 · price 7 900', dev.requests.length === 1 && r?.op === Op.PREVIEW_LOAD_SUM && r.payload.length === 8 && u32le(r.payload, 0) === 20000 && u32le(r.payload, 4) === 7900, r?.payload.toString('hex'));
      check('→ ok, code 01', pv.ok === true && pv.code === '01', JSON.stringify(pv));
    }
    dev.requests.length = 0;
    const bad = await drv.previewLoadAmount(1000000, 7900);
    check('an amount wider than the field is refused before anything is sent', bad.ok === false && dev.requests.length === 0, JSON.stringify(bad));
    let threw = false;
    await drv.startFill({ amount: 20000, liters: 2.53, pricePerLiter: 7900, sumDose: true }).catch(() => {
      threw = true;
    });
    check('a sum dose with litres is refused before anything is sent', threw && dev.requests.length === 0);

    await drv.close();
    check('closed: the operator dose is forgotten', drv.operatorDose === null);
  }

  console.log('v1.8 — a device with COUNTERS_WIDE (the pult bridge fw 0.18: caps 0x1FC9): the 902 as u64, the u32 pair saturated');
  {
    const dev = new ScriptedDevice(0x1fc9, 0x0108);
    const drv = driverOn(dev);
    await drv.open();
    check('attached; countersWideSupported', drv.countersWideSupported === true);
    dev.requests.length = 0;
    const c = await drv.readCounters();
    check('readCounters() sends flags 0x02 and takes the 902 from the u64: 44 083 259.72 L', dev.requests.length === 1 && dev.requests[0]?.payload.length === 1 && dev.requests[0]?.payload[0] === 2 && c.shiftLiters === 44083259.72 && c.lifetimeLiters === 44083259.72, JSON.stringify(c));
    dev.requests.length = 0;
    const c2 = await drv.readCounters({ shiftCounter: true });
    check('readCounters({shiftCounter}) sends flags 0x03: the 901 (5.61 L) and the wide 902 together', dev.requests[0]?.payload[0] === 3 && c2.shiftVolumeLiters === 5.61 && c2.shiftLiters === 44083259.72, JSON.stringify(c2));
    await drv.close();
  }

  console.log('v1.5 — a device with SHIFT_COUNTER (the pult bridge fw 0.08+: caps 0x7C9): the 901 only on request');
  {
    const dev = new ScriptedDevice(0x7c9, 0x0105);
    const drv = driverOn(dev);
    await drv.open();
    check('attached; shiftCounterSupported', drv.shiftCounterSupported === true);
    dev.requests.length = 0;
    const c0 = await drv.readCounters();
    check('readCounters() sends an EMPTY body and gets the 902 alone', dev.requests.length === 1 && dev.requests[0]?.payload.length === 0 && c0.shiftLiters === 1560.67 && c0.shiftVolumeLiters === null, JSON.stringify(c0));
    dev.requests.length = 0;
    const c1 = await drv.readCounters({ shiftCounter: true });
    check('readCounters({shiftCounter}) sends flags 0x01 and gets the 901 = 5.61 L', dev.requests.length === 1 && dev.requests[0]?.payload.length === 1 && dev.requests[0]?.payload[0] === 1 && c1.shiftVolumeLiters === 5.61, JSON.stringify(c1));
    dev.requests.length = 0;
    const cs0 = await drv.closeShift();
    check('closeShift() sends an EMPTY body (the Sbros alone)', dev.requests.length === 1 && dev.requests[0]?.op === Op.CLOSE_SHIFT && dev.requests[0]?.payload.length === 0 && cs0.ok === true, JSON.stringify(cs0));
    dev.requests.length = 0;
    const cs1 = await drv.closeShift({ resetShiftCounter: true });
    check('closeShift({resetShiftCounter}) sends flags 0x01', dev.requests.length === 1 && dev.requests[0]?.payload.length === 1 && dev.requests[0]?.payload[0] === 1 && cs1.ok === true);
    dev.requests.length = 0;
    const rs = await drv.resetShiftCounter();
    check('resetShiftCounter(): op 0x1F, no body → ok, before 5.61 L, reason 0', dev.requests.length === 1 && dev.requests[0]?.op === Op.RESET_SHIFT_COUNTER && dev.requests[0]?.payload.length === 0 && rs.ok === true && rs.litersBefore === 5.61 && rs.reason === 0, JSON.stringify(rs));
    await drv.close();
  }

  console.log('a device WITHOUT them (a К ПК dongle: caps 0x69, protocol 1.1) — nothing new is ever sent:');
  {
    const dev = new ScriptedDevice(Caps.NATIVE_SESSION | Caps.STATS | Caps.DTR_DETECT | Caps.BUTTON_MODE, 0x0101);
    const drv = driverOn(dev);
    await drv.open();
    check('attached to protocol 1.1 (the major matches); sumDoseSupported false', drv.sumDoseSupported === false && drv.operatorDose === null);
    dev.requests.length = 0;
    let threw = false;
    await drv.startFill({ amount: 20000, pricePerLiter: 7900, sumDose: true }).catch(() => {
      threw = true;
    });
    check('startFill(sumDose) throws and sends nothing', threw && dev.requests.length === 0);
    const pv = await drv.previewLoadAmount(20000, 7900);
    check('previewLoadAmount answers not-ok and sends nothing', pv.ok === false && dev.requests.length === 0, JSON.stringify(pv));
    await drv.startFill({ liters: 2.53, pricePerLiter: 7900 });
    check('a litre order goes out exactly as before', dev.requests.length === 1 && dev.requests[0]?.payload[0] === 0x01 && u32le(dev.requests[0]!.payload, 1) === 2530);
    check('shiftCounterSupported false', drv.shiftCounterSupported === false);
    dev.requests.length = 0;
    await drv.readCounters({ shiftCounter: true });
    check('readCounters({shiftCounter}) to a К ПК dongle sends an EMPTY body — the flag never goes to a device without the bit', dev.requests.length === 1 && dev.requests[0]?.payload.length === 0);
    dev.requests.length = 0;
    await drv.closeShift({ resetShiftCounter: true });
    check('closeShift({resetShiftCounter}) to a К ПК dongle sends an EMPTY body', dev.requests.length === 1 && dev.requests[0]?.payload.length === 0);
    dev.requests.length = 0;
    const rs = await drv.resetShiftCounter();
    check('resetShiftCounter() answers unsupported and sends nothing', rs.ok === false && rs.error === 'unsupported' && dev.requests.length === 0, JSON.stringify(rs));
    await drv.close();
  }

  console.log('texts:');
  const ctx = { comPort: 'COM42', colLabel: 'column 1 (COM42)', trkNo: '01' };
  const l49 = formatLog(MsgId.SUM_DOSE_AS_LITERS, [7800, 7900], ctx);
  check('LOG 49 names both prices', l49.includes('7800') && l49.includes('7900') && l49.includes('litre dose'), l49);
  const l49b = formatLog(MsgId.SUM_DOSE_AS_LITERS, [0, 7900], ctx);
  check('LOG 49 with the column price not read yet', l49b.includes('not read yet'), l49b);
  const l50 = formatLog(MsgId.SHIFT_RESET, [1, 561, 0], ctx);
  check('LOG 50 names the litres before the reset', l50.includes('5.61') && l50.includes('done'), l50);
  const l50b = formatLog(MsgId.SHIFT_RESET, [0, 0, 1], ctx);
  check('LOG 50 failure names the reason', l50b.includes('FAILED') && l50b.includes('did not go out'), l50b);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
