import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { Request } from 'express';
import { AuditService } from '../../modules/audit/audit.service';

const SKIP_METHODS = new Set(['GET', 'OPTIONS', 'HEAD']);
// /api/sync/* is high-volume edge→cloud traffic authenticated by station token
// (not a user) — auditing every ingest batch would balloon audit_log with
// duplicated synced data. The sync ledger + station status already track it.
const SKIP_PATHS = ['/api/auth/refresh', '/api/auth/verify-otp', '/api/realtime', '/api/sync'];
// The fill dialog's auto-Sbros keep-alive (every 20 s while open) — not a user action.
// Same for the «Kolonka ulash» window's repeating pump search.
const SKIP_SUFFIXES = ['/auto-sbros-hold', '/columns/scan-dart'];

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (
      SKIP_METHODS.has(req.method) ||
      SKIP_PATHS.some((p) => req.path.startsWith(p)) ||
      SKIP_SUFFIXES.some((s) => req.path.endsWith(s))
    ) {
      return next.handle();
    }
    const start = Date.now();
    return next.handle().pipe(
      tap(() => {
        const userId = (req as any).user?.id ?? null;
        const username = (req as any).user?.username ?? 'anonymous';
        this.audit
          .write({
            userId,
            username,
            method: req.method,
            path: req.originalUrl,
            ip: req.ip,
            userAgent: req.headers['user-agent']?.toString().slice(0, 255),
            durationMs: Date.now() - start,
            payload: this.safePayload(req.body),
          })
          .catch(() => {});
      }),
    );
  }

  private safePayload(body: any) {
    if (!body) return null;
    const c = { ...body };
    for (const k of [
      'password',
      'oldPassword',
      'newPassword',
      'token',
      'refreshToken',
    ]) {
      if (k in c) c[k] = '***';
    }
    try {
      return JSON.stringify(c).slice(0, 4000);
    } catch {
      return null;
    }
  }
}
