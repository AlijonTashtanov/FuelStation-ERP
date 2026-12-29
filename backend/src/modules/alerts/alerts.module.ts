import { Module } from '@nestjs/common';
import { AlertsService } from './alerts.service';

/**
 * Provides the {@link AlertsService} seam. `TenantDb` comes from the `@Global`
 * TenantModule, so this module only wires the service. Import it wherever a
 * detector needs to raise/resolve a station alert (currently ColumnsModule).
 */
@Module({
  providers: [AlertsService],
  exports: [AlertsService],
})
export class AlertsModule {}
