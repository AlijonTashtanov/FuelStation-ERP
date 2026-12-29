# Smena yopilganda pult 901 hisoblagichi nollanmaydi — keyinga qoldirilgan task

**Status:** ⏸ kechiktirilgan — hardware cheklovi sababli backend wire orqali pult 901 ni nollay olmaydi.
**Sana:** 2026-06-01
**Keyin shu yerdan davom etish kerak.**

---

## 1. Foydalanuvchi talabi (asl)

"Dashboard'da smena yopish qilinganda kolonkaning miyasida ham smena yopilsin" — ya'ni operator
"Закрыть смену" tugmasini bosgach, kolonka pult'idagi **смена hisoblagichi (901)** ham nollanishi
kerak edi.

## 2. Hozir nima qilingan (mavjud kod)

Smena yopish flowi shu darajada **wire orqali** ishlaydi:

| Joy | Nima qiladi |
|-----|-------------|
| [shifts.service.ts:104-107](../backend/src/modules/shifts/shifts.service.ts#L104-L107) | `ShiftsService.close()` → DB yangilanishidan oldin `bus.closeShiftAll()` chaqiradi (precheck'dan keyin) |
| [columns-bus.service.ts](../backend/src/modules/columns/serial/columns-bus.service.ts) | `closeShiftAll()` — barcha ochiq driverlarni aylanadi, har biri uchun `closeShift()` chaqiradi, per-column natija qaytaradi |
| [uzsg1-driver.ts:234-257](../backend/src/modules/columns/serial/uzsg1-driver.ts#L234-L257) | `closeShift()` — `Sbros (cmd '7')` + `magic 000016 + Volume='000000'` yuboradi |
| [protocol/uzsg1.ts:52-54](../backend/src/modules/columns/protocol/uzsg1.ts#L52-L54) | `MAGIC_RESET_COUNTER = '000016'` konstantasi |
| [Dashboard.tsx](../frontend/src/pages/Dashboard.tsx) | "Закрыть смену" tugmasi `POST /shifts/:id/close` ga boradi |

Wire darajada hammasi **ishlaydi**. Lekin pult'ning 901 hisoblagichi **o'zgarmaydi**.

## 3. Nima uchun ishlamaydi — hardware cheklovi

[UZSG1-PROTOCOL-FULL.md §6](./UZSG1-PROTOCOL-FULL.md#L172-L188) reverse-engineering live testi
quyidagini aniq tasdiqlagan:

> User 2L quygach:
> - Wire `magic 000012` Volume: 0 → 210 cl ← **TURDI**
> - Pult tablo smena: 0 → 0 ← **O'ZGARMADI**
>
> Demak **pult'ning "smena total" displeyi ALOHIDA counter**'ni o'qiydi, wire orqali topilmadi.

Reverse engineering paytida quyidagilar sinab ko'rilgan va **hech biri 901'ga ta'sir qilmagan**:
- Magic 000020-000099, 0x80+, har xil 6-raqamli patternlar
- `cmd '7' Sbros` + qo'shimcha magic
- `magic 000011 + Volume=999999`
- `magic 000016 + Volume=000000` ← **biz hozir yuborayotgan**

Yagona ma'lum yo'llar (§6'da yozilgan):
1. Pult menyu navigatsiyasi **servis paroli** ostida (operator parol kira olmaydi)
2. Kolonkani **fizik quvvatdan uzib** qayta yoqish
3. **EEPROM chipini dasturlash** (chip programmer bilan)

## 4. Ikki yo'l (keyin tanlash kerak)

### Yo'l A — Hardware echimi: smart-rozetka / USB relay

Har bir kolonkaga **Wi-Fi yoki USB orqali boshqariladigan rele** o'rnatiladi (masalan,
Shelly Plus 1, Sonoff, USB HID Relay). ERP smena yopilganda relega signal yuboradi → quvvat
~3-5 sekundga uziladi → kolonka qayta yoqilgach, pult 901 nollanadi.

**Plyuslar:** 100% ishonchli (fizik reset), barcha kolonkalar uchun bir xil yechim.
**Minuslar:**
- Qo'shimcha hardware (har bir kolonka uchun ~$20-40 rele)
- Backend'ga **yangi modul** kerak: `relay/` (HTTP/MQTT/USB driver, smena yopishda chaqiriladi)
- Kolonka qayta yoqilgach **qayta initsializatsiya** — narx (set-price) qayta yuborilishi kerak, ulanish qayta o'rnatilishi kerak. Bu `BootstrapModule.onApplicationBootstrap` flow'iga o'xshash, lekin per-column.
- Quvvat uzilganda **EEPROM corruption** xavfi (kam, lekin bor) — ehtiyot bo'lib amalga oshirish kerak

**Texnik reja:**
1. `backend/src/modules/columns/column.entity.ts` ga `relayEndpoint?: string` (URL/MAC) qo'shish
2. `backend/src/modules/relay/` moduli — `RelayService.cyclePower(columnId, durationMs=3000)`
3. `ColumnsBusService.closeShiftAll()` ichida (yoki `ShiftsService.close()` ichida) — wire reset'dan keyin, agar `relayEndpoint` mavjud bo'lsa: `await relay.cyclePower(...)` → `await sleep(5000)` → `await bus.openColumn(...)` (driver qayta open)
4. Frontend: kolonka edit modaliga `relayEndpoint` maydoni
5. Smart-rozetka modeli tanlash — qaysi protokol (HTTP/MQTT/Modbus/USB)?

### Yo'l B — Display strategy: pult 901'ni inkor qilish

Operator dashboard'da **pult 901 sonini ko'rsatmaslik**. Buning o'rniga **ERP'ning o'zi hisoblagan
smena umumiy litrini** ko'rsatish (allaqachon bor: `Shift.totalLiters`). Pult tablosida eski raqam
qolib ketsa ham — bu **informativ**, fiskal manba **ERP DB**.

**Plyuslar:** kod o'zgarishi minimal, qo'shimcha hardware yo'q.
**Minuslar:** operator pult'ga qarab "noto'g'ri" raqam ko'rishi mumkin — o'qitish kerak.

**Texnik reja:**
1. [Dashboard.tsx](../frontend/src/pages/Dashboard.tsx) — 901/902 panelida
   - **901** o'rnida: ERP'ning `Shift.totalLiters / N` (kolonka bo'yicha taqsimlash kerak)
     yoki yanada to'g'ri: `Sale.litersSold` joriy smena uchun shu kolonka bo'yicha sum
   - **902** o'rnida: hozirgi `magic 000019` (lifetime — bu **wire orqali ishlaydi**, qoldirsa bo'ladi)
2. Backend: `GET /columns/counters` — `shiftLiters` ni Sale'lardan hisoblash:
   ```sql
   SELECT column_id, SUM(liters_sold) FROM sales
   WHERE shift_id = :openShiftId GROUP BY column_id
   ```
3. UI da inline tooltip: "ERP hisoblagani — pult ko'rsatkichi farq qilishi mumkin"
4. Hozirgi `Uzsg1Driver.readCounters()` da magic 000011 o'qishni o'chirib qo'yish (faqat 000019 qoldirish) — vendor warning bo'yicha har bir read pult display'ini "flicker" qiladi, foydasiz bo'lsa o'chirgan ma'qul.

### Yo'l C — Aralash (ehtimol eng yaxshi)

- Yo'l B'ni darhol qilamiz (visible smena = ERP)
- Yo'l A ni kelajakda **opt-in** sifatida qo'yamiz: kolonka entity'sida `relayEndpoint` bo'sh
  bo'lsa — wire-only reset (hozirgi), to'lgan bo'lsa — relay cycle ham qo'shiladi.

## 5. Bilib qo'yish kerak (oldindan tekshirilgan)

- **902 (umrbod hisoblagich)** wire orqali `magic 000019` bilan **ishlaydi**, `readCounters()` ni
  o'zgartirish shart emas (Yo'l A yoki C uchun).
- **Закрыть смену** flow'ida hozir hardware quyish bilan band emasligini precheck
  (`anyFilling()`) tasdiqlaydi — ya'ni `closeShiftAll()` chaqirilganda barcha kolonkalar idle.
  Relay cycle paytida xavfsiz.
- `ColumnsBusService.openColumn()` allaqachon bor (qayta ulanishni boshqaradi); kolonka qayta
  yoqilgach uni qayta chaqirish mumkin.

## 6. Keyingi safar shu yerdan davom etish uchun

1. Bu faylni o'qing.
2. Foydalanuvchidan **Yo'l A / B / C qaysisini tanlashni** so'rang.
3. **Yo'l A yoki C** tanlansa — qaysi smart-rozetka modeli (Shelly / Sonoff / USB-HID / boshqa)
   ishlatilishini aniqlang. Bu protokol/integratsiya tanlovini belgilaydi.
4. **Yo'l B yoki C** tanlansa — birinchi navbatda Dashboard 901 ustunini `Sale`'lardan hisoblanadigan
   shift-liters bilan almashtirish (yuqoridagi reja).
5. Tanlangan reja bo'yicha **alohida git branch** yarating (`feat/shift-pult-reset`).

## 7. Tegishli fayllar (tezkor murojaat uchun)

- Backend:
  - [backend/src/modules/shifts/shifts.service.ts](../backend/src/modules/shifts/shifts.service.ts)
  - [backend/src/modules/columns/serial/columns-bus.service.ts](../backend/src/modules/columns/serial/columns-bus.service.ts)
  - [backend/src/modules/columns/serial/uzsg1-driver.ts](../backend/src/modules/columns/serial/uzsg1-driver.ts)
  - [backend/src/modules/columns/protocol/uzsg1.ts](../backend/src/modules/columns/protocol/uzsg1.ts)
  - [backend/src/modules/columns/columns.controller.ts](../backend/src/modules/columns/columns.controller.ts) — `GET /columns/counters`
- Frontend:
  - [frontend/src/pages/Dashboard.tsx](../frontend/src/pages/Dashboard.tsx) — `pultCounters` paneli
- Protokol:
  - [UZSG1-PROTOCOL-FULL.md §6](./UZSG1-PROTOCOL-FULL.md#L172-L188) — wire reset topilmadi
  - [TRK-COMMANDS.md](./TRK-COMMANDS.md) — magic 000011/000019 ma'lumoti
