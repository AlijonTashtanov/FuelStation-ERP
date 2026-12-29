import { AsyncLocalStorage } from 'async_hooks';

/**
 * Marks the current async context as "applying pulled cloud data". The outbox
 * subscriber short-circuits when this is set, so rows written by the pull
 * channel never bounce back as outbox events (sync-loop guard, belt-and-
 * suspenders to the ownership filter — see SyncOutboxSubscriber).
 */
const als = new AsyncLocalStorage<true>();

export function runWithSyncApply<T>(fn: () => T): T {
  return als.run(true, fn);
}

export function isApplyingSync(): boolean {
  return als.getStore() === true;
}
