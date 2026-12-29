/**
 * Read-time derivation of a sale's 902 (the pump's lifetime litres counter) when the
 * row's own read was refused at Sbros (keypad Pusk right after Sbros closes the code-05
 * window) and the row stores NULL.
 *
 * Owner rule (2026-11-05): a sale stores ONLY a measured 902; nothing computed is ever
 * written back (the 1.0.45 backfill did, and its partial save wiped columns on the cloud).
 * A figure is DERIVED for display, and only when the chain proves it:
 *
 *   P (measured) · R1 … Rn (NULL run) · M (measured, TRUSTED)
 *   derived(Rk) = P.902 + Σ liters(R1..Rk)
 *   proven when  P.902 + Σ liters(R1..Rn) + liters(M) == M.902   (± 0.01 L)
 *
 * Why M must be TRUSTED — a real fill whose own 902 was read at its own Sbros: that Sbros
 * ran the gap check (columns-bus anchoredGap) over everything since P, so any fuel that
 * passed the meter unrecorded was booked as a 'lost' row just before M — and then the
 * run's M is that 'lost' row and nothing is shown. Every row the GAP machinery writes
 * satisfies the equality by construction (its litres are the remainder), so it proves
 * nothing about WHERE the gap fuel sat relative to the run. Hence M is trusted only when:
 *   · version = 1 — never edited and never touched by the 1.0.45 backfill (whose value
 *     assumed the gap came after the row), and
 *   · reason 'pos' (an ERP order — the gap machinery never books 'pos'), or reason 'trk'
 *     with an id above `trkTrustedAfterId` (until 1.0.49 the shift-handover and admin
 *     sweeps booked gap rows as 'trk'; from then on every gap row is 'lost').
 * P needs no trust of its own: a trusted M proves P.902 through the equality.
 *
 * Anything else shows "—", never a guess: no P or no M (the newest sales, a fresh
 * column), an untrusted M, sums that disagree (unbooked gap, counter_drop, a storno that
 * pumped). Pure; the chain is ordered by the LOCAL id, so it is only run where ids are
 * the insert order — the station (SalesService skips it on the multi-tenant cloud).
 */
export interface Chain902Row {
  id: string | number;
  liters: number | string;
  lifetimeCounterL: number | string | null;
  reason: string | null;
  version?: number | string | null;
}

const TOLERANCE_L = 0.01;

const num = (v: number | string | null | undefined): number => (v == null ? NaN : Number(v));
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const isMeasured = (r: Chain902Row): boolean => r.lifetimeCounterL != null && Number.isFinite(num(r.lifetimeCounterL));

/** A measured row that may close a run (see the header). */
function trustedEnd(m: Chain902Row, trkTrustedAfterId: number | null): boolean {
  if (Number(m.version) !== 1) return false;
  if (m.reason === 'pos') return true;
  return m.reason === 'trk' && trkTrustedAfterId != null && Number(m.id) > trkTrustedAfterId;
}

/** `rows`: every NON-DELETED sale of ONE column, ascending by id. Returns id → derived 902
 *  for the NULL rows the chain proves; other NULL rows are absent. */
export function derive902(rows: Chain902Row[], trkTrustedAfterId: number | null): Map<string, number> {
  const out = new Map<string, number>();
  let i = 0;
  while (i < rows.length) {
    if (isMeasured(rows[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < rows.length && !isMeasured(rows[i])) i++;
    const P = start > 0 ? rows[start - 1] : null;
    const M = i < rows.length ? rows[i] : null;
    if (!P || !M || !trustedEnd(M, trkTrustedAfterId)) continue;
    const run = rows.slice(start, i);
    const sumRun = r3(run.reduce((s, r) => s + num(r.liters), 0));
    const expectedM = r3(num(P.lifetimeCounterL) + sumRun + num(M.liters));
    if (!Number.isFinite(expectedM) || Math.abs(expectedM - num(M.lifetimeCounterL)) > TOLERANCE_L) continue;
    let acc = num(P.lifetimeCounterL);
    for (const r of run) {
      acc = r3(acc + num(r.liters));
      out.set(String(r.id), acc);
    }
  }
  return out;
}

/** The three reads `derive902ForItems` needs from the store. */
export interface ChainSpanStore {
  /** Newest measured row of the column with id < `beforeId` (deletedAt IS NULL). */
  measuredBefore(fillialId: string | null, columnId: string, beforeId: string | number): Promise<Chain902Row | null>;
  /** Oldest measured row of the column with id > `afterId` (deletedAt IS NULL). */
  measuredAfter(fillialId: string | null, columnId: string, afterId: string | number): Promise<Chain902Row | null>;
  /** All non-deleted rows of the column with fromId ≤ id ≤ toId, ascending by id. */
  rowsBetween(fillialId: string | null, columnId: string, fromId: string | number, toId: string | number): Promise<Chain902Row[]>;
}

/** `ChainSpanStore` over the sales repository — plain QueryBuilder SQL (same on SQLite and
 *  MySQL) on `idx_sale_column_chain`. */
export function chainStoreFor(repo: { createQueryBuilder(alias: string): any }): ChainSpanStore {
  const base = (fillialId: string | null, columnId: string) => {
    const qb = repo
      .createQueryBuilder('s')
      .select(['s.id', 's.liters', 's.lifetimeCounterL', 's.reason', 's.version'])
      .where('s.deletedAt IS NULL')
      .andWhere('s.columnId = :c', { c: columnId });
    if (fillialId != null) qb.andWhere('s.fillialId = :f', { f: fillialId });
    return qb;
  };
  return {
    measuredBefore: (f, c, beforeId) =>
      base(f, c).andWhere('s.lifetimeCounterL IS NOT NULL').andWhere('s.id < :b', { b: beforeId }).orderBy('s.id', 'DESC').limit(1).getOne(),
    measuredAfter: (f, c, afterId) =>
      base(f, c).andWhere('s.lifetimeCounterL IS NOT NULL').andWhere('s.id > :a', { a: afterId }).orderBy('s.id', 'ASC').limit(1).getOne(),
    rowsBetween: (f, c, fromId, toId) =>
      base(f, c).andWhere('s.id >= :from AND s.id <= :to', { from: fromId, to: toId }).orderBy('s.id', 'ASC').getMany(),
  };
}

/** Derived 902s for `items` (one list page, any order, any columns). One span per NULL RUN —
 *  the measured neighbours of a NULL item and the rows between them — so a filtered page
 *  whose NULL rows lie months apart never loads the column's history in between. */
export async function derive902ForItems<T extends Chain902Row & { fillialId?: string | null; columnId: string }>(
  items: T[],
  store: ChainSpanStore,
  trkTrustedAfterId: number | null,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const nulls = items
    .filter((it) => !isMeasured(it))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const coveredUpTo = new Map<string, number>(); // per (branch, column): the M id of the last span
  for (const it of nulls) {
    const key = `${it.fillialId ?? ''}/${it.columnId}`;
    if (Number(it.id) < (coveredUpTo.get(key) ?? -Infinity)) continue; // inside a span already read
    const f = it.fillialId ?? null;
    const [P, M] = await Promise.all([store.measuredBefore(f, it.columnId, it.id), store.measuredAfter(f, it.columnId, it.id)]);
    if (!M) {
      coveredUpTo.set(key, Infinity); // no measured row after it: nothing later on this column can close a run
      continue;
    }
    coveredUpTo.set(key, Number(M.id));
    if (!P) continue;
    const rows = await store.rowsBetween(f, it.columnId, P.id, M.id);
    for (const [id, v] of derive902(rows, trkTrustedAfterId)) out.set(id, v);
  }
  return out;
}
