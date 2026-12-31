import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AttendanceService } from './attendance.service';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

class RecordDto {
  @IsString() userId: string;
  @IsIn(['check_in', 'check_out', 'break_start', 'break_end'])
  kind: 'check_in' | 'check_out' | 'break_start' | 'break_end';
  @IsOptional() @IsString() @MaxLength(255) note?: string;
}

@Controller('attendance')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AttendanceController {
  constructor(private readonly svc: AttendanceService) {}

@Get()
@RequirePermissions('attendance.read')
list(
  @Query('userId') userId?: string,
  @Query('shiftId') shiftId?: string,
  @Query('from') from?: string,
  @Query('to') to?: string,
  @Query('page') page?: string,
  @Query('limit') limit?: string,
) {
  return this.svc.list({
    userId, shiftId,
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
    page: page ? Number(page) : 1,
    limit: limit ? Number(limit) : 50,
  });
}

  @Get('last/:userId')
  @RequirePermissions('attendance.read')
  last(@Param('userId') userId: string) {
    return this.svc.lastFor(userId);
  }

  @Get('active')
  @RequirePermissions('attendance.read')
  active() {
    return this.svc.activelyCheckedIn();
  }

  @Post('record')
  @RequirePermissions('attendance.write')
  record(@Body() dto: RecordDto, @CurrentUser() actor: { id: string; isSuperAdmin: boolean }) {
    return this.svc.record({
      ...dto,
      recordedById: actor.id,
      actorIsSuperAdmin: actor.isSuperAdmin,
    });
  }

  @Get('report/monthly')
  @RequirePermissions('attendance.read')
  report(@Query('year') year: string, @Query('month') month: string) {
    return this.svc.monthlyReport(Number(year), Number(month));
  }
}
