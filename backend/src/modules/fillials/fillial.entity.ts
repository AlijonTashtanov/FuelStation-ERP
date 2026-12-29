import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';

/**
 * A branch ("fillial") of the company. One azs_erp database can hold several
 * fillials; every business row carries a `fillialId` (see BaseEntity) so the CEO
 * panel can report per-branch. A single terminal writes its own fillial (the
 * one stored in TerminalState.currentFillialId).
 */
@Entity('fillials')
@Index('uq_fillial_code', ['code'], { unique: true })
export class Fillial extends BaseEntity {
  @Column({ type: 'varchar', length: 128 })
  name: string;

  /** Short human code, e.g. "AZS-1". Optional but unique when present. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  code: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  inn: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  phone: string | null;

  @Column({ type: 'text', nullable: true })
  address: string | null;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  // ------- Telegram (per-branch reporting, used by the CEO panel) -------
  @Column({ type: 'varchar', length: 512, nullable: true })
  telegramBotToken: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  telegramChatId: string | null;

  @Column({ type: 'boolean', default: false })
  telegramAutoNotify: boolean;
}
