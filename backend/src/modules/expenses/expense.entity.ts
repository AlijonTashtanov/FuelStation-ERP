import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

export type ExpenseCategory =
  | 'utility'
  | 'salary'
  | 'maintenance'
  | 'supplies'
  | 'tax'
  | 'kamomat'
  | 'oshiqcha'
  | 'other';

/** Where the row was ENTERED: at the terminal, or from the CEO panel. */
export type ExpenseSource = 'edge' | 'ceo';

@SyncOwned('station')
@Entity('expenses')
@Index('idx_exp_at', ['spentAt'])
@Index('idx_exp_shift', ['shiftId'])
@Index('idx_exp_category', ['category'])
@Index('idx_exp_author', ['authorId'])
@Index('idx_exp_fillial_at', ['fillialId', 'spentAt'])
export class Expense extends BaseEntity {
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  shiftId: string | null;

  @Column({ type: 'bigint', unsigned: true })
  authorId: string;

  @Column({ type: 'varchar', length: 128 })
  authorName: string;

  @Column({ type: 'varchar', length: 16, default: 'other' })
  category: ExpenseCategory;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'decimal', precision: 14, scale: 2 })
  amount: number;

  @Column({ type: 'datetime' })
  spentAt: Date;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  /** Where the row was ENTERED: 'edge' — the operator at the terminal (the
   *  default, so every station-recorded row reads 'edge'), or 'ceo' — the
   *  director/manager from the CEO panel. Panel rows are written straight into
   *  the cloud (`authorId '0'`, not tied to a shift) and stay there; this is a
   *  first-class origin marker for reports/filters alongside `authorId`. */
  @Column({ type: 'varchar', length: 8, default: 'edge' })
  source: ExpenseSource;
}
