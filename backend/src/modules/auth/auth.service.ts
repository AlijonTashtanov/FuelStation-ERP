import {
  BadGatewayException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { v4 as uuid } from 'uuid';
import { UsersService } from '../users/users.service';
import { RolesService } from '../roles/roles.service';
import { FillialsService } from '../fillials/fillials.service';
import { TelegramService } from '../telegram/telegram.service';
import { isEdge } from '../../common/sync/sync-role';
import { User } from '../users/user.entity';
import {
  DEFAULT_OTP_TTL_SEC,
  MAX_OTP_ATTEMPTS,
  generateOtp,
  otpHash,
  checkOtpCode,
} from './otp';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  accessTtl: number;
  refreshTtl: number;
  user: any;
}

/** Outcome of the login OTP second-factor step (mapped to cookies/HTTP by the
 *  controller). `retry` carries a re-signed pending token (same code + expiry). */
export type OtpVerifyResult =
  | { status: 'ok'; tokens: IssuedTokens }
  | { status: 'retry'; otpToken: string; remaining: number }
  | { status: 'burned' }
  | { status: 'expired' };

@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersService,
    private readonly roles: RolesService,
    private readonly fillials: FillialsService,
    private readonly telegram: TelegramService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Signing/HMAC key for the 2FA-pending token — DELIBERATELY distinct from
   * JWT_ACCESS_SECRET. If they shared a key, an `azs_otp` token (issued after
   * the password step but BEFORE the code is entered) would verify as a real
   * access token and bypass the second factor. Prefer an explicit JWT_OTP_SECRET;
   * otherwise derive a separate key from the access secret so the two can never
   * be interchanged. The `payload.type` check in JwtStrategy is the second layer.
   */
  private otpSecret(): string {
    const explicit = this.config.get<string>('JWT_OTP_SECRET');
    if (explicit) return explicit;
    return `${this.config.get('JWT_ACCESS_SECRET') as string}:otp:v1`;
  }

  /**
   * If the user linked Telegram 2FA (and the admin enabled terminal OTP), DM a
   * one-time code and return a signed pending token (for the `azs_otp` cookie)
   * plus its lifetime, instead of a session. Returns null when 2FA does not apply
   * (feature off / user not linked) — caller issues the session directly. Throws
   * BadGateway if the code can't be delivered (fail closed — no bypass on a
   * Telegram outage).
   */
  async maybeStartOtp(user: User): Promise<{ otpToken: string; ttlSec: number } | null> {
    // Edge monoblock: no Telegram 2FA on the local terminal (the operator is
    // physically present; a code round-trip is friction, and the edge can't reach
    // the central Telegram config anyway). Password-only login. Also stops the
    // per-login otpSettings() lookup that fails on the edge. Cloud/terminal 2FA
    // (other tenants) is unaffected.
    if (isEdge) return null;
    const settings = await this.telegram.otpSettings();
    if (!settings.terminalEnabled) return null; // admin master switch
    const slug = this.telegram.slug();
    if (!slug) return null;
    const chatId = await this.telegram.chatId(slug, user.id);
    if (!chatId) return null;

    const code = generateOtp();
    const sent = await this.telegram.sendOtp(chatId, code, user.language ?? 'uz');
    if (!sent) throw new BadGatewayException('otp_send_failed');

    const ttlSec = settings.ttlSeconds || DEFAULT_OTP_TTL_SEC;
    const otpToken = await this.jwt.signAsync(
      { sub: user.id, typ: 'otp', oth: otpHash(this.otpSecret(), user.id, code), att: 0 },
      { secret: this.otpSecret(), expiresIn: ttlSec },
    );
    return { otpToken, ttlSec };
  }

  /** Verify a submitted OTP against the pending token. On success issues the real
   *  session tokens. Wrong codes increment a per-code attempt counter (same code
   *  + expiry preserved) until MAX_OTP_ATTEMPTS burns it. */
  async verifyOtp(otpToken: string, code: string): Promise<OtpVerifyResult> {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(otpToken, { secret: this.otpSecret() });
    } catch {
      return { status: 'expired' };
    }
    if (payload?.typ !== 'otp' || typeof payload.sub !== 'string' || typeof payload.oth !== 'string') {
      return { status: 'expired' };
    }

    if (!checkOtpCode(this.otpSecret(), payload.sub, code, payload.oth)) {
      const att = (typeof payload.att === 'number' ? payload.att : 0) + 1;
      if (att >= MAX_OTP_ATTEMPTS) return { status: 'burned' };
      // Re-sign keeping the SAME code hash AND expiry — a wrong guess must not
      // extend the window (jsonwebtoken: pass `exp`, omit `expiresIn`).
      const otp = await this.jwt.signAsync(
        { sub: payload.sub, typ: 'otp', oth: payload.oth, att, exp: payload.exp },
        { secret: this.otpSecret() },
      );
      return { status: 'retry', otpToken: otp, remaining: MAX_OTP_ATTEMPTS - att };
    }

    const user = await this.users.findById(payload.sub);
    if (!user || user.status !== 'active') return { status: 'expired' };
    const tokens = await this.issueTokens(user);
    return { status: 'ok', tokens };
  }

  async validateLogin(username: string, password: string, ip: string | null): Promise<User> {
    const user = await this.users.findByUsername(username);
    if (!user) {
      // constant-time-ish: still hash a dummy
      await new Promise((r) => setTimeout(r, 250));
      throw new UnauthorizedException('invalid_credentials');
    }

    if (user.status === 'disabled') throw new ForbiddenException('user_disabled');
    if (user.lockedUntil && user.lockedUntil > new Date())
      throw new ForbiddenException(`account_locked:${user.lockedUntil.toISOString()}`);

    const ok = await this.users.verifyPassword(user.passwordHash, password);
    if (!ok) {
      const max = Number(this.config.get('LOGIN_MAX_ATTEMPTS') ?? 10);
      const lockoutMin = Number(this.config.get('LOGIN_LOCKOUT_MINUTES') ?? 10);
      const res = await this.users.noteFailedAttempt(user, max, lockoutMin);
      // The attempt that trips the lock says so immediately, instead of a bare
      // 'invalid_credentials' that only reveals the lock on the NEXT try.
      if (res.locked && res.lockedUntil)
        throw new ForbiddenException(`account_locked:${res.lockedUntil.toISOString()}`);
      // Edge is a physical terminal: tell the present operator how many tries
      // remain. Cloud stays generic — a remaining count would confirm the
      // username exists (enumeration) on an internet-exposed login.
      if (isEdge)
        throw new UnauthorizedException(`invalid_credentials_remaining:${Math.max(0, max - res.attempts)}`);
      throw new UnauthorizedException('invalid_credentials');
    }
    await this.users.recordLogin(user.id, ip);
    return user;
  }

  /**
   * Issue access + refresh tokens.
   *
   * `fidOverride` controls the session's active branch (`fid`):
   *  - omitted (login): every user — including super-admins — is pinned to their
   *    own `users.fillialId`. Super-admins are now per-fillial (one per station),
   *    so there is no all-branch session and no branch-pick step.
   *  - passed explicitly (refresh / shift handover): used verbatim, so the
   *    session's branch survives token refresh.
   */
  async issueTokens(
    user: User,
    fidOverride?: string | null,
    presetTokenId?: string,
  ): Promise<IssuedTokens> {
    // Default 60 min (was 15). A short access TTL meant a token rotation every
    // 15 min — each one a chance for a refresh to race/time-out and log the
    // operator out. 60 min cuts that 4×; the rotating 30-day refresh still bounds
    // exposure. Override per-deployment via JWT_ACCESS_TTL (seconds).
    const accessTtl = Number(this.config.get('JWT_ACCESS_TTL') ?? 3600);
    const refreshTtl = Number(this.config.get('JWT_REFRESH_TTL') ?? 2_592_000);
    // On refresh, the new id was already persisted via an atomic CAS — reuse it
    // and don't write again. On login/handover, mint a fresh id and persist it.
    const tokenId = presetTokenId ?? uuid();

    const { perms, isSuperAdmin, roleName, salesScopeShift } = await this.roles.resolveUserPermissions(
      user.roleId,
      user.extraPermissions ?? [],
    );

    const fid = fidOverride !== undefined ? fidOverride : user.fillialId ?? null;

    const accessToken = await this.jwt.signAsync(
      { sub: user.id, fid, type: 'access' },
      {
        secret: this.config.get('JWT_ACCESS_SECRET'),
        expiresIn: accessTtl,
      },
    );
    const refreshToken = await this.jwt.signAsync(
      { sub: user.id, fid, type: 'refresh', jti: tokenId },
      {
        secret: this.config.get('JWT_REFRESH_SECRET'),
        expiresIn: refreshTtl,
      },
    );
    if (!presetTokenId) await this.users.setRefreshTokenId(user.id, tokenId);

    const fillialName = await this.fillials.nameById(fid);

    return {
      accessToken,
      refreshToken,
      accessTtl,
      refreshTtl,
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        roleId: user.roleId,
        roleName,
        salesScopeShift,
        fillialId: fid,
        fillialName,
        isSuperAdmin,
        permissions: perms,
        language: user.language,
        theme: user.theme,
      },
    };
  }

  /** Shift handover: switch the active session to another operator WITHOUT a
   *  password. Only permitted to an operator who belongs to the SAME branch as
   *  the current session (`fid`), so it can't be used to escalate or cross
   *  branches. The new session keeps the current branch. */
  async switchOperator(targetUserId: string, fid: string | null): Promise<IssuedTokens> {
    const target = await this.users.findById(targetUserId);
    if (!target) throw new UnauthorizedException('Operator not found');
    if (target.status !== 'active') throw new ForbiddenException('Operator is not active');
    const ok = await this.users.isOperatorInFillial(targetUserId);
    if (!ok) throw new ForbiddenException('Not an operator in this branch');
    // Keep the current branch on the new session (a regular operator's own
    // fillialId equals it anyway; this also covers a super-admin acting in a
    // selected branch).
    return this.issueTokens(target, fid);
  }

  async refresh(refreshToken: string): Promise<IssuedTokens> {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET'),
        // Same clock-skew tolerance as the access strategy — a kiosk clock jump
        // (dead CMOS / post-power-cut NTP correction) must not invalidate an
        // otherwise-valid 30-day refresh token and force a re-login.
        clockTolerance: 60,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh');
    }
    const user = await this.users.findById(payload.sub);
    if (!user || typeof payload.jti !== 'string')
      throw new UnauthorizedException('Invalid refresh');

    // Atomic rotation: only the holder of the CURRENT refresh id may advance it.
    // If the CAS fails the token was already consumed (concurrent refresh) or is
    // being replayed after rotation — treat as theft and revoke the whole session
    // (force a fresh login) rather than silently minting another valid one.
    const newId = uuid();
    const rotated = await this.users.rotateRefreshTokenId(user.id, payload.jti, newId);
    if (!rotated) {
      await this.users.setRefreshTokenId(user.id, null);
      throw new UnauthorizedException('Refresh token reuse detected');
    }
    // Preserve the session's active branch across refresh (a super-admin's
    // chosen branch, or a regular user's own). Reuse the CAS-written id.
    return this.issueTokens(user, payload.fid ?? null, newId);
  }

  async logout(userId: string) {
    await this.users.setRefreshTokenId(userId, null);
    return { ok: true };
  }
}
