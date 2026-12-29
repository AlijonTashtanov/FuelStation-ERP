import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';

import { DEFAULT_PAYMENT_METHODS, type DefaultPaymentMethod } from '../settings.entity';

/** Defaults served when a branch hasn't customised its quick-fill presets. */
export const DEFAULT_FAST_LITERS = [5, 10, 20, 30, 50];
export const DEFAULT_FAST_AMOUNTS = [50000, 100000, 150000, 200000, 300000];

export class SetPriceDto {
  @IsNumber() @Min(0) pricePerLiter: number;
}

export class UpdateSettingsDto {
  @IsOptional() @IsString() @Length(1, 128) companyName?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsNumber() @Min(0) pricePerLiter?: number;
  /** Wholesale weighted-average cost; usually maintained automatically by
   *  tank-delivery events. Manual override is permitted for one-off corrections
   *  (e.g. seeding the value after a bulk import). */
  @IsOptional() @IsNumber() @Min(0) avgCostPerLiter?: number;
  // `tankLiters` is deliberately NOT accepted here: the level is a ledger
  // balance with a single writer (TankService.record / SettingsService.adjustTank).
  // A direct overwrite left no tank_event trail and raced with live sales; the
  // operator sets the level via a measured `inventory` event on the Tank page.
  @IsOptional() @IsNumber() @Min(0) tankCapacityLiters?: number;
  /** LPG litres-per-kg coefficient (`liters = kg × coef`, invoice-style "1.85").
   *  Bounded to a physically plausible LPG window so a fat-fingered "185" can't
   *  silently corrupt every tonne figure (real LPG mixes are ~1.5–2.2 L/kg). */
  @IsOptional() @IsNumber() @Min(1) @Max(3) lpgLitersPerKg?: number;
  @IsOptional() @IsNumber() @Min(0) minFillLiters?: number;
  @IsOptional() @IsNumber() @Min(0) maxFillLiters?: number;
  @IsOptional() @IsIn(['uz', 'ru']) defaultLanguage?: 'uz' | 'ru';
  @IsOptional() @IsIn(['light', 'dark']) defaultTheme?: 'light' | 'dark';
  @IsOptional() @IsArray() @IsString({ each: true }) shiftSchedule?: string[];
  @IsOptional() @IsBoolean() shiftAutoRotate?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(8) dashboardColumnsPerRow?: number;
  @IsOptional() @IsBoolean() showInactiveColumns?: boolean;
  @IsOptional() @IsBoolean() sumDoseEnabled?: boolean;
  @IsOptional() @IsBoolean() shiftCounterResetOnClose?: boolean;
  /** Auto-Sbros after N minutes (0 = off) — see Settings.autoSbrosMinutes. */
  @IsOptional() @IsInt() @Min(0) @Max(60) autoSbrosMinutes?: number;
  @IsOptional() @IsBoolean() autoSbrosFull?: boolean;
  @IsOptional() @IsBoolean() autoSbrosDose?: boolean;
  /** Sum order: round a 0.01 L remainder UP, not down — see Settings.sumRoundUp. */
  @IsOptional() @IsBoolean() sumRoundUp?: boolean;
  /** Tender of a fill nobody chose one for — see Settings.defaultPaymentMethod. */
  @IsOptional() @IsIn([...DEFAULT_PAYMENT_METHODS]) defaultPaymentMethod?: DefaultPaymentMethod;
  @IsOptional() @IsArray() @ArrayMaxSize(5) @IsNumber({}, { each: true }) @Min(0, { each: true })
  fastLiters?: number[];
  @IsOptional() @IsArray() @ArrayMaxSize(5) @IsNumber({}, { each: true }) @Min(0, { each: true })
  fastAmounts?: number[];
}
