import { hkdfSync } from 'crypto';
import { stableMachineId } from '../license/hardware-id';

/**
 * #3 hardware-bound DB key (flag: `EDGE_BIND_DB_HW=on`, default off).
 *
 * The edge SQLCipher key is `scrypt(secret, per-install-salt)`. Both the `.db`
 * and its random `.salt` sidecar live on disk, so copying BOTH (plus knowing
 * CONFIG_ENC_KEY) opens the DB on any machine. This folds the machine's stable
 * SMBIOS UUID into the secret first, so the derived key needs THIS box's UUID —
 * a `.db`+`.salt` copied to another machine will not open.
 *
 * IMPORTANT — determinism: whether the fold is applied must NOT silently vary
 * between boots. An intermittently-unreadable UUID (a slow WMI probe right after
 * auto-login) previously flipped the key from "hw-bound" to "plain" on the next
 * boot, which made the encrypted DB look corrupt (SQLITE_NOTADB) and triggered a
 * destructive self-heal. The DB-open path (tenant-connection.service.ts) now
 * RECORDS which derivation created the DB (a `.hwbind` marker) and passes an
 * explicit `hw` in, so this module never re-probes-and-guesses at open time.
 */

/** True when hardware binding is turned on for this process. */
export function hwBindEnabled(): boolean {
  return String(process.env.EDGE_BIND_DB_HW ?? 'off').toLowerCase() === 'on';
}

/**
 * Fold an explicit hardware id into the secret. `hw === ''` (unreadable UUID)
 * returns the plain secret unchanged, matching the "never lock out a paid box"
 * degradation — callers decide whether that degradation is safe (it is only safe
 * when the DB was ALSO created without the fold; see the `.hwbind` marker).
 */
export function foldHwSecret(secret: string, hw: string): Buffer | string {
  if (!hw) return secret;
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(secret), Buffer.from(hw), Buffer.from('azs-edge-db-hw-v1'), 32),
  );
}

/**
 * Legacy convenience: resolve the hardware id itself and fold it in when the flag
 * is on. Kept for callers that don't track the derivation decision. New code
 * should read the id once (stableMachineId) and use `foldHwSecret` explicitly so
 * the same value is used consistently within one boot.
 */
export function dbKeySecret(secret: string): Buffer | string {
  if (!hwBindEnabled()) return secret;
  return foldHwSecret(secret, stableMachineId());
}
