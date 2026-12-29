import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { gzipSync } from 'zlib';
import { existsSync, readFileSync } from 'fs';
import { isEdge } from '../../common/sync/sync-role';
import { readSyncConfig, SyncConfig } from '../sync/sync.config';
import { postJson } from '../sync/sync-http';
import { combinedLogPathForDate, errorLogPathForDate } from '../../common/logger/winston.config';
import { redactSecrets } from '../../common/logger/redact-secrets';

export interface LogShipFileResult {
  file: string;
  ok: boolean;
  reason?: string;
  /** gzipped size actually uploaded (present on success). */
  sizeBytes?: number;
  truncated?: boolean;
  /** Internal: the failure was a transport/5xx (cloud unreachable) — signals the
   *  loop to stop early rather than time out on every remaining file. */
  transport?: boolean;
}

export interface LogShipResult {
  sent: number;
  failed: number;
  total: number;
  results: LogShipFileResult[];
}

/**
 * Two logical log streams shipped per request, each built from winston's
 * DAILY-ROTATED files (90-day retention, see winston.config) so the operator can
 * pick an exact day range in the UI:
 *   - `edge`  → `combined-YYYY-MM-DD.log` (the full app log the operator debugs with)
 *   - `error` → `error-YYYY-MM-DD.log`    (error-level entries for those days)
 * Both live in `C:\ProgramData\Benzin ERP\logs\` (= winston LOG_DIR). We deliberately
 * ship these DATED files — NOT the launcher's single ever-growing edge.log/error.log
 * stdout/stderr capture — because they're split per calendar day, which maps cleanly
 * onto a "last N days" selection.
 */
const LOG_STREAMS = [
  { key: 'edge', pathForDate: combinedLogPathForDate },
  { key: 'error', pathForDate: errorLogPathForDate },
] as const;

/** Tail cap on the RAW concatenation before gzip. Keeps the gzipped+base64 payload
 *  well under the cloud's 10 MB body limit (a second guard below caps the ENCODED
 *  size precisely). For a multi-day range the newest slice is kept. */
const MAX_RAW_TAIL = 24 * 1024 * 1024;

/** Ceiling for the base64-encoded gzip payload — under the cloud's 10 MB
 *  express.json body limit with headroom for the JSON envelope. */
const MAX_UPLOAD_B64 = 9 * 1024 * 1024;

/** Debounce successive ships (per process) — the button is a manual action. */
const SHIP_COOLDOWN_MS = 15_000;

/**
 * Edge-side "send logs to admin" shipper. Reads the last N days (1..7) of the
 * monoblock's daily `combined-*.log` + `error-*.log`, redacts secrets, gzips each
 * stream, and POSTs them to the cloud (`/api/sync/log-upload`), which relays them
 * to the admin Telegram topic as documents. Edge holds NO Telegram secret. Inert
 * off-edge / when sync unconfigured.
 */
@Injectable()
export class LogShipService {
  private readonly log = new Logger('LogShip');
  private shipping = false;
  private lastShipAt = 0;

  constructor(private readonly config: ConfigService) {}

  async shipLogs(days = 1): Promise<LogShipResult> {
    if (!isEdge) throw new BadRequestException('logs_edge_only');
    const cfg = readSyncConfig(this.config);
    // Prefer the LIVE token (first-boot rotation updates process.env), mirroring sync-http.
    const token = String(process.env.STATION_TOKEN || cfg.stationToken);
    if (!cfg.cloudUrl || !token) throw new BadRequestException('logs_sync_not_configured');
    if (this.shipping) throw new BadRequestException('logs_busy');
    if (Date.now() - this.lastShipAt < SHIP_COOLDOWN_MS) throw new BadRequestException('logs_cooldown');

    // Clamp to 1..7 days (matches the UI select + the SendLogsDto guard).
    const n = Math.min(7, Math.max(1, Math.floor(Number(days)) || 1));
    const dates = lastNDates(n); // local calendar dates, oldest → newest
    const range = dates.length > 1 ? `${dates[0]}_${dates[dates.length - 1]}` : dates[0];

    this.shipping = true;
    const results: LogShipFileResult[] = [];
    try {
      for (const stream of LOG_STREAMS) {
        const r = await this.shipStream(cfg, stream, dates, range);
        results.push(r);
        if (r.transport) break; // cloud unreachable — don't hammer the next stream
      }
    } finally {
      this.shipping = false;
      this.lastShipAt = Date.now();
    }

    const sent = results.filter((r) => r.ok).length;
    return { sent, failed: results.length - sent, total: results.length, results };
  }

  private async shipStream(
    cfg: SyncConfig,
    stream: { key: string; pathForDate: (d: string) => string },
    dates: string[],
    range: string,
  ): Promise<LogShipFileResult> {
    const outName = `${stream.key}-${range}.log.gz`;
    try {
      // Concatenate the present daily files oldest → newest, so a size-cap tail
      // keeps the most RECENT lines. Missing days (app was off / no errors that
      // day) are simply skipped.
      const parts: Buffer[] = [];
      for (const d of dates) {
        const f = stream.pathForDate(d);
        if (existsSync(f)) parts.push(readFileSync(f), Buffer.from('\n'));
      }
      if (parts.length === 0) return { file: outName, ok: false, reason: 'not_found' };

      let raw: Buffer = Buffer.concat(parts);
      let truncated = false;
      // Cap the raw concat (keep the newest slice) before gzip.
      if (raw.length > MAX_RAW_TAIL) {
        raw = alignToNewline(raw.subarray(raw.length - MAX_RAW_TAIL));
        truncated = true;
      }
      // Redact secrets BEFORE the log leaves the box — parity with the error relay.
      let buf: Buffer = Buffer.from(redactSecrets(raw.toString('utf8')), 'utf8');

      let gz = gzipSync(buf);
      // Guarantee the base64 body fits the cloud's 10 MB limit even for a
      // poorly-compressible range: shrink the tail proportionally + re-gzip once.
      if (base64Len(gz.length) > MAX_UPLOAD_B64) {
        const factor = (MAX_UPLOAD_B64 / base64Len(gz.length)) * 0.85;
        buf = alignToNewline(buf.subarray(Math.max(0, buf.length - Math.floor(buf.length * factor))));
        gz = gzipSync(buf);
        truncated = true;
      }
      if (base64Len(gz.length) > MAX_UPLOAD_B64) return { file: outName, ok: false, reason: 'too_large' };

      const res = await postJson<{ ok: boolean; error?: string }>(
        cfg,
        'log-upload',
        {
          filename: outName,
          gzBase64: gz.toString('base64'),
          rawBytes: buf.length,
          truncated,
        },
        45_000, // one-shot: abort a hung upload so `shipping` never wedges
      );
      if (res?.ok) return { file: outName, ok: true, sizeBytes: gz.length, truncated };
      return { file: outName, ok: false, reason: res?.error ?? 'upload_failed' };
    } catch (e: any) {
      const status = typeof e?.status === 'number' ? e.status : 0;
      const reason = status ? `http_${status}` : (e?.message ?? 'error');
      this.log.warn(`ship ${outName} failed: ${reason}`);
      // Network / abort / 5xx → cloud unreachable; signal the loop to stop early.
      return { file: outName, ok: false, reason, transport: status === 0 || status >= 500 };
    }
  }
}

/** base64 encodes 3 bytes → 4 chars (padded) — the encoded length for `n` bytes. */
function base64Len(n: number): number {
  return Math.ceil(n / 3) * 4;
}

/** Drop everything up to and including the first newline so a byte-tail starts on a
 *  clean line boundary (also a valid UTF-8 start). */
function alignToNewline(buf: Buffer): Buffer {
  const nl = buf.indexOf(0x0a);
  return nl >= 0 && nl < buf.length - 1 ? buf.subarray(nl + 1) : buf;
}

/** The last `n` local calendar dates (YYYY-MM-DD), oldest → newest, ending today.
 *  Local time matches winston-daily-rotate-file's local `%DATE%` on the monoblock. */
function lastNDates(n: number): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    out.push(`${y}-${m}-${day}`);
  }
  return out;
}
