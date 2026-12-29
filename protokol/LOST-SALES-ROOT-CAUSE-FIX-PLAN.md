# Lost-sales (30 L / 210 000) — ildiz sabab tahlili va fix plani

> **Holat (2026-07-07): FIX YOZILDI (edge 1.0.24 nomzodi) — §7 ga qarang. Type-check toza,
> hali commit/deploy qilinMAgan; test rejasi (§4) bajarilishi kerak.**
> **Dalillar:** `edge.txt` (2026-07-03 23:00 → 07-05 20:00), `sales_4.csv` (kolonka №4),
> `lost-30L-voqea-zanjiri-2026-07-04.csv`, `cctv-trace-30L-2026-07-04.html`.
> **Incident:** 2026-07-04 22:31–22:36, kolonka №4 (COM30) — 30.000 L / 210 000 so'm
> quyilgan, sotuv yozilmagan; smena yopilishida (23:56:55) reconcile 'lost' satr yozgan
> (id 1741, paymentMethod='card'). Mijoz: "kassada bu pul yo'q".

---

## 1. Voqea zanjiri (isbotlangan)

| Vaqt | Hodisa | Manba |
|---|---|---|
| 22:27:03 | 14.28 L pos sotuv, 902=836399.400 — zanjir toza | csv id 1708 |
| 22:31:33 | Operator monoblokdan YANGI 30 L buyurtma berdi; tabloda turgan 5.57 L avval avtomatik yakunlanadi | log: `startFill column №4: finalising pending tablo fill before new order` |
| 22:31:34 | 5.57 L ning Sbros'ida 902 o'qish **0** qaytardi → 5.57 sotuvi cnt=0 bilan yozildi, anchor zaharlandi | log: `NEGATIVE wire gap -836404.97 (anchor=836399.4, 902=0, fill=5.57)` |
| 22:31:35→22:34:55 | 30 L quyildi (doza cap jonli kuzatilgan) — **pos sotuv YOZILMADI, xato log ham YO'Q** | log: `COM30: dose cap reached (30 ≥ 30 L)` |
| 22:36:24 | 30 L fill'ning Sbros-vaqti reconcile'i ham ishlamadi: anchor buzuq bo'lgani uchun farq 836404.97 L bo'lib ko'rindi → cap rad etdi | log: `ignored suspicious offline gap 836404.97` |
| 22:38:42 | Keyingi sotuv 902=836449.250 = 836404.97+30.00+14.28 — matematik isbot | csv id 1716 |
| 23:56:55 | Yopilish reconcile'i +30 L 'lost' yozdi, `paymentMethod='card'` | log + csv id 1741 |

Kun zanjiri (117 tranzaksiya) shu oynadan tashqari **nolga-nol** balans — yoqilg'i real quyilgan
(jonli tick 3.5 daqiqa + 902 delta bir xil 30.000; flow 8.6 L/min real).

Xuddi shu naqsh (NEGATIVE gap 902=0 → ignored gap → keyinroq lost) 04–05-iyulda barcha
kolonkalarda ~12 marta takrorlangan: 08:12 kol.3 +10, 12:26 kol.3 +30, 14:38 kol.3 +30,
19:04 kol.1 +57.43, 21:43 kol.2 +20, 09:47(05-iyul) kol.4 +8.47, 10:06 kol.2 +21.42,
19:49 kol.1 +10 → **~100+ L/kun** operator-biriktiruvisiz.

---

## 2. Ildiz sabablar (uchta mustaqil nuqson — uchalasi birga incidentni yaratdi)

### RC-A (asosiy yo'qotish): completion-cleanup poygasi yangi buyurtma staging'ini o'chiradi

**Kod:** `backend/src/modules/columns/serial/columns-bus.service.ts`

- `startFilling()` (~1251+): tabloda kutayotgan eski fill bo'lsa `finalising pending tablo fill
  before new order` → sbros yuboriladi, **so'ng** yangi buyurtma `active.*` ga stage qilinadi
  (shiftId, operatorId, litersTarget=30, pricePerLiter...) va Doza+Pusk ketadi.
- Eski fill'ning `completed` event'i esa **asinxron** keladi (driver poll + per-column FIFO
  write queue). Log timeline'da u startFill'dan ~1s KEYIN ishlangan (22:31:34).
- Completed handler oxiridagi cleanup (~1167-1180) `active.shiftId/operatorId/.../pricePerLiter`
  ni **so'zsiz** null/0 qiladi — u qaysi fill'ga tegishli staging'ni o'chirayotganini bilmaydi.
  Natija: **yangi (30 L) buyurtmaning staging'i o'chib ketadi**.
- 30 L fill o'z completion'iga yetganda (~1058): `const meaningful = hasLiters && !!shiftId` —
  shiftId null → `meaningful=false` → **sotuv JIMGINA yozilmaydi** (hech qanday warn/error yo'q!).

> ⚠️ TEKSHIRISH (fix'dan oldin): startFilling'dagi finalisation aynan qanday kutadi —
> `sbros()` dan keyin write-queue drain bormi, completed event await qilinadimi. Agar
> await bo'lsa poyga tor, lekin log 1s kechikishni ko'rsatadi — poyga real. Kodni o'qib tasdiqlash.

### RC-B (fallback'ni o'ldirgan): `readTrustedCounter` barqaror `0` ni "ishonchli" deb qabul qiladi

**Kod:** `columns-bus.service.ts` `readTrustedCounter()` (207–249):

- 3 ta namuna olib mediana atrofida ±0.5 L kelishuvni talab qiladi — lekin pult **uch marta ham 0**
  qaytarsa, namunalar "barqaror" hisoblanadi va 0 o'tib ketadi.
- Plausibility darvozasi faqat **yuqoriga** sakrashni rad etadi (`value > anchor + MAX_ADVANCE`);
  pastga tushish ataylab ruxsat etilgan ("real board-swap bo'lishi mumkin").
- Natija: completed handler (1016) `current902=0` ni oladi → 5.57 sotuvga cnt=0 yoziladi,
  `stamp902(0)` anchor'ni buzadi → keyingi reconcile'da gap=butun hisoblagich → `GAP_SANITY_CAP_L=100`
  rad etadi → 30 L o'sha Sbros'da tiklanmaydi.
- Firmware'ning bu rejimi log bo'yicha SHINA BAND payt yuzaga keladi (Sbros + parallel polllar);
  `snapshotLifetimeCounters ... 2s timeout` bo'ronlari va `GET /columns/:id/counter → 1100-1300ms`
  javoblari shinaning to'yinganini ko'rsatadi. `TX[4] failed` seriyalari (COM29 16:24–16:36 ~12 daqiqa)
  ham bor — fizik tekshiruv kerak.

### RC-C (hisobot buzilishi): lost satr `paymentMethod='card'` bilan yoziladi

**Kod:** `columns-bus.service.ts` `recordLostSale()` 287-qator: `paymentMethod: 'card'` hardcode.

- Karta tushumini jimgina oshiradi ("kassada pul yo'q" shikoyatining hisobot tomoni).
- Lost satr yopilishda yaratiladi → Sales sahifasida to'lovni tahrirlash faqat OCHIQ smenada
  ruxsat etilgan → uni hech kim to'g'rilay olmaydi.

---

## 3. Fix plani (edge 1.0.24)

### Fix 1 — staging'ni fill'ga bog'lash (RC-A) — ENG MUHIM

`drivers` map yozuviga `fillSeq: number` qo'shish:

- `startFilling()` yangi buyurtmani stage qilishda `a.fillSeq++` va `const mySeq = a.fillSeq`.
- Completed handler boshida hozirgi seq'ni capture qilish: fill'ning "egasi" seq.
- Cleanup (1167–1180) FAQAT `a.fillSeq === capturedSeq` bo'lsa ishlasin — yangi buyurtma
  allaqachon stage qilingan bo'lsa (seq oshgan), eskisining cleanup'i unga TEGMAYDI.
- Muqobil (soddaroq, lekin kuchsizroq): startFilling finalisation'da write-queue'ni to'liq
  drain qilib completed'ni kutish. Kutish UX'ni sekinlashtiradi — seq varianti afzal.

Qo'shimcha himoya (xuddi shu joyda):
- `if (hasLiters && !shiftId && !isPult)` bo'lsa **JIM O'TMASLIK**: `log.error` (Telegram relay'ga
  boradi) + pult-fill yo'lidagi kabi joriy ochiq smenaga fallback attribution bilan sotuvni
  baribir yozish (`reason: 'pos'`, operator=smena operatori). Doza litri driver'da bor —
  30 L ma'lum edi; sotuv 902 dan mustaqil yozilishi shart.

### Fix 2 — 902 o'qish qattiqlashtirish (RC-B)

`readTrustedCounter()`:

- `anchor > 0 && value === 0` → **read-failure** deb hisoblash (null qaytarish), board-swap emas.
  (Haqiqiy board-swap 0 emas, kichik-lekin-nolmas barqaror qiymat beradi; 0 — firmware'ning
  band-payt javobi ekani logda 12+ marta isbotlangan.)
- Namunalar kelishmasa yoki hammasi 0 bo'lsa: 250 ms kutib yana 2 tur qayta o'qish (jami ≤3 tur),
  keyin null.
- `stamp902()` va sale.lifetimeCounterL ga 0 hech qachon yozilmasin (null-guard allaqachon bor,
  lekin 0 "trusted" o'tib kelayotgan edi — Fix 2 bilan yopiladi).

### Fix 3 — lost satr to'lov belgisi (RC-C)

- `recordLostSale`: `paymentMethod: 'card'` → `null` (yoki yangi `'unknown'` qiymati — DTO/enum
  va frontend badge bilan birga hal qilinadi).
- Frontend Sales: lost satrda to'lov "—" / "Aniqlanmagan" badge.
- Smena-yopilish hisobotida (Telegram + UI) lost summasi tender-jamlardan ALOHIDA qatorda.
- Admin uchun: lost sotuvning to'lov turini smena yopilgandan keyin ham (permission bilan)
  tahrirlash ruxsati — hozirgi "faqat ochiq smena" cheklovidan istisno.

### Fix 4 (ikkilamchi, alohida baholanadi) — shina yuki

- `snapshotLifetimeCounters` 2s-timeout bo'roni: chaqirish chastotasini/timeout'ini qayta ko'rish,
  6 kolonkani ketma-ket emas parallel-cheklangan qilish yoki natijani keshlash.
- Takroriy Ostanov (bir soniyada 2–5x) — birinchi Ostanov ack bo'lgunicha qayta yubormaslik (debounce).
- COM29 16:24–16:36 (04-iyul) 12 daqiqalik TX-fail — USB-adapter/kabel fizik tekshiruvi (hardware task).

---

## 4. Tekshirish rejasi (fix'dan keyin)

1. **Poyga reprodutsiyasi (dev):** tabloda fill turganda darhol yangi buyurtma berish
   (`startFill` → finalising yo'li) — yangi fill sotuvi yozilishini tasdiqlash. Dev-fallback
   driver bilan completed event'ni ataylab 1-2s kechiktirish mumkin.
2. **902=0 simulyatsiyasi:** driver mock/dev-fallbackda readCounters'ga 0 qaytartirish —
   readTrustedCounter null berishi, sale cnt bo'sh qolishi, anchor buzilmasligi.
3. **Silent-skip yo'qligi:** hasLiters && !shiftId holatini sun'iy yaratib error-log + fallback
   sotuv yozilishini ko'rish (Telegram relay'ga yetib borishi bilan).
4. **Metrika:** deploy'dan keyin 3-5 kun `reason='lost'` L/kun kuzatuvi — ~100 L/kun → ~0 kutiladi
   (real oflayn oynalardan tashqari). SQL: `SELECT date(soldAt), SUM(liters) FROM sales WHERE reason='lost' GROUP BY 1`.
5. Regression: oddiy pos fill, pult fill, force-close, reconnect auto-reconcile ssenariylari.

## 4.1 Qo'shimcha dalil — smena 6 (2026-07-06, edge 1.0.23 DA ishlagan)

`sales_6.csv` (847 sotuv, 6 kolonka aralash) tahlili — 1.0.23 fixlarsiz (fixlar 1.0.24 da):

- 18 640 L oddiy sotuv + **101.41 L 'lost'** (7 satr, operator-biriktiruvisiz, hammasi 'card').
- Kolonka bo'yicha 902-zanjir yurilganda (cnt=0 VA cnt=bo'sh satrlar litri ko'prik qilinishi SHART —
  1.0.23 da muvaffaqiyatsiz o'qish endi ba'zan NULL saqlanadi, eski satrlar 0.000):
  5 kolonka lost bilan birga nolga balanslashadi, **BITTA doimiy yo'qotish qoldi**:
  - **Kolonka 2, 15:24:05→15:35:23, roppa-rosa 21.000 L (147 000 so'm)** — id 2879 (cnt=2195789.510)
    va id 2890 (28.70 trk, cnt=2195858.230) orasida; oradagi id 2882 (19.02 L) cnt=0.000 bilan yozilgan
    (RC-B "trusted 0" hali jonli). Hech qanday lost satr YO'Q — bu farq yopilish reconcile'ida ham
    tiklanmagan.
- **Yangi mexanizm (RC-D, planga qo'shимча):** gap `GAP_SANITY_CAP_L` tufayli e'tiborsiz qoldirilganda
  ham `stamp902(current902)` (1142) baseline'ni OLDINGA suradi → yutilgan yoqilg'i keyin hech qachon
  qayta ko'rilmaydi. **KEYINGA QOLDIRILDI (mijoz qarori, 07-07)** — cap-branch'ga tegilmadi,
  mijozlarni kutib qoldirish xavfi bor deb baholandi. Eslatma: Fix 1 (anchor > 0) bilan
  zaharlangan anchor endi bo'lmaydi, shuning uchun capped-gap holati amalda deyarli yo'qoladi.
- Eslatma: smena 4 dagi kabi bu 21 L ham "silliq doza" (21 L = 147k) — pult orqali atayin terilgan
  quyish ko'rinishi; CCTV oynasi: kolonka №2, 15:24–15:35 (28.7 L trk mashinasidan bevosita oldin).

## 4.2 Aniqlashtirilgan tahlil (2026-07-07) — zaharlanish kaskadi va isbot

**Vaqt mexanizmi aniqlashtirildi:** 0-o'qish keyingi buyurtma bilan emas, **Sbros'ning o'zidan
keyingi "settle" oynasi** bilan bog'liq: operator pultda Sbros bosadi → edge darhol `completed`ni
ishlaydi → firmware tranzaksiyani ichki xotiraga yozayotgan bir necha soniya davomida counter
registri 0 qaytaradi. Eski kod 3 sample'ni ~1 soniya ichida ketma-ket olardi — uchchalasi ham shu
oynaga tushib, "barqaror 0" filtrdan o'tardi. (Dalil: smena 6 dagi 27 buzuq satrning 23 tasi
darhol trk-quyish bilan davom etadi — operator pult yonida edi.)

**BITTA 0-o'qish UCHTA joyni zaharlaydi:**
1. Sotuv satriga `0.000` yoziladi → `lastSale902` uni anchor qiladi (`IS NOT NULL` 0 ni o'tkazadi;
   JS `!row?.l902` ham `"0.000"` string'ini truthy deb o'tkazadi) → keyingi gap ≈ butun hisoblagich
   → cap rad etadi → oradagi real yoqilg'i yutiladi.
2. `stamp902(0)` → `lastLifetimeCounterL = 0`.
3. `checkDeviceIntegrity` 0 ni "hisoblagich pasaydi" deb o'qib **high-water markni 0 ga qayta
   yozadi** va soxta `counter_drop` ("plata almashtirilgan bo'lishi mumkin") hodisa yaratadi.
   Uchala anchor 0 bo'lgach `anchor > 0` shartlari o'chadi — plausibility darvozasi ham ishlamaydi.

**Hal qiluvchi simulyatsiya (sales_6.csv, 19 ta 0.000-satr):** "anchor 0 ni o'tkazib yuborsin"
qoidasi qo'llanganda 17 oynada farq **aniq 0**, qolgan 2 tasida **aynan 21.000 L (col2)** va
**aynan 11.14 L (col4)** chiqdi — yolg'on-musbat ham, o'tkazib yuborilgan ham YO'Q. 04-iyul uchun:
836449.25 − 836399.40 − 5.57 − 14.28 = **30.000** — xuddi shu formula 30 L ni 22:38:42 dayoq
tiklagan bo'lardi. Bu Fix 1 ning matematik isboti.

**Nega col2 ning 21 L i yopilish reconcile'ida ham tutilmadi:** smena 6 ochilishida (06:07:39)
col2 ning 902 o'qishi muvaffaqiyatsiz bo'lib `pultCountersAtOpen` da "2" kaliti umuman yo'q edi —
open-baseline'siz kolonka yopilish reconcile'idan chetda qoladi (col4 ning 11.14 L i baseline bori
uchun yopilishda `lost` id 3309 bo'lib tutildi). Bu quyidagi Fix 5 ning sababi.

## 7. IMPLEMENTATSIYA (2026-07-07) — nima yozildi

Hammasi type-check'dan o'tdi (backend + frontend). Hali commit/deploy YO'Q. O'zgargan fayllar:

| # | Fix | Fayl | Mazmun |
|---|---|---|---|
| 1 | **Anchor 0 ni o'tkazadi (MARKAZIY)** | `sales.service.ts` `lastSale902` | `IS NOT NULL` → `> 0`; zanjir 0-satrlar ustidan o'z-o'zini davolaydi (isbot §4.2) |
| 2 | **readTrustedCounter qattiqlashtirish** | `columns-bus.service.ts` | anchor>0 && 0 → rad; sample'lar 0/250/500 ms ga yoyildi; 3 raund retry (400 ms); o'qish o'rtasida yangi fill boshlansa abort (null) |
| 3 | **stamp902 qo'riqchisi** | `columns-bus.service.ts` | ≤0 baseline hech qachon yozilmaydi (warn) |
| 4 | **checkDeviceIntegrity** | `columns-bus.service.ts` | ≤0 dalil emas: early-return — high-water 0 ga tushmaydi, soxta counter_drop yaratilmaydi |
| RC-A | **Staging poygasi** | `columns-bus.service.ts` | `Active.fillSeq` avlod hisoblagichi; handler kirishida SINXRON staging snapshot (emit ichida — poyga yopiq); cleanup + badge-void seq-gated; sotuv/emit `staged.*` dan o'qiydi; `startFilling` staging'da seq++ |
| RC-A+ | **Jim o'tish taqiqlandi** | `columns-bus.service.ts` | `hasLiters && !shiftId && !isPult` → `log.error` (Telegram relay) + ochiq smenaga fallback attribution (payment=null, narx=settings) |
| RC-C | **Lost to'lovi** | `columns-bus.service.ts` `recordLostSale` | `paymentMethod: 'card'` → `null` (kartani soxta oshirmaydi); Sales UI "—" ko'rsatadi |
| RC-C+ | **Lost'ni keyin tahrirlash** | `sales.service.ts` `updatePayment`, `Sales.tsx` | reason='lost' satrlar yopiq smenada ham payment-tahrirlanadi (permission bilan) |
| 5 | **Smena ochilishda 902 nazorati** (mijoz spetsi, 07-07 revised ×2: BLOK YO'Q, busy-aware) | `columns-bus.service.ts` `snapshotLifetimeCounters` (filling skip), `snapshotLifetimeCountersForOpen`+`backfillOpenCounters`, `shifts.service.ts` `open`+`mergeOpenCounters`, `Shifts.tsx`/`Dashboard.tsx`, i18n | **Ildiz sabab aniqlandi (mijoz): 07-06 da smena ochilганда kolonka 2 pult quyish o'rtasida (filling) edi — 902 band paytda o'qilmaydi.** Yechim: (a) snapshot filling kolonkani UMUMAN o'qimaydi (band → warn, missing'ga tushadi); (b) smena HAR DOIM ochiladi, operator toast oladi ("band bo'lishi mumkin, fonda qayta urinilmoqda", `counterWarnings`); (c) busy=false jim kolonkagina `log.error`→Telegram, busy=true faqat warn; (d) fon backfill 7 urinish ~16 daqiqa oynada (15s…300s) — quyish tugashini kutib oladi; (e) kech o'qilgan qiymatdan shu smenada yozilgan sotuvlar ayirilib OCHILISH-payt baseline REKONSTRUKSIYA qilinadi (aks holda tugagan fill litri reconcile'ga ko'rinmay qolardi; xato faqat KAM-da'vo tomonga siljiydi); (f) `mergeOpenCounters` faqat bo'sh kalitlarni qo'shadi, yangidan yuklab saqlaydi (clobber yo'q), smena yopilgan bo'lsa to'xtaydi |
| 5b | **Yopilish snapshot fallback** | `snapshotLifetimeCountersForClose`, `shifts.service.ts` | Yopilishni bloklamaydi; o'qilmagan kolonka `max(lastSale902, baseline)` bilan to'ldiriladi (faqat KAM da'vo qilishi mumkin — soxta lost yo'q); snapshot ≤0 qiymatni ham rad etadi |
| — | **Yopilishdagi 1s poyga** | `columns-bus.service.ts` `trackCompletion/awaitCompletions`, `shifts.service.ts` | completed-handler'lar endi sekinroq (retry) — qat'iy 1s o'rniga in-flight handler'larni kutish (≤8s) + 200ms settle; force-close'da ikki marta hisoblash xavfi yopildi |
| RC-D | **Yutilgan-gap loudness** | — | **KEYINGA QOLDIRILDI** (mijoz qarori) |

**Rollout tartibi (o'zgarmagan):** bitta squash commit → push (cloud auto-deploy) →
`desktop/release-edge.ps1 -Version 1.0.24` → OTA. Hammasi edge serial-qatlam o'zgarishi,
sync registry'ga ta'sir yo'q. Fix 5 xatti-harakat o'zgarishi: COM uzilgan faol kolonka bilan
smena ochilmaydi — operator kolonkani tuzatadi yoki admin sozlamalarda faolsizlantiradi.

**Test-rejaga qo'shimcha (§4 ga):**
6. Smena ochish: bitta kolonkaning COM kabelini uzib ochishga urinish → kolonka № li xato,
   smena ochilmasligi; ulab qayta urinish → ochiladi, `pultCountersAtOpen` 6/6 to'liq.
7. Lost satr yopiq smenadan keyin payment tahriri (admin) → ishlashi; oddiy satr → rad.
8. Back-to-back: ERP fill Sbros + darhol pultdan yangi quyish → oldingi sotuv o'z operatoriga
   yozilishi, yangisining staging'i yo'qolmasligi (fillSeq), cnt=0 satr PAYDO BO'LMASLIGI.

## 5. Kod joylari (tez havola)

| Nima | Fayl:qator |
|---|---|
| readTrustedCounter (3-sample + plausibility) | `columns-bus.service.ts:207-249` |
| recordLostSale (paymentMethod='card') | `columns-bus.service.ts:256-296` (287) |
| completed handler (902 o'qish, lost-reconcile, meaningful) | `columns-bus.service.ts:974-1183` |
| cleanup (staging'ni so'zsiz o'chiradi) | `columns-bus.service.ts:1167-1180` |
| startFilling / finalising pending tablo fill | `columns-bus.service.ts:1251+ (~1360)` |
| stamp902 / anchoredGap / GAP_SANITY_CAP_L=100 | `columns-bus.service.ts:184, 1028-1046, 2211+` |
| snapshotLifetimeCounters (2s timeout spam) | `columns-bus.service.ts:2529+` |

## 6. Rollout eslatmalari

- Bularning bari EDGE-only o'zgarishlar (serial qatlam) — cloud'ga registry ta'siri yo'q,
  lekin odatiy tartib saqlansin: bitta squash commit → push (cloud auto-deploy) → `release-edge.ps1`
  → "edge 1.0.24" push (OTA). (Qoida: `single-commit-deploys` memory.)
- Fix 3 dagi `'unknown'` enum varianti tanlansa: frontend i18n (uz/ru) kalitlari + Sales badge +
  smena hisobot shabloni birga o'zgaradi; `null` tanlansa faqat badge fallback yetarli.
- Fix 1 ning seq maydoni faqat in-memory (DB sxemasiga tegmaydi) — downgrade-safe.
