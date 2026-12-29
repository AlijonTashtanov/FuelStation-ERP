import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

export type ContractStatus = 'draft' | 'active' | 'expired' | 'terminated';

@SyncOwned('cloud')
@Entity('contracts')
@Index('uq_contract_number', ['number'], { unique: true })
@Index('idx_contract_client', ['clientId'])
@Index('idx_contract_status', ['status'])
@Index('idx_contract_to', ['validTo'])
export class Contract extends BaseEntity {
  @Column({ type: 'varchar', length: 64 })
  number: string;

  @Column({ type: 'bigint', unsigned: true })
  clientId: string;

  @Column({ type: 'varchar', length: 255 })
  clientName: string;

  @Column({ type: 'date' })
  validFrom: string;

  @Column({ type: 'date' })
  validTo: string;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status: ContractStatus;

  /** Optional fixed price agreed in the contract */
  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  agreedPricePerLiter: number | null;

  /** Credit limit (so'm) */
  @Column({ type: 'decimal', precision: 14, scale: 2, default: 0 })
  creditLimit: number;

  @Column({ type: 'text', nullable: true })
  terms: string | null;

  @Column({ type: 'json', nullable: true })
  attachments: Array<{ name: string; path: string; size: number }> | null;
}
