/** "1 kg = ? L" of petrol when nothing says which grade it is (0.750 kg/L). */
export const PETROL_LITERS_PER_KG = 1.33;

/**
 * "1 kg = ? L" for a product whose own value was not entered: 1 / its average density.
 *
 * Petrol by grade — 0.715 (AI-80), 0.735 (AI-92), 0.750 (AI-95), 0.765 kg/L (AI-98), the
 * averages published for converting litres into tonnes (Russian tax service, letter
 * 03-3-09/0412/23@ of 24.03.2005). Diesel — 0.84, inside the 820–845 kg/m³ of
 * GOST 32511 / EN 590. A real batch differs by a few per cent, so the value from the
 * supplier's paperwork, typed on the product, always wins.
 */
export function standardLitersPerKg(code: string): number {
  const octane = Number(/(?:^|\D)([789]\d|100)(?!\d)/.exec(code)?.[1] ?? 0);
  if (octane >= 98) return 1.31;
  if (octane >= 95) return 1.33;
  if (octane >= 90) return 1.36;
  if (octane >= 70) return 1.4;
  // DT, Dizel, ДТ, Дизель, Euro-DT, Yozgi solyarka — a word of its own, or "Oddiy
  // benzin" would be one.
  if (/(?:^|[^a-zа-яё])(?:dt|di[esz]|sol[iy]|дт|диз|соляр)/i.test(code)) return 1.19;
  return PETROL_LITERS_PER_KG;
}
