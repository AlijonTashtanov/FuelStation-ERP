# ERP ↔ kolonka platasi (wire) ↔ pult tablo — hisob-kitob sinxronlash strategiyasi

**Status:** ⏸ kechiktirilgan — foydalanuvchi o'ylab ko'rishni xohlaydi
**Sana:** 2026-06-02
**Mavzu:** AZS-ning uchchala hisoblagich manbai (ERP DB, wire counter, pult tablo)'ni sinxron qilish strategiyasi.

---

## 1. Foydalanuvchining asl savoli

> "Qanday qilib ERP bilan kolonka platasidagi hisob-kitobni bir xil qilish mumkin? Sen nimani maslahat berasan?"

## 2. Asosiy haqiqat — uchchala manba teng bo'la olmaydi

| Manba | Ishonchli? | Wire orqali boshqariladi? | Reset qilinishi mumkin? |
|-------|-----------|---------------------------|------|
| **ERP DB** (`sales` jadval) | ✅ 100% | — (bizning kod) | Soft-delete bilan |
| **Wire counter** (magic 000019) | ✅ 95% (monotonic, firmware quirks) | ✅ Faqat o'qish | ❌ Reset qilmaymiz (intentionally) |
| **Pult tablo "смена" displeyi** | ⚠️ Operator vizual uchun | ❌ **YO'Q** (alohida hardware counter) | ❌ Faqat fizik reset / servis menyu |

**Asosiy cheklov:** pult tablo'sini wire'dan boshqarib bo'lmaydi (bu loyihada [UZSG1-PROTOCOL-FULL.md §6](./UZSG1-PROTOCOL-FULL.md) reverse engineering paytida tasdiqlangan).

## 3. Tavsiya etiladigan arxitektura: "ERP truth, Wire audit"

**Yagona haqiqat manbai = ERP DB.** Wire counter — nazorat vositasi. Pult tablo — informativ (operator uchun ko'rgazma).

### Tushuntirish

1. **UI/hisobotlar** ERP DB'dan o'qiydi
2. **Wire counter har smena open/close'da snapshot olinadi** (allaqachon bor)
3. **Smena yopilganda reconciliation tekshiruv**:
   ```
   wire_delta = pultCountersAtClose[colId] - pultCountersAtOpen[colId]
   erp_sales = SUM(sales.liters) shu smena shu kolonka uchun
   
   |wire_delta - erp_sales| < 0.5 L   → ✅ OK
   wire_delta > erp_sales             → ⚠️ Wire-bypass (ERP'siz quyilgan)
   wire_delta < erp_sales             → 🚨 Counter reset / fraud
   ```
4. **Mismatch** bo'lsa — alert + audit log yozuvi
5. **Pult tablo** — operator vizual ish uchun, **fiskal hujjat emas**

## 4. Mavjud holat (allaqachon implementatsiya qilingan)

| Komponent | Joy | Holati |
|-----------|-----|--------|
| Pult-init fill detection → Sale yoziladi (`reason='pult_initiated'`) | [uzsg1-driver.ts](../backend/src/modules/columns/serial/uzsg1-driver.ts) | ✅ |
| Wire-gap reconcile on connect → `Sale(reason='wire_gap')` | [columns-bus.service.ts](../backend/src/modules/columns/serial/columns-bus.service.ts) | ✅ |
| Smena open/close counter snapshot (`pultCountersAtOpen/Close`) | [shifts.service.ts](../backend/src/modules/shifts/shifts.service.ts) | ✅ |
| `Sale.reason` ga `pult_initiated`, `wire_gap` qo'shildi | [sales.service.ts](../backend/src/modules/sales/sales.service.ts) | ✅ |
| Frontend Sales badge'lar | [Sales.tsx](../frontend/src/pages/Sales.tsx) | ✅ |
| Magic 000016 reset olib tashlandi (counter monotonic) | [uzsg1-driver.closeShift()](../backend/src/modules/columns/serial/uzsg1-driver.ts) | ✅ |

## 5. Variantlar — keyingi safar tanlash

### Variant A — Smena yopish reconciliation hisoboti
**Vaqt:** ~2-3 soat
**Ish:** ShiftDetailModal'ga yangi "Counter Reconciliation" jadvali qo'shish.

Misol UI:
```
Kolonka |  Wire delta  |  ERP sotuv  |  Farq    |  Status
№1      |   17.50 L   |   17.45 L   |  +0.05 L |  ✅ OK
№2      |   21.30 L   |   18.20 L   |  +3.10 L |  ⚠️ Wire-bypass: 3.10 L
№3      |    8.00 L   |   12.50 L   |  -4.50 L |  🚨 Counter reset
```

**Foyda:**
- Operator/admin shift close paytida darhol mismatch ko'radi
- Wire-bypass fraud tezroq aniqlanadi
- Counter monotonic ekanligi monitor qilinadi (-delta = reset signal)

**Texnik reja:**
1. `ShiftsService.close()` natijasiga `reconciliation: { columnId, wireDelta, erpSales, diff, status }[]` qaytarish
2. Frontend `ShiftDetailModal` ga jadval (rang badge'lari bilan)
3. Mismatch > 0.5 L → audit log entry (`AuditLog`)
4. (ixtiyoriy) Settings'ga "tolerance threshold" (default 0.5 L)

### Variant B — Smart-rozetka bilan fizik pult reset
**Vaqt:** ~1 kun ish + hardware xarid (~$20-40 har kolonka)
**Ish:** Har smena yopilganda kolonkaga quvvat 3-5s uzilib qayta yoqiladi → pult tablo 0 ga tushadi.

**Plyuslar:** operator uchun toza UX (pult ham har smena 0 dan boshlanadi).
**Minuslar:**
- Hardware xarid har kolonka uchun (Shelly Plus 1, Sonoff yoki USB-HID relay)
- Backend yangi modul: `relay/` (HTTP/MQTT/USB driver)
- Quvvat uzilganda EEPROM corruption kichik xavfi (kam, lekin bor)
- Kolonka qayta yondaganda **qayta initsializatsiya** (set-price qayta yuborish, ulanish qayta o'rnatish)

**Texnik reja** ([SHIFT-CLOSE-PULT-RESET-TODO.md](./SHIFT-CLOSE-PULT-RESET-TODO.md) "Yo'l A" qarang)

### Variant C — Hammasini birga (A + B)
**Vaqt:** ~2 kun ish + hardware
**Eng kuchli kombinatsiya:** ERP yagona haqiqat (A), wire counter audit (A), pult tablo ham toza (B).

### Variant D — Hech narsa qilmang
Mavjud infrastruktura yetarli, operatorlar wire-bypass holatlarini qo'lda topadi.

## 6. Bog'liq kechiktirilgan task'lar

Bu strategiya quyidagilarni birlashtiradi:

- **[SHIFT-CLOSE-PULT-RESET-TODO.md](./SHIFT-CLOSE-PULT-RESET-TODO.md)** — Yo'l B (display strategy) qisman bajarildi, Yo'l A (smart relay) — Variant B'da
- **[COLUMN-DEVICE-IDENTITY-TODO.md](./COLUMN-DEVICE-IDENTITY-TODO.md)** — Bosqich 2 (counter discontinuity detection) — Variant A'da reconciliation bilan o'xshash

## 7. Keyingi safar shu yerdan davom etish uchun

1. Bu faylni o'qing.
2. Foydalanuvchidan **Variant A / B / C / D** ni tanlashni so'rang.
3. **Variant A** tanlansa — bevosita boshlasak bo'ladi (kichik, oson, yangi hardware kerak emas).
4. **Variant B** yoki **C** tanlansa — avval smart-rozetka modeli (Shelly / Sonoff / USB-HID) tanlash, keyin backend `relay/` moduli.
5. Tanlangan bo'lsa — alohida git branch (`feat/erp-wire-reconciliation`).

## 8. Tegishli fayllar

- Backend:
  - [shifts.service.ts](../backend/src/modules/shifts/shifts.service.ts) — reconciliation logikasi shu yerga
  - [columns-bus.service.ts](../backend/src/modules/columns/serial/columns-bus.service.ts) — counter snapshot allaqachon bor
  - [sales.service.ts](../backend/src/modules/sales/sales.service.ts) — Sale.reason kengaytmasi
- Frontend:
  - [ShiftDetailModal.tsx](../frontend/src/components/ShiftDetailModal.tsx) — reconciliation jadvali shu yerga
- Protokol:
  - [UZSG1-PROTOCOL-FULL.md §6](./UZSG1-PROTOCOL-FULL.md) — wire reset cheklovi
  - [SHIFT-CLOSE-PULT-RESET-TODO.md](./SHIFT-CLOSE-PULT-RESET-TODO.md), [COLUMN-DEVICE-IDENTITY-TODO.md](./COLUMN-DEVICE-IDENTITY-TODO.md) — bog'liq rejalar
