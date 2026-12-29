import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ShiftsService } from './shifts.service';
import { Shift } from './shift.entity';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import { StationPolicyService } from '../station-policy/station-policy.service';
import { IsString, MaxLength, MinLength } from 'class-validator';

class AddCommentDto {
  @IsString() @MinLength(1) @MaxLength(2000) body: string;
}

class HandoverDto {
  @IsString() @MinLength(1) @MaxLength(64) userId: string;
}

@Controller('shifts')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ShiftsController {
  /**
   * `Shift.total*` is a snapshot frozen at close, so a CEO-excluded sale cannot
   * drop out of it by itself. The subtraction therefore happens HERE, on the way
   * out — never inside ShiftsService: `close()` re-reads the row via `get()` and
   * `save()`s it back, so an adjusted value reaching that path would overwrite
   * the stored original and the CEO's true figure would be lost for good.
   */
  constructor(
    private readonly svc: ShiftsService,
    private readonly exclusions: SaleExclusionsService,
    private readonly policy: StationPolicyService,
  ) {}

  /** Owner history window: a CLOSED shift that started before the floor reads
   *  as absent (404) on the id-addressed reads too, so the list's floor can't be
   *  sidestepped by id. Never an open/closing one (the floor is capped at the
   *  live shift's start) and never a write path — a close must always succeed. */
  private async assertVisible(s: Shift | null): Promise<void> {
    if (!s || s.status !== 'closed') return;
    const floor = await this.policy.historyFloor();
    if (floor && s.openedAt < floor) throw new NotFoundException();
  }

  @Get()
  @RequirePermissions('shifts.read')
  async list(
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    const r = await this.svc.list({
      status,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      page: Number(page),
      limit: Number(limit),
    });
    return { ...r, items: await this.exclusions.adjustShiftTotals(r.items) };
  }

  @Get('current')
  @RequirePermissions('shifts.read')
  async current() {
    const id = await this.svc.getCurrentOpenShiftId();
    return id ? this.exclusions.adjustShift(await this.svc.get(id)) : null;
  }

  /** Operator-role users in the active branch — populates the handover picker.
   *  Declared before `:id` so "operators" isn't captured as a shift id. */
  @Get('operators')
  @RequirePermissions('shifts.write')
  operators() {
    return this.svc.listOperators();
  }

  @Post('open')
  @RequirePermissions('shifts.write')
  open(@CurrentUser('id') me: string) {
    return this.svc.open(me);
  }

  @Get(':id')
  @RequirePermissions('shifts.read')
  async byId(@Param('id') id: string) {
    const s = await this.svc.get(id);
    await this.assertVisible(s);
    return this.exclusions.adjustShift(s);
  }

  @Get(':id/comments')
  @RequirePermissions('shifts.read')
  async comments(@Param('id') id: string) {
    await this.assertVisible(await this.svc.get(id));
    return this.svc.comments(id);
  }

  @Post(':id/comments')
  @RequirePermissions('shifts.write')
  addComment(@Param('id') id: string, @CurrentUser('id') me: string, @Body() dto: AddCommentDto) {
    return this.svc.addComment(id, me, dto.body);
  }

  @Get(':id/close-precheck')
  @RequirePermissions('shifts.read')
  precheck(@Param('id') id: string) {
    return this.svc.closePrecheck(id);
  }

  /** Shift-level reconciliation preview (902 dispensed vs Sales) for the close
   *  modal — shows the diff that will be auto-inserted on close. */
  @Get(':id/reconcile-preview')
  @RequirePermissions('shifts.read')
  async reconcilePreview(@Param('id') id: string) {
    await this.assertVisible(await this.svc.get(id));
    return this.svc.reconcilePreview(id);
  }

  @Post(':id/close')
  @RequirePermissions('shifts.write')
  close(@Param('id') id: string, @CurrentUser('id') me: string) {
    return this.svc.close(id, me);
  }

  /** Hand the open shift over to another operator WITHOUT closing it. Called by
   *  the client BEFORE /auth/switch-operator, while still holding shifts.write. */
  @Post(':id/handover')
  @RequirePermissions('shifts.write')
  handover(@Param('id') id: string, @Body() dto: HandoverDto) {
    return this.svc.handover(id, dto.userId);
  }
}
