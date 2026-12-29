import { Module } from '@nestjs/common';
import { StatisticsService } from './statistics.service';
import { StatisticsController } from './statistics.controller';
import { ExportService } from './export.service';
import { SettingsModule } from '../settings/settings.module';
import { SaleExclusionsModule } from '../sale-exclusions/sale-exclusions.module';
import { StationPolicyModule } from '../station-policy/station-policy.module';

@Module({
  imports: [SettingsModule, SaleExclusionsModule, StationPolicyModule],
  providers: [StatisticsService, ExportService],
  controllers: [StatisticsController],
  exports: [StatisticsService, ExportService],
})
export class StatisticsModule {}
