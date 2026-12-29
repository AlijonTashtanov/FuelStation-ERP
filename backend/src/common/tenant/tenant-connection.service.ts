import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, DataSourceOptions } from 'typeorm';
import { scryptSync, randomBytes } from 'crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import * as path from 'path';
import { isSqlite } from '../config/db-type';
import { foldHwSecret, hwBindEnabled } from '../crypto/edge-db-key';
import { stableMachineId } from '../license/hardware-id';
import { SqliteIdStringSubscriber } from '../db/sqlite-id-string.subscriber';
import { SlowQueryLogger } from '../db/slow-query.logger';
import { FillialSubscriber } from '../subscribers/fillial.subscriber';
import { SyncStampSubscriber } from '../sync/sync-stamp.subscriber';
import { SyncOutboxSubscriber } from '../sync/sync-outbox.subscriber';
import { runWithTenant } from './tenant-context';

/**
 * Owns one TypeORM DataSource per tenant database, created lazily on first use
 * and cached. An LRU bound (MAX_OPEN) keeps the number of live MySQL connection
 * pools fixed regardless of how many tenants exist — idle tenants' pools are
 * closed when the cap is reached, so the box can serve far more tenants than it
 * could ever hold open at once.
 *
 * Each tenant DataSource uses small pools, `synchronize: true` (the schema is
 * owned per-tenant, same convention as the single-tenant terminal), and the
 * FillialSubscriber (so fillialId stamping keeps working WITHIN each tenant DB).
 *
 * `multiTenant` (env MULTI_TENANT) gates the whole feature:
 *   false → every context resolves to `fallbackDb` (DB_DATABASE). The app
 *           behaves exactly like the current single-DB deployment. Used during
 *           the migration and as the safe default.
 *   true  → tenant comes from the request subdomain (TenantMiddleware) and
 *           background work must set it explicitly (runWithTenant). TenantDb
 *           throws if no tenant is in scope, so a leak fails loudly.
 */
@Injectable()
export class TenantConnectionService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(TenantConnectionService.name);
  private readonly pool = new Map<string, DataSource>();
  /** In-flight initializations, so concurrent requests for the same tenant
   *  share one initialize() instead of opening duplicate pools. */
  private readonly initing = new Map<string, Promise<DataSource>>();
  /** Tenants already seeded this process lifetime — avoids re-running the seed
   *  hook when an LRU-evicted DB is later reopened. */
  private readonly seeded = new Set<string>();
  /** Registry-row identity (tenants.id) each open DataSource was validated
   *  against. A tenant deleted + re-created under the SAME slug keeps its dbName
   *  but gets a new id — the mismatch tells get() the database behind the cached
   *  pool was DROPPED (synchronize only runs at initialize, and `seeded` would
   *  block the re-seed), so the stale DataSource must be closed and reopened. */
  private readonly generation = new Map<string, string>();
  /** Max simultaneously-open tenant DataSources (LRU-evicted beyond this). */
  private readonly MAX_OPEN = Number(process.env.TENANT_MAX_OPEN_DS || 20);
  /** Per-tenant pool size. MAX_OPEN × this must stay under MySQL max_connections. */
  private readonly POOL = Number(process.env.TENANT_DS_POOL || 5);
  /** Optional hook run once when a tenant DB is first opened (schema built):
   *  used to seed permissions/roles/admin. Registered by BootstrapService. */
  private seedHook: ((db: string) => Promise<void>) | null = null;

  readonly multiTenant: boolean;
  readonly fallbackDb: string;

  constructor(private readonly config: ConfigService) {
    this.multiTenant = String(config.get('MULTI_TENANT') ?? '').toLowerCase() === 'true';
    this.fallbackDb = config.get<string>('DB_DATABASE') || 'azs_erp';
  }

  async onModuleInit() {
    // Single-DB mode: eagerly open the default DB so synchronous repo access
    // works from non-request contexts (serial-driver events, cron) before the
    // first HTTP request arrives. In multi-tenant mode there is no single
    // default to pre-open — each tenant opens on its first request / agent.
    if (!this.multiTenant) {
      await this.get(this.fallbackDb).catch((e) =>
        this.log.error(`failed to open default DB ${this.fallbackDb}: ${e.message}`),
      );
    }
  }

  /** BootstrapService registers its idempotent seeder here; called once per
   *  tenant on first open, inside that tenant's ALS context. */
  registerSeedHook(fn: (db: string) => Promise<void>) {
    this.seedHook = fn;
  }

  /** Get (opening + caching if needed) the DataSource for a tenant DB. Async —
   *  may initialize the connection. Used by TenantMiddleware to warm the pool
   *  before the request runs, and by the async TenantDb.repo() path.
   *
   *  `generation` (optional — the registry row id, passed by TenantMiddleware)
   *  detects a tenant deleted + RE-CREATED under the same slug: the dbName is
   *  unchanged but the database was DROPPED, so the cached DataSource would
   *  serve a table-less DB forever. On a generation mismatch the stale pool is
   *  closed and reopened fresh (synchronize + re-seed). Callers without a
   *  generation (sync guard, background jobs) keep the plain cached behaviour. */
  async get(db: string, generation?: string): Promise<DataSource> {
    const existing = this.pool.get(db);
    if (existing?.isInitialized) {
      const known = this.generation.get(db);
      if (generation && known && known !== generation) {
        this.log.warn(
          `tenant ${db}: registry row changed identity (${known} → ${generation}) — ` +
            `database was re-created; reopening DataSource (synchronize + re-seed)`,
        );
        this.pool.delete(db);
        this.seeded.delete(db); // the fresh DB must be seeded again
        this.generation.delete(db);
        await existing.destroy().catch(() => undefined);
        // fall through to a fresh open below
      } else {
        // Adopt the generation for a pool opened before we knew it (or by a
        // caller that didn't pass one).
        if (generation && !known) this.generation.set(db, generation);
        this.touch(db, existing);
        return existing;
      }
    }
    const pending = this.initing.get(db);
    if (pending) return pending;

    const p = this.open(db).then((ds) => {
      if (generation) this.generation.set(db, generation);
      return ds;
    });
    this.initing.set(db, p);
    try {
      return await p;
    } finally {
      this.initing.delete(db);
    }
  }

  /** Synchronous accessor for an ALREADY-open DataSource. Throws if the pool
   *  has no initialized entry for `db` — callers in a request are safe because
   *  TenantMiddleware warmed it; non-request callers in single-DB mode are safe
   *  because onModuleInit pre-opened the default. */
  getSync(db: string): DataSource {
    const ds = this.pool.get(db);
    if (!ds?.isInitialized) {
      throw new Error(`tenant DataSource not initialized: ${db} (call get() first)`);
    }
    this.touch(db, ds);
    return ds;
  }

  /** Resolve the edge SQLite file, its base secret (CONFIG_ENC_KEY) and the
   *  per-install salt (a sidecar — salts are NOT secret), and whether the DB file
   *  already exists. Creates the random salt on first run. So the same
   *  CONFIG_ENC_KEY does NOT derive the same key fleet-wide (one leaked key can't
   *  open every monoblock). Backward-compatible: a DB created before the salt
   *  existed keeps the original static salt so it still opens. */
  private sqliteResolve(db: string) {
    const file = this.config.get<string>('DB_FILE') || `${db}.db`;
    const secret = this.config.get<string>('CONFIG_ENC_KEY') || 'azs-edge-dev';
    const saltFile = `${file}.salt`;
    const markerPath = `${file}.hwbind`;
    const dbExisted = existsSync(file);
    let salt: Buffer | string;
    if (existsSync(saltFile)) {
      salt = Buffer.from(readFileSync(saltFile, 'utf8').trim(), 'hex');
    } else if (dbExisted) {
      salt = 'azs-edge-db-v1'; // legacy DB → original static salt
    } else {
      const s = randomBytes(16);
      writeFileSync(saltFile, s.toString('hex'), 'utf8');
      salt = s;
    }
    return { file, secret, salt, saltFile, markerPath, dbExisted };
  }

  /** SQLCipher (edge) DataSource with an explicit raw key (hex). The cipher module
   *  is required lazily so cloud/MySQL never loads the native dep. */
  private sqliteOptionsWithKey(file: string, rawKeyHex: string): DataSourceOptions {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const driver = require('better-sqlite3-multiple-ciphers');
    return {
      type: 'better-sqlite3',
      database: file,
      driver,
      prepareDatabase: (d: any) => {
        d.pragma(`cipher='sqlcipher'`);
        d.pragma(`key="x'${rawKeyHex}'"`); // raw 32-byte key (hex)
      },
      synchronize: true,
      entities: [path.join(__dirname, '..', '..', '**', '*.entity.{ts,js}')],
      // SqliteIdStringSubscriber keeps the app's string-id contract on SQLite.
      subscribers: [SqliteIdStringSubscriber, FillialSubscriber, SyncStampSubscriber, SyncOutboxSubscriber],
      logging: ['error', 'warn'],
      // better-sqlite3 is synchronous: a slow statement stalls the whole backend (and the dongles see only
      // host silence). Name it in the application log — the console logger's output never reaches `logs/`.
      maxQueryExecutionTime: 1000,
      logger: new SlowQueryLogger(['error', 'warn']),
    } as DataSourceOptions;
  }

  /** scrypt the (optionally hw-folded) secret into a 32-byte raw key (hex). */
  private sqliteRawKey(secret: string, salt: Buffer | string, fold: boolean, hw: string): string {
    return scryptSync(fold ? foldHwSecret(secret, hw) : secret, salt, 32).toString('hex');
  }

  /**
   * Open the edge SQLite DB with the CORRECT key, deterministically.
   *
   * #3 hardware binding (EDGE_BIND_DB_HW=on) folds the machine UUID into the key.
   * The danger it created: an intermittently-unreadable UUID (slow WMI right after
   * auto-login) flipped the key hw↔plain between boots, so a healthy DB looked
   * corrupt (SQLITE_NOTADB) and the self-heal WIPED it. Fixes here:
   *   1. BOTH derivations are always tried (hw-folded first when the flag is on).
   *      A wrong key costs one failed attempt and never touches the file.
   *   2. An existing `.hwbind` marker only orders the attempts. It used to be the
   *      sole authority and was rewritten on every boot — a power cut seconds
   *      after boot left it zero-filled on two stations (2026-10), which picked the
   *      wrong key: a CORRUPT loop with a hot journal, a quarantine + empty DB
   *      without one. It is no longer written at all.
   *   3. If all keys fail but the DB may be hw-bound AND the UUID is unreadable
   *      right now, we REFUSE to quarantine (transient probe failure → retry next
   *      boot) instead of destroying the unsynced window.
   *   4. The post-quarantine recreate is GUARDED so a second failure surfaces
   *      cleanly instead of crashing boot uncaught.
   */
  private async openSqlite(db: string): Promise<DataSource> {
    const { file, secret, salt, markerPath, dbExisted } = this.sqliteResolve(db);
    const hw = hwBindEnabled() ? stableMachineId() : '';
    // The marker is only a HINT for the attempt order, never the sole authority. A
    // power cut right after boot can leave it zero-filled (a single NUL byte — seen
    // on two stations in 2026-10), and trusting that byte picked the wrong key:
    // CORRUPT loop with a hot journal, quarantine + empty DB without one. Only an
    // exact '1'/'0' counts, anything else is "unknown"; the other key is always
    // tried as a fallback. The marker is no longer written (nothing left to corrupt).
    const marker = existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : '';
    const hint: boolean | null = marker === '1' ? true : marker === '0' ? false : null;

    let candidates: boolean[];
    if (!dbExisted) {
      candidates = [hwBindEnabled() && hw !== '']; // fresh: fold only if hw readable
    } else if (hint !== null) {
      candidates = [hint, !hint]; // hinted order, the other derivation as fallback
    } else {
      candidates = hwBindEnabled() ? [true, false] : [false, true]; // unknown: try both
    }

    // Dedupe (fold === plain when hw is empty).
    const seen = new Set<string>();
    const attempts = candidates
      .map((fold) => ({ fold, hex: this.sqliteRawKey(secret, salt, fold, hw) }))
      .filter((a) => (seen.has(a.hex) ? false : (seen.add(a.hex), true)));

    let lastErr: any;
    for (const a of attempts) {
      const ds = new DataSource(this.sqliteOptionsWithKey(file, a.hex));
      try {
        await ds.initialize();
        return ds;
      } catch (e: any) {
        lastErr = e;
        try {
          await ds.destroy();
        } catch {
          /* was never fully initialized */
        }
        // A wrong key surfaces as SQLITE_NOTADB (page 1 fails its HMAC) — or as
        // SQLITE_CORRUPT when a hot journal is replayed first (its first record is
        // rarely page 1). Both mean "try the next key"; any other error is real.
        const code = String(e?.code);
        if (code !== 'SQLITE_NOTADB' && code !== 'SQLITE_CORRUPT') throw e;
      }
    }

    // CORRUPT on the last key is not a lost key (a journal no key could replay, or
    // real damage) — never quarantine on it; surface it and retry next boot.
    if (String(lastErr?.code) === 'SQLITE_CORRUPT') throw lastErr;

    // Every candidate failed with SQLITE_NOTADB. If the DB may be hw-bound but the
    // UUID is unreadable RIGHT NOW, this is almost certainly a transient probe
    // failure, not corruption — refuse to wipe a possibly-good DB; retry next boot.
    const mayNeedHw = hwBindEnabled() && hint !== false;
    if (dbExisted && mayNeedHw && hw === '') {
      throw new Error(
        `edge DB will not open and the machine hardware id is unreadable right now — refusing to ` +
          `quarantine a possibly-good DB (transient probe failure?); will retry next boot. ` +
          `(${lastErr?.message ?? lastErr})`,
      );
    }

    // Genuine corruption / lost key: quarantine (never delete) + recreate fresh.
    this.log.error(`edge DB unopenable (SQLITE_NOTADB) — quarantining + recreating: ${lastErr?.message ?? lastErr}`);
    this.quarantineSqliteDb(db);
    const fresh = this.sqliteResolve(db); // salt/marker recomputed (old ones moved aside)
    const freshHw = hwBindEnabled() ? stableMachineId() : '';
    const freshFold = hwBindEnabled() && freshHw !== '';
    const ds = new DataSource(
      this.sqliteOptionsWithKey(fresh.file, this.sqliteRawKey(fresh.secret, fresh.salt, freshFold, freshHw)),
    );
    try {
      await ds.initialize(); // GUARDED — a second failure must not crash boot uncaught
      return ds;
    } catch (e: any) {
      this.log.error(`edge DB recreate FAILED after quarantine: ${e?.message ?? e}`);
      throw e;
    }
  }

  private mysqlOptions(db: string): DataSourceOptions {
    return {
      type: 'mysql',
      host: this.config.get('DB_HOST'),
      port: Number(this.config.get('DB_PORT') || 3306),
      username: this.config.get('DB_USERNAME'),
      password: this.config.get('DB_PASSWORD'),
      database: db,
      charset: 'utf8mb4_unicode_ci',
      // Pin DATETIME serialization to Asia/Tashkent (no DST) so the stored
      // wall-clock is Tashkent REGARDLESS of the host's TZ. Matters on the cloud
      // VPS: sync ingest rehydrates edge dates as JS Date instants, and without
      // this pin mysql2 renders them in the VPS-local zone (UTC → soldAt stored
      // 5h behind the edge's own DB, shifting day totals/buckets vs the station
      // and the CEO panel, which pins +05:00 on read). On a Tashkent monoblock
      // (legacy single-tenant MySQL) local time == +05:00, so this is a no-op.
      timezone: '+05:00',
      synchronize: true,
      entities: [path.join(__dirname, '..', '..', '**', '*.entity.{ts,js}')],
      subscribers: [FillialSubscriber, SyncStampSubscriber, SyncOutboxSubscriber],
      logging: ['error', 'warn'],
      extra: {
        connectionLimit: this.POOL,
        waitForConnections: true,
        // Keep pooled connections healthy on a long-running box. Without this a
        // connection idle past MySQL's wait_timeout (or dropped by a NAT/network
        // blip) stays in the pool and is handed back out dead — surfacing as
        // "Can't add new command when connection is in closed state".
        enableKeepAlive: true, // TCP keepalive: stops idle network drops
        keepAliveInitialDelay: 10_000,
        // Proactively close pooled connections that sit idle, so mysql2 recycles
        // them itself instead of the server killing them out from under us. Keep
        // this comfortably below the server's wait_timeout.
        idleTimeout: 60_000,
        maxIdle: this.POOL,
      },
    } as DataSourceOptions;
  }

  private async open(db: string): Promise<DataSource> {
    if (this.pool.size >= this.MAX_OPEN) await this.evictOldest();
    // Edge (sqlite) opens through openSqlite, which handles deterministic hw-bound
    // keying + non-destructive self-heal. MySQL (cloud) opens directly and rethrows.
    let ds: DataSource;
    if (isSqlite) {
      ds = await this.openSqlite(db);
    } else {
      ds = new DataSource(this.mysqlOptions(db));
      await ds.initialize();
    }
    this.pool.set(db, ds);
    this.log.log(`tenant DataSource opened: ${db} (${this.pool.size}/${this.MAX_OPEN})`);

    if (this.seedHook && !this.seeded.has(db)) {
      try {
        await runWithTenant(db, () => this.seedHook!(db));
        this.seeded.add(db);
      } catch (e: any) {
        this.log.error(`seed hook failed for ${db}: ${e.message}`);
      }
    }
    return ds;
  }

  /** Rename an unopenable SQLCipher DB (+ its salt/hwbind sidecars + any stray
   *  WAL/SHM) aside so a fresh one can be created. Kept as `<file>.corrupt-<ts>`
   *  (never deleted) for recovery. */
  private quarantineSqliteDb(db: string): void {
    const file = this.config.get<string>('DB_FILE') || `${db}.db`;
    const ts = Date.now();
    for (const p of [file, `${file}.salt`, `${file}.hwbind`, `${file}-wal`, `${file}-shm`]) {
      try {
        if (existsSync(p)) renameSync(p, `${p}.corrupt-${ts}`);
      } catch (err: any) {
        this.log.error(`could not quarantine ${p}: ${err.message}`);
      }
    }
  }

  /** Move a hit to the most-recently-used position. A Map preserves insertion
   *  order, so delete+set bumps the key to the end (newest); evictOldest()
   *  removes from the front (oldest). */
  private touch(db: string, ds: DataSource) {
    this.pool.delete(db);
    this.pool.set(db, ds);
  }

  private async evictOldest() {
    const oldest = this.pool.keys().next().value as string | undefined;
    // Never evict the default DB in single-DB mode — it must stay open for
    // non-request (serial/cron) synchronous access.
    if (!oldest || (!this.multiTenant && oldest === this.fallbackDb)) return;
    const ds = this.pool.get(oldest);
    this.pool.delete(oldest);
    this.generation.delete(oldest); // re-validated (re-adopted) on reopen
    this.log.log(`evicting idle tenant DataSource: ${oldest}`);
    await ds?.destroy().catch(() => undefined);
  }

  /** Destroy pools in the `onApplicationShutdown` phase — strictly AFTER every
   *  provider's `beforeApplicationShutdown` (where ColumnsBusService stops the
   *  serial drivers and drains pending DB writes). Closing the pools any earlier
   *  would race a late serial write into a dead connection
   *  ("Can't add new command when connection is in closed state"). */
  async onApplicationShutdown() {
    for (const ds of this.pool.values()) await ds.destroy().catch(() => undefined);
    this.pool.clear();
    this.generation.clear();
  }
}
