/**
 * Map a request host to its tenant database name.
 *
 *   demo.azs-erp.uz   → demo_azs_erp
 *   ten1.azs-erp.uz   → ten1_azs_erp
 *   localhost / 127.0.0.1 / bare IP / reserved label → `fallbackDb`
 *
 * The first DNS label is the tenant slug. Hosts without a meaningful tenant
 * subdomain (localhost, an IP literal, reserved names) fall back to the
 * configured default DB so local dev and direct-IP access keep working.
 * Non-alphanumeric slugs also fall back rather than building a bogus DB name.
 *
 * NOTE: this only COMPUTES the name. Validating that the tenant actually exists
 * (a registry / azs_erp_admin lookup) is layered on when multi-tenant is switched
 * on; until then an unknown subdomain simply yields a name that fails to connect.
 */
const RESERVED = new Set(['localhost', 'www', 'api', 'ceo', 'admin', 'central', 'azs']);

export function resolveTenantDb(host: string | undefined, fallbackDb: string): string {
  if (!host) return fallbackDb;
  const label = host.split(':')[0].split('.')[0].toLowerCase().trim();
  if (!label) return fallbackDb;
  if (RESERVED.has(label)) return fallbackDb;
  if (/^\d+$/.test(label)) return fallbackDb; // IP literal (e.g. 203.0.113.10 → "203")
  if (!/^[a-z0-9-]+$/.test(label)) return fallbackDb; // slug may contain hyphens
  return `${label}_azs_erp`;
}

/**
 * The tenant slug from a host, or null when there is no valid tenant subdomain
 * (localhost, IP literal, reserved name, or non-alphanumeric). Multi-tenant mode
 * feeds this to the registry to validate the tenant before opening any DB.
 */
export function subdomainSlug(host: string | undefined): string | null {
  if (!host) return null;
  const label = host.split(':')[0].split('.')[0].toLowerCase().trim();
  if (!label || RESERVED.has(label)) return null;
  if (/^\d+$/.test(label)) return null;
  if (!/^[a-z0-9-]+$/.test(label)) return null; // slug may contain hyphens
  return label;
}
