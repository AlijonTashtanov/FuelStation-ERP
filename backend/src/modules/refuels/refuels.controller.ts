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
import { RefuelsService } from './refuels.service';
import { IsIn, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';

class CreateRefuelDto {
  @IsString() clientId: string;
  @IsString() @MaxLength(32) vehiclePlate: string;
  @IsOptional() @IsNumber() @Min(0) liters?: number;
  @IsOptional() @IsNumber() @Min(0) amount?: number;
  @IsOptional() @IsNumber() pricePerLiter?: number;
  /** Benzin ERP: the tank the fuel is taken from — required once the station
   *  has tanks (its fuel type gives the product and the price). */
  @IsOptional() @IsString() tankId?: string;
  @IsIn(['paid', 'debt']) paymentStatus: 'paid' | 'debt';
  /** Settlement tender when the refuel is recorded as 'paid'. Ignored for 'debt'. */
  @IsOptional() @IsIn(['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer'])
  method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
  @IsOptional() @IsString() note?: string;
}

class MarkPaidDto {
  @IsOptional() @IsIn(['cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer'])
  method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
}

@Controller('refuels')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class RefuelsController {
  constructor(private readonly svc: RefuelsService) {}

  @Get()
  @RequirePermissions('refuels.read')
  list(
    @Query('clientId') clientId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.svc.list({
      clientId, status,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Get('totals')
  @RequirePermissions('refuels.read')
  totals(
    @Query('clientId') clientId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: string,
  ) {
    return this.svc.totals({
      clientId, status,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    });
  }

  /** Tanks a manual refuel can draw from, with product + price — the entry
   *  form's picker. Own route so it needs only refuels.read (not tank.read). */
  @Get('tanks')
  @RequirePermissions('refuels.read')
  tanks() {
    return this.svc.tankOptions();
  }

  @Post()
  @RequirePermissions('refuels.write')
  create(@Body() dto: CreateRefuelDto, @CurrentUser('id') me: string) {
    return this.svc.create(dto, me);
  }

  @Post(':id/mark-paid')
  @RequirePermissions('refuels.write')
  markPaid(@Param('id') id: string, @Body() dto: MarkPaidDto, @CurrentUser('id') me: string) {
    return this.svc.markPaid(id, me, dto?.method);
  }

  @Get('plates/:clientId')
@RequirePermissions('refuels.read')
plates(@Param('clientId') clientId: string) {
  console.log('Fetching plates for client', clientId); // Debug log
  return this.svc.platesForClient(clientId);
}
}
