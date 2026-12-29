import mysql from 'mysql2/promise';
import { decryptConfigSecret } from '../crypto/config-secret.crypto';
import { isEdge } from '../sync/sync-role';
import { anydeskLine } from './anydesk-id';

/**
 * Standalone boot-failure → Telegram reporter for the terminal (azs-erp-client).
 *
 * The DI ErrorReportService is only wired AFTER NestFactory.create() succeeds, and
 * the process-level handlers in main.ts are registered after that too. So a failure
 * DURING bootstrap (e.g. ConfigModule's validateEnv rejecting a placeholder secret,
 * or the AppModule failing to init) never reaches Telegram. This module has NO Nest
 * dependencies — it reads the central error-reporting config straight from
 * `azs_erp_admin.app_settings` over a one-shot mysql2 connection and posts directly.
 *
 * Best-effort and time-boxed: never throws, never hangs the (already failing) boot.
 */

const PROJECT_KEY = 'client';
const PROJECT_LABEL = 'azs-erp-client';
const ENV = process.env.NODE_ENV ?? 'production';

const tashkentTime = (ms: number): string =>
  new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Tashkent' }) + ' (Toshkent)';

function redact(s: string): string {
  return s.replace(
    /("?(?:password|passwd|token|secret|authorization|cookie|api[_-]?key|key)"?\s*[:=]\s*)("?)([^"\s,&}]+)/gi,
    (_m, lead, quote) => `${lead}${quote}***`,
  );
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface BootCfg {
  enabled: boolean;
  chatId: string;
  threadId: string;
  token: string | null;
}

async function readConfig(): Promise<BootCfg | null> {
  // Single-DB deployments have no central config — nothing to read.
  if (String(process.env.MULTI_TENANT ?? '').toLowerCase() !== 'true') return null;
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.CENTRAL_DB || 'azs_erp_admin',
    connectTimeout: 4000,
  });
  try {
    const [rows] = await conn.query(
      "SELECT `key`, `value` FROM app_settings WHERE `key` IN ('error_reporting','error_bot_token')",
    );
    const m = new Map<string, string | null>();
    for (const r of rows as Array<{ key: string; value: string | null }>) m.set(r.key, r.value);
    const token = decryptConfigSecret(m.get('error_bot_token') ?? null);
    const raw = m.get('error_reporting');
    if (!raw) return { enabled: false, chatId: '', threadId: '', token };
    const j = JSON.parse(raw) as { enabled?: boolean; chatId?: string; topics?: Record<string, string> };
    return {
      enabled: !!j.enabled,
      chatId: typeof j.chatId === 'string' ? j.chatId.trim() : '',
      threadId: typeof j.topics?.[PROJECT_KEY] === 'string' ? j.topics[PROJECT_KEY].trim() : '',
      token,
    };
  } finally {
    await conn.end().catch(() => undefined);
  }
}

function buildMessage(err: unknown, op: string): string {
  const e = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const frames = (e.stack ?? '')
    .split('\n')
    .slice(1, 6)
    .map((l) => l.trim())
    .join('\n');
  const lines = [
    `🛑 <b>${PROJECT_LABEL}</b> · ${ENV} · BOOT FAILED`,
    `<b>${escapeHtml(e.name || 'Error')}</b>: ${escapeHtml(redact(e.message || '(no message)')).slice(0, 600)}`,
    escapeHtml(op),
  ];
  if (frames) lines.push(`<code>${escapeHtml(redact(frames))}</code>`);
  lines.push(tashkentTime(Date.now()));
  let text = lines.join('\n');
  if (text.length > 3500) text = `${text.slice(0, 3500)}…`;
  return text;
}

async function post(cfg: BootCfg, text: string): Promise<void> {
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
    signal: AbortSignal.timeout(8000),
  });
  // Drain so the socket can close; we don't act on the body.
  await res.text().catch(() => undefined);
}

/**
 * Edge (monoblock): there is no central DB and no Telegram secret on the station,
 * so relay the failure through the station's own sync channel — the same
 * `POST /api/sync/error-report` the winston EdgeErrorTransport uses at runtime.
 * The cloud prefixes the station identity, posts to the admin Telegram topic and
 * throttles per key, so a crash loop (one boot every 3–15 s) still yields one
 * message per cooldown, not one per attempt. Inert without a configured endpoint.
 * Before this, an edge boot failure was invisible: YOYILMA crash-looped 46 times
 * on 2026-10-01 and nobody was told.
 */
async function postEdge(err: unknown, op: string): Promise<void> {
  const cloudUrl = String(process.env.SYNC_CLOUD_URL ?? '').replace(/\/+$/, '');
  const token = String(process.env.STATION_TOKEN ?? '');
  if (!cloudUrl || !token) return;
  const e = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const code = (e as any)?.code ? ` (${String((e as any).code)})` : '';
  const frames = (e.stack ?? '')
    .split('\n')
    .slice(1, 6)
    .map((l) => l.trim())
    .join('\n');
  const base = redact(`${e.message || '(no message)'}${code}`);
  const ad = anydeskLine(); // the station's AnyDesk id as the last line (edge-error-transport.ts does the same)
  const res = await fetch(`${cloudUrl}/api/sync/error-report`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-tenant-code': String(process.env.SYNC_TENANT_CODE ?? '').trim().toLowerCase(),
      'x-fillial-code': String(process.env.SYNC_FILLIAL_CODE ?? '').trim(),
    },
    body: JSON.stringify({
      name: `BOOT FAILED · ${e.name || 'Error'}`,
      message: ad ? `${base.slice(0, 540)}\n${ad}` : base.slice(0, 800),
      stack: frames ? redact(frames) : undefined,
      op,
      at: Date.now(),
    }),
    signal: AbortSignal.timeout(8000),
  });
  await res.text().catch(() => undefined);
}

/**
 * Notify Telegram that boot failed, then resolve. AWAIT this before exiting the
 * process. Time-boxed to ~10s total so a hanging DB/Telegram call can't wedge a
 * crash-loop restart. Never throws.
 */
export async function reportBootFailure(err: unknown, op = 'bootstrap'): Promise<void> {
  try {
    await Promise.race([
      (async () => {
        if (isEdge) {
          await postEdge(err, op);
          return;
        }
        const cfg = await readConfig();
        if (!cfg || !cfg.enabled || !cfg.chatId || !cfg.token) return;
        await post(cfg, buildMessage(err, op));
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]);
  } catch {
    /* never let reporting mask or delay the original boot failure */
  }
}
