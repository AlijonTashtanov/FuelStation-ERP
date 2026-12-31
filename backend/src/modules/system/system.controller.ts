import { Body, Controller, Get, Post, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { writeFileSync } from 'fs';
import * as path from 'path';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { isEdge } from '../../common/sync/sync-role';
import { LogShipService, LogShipResult } from './log-ship.service';
import { SendLogsDto } from './dto/send-logs.dto';

/**
 * Edge app self-info + OTA controls for the Settings page. The backend runs as a
 * Tauri sidecar; its version is injected by the launcher (EDGE_APP_VERSION) and
 * the OTA install is owned by the Tauri shell — so "install update" here just
 * drops a request flag the shell's updater thread picks up (the SPA is served
 * over http and can't call Tauri APIs directly). Inert off-edge.
 */
@Controller('system')
export class SystemController {
  private readonly log = new Logger('System');

  constructor(
    private readonly config: ConfigService,
    private readonly logShip: LogShipService,
  ) {}

  /** Whether this edge can reach the cloud (sync endpoint + station token set).
   *  Gates the "send logs to admin" UI — off-edge / standalone hides it. */
  private syncConfigured(): boolean {
    const url = String(this.config.get('SYNC_CLOUD_URL') ?? '').trim();
    const token = String(this.config.get('STATION_TOKEN') ?? process.env.STATION_TOKEN ?? '').trim();
    return isEdge && !!url && !!token;
  }

  /** The admin OTA feed base (same one the Tauri updater polls). Derived from the
   *  station's cloud URL ({tenant}.<domain> → admin.<domain>); override EDGE_UPDATE_FEED.
   *  Null when neither is set. The admin is shared with the LPG app, so the path below
   *  names the petrol feed — the plain `/api/edge/update` answers with LPG versions. */
  private feedBase(): string | null {
    const env = String(this.config.get('EDGE_UPDATE_FEED') ?? '').trim();
    if (env) return env.replace(/\/+$/, '');
    const cloud = String(this.config.get('SYNC_CLOUD_URL') ?? '').trim();
    try {
      const h = new URL(cloud).host; // {tenant}.<domain>
      const apex = h.split('.').slice(1).join('.'); // <domain>
      if (apex) return `https://admin.${apex}`;
    } catch {
      /* no/invalid cloud url */
    }
    return null;
  }

  private version(): string | null {
    return String(this.config.get('EDGE_APP_VERSION') ?? process.env.EDGE_APP_VERSION ?? '') || null;
  }

  @Get('info')
  info(): { appVersion: string | null; isEdge: boolean; syncConfigured: boolean } {
    return { appVersion: this.version(), isEdge, syncConfigured: this.syncConfigured() };
  }

  /** Ask the admin feed whether a newer version is published for THIS version.
   *  200 → update available (+version); 204/anything else → up to date. Never
   *  throws to the client — offline just reports "up to date / unknown". */
  @Get('check-update')
  async checkUpdate(): Promise<{ current: string | null; latest: string | null; available: boolean; reachable: boolean }> {
    const current = this.version();
    const base = this.feedBase();
    if (!isEdge || !current || !base) return { current, latest: null, available: false, reachable: false };
    const url = `${base}/api/edge/petrol/update/windows-x86_64/x86_64/${encodeURIComponent(current)}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
      if (res.status === 200) {
        const body = (await res.json().catch(() => ({}))) as { version?: string };
        return { current, latest: body?.version ?? null, available: !!body?.version, reachable: true };
      }
      return { current, latest: current, available: false, reachable: true }; // 204 = up to date
    } catch {
      return { current, latest: null, available: false, reachable: false }; // offline
    }
  }

  /** Request the Tauri shell to run its OTA check NOW (shows the operator the
   *  "yangi versiya … yangilaysizmi?" prompt). Drops a flag file the updater
   *  thread polls; the actual download/install + relaunch is the shell's. */
  @Post('request-update')
  @RequirePermissions('settings.write')
  requestUpdate(): { ok: boolean } {
    if (!isEdge) return { ok: false };
    try {
      // process.cwd() is the edge data dir (the launcher runs the sidecar there).
      writeFileSync(path.join(process.cwd(), 'update.requested'), new Date().toISOString(), 'utf8');
      return { ok: true };
    } catch (e: any) {
      this.log.error(`could not write update request flag: ${e?.message ?? e}`);
      return { ok: false };
    }
  }

  /** Ship the last N days (1..7, default 1) of this station's daily edge + error
   *  logs to the admin Telegram topic (via the cloud relay). Manual, operator-
   *  triggered from Settings. */
  @Post('send-logs')
  @RequirePermissions('settings.write')
  async sendLogs(@Body() dto: SendLogsDto): Promise<LogShipResult> {
    return this.logShip.shipLogs(dto.days);
  }
}
