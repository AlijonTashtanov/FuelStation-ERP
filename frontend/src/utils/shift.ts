/** One tank's level at a shift boundary (backend `ShiftTankSnapshot`). */
export interface ShiftTankSnap {
  tankSyncId: string;
  number: number;
  name: string;
  fuelCode: string | null;
  fuelName: string | null;
  liters: number;
}

/** One product's retail price at a shift boundary (backend `ShiftPriceSnapshot`). */
export interface ShiftPriceSnap {
  fuelTypeSyncId: string;
  fuelCode: string;
  fuelName: string;
  pricePerLiter: number;
}

/** Short label of a tank in a shift snapshot: "№1 · AI-92". */
export const tankSnapLabel = (t: ShiftTankSnap): string => `№${t.number}${t.fuelCode ? ` · ${t.fuelCode}` : ''}`;

// Smena bugungi kundan oldin ochilgan bo'lsa "stale" — kalendar kun bo'yicha
// (24h o'tganini emas). Aks holda kecha 20:00 da ochilgan smena ertasi kuni
// 09:00 da hali "yangi" deb ko'rinadi va alert chiqmaydi.
export function isShiftStale(openedAt: string): boolean {
  const opened = new Date(openedAt);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return opened.getTime() < startOfToday.getTime();
}
