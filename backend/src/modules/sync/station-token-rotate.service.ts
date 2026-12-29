import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { existsSync, writeFileSync } from 'fs';
import * as path from 'path';
import { isEdge } from '../../common/sync/sync-role';
import { updateEdgeSecret } from '../../common/crypto/edge-secret-store';
import { readSyncConfig, SyncConfig } from './sync.config';
import { postJson } from './sync-http';

/**
 * FIRST-BOOT STATION TOKEN ROTATION (security hardening #2).
 *
 * The provisioning bundle (.env inside the downloaded zip) ships the STATION_TOKEN
 * in plaintext, and — because it is deterministic/reused — a LEAKED zip's token
 * stays valid forever. On its first boot a station now generates a fresh token,
 * tells the cloud to adopt it, and persists it into the DPAPI blob. The old token
 * (the one in every copy of the zip) is thereby retired.
 *
 * Crash-safety rests on the cloud's dual-token grace (StationTokenGuard accepts
 * the CURRENT or the PREVIOUS token):
 *   - rotate-token: cloud sets prev = current, current = new. A crash before we
 *     persist the new token just means next boot we re-present the OLD token,
 *     which still matches `prev`, and we retry — it always converges.
 *   - We only mark "rotated" AFTER the new token is durably persisted (verified
 *     DPAPI round-trip), so the marker never lies.
 *   - rotate-confirm (authed by the NEW token) drops the grace token, so the
 *     original zip token stops working. Delayed a few seconds so any in-flight
 *     old-token request drains first; re-attempted on every later boot until it
 *     sticks (idempotent).
 *
 * Gated to real provisioned edges (EDGE_PROTECT_SECRET=on) so a dev/standalone
 * box never rotates a token it doesn't durably own.
 */
@Injectable()
export class StationTokenRotateService implements OnApplicationBootstrap {
  private readonly log = new Logger('StationTokenRotate');
  private readonly cfg: SyncConfig;
  private readonly markerPath = path.join(process.cwd(), 'station-token.rotated');

  constructor(config: ConfigService) {
    this.cfg = readSyncConfig(config);
  }

  private get enabled(): boolean {
    const protect = String(process.env.EDGE_PROTECT_SECRET ?? 'off').toLowerCase() === 'on';
    return isEdge && protect && !!this.cfg.cloudUrl && !!this.cfg.stationToken;
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    if (existsSync(this.markerPath)) {
      // Already rotated in a prior boot — best-effort confirm to clear any grace
      // token left over from a crash between persist and confirm.
      void this.confirm();
      return;
    }
    void this.rotate();
  }

  /** A fresh 384-bit URL-safe token (64 chars) — same shape as the admin mints,
   *  so it passes the cloud's STATION_TOKEN_RE. */
  private mint(): string {
    return randomBytes(48).toString('base64url');
  }

  private async rotate(): Promise<void> {
    const newToken = this.mint();
    try {
      // Authenticated by the CURRENT token (headers() reads the live process.env,
      // which is still the old token at this point).
      await postJson(this.cfg, 'rotate-token', { token: newToken });
    } catch (e: any) {
      this.log.debug?.(`rotate skipped (offline?): ${e?.message ?? e}`);
      return; // no marker written → retried next boot; old token still valid
    }
    // Cloud now has current=new, prev=old. Persist the new token durably BEFORE
    // marking rotated. updateEdgeSecret also sets process.env.STATION_TOKEN, so
    // every already-constructed sync client immediately uses the new token.
    if (!updateEdgeSecret('STATION_TOKEN', newToken)) {
      this.log.error('rotated on cloud but could not persist new token — will retry next boot');
      return; // no marker; next boot re-presents old (matches prev) and retries
    }
    try {
      writeFileSync(this.markerPath, new Date().toISOString(), 'utf8');
    } catch (e: any) {
      this.log.error(`could not write rotate marker: ${e?.message ?? e}`);
      // Non-fatal: next boot will simply rotate again (converges).
    }
    this.log.log('station token rotated on first boot; confirming shortly');
    // Give in-flight old-token requests a moment to drain, then drop the grace.
    setTimeout(() => void this.confirm(), 10_000);
  }

  private async confirm(): Promise<void> {
    try {
      await postJson(this.cfg, 'rotate-confirm', {});
      this.log.debug?.('rotate confirmed — grace token cleared');
    } catch (e: any) {
      this.log.debug?.(`rotate-confirm skipped (offline?): ${e?.message ?? e}`);
    }
  }
}
