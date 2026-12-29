/**
 * The ONE place an IPumpDriver implementation is chosen and constructed.
 *
 * Three adapters:
 *   - SimulatedPumpDriver — `session.simulated` is set (a SIMULATED_TENANTS
 *     demo tenant): an in-memory virtual pump. No port, no protocol.
 *   - DonglePumpDriver    — the port carries an STM32 board's USB VID/PID in
 *     the OS port list (the hybrid pult bridge, the К ПК dongle): the pump
 *     protocol runs inside the board firmware; this repo holds only the proxy.
 *     The board must answer the protocol HELLO — if it does not, the column
 *     fails CLOSED. A board is NEVER driven through the in-process adapter.
 *   - Uzsg1PumpActor      — the port carries a known plain adapter's USB
 *     VID/PID (the factory MA112 on the pump's RJ11): the UZSG-1 protocol runs
 *     in this process, as it did up to edge 1.0.47.
 *
 * No configuration: the USB identity decides. Any other port (an unknown
 * device, enumeration failed, or the port is not in the OS list) fails CLOSED
 * with a readable reason and nothing is written to it — the bus logs it as
 * "not connected" and retries on its sweep. Agent-tunnelled (remote) columns
 * are not supported by this build.
 */
import { Logger } from '@nestjs/common';
import type { IPumpDriver, PumpSession } from './pump-driver.interface';
import { DonglePumpDriver, fwVersionText, helloOnce, infoCompatible } from './dongle/dongle-pump-driver';
import { SerialDongleLink, type DongleLinkFactory } from './dongle/dongle-link';
import { SimulatedPumpDriver } from './sim/simulated-pump-driver';
import type { DartLinkFactory } from './dart/dart-bus';

/** USB identities that mark a UZSG dongle. Compared case-insensitively against
 *  serialport's PortInfo (which reports lowercase hex without 0x on Windows). */
export const DONGLE_USB_IDS: ReadonlyArray<{ vendorId: string; productId: string; note: string }> = [
  { vendorId: '0483', productId: '5740', note: 'ST demo VID/PID — prototype F103 dongles' },
];

/** USB identities of the plain serial adapters the in-process UZSG-1 driver may
 *  open. Anything else is left alone — a foreign serial device (a printer, a
 *  modem) must never receive pump frames. */
export const PLAIN_ADAPTER_USB_IDS: ReadonlyArray<{ vendorId: string; productId: string; note: string }> = [
  { vendorId: '0e6a', productId: '0122', note: 'MA112 — the pump factory USB adapter (RJ11)' },
];

export interface PortIdentity {
  path: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
}

/** Injectable dependencies (tests pass fakes; production uses the defaults). */
export interface PumpDriverFactoryDeps {
  listPorts?: () => Promise<PortIdentity[]>;
  dongleLinkFactory?: DongleLinkFactory;
  /** DART: the raw byte link (tests pass an in-memory pipe to a fake pump). */
  dartLinkFactory?: DartLinkFactory;
  log?: { log(m: string): void; warn(m: string): void };
}

const defaultLog = new Logger('PumpDriverFactory');

export async function createPumpDriver(session: PumpSession, deps: PumpDriverFactoryDeps = {}): Promise<IPumpDriver> {
  if (session.simulated) return new SimulatedPumpDriver(session);
  // Benzin ERP: a row configured for Wayne DART (Real-Tech / Bluesky) talks the
  // protocol in this process over a plain RS-485 adapter. The choice is the
  // row's explicit `protocol`, never the USB identity — RS-485 adapters come
  // with any VID/PID, and the port is shared by all the dispenser's nozzles.
  if (session.protocol === 'dart') {
    if (session.transportFactory) {
      throw new Error(`pump driver: ${session.comPort} is an agent-tunnelled (remote) port — DART needs a local port`);
    }
    const { DartPumpDriver } = await import('./dart/dart-pump-driver');
    let linkFactory = deps.dartLinkFactory;
    if (!linkFactory) {
      // Bench runs without a dispenser: DART_SIM=on + a port named *dartsim*.
      const sim = await import('./dart/dart-sim-line');
      if (sim.isSimDartPort(session.comPort)) linkFactory = sim.simDartLinkFactory;
    }
    return new DartPumpDriver(session, { linkFactory });
  }
  if (session.transportFactory) {
    throw new Error(
      `pump driver: ${session.comPort} is an agent-tunnelled (remote) port — not supported by this build (the protocol runs in the USB dongle)`,
    );
  }
  const linkFactory = await detectDongle(session, deps);
  if (linkFactory) return new DonglePumpDriver(session, { linkFactory });
  // The MA112 adapter. Lazy import: a station whose columns are all boards
  // never loads the in-process protocol.
  const { Uzsg1PumpActor } = await import('./uzsg1/uzsg1-actor');
  return new Uzsg1PumpActor(session);
}

/** Ports already announced as plain adapters — the line is logged once per
 *  port, not on every retry of a silent pump. */
const announcedPlainPorts = new Set<string>();

/** Resolve the port to a dongle link factory; `null` when the OS lists the
 *  port with a known plain adapter's VID/PID (the MA112). Throws the precise
 *  reason when the port cannot be identified, is an unknown device, or is a
 *  dongle that is not usable: a dongle's port must open, and the dongle must
 *  answer HELLO with a compatible protocol and the native-session capability. */
async function detectDongle(session: PumpSession, deps: PumpDriverFactoryDeps): Promise<DongleLinkFactory | null> {
  const log = deps.log ?? defaultLog;
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  let ports: PortIdentity[];
  try {
    ports = await (deps.listPorts ?? listSerialPorts)();
  } catch (e) {
    throw new Error(`${session.comPort}: port enumeration failed (${msg(e)})`);
  }
  const port = ports.find((p) => p.path.toUpperCase() === session.comPort.toUpperCase());
  if (!port) throw new Error(`${session.comPort} is not in the OS port list`);
  const hit = DONGLE_USB_IDS.find(
    (id) => eqHex(id.vendorId, port.vendorId) && eqHex(id.productId, port.productId),
  );
  if (!hit) {
    const usb = `USB ${port.vendorId ?? '?'}:${port.productId ?? '?'}`;
    const plain = PLAIN_ADAPTER_USB_IDS.find(
      (id) => eqHex(id.vendorId, port.vendorId) && eqHex(id.productId, port.productId),
    );
    if (!plain) throw new Error(`${session.comPort} (${usb}) is neither a UZSG board nor an MA112 adapter`);
    const key = session.comPort.toUpperCase();
    if (!announcedPlainPorts.has(key)) {
      announcedPlainPorts.add(key);
      log.log(`${session.comPort} (${usb}): MA112 adapter — using the in-process UZSG-1 driver`);
    }
    return null;
  }

  const linkFactory = deps.dongleLinkFactory ?? ((o) => new SerialDongleLink(o));
  const link = linkFactory({ path: session.comPort, baudRate: session.baudRate, onClose: () => undefined });
  try {
    await link.open();
  } catch (e) {
    throw new Error(`${session.comPort} could not be opened (${msg(e)})`);
  }
  try {
    let info;
    try {
      info = await helloOnce(link);
    } catch (e) {
      // A dongle with transparent-only firmware (0.01b) never answers HELLO.
      throw new Error(
        `${session.comPort}: UZSG dongle VID/PID but no protocol HELLO (${msg(e)}) — firmware without the pump protocol?`,
      );
    }
    if (!infoCompatible(info)) {
      throw new Error(
        `${session.comPort}: UZSG dongle ${info.uid} answers protocol v${info.protoVer >>> 8}.${info.protoVer & 0xff} ` +
          `caps 0x${info.caps.toString(16)} — not compatible with this host`,
      );
    }
    log.log(
      `${session.comPort}: UZSG dongle ${info.uid} fw ${fwVersionText(info.fwVer)} ` +
        `(protocol v${info.protoVer >>> 8}.${info.protoVer & 0xff}) — using the dongle adapter`,
    );
    return linkFactory;
  } finally {
    await link.close().catch(() => undefined);
  }
}

function eqHex(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.replace(/^0x/i, '').toLowerCase() === b.replace(/^0x/i, '').toLowerCase();
}

async function listSerialPorts(): Promise<PortIdentity[]> {
  const { SerialPort } = await import('serialport'); // optional dep in dev (Linux/Mac CI)
  const list = await SerialPort.list();
  return list.map((p) => ({ path: p.path, vendorId: p.vendorId, productId: p.productId, serialNumber: p.serialNumber }));
}
