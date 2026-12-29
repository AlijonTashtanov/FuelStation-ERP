#!/usr/bin/env node
/**
 * Real-Tech / Bluesky dispenser probe — finds out WHICH protocol a dispenser
 * answers on its RS-485 line, before any driver is written.
 *
 * Hardware: a USB↔RS-485 adapter on the PC, its A/B on the controller's green
 * "A  RS485  B" terminal (Bluesky LT-B Pro main board). The protocol and the
 * nozzle address are chosen on the dispenser keypad; with "no protocol" set
 * the dispenser stays silent whatever is sent.
 *
 * SAFE BY DESIGN: it only LISTENS or sends STATUS POLLS. It never authorizes a
 * nozzle, presets a dose, changes a price or stops a fill.
 *
 * Run from backend/:
 *   node scripts/realtech-probe.cjs --list                 list serial ports
 *   node scripts/realtech-probe.cjs COM5                   try every candidate
 *   node scripts/realtech-probe.cjs COM5 --only dart       one candidate only
 *   node scripts/realtech-probe.cjs COM5 --listen 9600 8N1 passive dump (30 s)
 *
 * The poll frames below are the published framing of each protocol, written
 * from documentation — NOT yet confirmed against this dispenser. A reply (any
 * bytes at all) is the evidence; send the printed log back to pick the driver.
 *
 * RUN IT ON NODE 22. serialport's Windows write never completes on Node 26
 * (seen 2026-12-27, v26.13, serialport 12 and 13) — nothing reaches the line
 * and the probe used to hang; it now stops with that reason instead.
 */
const hex = (buf) => [...buf].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Candidates: serial settings + how to build a status poll for an address. */
const CANDIDATES = {
  // Wayne DART: ADR (0x50 = pump 1 … 0x6F) · CTRL 0x20 = POLL · 0xFA stop flag.
  // A live pump answers at least EOT: ADR 0x70 0xFA.
  dart: {
    title: 'Wayne DART (9600 8O1)',
    serial: { baudRate: 9600, dataBits: 8, parity: 'odd', stopBits: 1 },
    addresses: Array.from({ length: 32 }, (_, i) => i),
    poll: (a) => Buffer.from([0x50 + a, 0x20, 0xfa]),
    describe: (a) => `pump ${a + 1} (ADR 0x${(0x50 + a).toString(16)})`,
  },
  // Tatsuno SS-LAN polling sequence: EOT · SA (0x40 + address) · UA 'Q' · ENQ.
  // A live pump answers EOT (nothing to send) or an STX…ETX BCC text block.
  sslan: {
    title: 'Tatsuno SS-LAN (19200 8E1)',
    serial: { baudRate: 19200, dataBits: 8, parity: 'even', stopBits: 1 },
    addresses: Array.from({ length: 32 }, (_, i) => i),
    poll: (a) => Buffer.from([0x04, 0x40 + a, 0x51, 0x05]),
    describe: (a) => `station ${a} (SA 0x${(0x40 + a).toString(16)})`,
  },
  // Same sequence at the 9600 baud Bluesky quotes for its RS-485 port.
  sslan9600: {
    title: 'Tatsuno SS-LAN (9600 8E1)',
    serial: { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1 },
    addresses: Array.from({ length: 32 }, (_, i) => i),
    poll: (a) => Buffer.from([0x04, 0x40 + a, 0x51, 0x05]),
    describe: (a) => `station ${a} (SA 0x${(0x40 + a).toString(16)})`,
  },
};

function loadSerialPort() {
  try {
    return require('serialport').SerialPort;
  } catch {
    console.error('The "serialport" package is not installed — run `npm install` in the repo root first.');
    process.exit(1);
  }
}

async function openPort(SerialPort, path, serial) {
  const port = new SerialPort({ path, ...serial, autoOpen: false });
  await new Promise((res, rej) => port.open((e) => (e ? rej(e) : res())));
  return port;
}
const closePort = (port) => new Promise((res) => port.close(() => res()));

/** Send one frame, collect whatever arrives within `waitMs`. */
async function exchange(port, frame, waitMs) {
  const chunks = [];
  const onData = (d) => chunks.push(d);
  port.on('data', onData);
  // A 3-4 byte poll leaves in milliseconds; a write still pending after 2 s never completes.
  await Promise.race([
    new Promise((res, rej) => port.write(frame, (e) => (e ? rej(e) : port.drain(() => res())))),
    sleep(2000).then(() => {
      const major = Number(process.versions.node.split('.')[0]);
      throw new Error(
        'the serial write did not complete in 2 s' +
          (process.platform === 'win32' && major > 22
            ? ` — this is Node ${process.versions.node}: serialport cannot write to a COM port on Node 26. Run this script with Node 22.`
            : ' — the adapter is not accepting data (unplug and replug it).'),
      );
    }),
  ]);
  await sleep(waitMs);
  port.off('data', onData);
  return Buffer.concat(chunks);
}

/** Many USB↔RS-485 adapters echo what they transmit — strip a leading echo. */
function stripEcho(reply, frame) {
  return reply.length >= frame.length && reply.subarray(0, frame.length).equals(frame)
    ? reply.subarray(frame.length)
    : reply;
}

async function probe(SerialPort, path, key) {
  const c = CANDIDATES[key];
  console.log(`\n=== ${c.title} ===`);
  let port;
  try {
    port = await openPort(SerialPort, path, c.serial);
  } catch (e) {
    console.log(`  cannot open ${path}: ${e.message}`);
    return [];
  }
  const hits = [];
  try {
    await sleep(150);
    for (const a of c.addresses) {
      const frame = c.poll(a);
      const raw = await exchange(port, frame, 250);
      const reply = stripEcho(raw, frame);
      if (reply.length) {
        hits.push(a);
        console.log(`  ANSWER  ${c.describe(a)}  sent [${hex(frame)}]  got [${hex(reply)}]`);
      }
    }
  } finally {
    await closePort(port);
  }
  if (!hits.length) console.log('  no answer on any address');
  return hits;
}

async function listen(SerialPort, path, baud, format, seconds) {
  const m = /^([78])([NEO])([12])$/i.exec(format || '8N1');
  if (!m) throw new Error(`bad format "${format}" — use e.g. 8N1, 8E1, 8O1`);
  const parity = { N: 'none', E: 'even', O: 'odd' }[m[2].toUpperCase()];
  const serial = { baudRate: Number(baud) || 9600, dataBits: Number(m[1]), parity, stopBits: Number(m[3]) };
  console.log(`Listening on ${path} at ${serial.baudRate} ${format || '8N1'} for ${seconds} s (nothing is sent)…`);
  const port = await openPort(SerialPort, path, serial);
  let total = 0;
  let pending = Buffer.alloc(0);
  let timer = null;
  // Print bytes grouped by pauses on the line (a pause ≈ a frame boundary).
  const flush = () => {
    if (pending.length) console.log(`  ${new Date().toISOString().slice(11, 23)}  [${hex(pending)}]`);
    pending = Buffer.alloc(0);
  };
  port.on('data', (d) => {
    total += d.length;
    pending = Buffer.concat([pending, d]);
    clearTimeout(timer);
    timer = setTimeout(flush, 30);
  });
  await sleep(seconds * 1000);
  clearTimeout(timer);
  flush();
  await closePort(port);
  console.log(total ? `${total} byte(s) captured.` : 'Nothing on the line — no master is polling at these settings.');
}

(async () => {
  const args = process.argv.slice(2);
  const SerialPort = loadSerialPort();

  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log('Usage: node scripts/realtech-probe.cjs --list | <port> [--only dart|sslan|sslan9600] | <port> --listen [baud] [8N1]');
    return;
  }
  if (args[0] === '--list') {
    const ports = await SerialPort.list();
    if (!ports.length) console.log('No serial ports found. Plug in the USB↔RS-485 adapter.');
    for (const p of ports) {
      console.log(`${p.path}  ${p.manufacturer ?? ''}  ${p.friendlyName ?? ''}  USB ${p.vendorId ?? '?'}:${p.productId ?? '?'}`);
    }
    return;
  }

  const path = args[0];
  const li = args.indexOf('--listen');
  if (li >= 0) {
    await listen(SerialPort, path, args[li + 1], args[li + 2], 30);
    return;
  }

  const oi = args.indexOf('--only');
  const keys = oi >= 0 ? [args[oi + 1]] : Object.keys(CANDIDATES);
  for (const k of keys) {
    if (!CANDIDATES[k]) {
      console.error(`unknown candidate "${k}" — one of: ${Object.keys(CANDIDATES).join(', ')}`);
      process.exit(1);
    }
  }
  const summary = [];
  for (const k of keys) summary.push([k, await probe(SerialPort, path, k)]);

  console.log('\n=== Summary ===');
  let any = false;
  for (const [k, hits] of summary) {
    if (hits.length) {
      any = true;
      console.log(`  ${CANDIDATES[k].title}: answered on ${hits.map((a) => CANDIDATES[k].describe(a)).join(', ')}`);
    }
  }
  if (!any) {
    console.log('  Nothing answered. Check, in this order:');
    console.log('   1. the dispenser keypad menu: a POS protocol is selected (not "no protocol") and an address is set;');
    console.log('   2. A and B are not swapped (swap them and run again);');
    console.log('   3. the protocol set on the keypad is the Bluesky one — it has no public poll frame, so');
    console.log('      this tool cannot wake it: switch the keypad to Tatsuno or Wayne DART, or capture a');
    console.log('      working system with --listen.');
  }
})().catch((e) => {
  console.error(`probe failed: ${e.message}`);
  process.exit(1);
});
