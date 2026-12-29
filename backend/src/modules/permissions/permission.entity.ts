import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';

@Entity('permissions')
@Index('uq_perm_code', ['code'], { unique: true })
export class Permission extends BaseEntity {
  /** e.g. `users.read`, `sales.write`, `clients.delete`, `*.*` for super */
  @Column({ type: 'varchar', length: 64 })
  code: string;

  @Column({ type: 'varchar', length: 128 })
  label: string;

  @Column({ type: 'varchar', length: 32 })
  resource: string;

  @Column({ type: 'varchar', length: 16 })
  action: string; // read | write | delete

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;
}
