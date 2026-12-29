import { ArrayUnique, IsArray, IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

const STRONG = /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
const MIN_PASS = /^.{5,}$/;

export class CreateUserDto {
  @IsString()
  @Length(3, 64)
  @Matches(/^[a-zA-Z0-9_.-]+$/, { message: 'Invalid username characters' })
  username: string;

  @IsString()
  @Length(2, 128)
  fullName: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsString()
  @Matches(MIN_PASS, { message: 'Password must be at least 5 characters' })
  password: string;

  @IsString()
  @Length(1, 64, { message: 'roleId is required' })
  roleId: string;

  @IsString()
  @Length(1, 64, { message: 'fillialId is required' })
  fillialId: string;

  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  extraPermissions?: string[];
  @IsOptional() @IsIn(['uz', 'ru']) language?: 'uz' | 'ru';
  @IsOptional() @IsIn(['light', 'dark']) theme?: 'light' | 'dark';
}

export class UpdateUserDto {
  @IsOptional() @IsString() @Length(2, 128) fullName?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() roleId?: string;
  @IsOptional() @IsString() @Length(1, 64) fillialId?: string;
  @IsOptional() @IsIn(['active', 'disabled', 'locked']) status?: 'active' | 'disabled' | 'locked';
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  extraPermissions?: string[];
  @IsOptional() @IsIn(['uz', 'ru']) language?: 'uz' | 'ru';
  @IsOptional() @IsIn(['light', 'dark']) theme?: 'light' | 'dark';
}

export class ChangePasswordDto {
  @IsString() oldPassword: string;
  @IsString() @Matches(MIN_PASS) newPassword: string;
}

export class ResetPasswordDto {
  @IsString() @Matches(MIN_PASS) newPassword: string;
}
