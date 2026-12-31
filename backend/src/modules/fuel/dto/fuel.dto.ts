import { IsBoolean, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';

export class CreateFuelTypeDto {
  @IsString() @Length(1, 16) code: string;
  @IsString() @Length(1, 64) name: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'color must be #rrggbb' }) color?: string;
  @IsOptional() @IsNumber() @Min(0) pricePerLiter?: number;
  /** "1 kg = ? L" for this product (1–3; none → the standard one of its grade). */
  @IsOptional() @IsNumber() @Min(1) @Max(3) litersPerKg?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(999) sortOrder?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** The price is deliberately NOT here: it changes only through
 *  POST /fuel/types/:id/price (guarded, audited, pushed to the dispensers). */
export class UpdateFuelTypeDto {
  @IsOptional() @IsString() @Length(1, 16) code?: string;
  @IsOptional() @IsString() @Length(1, 64) name?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'color must be #rrggbb' }) color?: string;
  @IsOptional() @IsNumber() @Min(1) @Max(3) litersPerKg?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(999) sortOrder?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class SetFuelPriceDto {
  @IsNumber() @Min(0) pricePerLiter: number;
}

export class CreateTankDto {
  @IsInt() @Min(1) @Max(99) number: number;
  @IsString() @Length(1, 64) name: string;
  @IsOptional() @IsString() fuelTypeId?: string | null;
  @IsOptional() @IsNumber() @Min(0) capacityLiters?: number;
  @IsOptional() @IsNumber() @Min(0) minLevelLiters?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** The level (`liters`) and `avgCostPerLiter` are NOT editable here — the level
 *  moves only through tank events (delivery / stock-take / storno) and sales. */
export class UpdateTankDto {
  @IsOptional() @IsString() @Length(1, 64) name?: string;
  @IsOptional() @IsString() fuelTypeId?: string | null;
  @IsOptional() @IsNumber() @Min(0) capacityLiters?: number;
  @IsOptional() @IsNumber() @Min(0) minLevelLiters?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
