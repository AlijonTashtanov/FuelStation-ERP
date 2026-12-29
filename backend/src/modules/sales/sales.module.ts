import { forwardRef, Module } from '@nestjs/common';
import { SalesService } from './sales.service';
import { SalesController } from './sales.controller';
import { ShiftsModule } from '../shifts/shifts.module';
import { SettingsModule } from '../settings/settings.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ClientsModule } from '../clients/clients.module';
import { RefuelsModule } from '../refuels/refuels.module';
import { SaleExclusionsModule } from '../sale-exclusions/sale-exclusions.module';
import { StationPolicyModule } from '../station-policy/station-policy.module';
import { FuelModule } from '../fuel/fuel.module';

@Module({
  imports: [
    forwardRef(() => ShiftsModule),
    SettingsModule,
    RealtimeModule,
    ClientsModule,
    // forwardRef in case RefuelsModule ever needs to import SalesModule back
    // (it does not today, but the linkage is bidirectional in spirit).
    forwardRef(() => RefuelsModule),
    SaleExclusionsModule,
    StationPolicyModule,
    forwardRef(() => FuelModule),
  ],
  providers: [SalesService],
  controllers: [SalesController],
  exports: [SalesService],
})
export class SalesModule {}
