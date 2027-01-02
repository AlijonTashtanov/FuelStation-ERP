import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';

export type FuelColumnStatus = 'idle' | 'filling' | 'paused' | 'error';

@Entity('fuel_columns')
// Column number is unique PER FILLIAL (each branch numbers its own pumps), so
// branch A's #1 doesn't block branch B's #1. Matches ColumnsService.create()'s
// per-fillial duplicate check. fillialId is nullable; MySQL treats NULLs as
// distinct, so legacy null-fillial rows are unaffected.
@Index('uq_column_fillial_number', ['fillialId', 'number'], { unique: true })
@Index('idx_column_active', ['active'])
export class FuelColumn extends BaseEntity {
  @Column({ type: 'int' })
  number: number;

  @Column({ type: 'varchar', length: 64 })
  name: string;

  // ─────────────────────────────────────────────────────────────────────────
  // Benzin ERP: one row = one NOZZLE (pistolet)
  // ─────────────────────────────────────────────────────────────────────────
  // A petrol dispenser carries several nozzles, each selling one product from
  // one tank and each with its own lifetime totalizer. Modelling the nozzle as
  // the row keeps every per-row mechanism of this codebase valid unchanged
  // (the lifetime-counter chain, wire-gap reconcile, per-shift counters, sale
  // attribution). `number` stays the station-wide unique № the operator sees.

  /** Physical dispenser (kolonka) this nozzle belongs to — the dashboard groups
   *  nozzle cards by it. NULL = ungrouped (shown on its own). */
  @Column({ type: 'int', nullable: true })
  dispenserNumber: number | null;

  /** Nozzle (pistolet) number within the dispenser, as the pump protocol
   *  addresses it. NULL on a single-hose device. */
  @Column({ type: 'int', nullable: true })
  nozzleNumber: number | null;

  /** Product this nozzle sells (fuel_types.id). NULL = not configured: the
   *  nozzle prices from the legacy Settings price (see FuelService). */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fuelTypeId: string | null;

  /** Tank this nozzle draws from (tanks.id). NULL = the legacy Settings tank. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  tankId: string | null;

  /** Pump protocol of this row. NULL = decided by the port's USB identity (an
   *  STM32 board / the MA112 adapter — the LPG edition's devices). 'dart' =
   *  Wayne DART over a plain RS-485 adapter (Real-Tech / Bluesky LT-B Pro):
   *  the row's `deviceAddress` is then the DART pump number 1..32, and several
   *  active rows may share one `comPort` (one RS-485 line, many nozzles). */
  @Column({ type: 'varchar', length: 16, nullable: true })
  protocol: 'dart' | null;

  /** «Terminaldan quyishga ruxsat» (DART rows only). false = the pump is released
   *  by an ERP order alone: a nozzle lifted without one gets no fuel, and the
   *  dashboard card says an order is needed. The pump's keys themselves stay live. */
  @Column({ type: 'boolean', default: true })
  terminalFill: boolean;

  /** Windows COM port: COM1..COM255 */
  @Column({ type: 'varchar', length: 16 })
  comPort: string;

  @Column({ type: 'int', default: 9600 })
  baudRate: number;

  /** UZSG-1 pump address on the bus (TRK, "01" default) */
  @Column({ type: 'int', default: 1 })
  deviceAddress: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @Column({ type: 'varchar', length: 255, nullable: true })
  deactivationReason: string | null;

  @Column({ type: 'boolean', default: false })
  connected: boolean;

  @Column({ type: 'varchar', length: 16, default: 'idle' })
  status: FuelColumnStatus;

  @Column({ type: 'datetime', nullable: true })
  lastSeenAt: Date | null;

  /** Live values mirrored for fast reads */
  @Column({ type: 'decimal', precision: 12, scale: 3, default: 0 })
  liveLiters: number;

  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  liveAmount: number;

  /** Last wire lifetime counter reading (alternate lifetime register) in liters. Used as the
   *  baseline for: (a) per-shift virtual reset, (b) wire-gap reconciliation
   *  when the backend reconnects after downtime — any monotonic delta from
   *  this snapshot becomes a recovered Sale(reason='wire_gap'). */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  lastLifetimeCounterL: number | null;

  @Column({ type: 'datetime', nullable: true })
  lastLifetimeCounterAt: Date | null;

  // ─────────────────────────────────────────────────────────────────────────
  // Device identity & anti-tamper (board-swap detection)
  // ─────────────────────────────────────────────────────────────────────────
  // The UZSG-01 wire protocol exposes NO serial-number command, so identity is
  // entered manually from the board's sticker. Swap detection relies instead on
  // the 902 lifetime counter being monotonic + a physical tamper seal.

  /** Control-board serial number, from the physical sticker (manual). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  serialNumber: string | null;

  /** Firmware version, from the pult service menu (manual). */
  @Column({ type: 'varchar', length: 32, nullable: true })
  firmwareVersion: string | null;

  /** USB dongle identity as its HELLO reports it (serial = the USB iSerialNumber,
   *  firmware "0.03"): refreshed on every successful open, kept as last-known while
   *  offline. Distinct from serialNumber/firmwareVersion above (the PUMP board). */
  @Column({ type: 'varchar', length: 16, nullable: true })
  dongleSerial: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  dongleFirmware: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  manufacturer: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  model: string | null;

  @Column({ type: 'datetime', nullable: true })
  installedAt: Date | null;

  /** Tamper-evident seal number on the board enclosure (manual). When the seal
   *  is broken/replaced the operator must re-confirm at shift open. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  deviceSealNo: string | null;

  /** Highest 902 (lifetime) value EVER observed for this column. The counter is
   *  monotonic on genuine hardware, so a reading BELOW this is a strong board-
   *  swap signal — independent of `lastLifetimeCounterL` (which is the rolling
   *  sales-reconcile baseline and is re-floored every Sbros). */
  @Column({ type: 'decimal', precision: 14, scale: 3, nullable: true })
  lastLifetimeSeen: number | null;

  @Column({ type: 'datetime', nullable: true })
  lastLifetimeSeenAt: Date | null;

  /** The row was pointed at ANOTHER nozzle: its sales up to this id were counted by the
   *  old nozzle's 902, so none of them may anchor the counter chain. null = never. */
  @Column({ type: 'bigint', nullable: true })
  counterFromSaleId: string | null;
}
