import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import { Role } from './role.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { CreateRoleDto, UpdateRoleDto } from './dto/role.dto';
import { ACTIONS, RESOURCES } from '../permissions/permissions.service';

@Injectable()
export class RolesService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(Role);
  }

  list() {
    return this.repo.find({ order: { name: 'ASC' } });
  }

  findById(id: string) {
    return this.repo.findOne({ where: { id } });
  }

  findByName(name: string) {
    return this.repo.findOne({ where: { name, deletedAt: IsNull() } });
  }

  async create(dto: CreateRoleDto) {
    const exists = await this.repo.findOne({
      where: { name: dto.name, deletedAt: IsNull() },
    });
    if (exists) throw new BadRequestException('Role already exists');
    this.validatePermissions(dto.permissions);
    return this.repo.save(
      this.repo.create({ ...dto, systemRole: dto.systemRole ?? 'custom' }),
    );
  }

  async update(id: string, dto: UpdateRoleDto) {
    const role = await this.findById(id);
    if (!role) throw new NotFoundException();
    if (role.isSuperAdmin)
      throw new BadRequestException('Super-admin role cannot be edited');
    if (dto.permissions) this.validatePermissions(dto.permissions);
    Object.assign(role, dto);
    return this.repo.save(role);
  }

  async remove(id: string) {
    const role = await this.findById(id);
    if (!role) throw new NotFoundException();
    if (role.isSuperAdmin)
      throw new BadRequestException('Super-admin role cannot be deleted');
    await this.repo.softRemove(role); // soft delete
    return { ok: true };
  }

  /** Seed the canonical roles. Idempotent per-role (creates only the ones
   *  missing by name), so existing tenant DBs pick up newly-added system roles
   *  like "Admin" without disturbing roles an operator has already edited.
   *
   *  `newCodes` = the permission codes PermissionsService.ensureSeed has JUST
   *  added to the catalogue (a resource that did not exist when this DB was
   *  first seeded, e.g. `requests`). The canonical grants that cover them are
   *  added to the EXISTING canonical roles in that same boot — and only then:
   *  later boots pass an empty list, so a code the station's admin removes from
   *  a role afterwards stays removed. */
  async ensureSeed(newCodes: string[] = []) {
    // Admin = full operational control, but NOT role/permission management
    // (that stays super-admin only) and audit is read-only.
    const adminPerms = RESOURCES.filter(
      (r) => !['roles', 'permissions', 'audit'].includes(r),
    )
      .map((r) => `${r}.*`)
      .concat('audit.read');

    const canonical: Partial<Role>[] = [
      {
        name: 'Super Admin',
        systemRole: 'admin',
        isSuperAdmin: true,
        permissions: ['*.*'],
        description: 'Full access — the single top-level owner account',
      },
      {
        name: 'Admin',
        systemRole: 'admin',
        isSuperAdmin: false,
        permissions: adminPerms,
        description: 'Manager — everything except roles & permissions',
      },
      {
        name: 'Operator',
        systemRole: 'operator',
        isSuperAdmin: false,
        // Fresh installs get the explicit flag; legacy DBs rely on the
        // NULL→name-based fallback in SalesController.operatorScope.
        salesScopeShift: true,
        permissions: [
          'dashboard.read',
          'sales.read',
          'sales.write',
          'shifts.read',
          'shifts.write',
          'attendance.read',
          'attendance.write',
          'clients.read',
          'refuels.read',
          'refuels.write',
          'expenses.read',
          'expenses.write',
          'requests.read',
          'requests.write',
          'columns.read',
          'tank.read',
          'statistics.read',
          'settings.read',
          'settings.write',
        ],
        description: 'Cashier / shift operator',
      },
      {
        name: 'Zapravshik',
        systemRole: 'user',
        isSuperAdmin: false,
        permissions: ['attendance.read', 'attendance.write'],
        description: 'Pump attendant — only check-in/out',
      },
    ];

    for (const def of canonical) {
      const exists = await this.repo.findOne({
        where: { name: def.name, deletedAt: IsNull() },
      });
      if (!exists) {
        await this.repo.save(this.repo.create(def));
        continue;
      }
      if (!newCodes.length || exists.isSuperAdmin) continue;
      // A canonical grant covers a new code when it IS that code or is the
      // resource wildcard (`requests.*` covers `requests.read`).
      const grant = (def.permissions ?? []).filter(
        (code) =>
          !exists.permissions.includes(code) &&
          newCodes.some((n) => code === n || code === `${n.split('.')[0]}.*`),
      );
      if (grant.length) {
        exists.permissions = [...exists.permissions, ...grant];
        await this.repo.save(exists);
      }
    }
  }

  private validatePermissions(codes: string[]) {
    const all = new Set<string>(['*.*']);
    for (const r of RESOURCES) {
      all.add(`${r}.*`);
      for (const a of ACTIONS) all.add(`${r}.${a}`);
    }
    for (const c of codes) {
      if (!all.has(c)) throw new BadRequestException(`Unknown permission: ${c}`);
    }
  }

  /** materialize permission codes for a user */
  async resolveUserPermissions(roleId: string | null, extraPerms: string[] = []) {
    const set = new Set<string>(extraPerms);
    if (roleId) {
      const role = await this.repo.findOne({
        where: { id: roleId, deletedAt: IsNull() },
      });
      if (role) for (const p of role.permissions) set.add(p);
      return {
        perms: Array.from(set),
        isSuperAdmin: !!role?.isSuperAdmin,
        roleName: role?.name ?? null,
        // Keep tri-state: null = legacy default (see SalesController).
        salesScopeShift: role?.salesScopeShift ?? null,
      };
    }
    return { perms: Array.from(set), isSuperAdmin: false, roleName: null, salesScopeShift: null };
  }
}
