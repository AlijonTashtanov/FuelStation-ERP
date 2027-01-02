import { IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import type { PaymentLine } from '../../sales/sale.entity';
import type { ButtonMode } from '../pump';

/** One tender line of a split payment — a real CLASS, not the PaymentLine
 *  interface. The global ValidationPipe runs with `transform: true`, and for a
 *  property typed `PaymentLine[]` the only reflected type is bare Array — so
 *  class-transformer turned every `{method, amount}` line into an Array
 *  instance whose values live as NON-INDEX props. Runtime reads still worked
 *  (the sale recorded the split fine), but JSON-serializing the staged fill
 *  yielded `[[],[]]` — the modal's reopen seed received method-less lines and
 *  the operator's split silently vanished from the form («bo'lib to'lash
 *  yo'qolib qoldi», 2026-08-01). @Type pins the element class so lines survive
 *  the pipe as plain, serializable, validated objects. */
export class PaymentLineDto {
  @IsIn(['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer']) method: PaymentLine['method'];
  /** 0 is legal: a full-fill split's second line is sent as 0 and re-anchored
   *  to the actual amount at completion (reanchorSplitToTotal). */
  @IsNumber() @Min(0) amount: number;
}

export class CreateColumnDto {
  @IsInt() @Min(1) @Max(99) number: number;
  @IsString() @Length(1, 64) name: string;
  @IsString() @Matches(/^(COM\d{1,3}|SIM\d{1,3}|\/dev\/[A-Za-z0-9_-]+)?$/i, { message: 'comPort must be COM1..COM255, SIM1..SIM255, /dev/tty* path, or empty' }) comPort: string;
  @IsOptional() @IsInt() baudRate?: number;
  @IsOptional() @IsInt() @Min(1) @Max(247) deviceAddress?: number;
  @IsOptional() @IsBoolean() active?: boolean;
  /** 'dart' = Wayne DART (Real-Tech / Bluesky); null = by the port's USB identity. */
  @IsOptional() @IsIn(['dart']) protocol?: 'dart' | null;
  /** DART: may the pump be used without an ERP order (see FuelColumn.terminalFill). */
  @IsOptional() @IsBoolean() terminalFill?: boolean;
  // Benzin ERP: the nozzle's dispenser grouping, product and tank.
  @IsOptional() @IsInt() @Min(1) @Max(99) dispenserNumber?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(16) nozzleNumber?: number | null;
  @IsOptional() @IsString() fuelTypeId?: string | null;
  @IsOptional() @IsString() tankId?: string | null;
  /** Pult 902 (lifetime L) captured by the setup "test connection" — persisted
   *  as the wire-gap / per-shift baseline. `lastLifetimeCounterAt` is stamped
   *  server-side when this is provided. */
  @IsOptional() @IsNumber() @Min(0) lastLifetimeCounterL?: number;
  // Device identity (manual, from the board sticker / service menu).
  @IsOptional() @IsString() @Length(0, 64) serialNumber?: string;
  @IsOptional() @IsString() @Length(0, 32) firmwareVersion?: string;
  @IsOptional() @IsString() @Length(0, 64) manufacturer?: string;
  @IsOptional() @IsString() @Length(0, 64) model?: string;
  @IsOptional() @IsString() @Length(0, 64) deviceSealNo?: string;
}

export class UpdateColumnDto {
  @IsOptional() @IsString() @Length(1, 64) name?: string;
  @IsOptional() @IsString() @Matches(/^(COM\d{1,3}|SIM\d{1,3}|\/dev\/[A-Za-z0-9_-]+)?$/i) comPort?: string;
  @IsOptional() @IsInt() baudRate?: number;
  @IsOptional() @IsInt() @Min(1) @Max(247) deviceAddress?: number;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() deactivationReason?: string;
  @IsOptional() @IsIn(['dart']) protocol?: 'dart' | null;
  /** DART: may the pump be used without an ERP order (see FuelColumn.terminalFill). */
  @IsOptional() @IsBoolean() terminalFill?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(99) dispenserNumber?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(16) nozzleNumber?: number | null;
  @IsOptional() @IsString() fuelTypeId?: string | null;
  @IsOptional() @IsString() tankId?: string | null;
  /** With a new address / port: it is a DIFFERENT physical nozzle, with its own 902
   *  (false / absent = the same nozzle, its address was changed). */
  @IsOptional() @IsBoolean() otherNozzle?: boolean;
  /** See CreateColumnDto.lastLifetimeCounterL. */
  @IsOptional() @IsNumber() @Min(0) lastLifetimeCounterL?: number;
  @IsOptional() @IsString() @Length(0, 64) serialNumber?: string;
  @IsOptional() @IsString() @Length(0, 32) firmwareVersion?: string;
  @IsOptional() @IsString() @Length(0, 64) manufacturer?: string;
  @IsOptional() @IsString() @Length(0, 64) model?: string;
  @IsOptional() @IsString() @Length(0, 64) deviceSealNo?: string;
}

export class StartFillingDto {
  /** litersTarget OR amountTarget, not both */
  @IsOptional() amountTarget?: number;
  @IsOptional() litersTarget?: number;
  /** Protocol v1.3: with amountTarget — arm the order as a SUM dose on the pump when
   *  the station enabled it and the column can (see ColumnsBusService.startFilling). */
  @IsOptional() @IsBoolean() sumDose?: boolean;
  /** optional shift / operator override */
  @IsOptional() @IsString() shiftId?: string;
  @IsOptional() @IsString() clientId?: string;
  @IsOptional() @IsString() vehiclePlate?: string;
  @IsOptional() @IsString() paymentMethod?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
  /** Optional split-payment breakdown; normalized/summed server-side. */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PaymentLineDto)
  payments?: PaymentLineDto[];
}

/** Optional last-moment overrides applied to the pending fill at Sbros — lets
 *  the operator switch payment (e.g. card → debt) or attach a client/plate
 *  right before the sale is recorded. */
export class SbrosDto {
  @IsOptional() @IsString() paymentMethod?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
  @IsOptional() @IsString() clientId?: string;
  @IsOptional() @IsString() vehiclePlate?: string;
  /** Optional split-payment breakdown (non-corporate). Lines validated/normalized
   *  server-side in SalesService; must sum to the fill total. */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PaymentLineDto)
  payments?: PaymentLineDto[];
}

/** Columns page «111 / 222 / 333» — the column's local-button mode. */
export class ButtonModeDto {
  @IsIn(['enable', 'disable', 'block']) mode: ButtonMode;
}
