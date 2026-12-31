import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { TankService } from './tank.service';
import { IsIn, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

class TankRecordDto {
  @IsIn(['delivery', 'manual_adjust', 'inventory']) type: 'delivery' | 'manual_adjust' | 'inventory';
  /** Benzin ERP: which tank (tanks.id). Omitted → the legacy single tank. */
  @IsOptional() @IsString() tankId?: string;
  @IsNumber() liters: number;
  /** Stock-take: the MEASURED absolute level (L). Only honoured for
   *  type 'inventory' — the service derives `liters` as measured − current at
   *  write time, so a stale page snapshot can't skew the delta. */
  @IsOptional() @IsNumber() @Min(0) measuredLiters?: number;
  @IsOptional() @IsNumber() costAmount?: number;
  @IsOptional() @IsString() @MaxLength(128) supplier?: string;
  @IsOptional() @IsString() @MaxLength(64) documentNumber?: string;
  @IsOptional() @IsString() note?: string;
}

class TankCorrectDto {
  @IsString() @MinLength(1) reason: string;
  @IsOptional() @IsNumber() correctLiters?: number;
}

@Controller('tank')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class TankController {
  constructor(private readonly svc: TankService) {}

  @Get()
  @RequirePermissions('tank.read')
  snapshot() {
    return this.svc.snapshot();
  }

  @Get('events')
  @RequirePermissions('tank.read')
  events(
    @Query('page') page = '1',
    @Query('limit') limit = '50',
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('tankId') tankId?: string,
  ) {
    return this.svc.list({
      tankId: tankId || undefined,
      page: Number(page),
      limit: Number(limit),
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    });
  }

  @Post('events')
  @RequirePermissions('tank.write')
  add(@Body() dto: TankRecordDto, @CurrentUser('id') me: string) {
    return this.svc.record({ ...dto, authorId: me });
  }

  /** Correct a mistaken event by posting a reversing entry (storno) — never an
   *  in-place edit/delete, so the balance self-adjusts and history stays intact. */
  @Post('events/:id/correct')
  @RequirePermissions('tank.write')
  correct(
    @Param('id') id: string,
    @Body() dto: TankCorrectDto,
    @CurrentUser('id') me: string,
  ) {
    return this.svc.correct({
      originalId: id,
      reason: dto.reason,
      correctLiters: dto.correctLiters,
      authorId: me,
    });
  }
}
