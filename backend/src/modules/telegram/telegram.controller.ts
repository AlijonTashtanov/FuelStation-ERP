import { Controller, Get } from '@nestjs/common';
import { TelegramService } from './telegram.service';

@Controller('telegram')
export class TelegramController {
  constructor(private readonly telegram: TelegramService) {}

  /** Support contact URL for the sidebar "Murojaat qilish" link. Available to any
   *  authenticated user (no special permission). Resolves the admin-configured
   *  support bot, falling back to the built-in default when unconfigured. */
  @Get('support-contact')
  async supportContact() {
    return { url: await this.telegram.supportContactUrl() };
  }
}
