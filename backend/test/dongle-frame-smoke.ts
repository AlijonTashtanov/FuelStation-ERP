/**
 * Dongle frame-level smoke — the host side of PROTOCOL.md v1.1 (SET_BUTTON_MODE)
 * without a dongle: the request bytes on the USB link, the snapshot's
 * button-mode bits, the new ids / timeout / texts. The wire sequence to the
 * pump itself is pinned by the firmware host tests (azs-erp-firmware
 * test/host, scenario C8) and by the bench.
 *
 * Run:  npx ts-node test/dongle-frame-smoke.ts      (from backend/)
 */
import {
  BUTTON_MODES_BY_CODE,
  Caps,
  CountersFlag,
  ErrId,
  MsgId,
  Op,
  PROTO_VERSION,
  REQUEST_TIMEOUT_MS,
  Reader,
  SnapFlag,
  Writer,
  buttonModeCode,
  buttonModeOfSnapshotFlags,
  encodeFrame,
  readSnapshot,
  writeSnapshot,
} from '../src/modules/columns/pump/dongle/frame';
import { errText, formatLog } from '../src/modules/columns/pump/dongle/dongle-texts';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  OK   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Independent CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) — not the codec's own. */
function crcRef(bytes: number[]): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

console.log('ids (the TS twin of uz_ids.h, PROTOCOL.md v1.1):');
check('protoVer 1.8 (v1.1 SET_BUTTON_MODE still as below)', PROTO_VERSION === 0x0108, PROTO_VERSION.toString(16));
check('v1.8: Caps.COUNTERS_WIDE = bit 12 · CountersFlag.WIDE = 2 · ErrId.COUNTERS_RANGE = 32 · MsgId 51 / 52',
  Caps.COUNTERS_WIDE === 0x1000 && CountersFlag.WIDE === 2 && ErrId.COUNTERS_RANGE === 32 && MsgId.COLUMN_HEAD === 51 && MsgId.COUNTERS_RANGE === 52);
check('Reader.u64 (v1.8): 44 083 259.72 L = 4 408 325 972 cl, little-endian lo/hi', new Reader(new Writer().u32(113358676).u32(1).toBuffer()).u64() === 4408325972);
check('Op.SET_BUTTON_MODE = 0x1D', Op.SET_BUTTON_MODE === 0x1d);
check('ErrId.NOT_IDLE = 31', ErrId.NOT_IDLE === 31);
check('Caps.BUTTON_MODE = bit 6', Caps.BUTTON_MODE === 0x40);
check('MsgId.BUTTON_MODE_RESULT = 37', MsgId.BUTTON_MODE_RESULT === 37);
check('host timeout 10 s (600 + 4 × 2000 + margin)', REQUEST_TIMEOUT_MS[Op.SET_BUTTON_MODE] === 10000);
check('price seeds wait out a pump-blocked job (2.5 s, not 500 ms)', REQUEST_TIMEOUT_MS[Op.SEED_PRICE] === 2500 && REQUEST_TIMEOUT_MS[Op.SET_LEDGER_PRICE] === 2500);
check('mode codes enable/disable/block = 1/2/3, 0 = unknown',
  buttonModeCode('enable') === 1 && buttonModeCode('disable') === 2 && buttonModeCode('block') === 3 && BUTTON_MODES_BY_CODE[0] === null);

console.log('request bytes:');
const req = encodeFrame(7, Op.SET_BUTTON_MODE, Buffer.from([buttonModeCode('block')]));
const crc = crcRef([0x01, 0x07, 0x1d, 0x03]);
const want = Buffer.from([0xa5, 0x01, 0x07, 0x1d, 0x03, crc & 0xff, crc >>> 8]);
check('SET_BUTTON_MODE(seq 7, block) = A5 01 07 1D 03 crc', req.equals(want), `${req.toString('hex')} vs ${want.toString('hex')}`);

console.log('snapshot bits 6–7:');
check('flags 0 → null (not reported yet)', buttonModeOfSnapshotFlags(0) === null);
check('bits = 1 → enable', buttonModeOfSnapshotFlags(SnapFlag.ATTACHED | (1 << 6)) === 'enable');
check('bits = 2 → disable', buttonModeOfSnapshotFlags(SnapFlag.ATTACHED | (2 << 6)) === 'disable');
check('bits = 3 → block', buttonModeOfSnapshotFlags(0x3f | (3 << 6)) === 'block');
check('lower flag bits alone never read as a mode', buttonModeOfSnapshotFlags(0x3f) === null);
const snapBuf = writeSnapshot(new Writer(), {
  liveState: 'idle', flags: SnapFlag.ATTACHED | SnapFlag.PUMP_PRICE_FROM_WIRE | (3 << 6), fsmKind: 1, lastCode: 5,
  litersMl: 0, amountSom: 0, pumpPrice: 7000,
}).toBuffer();
const snap = readSnapshot(new Reader(snapBuf));
check('snapshot round-trip keeps the mode bits (flags 0xD8)', snap.flags === 0xd8 && buttonModeOfSnapshotFlags(snap.flags) === 'block' && snap.fsmKind === 1,
  `flags=0x${snap.flags.toString(16)}`);

console.log('texts:');
const ctx = { comPort: 'COM9', colLabel: 'column 1 (COM9)', trkNo: '01' };
check('errId 31 text', errText(ErrId.NOT_IDLE, { ...ctx, code: 7 }) === 'pump not at clean idle (code=07)', errText(ErrId.NOT_IDLE, { ...ctx, code: 7 }));
check('errId 32 text names the limit', errText(ErrId.COUNTERS_RANGE, ctx).includes('42 949 672.95 L'), errText(ErrId.COUNTERS_RANGE, ctx));
check('LOG 52 text carries the 902 in litres', formatLog(MsgId.COUNTERS_RANGE, [1, 113358676], ctx).includes('902 = 44083259.72 L'), formatLog(MsgId.COUNTERS_RANGE, [1, 113358676], ctx));
check('LOG 51 text names the head byte', formatLog(MsgId.COLUMN_HEAD, [0x13], ctx).includes('head 0x13'), formatLog(MsgId.COLUMN_HEAD, [0x13], ctx));
const okLine = formatLog(MsgId.BUTTON_MODE_RESULT, [3, 3, 0x70, 1], ctx);
check('LOG 37 confirmed', okLine.includes('button mode block → pump reports block (Err[0]=0x70)') && !okLine.includes('NOT CONFIRMED'), okLine);
const badLine = formatLog(MsgId.BUTTON_MODE_RESULT, [2, 0, 0x30, 0], ctx);
check('LOG 37 not confirmed', badLine.includes('button mode disable → pump reports unknown (Err[0]=0x30) — NOT CONFIRMED'), badLine);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
