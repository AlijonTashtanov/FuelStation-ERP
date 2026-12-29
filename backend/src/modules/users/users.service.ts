import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ILike, In, IsNull, Not } from 'typeorm';
import * as argon2 from 'argon2';
import { User } from './user.entity';
import { Role } from '../roles/role.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { ChangePasswordDto, CreateUserDto, ResetPasswordDto, UpdateUserDto } from './dto/user.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { fillialWhere } from '../fillials/fillial-context';
import { ACTIONS, RESOURCES } from '../permissions/permissions.service';

/** The privileged subject performing a user mutation (from req.user). */
export interface ActingUser {
  id: string;
  isSuperAdmin: boolean;
  permissions: string[];
}

@Injectable()
export class UsersService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(User);
  }

  hashPassword(plain: string) {
    return argon2.hash(plain, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  }
  verifyPassword(hash: string, plain: string) {
    return argon2.verify(hash, plain);
  }

  findById(id: string) {
    return this.repo.findOne({ where: { id } });
  }

  findByUsername(username: string) {
    return this.repo.findOne({ where: { username, deletedAt: IsNull() } });
  }

  /** Active operator-role users in the acting branch — populates the shift
   *  handover picker. Returns a slim shape (no password / sensitive fields). */
  async listOperators(): Promise<Array<{ id: string; fullName: string; username: string }>> {
    const opRoles = await this.tdb
      .repoSync(Role)
      .find({ where: { systemRole: 'operator', deletedAt: IsNull() } });
    const roleIds = opRoles.map((r) => r.id);
    if (!roleIds.length) return [];
    const users = await this.repo.find({
      where: { ...fillialWhere(), roleId: In(roleIds), status: 'active', deletedAt: IsNull() },
      order: { fullName: 'ASC' },
    });
    return users.map((u) => ({ id: u.id, fullName: u.fullName, username: u.username }));
  }

  /** True if `userId` is an active operator in the acting branch — guards the
   *  shift handover so a session can only switch to a real same-branch operator. */
  async isOperatorInFillial(userId: string): Promise<boolean> {
    return (await this.listOperators()).some((o) => o.id === userId);
  }

  async list(page: PaginationDto) {
    // Every user — including a per-fillial super-admin — is scoped to their own
    // branch. Cross-branch oversight is the CEO panel's job, not the terminal's.
    const where = page.q
      ? { ...fillialWhere(), fullName: ILike(`%${page.q}%`) }
      : { ...fillialWhere() };
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { [page.sortBy ?? 'createdAt']: page.sortDir ?? 'DESC' } as any,
      skip: (page.page - 1) * page.limit,
      take: page.limit,
    });
    return {
      items: items.map(this.sanitize),
      total,
      page: page.page,
      limit: page.limit,
    };
  }

  /** Every valid permission code (resource.action, resource.*, and *.*). Used to
   *  reject unknown codes supplied as `extraPermissions`. */
  private static knownPermissionCodes(): Set<string> {
    const all = new Set<string>(['*.*']);
    for (const r of RESOURCES) {
      all.add(`${r}.*`);
      for (const a of ACTIONS) all.add(`${r}.${a}`);
    }
    return all;
  }

  /** Whether `granted` covers `code`, honouring resource.* and *.* wildcards.
   *  Mirrors PermissionsGuard so "can grant only what you hold" matches enforcement. */
  private static covers(granted: string[], code: string): boolean {
    if (granted.includes('*.*')) return true;
    if (granted.includes(code)) return true;
    return granted.includes(`${code.split('.')[0]}.*`);
  }

  /** Block mass-assignment privilege escalation through `extraPermissions`:
   *  codes must be real, and a non-super-admin can only grant permissions they
   *  themselves hold (never the `*.*` wildcard). */
  private assertCanGrantPermissions(actor: ActingUser, codes?: string[]) {
    if (!codes || codes.length === 0) return;
    const known = UsersService.knownPermissionCodes();
    for (const c of codes) {
      if (!known.has(c)) throw new BadRequestException(`Unknown permission: ${c}`);
    }
    if (actor.isSuperAdmin) return;
    for (const c of codes) {
      if (c === '*.*' || !UsersService.covers(actor.permissions ?? [], c)) {
        throw new ForbiddenException(`Cannot grant a permission you do not hold: ${c}`);
      }
    }
  }

  /** Only a super-admin may put someone into a super-admin role (otherwise a
   *  user with `users.write` could promote themselves to full `*.*`). */
  private async assertCanAssignRole(actor: ActingUser, roleId?: string | null) {
    if (!roleId) return;
    if ((await this.isSuperAdminRole(roleId)) && !actor.isSuperAdmin) {
      throw new ForbiddenException('Only a super-admin may assign the super-admin role');
    }
  }

  /** True if the role is a super-admin role. */
  async isSuperAdminRole(roleId?: string | null) {
    if (!roleId) return false;
    const role = await this.tdb
      .repoSync(Role)
      .findOne({ where: { id: roleId } });
    return !!role?.isSuperAdmin;
  }

  /** Ids of every super-admin role in this tenant DB. */
  private async superAdminRoleIds(): Promise<string[]> {
    const saRoles = await this.tdb
      .repoSync(Role)
      .find({ where: { isSuperAdmin: true, deletedAt: IsNull() } });
    return saRoles.map((r) => r.id);
  }

  /** Pin any super-admin whose `fillialId` is NULL (a pre-per-fillial legacy
   *  account with whole-DB access) to a default branch, so it scopes to one
   *  station and counts as that branch's super-admin. Idempotent. */
  async reassignOrphanSuperAdmins(fillialId: string): Promise<void> {
    const ids = await this.superAdminRoleIds();
    if (!ids.length) return;
    await this.repo.update(
      { roleId: In(ids), fillialId: IsNull(), deletedAt: IsNull() },
      { fillialId },
    );
  }

  /** Whether `fillialId` already has an active super-admin. Drives the
   *  per-fillial seed/backfill (one super-admin per station). */
  async hasSuperAdminInFillial(fillialId: string): Promise<boolean> {
    const ids = await this.superAdminRoleIds();
    if (!ids.length) return false;
    const n = await this.repo.count({
      where: { roleId: In(ids), fillialId, deletedAt: IsNull() },
    });
    return n > 0;
  }

  /** Enforce the per-fillial super-admin rule: at most one active super-admin
   *  per branch. No-op unless `roleId` points at a super-admin role. */
  private async assertSingleSuperAdmin(
    roleId: string | null | undefined,
    fillialId: string | null | undefined,
    excludeUserId?: string,
  ) {
    if (!(await this.isSuperAdminRole(roleId))) return;
    if (!fillialId) return; // a super-admin must be pinned; create DTO requires it
    const ids = await this.superAdminRoleIds();
    if (!ids.length) return;
    const existing = await this.repo.count({
      where: {
        roleId: In(ids),
        fillialId,
        deletedAt: IsNull(),
        ...(excludeUserId ? { id: Not(excludeUserId) } : {}),
      },
    });
    if (existing > 0)
      throw new BadRequestException('This branch already has a super-admin');
  }

  /** Slugify a fillial code into the per-branch super-admin username suffix:
   *  "AZS-1" -> "azs-1" -> username "admin-azs-1". Falls back to the id when a
   *  fillial has no usable code. Kept identical in azs-erp-admin's createFillial. */
  superAdminUsername(fillial: { id: string; code?: string | null }): string {
    const slug = (fillial.code ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `admin-${slug || `fillial-${fillial.id}`}`;
  }

  /** Idempotently ensure a branch has its super-admin. Used by both the boot
   *  backfill (bootstrap.service) and the "add branch" path (fillials.service),
   *  so a station is operable the moment it exists. Skips a branch that already
   *  has a super-admin (incl. a legacy `admin`) — never creates a second one. */
  async ensureBranchSuperAdmin(
    fillial: { id: string; code?: string | null; name?: string | null },
    password: string,
  ): Promise<void> {
    if (await this.hasSuperAdminInFillial(fillial.id)) return;
    const role = await this.tdb
      .repoSync(Role)
      .findOne({ where: { isSuperAdmin: true, deletedAt: IsNull() } });
    if (!role) return; // roles not seeded yet — boot order guarantees they are
    const username = this.superAdminUsername(fillial);
    if (await this.findByUsername(username)) return; // belt-and-suspenders
    await this.create({
      username,
      fullName: 'Administrator',
      password,
      roleId: role.id,
      fillialId: fillial.id,
      language: 'uz',
    } as CreateUserDto);
  }

  /** `actor` is omitted for trusted internal callers (bootstrap / branch
   *  provisioning); when present (HTTP), it gates privilege fields. */
  async create(dto: CreateUserDto, actor?: ActingUser) {
    const exists = await this.repo.findOne({
      where: { username: dto.username, deletedAt: IsNull() },
    });
    if (exists) throw new BadRequestException('Username already exists');
    if (actor) {
      this.assertCanGrantPermissions(actor, dto.extraPermissions);
      await this.assertCanAssignRole(actor, dto.roleId);
    }
    await this.assertSingleSuperAdmin(dto.roleId, dto.fillialId);
    const passwordHash = await this.hashPassword(dto.password);
    const { password, ...rest } = dto as any;
    const u = this.repo.create({ ...rest, passwordHash });
    const saved = await this.repo.save(u);
    return this.sanitize(saved as any);
  }

  async update(id: string, dto: UpdateUserDto, actor?: ActingUser) {
    const u = await this.findById(id);
    if (!u) throw new NotFoundException();
    if (actor) {
      // A user must NOT be able to escalate their own privileges or jump branch.
      if (
        id === actor.id &&
        (dto.roleId !== undefined ||
          dto.extraPermissions !== undefined ||
          dto.fillialId !== undefined ||
          dto.status !== undefined)
      ) {
        throw new ForbiddenException(
          'You cannot change your own role, permissions, branch or status',
        );
      }
      this.assertCanGrantPermissions(actor, dto.extraPermissions);
      await this.assertCanAssignRole(actor, dto.roleId);
    }
    const roleChanged = !!dto.roleId && dto.roleId !== u.roleId;
    const branchChanged = !!dto.fillialId && dto.fillialId !== u.fillialId;
    if (roleChanged) {
      // Demoting a branch's super-admin would leave that station with none.
      if (
        (await this.isSuperAdminRole(u.roleId)) &&
        !(await this.isSuperAdminRole(dto.roleId))
      )
        throw new BadRequestException(
          'The super-admin account role cannot be changed',
        );
    }
    // Guard the per-fillial rule when the role and/or the branch changes — e.g.
    // moving a super-admin into a station that already has one.
    if (roleChanged || branchChanged) {
      const targetRole = dto.roleId ?? u.roleId;
      const targetFillial = dto.fillialId ?? u.fillialId;
      await this.assertSingleSuperAdmin(targetRole, targetFillial, id);
    }
    Object.assign(u, dto);
    return this.sanitize(await this.repo.save(u));
  }

  async remove(id: string, currentUserId: string) {
    if (id === currentUserId) throw new ForbiddenException('Cannot delete yourself');
    const u = await this.findById(id);
    if (!u) throw new NotFoundException();
    if (await this.isSuperAdminRole(u.roleId))
      throw new ForbiddenException('The super-admin account cannot be deleted');
    await this.repo.softRemove(u);
    return { ok: true };
  }

  async changeOwnPassword(id: string, dto: ChangePasswordDto) {
    const u = await this.findById(id);
    if (!u) throw new NotFoundException();
    const ok = await this.verifyPassword(u.passwordHash, dto.oldPassword);
    if (!ok) throw new BadRequestException('Old password incorrect');
    u.passwordHash = await this.hashPassword(dto.newPassword);
    u.refreshTokenId = null;
    await this.repo.save(u);
    return { ok: true };
  }

  async resetPassword(id: string, dto: ResetPasswordDto) {
    const u = await this.findById(id);
    if (!u) throw new NotFoundException();
    u.passwordHash = await this.hashPassword(dto.newPassword);
    u.failedLoginAttempts = 0;
    u.lockedUntil = null;
    u.status = 'active';
    u.refreshTokenId = null; // force re-login
    await this.repo.save(u);
    return { ok: true };
  }

  async setRefreshTokenId(id: string, tokenId: string | null) {
    await this.repo.update({ id }, { refreshTokenId: tokenId });
  }

  /** Atomic compare-and-swap of the stored refresh-token id. Returns true only
   *  if exactly the row holding `oldId` was advanced to `newId`. A false result
   *  means the token was already rotated (concurrent refresh) or replayed after
   *  use — the caller treats that as theft and revokes the session. Replaces the
   *  previous read-then-write, which had a TOCTOU window allowing two valid
   *  sessions from one refresh token. */
  async rotateRefreshTokenId(id: string, oldId: string, newId: string): Promise<boolean> {
    const res = await this.repo.update({ id, refreshTokenId: oldId }, { refreshTokenId: newId });
    return res.affected === 1;
  }

  async recordLogin(id: string, ip: string | null) {
    // Also clear a stale 'locked' status. After a lockout window expires the
    // operator logs in successfully; without resetting status it stays 'locked'
    // forever, dropping them out of listOperators (status:'active') and the
    // shift-handover picker until an admin resets them. Only an 'active' user or
    // a lock-EXPIRED user ever reaches here (disabled / still-locked are rejected
    // earlier in validateLogin), so forcing 'active' on a successful login is
    // always correct.
    await this.repo.update(
      { id },
      { lastLoginAt: new Date(), lastLoginIp: ip, failedLoginAttempts: 0, lockedUntil: null, status: 'active' },
    );
  }

  /** Count a failed password attempt; lock the account once `max` is reached.
   *  Returns the post-write state so the caller can tell the operator how many
   *  tries remain (edge) and surface the lock on the tripping attempt itself. */
  async noteFailedAttempt(
    user: User,
    max: number,
    lockoutMin: number,
  ): Promise<{ attempts: number; locked: boolean; lockedUntil: Date | null }> {
    const attempts = (user.failedLoginAttempts ?? 0) + 1;
    const update: Partial<User> = { failedLoginAttempts: attempts };
    let lockedUntil: Date | null = null;
    if (attempts >= max) {
      lockedUntil = new Date(Date.now() + lockoutMin * 60_000);
      update.lockedUntil = lockedUntil;
      update.status = 'locked';
    }
    await this.repo.update({ id: user.id }, update);
    return { attempts, locked: lockedUntil !== null, lockedUntil };
  }

  sanitize(u: User) {
    const { passwordHash, refreshTokenId, ...rest } = u as any;
    return rest;
  }
}
