/**
 * DEV/CI-ONLY pure-TS reference of the UZSG-1 wire codec (frame assembly +
 * XOR-CRC). Two consumers, nothing else may import it:
 *   - `uzsg1.ts` (lazy, guarded require) when the native addon isn't compiled,
 *     so plain `npm run dev` works without MSVC;
 *   - `test/uzsg1-native-parity.ts`, which uses it as the parity baseline for
 *     the compiled addon.
 *
 * This file is EXCLUDED from the shipped edge exe: `build:exe` deletes the
 * compiled `uzsg1-dev-fallback.js` from dist before pkg runs, and uzsg1.ts
 * fails closed when packaged without the native addon — so the plaintext frame
 * layout below never leaves the building. Keep it byte-identical to the addon
 * (uzsg1_codec.cc); the parity test enforces that.
 */

import type { DecodeResult, TrkFrame } from './uzsg1';

const SOH = 0x01;
const STX = 0x02;
const ETX = 0x03;
const FRAME_LENGTH = 23;

function pad(value: string | number, len: number, ch = '0'): string {
  const s = typeof value === 'number' ? value.toString() : value;
  if (s.length > len) throw new Error(`value "${s}" exceeds width ${len}`);
  return s.padStart(len, ch);
}

/** CRC = XOR of all given bytes (caller passes TRK..ETX, i.e. bytes[1..21]). */
export function computeCrc(bytes: Buffer): number {
  let crc = 0;
  for (const b of bytes) crc ^= b;
  return crc & 0xff;
}

export function encodeTs(frame: TrkFrame): Buffer {
  const trkNo = pad(frame.trkNo, 2).toUpperCase();
  const cmd = frame.command;
  const price = pad(frame.price, 6);
  const volume = pad(frame.volume, 6);
  const error = pad(frame.error, 2).toUpperCase();
  const code = pad(frame.code, 2).toUpperCase();

  if (trkNo.length !== 2) throw new Error('trkNo must be 2 chars');
  if (cmd.length !== 1) throw new Error('command must be 1 char');
  if (price.length !== 6) throw new Error('price must be 6 chars');
  if (volume.length !== 6) throw new Error('volume must be 6 chars');
  if (error.length !== 2) throw new Error('error must be 2 chars');
  if (code.length !== 2) throw new Error('code must be 2 chars');

  // SOH | TRK(2) | Cmd(1) | STX | Price(6) | Volume(6) | Err(2) | Code(2) | ETX | CRC
  const body = Buffer.concat([
    Buffer.from(trkNo, 'ascii'),
    Buffer.from(cmd, 'ascii'),
    Buffer.from([STX]),
    Buffer.from(price, 'ascii'),
    Buffer.from(volume, 'ascii'),
    Buffer.from(error, 'ascii'),
    Buffer.from(code, 'ascii'),
    Buffer.from([ETX]),
  ]);

  const crc = computeCrc(body);
  return Buffer.concat([Buffer.from([SOH]), body, Buffer.from([crc])]);
}

export function decodeTs(buf: Buffer): DecodeResult {
  if (buf.length !== FRAME_LENGTH) throw new Error(`frame length ${buf.length} != ${FRAME_LENGTH}`);
  if (buf[0] !== SOH) throw new Error('missing SOH');
  if (buf[4] !== STX) throw new Error('missing STX');
  if (buf[21] !== ETX) throw new Error('missing ETX');

  const trkNo = buf.subarray(1, 3).toString('ascii');
  const command = buf.subarray(3, 4).toString('ascii');
  const price = buf.subarray(5, 11).toString('ascii');
  const volume = buf.subarray(11, 17).toString('ascii');
  const error = buf.subarray(17, 19).toString('ascii');
  const code = buf.subarray(19, 21).toString('ascii');
  const crcReceived = buf[22];
  const crcCalc = computeCrc(buf.subarray(1, 22));

  return {
    frame: { trkNo, command, price, volume, error, code },
    crcOk: crcReceived === crcCalc,
    raw: buf,
  };
}
