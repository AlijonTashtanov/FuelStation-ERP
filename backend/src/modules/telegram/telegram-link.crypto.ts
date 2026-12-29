import { createHmac } from 'crypto';

/**
 * Stateless, signed deep-link code that binds a Telegram `/start` to ONE terminal
 * user. Telegram caps the `start=` payload at 64 chars / `[A-Za-z0-9_-]`, so we
 * pack a compact tuple instead of a JWT:
 *
 *   t_<slug>_<userId>_<expMin>_<hmac16>
 *
 *   - `slug`    — tenant slug ([a-z0-9]); scopes the link to one tenant DB
 *   - `userId`  — terminal users.id (digits); the link targets exactly this user
 *   - `expMin`  — unix-minutes expiry (10-min TTL)
 *   - `hmac16`  — first 16 hex of HMAC-SHA256(CONFIG_ENC_KEY, "t_<slug>_<userId>_<expMin>")
 *
 * Keyed with CONFIG_ENC_KEY — the ONE secret shared across admin / CEO / terminal,
 * so the central bot webhook (CEO panel) can verify a code this terminal signed
 * without any extra shared state. The webhook recomputes the HMAC + checks expiry,
 * then upserts `telegram_links`.
 *
 * The verify half is mirrored byte-for-byte in azs-erp-ceo
 * (`server/telegram/link.ts: verifyTerminalLinkCode`) — KEEP THEM IN SYNC.
 */

const TTL_MIN = 10;

function key(): string | null {
  const s = process.env.CONFIG_ENC_KEY;
  return s && s.length >= 16 ? s : null;
}

function sign(payload: string): string {
  return createHmac('sha256', key()!).update(payload).digest('hex').slice(0, 16);
}

/** Build a signed link code for a terminal user, or null when CONFIG_ENC_KEY is
 *  unset (feature unavailable — caller reports `botConfigured:false`). */
export function signTerminalLinkCode(slug: string, userId: string): string | null {
  if (!key()) return null;
  const expMin = Math.floor(Date.now() / 60_000) + TTL_MIN;
  const base = `t_${slug}_${userId}_${expMin}`;
  return `${base}_${sign(base)}`;
}

/** Verify a code → { slug, userId } or null (bad format / expired / forged). */
export function verifyTerminalLinkCode(code: string): { slug: string; userId: string } | null {
  if (!key()) return null;
  const m = /^t_([a-z0-9-]+)_(\d{1,20})_(\d{1,12})_([0-9a-f]{16})$/.exec(code);
  if (!m) return null;
  const [, slug, userId, expMinStr, hmac] = m;
  if (Math.floor(Date.now() / 60_000) > Number(expMinStr)) return null;
  const expected = sign(`t_${slug}_${userId}_${expMinStr}`);
  if (expected.length !== hmac!.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ hmac!.charCodeAt(i);
  return diff === 0 ? { slug: slug!, userId: userId! } : null;
}
