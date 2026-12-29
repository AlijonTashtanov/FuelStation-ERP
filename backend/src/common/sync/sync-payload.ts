import { EntityMetadata } from 'typeorm';

/**
 * Project an entity to a plain payload of its MAPPED columns only — relations,
 * getters, and unmapped fields are dropped. This is what makes the sync wire
 * format forward/backward compatible: a newer side's extra columns simply don't
 * appear to an older side, and vice-versa.
 *
 * The local bigint primary key `id` is excluded by default: it is per-database
 * and meaningless across edge↔cloud. `syncId` is the stable cross-DB key.
 *
 * `entity` is the in-flight row; `fallback` (TypeORM's databaseEntity on update)
 * fills columns the partial update didn't touch so the snapshot stays complete.
 */
export function snapshotColumns(
  metadata: EntityMetadata,
  entity: Record<string, any>,
  fallback?: Record<string, any>,
  opts: { excludeId?: boolean } = { excludeId: true },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of metadata.columns) {
    const pn = col.propertyName;
    if (opts.excludeId !== false && pn === 'id') continue;
    let v = entity?.[pn];
    if (v === undefined && fallback) v = fallback[pn];
    if (v === undefined) continue;
    out[pn] = v;
  }
  return out;
}

/** Drop keys that aren't mapped columns on the target metadata (used on ingest,
 *  so an unknown column from another version is ignored instead of crashing).
 *  Also coerces date-column values: JSON carries dates as ISO strings, which
 *  MySQL won't reliably parse — wrap them back into Date so TypeORM formats them
 *  to the driver's datetime string. The local `id` is always dropped. */
export function pickKnownColumns(
  metadata: EntityMetadata,
  payload: Record<string, any>,
): Record<string, unknown> {
  const known = new Map(metadata.columns.map((c) => [c.propertyName, c]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    const col = known.get(k);
    if (!col || k === 'id') continue;
    if (v != null && isDateColumn(col) && typeof v === 'string') {
      out[k] = new Date(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isDateColumn(col: { isCreateDate?: boolean; isUpdateDate?: boolean; isDeleteDate?: boolean; type?: any }): boolean {
  if (col.isCreateDate || col.isUpdateDate || col.isDeleteDate) return true;
  const t = String(col.type);
  return t === 'datetime' || t === 'timestamp' || t === 'date' || t === 'Date';
}
