import { Body, Controller, Get, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SettingsService, PriceActor } from './settings.service';
import {
  DEFAULT_FAST_AMOUNTS,
  DEFAULT_FAST_LITERS,
  SetPriceDto,
  UpdateSettingsDto,
} from './dto/settings.dto';
import { StationPolicyService, fmtLocal } from '../station-policy/station-policy.service';

@Controller('settings')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class SettingsController {
  constructor(
    private readonly svc: SettingsService,
    private readonly policy: StationPolicyService,
  ) {}

  @Get()
  @RequirePermissions('settings.read')
  get() {
    return this.svc.get();
  }

  /** Just the current per-liter price. Authenticated but NOT permission-gated:
   *  every role (operator, zapravshik, …) needs the displayed price to do
   *  their job, and the price by itself is not sensitive — unlike the full
   *  settings blob which carries tank limits, etc. */
  @Get('price')
  async price() {
    const s = await this.svc.get();
    return { pricePerLiter: Number(s.pricePerLiter) };
  }

  /** Dashboard layout density (pump cards per row) + quick-fill presets.
   *  Authenticated but NOT permission-gated: every dashboard user (incl.
   *  operators without settings.read) needs these to render the grid and the
   *  fill dialog, and none of it is sensitive (like the price endpoint above). */
  @Get('layout')
  async layout() {
    const [s, policy] = await Promise.all([this.svc.get(), this.policy.get()]);
    return {
      dashboardColumnsPerRow: Number(s.dashboardColumnsPerRow) || 4,
      // Dashboard grid visibility toggle — every dashboard role reads it here
      // (like columnsPerRow), never permission-gated. null/undefined → true
      // (show), preserving the pre-setting behaviour for un-migrated rows.
      showInactiveColumns: s.showInactiveColumns !== false,
      fastLiters: (s.fastLiters ?? DEFAULT_FAST_LITERS).map(Number),
      fastAmounts: (s.fastAmounts ?? DEFAULT_FAST_AMOUNTS).map(Number),
      // Fill-dialog limits — operational (the operator needs them to fill within
      // range), NOT the sensitive tank capacity/level. Exposed here so the fill
      // modal validates even for operators WITHOUT tank.read (the full /tank blob
      // is permission-gated, so min/max wouldn't reach the dialog otherwise).
      minFillLiters: Number(s.minFillLiters) || 0,
      maxFillLiters: Number(s.maxFillLiters) || 0,
      // Owner (CEO panel) station rules — display rules every role needs, so
      // they ride on this permission-free endpoint like showInactiveColumns.
      // Defaults (false / null) without a policy and on the cloud. The floor is
      // the canonical local "YYYY-MM-DD HH:mm:ss" the DateRangePicker speaks.
      hide902: policy.hide902,
      hideStatistics: policy.hideStatistics,
      historyFrom: policy.historyFloor ? fmtLocal(policy.historyFloor) : null,
      // «Summa doza» (pump protocol v1.3) — the fill dialog needs it to decide how
      // to send a sum order; null/undefined on an un-migrated row → off.
      sumDoseEnabled: s.sumDoseEnabled === true,
      // Sum order rounds a 0.01 L remainder UP (Settings.sumRoundUp) — the fill
      // dialog applies it; null/undefined on an un-migrated row → off.
      sumRoundUp: s.sumRoundUp === true,
      // Preselected tender of the fill dialog.
      defaultPaymentMethod: s.defaultPaymentMethod || 'card',
    };
  }

  @Patch()
  @RequirePermissions('settings.write')
  update(@Body() dto: UpdateSettingsDto, @CurrentUser() user: PriceActor) {
    return this.svc.update(dto, user);
  }

  /** Dedicated price-save: persists the price and pushes it to the pump over
   *  serial, returning the per-column hardware result. */
  @Post('price')
  @RequirePermissions('settings.write')
  setPrice(@Body() dto: SetPriceDto, @CurrentUser() user: PriceActor) {
    return this.svc.updatePrice(dto.pricePerLiter, user);
  }

  /** Price-change audit trail (newest first) for the active branch. */
  @Get('price-history')
  @RequirePermissions('settings.read')
  priceHistory(@Query('page') page = '1', @Query('limit') limit = '50') {
    return this.svc.priceHistory({ page: Number(page), limit: Number(limit) });
  }
}
