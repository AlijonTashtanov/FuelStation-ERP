import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/**
 * Reads the tenant directory from the central `azs_erp_admin.tenants` table (owned
 * by azs-erp-admin) and caches it. The middleware consults this to validate a
 * subdomain BEFORE opening a tenant DB — an unknown/inactive subdomain is
 * rejected (404) without ever touching a tenant database, so random subdomains
 * can't trigger connection storms or reach any data.
 *
 * Cache TTL keeps unknown-subdomain probes cheap (a cache miss does NOT hit the
 * DB). A freshly provisioned tenant becomes routable within one TTL window.
 * Only used in multi-tenant mode.
 */
@Injectable()
export class TenantRegistryService implements OnModuleDestroy {
  private readonly log = new Logger(TenantRegistryService.name);
  private ds: DataSource | null = null;
  /** slug → dbName + row identity (tenants.id) for active tenants. The id acts
   *  as a GENERATION: a tenant deleted and re-created under the same slug gets a
   *  new id, which tells TenantConnectionService its cached DataSource (opened
   *  against the DROPPED database) is stale and must be reopened. */
  private cache = new Map<string, { db: string; gen: string }>();
  private loadedAt = 0;
  private loading: Promise<void> | null = null;
  private readonly TTL = Number(process.env.TENANT_REGISTRY_TTL_MS || 30_000);

  constructor(private readonly config: ConfigService) {}

  private async central(): Promise<DataSource> {
    if (this.ds?.isInitialized) return this.ds;
    this.ds = new DataSource({
      type: 'mysql',
      host: this.config.get('DB_HOST'),
      port: Number(this.config.get('DB_PORT') || 3306),
      username: this.config.get('DB_USERNAME'),
      password: this.config.get('DB_PASSWORD'),
      database: this.config.get('CENTRAL_DB') || 'azs_erp_admin',
      charset: 'utf8mb4_unicode_ci',
      synchronize: false, // azs-erp-admin owns this schema
      entities: [],
      logging: ['error'],
      extra: { connectionLimit: 2, waitForConnections: true },
    });
    await this.ds.initialize();
    return this.ds;
  }

  private async refresh(): Promise<void> {
    const ds = await this.central();
    const rows: Array<{ id: string; slug: string; dbName: string }> = await ds.query(
      'SELECT id, slug, dbName FROM tenants WHERE active = 1',
    );
    const next = new Map<string, { db: string; gen: string }>();
    for (const r of rows) next.set(String(r.slug), { db: String(r.dbName), gen: String(r.id) });
    this.cache = next;
    this.loadedAt = Date.now();
  }

  private async ensureFresh(): Promise<void> {
    if (this.loadedAt > 0 && Date.now() - this.loadedAt < this.TTL) return;
    if (!this.loading) {
      this.loading = this.refresh()
        .catch((e) => this.log.error(`tenant registry refresh failed: ${e.message}`))
        .finally(() => {
          this.loading = null;
        });
    }
    await this.loading;
  }

  /** dbName for an active tenant slug, or null if unknown/inactive. A miss does
   *  NOT force a DB hit — newly added tenants appear within one TTL window. */
  async resolve(slug: string): Promise<string | null> {
    await this.ensureFresh();
    return this.cache.get(slug)?.db ?? null;
  }

  /** dbName + generation (tenants.id) for an active tenant slug. The middleware
   *  passes the generation into TenantConnectionService.get() so a delete→
   *  re-create under the same slug closes the stale DataSource and rebuilds the
   *  schema (synchronize + seed) instead of serving the dropped DB's cached pool
   *  forever. Same TTL semantics as resolve(). */
  async resolveInfo(slug: string): Promise<{ db: string; gen: string } | null> {
    await this.ensureFresh();
    return this.cache.get(slug) ?? null;
  }

  /** Encrypted per-FILLIAL station-agent secret blob for `(tenantSlug, fillialCode)`
   *  from the central `agent_credentials` table (admin-owned), or null if none is
   *  set. Direct query (NOT cached): agent connects are infrequent and we want a
   *  rotated secret to take effect immediately. The gateway decrypts + compares. */
  async agentCredentialFor(tenantSlug: string, fillialCode: string): Promise<string | null> {
    const ds = await this.central();
    const rows: Array<{ secretEnc: string }> = await ds.query(
      'SELECT secretEnc FROM agent_credentials WHERE tenantSlug = ? AND fillialCode = ? LIMIT 1',
      [tenantSlug, fillialCode],
    );
    return rows[0]?.secretEnc ?? null;
  }

  /** Encrypted per-fillial secret used to authenticate an EDGE station's sync
   *  client (push/pull/heartbeat over HTTP). Reuses the same admin-provisioned
   *  `agent_credentials` secret as the (legacy) WS agent — one secret per branch,
   *  so the edge authenticates with the bundle it already has. When the agent is
   *  fully decommissioned this can point at a dedicated `station_credentials`
   *  table without touching call sites. */
  async stationSecretFor(tenantSlug: string, fillialCode: string): Promise<string | null> {
    return this.agentCredentialFor(tenantSlug, fillialCode);
  }

  /** BOTH the current and previous encrypted station secrets, for the guard's
   *  dual-token accept during a first-boot rotation grace. Uncached (like
   *  agentCredentialFor) so a rotate takes effect immediately. */
  async stationSecretsFor(
    tenantSlug: string,
    fillialCode: string,
  ): Promise<{ curEnc: string | null; prevEnc: string | null }> {
    const ds = await this.central();
    try {
      const rows: Array<{ secretEnc: string | null; secretPrevEnc: string | null }> = await ds.query(
        'SELECT secretEnc, secretPrevEnc FROM agent_credentials WHERE tenantSlug = ? AND fillialCode = ? LIMIT 1',
        [tenantSlug, fillialCode],
      );
      return { curEnc: rows[0]?.secretEnc ?? null, prevEnc: rows[0]?.secretPrevEnc ?? null };
    } catch {
      // Deploy-order safety: if the cloud ships before the admin's synchronize adds
      // `secretPrevEnc`, the two-column select errors — fall back to current-only so
      // station AUTH never breaks (this runs on every sync request). Rotation just
      // stays inert until the column exists.
      const rows: Array<{ secretEnc: string | null }> = await ds.query(
        'SELECT secretEnc FROM agent_credentials WHERE tenantSlug = ? AND fillialCode = ? LIMIT 1',
        [tenantSlug, fillialCode],
      );
      return { curEnc: rows[0]?.secretEnc ?? null, prevEnc: null };
    }
  }

  /** Rotate a station's token: move current → previous (grace) and set the new
   *  current. Idempotent-safe for the edge's retry (each call shifts by one). The
   *  new value is already encrypted by the caller (encryptConfigSecret). */
  async rotateStationSecret(tenantSlug: string, fillialCode: string, newSecretEnc: string): Promise<void> {
    const ds = await this.central();
    await ds.query(
      'UPDATE agent_credentials SET secretPrevEnc = secretEnc, secretEnc = ?, updatedAt = NOW() WHERE tenantSlug = ? AND fillialCode = ?',
      [newSecretEnc, tenantSlug, fillialCode],
    );
  }

  /** Drop the grace (previous) token once the edge confirms it is stable on the
   *  new one — so a leaked bundle's original token stops working promptly. */
  async clearStationSecretPrev(tenantSlug: string, fillialCode: string): Promise<void> {
    const ds = await this.central();
    await ds.query(
      'UPDATE agent_credentials SET secretPrevEnc = NULL, updatedAt = NOW() WHERE tenantSlug = ? AND fillialCode = ?',
      [tenantSlug, fillialCode],
    );
  }

  /** A central `app_settings` value (admin-owned key/value store). Used to read
   *  the central Telegram bot config (token is encrypted — caller decrypts). Not
   *  cached here; TelegramService caches the resolved bot config briefly. */
  async getAppSetting(key: string): Promise<string | null> {
    const ds = await this.central();
    const rows: Array<{ value: string | null }> = await ds.query(
      'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1',
      [key],
    );
    return rows[0]?.value ?? null;
  }

  /** A terminal user's linked Telegram private-chat id from the central
   *  `telegram_links` table (admin-owned), populated by the central bot webhook
   *  when the user /start-s the deep link. Null when not linked. */
  async getTerminalLinkChatId(tenantSlug: string, userId: string): Promise<string | null> {
    const ds = await this.central();
    const rows: Array<{ chatId: string }> = await ds.query(
      "SELECT chatId FROM telegram_links WHERE tenantSlug = ? AND scope = 'terminal' AND accountRef = ? LIMIT 1",
      [tenantSlug, userId],
    );
    return rows[0]?.chatId ?? null;
  }

  /** Remove a terminal user's Telegram link (disables their 2FA). Idempotent. */
  async deleteTerminalLink(tenantSlug: string, userId: string): Promise<void> {
    const ds = await this.central();
    await ds.query(
      "DELETE FROM telegram_links WHERE tenantSlug = ? AND scope = 'terminal' AND accountRef = ?",
      [tenantSlug, userId],
    );
  }

  /** All terminal user ids with a Telegram link for a tenant — one query so the
   *  Users list can flag linked users without a lookup per row. */
  async getLinkedTerminalUserIds(tenantSlug: string): Promise<string[]> {
    const ds = await this.central();
    const rows: Array<{ accountRef: string }> = await ds.query(
      "SELECT accountRef FROM telegram_links WHERE tenantSlug = ? AND scope = 'terminal'",
      [tenantSlug],
    );
    return rows.map((r) => String(r.accountRef));
  }

  async onModuleDestroy() {
    await this.ds?.destroy().catch(() => undefined);
  }
}
