import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';

export type UserStatus = 'active' | 'disabled' | 'locked';

@Entity('users')
@Index('uq_user_username', ['username'], { unique: true })
@Index('idx_user_role', ['roleId'])
@Index('idx_user_status', ['status'])
// fillialId is inherited from BaseEntity — a user belongs to a branch; indexed
// here for fast per-branch lookups and used in the login token (see auth.service).
@Index('idx_user_fillial', ['fillialId'])
export class User extends BaseEntity {
  @Column({ type: 'varchar', length: 64 })
  username: string;

  @Column({ type: 'varchar', length: 128 })
  fullName: string;

  @Column({ type: 'varchar', length: 32, nullable: true })
  phone: string | null;

  @Column({ type: 'varchar', length: 255 })
  passwordHash: string;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  roleId: string | null;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status: UserStatus;

  @Column({ type: 'int', default: 0 })
  failedLoginAttempts: number;

  @Column({ type: 'datetime', nullable: true })
  lockedUntil: Date | null;

  @Column({ type: 'datetime', nullable: true })
  lastLoginAt: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  lastLoginIp: string | null;

  /** Per-user extra permission codes added on top of role */
  @Column({ type: 'json', nullable: true })
  extraPermissions: string[] | null;

  @Column({ type: 'varchar', length: 8, default: 'uz' })
  language: 'uz' | 'ru';

  @Column({ type: 'varchar', length: 8, default: 'light' })
  theme: 'light' | 'dark';

  @Column({ type: 'varchar', length: 36, nullable: true })
  refreshTokenId: string | null;
}
