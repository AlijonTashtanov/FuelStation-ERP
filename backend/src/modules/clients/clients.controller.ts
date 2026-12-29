import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ClientsService } from './clients.service';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import {
  CreateClientDto,
  CreatePaymentDto,
  CreateVehicleDto,
  UpdateClientDto,
  UpdateVehicleDto,
} from './dto/client.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';

@Controller('clients')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ClientsController {
  /**
   * Corporate balances are DENORMALIZED (`corporate_clients.total*`), maintained
   * by `ClientsService.recomputeBalances`, so a CEO-excluded sale cannot drop out
   * of them on its own. The subtraction therefore happens HERE, on the way out —
   * never inside the service: `get()`/`list()` feed internal writers, and an
   * adjusted balance reaching `recomputeBalances`/`save()` would overwrite the
   * stored original. `statistics()` is display-only, so it self-adjusts.
   */
  constructor(
    private readonly svc: ClientsService,
    private readonly exclusions: SaleExclusionsService,
  ) {}

  @Get()
  @RequirePermissions('clients.read')
  async list(@Query() page: PaginationDto) {
    const r = await this.svc.list(page);
    return { ...r, items: await this.exclusions.adjustClientBalances(r.items) };
  }

  @Get('statistics')
  @RequirePermissions('clients.read')
  stats() {
    return this.svc.statistics();
  }

  @Get(':id')
  @RequirePermissions('clients.read')
  async get(@Param('id') id: string) {
    const c = await this.svc.get(id);
    if (!c) return c;
    const [adjusted] = await this.exclusions.adjustClientBalances([c]);
    // Litre turnover rides along for the detail page's stat card — computed on
    // demand, never stored (see ClientsService.totalLiters).
    return { ...adjusted, totalLiters: await this.svc.totalLiters(id) };
  }

  @Post()
  @RequirePermissions('clients.write')
  create(@Body() dto: CreateClientDto) {
    return this.svc.create(dto);
  }

  @Patch(':id')
  @RequirePermissions('clients.write')
  update(@Param('id') id: string, @Body() dto: UpdateClientDto) {
    return this.svc.update(id, dto);
  }

  @Delete(':id')
  @RequirePermissions('clients.delete')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }

  // vehicles
  @Get(':id/vehicles')
  @RequirePermissions('clients.read')
  vehicles(@Param('id') id: string) {
    return this.svc.vehicles(id);
  }
  @Post(':id/vehicles')
  @RequirePermissions('clients.write')
  addVehicle(@Param('id') id: string, @Body() dto: CreateVehicleDto) {
    return this.svc.addVehicle(id, dto);
  }
  @Patch('vehicles/:vid')
  @RequirePermissions('clients.write')
  updateVehicle(@Param('vid') vid: string, @Body() dto: UpdateVehicleDto) {
    return this.svc.updateVehicle(vid, dto);
  }
  @Delete('vehicles/:vid')
  @RequirePermissions('clients.write')
  removeVehicle(@Param('vid') vid: string) {
    return this.svc.removeVehicle(vid);
  }

  // payments
  @Get(':id/payments')
  @RequirePermissions('clients.read')
  payments(@Param('id') id: string) {
    return this.svc.payments(id);
  }
  @Post(':id/payments')
  @RequirePermissions('clients.write')
  addPayment(
    @Param('id') id: string,
    @Body() dto: CreatePaymentDto,
    @CurrentUser('id') me: string,
  ) {
    return this.svc.addPayment(id, dto, me);
  }
}
