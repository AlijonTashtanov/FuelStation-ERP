import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TenantDb } from '../../common/tenant/tenant-db';
import { TenantRegistryService } from '../../common/tenant/tenant-registry.service';
import { runWithTenant } from '../../common/tenant/tenant-context';
import { snapshotColumns } from '../../common/sync/sync-payload';
import { encryptConfigSecret } from '../../common/crypto/config-secret.crypto';
import { PULL_WHERE, pullTargetFor, SETTINGS_AUTHORITATIVE_FIELDS } from './sync-entity-registry';
import { StationStatus, StationTankLevel } from './station-status.entity';
import { Settings } from '../settings/settings.entity';
import { Fillial } from '../fillials/fillial.entity';
import { StationPrincipal } from './station-token.guard';
import { ErrorReportService } from '../../common/error-report/error-report.service';

/** Station token charset/length — mirrors admin's AGENT_SECRET_RE so a rotated
 *  token stays compatible with the admin panel's expectations. */
const STATION_TOKEN_RE = /^[A-Za-z0-9._-]{32,128}$/;

/** Error relayed from an edge station (`POST /api/sync/error-report`). */
export interface EdgeErrorBody {
  name?: string;
  message?: string;
  stack?: string;
  op?: string;
  at?: number;
}

/** A gzipped log file shipped from an edge station (`POST /api/sync/log-upload`). */
export interface LogUploadBody {
  filename?: string;
  gzBase64?: string;
  rawBytes?: number;
  truncated?: boolean;
}

export interface PullCursor {
  lastUpdatedAt?: string | null;
  lastId?: string | null;
}

export interface PullResponse {
  rows: Array<Record<string, unknown>>;
  cursor: PullCursor;
  done: boolean;
}

export interface HeartbeatBody {
  edgeVersion?: string;
  columnsOnline?: number;
  lastSaleAt?: string | null;
  /** Live tank level (litres) at the monoblock — shown by the CEO as the exact
   *  remaining when the heartbeat is fresh. */
  tankLiters?: number;
  /** Physical tank capacity (litres), edge-owned — drives the CEO fill gauge. */
  tankCapacityLiters?: number;
  /** Benzin ERP: every tank's live level (the two fields above are the legacy
   *  single tank). */
  tanks?: StationTankLevel[];
}

/** Keep only the known fields of a heartbeat's tank list (it is station input). */
function cleanTankLevels(list: unknown): StationTankLevel[] | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return list.slice(0, 64).map((t: any) => ({
    tankSyncId: String(t?.tankSyncId ?? '').slice(0, 36),
    number: Math.round(num(t?.number)),
    name: String(t?.name ?? '').slice(0, 64),
    fuelCode: t?.fuelCode != null ? String(t.fuelCode).slice(0, 16) : null,
    liters: num(t?.liters),
    capacityLiters: num(t?.capacityLiters),
    minLevelLiters: num(t?.minLevelLiters),
  }));
}

/**
 * Cloud-side serving of pull + heartbeat for an authenticated edge station.
 * Runs in the station's tenant DB.
 */
export interface LeaseResponse {
  ok: boolean;
  lease?: string;
  reason?: string;
  paidUntil?: string;
  recheckBy?: string;
}

@Injectable()
export class SyncServerService {
  private readonly log = new Logger('SyncServer');

  constructor(
    private readonly tdb: TenantDb,
    private readonly config: ConfigService,
    private readonly reporter: ErrorReportService,
    private readonly registry: TenantRegistryService,
  ) {}

  /** First-boot token rotation: the edge presents a freshly-generated token; we
   *  move its current token → previous (grace) and store the new one. Authenticated
   *  by the guard (current OR previous), so a crashed-mid-rotation retry still works.
   *  Neutralises a leaked provisioning bundle: its original token stops being
   *  current, and is dropped entirely on rotate-confirm. */
  async rotateStationToken(principal: StationPrincipal, newToken: string): Promise<{ ok: true }> {
    const t = String(newToken ?? '').trim();
    if (!STATION_TOKEN_RE.test(t)) throw new BadRequestException('bad token');
    await this.registry.rotateStationSecret(principal.tenantCode, principal.fillialCode, encryptConfigSecret(t));
    this.log.log(`station token rotated for ${principal.tenantCode}/${principal.fillialCode}`);
    return { ok: true };
  }

  /** The edge confirms it is stable on the new token → drop the grace (previous)
   *  token so the old one can no longer authenticate. Must be called authed by the
   *  NEW token (the guard sets viaPrev=false), else we'd clear the very token the
   *  request used. */
  async confirmStationToken(principal: StationPrincipal): Promise<{ ok: true }> {
    if (principal.viaPrev) return { ok: true }; // still on the old token — nothing to confirm yet
    await this.registry.clearStationSecretPrev(principal.tenantCode, principal.fillialCode);
    return { ok: true };
  }

  /** Relay an edge-originated error to the Telegram error topic, tagged with the
   *  station identity. The reporter throttles + respects the admin enable flag. */
  async reportEdgeError(principal: StationPrincipal, body: EdgeErrorBody): Promise<void> {
    const label = `${principal.tenantCode}/${principal.fillialCode}`;
    await this.reporter.reportEdgeError(label, {
      name: body?.name,
      message: body?.message,
      stack: body?.stack,
      op: body?.op,
      at: typeof body?.at === 'number' ? body.at : undefined,
    });
  }

  // --- edge log-file relay -------------------------------------------------
  /** Per-station upload timestamps (rolling window) — allow a legit multi-day
   *  burst (≤7 days + a retry or two) but bound a stolen-token flood / Telegram
   *  spam. In-memory, per cloud instance. */
  private readonly logUploads = new Map<string, number[]>();
  private static readonly LOG_UPLOAD_WINDOW_MS = 10 * 60_000;
  private static readonly LOG_UPLOAD_MAX = 30;
  /** Hard cap on a decoded upload — the HTTP body is already ≤10mb, this bounds the
   *  Telegram document + server memory even on a crafted/oversized request. */
  private static readonly LOG_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

  /** Relay a gzipped edge log file to the Telegram topic as a document, tagged with
   *  the station identity. Manual + operator-triggered; the edge throttles per press
   *  and we cap per-station here. Best-effort — returns a coded reason on failure so
   *  the operator sees why. */
  async receiveLogUpload(
    principal: StationPrincipal,
    body: LogUploadBody,
  ): Promise<{ ok: boolean; error?: string }> {
    const label = `${principal.tenantCode}/${principal.fillialCode}`;
    const gz = String(body?.gzBase64 ?? '');
    if (!gz) return { ok: false, error: 'empty' };

    // Per-station rate cap (rolling window) — drop stale hits, then check.
    const now = Date.now();
    const hits = (this.logUploads.get(label) ?? []).filter(
      (t) => now - t < SyncServerService.LOG_UPLOAD_WINDOW_MS,
    );
    if (hits.length >= SyncServerService.LOG_UPLOAD_MAX) return { ok: false, error: 'rate_limited' };
    hits.push(now);
    this.logUploads.set(label, hits);

    let buffer: Buffer;
    try {
      buffer = Buffer.from(gz, 'base64');
    } catch {
      return { ok: false, error: 'bad_payload' };
    }
    if (!buffer.length) return { ok: false, error: 'empty' };
    if (buffer.length > SyncServerService.LOG_UPLOAD_MAX_BYTES) return { ok: false, error: 'too_large' };

    // Resolve the human-readable branch name so on-call knows WHICH station at a
    // glance (best-effort — falls back to the code).
    const fillialName = await runWithTenant(principal.tenantDb, async () => {
      const repo = await this.tdb.repo(Fillial);
      const f = await repo.findOne({ where: { id: principal.fillialId } });
      return f?.name ?? null;
    }).catch(() => null);

    const who = fillialName ? `${fillialName} (${label})` : label;
    const filename = this.safeLogName(body?.filename);
    const caption =
      `📄 azs-erp-edge · ${who}\n` +
      `${filename} · ${this.humanBytes(buffer.length)}` +
      (body?.truncated ? ' · qisqartirilgan (tail)' : '');

    return this.reporter.sendLogDocument({ filename, buffer, caption });
  }

  /** Sanitise the edge-supplied filename (attacker-controlled with a stolen token)
   *  to a safe basename; fall back to a generic name. */
  private safeLogName(name?: string): string {
    const base = String(name ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
    return base || 'station.log.gz';
  }

  private humanBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  /** Relay a lease request to azs-erp-admin (the billing AUTHORITY) and return
   *  the signed lease (or an unpaid/inactive reason). Cloud-side: the edge calls
   *  GET /api/sync/lease, which lands here. */
  async fetchLease(principal: StationPrincipal, hwFingerprint: string): Promise<LeaseResponse> {
    const adminUrl = String(this.config.get('SYNC_ADMIN_URL') ?? '').replace(/\/+$/, '');
    const relaySecret = String(this.config.get('LEASE_RELAY_SECRET') ?? '');
    if (!adminUrl || !relaySecret) return { ok: false, reason: 'relay_not_configured' };
    if (!hwFingerprint || hwFingerprint.length < 16) return { ok: false, reason: 'bad_fingerprint' };

    try {
      const res = await fetch(`${adminUrl}/api/internal/sign-lease`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-secret': relaySecret },
        body: JSON.stringify({
          tenantSlug: principal.tenantCode,
          fillialCode: principal.fillialCode,
          hwFingerprint,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as LeaseResponse;
      if (res.ok && body.ok && body.lease) return body;
      // 402/403/etc. → pass the reason through (NOT a transport error).
      return { ok: false, reason: body.reason ?? `admin_${res.status}` };
    } catch (e: any) {
      this.log.warn(`lease relay to admin failed: ${e.message}`);
      return { ok: false, reason: 'admin_unreachable' };
    }
  }

  /** Cloud-authoritative rows newer than the cursor for this station's branch.
   *  Cursor is composite (updatedAt, id) → monotonic + tie-safe. Tombstones
   *  (soft-deleted rows) are included so deletes propagate. */
  async pull(
    principal: StationPrincipal,
    entityName: string,
    cursor: PullCursor,
    limit: number,
  ): Promise<PullResponse> {
    const target = pullTargetFor(entityName);
    if (!target) {
      // Not an attack surface, a version skew: an edge one release behind may
      // still poll an entity we no longer serve (e.g. PriceHistory after it
      // moved PULLABLE→INGESTABLE). Throwing here 500s every poll tick and
      // spams the error relay until the whole fleet OTAs — answer "nothing to
      // pull, done" instead and let the station catch up on its own schedule.
      this.log.warn(`pull ${entityName} from ${principal.tenantCode}/${principal.fillialCode}: not pullable (stale edge?) — empty done`);
      return { rows: [], cursor, done: true };
    }
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);

    return runWithTenant(principal.tenantDb, async () => {
      const repo = await this.tdb.repo(target);
      const qb = repo
        .createQueryBuilder('e')
        .withDeleted()
        .where('(e.fillialId = :fid OR e.fillialId IS NULL)', { fid: principal.fillialId });

      // Per-entity row filter (e.g. TankEvent → only panel-minted pending rows).
      for (const [col, val] of Object.entries(PULL_WHERE[entityName] ?? {})) {
        qb.andWhere(`e.${col} = :pw_${col}`, { [`pw_${col}`]: val });
      }

      if (cursor?.lastUpdatedAt) {
        qb.andWhere('(e.updatedAt > :ts OR (e.updatedAt = :ts AND e.id > :lid))', {
          ts: cursor.lastUpdatedAt,
          lid: cursor.lastId ?? '0',
        });
      }
      qb.orderBy('e.updatedAt', 'ASC').addOrderBy('e.id', 'ASC').take(lim);

      const found = await qb.getMany();
      const rows = found.map((r) => {
        const snap = snapshotColumns(repo.metadata, r as any);
        snap.syncId = (r as any).syncId;
        return snap;
      });

      const last = found[found.length - 1] as any;
      const nextCursor: PullCursor = last
        ? { lastUpdatedAt: this.iso(last.updatedAt), lastId: String(last.id) }
        : cursor;
      return { rows, cursor: nextCursor, done: found.length < lim };
    });
  }

  /** Cloud-authoritative Settings fields for this station's branch (price/config
   *  only — never the edge-live tank fields). Returns null if the branch has no
   *  settings row yet. */
  async pullSettings(principal: StationPrincipal): Promise<Record<string, unknown> | null> {
    return runWithTenant(principal.tenantDb, async () => {
      const repo = await this.tdb.repo(Settings);
      const row = await repo.findOne({ where: { fillialId: principal.fillialId } });
      if (!row) return null;
      const out: Record<string, unknown> = {};
      for (const f of SETTINGS_AUTHORITATIVE_FIELDS) out[f] = (row as any)[f];
      return out;
    });
  }

  /** Refresh the station's liveness row (upsert by fillialId). */
  async heartbeat(principal: StationPrincipal, body: HeartbeatBody): Promise<void> {
    await runWithTenant(principal.tenantDb, async () => {
      const repo = await this.tdb.repo(StationStatus);
      const patch = {
        fillialId: principal.fillialId,
        lastHeartbeatAt: new Date(),
        edgeVersion: body.edgeVersion ?? null,
        columnsOnline: body.columnsOnline ?? null,
        lastSaleAt: body.lastSaleAt ? new Date(body.lastSaleAt) : null,
        tankLiters: body.tankLiters ?? null,
        tankCapacityLiters: body.tankCapacityLiters ?? null,
        tanks: cleanTankLevels(body.tanks),
      };
      const existing = await repo.findOne({ where: { fillialId: principal.fillialId } });
      if (existing) await repo.update({ id: existing.id }, patch);
      else await repo.insert(patch);
    });
  }

  private iso(d: Date | string | null | undefined): string | null {
    if (!d) return null;
    return d instanceof Date ? d.toISOString() : String(d);
  }
}
