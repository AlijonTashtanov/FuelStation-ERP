import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';

export type SystemRole = 'admin' | 'operator' | 'user' | 'custom';

@Entity('roles')
@Index('uq_role_name', ['name'], { unique: true })
export class Role extends BaseEntity {
  @Column({ type: 'varchar', length: 64 })
  name: string;

  @Column({ type: 'varchar', length: 16, default: 'custom' })
  systemRole: SystemRole;

  @Column({ type: 'boolean', default: false })
  isSuperAdmin: boolean;

  /** JSON array of permission codes (denormalized for read performance) */
  @Column({ type: 'json' })
  permissions: string[];

  /** Sales visibility scope for this role: true → the Sales page shows ONLY the
   *  user's own sales in the current open shift; false → all sales. NULL means
   *  "legacy default" — scoped only when the role is named 'Operator' — so
   *  existing tenant DBs keep their behaviour until an admin explicitly picks
   *  a scope in the role editor (see SalesController.operatorScope). */
  @Column({ type: 'boolean', nullable: true, default: null })
  salesScopeShift: boolean | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;
}
