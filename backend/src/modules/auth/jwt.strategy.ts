import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { UsersService } from '../users/users.service';
import { RolesService } from '../roles/roles.service';
import { FillialsService } from '../fillials/fillials.service';

const cookieExtractor = (req: Request): string | null => {
  return req?.cookies?.['azs_at'] ?? null;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly users: UsersService,
    private readonly roles: RolesService,
    private readonly fillials: FillialsService,
  ) {
    super({
      // Cookie-only by design (see CLAUDE.md): the WS gateway + CSRF posture
      // depend on the token living in the httpOnly `azs_at` cookie, NOT in an
      // Authorization header. Do NOT re-add fromAuthHeaderAsBearerToken().
      jwtFromRequest: ExtractJwt.fromExtractors([cookieExtractor]),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_ACCESS_SECRET'),
      // Tolerate small clock skew (kiosk monoblocks with a dead CMOS battery, or
      // a clock that jumps after a power cut, then NTP-corrects). Without this,
      // even a few seconds of drift makes a valid token read as expired/not-yet-
      // valid → 401 → refresh → and if the refresh token also fails the clock
      // check, the operator is logged out for no real reason.
      jsonWebTokenOptions: { clockTolerance: 60 },
    });
  }

  async validate(payload: { sub: string; fid?: string | null; type?: string }) {
    // Only a genuine ACCESS token may authenticate a session. Without this, any
    // token signed with JWT_ACCESS_SECRET (e.g. the 2FA-pending `azs_otp` token,
    // which historically shared this secret) would be accepted — a full 2FA
    // bypass. OTP tokens now use a distinct secret AND carry typ:'otp', so they
    // fail here on both counts.
    if (payload.type !== 'access') throw new UnauthorizedException();

    const user = await this.users.findById(payload.sub);
    if (!user || user.status !== 'active') throw new UnauthorizedException();

    const { perms, isSuperAdmin, roleName, salesScopeShift } = await this.roles.resolveUserPermissions(
      user.roleId,
      user.extraPermissions ?? [],
    );

    // Active branch for this session: the token's `fid`, else the user's own
    // pinned branch. Super-admins are per-fillial now, so they fall back to
    // their own fillialId too — this also narrows any pre-deploy super-admin
    // token that was minted with `fid:null` to its branch on the next request.
    const fillialId = payload.fid ?? user.fillialId ?? null;
    const fillialName = await this.fillials.nameById(fillialId);

    return {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      roleId: user.roleId,
      roleName,
      salesScopeShift,
      fillialId,
      fillialName,
      isSuperAdmin,
      permissions: perms,
      language: user.language,
      theme: user.theme,
    };
  }
}
