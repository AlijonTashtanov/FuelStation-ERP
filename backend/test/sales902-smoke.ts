/**
 * derive902 — the read-time 902 for sales whose own read was refused (NULL). Pure, no DB.
 * Every trap the owner's "numbers must be exact" rule names must yield NOTHING, never a
 * wrong figure; the plain case must yield the exact arithmetic value.
 *   npx ts-node --transpile-only test/sales902-smoke.ts
 */
import { derive902, derive902ForItems, Chain902Row } from '../src/modules/sales/sales902';

let allOk = true;
const t = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✓' : '✗ FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`);
  allOk = allOk && ok;
};
const row = (id: number, liters: number, l902: number | null, reason: string | null = 'trk', version = 1): Chain902Row => ({
  id, liters: liters.toFixed(3), lifetimeCounterL: l902 == null ? null : l902.toFixed(3), reason, version,
});
// 0 = every 'trk' row is above the marker (written after the upgrade) unless a case says otherwise.
const got = (rows: Chain902Row[], trkAfter: number | null = 0) => Object.fromEntries(derive902(rows, trkAfter));

// 1. The owner's rows (2026-11-04, column 1): 83077 had no read; 83079's read pins it.
const owner = [row(83070, 40.54, 1733999.55), row(83077, 33.23, null), row(83079, 27.03, 1734059.81)];
t('1 plain keypad case → exact value', JSON.stringify(got(owner)) === JSON.stringify({ '83077': 1734032.78 }), JSON.stringify(got(owner)));

// 2. Two consecutive NULL rows → both, cumulative.
const two = [row(1, 10, 1000), row(2, 5.5, null), row(3, 4.25, null), row(4, 8, 1017.75)];
t('2 consecutive NULL run → cumulative exact values', JSON.stringify(got(two)) === JSON.stringify({ '2': 1005.5, '3': 1009.75 }), JSON.stringify(got(two)));

// 3. Deferred (unbooked) gap between P and M: sums disagree → nothing.
const gap = [row(1, 10, 1000), row(2, 5, null), row(3, 4, 1030)]; // 21 L through the meter, 9 L booked
t('3 unbooked gap → nothing (sums disagree)', Object.keys(got(gap)).length === 0, JSON.stringify(got(gap)));

// 4. Board swapped (counter_drop): M on the new counter → nothing.
const swap = [row(1, 10, 500000), row(2, 5, null), row(3, 4, 12)];
t('4 counter drop → nothing', Object.keys(got(swap)).length === 0, JSON.stringify(got(swap)));

// 5. M is a 'lost' row (gap booked at shift close, position unknown) → nothing, even though the sums agree.
const lostM = [row(1, 10, 1000), row(2, 5, null), row(3, 100, 1115, 'lost'), row(4, 4, 1119)];
t('5 M is a lost row → nothing', Object.keys(got(lostM)).length === 0, JSON.stringify(got(lostM)));

// 6. P is a 'lost' row (gap booked at the next completion / clean idle, before the run) → fine.
const lostP = [row(1, 100, 1100, 'lost'), row(2, 5, null), row(3, 4, 1109)];
t('6 P is a lost row → derived', JSON.stringify(got(lostP)) === JSON.stringify({ '2': 1105 }), JSON.stringify(got(lostP)));

// 7. A storno'd sale (deleted → absent from the rows) that really pumped → sums disagree → nothing.
const storno = [row(1, 10, 1000), row(2, 5, null), /* row 3: 7 L, deleted */ row(4, 4, 1016)];
t('7 deleted fuel in between → nothing', Object.keys(got(storno)).length === 0, JSON.stringify(got(storno)));

// 8. Newest sales: no M yet → nothing; fresh column: no P → nothing.
t('8a no M (tail) → nothing', Object.keys(got([row(1, 10, 1000), row(2, 5, null)])).length === 0);
t('8b no P (head) → nothing', Object.keys(got([row(1, 5, null), row(2, 4, 1009)])).length === 0);

// 9. Tolerance: 3-decimal litres sum exactly; a 0.02 L discrepancy is a mismatch.
const fine = [row(1, 0.333, 1000), row(2, 0.333, null), row(3, 0.334, 1000.667)];
t('9a 1 mL rounding inside tolerance → derived', JSON.stringify(got(fine)) === JSON.stringify({ '2': 1000.333 }), JSON.stringify(got(fine)));
const off = [row(1, 10, 1000), row(2, 5, null), row(3, 4, 1009.02)];
t('9b 0.02 L off → nothing', Object.keys(got(off)).length === 0, JSON.stringify(got(off)));

// 10. Two runs on one column, one proven, one not → only the proven one.
const mixed = [row(1, 10, 1000), row(2, 5, null), row(3, 4, 1009), row(4, 6, null), row(5, 1, 1030)];
t('10 independent runs → only the proven run', JSON.stringify(got(mixed)) === JSON.stringify({ '2': 1005 }), JSON.stringify(got(mixed)));

// 12. Trust of M — the review's wrong-number cases. Each one sums up EXACTLY (the gap
// machinery writes rows that satisfy the equality by construction), so only the trust
// rule stands between them and a wrong figure.
// 12a: shift-handover gap booked as 'trk' before 1.0.49 (id ≤ marker): the gap may have
//      happened BEFORE row 2 — its true 902 could be 1012, not 1005 → nothing.
const handover = [row(1, 10, 1000), row(2, 5, null), row(3, 7, 1012, 'trk')];
t('12a old handover gap row (trk, id ≤ marker) → nothing', Object.keys(got(handover, 3)).length === 0, JSON.stringify(got(handover, 3)));
t('12b the same trk row above the marker (a real pult sale) → derived', JSON.stringify(got(handover, 2)) === JSON.stringify({ '2': 1005 }), JSON.stringify(got(handover, 2)));
t('12c no marker yet → no trk row is trusted', Object.keys(got(handover, null)).length === 0);
// 12d: M was touched by the 1.0.45 backfill (version 2) — its value assumed the gap came after it.
const backfilledM = [row(1, 10, 1000), row(2, 5, null), row(3, 4, 1019, 'trk', 2), row(4, 10, 1039, 'lost')];
t('12d M with version 2 (backfilled / edited) → nothing', Object.keys(got(backfilledM)).length === 0, JSON.stringify(got(backfilledM)));
// 12e: a damaged cloud copy (reason NULL) can never close a run.
t('12e M with reason NULL → nothing', Object.keys(got([row(1, 10, 1000), row(2, 5, null), row(3, 4, 1019, null)])).length === 0);
// 12f: an ERP order ('pos') is never a gap row → trusted even below the marker.
const posEnd = [row(1, 10, 1000), row(2, 5, null), row(3, 4, 1009, 'pos')];
t("12f M 'pos' below the marker → derived", JSON.stringify(got(posEnd, 99)) === JSON.stringify({ '2': 1005 }), JSON.stringify(got(posEnd, 99)));

// 11. derive902ForItems: one span per NULL RUN, loaded through the store.
(async () => {
  const table: Record<string, Chain902Row[]> = {
    'f1/c1': owner,
    'f1/c2': [row(90, 1, 50), row(91, 2, null), row(92, 3, 55)],
    'f2/c1': [row(5, 1, 70), row(6, 2, null), row(7, 3, 75)], // same columnId as f1/c1 on the cloud (edge-local ids) — must stay apart
  };
  const calls: string[] = [];
  const store = {
    measuredBefore: async (f: string | null, c: string, before: string | number) => {
      calls.push('before');
      return [...table[`${f}/${c}`]].reverse().find((r) => r.lifetimeCounterL != null && Number(r.id) < Number(before)) ?? null;
    },
    measuredAfter: async (f: string | null, c: string, after: string | number) => {
      calls.push('after');
      return table[`${f}/${c}`].find((r) => r.lifetimeCounterL != null && Number(r.id) > Number(after)) ?? null;
    },
    rowsBetween: async (f: string | null, c: string, from: string | number, to: string | number) => {
      calls.push('between');
      return table[`${f}/${c}`].filter((r) => Number(r.id) >= Number(from) && Number(r.id) <= Number(to));
    },
  };
  const items = [
    { ...owner[1], fillialId: 'f1', columnId: 'c1' },
    { ...table['f1/c2'][1], fillialId: 'f1', columnId: 'c2' },
    { ...table['f2/c1'][1], fillialId: 'f2', columnId: 'c1' },
    { ...owner[2], fillialId: 'f1', columnId: 'c1' }, // measured → not loaded
  ];
  const res = await derive902ForItems(items as any, store, 0);
  t('11a every NULL item of the page derived, branches kept apart',
    res.get('83077') === 1734032.78 && res.get('91') === 52 && res.get('6') === 72 && res.size === 3,
    JSON.stringify([...res]));
  t('11b one span (3 reads) per NULL run', calls.length === 9, `${calls.length} reads`);

  // 11c: a filtered page whose two NULL rows of one column lie far apart reads two SMALL
  // spans, never the 1000 rows between them.
  const long: Chain902Row[] = [row(1, 1, 100), row(2, 2, null), row(3, 3, 105)];
  let l902 = 105;
  for (let id = 4; id <= 1003; id++) long.push(row(id, 1, (l902 += 1)));
  long.push(row(1004, 2, null), row(1005, 3, l902 + 5));
  table['f1/c9'] = long;
  const spans: number[] = [];
  const spanStore = { ...store, rowsBetween: async (f: string | null, c: string, from: string | number, to: string | number) => {
    const r = await store.rowsBetween(f, c, from, to);
    spans.push(r.length);
    return r;
  } };
  const far = await derive902ForItems([{ ...long[1], fillialId: 'f1', columnId: 'c9' }, { ...long[1003], fillialId: 'f1', columnId: 'c9' }] as any, spanStore, 0);
  t('11c far-apart NULL rows → two spans of 3 rows each, both derived',
    JSON.stringify(spans) === '[3,3]' && far.get('2') === 102 && far.get('1004') === l902 + 2,
    `spans=${JSON.stringify(spans)} got=${JSON.stringify([...far])}`);
  console.log(`\n=== RESULT: ${allOk ? 'ALL PASS' : 'FAILURES ABOVE'} ===`);
  process.exit(allOk ? 0 : 1);
})();
