import { ArrayUnique, IsArray, IsBoolean, IsIn, IsOptional, IsString, Length } from 'class-validator';

export class CreateRoleDto {
  @IsString()
  @Length(2, 64)
  name: string;

  @IsOptional()
  @IsIn(['admin', 'operator', 'user', 'custom'])
  systemRole?: 'admin' | 'operator' | 'user' | 'custom';

  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  permissions: string[];

  @IsOptional()
  @IsString()
  description?: string;

  /** Sales scope: true → current-shift-only, false → all sales. */
  @IsOptional()
  @IsBoolean()
  salesScopeShift?: boolean;
}

export class UpdateRoleDto {
  @IsOptional() @IsString() @Length(2, 64) name?: string;
  @IsOptional() @IsArray() @ArrayUnique() @IsString({ each: true }) permissions?: string[];
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() salesScopeShift?: boolean;
}
