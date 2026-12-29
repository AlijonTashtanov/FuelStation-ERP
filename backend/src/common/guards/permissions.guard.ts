import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!required || required.length === 0) return true;

    const req = ctx.switchToHttp().getRequest();
    const user = req.user;
    if (!user) throw new ForbiddenException('No user');

    if (user.isSuperAdmin) return true;
    const granted: string[] = user.permissions || [];

    const ok = required.every(
      (perm) =>
        granted.includes('*.*') ||
        granted.includes(perm) ||
        granted.includes(perm.split('.')[0] + '.*'),
    );
    if (!ok) throw new ForbiddenException('Missing permission');
    return true;
  }
}
