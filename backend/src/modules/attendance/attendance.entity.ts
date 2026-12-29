import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

export type AttendanceKind = 'check_in' | 'check_out' | 'break_start' | 'break_end';

@SyncOwned('station')
@Entity('attendance_records')
@Index('idx_att_user', ['userId'])
@Index('idx_att_at', ['at'])
@Index('idx_att_kind', ['kind'])
@Index('idx_att_shift', ['shiftId'])
export class AttendanceRecord extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true })
  userId: string;

  @Column({ type: 'varchar', length: 128 })
  userName: string;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  shiftId: string | null;

  @Column({ type: 'varchar', length: 16 })
  kind: AttendanceKind;

  @Column({ type: 'datetime' })
  at: Date;

  /** Operator who logged this entry on behalf of the worker */
  @Column({ type: 'bigint', unsigned: true })
  recordedById: string;

  @Column({ type: 'varchar', length: 128 })
  recordedByName: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  note: string | null;
}
