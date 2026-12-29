/**
 * Pure dose arithmetic for the UZSG-1 pump — litres ↔ millilitres ↔ kopecks and
 * the money derivation, plus the tolerances the fill state machine keys on.
 *
 * NO imports, NO I/O — every function here is a pure, unit-testable conversion.
 * Centralised so the "×1000 here, ÷100 there" wire scaling lives in ONE place
 * instead of being re-derived in the driver, the counter reader and the bus (a
 * source of drift in v1).
 */

/** The pump reports live dispensed volume in millilitres during a Pusk; ÷1000 →
 *  litres. (The lifetime COUNTER register is centilitres ÷100 — a different
 *  field; see counter-reader. Don't confuse the two.)
 *  NB (field fact, 2026-07-18): the firmware effectively WORKS at 2-decimal
 *  (0.01 L) granularity — counters are cl, the pult displays 2 dp — the ml
 *  encoding is just the wire format. Keep tolerances ≥ one 0.01 L step in
 *  mind; never tighten DOSE_COMPLETE_EPSILON_L below what a 10 ml-stepping
 *  register can actually report. */
export const ML_PER_LITER = 1000;

/** Lifetime/shift counter registers are centilitres; ÷100 → litres. */
export const CL_PER_LITER = 100;

/** Tolerance (L) for "the dose has reached its target". The pump's two-stage
 *  hardware deceleration lands within a few millilitres of the preset, so a
 *  fill is "complete" once the live reading is within this of the cap. Matches
 *  v1's `retainedLiters >= doseCap - 0.005`. */
export const DOSE_COMPLETE_EPSILON_L = 0.005;

/** Rounding slack (L) for counter/gap comparisons — swallows sub-0.1 L
 *  centilitre-vs-litre rounding noise. Matches v1's GAP_EPSILON_L. */
export const GAP_EPSILON_L = 0.1;

/** Round a litre value to the wire's 1 ml resolution (3 decimals). */
export function roundLiters(liters: number): number {
  return +Number(liters).toFixed(3);
}

/** Litres → the pump's 6-digit millilitre Volume field value. */
export function litersToMl(liters: number): number {
  return Math.round(liters * ML_PER_LITER);
}

/** A millilitre reading (live dispense Volume field) → litres. */
export function mlToLiters(ml: number): number {
  return roundLiters(ml / ML_PER_LITER);
}

/** A centilitre counter reading → litres. */
export function clToLiters(cl: number): number {
  return roundLiters(cl / CL_PER_LITER);
}

/** Per-litre price (whole so'm) → the pump's kopeck price field (×100). */
export function somToKopecks(somPerLiter: number): number {
  return Math.round(somPerLiter * 100);
}

/** Money for a fill: litres × locked per-litre, rounded to whole so'm. The pump
 *  never reports a total — it's always derived from volume × the locked rate so
 *  a mid-fill price change can't re-value fuel already dispensed (invariant
 *  I20). */
export function amountFor(liters: number, somPerLiter: number): number {
  return Math.round(liters * somPerLiter);
}

/** Is `liters` at/over `cap` within the dose-complete tolerance? */
export function reachedDose(liters: number, cap: number): boolean {
  return liters >= cap - DOSE_COMPLETE_EPSILON_L;
}
