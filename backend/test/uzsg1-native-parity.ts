// @ts-nocheck
/* eslint-disable no-console */
/**
 * Parity test: the native (compiled) UZSG-1 codec must produce byte-identical
 * results to the pure-TS reference (uzsg1-dev-fallback.ts) for encode + decode +
 * CRC + wire-token formatting. Run AFTER building the addon
 * (`npm run build:native`); if the addon isn't built it reports the fallback and
 * exits 0 (nothing to compare).
 *
 *   npx ts-node --transpile-only test/uzsg1-native-parity.ts
 */
import {
  encode as nEncode, decode as nDecode, usingNativeCodec,
  magic, Command, StatusCode,
} from '../src/modules/columns/protocol/uzsg1';
import {
  encodeTs as tsEncode, decodeTs as tsDecode,
} from '../src/modules/columns/protocol/uzsg1-dev-fallback';

let passed = 0, failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));

console.log(`usingNativeCodec = ${usingNativeCodec}`);
if (!usingNativeCodec) {
  console.log('Native addon not built — run `npm run build:native` (needs MSVC). Skipping parity (fallback == TS by construction).');
  process.exit(0);
}

const frames = [
  { trkNo: '01', command: '4', price: '000000', volume: '000000', error: '00', code: '00' },
  { trkNo: '02', command: '1', price: '000150', volume: '013280', error: '00', code: '01' },
  { trkNo: '7F', command: '5', price: '999999', volume: '123456', error: '0A', code: '03' },
  { trkNo: '0a', command: '8', price: '000015', volume: '000150', error: '00', code: '00' },
];

for (const f of frames) {
  const t = tsEncode(f as any);
  const n = nEncode(f as any);
  ok(`encode parity TRK=${f.trkNo} cmd=${f.command}`, Buffer.compare(t, n) === 0, `ts=${t.toString('hex')} native=${n.toString('hex')}`);

  const dt = tsDecode(t);
  const dn = nDecode(n);
  ok(`decode parity TRK=${f.trkNo}`, JSON.stringify(dt.frame) === JSON.stringify(dn.frame) && dt.crcOk === dn.crcOk);
}

// CRC tamper detection
const good = nEncode(frames[1] as any);
const bad = Buffer.from(good);
bad[5] = bad[5] ^ 0xff; // flip a price byte
ok('native decode flags CRC mismatch on tamper', nDecode(bad).crcOk === false);

// Wire-token formatting parity: native fmt vs local zero-pad, for every token
// the protocol layer builds at init (magic opcodes, command chars, status codes).
for (const op of [10, 11, 12, 13, 14, 15, 16, 19]) {
  ok(`magic(${op}) parity`, magic(op) === String(op).padStart(6, '0'), `native=${magic(op)}`);
}
const CMD_EXPECT = { Doza: 1, Ustanovka: 3, Test: 4, Pusk: 5, Ostanov: 6, Sbros: 7, Magic: 8, DoPolnogoBaka: 9 };
for (const [name, n] of Object.entries(CMD_EXPECT)) {
  ok(`Command.${name} parity`, Command[name] === String(n), `native=${Command[name]}`);
}
const CODE_EXPECT = { GotovnostKPusku: 1, OstatokDozy: 2, Pusk: 3, Ostanov: 4, SbrosDozyNet: 5, Avariya: 6, DoPolnogoBakaOstanov: 7 };
for (const [name, n] of Object.entries(CODE_EXPECT)) {
  ok(`StatusCode.${name} parity`, StatusCode[name] === String(n).padStart(2, '0'), `native=${StatusCode[name]}`);
}

console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
process.exit(failed ? 1 : 0);
