import { Injectable, NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response, NextFunction } from 'express';
import { runWithTenant } from './tenant-context';
import { subdomainSlug } from './tenant-resolver';
import { TenantConnectionService } from './tenant-connection.service';
import { TenantRegistryService } from './tenant-registry.service';

/**
 * Binds the request's tenant database into the ALS context for the whole request
 * lifecycle, BEFORE the auth guards (so the JWT user lookup hits the right DB).
 *
 * Multi-tenant mode: the subdomain → slug is validated against the central
 * `azs_erp_admin.tenants` registry. An unknown/inactive subdomain is rejected with
 * 404 WITHOUT opening any tenant DB — random subdomains can't probe or reach
 * data. A known tenant's pool is then warmed so downstream `repoSync` is cached.
 *
 * Single-DB mode (MULTI_TENANT=false): the subdomain is ignored; every request
 * uses DB_DATABASE — identical to the pre-multi-tenant deployment.
 */
@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(
    private readonly conn: TenantConnectionService,
    private readonly registry: TenantRegistryService,
    private readonly config: ConfigService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction) {
    // Edge SYNC is a machine API authenticated by the STATION TOKEN, with the
    // tenant carried in the `x-tenant-code` header (StationTokenGuard) — NOT the
    // subdomain. In multi-tenant (cloud) mode, skip subdomain resolution so these
    // can hit a SINGLE host (e.g. sync.azs-erp.uz) instead of a per-tenant
    // subdomain; the guard + handlers establish their own tenant context via
    // runWithTenant(principal.tenantDb). Still works unchanged on
    // {tenant}.azs-erp.uz (subdomain and header resolve the same tenant).
    if (this.conn.multiTenant && req.originalUrl.startsWith('/api/sync')) return next();

    let db: string;
    let gen: string | undefined;

    if (this.conn.multiTenant) {
      const slug = subdomainSlug(req.hostname);
      if (!slug) return this.reject(res, 404, 'tenant_not_resolved');
      let resolved: { db: string; gen: string } | null;
      try {
        // db + row identity: the generation lets the pool detect a tenant that
        // was deleted and re-created under the same slug (DB dropped) and
        // reopen its DataSource instead of serving the stale, table-less pool.
        resolved = await this.registry.resolveInfo(slug);
      } catch {
        return this.reject(res, 503, 'tenant_registry_unavailable');
      }
      if (!resolved) return this.rejectUnknownTenant(req, res);
      db = resolved.db;
      gen = resolved.gen;
    } else {
      db = this.conn.fallbackDb;
    }

    try {
      await this.conn.get(db, gen); // warm the pool (open + seed on first hit)
    } catch {
      return this.reject(res, 503, 'tenant_db_unavailable');
    }
    runWithTenant(db, () => next());
  }

  /**
   * A subdomain that looks like a tenant but isn't registered. A browser
   * navigation is 302-redirected to the main marketing site (so a mistyped /
   * deactivated tenant lands somewhere sensible instead of a dead login);
   * API/XHR requests get a plain 404 so the SPA's fetch never follows the
   * redirect. Only redirects when MAIN_SITE_URL is configured — and never for
   * the apex itself (that has no slug, so it never reaches here → no loop).
   */
  private rejectUnknownTenant(req: Request, res: Response) {
    const main = this.config.get<string>('MAIN_SITE_URL');
    const wantsHtml = (req.headers.accept || '').includes('text/html');
    if (main && wantsHtml && req.method === 'GET') {
      return res.redirect(302, main);
    }
    return this.reject(res, 404, 'unknown_tenant');
  }

  private reject(res: Response, status: number, message: string) {
    res.status(status).json({ statusCode: status, message });
  }
}
