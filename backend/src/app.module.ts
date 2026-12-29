import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './common/config/env.validation';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { CsrfGuard } from './common/guards/csrf.guard';
import { FillialContextInterceptor } from './common/interceptors/fillial-context.interceptor';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';

import { TenantModule } from './common/tenant/tenant.module';
import { TenantMiddleware } from './common/tenant/tenant.middleware';
import { ErrorReportModule } from './common/error-report/error-report.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { RolesModule } from './modules/roles/roles.module';
import { PermissionsModule } from './modules/permissions/permissions.module';
import { ColumnsModule } from './modules/columns/columns.module';
import { ShiftsModule } from './modules/shifts/shifts.module';
import { SalesModule } from './modules/sales/sales.module';
import { TankModule } from './modules/tank/tank.module';
import { FuelModule } from './modules/fuel/fuel.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { ClientsModule } from './modules/clients/clients.module';
import { RefuelsModule } from './modules/refuels/refuels.module';
import { ContractsModule } from './modules/contracts/contracts.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { RequestsModule } from './modules/requests/requests.module';
import { StatisticsModule } from './modules/statistics/statistics.module';
import { SettingsModule } from './modules/settings/settings.module';
import { FillialsModule } from './modules/fillials/fillials.module';
import { AuditModule } from './modules/audit/audit.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { BootstrapModule } from './modules/bootstrap/bootstrap.module';
import { SyncModule } from './modules/sync/sync.module';
import { SystemModule } from './modules/system/system.module';
import { LicenseModule } from './modules/license/license.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env', validate: validateEnv }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      { ttl: 60_000, limit: 120 }, // 120 req / min / IP global
    ]),
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', '..', 'frontend', 'dist'),
      exclude: ['/api/(.*)'],
    }),

    TenantModule,
    ErrorReportModule,
    AuditModule,
    AuthModule,
    UsersModule,
    RolesModule,
    PermissionsModule,
    ColumnsModule,
    ShiftsModule,
    SalesModule,
    TankModule,
    FuelModule,
    AttendanceModule,
    ClientsModule,
    RefuelsModule,
    ContractsModule,
    ExpensesModule,
    RequestsModule,
    StatisticsModule,
    SettingsModule,
    FillialsModule,
    RealtimeModule,
    BootstrapModule,
    SyncModule,
    SystemModule,
    LicenseModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_INTERCEPTOR, useClass: FillialContextInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // Bind the tenant DB (resolved from the host subdomain) into the request's
    // ALS context before the auth guards run. Additive for now: until repos are
    // migrated to TenantDb, queries still use the default connection, so this
    // changes nothing for the current single-DB demo deployment.
    consumer.apply(TenantMiddleware).forRoutes('*');
  }
}
