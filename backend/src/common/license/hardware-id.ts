import { createHash } from 'crypto';
import { execSync } from 'child_process';
import { networkInterfaces } from 'os';

/**
 * Hardware fingerprint for license binding: sha256(MAC + machine-UUID). A lease
 * is issued for ONE fingerprint, so copying it (and the encrypted module) to a
 * different machine fails the bind → fills blocked. Computed once and cached;
 * the LicenseService also persists it to TerminalState.
 *
 * Sources are best-effort and tolerant: a missing source contributes an empty
 * string rather than throwing, so the box still produces a stable id from
 * whatever is available. Primary platform is Windows (monoblock).
 */
let cachedLegacy: string | null = null;
let cachedUuid: string | null = null;
let testOverride: string | null = null;

/** First non-internal, non-zero MAC address (lowercased), or ''. */
function firstMac(): string {
  const ifaces = networkInterfaces();
  const macs: string[] = [];
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] ?? []) {
      if (ni.internal) continue;
      const mac = (ni.mac || '').toLowerCase();
      if (mac && mac !== '00:00:00:00:00:00') macs.push(mac);
    }
  }
  // Sort for determinism (interface enumeration order is not guaranteed).
  macs.sort();
  return macs[0] ?? '';
}

/** An all-zero / placeholder UUID some OEM boards report — treat as unreadable so
 *  it never becomes a (non-unique) hardware factor. */
function isBlankUuid(u: string): boolean {
  const s = u.replace(/[^0-9a-fA-F]/g, '');
  return s.length === 0 || /^0+$/.test(s) || /^f+$/i.test(s);
}

/** Run one probe command, returning its trimmed stdout or '' on any failure. */
function probe(cmd: string, timeout: number): string {
  try {
    return execSync(cmd, { timeout, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

/**
 * Stable per-machine UUID. Windows: Win32_ComputerSystemProduct.UUID (CIM, with a
 * `wmic` fallback for boxes where PowerShell/CIM is slow or unavailable); Linux:
 * DMI product_uuid. Empty string only when EVERY source fails.
 *
 * This is RETRIED because the read is used to derive the edge DB key: a single
 * transient empty read (WMI not ready right after auto-login, PowerShell cold
 * start under AV) would otherwise change the derived key and make the encrypted
 * DB look corrupt on the very next boot. The DB-key path additionally records
 * which derivation created the DB, so a genuinely-unreadable UUID never silently
 * re-keys — but making the probe robust is the first line of defence.
 */
function machineUuid(): string {
  if (process.platform === 'win32') {
    // Extract a UUID-shaped token from whatever `wmic` prints (header + value).
    const fromWmic = (raw: string): string => {
      const m = raw.match(/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/);
      return m ? m[0] : '';
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const cim = probe(
        'powershell -NoProfile -NonInteractive -Command "(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID"',
        8000,
      );
      if (cim && !isBlankUuid(cim)) return cim;
      const wmic = fromWmic(probe('wmic csproduct get uuid', 8000));
      if (wmic && !isBlankUuid(wmic)) return wmic;
    }
    return '';
  }
  // Linux / other POSIX
  const out = probe('cat /sys/class/dmi/id/product_uuid 2>/dev/null', 4000);
  return isBlankUuid(out) ? '' : out;
}

/** Stable per-machine UUID, probed once and cached (the probe spawns PowerShell —
 *  must not run on every fingerprint call). */
function machineUuidCached(): string {
  if (cachedUuid == null) cachedUuid = machineUuid().toLowerCase();
  return cachedUuid;
}

/**
 * Hardware fingerprint for license binding.
 *
 * Preferred form (`bindSecret` given): `sha256(bindSecret | machine-UUID)`. The
 * bindSecret is a random per-install value the edge generates once and keeps in
 * its ENCRYPTED DB (TerminalState.bindSecret). Folding it in means a clone can't
 * reproduce the fingerprint just by spoofing the public MAC / SMBIOS UUID — it
 * must also exfiltrate the per-install secret, a much higher bar. MAC is
 * intentionally DROPPED here, so a new NIC / VPN / USB-modem / Hyper-V adapter
 * never changes the fingerprint and locks out a paid station. The random secret
 * also guarantees uniqueness even when the UUID source is empty/duplicated.
 *
 * Legacy form (no bindSecret — pre-provision only): `sha256(MAC | UUID)`.
 */
export function getHardwareFingerprint(bindSecret?: string | null): string {
  if (testOverride) return testOverride;
  if (bindSecret) {
    return createHash('sha256').update(`${bindSecret}|${machineUuidCached()}`).digest('hex');
  }
  if (cachedLegacy) return cachedLegacy;
  cachedLegacy = createHash('sha256').update(`${firstMac()}|${machineUuidCached()}`).digest('hex');
  return cachedLegacy;
}

/** The stable per-machine id (SMBIOS UUID, lowercased) — the hardware factor for
 *  binding the local DB key (see edge-db-key.ts). Empty string if unreadable, so
 *  callers can degrade gracefully rather than lock out a paid station. */
export function stableMachineId(): string {
  return machineUuidCached();
}

/** For tests: override the computed fingerprint (so a "different machine" can be
 *  simulated without real hardware). */
export function __setHardwareFingerprintForTest(fp: string | null): void {
  testOverride = fp;
  cachedLegacy = null;
}
