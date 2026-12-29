# Fraud prevention — operator ERP'ni uzib ishlatishi ham aldab bo'lmaydigan tizim

**Status:** ⏸ foydalanuvchi reja ko'rib chiqmoqda
**Sana:** 2026-06-03
**Muammo:** Operator ERP yoki COM kabelni uzib pult orqali quyish qilib, sotuvni cho'ntakka olishi mumkin. Buni texnik vositalar bilan oldini olish.

---

## 1. Tahdid modeli — operator nima qila oladi?

| # | Hujum yo'li | Hozirgi tizim aniqlaydimi? |
|---|-------------|-----------------------------|
| 1 | COM kabelni uzib pult tugmasidan quyadi | ✅ Reconnect'da `wire-gap` Sale yaratiladi |
| 2 | ERP backend'ni o'chiradi, pult orqali quyadi | ✅ Backend qayta yondaganda — gap aniqlanadi |
| 3 | Pult orqali quyadi (ERP ulangan paytda) | ✅ `pult_initiated` Sale yaratiladi |
| 4 | Kolonkani quvvatdan uzadi, fill qiladi, qayta yoqadi | ⚠️ Counter reset bo'lishi mumkin (firmware'ga bog'liq) — aniqlash qiyin |
| 5 | Kolonka platasini almashtiradi | ❌ Aniqlanmaydi (serial wire'da ko'rinmaydi) |
| 6 | DB'ga to'g'ridan-to'g'ri kirib `sales` qatorini o'chiradi | ⚠️ HTTP audit log emas, MySQL audit yo'q |
| 7 | Sotuv `liters` yoki `amount`'ini DB'da o'zgartiradi | ❌ Aniqlanmaydi |
| 8 | `lastLifetimeCounterL` DB ustunini o'zgartirib baseline'ni yangilaydi | ❌ Aniqlanmaydi (keyingi reconcile farq topmaydi) |
| 9 | `wire_gap` Sale'ni operator UI orqali "naqd sotuv" qilib o'zgartirish | ✅ **Mumkin emas** — sales API'da PATCH/DELETE endpoint yo'q (2026-06-03 tekshirildi) |

**Xulosa:** Hozirgi tizim **#1–3 ni yaxshi qoplaydi**, lekin **#4–9 ga qarshi himoya zaif**.

## 2. Tavsiya etiladigan arxitektura: 4 ta phase

### Phase 1 — Audit-grade reconciliation (~1 kun, hardware kerak emas)

**Ish hajmi:**

1. **Smena yopish modal'iga reconciliation jadvali** — har kolonka uchun:
   ```
   Kolonka  Wire delta  ERP sotuv  Farq      Status
   №1       17.45 L     17.40 L    +0.05 L   ✅ OK
   №2       21.30 L     18.20 L    +3.10 L   ⚠️ Wire-bypass: 3.10 L
   №3        8.00 L     12.50 L    -4.50 L   🚨 Counter reset
   ```

2. **Smena yopish blokirovkasi** — mismatch > 0.5 L (sozlanadigan) bo'lsa:
   - Admin/operator "Mismatch sababini yozing" deb so'raladi
   - Reason yozilganidan keyingina smena yopiladi
   - Reason `audit_log`'ga yoziladi

3. **Dashboard'da "Anomaly" badge** — ochiq smena uchun joriy mismatch:
   - Yashil: < 0.5 L mismatch
   - Amber: 0.5–2 L
   - Qizil: > 2 L
   - Pastdagi taglovha: "№2 kolonka: wire 5.3 L > ERP 2.1 L — tergov kerak"

4. **Audit log entry** — har mismatch:
   ```
   {
     action: 'shift.reconciliation.mismatch',
     shiftId, columnId, wireDelta, erpSum, diff,
     severity: 'warn' | 'critical',
     reason: '...' // operator/admin sababi
   }
   ```

5. **Telegram/email alert** (sozlamada yoqilsa) — critical mismatch'da admin'ga.

**Tegishli fayllar:**
- `backend/src/modules/shifts/shifts.service.ts` — reconciliation logikasi `close()` ichida
- `backend/src/modules/shifts/shifts.controller.ts` — body'da `reason?` qabul qilish
- `frontend/src/components/ShiftDetailModal.tsx` — yangi jadval
- `frontend/src/pages/Dashboard.tsx` — anomaly badge
- `backend/src/modules/audit/` — `audit_log` ga yozish (mavjud)

**Cheklov:** DB modifikatsiyalarini hali aniqlamaydi (Phase 2 keyin).

### Phase 2 — Hash-chain integrity (~1-2 kun, hardware kerak emas)

Har `Sale` qatori oldingi qator hash'ini saqlaydi. Hash zanjiri:

```sql
ALTER TABLE sales ADD COLUMN prevHash CHAR(64);
ALTER TABLE sales ADD COLUMN selfHash CHAR(64);
```

Yangi `Sale` yaratilganda:
```ts
const prevSale = await this.repo.findOne({ order: { id: 'DESC' } });
const prevHash = prevSale?.selfHash ?? '0'.repeat(64);
const selfHash = sha256(`${prevHash}|${columnId}|${liters}|${amount}|${shiftId}|${soldAt.toISOString()}`);
await this.repo.save({ ...sale, prevHash, selfHash });
```

**Verification** — periodik (kuniga 1 marta yoki admin so'rovi bilan):
```ts
async verifyChain() {
  let prev = '0'.repeat(64);
  const sales = await this.repo.find({ order: { id: 'ASC' } });
  for (const s of sales) {
    if (s.prevHash !== prev) return { ok: false, brokenAt: s.id, expected: prev, actual: s.prevHash };
    const expected = sha256(`${prev}|...`);
    if (s.selfHash !== expected) return { ok: false, modifiedAt: s.id };
    prev = s.selfHash;
  }
  return { ok: true, count: sales.length };
}
```

Agar admin DB'da `sales` qatorini o'zgartirsa yoki o'chirsa, zanjir uziladi. Dashboard'da qizil banner: "🚨 Sales chain broken at ID=42".

**Cheklov:** admin hali ham yangi qator qo'sha oladi (lekin zanjir to'g'ri bo'lishi uchun avval o'zgartirilgan qatorlarni qayta hisoblashi kerak — bu murakkab).

### Phase 3 — Tamper-evident seal (hardware + ~yarim kun)

Kolonka platasi quti'siga fizik plomba:
- Zavod muhri / shisha stiker / lazer plomba (~$1 har biri)
- Operator har smena ochishda **"muhr butun ekanligini tasdiqlash"** majburiy
- Plomba buzilgan bo'lsa — operator "buzilgan" deb belgilaydi, audit log + alert
- Smena ochilmaydi muhr o'rnatilmaguncha (admin admin'ga xabar berib qaytadan plombalanadi)

**Tegishli fayllar:**
- `FuelColumn` ga `sealVerificationRequired: boolean` + `sealVerifiedAt: Date`
- `ShiftsService.open()` ichida — har kolonka uchun plomba tasdig'ini majburlash

**Foyda:** kolonka platasi almashtirilishi (#5) yoki ichki tampering jismonan ko'rinadi.

### Phase 4 — External watchdog (alohida loyiha, hafta-oy)

ERP backend'dan **alohida mashina** kolonka counter'larini periodik tekshiradi:
- Ikkinchi Raspberry Pi / mini PC
- Faqat polling — sotuv yaratmaydi
- Counter snapshot'larini cloud database'ga yuboradi
- Agar ikkala manba (ERP DB va watchdog snapshot) farq qilsa — kuchli signal

Yoki: **modemli ma'lumot logger** kolonkaga ulanadi, SIM karta orqali har kuni cloud'ga yuboradi. ERP'dan butunlay mustaqil.

**Cheklov:** murakkab, qimmat, real qaroqchini to'xtatadi (oddiy operatorga ortiqcha).

## 3. Tavsiya — qayerdan boshlash?

**Boshlash uchun Phase 1.** Sabablari:
1. **Tezkor** — 1 kunda asosiy himoya
2. **Hardware kerak emas** — darhol joriy etiladi
3. **Operator UX yaxshilanadi** — anomaly ko'rsatkichlar ko'rinib turadi
4. **Audit asosi** — Phase 2-3 keyin shu kuni ustiga quriladi

**Phase 2 (hash chain)** — yarim yil ichida qo'shilishi tavsiya etiladi, ayniqsa admin huquqlari tarqalsa.

**Phase 3 (seal)** — hardware komponent, mijoz ofis menejmenti talab qiladi (har quti'ni plombalash, har inspeksiyada tekshirish). Foydali, lekin amaliyotda intizom kerak.

**Phase 4** — faqat yirik AZS uchun (1 dan ortiq punkt, distant boshqaruv).

## 4. Hozirgi mavjud infrastruktura (Phase 1 uchun zamin)

- ✅ `pultCountersAtOpen` va `pultCountersAtClose` JSON ustunlar (shifts jadvalida)
- ✅ `lastLifetimeCounterL` ustun (fuel_columns jadvalida)
- ✅ `Sale.reason` da `'wire_gap'`, `'pult_initiated'` belgilari
- ✅ `reconcileWireGap` connect'da chaqiriladi
- ✅ `audit_log` jadval va `AuditInterceptor` (har HTTP request logger)

Faqat **reconciliation jadvali va bloklash logikasi** qoldi.

## 5. Mijoz uchun jiddiy savol — qaysi phase qabul qilinadi?

| Phase | Foydalanuvchi taklifi | Texnik investitsiya |
|-------|----------------------|---------------------|
| **1** | "Smena yopish modal'ida mismatch ko'rinadi, operator sabab yozmaguncha smena yopilmaydi" | 1 kun |
| **2** | "DB'da sotuv o'zgartirilsa, biz darhol bilamiz" | +1-2 kun |
| **3** | "Kolonka plata fizik buzilsa, operator imzo qo'yib bilan qabul qiladi" | +yarim kun + plomba |
| **4** | "Bizning serverdan tashqari, alohida watchdog real-time monitoring qiladi" | Bir nechta haftalik loyiha |

## 6. Smart-rozetka bilan munosabati

**Smart-rozetka fraud prevention'da yordam BERMAYDI** — u faqat pult tablo displeyini smena ochilganda 0 ga tushiradi (operator UX). Wire counter baribir audit manbai bo'lib qoladi.

Agar siz **fraud prevention** + **pult display sinxron** ikkalasini ham xohlasangiz:
- Phase 1 (audit) **+** smart-rozetka (display) — birgalikda eng to'liq yechim
- ~2 kun ish + ~$20-40 har kolonka

## 7. Keyingi safar shu yerdan davom etish uchun

1. Bu faylni va [ERP-WIRE-PULT-RECONCILIATION-STRATEGY.md](./ERP-WIRE-PULT-RECONCILIATION-STRATEGY.md)'ni o'qing.
2. Foydalanuvchidan **Phase 1 / 2 / 3 / 4 / kombinatsiya** tanlashini so'rang.
3. Phase 1 tavsiya etilgan boshlash nuqtasi — eng ko'p foyda, kichik investitsiya.
4. Tanlangan phase uchun alohida git branch (`feat/fraud-prevention-phase-N`).

## 8. Tegishli fayllar

- [shifts.service.ts](../backend/src/modules/shifts/shifts.service.ts) — Phase 1 reconciliation shu yerga
- [sales.service.ts](../backend/src/modules/sales/sales.service.ts) — Phase 2 hash chain shu yerga
- [ShiftDetailModal.tsx](../frontend/src/components/ShiftDetailModal.tsx) — Phase 1 UI
- [Dashboard.tsx](../frontend/src/pages/Dashboard.tsx) — Phase 1 anomaly badge
- [audit/](../backend/src/modules/audit/) — Phase 1 audit log
- [protokol/UZSG1-PROTOCOL-FULL.md](./UZSG1-PROTOCOL-FULL.md) — wire protokol cheklovi
- [protokol/ERP-WIRE-PULT-RECONCILIATION-STRATEGY.md](./ERP-WIRE-PULT-RECONCILIATION-STRATEGY.md) — display sinxronlash rejasi (bu fayl bilan paralel)
- [protokol/COLUMN-DEVICE-IDENTITY-TODO.md](./COLUMN-DEVICE-IDENTITY-TODO.md) — kolonka identifikatsiyasi (Phase 3 bilan bog'liq)
