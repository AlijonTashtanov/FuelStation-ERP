import { Column, Entity, Index, PrimaryGeneratedColumn, CreateDateColumn } from 'typeorm';
import { PK_OPTS } from '../../common/config/db-type';

@Entity('audit_logs')
@Index('idx_audit_user', ['userId'])
@Index('idx_audit_path', ['path'])
@Index('idx_audit_created', ['createdAt'])
export class AuditLog {
  @PrimaryGeneratedColumn(PK_OPTS)
  id: string;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 64, default: 'anonymous' })
  username: string;

  @Column({ type: 'varchar', length: 8 })
  method: string;

  @Column({ type: 'varchar', length: 500 })
  path: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  userAgent: string | null;

  @Column({ type: 'int', default: 0 })
  durationMs: number;

  @Column({ type: 'text', nullable: true })
  payload: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  resource: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  action: string | null;

  @CreateDateColumn({ type: 'datetime' })
  createdAt: Date;
}
