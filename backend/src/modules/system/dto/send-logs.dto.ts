import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** Body for POST /system/send-logs — how many days of daily logs to bundle. */
export class SendLogsDto {
  /** Days back to include, counting today: 1..7. Default 1 (today only). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(7)
  days = 1;
}
