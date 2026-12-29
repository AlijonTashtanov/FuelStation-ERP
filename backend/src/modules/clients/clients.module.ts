import { Module } from '@nestjs/common';
import { ClientsService } from './clients.service';
import { ClientsController } from './clients.controller';
import { ClientPendingApplyService } from './client-pending-apply.service';
import { UsersModule } from '../users/users.module';
import { SaleExclusionsModule } from '../sale-exclusions/sale-exclusions.module';

@Module({
  imports: [UsersModule, SaleExclusionsModule],
  providers: [ClientsService, ClientPendingApplyService],
  controllers: [ClientsController],
  exports: [ClientsService],
})
export class ClientsModule {}
