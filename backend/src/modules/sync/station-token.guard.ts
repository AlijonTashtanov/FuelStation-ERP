import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { TenantRegistryService } from '../../common/tenant/tenant-registry.service';
import { TenantDb } from '../../common/tenant/tenant-db';
import { runWithTenant } from '../../common/tenant/tenant-context';
import { decryptConfigSecret } from '../../common/crypto/config-secret.crypto';
import { Fillial } from '../fillials/fillial.entity';

/** Identity of the authenticated edge station, attached to the request. */
export interface StationPrincipal {
  tenantCode: string;
  tenantDb: string;
  fillialCode: string;
  fillialId: string;
  /** True when the request authenticated via the PREVIOUS (grace) token, not the
   *  current one — i.e. a first-boot rotation is still in flight. The rotate flow
   *  uses this to converge; normal endpoints ignore it. */
  viaPrev: boolean;
}

/** Constant-time secret comparison (hash to fixed length first — never leaks
 *  length, always equal-length buffers). Mirrors agent.gateway's check. */
function secretsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Authenticates an EDGE station's sync request (HTTP, not cookie). The station
 * sends:
 *   Authorization: Bearer <STATION_TOKEN>
 *   x-tenant-code:  <tenant slug>
 *   x-fillial-code: <branch code>
 * The token is checked (constant time) against that branch's encrypted secret in
 * the central `agent_credentials` table; the branch is then resolved to its
 * `fillialId` within the tenant DB and the principal attached to the request.
 *
 * Cloud-only: the cloud is the sync target. (On the edge there is no one to
 * authenticate.) Routes using it are @Public() so the cookie JwtAuthGuard is
 * skipped; CSRF passes because a server-to-server call carries no Origin.
 */
@Injectable()
export class StationTokenGuard implements CanActivate {
  private readonly log = new Logger('StationTokenGuard');

  constructor(
    private readonly registry: TenantRegistryService,
    private readonly tdb: TenantDb,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const auth = String(req.headers?.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const tenantCode = String(req.headers?.['x-tenant-code'] ?? '').trim().toLowerCase();
    const fillialCode = String(req.headers?.['x-fillial-code'] ?? '').trim();

    if (!/^[a-z0-9-]+$/.test(tenantCode)) throw new UnauthorizedException('bad tenant');
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(fillialCode)) throw new UnauthorizedException('bad fillial');
    if (!token) throw new UnauthorizedException('missing token');

    const tenantDb = await this.registry.resolve(tenantCode).catch(() => null);
    if (!tenantDb) throw new UnauthorizedException('unknown tenant');

    // Accept the CURRENT token or, during a first-boot rotation grace, the
    // PREVIOUS one — so a crash mid-rotation never locks the station out of sync.
    const { curEnc, prevEnc } = await this.registry
      .stationSecretsFor(tenantCode, fillialCode)
      .catch(() => ({ curEnc: null, prevEnc: null }));
    const cur = decryptConfigSecret(curEnc);
    const prev = decryptConfigSecret(prevEnc);
    if (!cur && !prev) {
      this.log.warn(`no/undecryptable station secret for ${tenantCode}/${fillialCode}`);
      throw new UnauthorizedException('no credential');
    }
    const matchCur = !!cur && secretsMatch(token, cur);
    const matchPrev = !matchCur && !!prev && secretsMatch(token, prev);
    if (!matchCur && !matchPrev) throw new UnauthorizedException('bad token');

    const fillial = await runWithTenant(tenantDb, async () => {
      const repo = await this.tdb.repo(Fillial);
      return repo.findOne({ where: { code: fillialCode } });
    }).catch((e: any) => {
      // The token was right: a lookup that THROWS is a fault of this server (e.g. the
      // tenant DB opened while dist/ was being rebuilt, 2026-12-29), not an unknown
      // branch. Say so in the log, or the station's 401 looks like a bad token.
      this.log.error(`branch lookup failed for ${tenantCode}/${fillialCode}: ${e?.message ?? e}`);
      return null;
    });
    if (!fillial) throw new UnauthorizedException('no such branch');

    const principal: StationPrincipal = {
      tenantCode,
      tenantDb,
      fillialCode,
      fillialId: fillial.id,
      viaPrev: matchPrev,
    };
    req.station = principal;
    return true;
  }
}
