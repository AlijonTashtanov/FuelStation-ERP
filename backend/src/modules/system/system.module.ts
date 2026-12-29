import { Module } from '@nestjs/common';
import { SystemController } from './system.controller';
import { LogShipService } from './log-ship.service';

/** Edge self-info + OTA controls + log-shipping for the Settings page. */
@Module({
  controllers: [SystemController],
  providers: [LogShipService],
})
export class SystemModule {}
