import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Origin/Referer CSRF guard for a cookie-based auth system.
 *
 * Auth lives in httpOnly cookies (`azs_at`/`azs_rt`), which the browser attaches
 * automatically — so a cross-site page could drive any state-changing request
 * unless we verify the request actually came from our own origin. SameSite=strict
 * was the ONLY mitigation before; this is the explicit, env-independent control.
 *
 * Rules (only state-changing methods are checked; GET/HEAD/OPTIONS pass):
 *  - If an `Origin` header is present it MUST match an allowed origin
 *    (CORS_ORIGINS, or the request's own Host for same-origin SPA serving).
 *  - Else if a `Referer` is present, its origin must match.
 *  - If neither is present, allow — browsers always send `Origin` on cross-site
 *    POST/PUT/PATCH/DELETE (incl. auto-submitting forms and fetch), so a CSRF
 *    attack can't reach here without a (rejected) Origin; the no-header case is a
 *    non-browser client (curl/health probe), which carries no ambient cookies.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowed: Set<string>;

  constructor(config: ConfigService) {
    this.allowed = new Set(
      (config.get<string>('CORS_ORIGINS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const method = String(req.method ?? '').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

    const origin = req.headers?.origin as string | undefined;
    if (origin) {
      if (this.isAllowed(origin, req)) return true;
      throw new ForbiddenException('Cross-origin request blocked');
    }

    const referer = (req.headers?.referer ?? req.headers?.referrer) as string | undefined;
    if (referer) {
      let refOrigin: string;
      try {
        const u = new URL(referer);
        refOrigin = `${u.protocol}//${u.host}`;
      } catch {
        throw new ForbiddenException('Invalid Referer');
      }
      if (this.isAllowed(refOrigin, req)) return true;
      throw new ForbiddenException('Cross-origin request blocked');
    }

    // No Origin and no Referer → not a browser-driven cross-site request.
    return true;
  }

  private isAllowed(origin: string, req: any): boolean {
    if (this.allowed.has(origin)) return true;
    // Same-origin: the SPA is served by this same process in production, so the
    // request's Origin equals its Host even when CORS_ORIGINS isn't configured.
    const host = req.headers?.host as string | undefined;
    if (host) {
      try {
        if (new URL(origin).host === host) return true;
      } catch {
        /* fall through */
      }
    }
    return false;
  }
}
