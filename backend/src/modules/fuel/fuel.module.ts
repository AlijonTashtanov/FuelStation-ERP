import { forwardRef, Module } from '@nestjs/common';
import { FuelService } from './fuel.service';
import { FuelController } from './fuel.controller';
import { SettingsModule } from '../settings/settings.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ColumnsModule } from '../columns/columns.module';

@Module({
  imports: [SettingsModule, RealtimeModule, forwardRef(() => ColumnsModule)],
  providers: [FuelService],
  controllers: [FuelController],
  exports: [FuelService],
})
export class FuelModule {}
