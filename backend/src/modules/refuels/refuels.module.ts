import { forwardRef, Module } from '@nestjs/common';
import { RefuelsService } from './refuels.service';
import { RefuelsController } from './refuels.controller';
import { ClientsModule } from '../clients/clients.module';
import { UsersModule } from '../users/users.module';
import { SettingsModule } from '../settings/settings.module';
import { SaleExclusionsModule } from '../sale-exclusions/sale-exclusions.module';
import { FuelModule } from '../fuel/fuel.module';

@Module({
  imports: [ClientsModule, UsersModule, SettingsModule, SaleExclusionsModule, forwardRef(() => FuelModule)],
  providers: [RefuelsService],
  controllers: [RefuelsController],
  exports: [RefuelsService],
})
export class RefuelsModule {}
