/** Format a numeric value (or string from a backend DECIMAL column) with thousand separators and 2 decimals. */
export function fmtLiters(n: number | string | null | undefined): string {
  return Number(n ?? 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** <LiveNumber> formatters for the live fill readout. Module-level so the prop is
 *  stable, and one cached Intl formatter (same output as `n.toLocaleString()`):
 *  they run up to ~30×/s per number while a column fills. */
const intFmt = new Intl.NumberFormat();
export const fmtLiveLiters = (v: number): string => v.toFixed(2);
export const fmtLiveAmount = (v: number): string => intFmt.format(Math.round(v));

/** Format the 902 lifetime counter with comma thousands + dot decimal, 3 dp —
 *  e.g. 776182.87 → "776,182.870", to the millilitre as on the dispenser's own
 *  display (865.348 must not read 865.35). Locale pinned to en-US so the grouping is
 *  always a comma and the decimal a dot, regardless of the browser locale. */
export function fmt902(n: number | string | null | undefined): string {
  return Number(n ?? 0).toLocaleString('en-US', {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
}

/** Format a date/time without seconds — e.g. "18.06.2026, 14:35". Returns '—' for empty input. */
export function fmtDateTime(d: string | number | Date | null | undefined): string {
  if (!d) return '—';
  return new Date(d).toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Format a date WITHOUT time as locale-independent YYYY-MM-DD — e.g. "2026-08-03".
 *  Deliberately NOT Intl/toLocale: the uz-UZ locale in V8 has no long month names
 *  and renders `month:'long'` as the ICU fallback code "M08", producing "2026 M08 3".
 *  Uses local calendar parts (matches the app's other numeric date rendering).
 *  Returns '—' for empty/invalid input. */
export function fmtDate(d: string | number | Date | null | undefined): string {
  if (!d) return '—';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '—';
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

/** Round a value (or backend DECIMAL string) to 2 decimals as a Number — useful for input `value=` so trailing zeros are dropped and the input shows e.g. 4773.5 instead of 4773.500. */
export function round2(n: number | string | null | undefined): number {
  return Math.round(Number(n ?? 0) * 100) / 100;
}

/* ---- LPG litres ↔ metric tonnes via the invoice-style litres-per-kg
   coefficient ("1 kg = 1.85 L", i.e. 1/density) — the form suppliers quote. ---- */

/** liters / (litersPerKg × 1000) → tonnes. Sign-preserving (negative adjustments stay negative). */
export function litersToTons(
  liters: number | string | null | undefined,
  litersPerKg: number | string | null | undefined,
): number {
  const c = Number(litersPerKg) || 1.85;
  return Number(liters ?? 0) / (c * 1000);
}

/** tonnes × 1000 kg × litersPerKg → liters. */
export function tonsToLiters(
  tons: number | string | null | undefined,
  litersPerKg: number | string | null | undefined,
): number {
  const c = Number(litersPerKg) || 1.85;
  return Number(tons ?? 0) * 1000 * c;
}

/** Format tonnes with 3 decimals (kg resolution) — e.g. 26.4 → "26.400". */
export function fmtTons(n: number | string | null | undefined): string {
  return Number(n ?? 0).toLocaleString(undefined, {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
}

/** Round to 3 decimals as a Number — for tonne input `value=`. */
export function round3(n: number | string | null | undefined): number {
  return Math.round(Number(n ?? 0) * 1000) / 1000;
}
