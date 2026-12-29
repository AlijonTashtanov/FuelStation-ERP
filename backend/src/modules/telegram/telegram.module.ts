import { Module } from '@nestjs/common';
import { TelegramService } from './telegram.service';
import { TelegramController } from './telegram.controller';

/**
 * Terminal-side Telegram 2FA service (central bot DM + link state). TenantRegistry
 * is provided globally (TenantModule), so this module only wires TelegramService.
 * Imported by UsersModule (link UI endpoints) and AuthModule (login OTP). The
 * controller exposes the sidebar support-contact URL to authenticated users.
 */
@Module({
  controllers: [TelegramController],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
