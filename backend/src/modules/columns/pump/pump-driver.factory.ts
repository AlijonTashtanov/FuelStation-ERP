/**
 * The ONE place an IPumpDriver implementation is chosen and constructed.
 *
 * Two adapters:
 *   - SimulatedPumpDriver — `session.simulated` is set (a SIMULATED_TENANTS
 *     demo tenant): an in-memory virtual pump. No port, no protocol.
 *   - DartPumpDriver      — the row's `protocol` is 'dart' (Wayne DART over a
 *     plain RS-485 adapter: Real-Tech / Bluesky dispensers).
 *
 * Any other row fails CLOSED with a readable reason and nothing is written to
 * its port — the bus logs it as "not connected" and retries on its sweep. The
 * LPG edition's devices (the STM32 boards, the MA112 adapter) are not driven by
 * this build.
 */
import type { IPumpDriver, PumpSession } from './pump-driver.interface';
import { SimulatedPumpDriver } from './sim/simulated-pump-driver';
import type { DartLinkFactory } from './dart/dart-bus';

/** Injectable dependencies (tests pass fakes; production uses the defaults). */
export interface PumpDriverFactoryDeps {
  /** DART: the raw byte link (tests pass an in-memory pipe to a fake pump). */
  dartLinkFactory?: DartLinkFactory;
}

/** USB identities of the LPG edition's devices — its STM32 boards and the MA112
 *  adapter (azs-erp's own factory lists them). On a monoblock that runs both apps
 *  those ports are the LPG app's: this build neither offers nor opens them. */
const LPG_DEVICE_USB_IDS = [
  { vendorId: '0483', productId: '5740' },
  { vendorId: '0e6a', productId: '0122' },
];
const sameHex = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isLpgDevicePort = (p: { vendorId?: string; productId?: string }): boolean =>
  LPG_DEVICE_USB_IDS.some((id) => sameHex(p.vendorId, id.vendorId) && sameHex(p.productId, id.productId));

export async function createPumpDriver(session: PumpSession, deps: PumpDriverFactoryDeps = {}): Promise<IPumpDriver> {
  if (session.simulated) return new SimulatedPumpDriver(session);
  // Benzin ERP: a row configured for Wayne DART (Real-Tech / Bluesky) talks the
  // protocol in this process over a plain RS-485 adapter. The choice is the
  // row's explicit `protocol`, never the USB identity — RS-485 adapters come
  // with any VID/PID, and the port is shared by all the dispenser's nozzles.
  if (session.protocol === 'dart') {
    const { DartPumpDriver } = await import('./dart/dart-pump-driver');
    let linkFactory = deps.dartLinkFactory;
    if (!linkFactory) {
      // Bench runs without a dispenser: DART_SIM=on + a port named *dartsim*.
      const sim = await import('./dart/dart-sim-line');
      if (sim.isSimDartPort(session.comPort)) linkFactory = sim.simDartLinkFactory;
    }
    return new DartPumpDriver(session, { linkFactory });
  }
  throw new Error(`${session.comPort}: this column has no pump protocol set — only Wayne DART is supported`);
}
