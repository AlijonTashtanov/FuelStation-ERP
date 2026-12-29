import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Restricts a route to super-admins only. Used for branch (fillial) management:
 * creating/updating/repointing a branch is topology-level and must not be
 * reachable with a mere operational permission like `settings.write` (an Admin
 * could otherwise provision a new branch — and with it a known-password
 * super-admin — escalating to full control).
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    if (!req.user?.isSuperAdmin) throw new ForbiddenException('Super-admin only');
    return true;
  }
}
