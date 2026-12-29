import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';

export class CreateClientDto {
  @IsString() @Length(2, 255) name: string;
  @IsOptional() @IsString() inn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() contactPerson?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class UpdateClientDto {
  @IsOptional() @IsString() @Length(2, 255) name?: string;
  @IsOptional() @IsString() inn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() contactPerson?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class CreateVehicleDto {
  @IsString() plate: string;
  @IsOptional() @IsString() model?: string;
  @IsOptional() @IsString() driverName?: string;
}
export class UpdateVehicleDto {
  @IsOptional() @IsString() @Length(1, 32) plate?: string;
  @IsOptional() @IsString() model?: string;
  @IsOptional() @IsString() driverName?: string;
}
export class CreatePaymentDto {
  @IsNumber() @Min(0.01) amount: number;
  @IsOptional() @IsIn(['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer'])
  method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
  @IsOptional() @IsString() note?: string;
}
