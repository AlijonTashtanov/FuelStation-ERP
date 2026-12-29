import { AsyncLocalStorage } from 'async_hooks';
import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

/**
 * Holds this terminal's "current fillial" id — the boot/system default. A
 * mutable holder (not a plain exported binding) so the EntitySubscriber and
 * services share one value. Set once at boot by FillialsService from
 * TerminalState.currentFillialId and refreshed whenever the active fillial changes.
 *
 * This is the fallback used for inserts that happen OUTSIDE an HTTP request
 * (bootstrap seeding, cron jobs, serial-driver events).
 */
export const FillialContext: { current: string | null } = { current: null };

/**
 * Per-request active branch. Seeded by FillialContextInterceptor from
 * `req.user.fillialId` (the session's selected branch — see jwt.strategy). Read
 * by FillialSubscriber to stamp inserts, and by services to scope reads, so a
 * super-admin operating branch X only ever touches branch-X data.
 */
const als = new AsyncLocalStorage<{ fillialId: string | null; isSuperAdmin: boolean }>();

/** Run `fn` with the given branch + role bound to the current async context. */
export function runWithFillial<T>(
  fillialId: string | null,
  isSuperAdmin: boolean,
  fn: () => T,
): T {
  return als.run({ fillialId, isSuperAdmin }, fn);
}

/** The acting branch for the current request, or null outside a request. */
export function currentRequestFillialId(): string | null {
  return als.getStore()?.fillialId ?? null;
}

/** True when the current request is made by a super-admin. False outside a
 *  request. Lets a feature opt out of branch-scoping for super-admins. */
export function currentIsSuperAdmin(): boolean {
  return als.getStore()?.isSuperAdmin ?? false;
}

/**
 * The branch to stamp/scope by right now: the request user's branch when inside
 * an HTTP request, otherwise the terminal default. Returns null only when
 * neither is known (very early boot).
 */
export function effectiveFillialId(): string | null {
  return currentRequestFillialId() ?? FillialContext.current;
}

/**
 * Add `alias.fillialId = <branch>` to a query builder so reads are scoped to the
 * acting branch. No-op when no branch is known (early boot / unauthenticated),
 * so it never silently returns an empty set for system queries.
 */
export function scopeFillial<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  alias: string,
): SelectQueryBuilder<T> {
  const fid = effectiveFillialId();
  if (fid != null) qb.andWhere(`${alias}.fillialId = :__fid`, { __fid: fid });
  return qb;
}

/**
 * A `where` fragment for `repo.find` / `findOne` scoped to the acting branch.
 * Spread it into the where object: `{ ...fillialWhere(), id }`. Empty when no
 * branch is known, so it doesn't constrain system queries.
 */
export function fillialWhere(): { fillialId?: string } {
  const fid = effectiveFillialId();
  return fid != null ? { fillialId: fid } : {};
}
