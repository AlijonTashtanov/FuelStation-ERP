import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ActingUser, UsersService } from './users.service';
import { TelegramService } from '../telegram/telegram.service';
import {
  ChangePasswordDto,
  CreateUserDto,
  ResetPasswordDto,
  UpdateUserDto,
} from './dto/user.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';

@Controller('users')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class UsersController {
  constructor(
    private readonly svc: UsersService,
    private readonly telegram: TelegramService,
  ) {}

  @Get()
  @RequirePermissions('users.read')
  list(@Query() page: PaginationDto) {
    return this.svc.list(page);
  }

  /** Telegram-2FA link state for the whole list: which user ids are linked, plus
   *  whether the feature is active (so the column hides when it isn't). Declared
   *  before `:id` so the static path isn't shadowed by the param route. */
  @Get('telegram/linked')
  @RequirePermissions('users.read')
  telegramLinked() {
    return this.telegram.listLinked(this.telegram.slug());
  }

  @Get(':id')
  @RequirePermissions('users.read')
  async byId(@Param('id') id: string) {
    const u = await this.svc.findById(id);
    return u ? this.svc.sanitize(u) : null;
  }

  @Post()
  @RequirePermissions('users.write')
  create(@Body() dto: CreateUserDto, @CurrentUser() actor: ActingUser) {
    return this.svc.create(dto, actor);
  }

  @Patch(':id')
  @RequirePermissions('users.write')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
    @CurrentUser() actor: ActingUser,
  ) {
    return this.svc.update(id, dto, actor);
  }

  @Delete(':id')
  @RequirePermissions('users.delete')
  remove(@Param('id') id: string, @CurrentUser('id') me: string) {
    return this.svc.remove(id, me);
  }

  @Post('me/password')
  changeOwn(@CurrentUser('id') me: string, @Body() dto: ChangePasswordDto) {
    return this.svc.changeOwnPassword(me, dto);
  }

  @Post(':id/reset-password')
  @RequirePermissions('users.write')
  reset(@Param('id') id: string, @Body() dto: ResetPasswordDto) {
    return this.svc.resetPassword(id, dto);
  }

  /** Telegram 2FA link state for the user-detail panel: whether the central bot
   *  is configured, whether this user is linked, and a fresh deep link (QR). */
  @Get(':id/telegram')
  @RequirePermissions('users.write')
  telegramState(@Param('id') id: string) {
    return this.telegram.linkState(this.telegram.slug(), id);
  }

  /** Disconnect the user's Telegram (turns their login 2FA off). */
  @Delete(':id/telegram')
  @RequirePermissions('users.write')
  async telegramUnlink(@Param('id') id: string) {
    const slug = this.telegram.slug();
    if (slug) await this.telegram.unlink(slug, id);
    return { ok: true };
  }
}
