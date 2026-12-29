import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Fillial } from './fillial.entity';
import { TerminalState } from './terminal-state.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { FillialContext, effectiveFillialId } from './fillial-context';
import { CreateFillialDto, UpdateFillialDto } from './dto/fillial.dto';
import { UsersService } from '../users/users.service';

@Injectable()
export class FillialsService implements OnModuleInit {
  constructor(
    private readonly tdb: TenantDb,
    private readonly users: UsersService,
    private readonly config: ConfigService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(Fillial);
  }
  private get terminal() {
    return this.tdb.repoSync(TerminalState);
  }
  private get ds() {
    return this.tdb.dataSourceSync();
  }

  async onModuleInit() {
    // Multi-tenant: per-tenant seeding runs via the bootstrap seed hook (each
    // tenant DB on first open), not once globally here.
    if (this.tdb.multiTenant) return;
    // Single-DB: ensure the default DataSource is open before touching repos
    // (order-independent vs TenantConnectionService.onModuleInit).
    await this.tdb.dataSource();
    await this.ensureSeed();
  }

  /**
   * Idempotent per-DB fillial seed (single-DB boot + per-tenant first open):
   *  1. Ensure the terminal-state singleton + at least one fillial exist.
   *  2. Resolve the active fillial (TerminalState.currentFillialId or the first
   *     fillial) and cache it in FillialContext for the insert subscriber.
   *  3. Backfill any pre-existing rows whose fillialId is still NULL (also
   *     attaches a legacy singleton `settings` row to the default branch).
   */
  async ensureSeed() {
    let ts = await this.terminal.findOne({ where: { id: 1 } });
    if (!ts) ts = await this.terminal.save(this.terminal.create({ id: 1 }));

    let fillial = await this.repo.findOne({ where: {}, order: { id: 'ASC' } });
    if (!fillial) {
      // On an edge, seed the local branch with its CONFIGURED code so the
      // super-admin (admin-{slug(code)}) and synced rows match SYNC_FILLIAL_CODE —
      // otherwise the login in the bundle's OQING.txt won't match. Cloud/legacy
      // keeps the generic default.
      const edgeCode =
        process.env.SYNC_ROLE === 'edge' && process.env.SYNC_FILLIAL_CODE?.trim()
          ? process.env.SYNC_FILLIAL_CODE.trim()
          : null;
      fillial = await this.repo.save(
        this.repo.create({ name: edgeCode || 'AZS', code: edgeCode || 'AZS-1', active: true }),
      );
    }

    let activeId = ts.currentFillialId ?? null;
    if (!activeId) {
      activeId = fillial.id;
      ts.currentFillialId = activeId;
      await this.terminal.save(ts);
    }
    FillialContext.current = activeId;

    await this.backfill(activeId);
  }

  /** UPDATE every fillial-scoped table, setting NULL fillialIds to the default. */
  private async backfill(fillialId: string) {
    for (const meta of this.ds.entityMetadatas) {
      if (meta.tableName === 'fillials') continue;
      if (!meta.columns.some((c) => c.propertyName === 'fillialId')) continue;
      await this.ds.query(
        `UPDATE \`${meta.tableName}\` SET \`fillialId\` = ? WHERE \`fillialId\` IS NULL`,
        [fillialId],
      );
    }
  }

  list() {
    return this.repo.find({ order: { id: 'ASC' } });
  }

  async get(id: string) {
    const f = await this.repo.findOne({ where: { id } });
    if (!f) throw new NotFoundException('fillial_not_found');
    return f;
  }

  /** Branch display name for an id, or null if missing. Non-throwing — used to
   *  decorate the auth session (jwt.strategy / issueTokens). */
  async nameById(id: string | null): Promise<string | null> {
    if (!id) return null;
    const f = await this.repo.findOne({ where: { id } });
    return f?.name ?? null;
  }

  /** Create a branch and immediately provision its super-admin (`admin-{code}`),
   *  so the station is operable the moment it exists. The user-create is
   *  idempotent (skips if the branch already has a super-admin), matching the
   *  boot backfill and the admin-panel create path. */
  async create(dto: CreateFillialDto) {
    // No hardcoded 'Admin@12345' fallback — provisioning a branch super-admin
    // with a well-known password is an instant takeover vector. Require an
    // explicit, validated bootstrap password (env validation rejects defaults).
    const password = this.config.get<string>('BOOTSTRAP_ADMIN_PASSWORD');
    if (!password || /admin@12345|__.*__/i.test(password)) {
      throw new BadRequestException(
        'BOOTSTRAP_ADMIN_PASSWORD must be set to a strong, non-default value before creating a branch',
      );
    }
    const saved = await this.repo.save(this.repo.create({ ...dto }));
    await this.users.ensureBranchSuperAdmin(saved, password);
    return saved;
  }

  /** Mutations are scoped to the acting branch: a per-fillial super-admin must
   *  not be able to rename/deactivate or repoint ANOTHER branch (cross-branch
   *  oversight is the CEO panel's job). */
  private assertOwnBranch(id: string) {
    const fid = effectiveFillialId();
    if (fid != null && id !== fid)
      throw new ForbiddenException('You can only manage your own branch');
  }

  async update(id: string, dto: UpdateFillialDto) {
    this.assertOwnBranch(id);
    const f = await this.get(id);
    Object.assign(f, dto);
    return this.repo.save(f);
  }

  /** Switch this terminal's active fillial (used as the write default). */
  async setCurrent(id: string) {
    this.assertOwnBranch(id);
    const f = await this.get(id);
    let ts = await this.terminal.findOne({ where: { id: 1 } });
    if (!ts) ts = this.terminal.create({ id: 1 });
    ts.currentFillialId = f.id;
    await this.terminal.save(ts);
    FillialContext.current = f.id;
    return f;
  }
}
