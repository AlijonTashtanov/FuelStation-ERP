import { Body, Controller, Get, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { StatisticsService, Bucket } from './statistics.service';
import { ExportService, ChartKey, ExportLabels } from './export.service';
import { StationPolicyService, fmtLocal } from '../station-policy/station-policy.service';
import { StatisticsHiddenGuard } from '../station-policy/station-policy.guard';

// StatisticsHiddenGuard: 403 `statistics_hidden` on every route here while the
// owner's station policy hides the Statistics page (inert otherwise).
@Controller('statistics')
@UseGuards(JwtAuthGuard, PermissionsGuard, StatisticsHiddenGuard)
export class StatisticsController {
  constructor(
    private readonly svc: StatisticsService,
    private readonly exp: ExportService,
    private readonly policy: StationPolicyService,
  ) {}

  /** Parse the requested window and clamp its start to the owner's history
   *  floor (StationPolicyService) — the one place for every route here, the
   *  Excel exports included. No-op without a policy / on the cloud. */
  private async range(from: string, to: string): Promise<{ from: Date; to: Date }> {
    return { from: await this.policy.clampFrom(new Date(from)), to: new Date(to) };
  }

  /** The window start as the export labels/filename print it: the caller's own
   *  string unless the floor moved it (then the clamped moment, canonical). */
  private fromLabel(raw: string, from: Date): string {
    const t = from.getTime();
    return !isNaN(t) && t !== new Date(raw).getTime() ? fmtLocal(from) : raw;
  }

  @Get('sales')
  @RequirePermissions('statistics.read')
  async sales(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('bucket') bucket: Bucket = 'day',
    @Query('columnId') columnId?: string,
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.salesOverTime({
      ...(await this.range(from, to)), bucket, columnId, shiftId,
    });
  }

  @Get('columns')
  @RequirePermissions('statistics.read')
  async columns(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.columnsRanking({ ...(await this.range(from, to)), shiftId });
  }

  @Get('payment-split')
  @RequirePermissions('statistics.read')
  async payments(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.paymentSplit({ ...(await this.range(from, to)), shiftId });
  }

  @Get('pnl')
  @RequirePermissions('statistics.read')
  async pnl(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.pnl({ ...(await this.range(from, to)), shiftId });
  }

  @Get('shifts')
  @RequirePermissions('statistics.read')
  async shifts(@Query('from') from: string, @Query('to') to: string) {
    return this.svc.shiftsSummary(await this.range(from, to));
  }

  @Get('cash-flow')
  @RequirePermissions('statistics.read')
  async cashFlow(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('bucket') bucket: Bucket = 'day',
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.cashFlow({ ...(await this.range(from, to)), bucket, shiftId });
  }

  @Get('tank')
  @RequirePermissions('statistics.read')
  async tankChart(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('bucket') bucket: Bucket = 'day',
  ) {
    return this.svc.tankChart({ ...(await this.range(from, to)), bucket });
  }

  /** Full statistics workbook — one sheet per section (KPI summary, sales,
   *  columns, payment split, expense categories, cash flow, tank flow, shifts)
   *  with proper number formatting and totals rows. No charts (use POST for
   *  chart embedding). */
  @Get('export/full.xlsx')
  @RequirePermissions('statistics.read')
  async exportFullXlsx(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('bucket') bucket: Bucket = 'day',
    @Query('shiftId') shiftId: string | undefined,
    @Res() res: Response,
  ) {
    const r = await this.range(from, to);
    const data = await this.svc.buildFullReport({ ...r, bucket, shiftId });
    const fromLabel = this.fromLabel(from, r.from);
    const buf = await this.exp.toFullStatsExcel(data, { from: fromLabel, to, bucket });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="azs-stats-${fromLabel}_${to}.xlsx"`,
    );
    res.end(buf);
  }

  /** Same as the GET variant but accepts chart PNGs in the request body, which
   *  the frontend captures from its Recharts components via html-to-image. The
   *  embedded images become a "Charts" sheet right after Summary. POST is used
   *  so the body can be larger than a URL — 6 PNGs at base64 can easily exceed
   *  100 KB. */
  @Post('export/full.xlsx')
  @RequirePermissions('statistics.read')
  async exportFullXlsxWithCharts(
    @Body()
    body: {
      from: string;
      to: string;
      bucket?: Bucket;
      shiftId?: string;
      charts?: Partial<Record<ChartKey, string>>;
      labels?: Partial<ExportLabels>;
    },
    @Res() res: Response,
  ) {
    const bucket = body.bucket ?? 'day';
    const r = await this.range(body.from, body.to);
    const data = await this.svc.buildFullReport({ ...r, bucket, shiftId: body.shiftId });
    const fromLabel = this.fromLabel(body.from, r.from);
    const buf = await this.exp.toFullStatsExcel(
      data,
      { from: fromLabel, to: body.to, bucket },
      body.charts,
      body.labels,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="azs-stats-${fromLabel}_${body.to}.xlsx"`,
    );
    res.end(buf);
  }
}
