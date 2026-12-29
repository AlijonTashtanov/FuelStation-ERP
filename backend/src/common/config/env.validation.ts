import { Logger } from '@nestjs/common';

/**
 * Boot-time environment validation, wired into ConfigModule.forRoot({ validate }).
 *
 * The single most dangerous misconfiguration this project can ship is running
 * with the placeholder JWT secrets from `.env.example`
 * (`change-me-access-secret`). Those values are public in the repo, so anyone
 * could forge a super-admin token. There was previously NO guard against this.
 *
 * Policy:
 *  - A missing JWT secret is fatal in every environment (tokens can't be signed).
 *  - A weak/default/short secret (or access===refresh) is FATAL in production and
 *    a loud warning in development (so local dev with throwaway secrets still
 *    boots, but a real deploy refuses to start insecure).
 *  - Additional production-only hardening (cookie Secure, non-default bootstrap
 *    password) is enforced when NODE_ENV=production.
 */
const log = new Logger('EnvValidation');

const MIN_SECRET_LEN = 32;
const DEFAULT_SECRET_RE = /change[-_]?me|^secret$|changeme|placeholder|__.*__/i;

function secretProblems(name: string, value: string | undefined): string[] {
  const out: string[] = [];
  if (!value) {
    out.push(`${name} is not set`);
    return out;
  }
  if (value.length < MIN_SECRET_LEN) out.push(`${name} is too short (< ${MIN_SECRET_LEN} chars)`);
  if (DEFAULT_SECRET_RE.test(value)) out.push(`${name} looks like a default/placeholder value`);
  return out;
}

export function validateEnv(config: Record<string, any>): Record<string, any> {
  const isProd = String(config.NODE_ENV).toLowerCase() === 'production';

  const access = config.JWT_ACCESS_SECRET as string | undefined;
  const refresh = config.JWT_REFRESH_SECRET as string | undefined;

  const fatal: string[] = [];
  const weak: string[] = [];

  // Missing secrets are always fatal — nothing can sign/verify tokens.
  if (!access) fatal.push('JWT_ACCESS_SECRET is not set');
  if (!refresh) fatal.push('JWT_REFRESH_SECRET is not set');

  // Weakness is fatal in prod, a warning in dev.
  weak.push(...secretProblems('JWT_ACCESS_SECRET', access).filter((m) => !m.includes('not set')));
  weak.push(...secretProblems('JWT_REFRESH_SECRET', refresh).filter((m) => !m.includes('not set')));
  if (access && refresh && access === refresh) {
    weak.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ');
  }

  if (isProd) {
    if (config.COOKIE_SECURE !== 'true') {
      weak.push('COOKIE_SECURE must be "true" in production (cookies sent over HTTPS only)');
    }
    const bootPw = config.BOOTSTRAP_ADMIN_PASSWORD as string | undefined;
    if (!bootPw || /admin@12345|__.*__/i.test(bootPw)) {
      weak.push('BOOTSTRAP_ADMIN_PASSWORD must be set to a strong, non-default value in production');
    }
  }

  // --- Sync role coherence (hybrid-offline edge/cloud) --------------------
  // SYNC_ROLE selects how this process participates in edge↔cloud sync.
  //   edge  → monoblock: single-DB + must know where/how to push.
  //   cloud → central:   multi-tenant sync target.
  //   off   → legacy single-DB, no sync (default).
  // A mismatched role vs MULTI_TENANT silently breaks sync, so fail fast.
  const syncRole = String(config.SYNC_ROLE ?? 'off').toLowerCase();
  const multiTenant = String(config.MULTI_TENANT ?? '').toLowerCase() === 'true';
  if (syncRole === 'edge') {
    if (!config.SYNC_CLOUD_URL) fatal.push('SYNC_ROLE=edge requires SYNC_CLOUD_URL');
    if (!config.STATION_TOKEN) fatal.push('SYNC_ROLE=edge requires STATION_TOKEN');
    if (multiTenant) fatal.push('SYNC_ROLE=edge requires MULTI_TENANT=false (edge is single-DB)');
  } else if (syncRole === 'cloud') {
    if (!multiTenant) fatal.push('SYNC_ROLE=cloud requires MULTI_TENANT=true');
  } else if (syncRole !== 'off') {
    fatal.push(`SYNC_ROLE must be one of edge|cloud|off (got "${config.SYNC_ROLE}")`);
  }

  // --- License enforcement (Faza C DRM-lease) -----------------------------
  // LICENSE_ENFORCE=on makes pump fills require a valid cloud-signed lease; it
  // needs the admin's ed25519 PUBLIC key to verify. Off (default) → inert.
  const licenseEnforce = ['on', 'true', '1'].includes(String(config.LICENSE_ENFORCE ?? '').toLowerCase());
  if (licenseEnforce && !config.LICENSE_PUBLIC_KEY) {
    fatal.push('LICENSE_ENFORCE is on but LICENSE_PUBLIC_KEY is not set (cannot verify leases)');
  }
  const encryptModule = ['on', 'true', '1'].includes(String(config.LICENSE_ENCRYPT_MODULE ?? '').toLowerCase());
  if (encryptModule && !config.LICENSE_MODULE_ENC_PATH) {
    fatal.push('LICENSE_ENCRYPT_MODULE is on but LICENSE_MODULE_ENC_PATH is not set');
  }

  // --- Edge at-rest encryption (SQLCipher) --------------------------------
  // DB_DRIVER=sqlcipher encrypts the local edge DB with a key derived from
  // CONFIG_ENC_KEY. Missing/weak → the code falls back to a PUBLIC dev key,
  // which silently voids at-rest encryption. Warn in dev, FATAL in prod (via the
  // weak→fatal promotion below).
  const dbDriver = String(config.DB_DRIVER ?? 'mysql').toLowerCase();
  if (dbDriver === 'sqlcipher') {
    const cek = config.CONFIG_ENC_KEY as string | undefined;
    if (!cek || /azs-edge-dev|change[-_]?me|placeholder/i.test(cek)) {
      // Missing / the PUBLIC dev key is ALWAYS fatal (edge boxes rarely set
      // NODE_ENV=production, so a warn would let it slip through): the code would
      // otherwise fall back to the in-source dev key — silently voiding at-rest
      // encryption AND, against an existing DB keyed with the real secret,
      // producing SQLITE_NOTADB → a destructive self-heal wipe.
      fatal.push(
        'DB_DRIVER=sqlcipher requires CONFIG_ENC_KEY to be a real per-station key (it is missing or the dev default)',
      );
    } else if (cek.length < MIN_SECRET_LEN) {
      weak.push('CONFIG_ENC_KEY is too short (< 32 chars) to safely encrypt the edge DB');
    }
  }

  // --- Edge secret/key hardening (#2 DPAPI at-rest, #3 hw-bound DB key) -----
  // Both default off → byte-identical to current behaviour. Wrong value is a
  // config typo that would silently disable the hardening, so surface it.
  for (const f of ['EDGE_PROTECT_SECRET', 'EDGE_BIND_DB_HW']) {
    const v = String(config[f] ?? 'off').toLowerCase();
    if (!['on', 'off'].includes(v)) weak.push(`${f} must be "on" or "off" (got "${config[f]}")`);
  }

  if (isProd) fatal.push(...weak);

  if (fatal.length) {
    throw new Error(
      `Insecure/invalid configuration — refusing to start:\n  - ${fatal.join('\n  - ')}\n` +
        `Generate strong secrets, e.g.  openssl rand -base64 48`,
    );
  }
  if (weak.length) {
    log.warn(
      `Insecure configuration detected (allowed in development, FATAL in production):\n  - ${weak.join(
        '\n  - ',
      )}`,
    );
  }

  return config;
}
