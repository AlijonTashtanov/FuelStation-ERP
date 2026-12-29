import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import type { Request, Response } from 'express';
import { breadcrumb } from '../diag/stall-recorder';

/**
 * Emits a one-line access log (`GET /api/... → 200 1234ms`) for HTTP requests
 * that exceed HTTP_SLOW_MS, so slow endpoints surface in `pm2 logs`. Fast
 * requests stay silent (polling during a fill would otherwise flood the log),
 * and errors are already logged by HttpExceptionFilter — this only fills the
 * "slow but successful" gap. Runs inside the tenant ALS scope, so the winston
 * tenant prefix is attached automatically.
 */
@Injectable()
export class HttpLoggerInterceptor implements NestInterceptor {
  private readonly log = new Logger('HTTP');
  private readonly slowMs = Number(process.env.HTTP_SLOW_MS || 1000);

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const start = Date.now();
    const req = ctx.switchToHttp().getRequest<Request>();
    breadcrumb(`http ${req.method} ${req.originalUrl}`); // for the stall recorder: what a stall was in
    return next.handle().pipe(
      tap(() => {
        const ms = Date.now() - start;
        if (ms < this.slowMs) return;
        const res = ctx.switchToHttp().getResponse<Response>();
        this.log.warn(`${req.method} ${req.originalUrl} → ${res.statusCode} ${ms}ms`);
      }),
    );
  }
}
