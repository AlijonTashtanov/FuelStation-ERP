import { Global, Module } from '@nestjs/common';
import { TenantConnectionService } from './tenant-connection.service';
import { TenantRegistryService } from './tenant-registry.service';
import { TenantDb } from './tenant-db';

/**
 * Provides the tenant connection pool, the central tenant registry, and the
 * repository accessor process-wide. `@Global` so any module can inject TenantDb
 * without importing this module.
 */
@Global()
@Module({
  providers: [TenantConnectionService, TenantRegistryService, TenantDb],
  exports: [TenantConnectionService, TenantRegistryService, TenantDb],
})
export class TenantModule {}
