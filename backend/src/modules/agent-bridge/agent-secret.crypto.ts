import { decryptConfigSecret } from '../../common/crypto/config-secret.crypto';

/**
 * Decrypt a per-fillial station-agent secret produced by azs-erp-admin. This is a
 * thin alias over the shared {@link decryptConfigSecret} (CONFIG_ENC_KEY,
 * AES-256-GCM, "v1:<iv>:<ct>:<tag>") — the agent secret and every other central
 * secret (e.g. the Telegram bot token) use the same scheme. Returns null on any
 * failure so the caller rejects cleanly.
 */
export function decryptAgentSecret(blob: string | null | undefined): string | null {
  return decryptConfigSecret(blob);
}
