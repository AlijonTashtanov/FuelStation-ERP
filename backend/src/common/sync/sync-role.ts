/**
 * Sync role of THIS process, read once from the environment.
 *
 *   edge  → monoblock instance. Source of truth for station-owned data; records
 *           an outbox row per write, pushes to cloud, pulls authoritative data.
 *   cloud → central instance. Sync TARGET: ingests edge pushes, serves pulls.
 *           Must NOT record outbox rows (ingest writes would loop).
 *   off   → legacy single-DB / current production with no sync. Default.
 *
 * Kept as a plain module-level read (not DI) so TypeORM EntitySubscribers —
 * which are constructed by TypeORM, not Nest — can gate on it cheaply. The same
 * value is validated/cross-checked at boot in env.validation.ts.
 */
export type SyncRole = 'edge' | 'cloud' | 'off';

export const SYNC_ROLE: SyncRole = ((): SyncRole => {
  const raw = String(process.env.SYNC_ROLE ?? '').toLowerCase();
  return raw === 'edge' || raw === 'cloud' ? raw : 'off';
})();

export const isEdge = SYNC_ROLE === 'edge';
export const isCloud = SYNC_ROLE === 'cloud';
