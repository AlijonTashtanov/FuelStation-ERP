import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PermissionsService } from '../permissions/permissions.service';
import { RolesService } from '../roles/roles.service';
import { UsersService } from '../users/users.service';
import { FillialsService } from '../fillials/fillials.service';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';

@Injectable()
export class BootstrapService implements OnApplicationBootstrap {
  private readonly log = new Logger('Bootstrap');

  constructor(
    private readonly perms: PermissionsService,
    private readonly roles: RolesService,
    private readonly users: UsersService,
    private readonly fillials: FillialsService,
    private readonly config: ConfigService,
    private readonly conn: TenantConnectionService,
  ) {
    // Multi-tenant: seed each tenant DB the first time it's opened
    // (perms / roles / default fillial / admin). Single-DB seeding stays in
    // onApplicationBootstrap below. Registered in the constructor so it's set
    // before any tenant DataSource opens.
    if (this.conn.multiTenant) {
      this.conn.registerSeedHook((db) => this.seedTenant(db));
    }
  }

  /** Single-DB boot seed. The default fillial is seeded by
   *  FillialsService.onModuleInit; here we seed permissions, roles, and the
   *  default admin. Skipped in multi-tenant mode (the seed hook covers each
   *  tenant). */
  async onApplicationBootstrap() {
    if (this.conn.multiTenant) return;
    const added = await this.perms.ensureSeed();
    await this.roles.ensureSeed(added);
    await this.ensureAdmin();
  }

  /** Seed one tenant DB end-to-end. Runs inside `runWithTenant(db)` (the
   *  TenantConnectionService seed hook wraps it), so every repo write lands in
   *  that tenant's database. All steps are idempotent. */
  private async seedTenant(_db: string) {
    const added = await this.perms.ensureSeed();
    await this.roles.ensureSeed(added);
    await this.fillials.ensureSeed();
    await this.ensureAdmin();
  }

  /** Ensure every fillial has its own super-admin (idempotent backfill + go
   *  forward). One super-admin per station, username `admin-{slug(code)}`. A
   *  branch that already has a super-admin — including a legacy tenant-wide
   *  `admin` — is left untouched, so this never creates a duplicate. */
  private async ensureAdmin() {
    const password = this.config.get<string>('BOOTSTRAP_ADMIN_PASSWORD') ?? 'Admin@12345';
    const fillials = await this.fillials.list();
    if (!fillials.length) return;
    // Legacy fix FIRST: a super-admin minted before the per-fillial model may
    // have a null fillialId (whole-DB access). Pin it to the first/default
    // branch so it scopes to one station and counts as that branch's admin —
    // otherwise the loop below would mint a second super-admin for it.
    await this.users.reassignOrphanSuperAdmins(fillials[0].id);
    for (const f of fillials) {
      const had = await this.users.hasSuperAdminInFillial(f.id);
      await this.users.ensureBranchSuperAdmin(f, password);
      if (!had)
        this.log.warn(
          `Super-admin for branch "${f.name}" created: ${this.users.superAdminUsername(f)} / ${password} — change immediately!`,
        );
    }
  }
}
