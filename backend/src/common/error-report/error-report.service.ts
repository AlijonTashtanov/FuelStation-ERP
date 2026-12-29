import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TenantRegistryService } from '../tenant/tenant-registry.service';
import { decryptConfigSecret } from '../crypto/config-secret.crypto';

/**
 * Runtime error → Telegram reporter for THIS app (azs-erp terminal, a.k.a.
 * "client"). The config is OWNED by the admin panel (`azs_erp_admin.app_settings`):
 * the `error_reporting` JSON (group chatId + per-project topic ids + throttle) is
 * plaintext, the dedicated `error_bot_token` is encrypted (CONFIG_ENC_KEY). We read
 * both, decrypt the token, and post into THIS project's forum topic ("client").
 *
 * Best-effort: never throws, never blocks. Guards against an error storm
 * (Telegram group limit ≈ 20/min): per-key cooldown + global token-bucket + secret
 * redaction. In-memory state is per-instance.
 */

const PROJECT_KEY = 'client' as const;
const PROJECT_LABEL = 'azs-erp-client';

/** Wall-clock time in Tashkent (UTC+5, no DST). toISOString() printed UTC ("…Z"),
 *  which reads 5 hours "early" to on-call here — show local time instead. */
const tashkentTime = (ms: number): string =>
  new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Tashkent' }) + ' (Toshkent)';

interface ErrorReportingCfg {
  enabled: boolean;
  chatId: string;
  threadId: string;
  token: string | null;
  perKeyCooldownSec: number;
  maxPerMinute: number;
}

const EMPTY: ErrorReportingCfg = {
  enabled: false,
  chatId: '',
  threadId: '',
  token: null,
  perKeyCooldownSec: 300,
  maxPerMinute: 20,
};

export interface ErrorContext {
  op?: string;
  ip?: string;
}

@Injectable()
export class ErrorReportService {
  private readonly log = new Logger(ErrorReportService.name);
  private cache: { at: number; cfg: ErrorReportingCfg } | null = null;
  private static readonly TTL_MS = 30_000;
  private readonly env = process.env.NODE_ENV ?? 'production';

  // Dedup + global token-bucket state (per-instance).
  private readonly seen = new Map<string, { lastSentAt: number; suppressed: number }>();
  private windowStart = 0;
  private windowCount = 0;

  constructor(
    private readonly registry: TenantRegistryService,
    private readonly config: ConfigService,
  ) {}

  private get multiTenant(): boolean {
    return String(this.config.get('MULTI_TENANT') ?? '').toLowerCase() === 'true';
  }

  private async readConfig(): Promise<ErrorReportingCfg> {
    if (!this.multiTenant) return EMPTY;
    try {
      const [rawCfg, tokenEnc] = await Promise.all([
        this.registry.getAppSetting('error_reporting'),
        this.registry.getAppSetting('error_bot_token'),
      ]);
      const token = decryptConfigSecret(tokenEnc);
      if (!rawCfg) return { ...EMPTY, token };
      const j = JSON.parse(rawCfg) as {
        enabled?: boolean;
        chatId?: string;
        topics?: Record<string, string>;
        throttle?: { perKeyCooldownSec?: number; maxPerMinute?: number };
      };
      const intOr = (v: unknown, def: number) => (Number.isFinite(Number(v)) ? Number(v) : def);
      return {
        enabled: !!j.enabled,
        chatId: typeof j.chatId === 'string' ? j.chatId.trim() : '',
        threadId: typeof j.topics?.[PROJECT_KEY] === 'string' ? j.topics[PROJECT_KEY].trim() : '',
        token,
        perKeyCooldownSec: intOr(j.throttle?.perKeyCooldownSec, 300),
        maxPerMinute: intOr(j.throttle?.maxPerMinute, 20),
      };
    } catch (e: any) {
      this.log.warn(`error-reporting config read failed: ${e.message}`);
      return EMPTY;
    }
  }

  private async getConfig(): Promise<ErrorReportingCfg> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < ErrorReportService.TTL_MS) return this.cache.cfg;
    const cfg = await this.readConfig();
    this.cache = { at: now, cfg };
    return cfg;
  }

  /** Report an error to Telegram. Fire-and-forget — safe to call from any path. */
  reportError(err: unknown, ctx: ErrorContext = {}): void {
    void this.deliver(err, ctx).catch(() => {});
  }

  private async deliver(err: unknown, ctx: ErrorContext): Promise<void> {
    const cfg = await this.getConfig();
    if (!cfg.enabled || !cfg.chatId || !cfg.token) return;

    const e =
      err instanceof Error
        ? err
        : new Error(typeof err === 'string' ? err : this.safeStringify(err));
    const name = e.name || 'Error';
    const message = e.message || '(no message)';
    const firstFrame = (e.stack?.split('\n')[1] ?? '').trim();

    const now = Date.now();
    const key = this.hashKey([PROJECT_KEY, name, firstFrame]);
    const gate = this.throttle(key, cfg.perKeyCooldownSec * 1000, cfg.maxPerMinute, now);
    if (!gate.pass) return;

    await this.post(cfg, this.buildMessage(name, message, ctx, e.stack, gate.suppressed, now));
  }

  /**
   * Report an error that originated on an EDGE station (relayed over the sync
   * channel, `POST /api/sync/error-report`). Same Telegram topic as this project,
   * but the message is prefixed with the station identity so on-call knows WHICH
   * monoblock. The edge already throttled; the cloud re-throttles per-station so a
   * misbehaving edge (or many stations) can't flood the group. Best-effort.
   */
  async reportEdgeError(
    stationLabel: string,
    p: { name?: string; message?: string; stack?: string; op?: string; at?: number },
  ): Promise<void> {
    const cfg = await this.getConfig();
    if (!cfg.enabled || !cfg.chatId || !cfg.token) return;

    const name = p.name || 'Error';
    const message = p.message || '(no message)';
    // `p.at` is edge-supplied (attacker-controlled with a stolen station token).
    // It must NEVER drive throttle timing: a monotonically-rising `at` would reset
    // the token-bucket window every call (bypassing maxPerMinute) AND, because this
    // service is a singleton, could poison `windowStart` far into the future and
    // permanently suppress the cloud's OWN error reports. Throttle on SERVER time;
    // use `at` for DISPLAY only, clamped to a sane window around now.
    const serverNow = Date.now();
    const displayAt =
      Number.isFinite(p.at) && Math.abs(Number(p.at) - serverNow) < 7 * 24 * 3600_000
        ? Number(p.at)
        : serverNow;
    const firstFrame = (p.stack?.split('\n')[0] ?? '').trim();

    // Station in the key → distinct stations never suppress each other.
    const key = this.hashKey(['edge', stationLabel, name, firstFrame]);
    const gate = this.throttle(key, cfg.perKeyCooldownSec * 1000, cfg.maxPerMinute, serverNow);
    if (!gate.pass) return;

    const text = this.buildMessage(
      name,
      message,
      { op: p.op },
      p.stack,
      gate.suppressed,
      displayAt,
      `azs-erp-edge · ${stationLabel}`,
    );
    await this.post(cfg, text);
  }

  /** Shared global per-minute gate (all keys, all stations). The document path
   *  (sendLogDocument) draws from the SAME window/count as throttle() below, so log
   *  documents and error messages together stay under the Telegram group's limit. */
  private globalMinuteGate(now: number, maxPerMinute: number): boolean {
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= maxPerMinute) return false;
    this.windowCount++;
    return true;
  }

  /** Per-key cooldown + global token-bucket. Returns whether this event may send
   *  now (and how many prior sends of the same key were suppressed meanwhile). */
  private throttle(
    key: string,
    cooldownMs: number,
    maxPerMinute: number,
    now: number,
  ): { pass: boolean; suppressed: number } {
    const prev = this.seen.get(key);
    if (prev && now - prev.lastSentAt < cooldownMs) {
      prev.suppressed++;
      return { pass: false, suppressed: 0 };
    }
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= maxPerMinute) return { pass: false, suppressed: 0 };
    this.windowCount++;
    const suppressed = prev?.suppressed ?? 0;
    this.seen.set(key, { lastSentAt: now, suppressed: 0 });
    return { pass: true, suppressed };
  }

  /** Send a sample error into this project's topic — bypasses dedup/throttle so a
   *  manual test always sends. Returns Telegram's real error on failure. */
  async sendTestError(): Promise<{ ok: boolean; error?: string }> {
    const cfg = await this.getConfig();
    if (!cfg.enabled) return { ok: false, error: 'Error hisobotlari admin panelida yoqilmagan' };
    const text = this.buildMessage(
      'TestError',
      'azs-erp-client error reporting ulanishini tekshirish',
      { op: 'test sendTestError()' },
      undefined,
      0,
      Date.now(),
    );
    return this.post(cfg, text);
  }

  /**
   * Send a log file (gzipped) as a Telegram DOCUMENT into this project's topic —
   * used by the edge "send logs to admin" feature (the edge ships the gz file over
   * the sync channel, the cloud relays it here). Bypasses the message dedup/throttle
   * (a manual, rare operator action, already rate-limited at the edge press + the
   * cloud per-station upload cap), but still respects the admin enable flag + token.
   * Best-effort; returns Telegram's real error so the operator sees why on failure.
   */
  async sendLogDocument(p: {
    filename: string;
    buffer: Buffer;
    caption: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const cfg = await this.getConfig();
    if (!cfg.enabled) return { ok: false, error: 'error_reporting_disabled' };
    if (!cfg.token) return { ok: false, error: 'error_bot_token_missing' };
    if (!cfg.chatId) return { ok: false, error: 'chat_id_missing' };
    // Draw from the SAME global per-minute budget the message path uses, so
    // documents + error messages together can't exceed the shared Telegram group's
    // rate limit (a 429 here would also drop concurrent error reports).
    if (!this.globalMinuteGate(Date.now(), cfg.maxPerMinute)) return { ok: false, error: 'rate_limited' };
    try {
      // Node 18+ globals: FormData + Blob + fetch. A Node Buffer is an
      // ArrayBufferView, so Blob copies its bytes correctly (honours byteOffset);
      // fetch derives the multipart boundary from the FormData automatically.
      const form = new FormData();
      form.set('chat_id', cfg.chatId);
      if (cfg.threadId) form.set('message_thread_id', cfg.threadId);
      form.set('caption', p.caption.slice(0, 1024)); // Telegram caption limit
      // Wrap in a fresh Uint8Array so the type is ArrayBuffer-backed (a Node Buffer
      // is typed ArrayBufferLike, which BlobPart rejects); the copy is a one-off.
      form.set('document', new Blob([new Uint8Array(p.buffer)], { type: 'application/gzip' }), p.filename);
      const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(60_000), // larger file → allow more time than a message
      });
      if (res.ok) return { ok: true };
      const body = (await res.json().catch(() => null)) as { description?: string } | null;
      return { ok: false, error: body?.description || `Telegram HTTP ${res.status}` };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? 'tarmoq xatosi' };
    }
  }

  private async post(cfg: ErrorReportingCfg, text: string): Promise<{ ok: boolean; error?: string }> {
    if (!cfg.token) return { ok: false, error: "error_bot_token sozlanmagan yoki ochib bo'lmadi (CONFIG_ENC_KEY?)" };
    if (!cfg.chatId) return { ok: false, error: 'chatId sozlanmagan' };
    try {
      const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfg.chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...(cfg.threadId ? { message_thread_id: Number(cfg.threadId) } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return { ok: true };
      const body = (await res.json().catch(() => null)) as { description?: string } | null;
      return { ok: false, error: body?.description || `Telegram HTTP ${res.status}` };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? 'tarmoq xatosi' };
    }
  }

  private buildMessage(
    name: string,
    message: string,
    ctx: ErrorContext,
    stack: string | undefined,
    suppressed: number,
    now: number,
    label: string = PROJECT_LABEL,
  ): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const lines = [
      `🛑 <b>${esc(label)}</b> · ${this.env}`,
      `<b>${esc(name)}</b>: ${esc(this.redact(message)).slice(0, 600)}`,
    ];
    if (ctx.op) lines.push(esc(ctx.op));
    const frames = this.topFrames(stack);
    if (frames) lines.push(`<code>${esc(this.redact(frames))}</code>`);
    const tail = [tashkentTime(now)];
    if (suppressed > 0) tail.push(`+${suppressed} marta takrorlandi`);
    lines.push(tail.join(' · '));
    let text = lines.join('\n');
    if (text.length > 3500) text = `${text.slice(0, 3500)}…`;
    return text;
  }

  private redact(s: string): string {
    return s.replace(
      /("?(?:password|passwd|token|secret|authorization|cookie|api[_-]?key|key)"?\s*[:=]\s*)("?)([^"\s,&}]+)/gi,
      (_m, lead, quote) => `${lead}${quote}***`,
    );
  }

  private topFrames(stack: string | undefined, n = 5): string {
    if (!stack) return '';
    return stack
      .split('\n')
      .slice(1, 1 + n)
      .map((l) => l.trim())
      .join('\n');
  }

  private hashKey(parts: string[]): string {
    let h = 5381;
    const s = parts.join('|');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h >>> 0);
  }

  private safeStringify(v: unknown): string {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
}
