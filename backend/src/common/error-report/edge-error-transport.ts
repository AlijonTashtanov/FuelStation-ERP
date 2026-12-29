import Transport from 'winston-transport';
import { isEdge } from '../sync/sync-role';
import { anydeskLine } from './anydesk-id';

/**
 * Edge → cloud error relay, wired as a winston transport so EVERY `error`-level
 * log in the process (any `this.log.error(...)`, the process crash handlers, a
 * swallowed catch that still logs) is forwarded — no per-call-site edits. The
 * cloud receives the raw fields on `POST /api/sync/error-report`, prefixes the
 * station identity, and posts to the existing admin-owned Telegram topic. The
 * enable flag + bot token live ONLY on the cloud (admin `app_settings`); the edge
 * ships raw errors and holds no secret.
 *
 * Best-effort: never throws, never blocks the log pipeline (fire-and-forget POST).
 * Guards against an error storm (a fill-loop error fires every fill): per-key
 * cooldown + global per-minute cap. Active only when SYNC_ROLE=edge and the sync
 * endpoint is configured; otherwise inert (a standalone monoblock keeps errors in
 * its local log file only).
 */

interface EdgeReportEnv {
  cloudUrl: string;
  token: string;
  tenantCode: string;
  fillialCode: string;
}

const PER_KEY_COOLDOWN_MS = 5 * 60 * 1000; // same error ≤ once / 5 min
const MAX_PER_MINUTE = 10; // hard cap across all keys

/** Read the sync endpoint LAZILY (at log time), not at construction. winston.config
 *  is imported early — before ConfigModule.forRoot merges `.env` in some orderings —
 *  so caching here could miss a late-loaded value. Errors are logged long after boot,
 *  by which point env is settled. Returns null until the endpoint is configured. */
function endpoint(): EdgeReportEnv | null {
  const cloudUrl = String(process.env.SYNC_CLOUD_URL ?? '').replace(/\/+$/, '');
  const token = String(process.env.STATION_TOKEN ?? '');
  if (!cloudUrl || !token) return null;
  return {
    cloudUrl,
    token,
    tenantCode: String(process.env.SYNC_TENANT_CODE ?? '').trim().toLowerCase(),
    fillialCode: String(process.env.SYNC_FILLIAL_CODE ?? '').trim(),
  };
}

export class EdgeErrorTransport extends Transport {
  private readonly seen = new Map<string, { lastSentAt: number; suppressed: number }>();
  private windowStart = 0;
  private windowCount = 0;

  /** Add the transport on any edge; it self-noops until the cloud endpoint is
   *  configured (so a standalone monoblock is unaffected — errors stay local). */
  static get active(): boolean {
    return isEdge;
  }

  constructor() {
    // level:'error' → winston routes ONLY error-and-above records to this sink.
    super({ level: 'error' });
  }

  log(info: any, callback: () => void): void {
    // Emit + return immediately; the network hop must never block logging.
    setImmediate(() => this.emit('logged', info));
    try {
      this.forward(info);
    } catch {
      /* never let the relay break the logger */
    }
    callback();
  }

  private forward(info: any): void {
    const cfg = endpoint();
    if (!cfg) return;

    const name = String(info?.context ?? info?.name ?? 'Error');
    const message = this.redact(String(info?.message ?? info?.stack ?? '(no message)'));
    const stack = typeof info?.stack === 'string' ? this.redact(this.topFrames(info.stack)) : undefined;

    const now = Date.now();
    const key = `${name}|${message.slice(0, 120)}`;
    const gate = this.throttle(key, now);
    if (!gate.pass) return;

    // The station's AnyDesk id as the message's last line (null = none installed). The cloud shows the first
    // 600 characters of the message (error-report.service.ts buildMessage) — keep the line inside them.
    const ad = anydeskLine();
    const body = JSON.stringify({
      name,
      message: ad ? `${message.slice(0, 540)}\n${ad}` : message.slice(0, 800),
      stack,
      at: now,
      suppressed: gate.suppressed,
    });

    // Fire-and-forget; a failure here must NOT log (would recurse into this sink).
    void fetch(`${cfg.cloudUrl}/api/sync/error-report`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.token}`,
        'x-tenant-code': cfg.tenantCode,
        'x-fillial-code': cfg.fillialCode,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }

  /** Per-key cooldown + global token-bucket. Mirrors the cloud reporter's guard so
   *  a storm can't flood the network or the Telegram group. */
  private throttle(key: string, now: number): { pass: boolean; suppressed: number } {
    const prev = this.seen.get(key);
    if (prev && now - prev.lastSentAt < PER_KEY_COOLDOWN_MS) {
      prev.suppressed++;
      return { pass: false, suppressed: 0 };
    }
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= MAX_PER_MINUTE) return { pass: false, suppressed: 0 };
    this.windowCount++;
    const suppressed = prev?.suppressed ?? 0;
    this.seen.set(key, { lastSentAt: now, suppressed: 0 });
    return { pass: true, suppressed };
  }

  private topFrames(stack: string, n = 5): string {
    return stack.split('\n').slice(1, 1 + n).map((l) => l.trim()).join('\n');
  }

  private redact(s: string): string {
    return s.replace(
      /("?(?:password|passwd|token|secret|authorization|cookie|api[_-]?key|key)"?\s*[:=]\s*)("?)([^"\s,&}]+)/gi,
      (_m, lead, quote) => `${lead}${quote}***`,
    );
  }
}
