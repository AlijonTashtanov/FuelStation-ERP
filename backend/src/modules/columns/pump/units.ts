/**
 * Pure unit conversions shared by every pump adapter — litres ↔ millilitres ↔
 * centilitres, so'm ↔ kopecks, and the money derivation.
 *
 * The dongle proxy needs exactly these conversions to present the dongle's
 * integer units (millilitres, centilitres, kopecks) as the numbers the bus
 * sees; the simulator uses the same money derivation, so both adapters do
 * the arithmetic in one place.
 */

/** The pump reports live dispensed volume in millilitres; ÷1000 → litres. */
export const ML_PER_LITER = 1000;

/** Lifetime/shift counter registers are centilitres; ÷100 → litres. */
export const CL_PER_LITER = 100;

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

/** Money for a fill: litres × locked per-litre, rounded to whole so'm. */
export function amountFor(liters: number, somPerLiter: number): number {
  return Math.round(liters * somPerLiter);
}
