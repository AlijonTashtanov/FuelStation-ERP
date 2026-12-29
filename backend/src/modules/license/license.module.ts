import { Module } from '@nestjs/common';
import { LicenseService } from './license.service';
import { LicenseRefreshService } from './license-refresh.service';
import { LicenseController } from './license.controller';

/**
 * License enforcement (Faza C). Provides LicenseService — the lease verifier +
 * fill gate. Role-gated at runtime by LICENSE_ENFORCE (default off → inert).
 * The lease bookkeeping lives on TerminalState (materialized by the entity
 * glob), so no forFeature wiring is needed.
 */
@Module({
  controllers: [LicenseController],
  providers: [LicenseService, LicenseRefreshService],
  exports: [LicenseService],
})
export class LicenseModule {}
