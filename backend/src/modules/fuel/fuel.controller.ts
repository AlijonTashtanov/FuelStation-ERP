import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { FuelService } from './fuel.service';
import type { PriceActor } from '../settings/settings.service';
import {
  CreateFuelTypeDto,
  CreateTankDto,
  SetFuelPriceDto,
  UpdateFuelTypeDto,
  UpdateTankDto,
} from './dto/fuel.dto';

@Controller('fuel')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class FuelController {
  constructor(private readonly svc: FuelService) {}

  // ── Fuel types ──

  /** Authenticated but NOT permission-gated: every dashboard role needs the
   *  product list + prices to operate the pumps (like GET /settings/price). */
  @Get('types')
  listTypes() {
    return this.svc.listTypes();
  }

  @Post('types')
  @RequirePermissions('fuel.write')
  createType(@Body() dto: CreateFuelTypeDto, @CurrentUser() user: PriceActor) {
    return this.svc.createType(dto, user);
  }

  @Patch('types/:id')
  @RequirePermissions('fuel.write')
  updateType(@Param('id') id: string, @Body() dto: UpdateFuelTypeDto) {
    return this.svc.updateType(id, dto);
  }

  /** Dedicated price-save: persists, audits and pushes to the dispensers. */
  @Post('types/:id/price')
  @RequirePermissions('fuel.write')
  setPrice(@Param('id') id: string, @Body() dto: SetFuelPriceDto, @CurrentUser() user: PriceActor) {
    return this.svc.setPrice(id, dto.pricePerLiter, user);
  }

  @Delete('types/:id')
  @RequirePermissions('fuel.delete')
  removeType(@Param('id') id: string) {
    return this.svc.removeType(id);
  }

  // ── Tanks ──

  @Get('tanks')
  @RequirePermissions('tank.read')
  listTanks() {
    return this.svc.listTanks();
  }

  @Post('tanks')
  @RequirePermissions('fuel.write')
  createTank(@Body() dto: CreateTankDto) {
    return this.svc.createTank(dto);
  }

  @Patch('tanks/:id')
  @RequirePermissions('fuel.write')
  updateTank(@Param('id') id: string, @Body() dto: UpdateTankDto) {
    return this.svc.updateTank(id, dto);
  }

  @Delete('tanks/:id')
  @RequirePermissions('fuel.delete')
  removeTank(@Param('id') id: string) {
    return this.svc.removeTank(id);
  }
}
