import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Request, Response, CookieOptions } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { FillialsService } from '../fillials/fillials.service';
import { LoginDto, SwitchOperatorDto, VerifyOtpDto } from './dto/auth.dto';
import { OTP_COOKIE_MAX_SEC } from './otp';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { currentTenantDb } from '../../common/tenant/tenant-context';
import { effectiveFillialId } from '../fillials/fillial-context';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly fillials: FillialsService,
  ) {}

  private cookieOpts(maxAgeSec: number): CookieOptions {
    return {
      httpOnly: true,
      sameSite: (this.config.get('COOKIE_SAMESITE') as any) ?? 'strict',
      secure: this.config.get('COOKIE_SECURE') === 'true',
      domain: this.config.get('COOKIE_DOMAIN') || undefined,
      path: '/',
      maxAge: maxAgeSec * 1000,
    };
  }

  /** Public: which tenant this host resolves to — for the login UI badge. The
   *  tenant is bound by TenantMiddleware from the request Host, so it's correct
   *  both for a real subdomain (alijon.azs-erp.uz) AND the dev proxy Host-pin
   *  (VITE_DEV_TENANT_HOST). Single-DB mode → { multiTenant: false, slug: null }. */
  @Public()
  @Get('tenant')
  async tenant() {
    const mt = String(this.config.get('MULTI_TENANT') ?? '').toLowerCase() === 'true';
    const fillial = await this.edgeFillial();
    if (!mt) return { multiTenant: false, slug: null, fillial };
    const db = currentTenantDb();
    const slug = db ? db.replace(/_azs_erp$/, '') : null;
    return { multiTenant: true, slug, fillial };
  }

  /** On an edge monoblock, the single branch this terminal serves — so the login
   *  screen shows WHICH station this is (e.g. "MSI-FERGANA"). Null off-edge or on
   *  any error (login must never break because branding couldn't load). */
  private async edgeFillial(): Promise<{ name: string; code: string | null } | null> {
    if (String(this.config.get('SYNC_ROLE') ?? '').toLowerCase() !== 'edge') return null;
    try {
      const f = (await this.fillials.list())[0];
      return f ? { name: f.name, code: f.code ?? null } : null;
    } catch {
      return null;
    }
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.auth.validateLogin(dto.username, dto.password, req.ip ?? null);
    // Telegram 2FA: a linked user gets a one-time code instead of a session.
    const otp = await this.auth.maybeStartOtp(user);
    if (otp) {
      res.cookie('azs_otp', otp.otpToken, this.cookieOpts(otp.ttlSec));
      return { otpRequired: true };
    }
    const tokens = await this.auth.issueTokens(user);
    res.cookie('azs_at', tokens.accessToken, this.cookieOpts(tokens.accessTtl));
    res.cookie('azs_rt', tokens.refreshToken, this.cookieOpts(tokens.refreshTtl));
    return { user: tokens.user };
  }

  /**
   * Complete a Telegram-2FA login: validate the code from the `azs_otp` cookie
   * and, on success, issue the real session. Always 200 — the outcome is in the
   * body (so the re-signed pending cookie on a wrong guess is reliably sent, and
   * the axios 401-refresh interceptor never fires on a bad code).
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('verify-otp')
  @HttpCode(200)
  async verifyOtp(
    @Body() dto: VerifyOtpDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const otpToken = req.cookies?.['azs_otp'];
    if (!otpToken) return { error: 'otp_expired' };
    const result = await this.auth.verifyOtp(otpToken, dto.code);
    switch (result.status) {
      case 'ok':
        res.cookie('azs_at', result.tokens.accessToken, this.cookieOpts(result.tokens.accessTtl));
        res.cookie('azs_rt', result.tokens.refreshToken, this.cookieOpts(result.tokens.refreshTtl));
        res.clearCookie('azs_otp', { path: '/' });
        return { user: result.tokens.user };
      case 'retry':
        res.cookie('azs_otp', result.otpToken, this.cookieOpts(OTP_COOKIE_MAX_SEC));
        return { error: 'invalid_otp', remaining: result.remaining };
      case 'burned':
        res.clearCookie('azs_otp', { path: '/' });
        return { error: 'too_many_otp' };
      case 'expired':
      default:
        res.clearCookie('azs_otp', { path: '/' });
        return { error: 'otp_expired' };
    }
  }

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rt = req.cookies?.['azs_rt'];
    if (!rt) throw new UnauthorizedException();
    const tokens = await this.auth.refresh(rt);
    res.cookie('azs_at', tokens.accessToken, this.cookieOpts(tokens.accessTtl));
    res.cookie('azs_rt', tokens.refreshToken, this.cookieOpts(tokens.refreshTtl));
    return { user: tokens.user };
  }

  /** Shift handover — switch the active session to another same-branch operator
   *  WITHOUT a password. The picked operator becomes "logged in" (new cookies)
   *  so every subsequent action attributes to them. The open shift's on-duty
   *  operator is updated separately via POST /shifts/:id/handover, which the
   *  client calls FIRST (while still holding shifts.write). */
  @UseGuards(JwtAuthGuard)
  @RequirePermissions('shifts.write')
  @Post('switch-operator')
  @HttpCode(200)
  async switchOperator(
    @Body() dto: SwitchOperatorDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fid = effectiveFillialId();
    const tokens = await this.auth.switchOperator(dto.userId, fid);
    res.cookie('azs_at', tokens.accessToken, this.cookieOpts(tokens.accessTtl));
    res.cookie('azs_rt', tokens.refreshToken, this.cookieOpts(tokens.refreshTtl));
    return { user: tokens.user };
  }

  @UseGuards(JwtAuthGuard)
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser('id') userId: string, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(userId);
    res.clearCookie('azs_at', { path: '/' });
    res.clearCookie('azs_rt', { path: '/' });
    return { ok: true };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@CurrentUser() user: any) {
    return { user };
  }
}
