import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';
import type { Request } from 'express';
import { ErrorReportService } from './error-report.service';

/**
 * Reports uncaught request errors to the Telegram error topic, then RE-THROWS so the
 * existing HttpExceptionFilter still formats the HTTP response. Only 5xx / non-HTTP
 * errors are reported — 4xx (validation, auth, not-found) are expected and skipped.
 */
@Injectable()
export class ErrorReportInterceptor implements NestInterceptor {
  constructor(private readonly reporter: ErrorReportService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err) => {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        if (status >= 500) {
          const req = context.switchToHttp().getRequest<Request>();
          const ip =
            (req?.headers?.['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
            (req?.headers?.['x-real-ip'] as string | undefined) ||
            req?.ip;
          const op = req ? `${req.method} ${req.originalUrl}` : undefined;
          this.reporter.reportError(err, { op, ip });
        }
        return throwError(() => err);
      }),
    );
  }
}
