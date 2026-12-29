import { Module } from '@nestjs/common';
import { StationPolicyService } from './station-policy.service';
import { StatisticsHiddenGuard } from './station-policy.guard';

/**
 * Provides the {@link StationPolicyService} seam (+ the guard built on it).
 * `TenantDb` comes from the `@Global` TenantModule, so this module only wires
 * the service. Import it wherever the station applies an owner rule: the
 * history list services (SalesModule, ShiftsModule, StatisticsModule) and
 * SettingsModule (the `/settings/layout` display rules). There is deliberately
 * no controller — the panel is the only author.
 */
@Module({
  providers: [StationPolicyService, StatisticsHiddenGuard],
  exports: [StationPolicyService, StatisticsHiddenGuard],
})
export class StationPolicyModule {}
