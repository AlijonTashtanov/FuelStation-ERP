/**
 * Pump driver — public exports.
 *
 * The bus obtains its driver ONLY through `createPumpDriver()`: the board
 * proxy for an STM32 board (the pump protocol runs inside the board firmware),
 * the in-process UZSG-1 driver for a plain serial adapter (the factory MA112),
 * or the in-memory simulator for demo tenants.
 */
export { createPumpDriver, DONGLE_USB_IDS } from './pump-driver.factory';
export type { PumpDriverFactoryDeps, PortIdentity } from './pump-driver.factory';
export type { IPumpDriver, PumpSession } from './pump-driver.interface';
export type {
  ButtonMode,
  ButtonModeResult,
  CloseShiftResult,
  CompletionReason,
  CountersResult,
  LiveState,
  OperatorDose,
  OpResult,
  PumpCompleted,
  PumpDriverEvents,
  PumpTick,
  RegisterDumpResult,
  SbrosResult,
  SetPriceResult,
  TestResult,
} from './pump-events';
export type { ITransport, TransportFactory, TransportOptions } from './transport/transport';
