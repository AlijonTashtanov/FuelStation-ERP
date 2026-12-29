import { IsBoolean, IsOptional, IsString, Length } from 'class-validator';

export class CreateFillialDto {
  @IsString() @Length(2, 128) name: string;
  @IsOptional() @IsString() @Length(1, 32) code?: string;
  @IsOptional() @IsString() inn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class UpdateFillialDto {
  @IsOptional() @IsString() @Length(2, 128) name?: string;
  @IsOptional() @IsString() @Length(1, 32) code?: string;
  @IsOptional() @IsString() inn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
