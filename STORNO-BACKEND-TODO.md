# TODO: Tank storno fixes — azs-erp **backend** (edge + cloud)

> Status: **PENDING** — the azs-erp-ceo fixes are already implemented/shipped; the
> backend (edge + cloud) still needs the same treatment.
> Created: 2026-09-13.

## Background — the storno cross-period bug
A tank storno ("Tuzatish") appends **two** rows and keeps the original:
- reversing `manual_adjust` — negative liters, `reversalOf` = original's `syncId`
- re-entry `delivery` — the corrected value
- the original storno'd `delivery` stays in place

Any period metric that sums tank_events as **"deliveries / приход / To'ldirildi"**
must EXCLUDE **both halves** of the storno pair. Otherwise, when a storno and its
original land in **different date ranges**, the period shows a nonsensical figure:
a lone storno → **−5,365,000**, a lone original → **+5,365,000**.

Correct "deliveries" definition (already applied in azs-erp-ceo):
```sql
SUM(liters) WHERE type='delivery'
  AND NOT EXISTS (SELECT 1 FROM tank_events st
                  WHERE st.reversalOf = te.syncId AND st.fillialId = te.fillialId
                    AND st.deletedAt IS NULL)
```
The running tank **BALANCE** stays the **NET of all types** (storno pairs cancel
cumulatively) — **do NOT change the balance**.

---

## Fix #1 (P1) — `statistics.service.ts` `tankChart`
**File:** `backend/src/modules/statistics/statistics.service.ts` (~L469-479, `deliveriesQb`)

Currently sums ALL types per bucket:
```ts
.addSelect('COALESCE(SUM(t.liters),0)', 'liters')
.addSelect('COALESCE(SUM(t.costAmount),0)', 'cost')
```
→ a storno bucket shows a negative "deliveries"/"cost".

**Seen on:** azs-erp **Statistics page** ("Kelishlar / Поставки" bars, `frontend/src/pages/Statistics.tsx`) **+ Excel export** (`export.service.ts` tankChart sheet: deliveries/cost/balance).

**Fix** (mirror the CEO's `tankFlowTimeline`): add a storno-free delivery sum for
the DISPLAY and keep an all-types `net` for the balance:
```ts
.addSelect(`COALESCE(SUM(CASE WHEN t.type='delivery' AND NOT EXISTS (
   SELECT 1 FROM tank_events st WHERE st.reversalOf=t.syncId AND st.fillialId=t.fillialId AND st.deletedAt IS NULL)
   THEN t.liters ELSE 0 END),0)`, 'liters')
.addSelect(`COALESCE(SUM(CASE WHEN t.type='delivery' AND NOT EXISTS ( ... ) THEN t.costAmount ELSE 0 END),0)`, 'cost')
.addSelect('COALESCE(SUM(t.liters),0)', 'net')   // for the running balance only
```
Then in the JS roll-up: `runningBalance += net - salesLiters` (use `net`, not
`liters`); the `deliveries`/`cost` returned to the chart use the storno-free sums.
The `dBefore` baseline (`SUM(liters)` where `createdAt < from`) STAYS all-types — no change.

**CEO reference (already done):** `azs-erp-ceo/src/server/stats/queries.ts` → `tankFlowTimeline`.

⚠️ **Edge SQL:** runs on SQLCipher too. `CASE` + correlated `NOT EXISTS` is standard
SQL (works on MySQL AND SQLite) — no `isSqlite` branch needed. But the raw-`Date`
bind rule still applies: keep using the QueryBuilder (it already does), never a raw
`.query()` with a JS Date.

---

## Fix #2 (P3, optional) — `tank.service.ts` `seedAvgCost`
**File:** `backend/src/modules/tank/tank.service.ts` (~L38-41)

Boot-only avg-cost seed sums `type='delivery'` costs over ALL time. After a storno
it counts BOTH the wrong original delivery AND the re-entry → skews the seeded avg.
Only runs when `avgCostPerLiter = 0` (fresh/legacy), and avgCost is continuously
re-rolled on every real delivery, so impact is tiny. Fix only if convenient:
exclude storno'd deliveries (`NOT EXISTS` storno) from the seed sum.

---

## NOT a bug (verified 2026-09-13)
- **Telegram report, dashboard KPIs, `summary()`** — carry NO tank data → storno-immune.
- **Running tank BALANCE** everywhere — net all-types → correct.
- **Excel tank-events LIST totals** — net of the visible rows (a ledger view); the
  storno rows are shown, so the total matches them — left as-is on purpose.

---

## Verify before deploy
- Repro pattern to copy: `scratchpad/filled-crossperiod-repro.js` (from the CEO work) —
  a storno's original on day 1 + storno/re-entry on day 2 → the day-2 "deliveries"
  bucket must show the re-entry only, never ±5.3M; the balance must stay exact.
- **Edge smoke:** boot `dist/main.js` with `DB_DRIVER=sqlcipher` on a throwaway DB,
  hit `GET /statistics/tank` + the Excel export path (`buildFullReport`).

## Deploy (both targets)
Backend change → **cloud first** (`git push` → deploy.yml), **then edge OTA**
(`release-edge.ps1 -Version 1.0.44`). Cloud-before-edge is mandatory (same as the
heartbeat feature rollout).
