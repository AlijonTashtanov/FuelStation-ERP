import { Injectable } from '@nestjs/common';
import { Permission } from './permission.entity';
import { TenantDb } from '../../common/tenant/tenant-db';

export const RESOURCES = [
  'dashboard',
  'sales',
  'shifts',
  'attendance',
  'users',
  'clients',
  'refuels',
  'contracts',
  'statistics',
  'columns',
  'expenses',
  'settings',
  'roles',
  'permissions',
  'audit',
  'tank',
  'requests',
  // Benzin ERP: fuel types (products + prices) and storage tanks.
  'fuel',
];
export const ACTIONS = ['read', 'write', 'delete'] as const;

@Injectable()
export class PermissionsService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(Permission);
  }

  list() {
    return this.repo.find({ order: { resource: 'ASC', action: 'ASC' } });
  }

  /** Seed the catalogue idempotently: insert every `resource.action` code that is
   *  missing — on first boot all of them, on a DB seeded before a resource
   *  existed (e.g. `requests`) just the new ones. Returns the codes inserted so
   *  RolesService.ensureSeed can grant exactly those to the canonical roles,
   *  once. A code the station's admin soft-deleted stays absent. */
  async ensureSeed(): Promise<string[]> {
    const have = new Set(
      (await this.repo.find({ select: ['code'], withDeleted: true })).map((p) => p.code),
    );
    const items: Partial<Permission>[] = [];
    for (const r of RESOURCES) {
      for (const a of ACTIONS) {
        const code = `${r}.${a}`;
        if (have.has(code)) continue;
        items.push({ code, label: `${r} – ${a}`, resource: r, action: a });
      }
    }
    if (items.length) await this.repo.save(items as Permission[]);
    return items.map((i) => i.code!);
  }
}
