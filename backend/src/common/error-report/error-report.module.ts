import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ErrorReportService } from './error-report.service';
import { ErrorReportInterceptor } from './error-report.interceptor';

/**
 * Wires the Telegram error reporter: the service (reads admin-managed config from
 * the central DB) plus a global interceptor that reports uncaught 5xx request
 * errors. Global so `app.get(ErrorReportService)` works in main.ts for the
 * process-level handlers. Depends on TenantRegistryService (TenantModule, global).
 */
@Global()
@Module({
  providers: [ErrorReportService, { provide: APP_INTERCEPTOR, useClass: ErrorReportInterceptor }],
  exports: [ErrorReportService],
})
export class ErrorReportModule {}
