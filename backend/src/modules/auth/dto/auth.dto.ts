import { IsString, Length, Matches } from 'class-validator';

export class VerifyOtpDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'invalid_otp_format' })
  code: string;
}

export class LoginDto {
  @IsString()
  @Length(3, 64)
  username: string;

  @IsString()
  @Length(6, 128)
  password: string;
}

export class SwitchOperatorDto {
  @IsString()
  @Length(1, 64)
  userId: string;
}
