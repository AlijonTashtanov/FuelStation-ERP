'use strict';

/**
 * AZS station serial-bridge agent.
 *
 * Runs on the station monoblock (the machine the USB↔COM pump adapter is
 * plugged into). Connects OUTBOUND to the cloud backend over a WebSocket (no
 * inbound port / public IP needed) and exposes the local serial port to it:
 *
 *   cloud  ──rpc{open|request|close|list-ports}──▶  agent ──serial──▶ pump
 *   cloud  ◀──rpc:result / port-closed───────────  agent
 *
 * The cloud runs the full UZSG-1 protocol; this agent is a thin, dumb pipe.
 */

require('dotenv').config();
const crypto = require('crypto');
const { io } = require('socket.io-client');
const { SerialPort } = require('serialport');

const CLOUD_URL = process.env.CLOUD_URL || 'http://localhost:3001';
const STATION_ID = process.env.STATION_ID || '';
const STATION_TOKEN = process.env.STATION_TOKEN || '';
const FRAME_LENGTH = 23; // UZSG-1 frame size (must match backend protocol)
const SOH = 0x01, STX = 0x02, ETX = 0x03; // UZSG-1 frame markers (must match backend)

if (!STATION_ID || !STATION_TOKEN) {
  console.error('[agent] STATION_ID and STATION_TOKEN are required (.env). Exiting.');
  process.exit(1);
}

const log = (...a) => console.log(`[agent ${new Date().toISOString()}]`, ...a);

// handle → { port, rxBuffer, pending }
const ports = new Map();

const socket = io(CLOUD_URL, {
  path: '/api/agent',
  transports: ['websocket'],
  auth: { stationId: STATION_ID, token: STATION_TOKEN },
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 15000,
});

socket.on('connect', () => log(`connected to ${CLOUD_URL} as station ${STATION_ID}`));
socket.on('disconnect', (r) => log(`disconnected: ${r}`));
socket.on('connect_error', (e) => log(`connect_error: ${e.message}`));

/** Reply helper. */
const reply = (id, ok, result, error) =>
  socket.emit('rpc:result', { id, ok, result, error });

// --- serial helpers --------------------------------------------------------

function openPort(path, baudRate) {
  return new Promise((resolve, reject) => {
    const port = new SerialPort(
      { path, baudRate: baudRate || 9600, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false },
      (err) => { if (err) reject(err); },
    );
    const handle = crypto.randomUUID();
    const entry = { port, rxBuffer: Buffer.alloc(0), pending: null };

    port.on('data', (chunk) => {
      entry.rxBuffer = Buffer.concat([entry.rxBuffer, chunk]);
      // Resync on SOH and validate the STX/ETX markers before handing a frame to
      // the cloud. A flaky USB↔COM adapter can emit a stray byte (or two pumps on
      // a shared bus can collide), which would otherwise shift every field and
      // surface a bogus status code. Mirror of the cloud SerialDriver.onData;
      // CRC is verified cloud-side by decode().
      while (entry.pending) {
        const soh = entry.rxBuffer.indexOf(SOH);
        if (soh < 0) { entry.rxBuffer = Buffer.alloc(0); break; }
        if (soh > 0) entry.rxBuffer = entry.rxBuffer.subarray(soh);
        if (entry.rxBuffer.length < FRAME_LENGTH) break; // wait for the rest
        if (entry.rxBuffer[4] !== STX || entry.rxBuffer[FRAME_LENGTH - 2] !== ETX) {
          entry.rxBuffer = entry.rxBuffer.subarray(1); // false SOH inside noise — skip & resync
          continue;
        }
        const frame = entry.rxBuffer.subarray(0, FRAME_LENGTH);
        entry.rxBuffer = entry.rxBuffer.subarray(FRAME_LENGTH);
        const p = entry.pending;
        entry.pending = null;
        clearTimeout(p.timer);
        p.resolve(frame);
      }
    });
    const die = (err) => {
      if (!ports.has(handle)) return;
      ports.delete(handle);
      log(`port ${path} closed${err ? `: ${err.message}` : ''}`);
      socket.emit('port-closed', { handle });
    };
    port.on('close', (err) => die(err || undefined));
    port.on('error', (err) => { if (!port.isOpen) die(err); else log(`port ${path} error: ${err.message}`); });

    port.open((err) => {
      if (err) return reject(err);
      ports.set(handle, entry);
      log(`opened ${path} @ ${baudRate || 9600}, handle ${handle.slice(0, 8)}`);
      resolve(handle);
    });
  });
}

function requestOnPort(handle, frame, timeoutMs) {
  const entry = ports.get(handle);
  if (!entry || !entry.port.isOpen) return Promise.reject(new Error('serial port not open'));
  if (entry.pending) {
    const stale = entry.pending;
    entry.pending = null;
    clearTimeout(stale.timer);
    stale.reject(new Error('preempted by next request'));
  }
  entry.rxBuffer = Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const buf = entry.rxBuffer;
      entry.pending = null;
      // A full, SOH-aligned frame already resolves in the data handler; hitting
      // the timeout means only noise/partial bytes arrived. Returning them would
      // let a misframed reply pose as a status — reject so the cloud reports a
      // clean error instead of a phantom status code.
      if (buf.length > 0) reject(new Error(`partial reply (${buf.length}/${FRAME_LENGTH} bytes) after ${timeoutMs}ms: ${buf.toString('hex')}`));
      else reject(new Error(`reply timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    entry.pending = { resolve, reject, timer };
    entry.port.write(frame, (err) => {
      if (err) { clearTimeout(timer); entry.pending = null; reject(err); }
    });
  });
}

function closePort(handle) {
  const entry = ports.get(handle);
  if (!entry) return Promise.resolve();
  ports.delete(handle);
  return new Promise((resolve) => {
    if (!entry.port.isOpen) return resolve();
    entry.port.close(() => resolve());
  });
}

// --- RPC dispatch ----------------------------------------------------------

socket.on('rpc', async (msg) => {
  const { id, op, payload } = msg || {};
  if (!id) return;
  try {
    switch (op) {
      case 'list-ports': {
        const list = await SerialPort.list();
        reply(id, true, {
          ports: list.map((p) => ({
            path: p.path,
            friendlyName: p.friendlyName,
            manufacturer: p.manufacturer,
            pnpId: p.pnpId,
          })),
        });
        break;
      }
      case 'open': {
        const handle = await openPort(payload.path, payload.baudRate);
        reply(id, true, { handle });
        break;
      }
      case 'request': {
        const frame = Buffer.from(payload.frameHex, 'hex');
        const replyBuf = await requestOnPort(payload.handle, frame, payload.timeoutMs || 2000);
        reply(id, true, { replyHex: replyBuf.toString('hex') });
        break;
      }
      case 'close': {
        await closePort(payload.handle);
        reply(id, true, {});
        break;
      }
      default:
        reply(id, false, undefined, `unknown op '${op}'`);
    }
  } catch (e) {
    reply(id, false, undefined, e.message);
  }
});

process.on('SIGINT', () => { log('shutting down'); for (const h of ports.keys()) closePort(h); socket.close(); process.exit(0); });

log(`starting — cloud=${CLOUD_URL} station=${STATION_ID}`);
