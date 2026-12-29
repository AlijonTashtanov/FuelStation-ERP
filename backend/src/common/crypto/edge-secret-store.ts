import { execFileSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { randomBytes } from 'crypto';
import * as path from 'path';
import { Logger } from '@nestjs/common';

/**
 * #2 at-rest protection of the edge's SECRETS (flag: `EDGE_PROTECT_SECRET=on`, default off).
 *
 * Windows only. The bundle .env ships secrets in plaintext; on first boot this
 * wraps ALL of them (see PROTECTED_KEYS: the DB key, the station token, the JWT
 * secrets, the bootstrap password) into a single DPAPI **LocalMachine** blob
 * (`config.dpapi`) as JSON, and STRIPS them from .env. Every later boot unwraps
 * the blob back into `process.env`. So .env then holds ONLY non-secret config
 * (URLs, codes, flags, port) — copying `.env` to another device reveals no secret
 * (not even the station token), and a copied `.env`/`config.dpapi` is useless off
 * this Windows install (DPAPI is machine-bound). Combined with #3 (hardware-bound
 * DB key) it takes two independent factors to move the encrypted DB off the box.
 *
 * Honest limit: a process running on THIS Windows install can still unwrap it —
 * this stops file-copy / off-box use / casual reading, not local code-exec.
 *
 * Backward-compatible: an older blob that wrapped a bare CONFIG_ENC_KEY (not JSON)
 * is read, then re-wrapped as JSON together with any secrets still in .env.
 *
 * No native dependency: PowerShell + System.Security.ProtectedData. MUST run
 * before ConfigModule validates (main.ts, before NestFactory.create).
 */
const log = new Logger('EdgeSecretStore');
const BLOB_NAME = 'config.dpapi';

/** Values wrapped into config.dpapi + stripped from .env. Two kinds:
 *  - SECRETS (must stay hidden): the DB key, station token, JWT keys, bootstrap pw.
 *  - TAMPER-SEALED config (not secret, but must not be operator-editable):
 *    LICENSE_ENFORCE + LICENSE_PUBLIC_KEY. Left in a plaintext .env, an operator
 *    could flip LICENSE_ENFORCE=off (kill the fill gate) or swap the pubkey to
 *    self-sign leases. In the DPAPI blob they win over any .env line the operator
 *    re-adds (dotenv never overrides an already-set process var), so a notepad
 *    edit no longer bypasses licensing. (A local admin scripting DPAPI on THIS
 *    box could still re-wrap a modified blob — the honest limit; compiling the
 *    pubkey into the exe is the stronger follow-up.)
 *  Everything else in .env stays plaintext (SYNC_*, flags, PORT). */
const PROTECTED_KEYS = [
  'CONFIG_ENC_KEY',
  'STATION_TOKEN',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'BOOTSTRAP_ADMIN_PASSWORD',
  'LICENSE_ENFORCE',
  'LICENSE_PUBLIC_KEY',
];

/** Secrets that are safe to REGENERATE if they are ever lost: the edge-local JWT
 *  signing keys. Regenerating only forces operators to log in again — no data is
 *  at risk. NEVER regenerate CONFIG_ENC_KEY (decrypts the DB) or STATION_TOKEN
 *  (the cloud must recognise it) — fabricating those would hide real corruption. */
const REGENERABLE = new Set(['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']);

/** Parse a `.env` file into a KEY=VALUE map (skips blanks/`#` comments). Reading
 *  the FILE directly — not just `process.env` — is what makes secret capture
 *  reliable: the launcher may not have exported every var, and relying on
 *  `process.env` alone is exactly what let a strip run before capture (data loss). */
function parseEnvFile(envPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(envPath)) return out;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return out;
}

/** Single-quote a path for a PowerShell string literal (escape embedded quotes). */
function psQuote(p: string): string {
  return `'${p.replace(/'/g, "''")}'`;
}

/** Run a PowerShell one-liner with NO stdin/stdout data — all payload passes
 *  through UTF8 files. Piping secrets via a console stream is fragile (the input
 *  codepage / OEM output encoding can silently mangle or empty the payload, which
 *  is what broke the DPAPI round-trip on a real station), so we avoid it entirely. */
function runPs(script: string): void {
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 10000,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

function dpapiProtect(plain: string, blobPath: string): void {
  // Plaintext goes in via a temp UTF8 file (deleted immediately) instead of stdin.
  const inTmp = `${blobPath}.in.tmp`;
  writeFileSync(inTmp, plain, 'utf8');
  try {
    runPs(
      `Add-Type -AssemblyName System.Security; ` +
        `$plain=[IO.File]::ReadAllText(${psQuote(inTmp)},[Text.Encoding]::UTF8); ` +
        `$b=[Text.Encoding]::UTF8.GetBytes($plain); ` +
        `$enc=[Security.Cryptography.ProtectedData]::Protect($b,$null,'LocalMachine'); ` +
        `[IO.File]::WriteAllBytes(${psQuote(blobPath)},$enc);`,
    );
  } finally {
    try {
      unlinkSync(inTmp);
    } catch {
      /* best-effort — ACL-locked data dir, overwritten next run */
    }
  }
}

function dpapiUnprotect(blobPath: string): string {
  // Plaintext comes back via a temp UTF8 file (deleted immediately) instead of stdout.
  const outTmp = `${blobPath}.out.tmp`;
  try {
    runPs(
      `Add-Type -AssemblyName System.Security; ` +
        `$enc=[IO.File]::ReadAllBytes(${psQuote(blobPath)}); ` +
        `$p=[Security.Cryptography.ProtectedData]::Unprotect($enc,$null,'LocalMachine'); ` +
        `[IO.File]::WriteAllText(${psQuote(outTmp)},[Text.Encoding]::UTF8.GetString($p),[Text.Encoding]::UTF8);`,
    );
    return existsSync(outTmp) ? readFileSync(outTmp, 'utf8') : '';
  } finally {
    try {
      unlinkSync(outTmp);
    } catch {
      /* best-effort */
    }
  }
}

/** Remove `KEY=...` lines for the given keys from a .env file, once the values are
 *  safely DPAPI-wrapped. Leaves every other (non-secret) line untouched. */
function stripEnvKeys(envPath: string, keys: string[]): void {
  if (!existsSync(envPath)) return;
  const set = new Set(keys);
  const kept = readFileSync(envPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => {
      const m = l.match(/^\s*([A-Za-z0-9_]+)\s*=/);
      return !(m && set.has(m[1]));
    })
    .join('\r\n');
  writeFileSync(envPath, kept, 'utf8');
}

/** Set/replace a single `KEY=value` line in the .env (used when secret protection
 *  is OFF — dev/standalone — so a rotated token still persists somewhere durable). */
function upsertEnvKey(envPath: string, key: string, value: string): boolean {
  try {
    const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
    let found = false;
    const out = lines.map((l) => {
      const m = l.match(/^\s*([A-Za-z0-9_]+)\s*=/);
      if (m && m[1] === key) {
        found = true;
        return `${key}=${value}`;
      }
      return l;
    });
    if (!found) out.push(`${key}=${value}`);
    writeFileSync(envPath, out.join('\r\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Durably update ONE protected secret at runtime (the edge's first-boot
 * STATION_TOKEN rotation persists the new token here). Updates process.env
 * immediately, then persists:
 *   - EDGE_PROTECT_SECRET on + a DPAPI blob present → rewrap the blob (JSON),
 *     VERIFYING the round-trip before trusting it, and NEVER overwriting an
 *     unreadable blob (that would destroy CONFIG_ENC_KEY/other secrets).
 *   - otherwise (protect off / no blob) → upsert the `.env` line.
 * Returns true only when the value is safely persisted. On failure the caller
 * leaves the rotation incomplete and retries next boot (the cloud's grace token
 * keeps the station authenticated meanwhile).
 */
export function updateEdgeSecret(key: string, value: string, dataDir: string = process.cwd()): boolean {
  process.env[key] = value; // immediate effect for the running process
  const envPath = path.join(dataDir, '.env');
  const blobPath = path.join(dataDir, BLOB_NAME);
  const protect = String(process.env.EDGE_PROTECT_SECRET ?? 'off').toLowerCase() === 'on';

  if (process.platform !== 'win32' || !protect || !existsSync(blobPath)) {
    return upsertEnvKey(envPath, key, value);
  }
  try {
    const plain = dpapiUnprotect(blobPath).trim();
    if (!plain.startsWith('{')) {
      log.error('updateEdgeSecret: blob unreadable/legacy — refusing to overwrite');
      return false; // never clobber an unreadable blob
    }
    const obj = JSON.parse(plain) as Record<string, unknown>;
    obj[key] = value;
    dpapiProtect(JSON.stringify(obj), blobPath);
    const back = JSON.parse(dpapiUnprotect(blobPath).trim()) as Record<string, unknown>;
    if (back[key] !== value) {
      log.error('updateEdgeSecret: round-trip verify FAILED — blob may be stale');
      return false;
    }
    return true;
  } catch (e: any) {
    log.error(`updateEdgeSecret failed: ${e?.message ?? e}`);
    return false;
  }
}

export function resolveEdgeConfigSecret(dataDir: string = process.cwd()): void {
  if (process.platform !== 'win32') return; // DPAPI is Windows-only
  const envPath = path.join(dataDir, '.env');
  // This runs at IMPORT time, BEFORE dotenv loads .env — so when the launcher
  // didn't export the flag (bare exe run without the Tauri shell), read it from
  // the .env file directly.
  const flag = process.env.EDGE_PROTECT_SECRET ?? parseEnvFile(envPath).EDGE_PROTECT_SECRET ?? 'off';
  if (String(flag).toLowerCase() !== 'on') return;

  const blobPath = path.join(dataDir, BLOB_NAME);
  const secrets: Record<string, string> = {};
  let needRewrap = false;
  // A blob that EXISTS but cannot be decrypted must freeze all writes: overwriting
  // it would destroy CONFIG_ENC_KEY (→ unrecoverable DB) and STATION_TOKEN. A
  // transient DPAPI/PowerShell failure then simply retries on the next boot.
  let blobUnreadable = false;

  // 1) Load from the blob: JSON (current) or a bare CONFIG_ENC_KEY (legacy).
  if (existsSync(blobPath)) {
    try {
      const plain = dpapiUnprotect(blobPath).trim();
      let parsed: Record<string, unknown> | null = null;
      if (plain.startsWith('{')) {
        try {
          parsed = JSON.parse(plain);
        } catch {
          /* not JSON — treat as legacy below */
        }
      }
      if (parsed && typeof parsed === 'object') {
        for (const k of PROTECTED_KEYS) if (parsed[k] != null) secrets[k] = String(parsed[k]);
      } else if (plain) {
        secrets.CONFIG_ENC_KEY = plain; // legacy single-secret blob → upgrade to JSON
        needRewrap = true;
      } else {
        blobUnreadable = true; // empty output → treat as unreadable, don't overwrite
      }
    } catch (e: any) {
      blobUnreadable = true;
      log.error(`DPAPI unprotect failed — freezing secret store to avoid loss: ${e?.message ?? e}`);
    }
  } else {
    needRewrap = true; // first run — secrets come from the plaintext .env
  }

  // 2) Fill any secret still missing from the .env FILE directly (authoritative on
  //    first run / legacy / reinstall), then from process.env as a backstop. A key
  //    found ANYWHERE means .env must eventually be stripped — but only AFTER it is
  //    captured (see step 5). Reading the FILE (not just process.env) is the fix
  //    for the loss that bricked a station.
  const fileEnv = parseEnvFile(envPath);
  for (const k of PROTECTED_KEYS) {
    const v = fileEnv[k] ?? process.env[k];
    if (!v) continue;
    if (secrets[k] == null) secrets[k] = v;
    needRewrap = true;
  }

  // 3) Self-heal: if an edge-local JWT signing key is STILL missing (lost by an
  //    older buggy strip, or a fresh .env that never had one), generate a fresh
  //    one so the app boots. Skipped when the blob is unreadable — those secrets
  //    may still live in the blob we just failed to open. Never touches
  //    CONFIG_ENC_KEY / STATION_TOKEN (real absence must surface, not be masked).
  if (!blobUnreadable) {
    for (const k of REGENERABLE) {
      if (secrets[k] == null) {
        secrets[k] = randomBytes(36).toString('base64');
        needRewrap = true;
        log.warn(`${k} was missing — generated a fresh edge-local secret (operators must re-login).`);
      }
    }
  }

  // 4) Expose to the backend (ConfigModule validate, JWT signing, sync auth, seed).
  for (const k of PROTECTED_KEYS) if (secrets[k] != null) process.env[k] = secrets[k];

  // 5) Persist: (re)wrap the FULL captured set as JSON, then strip from .env ONLY
  //    the keys we actually wrapped. A key we could NOT capture is left untouched —
  //    stripping an uncaptured key is what destroyed a station's secrets. Frozen
  //    when the blob is unreadable so a bad read can never clobber a good blob.
  if (!blobUnreadable && needRewrap && Object.keys(secrets).length) {
    try {
      dpapiProtect(JSON.stringify(secrets), blobPath);
      // VERIFY the round-trip BEFORE stripping: read the blob straight back and
      // confirm every captured secret decrypts to the exact same value. Only then
      // is it safe to remove the plaintext from .env. If DPAPI is broken on this
      // box (the blob won't decrypt), we KEEP the plaintext .env — the app then
      // boots from .env on every restart (no at-rest wrap, but never bricked).
      // This is the definitive guard against "boot 1 ok, boot 2 dead".
      let verified = false;
      try {
        const back = JSON.parse(dpapiUnprotect(blobPath).trim()) as Record<string, unknown>;
        verified = Object.keys(secrets).every((k) => back[k] === secrets[k]);
      } catch {
        verified = false;
      }
      if (verified) {
        stripEnvKeys(envPath, Object.keys(secrets));
        log.log(
          `wrapped ${Object.keys(secrets).length} secret(s) into config.dpapi (round-trip verified) and stripped them from .env`,
        );
      } else {
        log.error(
          'config.dpapi round-trip verification FAILED — DPAPI is unreliable on this machine. ' +
            'Keeping the plaintext .env so the app still boots (at-rest secret wrap disabled).',
        );
      }
    } catch (e: any) {
      // Never fail boot — keep the plaintext for this run, retry on next start.
      log.error(`DPAPI protect failed, keeping plaintext for now: ${e?.message ?? e}`);
    }
  }
}
