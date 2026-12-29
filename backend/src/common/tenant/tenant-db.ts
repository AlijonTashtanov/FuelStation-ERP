import { Injectable } from '@nestjs/common';
import { DataSource, EntityTarget, ObjectLiteral, Repository } from 'typeorm';
import { TenantConnectionService } from './tenant-connection.service';
import { currentTenantDb } from './tenant-context';

/**
 * The tenant-aware repository accessor. Replaces `@InjectRepository(X)` in
 * services: instead of a repository bound to a single connection at boot, expose
 * a getter `private get repo() { return this.db.repoSync(X); }` and every
 * existing `this.repo.find(...)` call site keeps working — it now resolves the
 * CURRENT context's tenant DataSource and returns that DB's repository.
 *
 * Context resolution:
 *  - inside a request  → tenant set by TenantMiddleware (subdomain)
 *  - background work    → tenant set explicitly via runWithTenant()
 *  - no context, single-DB mode → falls back to DB_DATABASE (so serial/cron
 *    keep working during the migration)
 *  - no context, multi-tenant mode → throws (a leak must fail loudly, never
 *    silently write to the wrong tenant)
 *
 * Everything stays singleton (no request-scoped DI): `repoSync` is a cached Map
 * lookup, warmed by the middleware, so there is no per-request init cost.
 */
@Injectable()
export class TenantDb {
  constructor(private readonly conn: TenantConnectionService) {}

  /** Whether multi-tenant mode is on (MULTI_TENANT=true). Boot/cron/serial code
   *  checks this to skip the single-DB global path and defer to per-tenant work. */
  get multiTenant(): boolean {
    return this.conn.multiTenant;
  }

  /** The default DB (DB_DATABASE) — the tenant key used in single-DB mode. */
  get fallbackDb(): string {
    return this.conn.fallbackDb;
  }

  /** The resolved DB name for the current context — same rules as repoSync.
   *  Used by the serial bus to key per-(tenant,column) state. */
  currentDbName(): string {
    return this.currentDb();
  }

  /** The DB name for the current context (see class doc for the rules). */
  private currentDb(): string {
    const db = currentTenantDb();
    if (db) return db;
    if (this.conn.multiTenant) {
      throw new Error(
        'No tenant in context — a DB query ran outside a tenant scope. Wrap ' +
          'background work (cron, serial-driver events) in runWithTenant(db, ...).',
      );
    }
    return this.conn.fallbackDb;
  }

  /** Synchronous repository for the current context — the drop-in for
   *  `@InjectRepository(X)`. The DataSource is already open (middleware warmed
   *  it, or onModuleInit pre-opened the default), so this is a cached lookup. */
  repoSync<T extends ObjectLiteral>(entity: EntityTarget<T>): Repository<T> {
    return this.conn.getSync(this.currentDb()).getRepository(entity);
  }

  /** Synchronous DataSource for the current context — for query builders that
   *  use the connection directly, transactions, or `.manager`. */
  dataSourceSync(): DataSource {
    return this.conn.getSync(this.currentDb());
  }

  /** Async variants — guarantee the connection is initialized. Use when calling
   *  from a context the middleware may not have warmed. */
  async repo<T extends ObjectLiteral>(entity: EntityTarget<T>): Promise<Repository<T>> {
    return (await this.dataSource()).getRepository(entity);
  }

  async dataSource(): Promise<DataSource> {
    return this.conn.get(this.currentDb());
  }
}
