import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, MaxLength, Min } from 'class-validator';

// The limits are the columns' own. SQLite here does not hold to them, but the cloud's
// MySQL does: it refuses the row, and a refused row is never sent again.

export class CreateClientDto {
  @IsString() @Length(2, 255) name: string;
  @IsOptional() @IsString() @MaxLength(16) inn?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(128) contactPerson?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class UpdateClientDto {
  @IsOptional() @IsString() @Length(2, 255) name?: string;
  @IsOptional() @IsString() @MaxLength(16) inn?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(128) contactPerson?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class CreateVehicleDto {
  @IsString() @MaxLength(32) plate: string;
  @IsOptional() @IsString() @MaxLength(64) model?: string;
  @IsOptional() @IsString() @MaxLength(64) driverName?: string;
}
export class UpdateVehicleDto {
  @IsOptional() @IsString() @Length(1, 32) plate?: string;
  @IsOptional() @IsString() @MaxLength(64) model?: string;
  @IsOptional() @IsString() @MaxLength(64) driverName?: string;
}
export class CreatePaymentDto {
  @IsNumber() @Min(0.01) amount: number;
  @IsOptional() @IsIn(['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer'])
  method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
  @IsOptional() @IsString() note?: string;
}
