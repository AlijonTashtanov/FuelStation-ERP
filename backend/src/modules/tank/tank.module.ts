import { forwardRef, Module } from '@nestjs/common';
import { FuelModule } from '../fuel/fuel.module';
import { TankService } from './tank.service';
import { TankPendingApplyService } from './tank-pending-apply.service';
import { TankController } from './tank.controller';
import { SettingsModule } from '../settings/settings.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [SettingsModule, RealtimeModule, UsersModule, forwardRef(() => FuelModule)],
  providers: [TankService, TankPendingApplyService],
  controllers: [TankController],
  exports: [TankService],
})
export class TankModule {}
