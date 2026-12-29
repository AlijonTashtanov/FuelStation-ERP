import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity';
import { SyncOwned } from '../../common/sync/sync-ownership';

/**
 * A CEO-panel ruling that one sale is EXCLUDED from the adjusted books.
 *
 * WHY A SEPARATE TABLE (and not an `excluded` column on Sale): `Sale` is
 * `@SyncOwned('station')` and travels edge→cloud only. The ingest upsert writes
 * EVERY column of the edge's snapshot, and there is no ingest-side preserve
 * list — so a cloud-set flag ON the sale row would be reset to the edge's value
 * the next time that sale is pushed. The ruling therefore lives in its OWN
 * cloud-owned row, linked by the sale's cross-DB `syncId`, and nothing ever
 * touches the sale itself.
 *
 * DIRECTION: cloud-authoritative (`@SyncOwned('cloud')`) and listed ONLY in
 * PULLABLE — the CEO panel writes it into the tenant DB, every station pulls
 * its own branch's rows. The edge only READS it (to filter its accounting), so
 * unlike TankEvent/CorporateClient there is no `pending` flag and no adopt
 * scanner: nothing is ever written back up.
 *
 * TOGGLING is an UPDATE of {@link excluded}, deliberately NOT a soft-delete:
 * the pull is driven by an `(updatedAt, id)` cursor, and `save()` is the only
 * write we can be certain bumps `updatedAt`, so an un-exclude is guaranteed to
 * reach the station. (`deletedAt` is still honoured by the read filter as
 * defence in depth.)
 *
 * SCOPE — this hides a sale from ACCOUNTING reads only. Physical truth is never
 * rewritten: the pump's 902 lifetime counter, the shift-close reconcile, and the
 * tank ledger all keep seeing the sale. Filtering those would make the station
 * believe the litres went missing and mint a phantom 'lost' sale.
 */
@SyncOwned('cloud')
@Entity('sale_exclusions')
@Index('idx_sx_sale', ['saleSyncId'])
@Index('idx_sx_excluded', ['excluded'])
export class SaleExclusion extends BaseEntity {
  /** Target sale's cross-DB key (`Sale.syncId`). The bigint `Sale.id` differs
   *  per database, so the link MUST travel as the syncId. */
  @Column({ type: 'varchar', length: 36 })
  saleSyncId: string;

  /** ON/OFF. True = hide the sale from the adjusted books. */
  @Column({ type: 'boolean', default: true })
  excluded: boolean;

  /** Audit — the CEO account that last flipped this ruling. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  actorId: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  actorName: string | null;

  /** Optional free-text reason, shown to the CEO (never to a manager). */
  @Column({ type: 'varchar', length: 255, nullable: true })
  note: string | null;
}
