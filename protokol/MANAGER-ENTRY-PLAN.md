# Manager kiritish kanallari — reja (xarajat / korporativ mijoz / rezervuar)

> **Status: TAKLIF.** 2026-07-05. **Yangilanish 2026-09-16:** rezervuar uchun
> masofaviy kiritish **implement qilindi, lekin alohida inbox jadvalisiz**:
> CEO panel `tank_events` ga to'g'ridan-to'g'ri **`pending = true`** qator yozadi
> (kirim, o'lchov — `measuredLiters`, yoki `reversalOf` bilan storno; `source='ceo'`,
> daraja maydonlari 0). Edge faqat pending
> qatorlarni tortadi (`PULL_WHERE`) va `TankService.completePending` orqali
> "kitobga kiritadi" (avg tannarx, atomik daraja, before/after, `pending=false`,
> bitta tranzaksiya); to'ldirilgan qator push bilan cloudga qaytadi, xuddi shu
> `syncId`, dublikat yo'q. `PRESERVE_ON_PULL` qayta pull da qatorni orqaga
> qaytarmaydi. Monoblok veto qilmaydi (bajarib bo'lmaydigan qator soft-delete).
> Xarajat uchun hali yo'q; 1- va 3-qatlam yo'q.
> Talab: qo'shimcha hodim (manager) monoblokka o'tirmasdan xarajat, korporativ
> mijoz va rezervuar kirimlarini kiritishi kerak — Telegram yoki veb orqali.
> Monoblok internetsiz bo'lsa ham, manager u bilan bitta routerda bo'lsa
> ishlashi kutiladi.

## 0. Hozirgi holat (fakt)

Sync yo'nalishi jadval-egalik (ownership) asosida ikki tomonlama
(`backend/src/modules/sync/sync-entity-registry.ts`):

| Yo'nalish | Jadvallar |
|---|---|
| Edge → Cloud (push, station-owned) | Sale, Shift, ShiftComment, Attendance, ClientRefuel, **Expense**, **TankEvent**, ColumnDeviceEvent, ClientPayment, PriceHistory |
| Cloud → Edge (pull, cloud-owned) | **CorporateClient**, ClientVehicle, Contract |
| Maxsus kanal | Settings (faqat `SETTINGS_AUTHORITATIVE_FIELDS`; `pricePerLiter`/`tankLiters` edge'niki) |

Demak:
- **Korporativ mijozlar — allaqachon hal:** tenant cloud panelida
  (`{slug}.azs-erp.uz`) kiritilsa edge'ga pull bo'lib tushadi. Yangi ish shart emas.
- **Xarajat va rezervuar — station-owned:** cloud DB'ga to'g'ridan-to'g'ri
  INSERT edge'ga hech qachon yetmaydi va ma'lumotni ikkiga bo'lib yuboradi
  (CEO statistikasi bilan edge `tankLiters` ajralib qoladi). To'g'ridan-to'g'ri
  yozish TAQIQ — quyidagi qatlamlar shuning uchun.
- Edge panel 1.0.16 hardening'da ataylab **loopback'ka** bog'langan
  (EDGE security #4) — LAN kirish hozircha yopiq.

## 1-qatlam: LAN kirish — "same router, internet yo'q" yechimi (KICHIK ish, ~1 kun)

Monoblokda to'liq ERP (backend + SPA) ishlab turibdi; uni flag ostida LAN'ga
ochamiz va cheklangan rol beramiz.

- **Flag:** `EDGE_LAN_PANEL` (default **off** — mavjud fleet'ga ta'sir yo'q).
  `on` bo'lsa backend loopback o'rniga LAN interfeysga bind bo'ladi
  (`main.ts` dagi listen-host tanlovi; hozirgi loopback-hardening kodi bilan
  kesishadi — o'sha joyda opt-in tarmoqlanadi).
- **Manager roli** (bootstrap seed'ga qo'shiladi): faqat
  `expenses.read/write`, `clients.read/write`, `tank.read/write`
  (+ `statistics.read` ixtiyoriy). Smena, sotuv, sozlamalar, foydalanuvchilarga
  teginolmaydi — mavjud `PermissionsGuard` buni allaqachon ta'minlaydi.
- **Foydalanish:** manager stansiya Wi-Fi'siga ulanib
  `http://<monoblok-ip>:3001` ni ochadi. Internet umuman shart emas; yozuvlar
  to'g'ridan-to'g'ri edge'ga (haqiqiy manbaga) tushadi, internet kelganda
  odatdagi push bilan cloudga sync bo'ladi.
- **Xavfsizlik:** mavjud httpOnly-cookie auth + rol permissionlari + har yozuv
  `audit_log`da + global throttle. Router paroli bilan izolyatsiya. Ixtiyoriy
  kuchaytirish: LAN IP-allowlist (`EDGE_LAN_ALLOW=192.168.1.0/24`),
  manager uchun Telegram-2FA (mavjud terminal-2FA infratuzilmasi).
- Tauri shell'ga ta'sir yo'q (u localhost'dan yuraveradi).

## 2-qatlam: Cloud "inbox" (buyurtma naqshi) — masofaviy kiritish (O'RTACHA, ~1-2 kun)

Tashqaridan station jadvallariga yozmaymiz — **edge o'zi qo'llaydi** (bitta
manba qoidasi buziladi):

- Yangi **cloud-owned** entity: `PendingEntry`
  (`type: 'expense' | 'tank_delivery'`, `payload` JSON, `status:
  'pending' | 'applied' | 'rejected'`, `enteredByName`, `appliedAt`,
  `note`). `PULLABLE` ro'yxatiga qo'shiladi (Contract naqshi).
- **Kiritish joyi:** tenant cloud paneli (yangi kichik forma) yoki 3-qatlamdagi
  bot. CEO paneli read-only bo'lib qolaveradi (yoki forma CEO'ga qo'yilsa — bu
  uning tenant-DB'ga birinchi write'i bo'ladi, faqat shu jadvalga).
- **Edge tomon:** pull'dan keyin kichik apply-servis: validatsiya → o'zining
  station-owned `Expense`/`TankEvent`ini yaratadi (+ `tankLiters` oshirish
  mavjud atomik `adjustTank` orqali) → `status='applied'` qilib qaytaradi
  (push). Xato/shubhali payload → `rejected` + sabab.
- Monoblok offline bo'lsa buyurtma cloudda navbatda turadi — internet kelishi
  bilan qo'llanadi (buxgalteriya yozuvi uchun real-time shart emas).
- Idempotentlik: `PendingEntry.syncId` apply'da unique-guard sifatida
  ishlatiladi (bitta buyurtma ikki marta Expense bo'lmasin).

## 3-qatlam: Telegram bot — qulaylik qatlami (O'RTACHA+, inbox ustiga)

- Bot **cloudda** yashaydi, 2-qatlam inbox'iga yozadi, xolos. Edge'da hech
  qanday Telegram sirlari yo'q (error-relay bilan bir xil tamoyil).
- **Identifikatsiya:** mavjud terminal-2FA kontrakti — link-code +
  `telegram_links` (chat-id bo'yicha bog'lash, username emas). Bot tokeni
  azs-erp-admin `app_settings`da (mavjud bot-infra).
- **UX:** yo'naltirilgan dialog: «➕ Xarajat → summa? → izoh? → ✅ Tasdiqla» →
  `PendingEntry` yoziladi; «🛢 Kirim → litr? → …» ham xuddi shunday.
- **Himoya:** har amalda tasdiq bosqichi, per-user kunlik limit, per-minute
  throttle, hamma narsa buyurtmada attributsiya bilan (kim, qachon, qaysi kanal).

## Xavfsizlik tamoyillari (uchchala qatlamga umumiy)

1. Station jadvallariga tashqaridan to'g'ridan-to'g'ri yozish yo'q — har doim
   edge o'zi validatsiya qilib qo'llaydi.
2. Har bir yangi kanal flag ostida, default **off**.
3. Least-privilege: manager roli faqat kerakli permissionlar bilan.
4. Har yozuvda attributsiya + audit (audit_log / PendingEntry maydonlari).
5. Telegram identifikatsiyasi faqat link-code bilan (username spoof bo'ladi).

## Joriy etish tartibi (tavsiya)

1. **1-qatlam** — darhol: "same router, internetsiz" asosiy talabini yopadi.
2. **2-qatlam** — masofaviy kiritish ehtiyoji tug'ilganda.
3. **3-qatlam** — 2-qatlam ustiga qulaylik sifatida.

## Ochiq savollar (implement oldidan hal qilinadi)

- Manager rezervuar kirimida narx/tannarx (`costPerLiter`) kiritadimi yoki
  faqat litr? (avgCost hisobiga ta'sir qiladi)
- 1-qatlamda HTTPS kerakmi (LAN ichida self-signed) yoki router izolyatsiyasi
  yetarlimi?
- 2-qatlam formasi tenant cloud panelidami yoki CEO paneldami?
- Manager bir vaqtning o'zida terminal operatori bo'lishi mumkinmi
  (rol kombinatsiyasi)?
