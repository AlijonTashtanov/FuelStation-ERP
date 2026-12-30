import { forwardRef, Module } from '@nestjs/common';
import { ColumnsService } from './columns.service';
import { ColumnsController } from './columns.controller';
import { ColumnsBusService } from './serial/columns-bus.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { SettingsModule } from '../settings/settings.module';
import { SalesModule } from '../sales/sales.module';
import { ShiftsModule } from '../shifts/shifts.module';
import { LicenseModule } from '../license/license.module';
import { AlertsModule } from '../alerts/alerts.module';
import { AutoSbrosService } from './serial/auto-sbros.service';
import { FuelModule } from '../fuel/fuel.module';

@Module({
  imports: [
    RealtimeModule,
    SettingsModule,
    forwardRef(() => SalesModule),
    forwardRef(() => ShiftsModule),
    LicenseModule,
    AlertsModule,
    forwardRef(() => FuelModule),
  ],
  providers: [ColumnsService, ColumnsBusService, AutoSbrosService],
  controllers: [ColumnsController],
  exports: [ColumnsService, ColumnsBusService],
})
export class ColumnsModule {}
