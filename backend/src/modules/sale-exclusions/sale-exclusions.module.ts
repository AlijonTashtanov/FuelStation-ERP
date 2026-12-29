import { Module } from '@nestjs/common';
import { SaleExclusionsService } from './sale-exclusions.service';

/**
 * Provides the {@link SaleExclusionsService} seam. `TenantDb` comes from the
 * `@Global` TenantModule, so this module only wires the service. Import it
 * wherever an ACCOUNTING read of sales happens (SalesModule, StatisticsModule,
 * ShiftsModule) — never in a physical/reconcile path.
 */
@Module({
  providers: [SaleExclusionsService],
  exports: [SaleExclusionsService],
})
export class SaleExclusionsModule {}
