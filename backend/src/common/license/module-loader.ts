import { createDecipheriv } from 'crypto';
import { readFileSync } from 'fs';
import { dirname } from 'path';
import * as NodeModule from 'module';

/**
 * Encrypted-protocol-module support (Faza C-4). The UZSG-1 protocol code is
 * shipped encrypted at rest (`*.enc`); at runtime the `contentKey` from the
 * signed lease decrypts it IN RAM and it is compiled via Node's module loader.
 * Plaintext is never written to disk.
 *
 * Honest limitation: software code-encryption is weak — the `contentKey` rides
 * inside the (readable, signed) lease and is recoverable on the machine. Its
 * real value is raising the bar against a plain file-copy, NOT determined RE.
 * Maximum protection = ESP32 (Faza E).
 *
 * Format: "menc1:<iv b64>:<ciphertext b64>:<authTag b64>", AES-256-GCM, key =
 * the raw 32 bytes of the base64 `contentKey`.
 */
const PREFIX = 'menc1';

function keyOf(contentKeyB64: string): Buffer {
  const k = Buffer.from(contentKeyB64, 'base64');
  if (k.length !== 32) throw new Error('contentKey must be 32 bytes (base64)');
  return k;
}

/** Decrypt an encrypted blob back to source. Throws on wrong key / tamper. */
export function decryptModuleSource(blob: string, contentKeyB64: string): string {
  const parts = blob.split(':');
  if (parts.length !== 4 || parts[0] !== PREFIX) throw new Error('bad enc format');
  const d = createDecipheriv('aes-256-gcm', keyOf(contentKeyB64), Buffer.from(parts[1]!, 'base64'));
  d.setAuthTag(Buffer.from(parts[3]!, 'base64'));
  return Buffer.concat([d.update(Buffer.from(parts[2]!, 'base64')), d.final()]).toString('utf8');
}

const cache = new Map<string, any>();

/** Decrypt an `*.enc` file with the lease contentKey and compile it in RAM,
 *  returning its `module.exports`. Cached per path. */
export function loadEncryptedModule(encPath: string, contentKeyB64: string): any {
  const cached = cache.get(encPath);
  if (cached) return cached;
  const blob = readFileSync(encPath, 'utf8');
  const source = decryptModuleSource(blob, contentKeyB64);
  // Compile the decrypted source as a CommonJS module without touching disk.
  const filename = encPath.replace(/\.enc$/, '.js');
  const m: any = new (NodeModule as any).Module(filename, module);
  m.filename = filename;
  m.paths = (NodeModule as any).Module._nodeModulePaths(dirname(filename));
  m._compile(source, filename);
  cache.set(encPath, m.exports);
  return m.exports;
}

/** True if the encrypted module at `encPath` decrypts cleanly with this key —
 *  used by the license gate to prove the machine holds the right contentKey. */
export function canUnlockModule(encPath: string, contentKeyB64: string | undefined | null): boolean {
  if (!contentKeyB64) return false;
  try {
    const blob = readFileSync(encPath, 'utf8');
    decryptModuleSource(blob, contentKeyB64);
    return true;
  } catch {
    return false;
  }
}
