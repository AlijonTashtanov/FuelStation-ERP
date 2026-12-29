/**
 * Sync ownership registry — the single source of truth for which direction an
 * entity syncs. Drives both the outbox (push) and the pull filters.
 *
 *   station → station-owned. Written at the edge, pushed edge→cloud. The outbox
 *             subscriber records insert/update/delete for these.
 *   cloud   → cloud-authoritative (price, master clients, config). Pulled
 *             cloud→edge. Never recorded in the outbox.
 *   (none)  → local/config-only. Never synced — the safe default for any entity
 *             without an explicit @SyncOwned decoration.
 *
 * A class-level decorator colocates the ruling with the entity and a
 * Map<Function, ownership> gives the subscriber an O(1), rename-safe lookup from
 * `event.metadata.target` (the entity constructor).
 */
export type SyncOwnership = 'station' | 'cloud';

const registry = new Map<Function, SyncOwnership>();

/** Class decorator: declare an entity's sync ownership. */
export function SyncOwned(ownership: SyncOwnership): ClassDecorator {
  return (target) => {
    registry.set(target as unknown as Function, ownership);
  };
}

/** Ownership for an entity constructor, or null if undeclared (local-only). */
export function ownershipOf(target: Function | undefined | null): SyncOwnership | null {
  if (!target) return null;
  return registry.get(target) ?? null;
}

/** All entity constructors declared with the given ownership. */
export function entitiesWithOwnership(ownership: SyncOwnership): Function[] {
  return [...registry.entries()].filter(([, o]) => o === ownership).map(([t]) => t);
}
