import { Controller, Get, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LicenseService } from './license.service';
import { LicenseRefreshService } from './license-refresh.service';
import { isEdge } from '../../common/sync/sync-role';

interface LicenseStatusDto {
  ok: boolean;
  code: string;
  /** True only when THIS backend actually enforces (edge + LICENSE_ENFORCE=on).
   *  The frontend hard-block keys on `enforcing && !ok` — WITHOUT this a non-edge
   *  cloud/admin build (which returns ok:false, code:'none') would lock itself out. */
  enforcing: boolean;
  /** Station branch code (SYNC_FILLIAL_CODE) so the block screen can show the
   *  operator which station to quote to the administrator. */
  fillialCode: string | null;
  paidUntil: string | null;
  daysRemaining: number | null;
}

/**
 * Read-only license status for the frontend expiry popup AND the post-login
 * hard-block screen. Any authenticated user (no special permission — every
 * operator must see it). Edge-only in practice: non-edge short-circuits to
 * `none`+`enforcing:false` without touching the lease store.
 *
 * Exposes the subscription end + days remaining + station code — deliberately NO
 * billing / payment detail.
 */
@Controller('license')
export class LicenseController {
  constructor(
    private readonly license: LicenseService,
    private readonly refresh: LicenseRefreshService,
    private readonly config: ConfigService,
  ) {}

  @Get('status')
  async status(): Promise<LicenseStatusDto> {
    if (!isEdge) {
      return { ok: false, code: 'none', enforcing: false, fillialCode: null, paidUntil: null, daysRemaining: null };
    }
    const st = await this.license.getStatus();
    // Warn against the SUBSCRIPTION end (paidUntil), not effectiveExpiry — the
    // latter folds in the rolling ~7d offline-recheck window, which would read as
    // "expires in 7 days" forever while online.
    const paidUntil = st.claims?.paidUntil ? new Date(st.claims.paidUntil) : null;
    const daysRemaining =
      paidUntil && Number.isFinite(paidUntil.getTime())
        ? Math.ceil((paidUntil.getTime() - Date.now()) / 86_400_000)
        : null;
    return {
      ok: st.ok,
      code: st.code,
      enforcing: this.license.enforcing,
      fillialCode: String(this.config.get('SYNC_FILLIAL_CODE') ?? '') || null,
      paidUntil: paidUntil?.toISOString() ?? null,
      daysRemaining,
    };
  }

  /** Force an immediate cloud lease re-fetch (the block screen's "recheck" button),
   *  so a station unblocks the instant payment lands — no 6h wait. Returns the
   *  fresh status. Best-effort: offline just yields the unchanged status. */
  @Post('recheck')
  async recheck(): Promise<LicenseStatusDto> {
    if (isEdge) await this.refresh.refreshNow();
    return this.status();
  }
}
