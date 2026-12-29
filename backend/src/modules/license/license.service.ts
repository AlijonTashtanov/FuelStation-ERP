import { ForbiddenException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KeyObject, randomBytes } from 'crypto';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';
import { TerminalState } from '../fillials/terminal-state.entity';
import { getHardwareFingerprint } from '../../common/license/hardware-id';
import { isEdge } from '../../common/sync/sync-role';
import { loadPublicKey, verifyLeaseJwt } from '../../common/license/lease.crypto';
import { canUnlockModule } from '../../common/license/module-loader';
import { LeaseClaims, LicenseStatus } from '../../common/license/lease.types';

/** Clock-skew tolerance for anti-rollback (ms). NTP corrections shouldn't trip
 *  the rollback check; a deliberate wind-back beyond this is rejected. */
const ROLLBACK_SKEW_MS = 60 * 60 * 1000; // 1h

/**
 * License enforcement core (edge). Holds a cloud-signed, hardware-bound,
 * time-limited lease and decides whether pump fills are allowed.
 *
 * Gated by `LICENSE_ENFORCE` (default off): off → `assertCanFill()` is a no-op
 * (existing deployments unaffected). On → a fill is blocked unless the lease is
 * valid (signature ok + hardware matches + not expired + clock not wound back).
 */
@Injectable()
export class LicenseService implements OnApplicationBootstrap {
  private readonly log = new Logger('License');
  private readonly enforce: boolean;
  private readonly encryptModule: boolean;
  private readonly moduleEncPath: string;
  private publicKey: KeyObject | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly conn: TenantConnectionService,
  ) {
    this.enforce = ['on', 'true', '1'].includes(String(config.get('LICENSE_ENFORCE') ?? '').toLowerCase());
    this.encryptModule = ['on', 'true', '1'].includes(String(config.get('LICENSE_ENCRYPT_MODULE') ?? '').toLowerCase());
    this.moduleEncPath = String(config.get('LICENSE_MODULE_ENC_PATH') ?? '');
    const pub = config.get<string>('LICENSE_PUBLIC_KEY');
    if (pub) {
      try {
        this.publicKey = loadPublicKey(pub);
      } catch (e: any) {
        this.log.error(`LICENSE_PUBLIC_KEY invalid: ${e.message}`);
      }
    }
  }

  get enforcing(): boolean {
    return this.enforce;
  }

  async onApplicationBootstrap(): Promise<void> {
    // Capture the hardware fingerprint once (needed only when this box enforces
    // licensing or is an edge that requests leases). Skipped otherwise so a
    // plain cloud/legacy deployment never runs the hardware probe.
    if (this.enforce || isEdge) {
      try {
        await this.ensureFingerprint();
      } catch (e: any) {
        this.log.warn(`fingerprint capture failed: ${e.message}`);
      }
    }
    if (this.enforce && !this.publicKey) {
      this.log.error('LICENSE_ENFORCE is on but LICENSE_PUBLIC_KEY is missing/invalid — all fills will be blocked.');
    }
  }

  private repo() {
    return this.conn.getSync(this.conn.fallbackDb).getRepository(TerminalState);
  }

  private async state(): Promise<TerminalState> {
    const repo = this.repo();
    let s = await repo.findOne({ where: { id: 1 } });
    if (!s) s = await repo.save(repo.create({ id: 1 }));
    return s;
  }

  /** Ensure the per-install bindSecret exists (random, generated once, stored
   *  only in this ENCRYPTED edge DB) and return it. Folded into the fingerprint
   *  so a clone can't reproduce it by spoofing public MAC/UUID. */
  private async ensureBindSecret(s: TerminalState): Promise<string> {
    if (s.bindSecret) return s.bindSecret;
    const secret = randomBytes(32).toString('hex');
    await this.repo().update({ id: 1 }, { bindSecret: secret });
    s.bindSecret = secret;
    return secret;
  }

  /** Ensure the machine fingerprint is captured + persisted; returns it. */
  async ensureFingerprint(): Promise<string> {
    const s = await this.state();
    const secret = await this.ensureBindSecret(s);
    const fp = getHardwareFingerprint(secret);
    if (s.hardwareFingerprint !== fp) {
      await this.repo().update({ id: 1 }, { hardwareFingerprint: fp });
    }
    return fp;
  }

  /** The fingerprint the cloud should bind this station's lease to (edge → cloud
   *  /sync/lease). Same value getStatus() checks the lease against. */
  async getFingerprint(): Promise<string> {
    const s = await this.state();
    const secret = await this.ensureBindSecret(s);
    return getHardwareFingerprint(secret);
  }

  /** Drop the stored lease (online hard-revoke from the authority). The next fill
   *  is blocked immediately rather than riding out the offline-grace window. */
  async clearLease(): Promise<void> {
    await this.repo().update({ id: 1 }, { leaseJwt: null, leaseExpiresAt: null });
  }

  /** Compute current license status (and advance the monotonic clock). */
  async getStatus(): Promise<LicenseStatus> {
    const s = await this.state();
    const now = new Date();

    // Monotonic anti-rollback: persist the high-water time; a wind-back past the
    // skew is treated as an attack regardless of lease validity.
    const rolledBack = s.lastSeenAt != null && now.getTime() < s.lastSeenAt.getTime() - ROLLBACK_SKEW_MS;
    // Advance the high-water clock, but CAP a single forward step at the skew so a
    // transient forward glitch (NTP overshoot / BIOS jump to the future) can't
    // poison lastSeenAt far ahead and permanently brick the station on rollback.
    // A genuinely long offline gap simply catches up over several calls.
    if (!s.lastSeenAt) {
      await this.repo().update({ id: 1 }, { lastSeenAt: now });
    } else if (now.getTime() > s.lastSeenAt.getTime()) {
      const capped = Math.min(now.getTime(), s.lastSeenAt.getTime() + ROLLBACK_SKEW_MS);
      await this.repo().update({ id: 1 }, { lastSeenAt: new Date(capped) });
    }

    if (!s.leaseJwt) return this.fail('none', null);
    if (!this.publicKey) return this.fail('bad_sig', null, 'no public key');

    const claims = verifyLeaseJwt(s.leaseJwt, this.publicKey);
    if (!claims) return this.fail('bad_sig', null);

    if (rolledBack) return this.fail('rollback', claims, 'clock wound back');

    const localFp = getHardwareFingerprint(s.bindSecret);
    if (claims.hwFingerprint !== localFp) return this.fail('hw_mismatch', claims);

    const effectiveExpiry = this.effectiveExpiry(claims);
    if (!effectiveExpiry || effectiveExpiry.getTime() <= now.getTime()) {
      return this.fail('expired', claims, effectiveExpiry ? undefined : 'no expiry');
    }

    return { code: 'valid', ok: true, effectiveExpiry, claims };
  }

  /** Throw if fills are not allowed. No-op when enforcement is off. */
  async assertCanFill(): Promise<void> {
    if (!this.enforce) return;
    const st = await this.getStatus();
    if (!st.ok) {
      // Stable snake_case code → the frontend localizes it (uz/ru) via
      // translateErrorCode → errors.license_<code>. Codes: license_expired,
      // license_hw_mismatch, license_rollback, license_none, license_bad_sig.
      throw new ForbiddenException(`license_${st.code}`);
    }
    // Faza C-4: when the protocol module is shipped encrypted, the lease's
    // contentKey must actually unlock it — proves this machine holds the right
    // key even if the gate above were bypassed.
    if (this.encryptModule && this.moduleEncPath) {
      if (!canUnlockModule(this.moduleEncPath, st.claims?.contentKey)) {
        throw new ForbiddenException('license_module_locked');
      }
    }
  }

  /** Store a freshly fetched lease (after verifying it). Returns the resulting
   *  status. Used by LicenseRefreshService. */
  async saveLease(jwt: string): Promise<LicenseStatus> {
    if (!this.publicKey) return this.fail('bad_sig', null, 'no public key');
    const claims = verifyLeaseJwt(jwt, this.publicKey);
    if (!claims) return this.fail('bad_sig', null);
    const effectiveExpiry = this.effectiveExpiry(claims);
    const update: any = { leaseJwt: jwt, leaseExpiresAt: effectiveExpiry, leaseRefreshedAt: new Date() };
    // Self-heal anti-rollback: the lease's issuedAt is a TRUSTED (signed) clock
    // reference from the authority. Realign lastSeenAt to it on every successful
    // online refresh, so a previously poisoned high-water (one-off forward jump)
    // can never permanently brick the station. (Only reachable online + paid, so
    // this never helps an offline expiry-extension attack.)
    const issuedAt = claims.issuedAt ? new Date(claims.issuedAt) : null;
    if (issuedAt && Number.isFinite(issuedAt.getTime())) update.lastSeenAt = issuedAt;
    await this.repo().update({ id: 1 }, update);
    return this.getStatus();
  }

  private effectiveExpiry(c: LeaseClaims): Date | null {
    const paid = c.paidUntil ? new Date(c.paidUntil).getTime() : NaN;
    const recheck = c.recheckBy ? new Date(c.recheckBy).getTime() : NaN;
    const candidates = [paid, recheck].filter((t) => Number.isFinite(t));
    if (!candidates.length) return null;
    return new Date(Math.min(...candidates));
  }

  private fail(code: LicenseStatus['code'], claims: LeaseClaims | null, detail?: string): LicenseStatus {
    return { code, ok: false, effectiveExpiry: claims ? this.effectiveExpiry(claims) : null, claims, detail };
  }
}
