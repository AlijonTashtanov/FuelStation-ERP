import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';

/**
 * Decrypt a secret produced by azs-erp-admin's `security/secrets.ts` (the central
 * `azs_erp_admin` control plane). MUST stay byte-for-byte compatible with it:
 *   - key  = scrypt(CONFIG_ENC_KEY, "azs-erp-config-v1", 32)   [same master key]
 *   - blob = "v1:<iv b64>:<ciphertext b64>:<authTag b64>"      [AES-256-GCM]
 * CONFIG_ENC_KEY is the single shared secret the admin + CEO + terminal apps all
 * hold; a DB dump alone is useless without it. Used here to decrypt central
 * values the terminal reads (station-agent secrets, the Telegram bot token, …).
 * Returns null on any failure (missing key / wrong key / corrupt blob) so callers
 * reject cleanly.
 */
/** True when CONFIG_ENC_KEY is present + long enough to derive a key — lets
 *  callers tell "key missing" apart from "wrong key / corrupt blob". */
export function hasConfigEncKey(): boolean {
  const s = process.env.CONFIG_ENC_KEY;
  return !!s && s.length >= 16;
}

/** The AES key is scrypt(CONFIG_ENC_KEY, fixed salt) — the same input every call,
 *  so the same output. scrypt is ~40 ms of SYNCHRONOUS CPU, and the cloud's
 *  StationTokenGuard decrypts on every sync request (heartbeat, pull, push from
 *  every station), stalling the event loop under everything else in flight.
 *  Derive once per master key and reuse; keyed on the master string so a late
 *  env unwrap (edge DPAPI) still derives from the right value. */
let derived: { master: string; key: Buffer } | null = null;
function derivedKey(master: string): Buffer {
  if (!derived || derived.master !== master) {
    derived = { master, key: scryptSync(master, 'azs-erp-config-v1', 32) };
  }
  return derived.key;
}

/** Encrypt a secret into the SAME `v1:iv:ct:tag` format azs-erp-admin uses, so a
 *  value the cloud writes to the central `agent_credentials` (a rotated station
 *  token) decrypts identically in the admin panel. Byte-compatible with admin's
 *  `security/secrets.ts` encryptSecret. Throws if CONFIG_ENC_KEY is unusable. */
export function encryptConfigSecret(plain: string): string {
  const s = process.env.CONFIG_ENC_KEY;
  if (!s || s.length < 16) throw new Error('CONFIG_ENC_KEY must be set (at least 16 chars)');
  const key = derivedKey(s);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  return `v1:${iv.toString('base64')}:${ct.toString('base64')}:${tag.toString('base64')}`;
}

export function decryptConfigSecret(blob: string | null | undefined): string | null {
  if (!blob) return null;
  const s = process.env.CONFIG_ENC_KEY;
  if (!s || s.length < 16) return null;
  try {
    const parts = blob.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const key = derivedKey(s);
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1]!, 'base64'));
    d.setAuthTag(Buffer.from(parts[3]!, 'base64'));
    return Buffer.concat([d.update(Buffer.from(parts[2]!, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
