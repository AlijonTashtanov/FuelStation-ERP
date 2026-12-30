/**
 * Pump driver — public exports.
 *
 * The bus obtains its driver ONLY through `createPumpDriver()`: the Wayne DART
 * driver for a row whose protocol is 'dart', or the in-memory simulator for
 * demo tenants.
 */
export { createPumpDriver } from './pump-driver.factory';
export type { PumpDriverFactoryDeps } from './pump-driver.factory';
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
