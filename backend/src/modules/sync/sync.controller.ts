import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { StationTokenGuard, StationPrincipal } from './station-token.guard';
import { SyncIngestService, IngestEvent, IngestResult } from './sync-ingest.service';
import { SyncServerService, HeartbeatBody, PullResponse, LeaseResponse, EdgeErrorBody, LogUploadBody } from './sync-server.service';

/**
 * Cloud-side sync API for edge stations. Authenticated by STATION token (not the
 * cookie session) — hence @Public() (skips the cookie JwtAuthGuard) plus the
 * StationTokenGuard.
 *
 * Rate limit: a GENEROUS per-IP cap (600/min ≈ 10/s) instead of the default
 * 120/min. Legit sync is ~17/min/station (push 5s, pull 30s, heartbeat 20s), and
 * a post-downtime catch-up bursts a handful of batches — both well under 600. But
 * a compromised/stolen station token is no longer UNBOUNDED (the previous
 * @SkipThrottle removed all limiting): floods are capped, bounding the tenant-DB
 * write load + per-request central-DB credential lookup.
 */
@Public()
@Throttle({ default: { limit: 600, ttl: 60_000 } })
@UseGuards(StationTokenGuard)
@Controller('sync')
export class SyncController {
  constructor(
    private readonly ingest: SyncIngestService,
    private readonly server: SyncServerService,
  ) {}

  private station(req: any): StationPrincipal {
    return req.station as StationPrincipal;
  }

  @Post('ingest')
  async postIngest(
    @Req() req: any,
    @Body() body: { events?: IngestEvent[] },
  ): Promise<IngestResult> {
    const events = Array.isArray(body?.events) ? body.events : [];
    return this.ingest.ingest(this.station(req), events);
  }

  @Get('pull')
  async getPull(
    @Req() req: any,
    @Query('entity') entity: string,
    @Query('lastUpdatedAt') lastUpdatedAt?: string,
    @Query('lastId') lastId?: string,
    @Query('limit') limit?: string,
  ): Promise<PullResponse> {
    return this.server.pull(
      this.station(req),
      String(entity ?? ''),
      { lastUpdatedAt: lastUpdatedAt ?? null, lastId: lastId ?? null },
      Number(limit) || 200,
    );
  }

  @Get('pull-settings')
  async getPullSettings(@Req() req: any): Promise<{ settings: Record<string, unknown> | null }> {
    const settings = await this.server.pullSettings(this.station(req));
    return { settings };
  }

  @Get('lease')
  async getLease(@Req() req: any, @Query('hw') hw: string): Promise<LeaseResponse> {
    return this.server.fetchLease(this.station(req), String(hw ?? ''));
  }

  @Post('heartbeat')
  async postHeartbeat(@Req() req: any, @Body() body: HeartbeatBody): Promise<{ ok: true }> {
    await this.server.heartbeat(this.station(req), body ?? {});
    return { ok: true };
  }

  /** First-boot token rotation. Body field is named `token` (NOT `newToken`) so the
   *  AuditInterceptor's redaction list scrubs it from audit_log. */
  @Post('rotate-token')
  async postRotateToken(@Req() req: any, @Body() body: { token?: string }): Promise<{ ok: true }> {
    return this.server.rotateStationToken(this.station(req), String(body?.token ?? ''));
  }

  @Post('rotate-confirm')
  async postRotateConfirm(@Req() req: any): Promise<{ ok: true }> {
    return this.server.confirmStationToken(this.station(req));
  }

  @Post('error-report')
  async postErrorReport(@Req() req: any, @Body() body: EdgeErrorBody): Promise<{ ok: true }> {
    await this.server.reportEdgeError(this.station(req), body ?? {});
    return { ok: true };
  }

  /** Operator-triggered log-file relay: the edge ships a gzipped daily log; we
   *  forward it to the admin Telegram topic as a document. */
  @Post('log-upload')
  async postLogUpload(
    @Req() req: any,
    @Body() body: LogUploadBody,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.server.receiveLogUpload(this.station(req), body ?? {});
  }
}
