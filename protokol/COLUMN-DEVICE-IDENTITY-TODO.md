# Kolonka qurilmasini identifikatsiya qilish va miyya almashtirilishini aniqlash — keyinga qoldirilgan task

**Status:** ⏸ kechiktirilgan — foydalanuvchi keyinroq qaytib ishlashni xohlaydi
**Sana:** 2026-06-01
**Keyin shu yerdan davom etish kerak.**

---

## 1. Foydalanuvchining savoli (asl)

> "Agar quyilishlar paytida kolonkaning miyyasi alishtirib qo'yilsa, ushbu kolonkada xatolik ko'rsatiladimi?"

Ya'ni: AZS xodimi/o'g'rini UZSG-01 boshqaruv platasini almashtirib, sotuvlarni "yo'qotishi" mumkinmi — va ERP buni aniqlay oladimi?

## 2. Asosiy topshiriqlar (tahlildan kelib chiqqan)

- **UZSG-01 wire protokoli orqali serial/model raqami o'qib bo'lmaydi** (Iskra 1.72 spec §3.1.1'da bunday buyruq yo'q). Manual kiritish kerak.
  - **TASDIQ (2026-06-23, `TechnoProject.bpl` RE):** TopazAZS UZSG-1 drayveri butun bo'yicha qidirildi — device serial/UUID/version o'qish wire-komandasi **YO'Q**. `DeviceInfo`→`PluginInfo` (faqat dasturiy plugin metama'lumoti), `GetNum` = sozlangan kanal raqami, `FLocalPumpGUID` = dasturiy GUID (qurilmadan emas), butun binar'da faqat `GetVersionExW` (Windows OS API). Demak manual-serial + **902 lifetime-counter monotonligi** yagona yo'l ekani mustahkamlandi.
- **Faqat manual serial saqlash miyya almashtirilganini aniqlamaydi** — chunki wire serial qaytarmagani uchun ERP almashtirilgan miyyaning serial'ini bilolmaydi.
- **Bilvosita signallar bor**:
  - COM disconnect/reconnect (har almashtirish kabel uziladi)
  - **Lifetime counter discontinuity** — eng kuchli signal. Yangi miyya boshqa qiymat ko'rsatadi.
  - `cmd 'A'` firmware flag baytlarining o'zgarishi
- **Software + fizik plomba** kombinatsiyasi — eng ishonchli himoya.

## 3. Reja — 3 bosqich

### Bosqich 1 — Manual identifikatsiya maydonlari

[FuelColumn entity](../backend/src/modules/columns/column.entity.ts) ga qo'shish:

```ts
serialNumber?: string         // korpus stikeridan (qo'lda)
firmwareVersion?: string      // pult servis menyusidan (qo'lda)
manufacturer?: string         // default "Texno-AZS"
model?: string                // default "UZSG-01" yoki "ASKA-02"
installedAt?: Date            // o'rnatilgan sana (qo'lda)
lifetimeBaselineL?: number    // installedAt paytidagi lifetime counter (qo'lda 1 marta)
```

Frontend: [Columns.tsx](../frontend/src/pages/Columns.tsx) edit modaliga shu maydonlarni qo'shish.

Foyda: hisobotlar, audit, texnik xizmat tarixi.

### Bosqich 2 — Avtomatik aniqlash logikasi

**Yangi entity:** `ColumnDeviceEvent` (avtomatik to'ldiriladi)
```ts
id, columnId, eventType: 'reconnected' | 'counter_jump' | 'firmware_mismatch' | 'wire_gap'
lifetimeBefore?: number, lifetimeAfter?: number, deltaL?: number
firmwareFlagBefore?: string, firmwareFlagAfter?: string
detectedAt: Date, severity: 'info' | 'warn' | 'critical'
notes?: string                // operator/admin qo'lda yozadi keyinroq
resolvedAt?: Date, resolvedById?: string
```

**Backend logikasi** ([ColumnsBusService](../backend/src/modules/columns/serial/columns-bus.service.ts) ga qo'shiladi):

`FuelColumn` ga qo'shiladigan yana 2 ta avtomatik maydon:
```ts
lastLifetimeSeen?: number     // backend oxirgi ko'rgan counter
lastLifetimeSeenAt?: Date
lastFirmwareFlag?: string
```

Har `connected:true` event'ida (driverning `OnModuleInit` poll'ida ham):
1. `readCounters()` chaqirish, lifetime counter olish
2. Solishtirish:
   - **`lifetime < lastLifetimeSeen`** → `counter_jump` critical: "Counter pasaydi! Miyya almashtirilgan bo'lishi mumkin"
   - **`lifetime - lastLifetimeSeen > SUM(sales since lastLifetimeSeenAt) + 1L`** → `wire_gap` warn: "Wire'siz quyish yoki miyya almashtirilgan"
   - **`cmd 'A'` flag o'zgargan** → `firmware_mismatch` warn
3. Event yaratish + `lastLifetimeSeen` ni yangilash

**Migration boshlanish:**
- Bosqich 1'dagi `lifetimeBaselineL` qo'lda kiritilgan bo'lsa, `lastLifetimeSeen` shu qiymatdan boshlanadi
- Aks holda — birinchi muvaffaqiyatli o'qish baseline bo'ladi (bu paytda hech qanday almashtirish detected bo'lmaydi)

### Bosqich 3 — Operator/Admin UI

- **Dashboard kolonka kartochkasida 🚨 badge** — agar shu kolonkada ochiq `ColumnDeviceEvent` bo'lsa (resolvedAt=null)
- **Yangi admin sahifa: "Qurilma jurnali"** — barcha `ColumnDeviceEvent` ro'yxati, filter (kolonka/sana/severity), har birini "ko'rib chiqildi" deb belgilash imkoni
- **Email/Telegram alert** — `critical` severity'da darhol xabar (`SettingsModule`'dagi `SYNC_REMOTE_URL` yo'naltirgichidan foydalanish mumkin)

## 4. Fizik himoya bo'yicha eslatma (software'dan tashqari)

Software almashtirilganini **ehtimoliy** aniqlaydi. Aniq aniqlash uchun:

- **Tamper-evident plomba** UZSG-01 platasi qutisiga — qaytarib bo'lmaydigan stiker yoki shisha muhri
- ERP'da har inspeksiya (smena ochilishi) paytida operator "plomba butun" deb tasdiqlash maydoni
- Plomba buzilgan bo'lsa — kolonka avtomatik bloklanadi (operator quya olmaydi)

## 5. Bog'liq mavzular (oldindan ishlangan/qoldirilgan)

- [SHIFT-CLOSE-PULT-RESET-TODO.md](./SHIFT-CLOSE-PULT-RESET-TODO.md) — smena yopilganda pult 901'ni nollash. Hozir `closeShift()` `magic 000016` yuboradi, lekin u counter'ni reset qiladi → **Bosqich 2 reconciliation ishlashi uchun `magic 000016` yuborilmasligi kerak**. Bu loyihalarni birga ko'rib chiqish kerak (yoki sequence: bu task'dan oldin shift-reset task'ini hal qilish).
- [UZSG1-PROTOCOL-FULL.md §6](./UZSG1-PROTOCOL-FULL.md#L172-L188) — wire counter pult'dan ALOHIDA. Bosqich 2 wire counter'ga tayanadi, demak u **wire counter ishonchli** ekanligini test bilan tasdiqlash kerak (bir necha kun log yig'ish).

## 6. Keyingi safar shu yerdan davom etish uchun

1. Bu faylni o'qing.
2. Foydalanuvchi qaysi bosqichdan boshlash xohlashini so'rang:
   - **Faqat Bosqich 1** (kichik, oson, qo'lda kiritish) — agar tezkor qo'shimcha kerak bo'lsa
   - **Bosqich 1 + 2** (chuqurroq, avtomatik aniqlash bilan) — agar fraud-detection asosiy maqsad bo'lsa
   - **Hammasi** (Bosqich 1+2+3) — to'liq feature
3. **Birinchi navbatda [SHIFT-CLOSE-PULT-RESET-TODO.md](./SHIFT-CLOSE-PULT-RESET-TODO.md)'ni hal qilish kerak** yoki shu task bilan birga — chunki ikkala task ham wire counter'ga tayanadi.
4. Bosqich 2 ni boshlamasdan oldin **1-2 kun real test loglarini yig'ish** kerak — wire counter o'zini qanday tutishini tushunish (sizning kolonkangizda magic 000011 va 000019 bir xil qiymat qaytargan, bu firmware xususiyatini aniqlash kerak).
5. Alohida git branch yarating (`feat/column-device-identity`).

## 7. Tegishli fayllar

- Backend:
  - [backend/src/modules/columns/column.entity.ts](../backend/src/modules/columns/column.entity.ts) — Bosqich 1 maydonlari shu yerga qo'shiladi
  - [backend/src/modules/columns/serial/columns-bus.service.ts](../backend/src/modules/columns/serial/columns-bus.service.ts) — Bosqich 2 aniqlash logikasi
  - [backend/src/modules/columns/serial/uzsg1-driver.ts:259-282](../backend/src/modules/columns/serial/uzsg1-driver.ts#L259-L282) — `readCounters()` (mavjud, foydalaniladi)
- Frontend:
  - [frontend/src/pages/Columns.tsx](../frontend/src/pages/Columns.tsx) — Bosqich 1 UI
  - [frontend/src/pages/Dashboard.tsx](../frontend/src/pages/Dashboard.tsx) — Bosqich 3 badge
- Protokol:
  - [UZSG1-PROTOCOL-FULL.md](./UZSG1-PROTOCOL-FULL.md) — wire protokol reverse-engineering
  - [TRK-COMMANDS.md](./TRK-COMMANDS.md) — buyruqlar checklist
