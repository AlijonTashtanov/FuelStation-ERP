import { AsyncLocalStorage } from 'async_hooks';

/**
 * Per-request active tenant database. Seeded by TenantMiddleware from the
 * request host (subdomain → `{slug}_azs_erp`). Read by TenantDb to resolve the
 * right DataSource, so every query in a request hits that tenant's DB and one
 * tenant can never read another tenant's data.
 *
 * Mirrors the per-request fillial context (see fillials/fillial-context.ts):
 * tenant is the OUTER boundary (which database), fillial is the INNER one
 * (which branch within that database). The two stack — a request runs inside a
 * tenant scope, and within it a fillial scope.
 */
const als = new AsyncLocalStorage<{ db: string }>();

/** Run `fn` with the given tenant database bound to the current async context.
 *  Used by TenantMiddleware (per request) and by background work that has no
 *  request — cron sweeps, serial-driver events — to pick the DB explicitly. */
export function runWithTenant<T>(db: string, fn: () => T): T {
  return als.run({ db }, fn);
}

/** The active tenant database for the current context, or null when running
 *  outside any tenant scope (very early boot, or un-wrapped background work).
 *  TenantDb throws on null rather than silently touching the wrong DB. */
export function currentTenantDb(): string | null {
  return als.getStore()?.db ?? null;
}
