import { forwardRef, Module } from '@nestjs/common';
import { SettingsService } from './settings.service';
import { SettingsController } from './settings.controller';
import { ColumnsModule } from '../columns/columns.module';
import { FillialsModule } from '../fillials/fillials.module';
import { StationPolicyModule } from '../station-policy/station-policy.module';

@Module({
  imports: [
    forwardRef(() => ColumnsModule),
    FillialsModule,
    StationPolicyModule,
  ],
  providers: [SettingsService],
  controllers: [SettingsController],
  exports: [SettingsService],
})
export class SettingsModule {}
