import { forwardRef, Module } from '@nestjs/common';
import { ShiftsService } from './shifts.service';
import { ShiftsController } from './shifts.controller';
import { SettingsModule } from '../settings/settings.module';
import { ColumnsModule } from '../columns/columns.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { UsersModule } from '../users/users.module';
import { SaleExclusionsModule } from '../sale-exclusions/sale-exclusions.module';
import { StationPolicyModule } from '../station-policy/station-policy.module';
import { FuelModule } from '../fuel/fuel.module';

@Module({
  imports: [
    SettingsModule,
    forwardRef(() => ColumnsModule),
    RealtimeModule,
    UsersModule,
    SaleExclusionsModule,
    StationPolicyModule,
    forwardRef(() => FuelModule),
  ],
  providers: [ShiftsService],
  controllers: [ShiftsController],
  exports: [ShiftsService],
})
export class ShiftsModule {}
