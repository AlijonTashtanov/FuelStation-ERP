import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { PK_OPTS } from '../../common/config/db-type';

/**
 * Per-branch settings: one row per fillial (`fillialId`). Resolved for the
 * acting branch by SettingsService.get() (request session branch, or the
 * terminal default outside a request). Terminal-global state lives in
 * `terminal_state` (see TerminalState).
 */
export const DEFAULT_PAYMENT_METHODS = ['cash', 'card', 'click', 'payme', 'oson', 'humo'] as const;
export type DefaultPaymentMethod = (typeof DEFAULT_PAYMENT_METHODS)[number];

@Entity('settings')
@Index('uq_settings_fillial', ['fillialId'], { unique: true })
export class Settings {
  @PrimaryGeneratedColumn(PK_OPTS)
  id: string;

  /** Owning branch — one settings row per fillial. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fillialId: string | null;

  @Column({ type: 'varchar', length: 128, default: 'AZS' })
  companyName: string;

  @Column({ type: 'varchar', length: 16, default: 'UZS' })
  currency: string;

  /** so'm per liter — RETAIL price the customer pays at the pump */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  pricePerLiter: number;

  /** so'm per liter — WHOLESALE cost basis (weighted average across all
   *  deliveries currently in the tank). Updated on every tank delivery via
   *  the formula:
   *      newAvg = (currentLiters * oldAvg + deliveryCost) / (currentLiters + deliveryLiters)
   *  Used by StatisticsService.pnl() to compute COGS as
   *  `litersSold * avgCostPerLiter` — much more accurate per-period than
   *  summing raw delivery costs. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  avgCostPerLiter: number;

  /** Tank current level in liters (live) */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 0 })
  tankLiters: number;

  /** Tank capacity in liters */
  @Column({ type: 'decimal', precision: 14, scale: 3, default: 10000 })
  tankCapacityLiters: number;

  /** General litres-per-kg coefficient — the litres ↔ tonnes conversion of a tank
   *  with no product; a tank with one uses the product's (`FuelType.litersPerKg`).
   *  `liters = kg × coef`, stored in the EXACT form supplier invoices quote it
   *  ("1 kg = 1.33 L", i.e. 1/density) so the operator copies the invoice number
   *  verbatim — no mental inversion. The name is the LPG edition's, the default not.
   *  Edge-OWNED like `pricePerLiter` (each station's mix is its own) —
   *  deliberately NOT in SETTINGS_AUTHORITATIVE_FIELDS. */
  @Column({ type: 'decimal', precision: 6, scale: 4, default: 1.33 })
  lpgLitersPerKg: number;

  /** @deprecated Min fill is liters-only now (minFillLiters). Column kept to
   *  avoid a schema drop; no longer read or written. */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  minFillAmount: number;

  /** Minimum allowed fill by liters. 0 = no limit. */
  @Column({ type: 'decimal', precision: 12, scale: 3, default: 0 })
  minFillLiters: number;

  /** Maximum allowed fill by liters. 0 = no limit. */
  @Column({ type: 'decimal', precision: 12, scale: 3, default: 0 })
  maxFillLiters: number;

  @Column({ type: 'varchar', length: 8, default: 'uz' })
  defaultLanguage: 'uz' | 'ru';

  @Column({ type: 'varchar', length: 8, default: 'light' })
  defaultTheme: 'light' | 'dark';

  /** Configurable shift schedule (e.g. ['08:00','20:00']) */
  @Column({ type: 'json', nullable: true })
  shiftSchedule: string[] | null;

  /** Auto-rotate shifts at the configured times via cron */
  @Column({ type: 'boolean', default: false })
  shiftAutoRotate: boolean;

  /** Dashboard pump-card grid density: how many columns to show per row. */
  @Column({ type: 'int', unsigned: true, default: 4 })
  dashboardColumnsPerRow: number;

  /** Show INACTIVE (deactivated) columns on the operational dashboard grid.
   *  Default true preserves the existing behaviour (all columns shown); an
   *  operator can hide non-working columns from the dashboard here without
   *  affecting the Columns admin page (which always lists inactive ones so
   *  they can be managed). Display-only — never gates fills or accounting. */
  @Column({ type: 'boolean', default: true })
  showInactiveColumns: boolean;

  /** Quick-fill preset buttons (liters) shown next to the liter input in the
   *  fill dialog. Max 5; configured in Settings. */
  @Column({ type: 'json', nullable: true })
  fastLiters: number[] | null;

  /** Quick-fill preset buttons (amount, so'm) shown next to the summa input in
   *  the fill dialog. Max 5; configured in Settings. */
  @Column({ type: 'json', nullable: true })
  fastAmounts: number[] | null;

  /** «Summa doza» (pump protocol v1.3). When on, a fill ordered BY SUM in the fill
   *  dialog is armed on the pult / the TRK as a sum dose instead of the litres it
   *  buys — only on a column whose device reports the SUM_DOSE capability and whose
   *  own price equals this station's price; everywhere else the order stays a litre
   *  dose. Default OFF. Station-owned (deliberately not in
   *  SETTINGS_AUTHORITATIVE_FIELDS): it depends on the hardware at this station.
   *  It changes what the pump shows, never money — a sale books litres × price. */
  @Column({ type: 'boolean', default: false })
  sumDoseEnabled: boolean;

  /** v1.5 (the hybrid pult bridge): when the shift closes, also reset the pult's own 901 (its
   *  shift-litres counter) after the Sbros — only on a column whose device reports the
   *  SHIFT_COUNTER capability; other devices get the plain Sbros as always. Default OFF.
   *  Station-owned (not in SETTINGS_AUTHORITATIVE_FIELDS). A handover never resets it. */
  @Column({ type: 'boolean', default: false })
  shiftCounterResetOnClose: boolean;

  /** Auto-Sbros (owner decision 2026-11-05): an ERP fill left FINISHED on the tablo is
   *  saved + Sbros'd by the station after this many minutes (1..60; 0 = off), exactly as a
   *  bare «Saqlash va Sbros» would — see columns/serial/auto-sbros.service.ts. The two flags
   *  pick which orders qualify: a full-tank order (any stop — a full tank and an operator
   *  stop look the same) and a litre/sum dose (only once it reached its target; a dose
   *  stopped part-way stays resumable) — the dose flag also covers a pult dose the hybrid
   *  board reports, once reached; a pult fill without a dose never qualifies. Station-owned
   *  (not in SETTINGS_AUTHORITATIVE_FIELDS). */
  @Column({ type: 'int', default: 0 })
  autoSbrosMinutes: number;

  @Column({ type: 'boolean', default: true })
  autoSbrosFull: boolean;

  @Column({ type: 'boolean', default: true })
  autoSbrosDose: boolean;

  /** Owner decision 2026-11-20: a sum order whose sum does not divide into 0.01 L
   *  steps (100 000 ÷ 7 700 = 12.987 L) rounds the litres UP (12.99) instead of down
   *  (12.98), so the tablo never shows less than the customer paid. The sale books
   *  litres × price as always (100 023). Default OFF. The UI hides it — and never
   *  applies it — on a station with a sum-dose capable (hybrid) column, where the
   *  pump shows the sum itself. Station-owned (not in SETTINGS_AUTHORITATIVE_FIELDS). */
  @Column({ type: 'boolean', default: false })
  sumRoundUp: boolean;

  /** The tender of a fill nobody chose one for (owner, 2026-12-29): preselected in the
   *  fill dialog, and booked on a fill made at the pump itself and on recovered ('lost')
   *  litres. Never 'transfer' / 'debt' — those need a client. Station-owned (not in
   *  SETTINGS_AUTHORITATIVE_FIELDS). Changing it touches no sale already booked. */
  @Column({ type: 'varchar', length: 16, default: 'card' })
  defaultPaymentMethod: DefaultPaymentMethod;
}
