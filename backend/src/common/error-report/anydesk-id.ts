import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * The station's AnyDesk id, for the Telegram alert text — the on-call person reads the alert and connects
 * without looking the station up (user request 2026-11-11). Read ONCE per process, the first time it is
 * asked: the first `AnyDesk*` folder under ProgramData (installed client) or the user's AppData\Roaming
 * (portable / branded `AnyDesk-ad_xxx` client) whose `system.conf` carries `ad.anynet.id=`. Only that id is
 * taken — the file also holds the unattended-access password hash, which is never read into anything.
 * Never throws; a station without AnyDesk simply gets no line. No Nest dependencies (boot-report.ts uses it).
 */
let cached: { id: string; source: string } | null | undefined;

export function anydeskId(): { id: string; source: string } | null {
  if (cached !== undefined) return cached;
  cached = null;
  const roots = [process.env.ProgramData, process.env.APPDATA].filter((r): r is string => !!r);
  for (const root of roots) {
    let dirs: string[];
    try {
      dirs = readdirSync(root).filter((d) => /^anydesk/i.test(d));
    } catch {
      continue;
    }
    for (const d of dirs) {
      try {
        const m = /^ad\.anynet\.id=(\d{6,12})\s*$/m.exec(readFileSync(join(root, d, 'system.conf'), 'utf8'));
        if (m) {
          cached = { id: m[1]!, source: join(root, d) };
          return cached;
        }
      } catch {
        /* no system.conf in this folder, or unreadable — the next one */
      }
    }
  }
  return cached;
}

/** `AnyDesk: 1 124 955 332` (grouped as the AnyDesk window shows it), or null when the station has none. */
export function anydeskLine(): string | null {
  const a = anydeskId();
  return a ? `AnyDesk: ${a.id.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}` : null;
}
