import { Column, CreateDateColumn, DeleteDateColumn, Index, PrimaryGeneratedColumn, UpdateDateColumn, VersionColumn } from 'typeorm';
import { PK_OPTS } from './config/db-type';

/** Base entity with id + soft-delete + audit timestamps. Foreign keys are not registered (per requirement). */
export abstract class BaseEntity {
  // Driver-aware PK (PK_OPTS): SQLite (edge) only allows AUTOINCREMENT on an
  // INTEGER PK; MySQL (cloud) keeps the unsigned BIGINT. The local id differs
  // per engine — `syncId` is the cross-DB key — so this divergence is safe.
  @PrimaryGeneratedColumn(PK_OPTS)
  id: string; // bigint(string) on MySQL / integer on SQLite

  /** Owning branch. Stamped on insert by FillialSubscriber from the terminal's
   *  current fillial. Nullable so pre-fillial rows backfill cleanly. */
  @Column({ type: 'bigint', unsigned: true, nullable: true })
  fillialId: string | null;

  /** Globally-unique cross-DB identity for sync (edge↔cloud). The bigint `id`
   *  above is a per-database local PK and DIFFERS between edge and cloud — never
   *  sync it; `syncId` is the stable join key. Stamped app-side by
   *  SyncStampSubscriber on insert. Nullable + (for now) NON-unique so the
   *  additive column materializes on existing rows under `synchronize:true`;
   *  pre-existing rows are backfilled at boot (SyncBootstrapService). A unique
   *  index is added in a later release once backfill is verified.
   *  NON-unique index (2026-11): cloud ingest looks every event up by syncId;
   *  without it the lookup scanned the branch's whole table (155k sales → 1–2 s
   *  per ingest on the largest tenants). `synchronize` adds it to existing
   *  tables on the first open after deploy. */
  @Index()
  @Column({ type: 'varchar', length: 36, nullable: true })
  syncId: string | null;

  @CreateDateColumn({ type: 'datetime' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'datetime' })
  updatedAt: Date;

  @DeleteDateColumn({ type: 'datetime', nullable: true })
  deletedAt: Date | null;

  @VersionColumn({ default: 1 })
  version: number;
}
