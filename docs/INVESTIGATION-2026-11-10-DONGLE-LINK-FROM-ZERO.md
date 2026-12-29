# Tekshiruv jurnali: dongle / hybrid ulanish barqarorligi — 0 dan (2026-11-10)

> Maqsad: К ПК (`../azs-erp-firmware`) va hybrid (`../azs-erp-firmware-hybrid`) **bitta dasturda** barqaror ishlashi.
> Usul: `systematic-debugging` skill — ildiz isbotlanmaguncha fix yo'q. Avvalgi sessiyalar xulosalari bu yerda faqat gipoteza.
> Holat (19:59): **hybrid va К ПК laboratoriyalari tugadi (quyishsiz)**, asaka log sanog'i olindi (§7, §8). Kod o'zgarmagan.
> Navbatda: asakada DB/commit sinovi (§8 oxiri) → yechimni kelishish.
> Qaror (foydalanuvchi, 17:5x): real quyishlarsiz tekshiramiz; asosiy talab — ulanish barqarorligi.

## 1. Stend

| Nima | Qiymat |
|---|---|
| Kompyuter | laptop `ADMIN`, Node 22.14.0 |
| Host kodi | `backend/dist` = edge 1.0.53 drayveri (o'zgarmagan, f9d9ce5) |
| Plata | hybrid `AZP0TMW2IIB2`, fw 0.16, protokol v1.7, COM46, pult + TRK (havo) |
| Kolonka | bosh bayt 0x13, narx 8000 (simdan), 902 = 45.06 L |

Usul: rasmiy drayver real plataga ulanadi, asosiy oqim (main thread) aniq millisekundga band qilinadi
(`while (Date.now() < end) {}`) — sekin sinxron ish xuddi shunday band qiladi.

## 2. Isbotlangan faktlar (hybrid)

| # | Vaqt | Tajriba | Natija |
|---|---|---|---|
| F1 | ~15:25 | GET_STATS ×40, bo'sh holat | min 1.2 / p50 1.7 / p95 3.2 / max 4.7 ms |
| F2 | ~15:25 | band 2600 ms, so'rov yo'q | seans tirik; `keepalive 1617 ms late` |
| F3 | ~15:27 | band 2900 ms / 3100 ms | 2900 → tirik; 3100 → plata seansni tashladi (autoDetach 0 → 1) |
| F4 | ~15:28 | band 2600 ms, seans tekshiruvi (0x05) yo'lda | 3/3: `dongle request 0x05 timed out after 2500 ms`; javob shu millisekundda buferda edi (`unmatched response op=0x45`); plata seansni tashlaMAgan |
| F5 | 15:14 | SQLite, 300 ta kichik UPDATE | hozirgi sozlama (journal=delete, synchronous=FULL): p50 7.44 ms, max 28.48 ms; WAL+NORMAL: p50 0.02 ms; 300 tasi bitta tranzaksiyada: 8.1 ms |
| F6 | 17:53:24 | ERP buyurtma 5 L (oqim yo'q) + band 3100 ms | quyida, §3 |
| F7 | 17:51:36 | nazorat: 5 L buyurtma, band yo'q | qabul 306 ms, kod 03 (Pusk); stendda havo oqmadi → 17 s dan keyin `paused, armed=1`; Sbros → «order void». Real oqim uchun stendda qo'l harakati kerak |
| F8 | 17:55 | port + keepalive `worker_threads` ichida | 2/2: Node o'ladi — `FATAL ERROR: HandleScope::HandleScope Entering the V8 API without proper locking` (serialport native qismi worker'da ishlamaydi) |
| F9 | 17:55 | disk flush (4 KB + FlushFileBuffers) ×200, laptop | p50 2.1 / p95 2.5 / max 8.4 ms (SQLite commit = 2 ta flush → F5 bilan mos) |

Proshivka faktlari (kod o'qildi):
- Jimlik oynasi ikkala proshivkada 3000 ms (`common/uz_config.h`, `UZ_HOST_SILENCE_MS`).
- Hybrid: seans tashlansa ham (`pa_drop`), toza DETACH bo'lsa ham (`pa_detach`) — `memset(&a->st, 0, …)`:
  plata buyurtma haqidagi hamma narsani o'chiradi (`pult_actor.c:912–938`).
- Host: keepalive `setInterval` — asosiy oqimda; javob taymeri ham shu oqimda (`dongle-pump-driver.ts` `startKeepalive`, `rawRequest`).
- Host «protocol» nosozligida o'zi DETACH yuboradi va portni yopadi (`handleLost`, 430–440-qatorlar) → F4 dagi soxta timeout ham seansni yo'q qiladi.

## 3. F6 batafsil: seans uzilsa buyurtma «pasporti» yo'qoladi

```
17:53:24.578  startFill({ liters: 5, pricePerLiter: 8000 })
17:53:24.883  qabul: state=filling fsm=erpArmed code=3            ← ERP buyurtmasi
17:53:25.270  asosiy oqim 3100 ms band
17:53:28.370  keepalive 2118 ms late
17:53:28.377  dongle session lost (autoDetach 1 → 2)              ← plata seansni tashladi
              … bus 3000 ms kutadi …
17:53:31.442  LOG: "pult (kolonka) fill STARTED — dispensing from the pump keypad"
17:53:31.755  state=filling fsm=filling pultFill=1 price=0 operatorDose={fill, liters, 5}
```

Xulosa: 3.1 s jimlikdan keyin plata o'sha 5 L dozani **«pultdan boshlangan quyish»** deb ko'radi.
ERP buyurtmasi (to'lov turi, mijoz, narx qulfi) plata tomonda yo'q. 902 o'zgarmadi (45.06 → 45.06), Sbros bilan tozalandi.

## 4. Ildiz (hybrid uchun, isbotlangan qismi)

```
        BITTA OQIM (backend, Node main thread)
  ┌──────────────────────────────────────────┐
  │ sinxron ishlar (DB yozuvi va boshqalar)   │ ← shu yerda ≥3 s qotsa
  │ keepalive (har 1 s)                       │ → plata seansni tashlaydi (F3)
  │ javob taymeri (2.5 s)                     │ → javob kelgan bo'lsa ham "timed out" (F4)
  └──────────────────────────────────────────┘
        ↓ seans uzildi
  plata buyurtmani unutadi (F6) → quyish «pult quyishi» bo'lib qoladi
```

Plata spetsifikatsiya bo'yicha ishlayapti. Uzilishni host keltirib chiqaradi.

## 5. Isbotlanmagan / ochiq savollar

1. **Stansiyalarda oqimni ≥3 s nima qotiradi?** Laptopda bitta DB yozuvi 7 ms — 3 s uchun yetmaydi.
   Koddagi nomzodlar (faqat iz, isbot emas): `hardware-id.ts` (`execSync`), `edge-secret-store.ts` (`execFileSync powershell`),
   `log-ship.service.ts` (`readFileSync`), sinxron katta tranzaksiyalar (sync push/pull).
   Dalil manbai: 1.0.53 stansiya loglaridagi `keepalive N ms late` qatorlari va ulardan oldingi 2 qator
   (blok tayyor: scratchpad `station-stall-census.ps1`, stendda sinalgan).
2. **К ПК** da xuddi shu F1–F6 (quyishsiz) — plata ulanishi kutilmoqda.
3. **Stend anomaliyasi:** o'rnatilgan dastur 14:57:25 da COM46 ga ulangan, ≈15:12 da portni logsiz qo'yib yuborgan va qayta ochmagan.
   Kod bo'yicha logsiz yopadigan yagona yo'l — `closeColumn` (Kolonkalar sahifasida «faol» o'chirilishi yoki kolonka o'chirilishi).
   Mening 15:09–15:14 dagi buyruqlarim faqat o'qish edi (transcript tekshirildi). Foydalanuvchi eslamaydi — Kolonkalar sahifasini ko'rish kerak.

## 6. Yechim yo'nalishlari (hali kelishilmagan)

| Yo'nalish | Holat |
|---|---|
| A. Soxta timeout'ni yo'qotish (taymer kechiksa, javobni o'qishga imkon berish) | xato isbotlangan (F4, 3/3); ikkala plataga bir xil; faqat host |
| B. Keepalive'ni asosiy oqimdan mustaqil qilish | `worker_threads` — mumkin emas (F8); qolgan variant: alohida kichik jarayon |
| C. Qotishning o'zini yo'qotish (WAL, sinxron chaqiruvlarni olib tashlash) | stansiya dalili kerak (§5.1) |
| D. Proshivka: jimlik oynasini uzaytirish / buyurtmani seansdan keyin saqlash | К ПК da OTA yo'q → har bir dongle qo'lda; oxirgi chora |

## 7. К ПК laboratoriyasi (19:56, quyishsiz)

Plata: К ПК `AZS0TO61UEC1`, fw 0.04, protokol v1.1, COM76, **pultsiz** (hybrid — pult bilan).

| Tajriba | Natija |
|---|---|
| GET_STATS ×40 | min 1.0 / p50 1.5 / p95 1.9 / max 2.7 ms |
| band 2600 ms, so'rov yo'q | tirik |
| band 2900 / 3100 ms | 2900 → tirik; 3100 → seans tashlandi (autoDetach 0 → 1) |
| band 2600 ms, 0x05 yo'lda, ×3 | 1/3: soxta `0x05 timed out`, plata seansni tashlaMAgan; 2/3: uzilmadi (hybridda 3/3 edi) |

Xulosa: ikkala plata host jimligiga **bir xil** javob beradi (chegara 3.0 s). Farq platada emas.

## 8. Asaka stansiyasi (4 × К ПК fw 0.04, pultsiz, edge 1.0.53) — log sanog'i, 2026-11-10 19:51

Manba: `asaka-result.txt` (repo ildizi, `station-stall-census.ps1` natijasi). Davr: 11-08 12:25 → 11-10 19:51.

| Nima | Soni |
|---|---|
| Soxta `0x05 timed out` → host sog'lom ulanishni uzgan | **50** ta kolonka-uzilish (11-08: 17, 11-09: 26, 11-10: 7) |
| Plata haqiqatan seansni tashlagan (autoDetach oshgan) | **10** ta, 4 ta voqeada (+1 ta `ERR_NOT_ATTACHED`) |
| `keepalive N ms late` (≥1 s kechikish), alohida qotishlar | 26 ta; eng kattasi 7503, 6031, 5786, 3513 ms |
| Disk flush (4 KB ×200) | p50 0.5 / p95 0.8 / max 32.5 ms — **disk tez** |

Asosiy kuzatuvlar:
- Uzilishlarning 50/61 tasi (82 %) — platadan emas, hostning soxta timeout'idan (1.0.53 dagi seans tekshiruvi).
- Ko'p soxta timeout'lardan oldin `keepalive late` YO'Q (masalan 11-08 13:51:36, 11-10 17:28:58) →
  oqim bir bo'lak 2.5 s qotmagan; javob o'qilmay turgan (taymerlar ishlagan, port o'qilmagan). Darhol keyin
  `unmatched response op=0x45` keladi (11-09 15:40:54, 17:02:25) — javob buferda bo'lgan.
- Zanjir: 1-qotish (~2 s) hamma kolonkada «stall» tekshiruvini yoqadi → 2-qotish (~2.5 s) → hamma tekshiruv birdan
  «timed out» → 4 ta kolonka birdan uziladi (11-08 12:25:54→57, 17:15:03→07; 11-09 09:18, 10:34, 14:31, 15:40, 17:02, 20:11).
- Disk tez bo'lsa ham bitta qatorli yozuvlar soniyalab turadi: `slow query 7794 ms: INSERT INTO sales` (11-08 17:13:48,
  shu paytda keepalive 7503 ms kechikkan), `3594 ms: UPDATE terminal_state`, `2947 ms: UPDATE fuel_columns` (tick yozuvi).
- «uzildi» → «will retry» orasi (o'rtada bitta DB update): 20 ta holatda 128–227 ms, 9 ta holatda 5–12 ms.
  Demak commit ba'zan ~160 ms turadi, disk flush esa 0.5 ms → sekinlik diskda emas (fayl yaratish/o'chirish, antivirus yoki qulf — ochiq).

Keyingi dalil (blok tayyor, stendda sinalgan — `station-db-probe.ps1`): SQLite commit'iga o'xshash sinov
(journal fayl yaratish + flush + o'chirish) ×100, DB fayl hajmi, Defender holati, `slow query` sanog'i.
Stend uchun solishtirish: commit-like p50 5.0 / p95 6.1 / max 15.6 ms.

### 8.1 Asaka DB sinovi (20:03, `station-db-probe.ps1`)

| Nima | Natija | Xulosa |
|---|---|---|
| Commit'ga o'xshash sinov ×100 (journal yaratish + flush + o'chirish) | p50 1.8 / p95 2.3 / max 22.3 ms | fayl tizimi tez (laptopdan ham tez: 5.0 ms) |
| Defender | realtime yoqilgan; `C:\ProgramData\AZS ERP` va `azs-edge.exe` istisnoda | antivirus sabab emas |
| Baza hajmi | `azs-edge.db` 66.2 MB | — |
| `slow query` (>1 s), 11-08 dan beri | atigi 5 ta, hammasi 11-08 17:13–17:37 (24 daqiqa) ichida | sekin yozuv — kamdan-kam hodisa, doimiy sabab emas |

Rad etilgan gipotezalar: sekin disk, Defender, «har bir yozuv sekin».
Ochiq: (1) 1–2.7 s lik odatiy qotishlarni nima beradi (bitta so'rov 1 s dan oshmaydi, demak logda ko'rinmaydi);
(2) 11-08 17:13–17:37 oynasida nima bo'lgan (7.8 s INSERT); (3) 11-09 19:27:27 (5786 ms) va 11-10 19:16:20 (6031 ms)
kechikishlarida plata uzilMAgan — haqiqiy qotish emas, soat sakrashi bo'lishi mumkin (isbotlanmagan).

Muhim xulosa: 3 s dan qisqa qotishda plata hech qachon uzmaydi (§2 F3, §7). Asakadagi 50 ta uzilishni faqat
hostning o'z tekshiruvi yaratgan → A-fix ularning hammasini yopadi, qotish sababini bilmasdan ham.

## 9. Komakay stansiyasi (hybrid, pult bilan, edge 1.0.53) — 2026-11-10 20:14

Manba: `komakay-result.txt` (repo ildizi, `station-all.ps1` natijasi). Kompyuter `DESKTOP-1QH12RP`.
Platalar: COM5 `AZP0TMUQ3HHY` (1-kolonka), COM3 `AZS0TM30U7HA` (2-kolonka), COM8 `AZP0TMUX8Y67`, COM10 `AZP0TMYJB032` — hammasi fw 0.15, v1.7.

| Nima | Natija |
|---|---|
| Commit'ga o'xshash sinov ×100 | p50 1.9 / p95 16.1 / max 21.7 ms — disk tez |
| Defender | dastur papkasi va `azs-edge.exe` istisnoda |
| Baza | 4.9 MB |
| `slow query` (>1 s) | 8 ta, hammasi `UPDATE fuel_columns` (tick yozuvi), max 2385 ms; ikki oynada: 11-08 17:32–17:33 va 11-10 06:35 |
| Uzilish: `0x05 timed out` (seans tekshiruvi) | **32** ta (11-08: 20, 11-09: 8, 11-10: 4) |
| Uzilish: boshqa so'rov javobsiz (SEED_PRICE 0x18 ×6, READ_COUNTERS 0x1b ×2) | 8 ta |
| Qayta ulanishda ATTACH javobsiz (4000 ms) | 4 ta |
| USB port uzilgan (`ReadIOCompletion: Operation aborted`) | 4 ta |
| Plata seansni o'zi tashlagan (autoDetach) | **0** ta |

Asakadan farqi:
- 32 ta `0x05` uzilishning 15 tasi yonida backend qotishi bor (`keepalive late`), **17 tasida yo'q** — shu jumladan tunda
  (11-08 21:33, 23:46; 11-09 05:45; 11-10 00:38, 04:48). Tunda yuk yo'q, demak bu yerda sabab host qotishi emas. Sababi noma'lum.
- 11-08 16:15–16:24: 2-kolonkada tabloda tugagan quyish (16.22 L, keyin 20.28 L) turganda zanjir: `0x05` javobsiz → uzish →
  qayta ulanish → ATTACH dan keyingi GET_STATS javobsiz → SEED_PRICE javobsiz → yana uzish, har 20 s da, 9 daqiqa.
  Javoblar kech keladi (`unmatched response seq=1 op=0x41`). Plata shu holatda so'rovlarga 2.5 s ichida javob bermaydi.
- Stendda takrorlanmadi: hybrid `AZP0TMW2IIB2` fw 0.16, bo'sh holat, 150 s, 1343 ta GET_STATS — p50 1.5, max 33.3 ms, javobsiz 0 ta (20:17–20:19).

Xulosa: komakayda ikkinchi sinf bor — plata/USB yo'li ba'zan 2.5 s ichida javob bermaydi (qotishsiz ham). Har ikki sinfda
ham ulanishni uzadigan narsa bitta: 1.0.53 tekshiruvining **bitta javobsiz so'rovni «ulanish o'ldi» deb hisoblashi**.

## 10. Jalaquduq stansiyasi (hybrid, edge 1.0.52) — 2026-11-10 20:41

Manba: `jalaquduq-result.txt`. Kompyuter `DESKTOP-38OR0J7`. Platalar: COM10 `AZP0TO4360JY` (1-kolonka), COM9 `AZP0TO46G0E2` (2-kolonka), fw 0.18, v1.8.
Edge **1.0.52** — seans tekshiruvi yo'q, `keepalive late` yozilmaydi (shuning uchun qotishlar bu logda ko'rinmaydi).

| Nima | Natija |
|---|---|
| Commit'ga o'xshash sinov | p50 2.7 / p95 5.8 / max 25.3 ms; baza 0.9 MB; Defender istisnoda; `slow query` 0 ta |
| USB port o'zi uzilgan (`COM port lost — USB adapter unplugged or reset`) | **17** ta (COM9: 11, COM10: 6) |
| So'rov javobsiz (0x13, 8000 ms) | 1 ta |

Kuzatuvlar:
- 3 marta ikkala port 40 ms ichida birga uzilgan (11-08 15:53:58, 11-09 10:17:27, 11-09 13:40:23) → sabab bitta plata emas, umumiy narsa (USB/kompyuter/quvvat).
- Bir nechta uzilish quyish boshlanishi yonida (11-08 15:53, 11-09 13:40, 16:25, 11-10 10:42).
- Oqibat: `SALE … 902=—` (2 ta), `NEGATIVE wire gap -13 L`, `DUPLICATE completion suppressed`, `stop-fill → Column COM10 not connected`.
- Plata qayta yuklanganmi yoki faqat USB uzilganmi — logdan bilib bo'lmaydi (host `uptimeMs` ni o'qiydi, lekin logga yozmaydi).

Keyingi dalil: `station-usb.ps1` (stendda sinalgan) — COM qurilmalari qaysi hub'da, USB selective suspend, Windows USB/quvvat hodisalari → `azs-usb.txt`.

**Sabab aniqlandi (foydalanuvchi, 2026-11-10 ~21:00):** jalaquduqda USB ulagich bo'sh — «tegib-tegmay qolyapti».
Demak u yerdagi 17 ta uzilish jismoniy nosozlik, dastur xatosi emas. Tuzatish: kabel/ulagichni mahkamlash yoki almashtirish.

## 11. Uch stansiya — umumiy rasm

| Sinf | Asaka (К ПК 0.04, 1.0.53) | Komakay (hybrid 0.15, 1.0.53) | Jalaquduq (hybrid 0.18, 1.0.52) |
|---|---|---|---|
| S1. Host tekshiruvi javobsiz so'rov uchun uzadi | 50 | 32 (17 tasi qotishsiz) | tekshiruv yo'q |
| S2. Plata seansni tashlaydi (host ≥3 s jim) | 10 | 0 | logda ko'rinmaydi |
| S3. Boshqa so'rov javobsiz | 0 | 8 (+4 ATTACH) | 1 |
| S4. USB port o'zi uziladi | 0 | 4 | 17 |

## 12. S1 ning aniq takrorlanishi (20:56, hybrid, quyishsiz)

Avvalgi tajriba (F4) ba'zan chiqmas edi (К ПК 1/3), chunki qotish taymer ichida boshlangan: bunda Node avval portni
o'qiydi, keyin taymerni tekshiradi → soxta timeout chiqmaydi. Stansiyadagi haqiqiy holat boshqa: qotish **port hodisasi
ichida** boshlanadi (tick keldi → sinxron ish). Shu joyga qo'yilganda (`lab-session.cjs`, qadam `e3pNNNN`):

| Qotish (so'rov yozilgandan keyin, I/O callback ichida) | Natija |
|---|---|
| 1500 ms | uzilmadi |
| 2400 ms | uzilmadi |
| 2600 ms ×5 | **5/5** soxta `0x05 timed out`; plata seansni tashlaMAgan (autoDetach 0 → 0) |
| 2900 ms | soxta timeout; plata seansni tashlaMAgan |

Chegara = so'rov muddati (2500 ms), plataning 3000 ms chegarasidan PAST. Ya'ni 2.5–3.0 s lik qotishda plata sog'lom,
host esa uzadi. К ПК da shu `e3p` qadami — plata ulanishi kutilmoqda.

Qayta ulanishdan keyingi javob tezligi, bo'sh holat (`lab-reattach.cjs`, 3 sikl): open 45–83 ms, SEED_PRICE 1 ms,
GET_STATS ×15 max 2.4 ms. Tabloda quyish turgan holat (komakay 11-08 16:15 zanjiri) — qo'lda havo quyishdan keyin o'lchanadi.

### 12.1 Tabloda quyish turgan holat (20:59–21:01, hybrid fw 0.16, qo'lda havo quyildi)

- Quyish paytida (pult quyishi, 84 tick / 14 s): GET_STATS ×359 — max 3.1 ms, javobsiz 0.
- Quyish tugab tabloda 1.54 L turganda (`fsm=retained`, kod 04), 9 marta uzib-ulash: open 14–120 ms, SEED_PRICE 1 ms,
  GET_STATS ×15 max 3.4 ms, javobsiz **0**. Har ulanishda `found 1.54 L retained on tablo … recovered` (komakaydagi kabi).
- Xulosa: komakaydagi «plata javob bermaydi» holati stendda fw 0.16 da **takrorlanmadi** — plata bu holatda ham 3 ms da javob beradi.

Yangi iz (isbotlanmagan): komakay 11-08 16:15–16:16 da COM3 dagi javobsiz so'rovlar **COM10 ning har 20 s dagi qayta
ochilishi bilan bir vaqtda** (16:15:19.5 → 20.4; 16:15:39.6 → 40.5; 16:15:59.6 → 16:16:00.5). Ya'ni boshqa kolonkaning
qayta ulanish sikli sog'lom kolonkaga xalaqit berayotgan bo'lishi mumkin. Har ochilishda `SerialPort.list()` ikki marta
chaqiriladi (`resolveComPort`, `detectDongle`). Dalil uchun komakay logidan aniq vaqt oynalari kerak (`station-window.ps1`).

**Foydalanuvchi qarori (21:1x):** komakayda 2 va 4-kolonkalar ataylab uzilgan, ishlatilmaydi — bu izni tekshirmaymiz.
Asosiy talab: **ish paytida plata bilan aloqa uzilib, qayta ulanishi** bartaraf etilsin (barqarorlik).

## 13. Yechim variantlari bo'yicha tajribalar (21:12–21:15, hybrid, quyishsiz)

Savol: keepalive va portni dasturning asosiy oqimidan mustaqil qilish mumkinmi?

| Variant | Tajriba | Natija |
|---|---|---|
| `worker_threads`, serialport 12.0.0 (hozirgi) | port worker ichida | Node o'ladi (V8 locking fatal) |
| `worker_threads`, serialport 13.0.0 + bindings-cpp 13.0.1 (eng yangi) | xuddi shu | Node o'ladi — yangi versiya ham yordam bermaydi |
| **Alohida jarayon** (`child_process.fork`), oddiy Node 22.14 | asosiy jarayon 10 s band | seans **tirik**, autoDetach 2 → 2, 24/24 so'rovga javob, eng sekini 3 ms |
| **Alohida jarayon, pkg bilan yig'ilgan exe** (yao-pkg 6.20, node22-win-x64 — ishlab chiqarishdagi kabi) | asosiy jarayon 10 s band | seans **tirik**, 24/24, eng sekini 3 ms; bola jarayon ~0.9 s da ishga tushadi; tugagach jarayon qolmadi |

Xulosa: «ulanish jarayoni» (port + keepalive + so'rov muddatlari alohida kichik jarayonda) texnik jihatdan mumkin va
yig'ilgan exe ichida ham ishlaydi. Bola jarayon o'sha `azs-edge.exe` ning o'zi (yangi fayl yo'q).
Sinov fayllari: scratchpad `lab-child-heartbeat.cjs`, `pkgtest/` (main.js, child.js).

## 14. Proshivka seans uzilganda nima qiladi (kod o'qildi, 21:2x; agent hisoboti, 3 joyi qo'lda tekshirildi)

Ikkala proshivkada bir xil:

| Savol | К ПК (`../azs-erp-firmware`, fw 0.04) | Hybrid (`../azs-erp-firmware-hybrid`, fw 0.16–0.18) |
|---|---|---|
| Seans tugaganda kolonkaga buyruq | yo'q (`detach()` → `uz_actor_close` + `drop_actor`, `dongle_session.c:127-134`) | yo'q (`drop_owner()` → `pa_drop()`, `session.c:826-834`) |
| Buyurtma yozuvi | o'chadi; keyingi ATTACH butun aktorni nollaydi | o'chadi (`pult_actor.c:912-920`); narxlar saqlanadi |
| Dozani kim cheklaydi | kolonka o'zi (doza kolonkaga yuklangan) + proshivkaning zaxira cheki (`pump_fsm.c:192-202`) | kolonka o'zi (doza pultga terilgan) + proshivkaning zaxira cheki (`pult_actor.c:421-432`) |
| Seans uzilgach | faqat kolonkaning o'z dozasi qoladi; zaxira chek ishlamaydi va qayta ulangach ham tiklanmaydi | xuddi shunday |
| **«To'liq quyish» (dozasiz)** | yagona chegara — proshivkaning 200 L cheki (`uz_config.h:32`); seans uzilsa **chegara yo'q** | xuddi shunday |
| Qayta ulangach, quyish hali ketayotgan bo'lsa | «pult quyishi», COMPLETED sababi `pult_initiated` | «pult quyishi» + ERP dozasi «operator dozasi» deb keladi |
| Qayta ulangach, quyish tugab tabloda tursa | `RECOVERED_FOUND`, **COMPLETED umuman kelmaydi** — sotuv faqat 902 farqi orqali yoziladi | xuddi shunday |
| 3 s oynani host o'zgartira oladimi | yo'q, kompilyatsiya doimiysi (`uz_config.h:10`) | yo'q (`uz_config.h:11`) |
| Masofadan yangilash | **yo'q** — har bir plata ST-Link bilan | bor (fw 0.10 dan, F4 platalar, USB orqali) |

Isbotlanmagan (agent ham aniqlay olmadi): 3000 ms nega tanlangani; dozasiz quyishni TRK o'zi cheklaydimi.
Session qatlami ikki repoda umumiy emas — hybridniki К ПК nikidan nusxalab olingan, keyin ajralgan.

## 15. Uzilganda buyurtma bilan dasturda nima bo'ladi (kod o'qildi, agent hisoboti, 21:3x; o'zim qayta tekshirmaganman)

BUS = `backend/src/modules/columns/serial/columns-bus.service.ts`.

- Buyurtma (smena, operator, to'lov turi, bo'lingan to'lov, mijoz, mashina raqami, narx, litr maqsadi) **faqat xotirada** —
  `drivers` xaritasidagi yozuvda (BUS:45-95), `startFilling` da yoziladi (BUS:1866-1878). Bazaga hech narsa yozilmaydi
  (yagona iz — `audit_logs` dagi so'rov matni, uni hech kim qayta o'qimaydi).
- `'lost'` da yozuv o'chiriladi (BUS:1120-1147), qayta ochilganda yangi yozuv doimiy qiymatlar bilan yaratiladi
  (BUS:1626-1640): to'lov `card`, narx 0, mijoz yo'q.
- Shundan keyin sotuv shunday yoziladi:
  - `completed` kelsa (quyish qayta ulangandan keyin tugasa): sabab `trk`, to'lov `card`, mijoz/raqam yo'q, operator —
    buyurtma bergan odam emas, ochiq smenaning navbatchisi; narx — tugash paytidagi sozlama narxi (BUS:1308-1309, 1483-1517).
  - `completed` kelmasa (quyish uzilish paytida tugagan): 902 farqi orqali `lost` qatori, `card`, mijoz yo'q (BUS:262-282, 3143-3259).
  - Mijoz yo'qolgani uchun **qarz daftariga (ClientRefuel) yozuv tushmaydi** (`sales.service.ts:442-462`).
- Yozuv yo'q paytda smena yopish tekshiruvi va narx qulfi bu quyishni ko'rmaydi (BUS:3622-3664).
- Dashboard: uzilishda faqat `disconnected`; qayta ulangach buyurtma belgisi (`orderLiters`) qaytmaydi (BUS:2589-2652).
- Buyurtmani qayta ulanishdan olib o'tadigan kod hozir yo'q (auto-sbros smoke testi buni ataylab mahkamlagan).
- Aniqlanmagan: 902 reconcile va haqiqiy `completed` bir vaqtda hisoblansa, bir xil litr ikki marta yozilishi mumkinmi (qulf yo'q, BUS:3091-3279).
- Qo'shni kuzatuv: `openColumn` `has(key)` ni tekshiradi (BUS:1036), yozuvni esa ikki `await` dan keyin qo'yadi (BUS:1626); uni uch joy chaqiradi (taymer, sweep, startFilling).

## 16. Qotish generatori: har bir tick bazaga yoziladi (21:2x, kod + stansiya loglari)

Kod: `columns-bus.service.ts:1179-1209` — har bir TICK da `UPDATE fuel_columns SET liveLiters, liveAmount, status, lastSeenAt`
asosiy oqimda, to'liq tranzaksiya (jurnal fayl yaratish + 2 flush + o'chirish). Izohda «sekundiga bir marta» deyilgan,
amalda proshivka har o'zgarishda tick yuboradi: stendda 84 tick / 14 s = **6 ta/s** bitta kolonkaga.

Bu qiymatlarni bazadan kim o'qiydi: `GET /columns` (`columns.controller.ts:22-53`, u allaqachon xotiradan boshqa
maydonlarni ustiga qo'yadi) va `auto-sbros.service.ts:132`. Dashboard jonli raqamlarni socket'dan oladi.

Dalillar:
- 1.0.53 li ikki stansiyada logga tushgan 13 ta sekin yozuvdan (>1 s) **11 tasi shu tick yozuvi** (asaka 3/5, komakay 8/8).
- Ular eng katta qotishlar bilan bir vaqtda: komakay 11-08 17:32–17:33 (kechikish 5860 / 4426 / 3393 ms), asaka 17:37:21 (2947 ms yozuv, 2733 ms kechikish).
- Uzilish paytlarida bitta baza yozuvi 128–227 ms turgan (asaka, 20 o'lchov; komakay 176–266 ms) — oddiy holatda 5–12 ms.
- Hisob: 6 yozuv/s × 160 ms = 0.96 s/s — **bitta** kolonka quyayotganda ham asosiy oqim to'liq band. 3 kolonkada 55 ms li yozuv yetarli.

Isbotlanmagan: yozuv nega ba'zan 160 ms – 8 s gacha cho'ziladi (qisqa sinovlarda disk 0.5–2 ms). Taxmin: uzluksiz
flush yuklamasi ostida disk/OS vaqti-vaqti bilan to'xtab qoladi. Sinov bloki tayyor (`station-disk-sustained.ps1`,
stendda sinalgan: 25.6 op/s, p50 6.2, max 21.8 ms, sekin 0 ta): stansiyada 3 daqiqa shu yuklamani beradi va sekin
operatsiyalarni vaqti bilan yozadi → `azs-disk.txt`.

G'oya (kelishilmagan): tick'ni bazaga yozmaslik — jonli qiymatlarni xotiradan berish, bazaga faqat holat o'zgarganda yozish.

### 16.1 Sinov natijasi — taxmin TASDIQLANMADI (asaka, 2026-11-10 21:33)

`station-disk-sustained.ps1`, 180 s: 3851 operatsiya (21.4/s), p50 2.7 / p99 8.7 / **max 67.1 ms**, 100 ms dan sekin **0 ta**.
Demak asaka diski tick tezligidagi uzluksiz yuklamani bemalol ko'taradi. «Uzluksiz flush yuklamasi diskni to'xtatadi» — rad etildi.

Qaytarib olingan dalillar:
- «13 tadan 11 tasi tick yozuvi» — tick yozuvi shunchaki eng ko'p uchraydigan yozuv; bu sabab emas, statistik ko'rinish.
- «bitta yozuv 128–227 ms» — bu oraliqda navbatda yig'ilib qolgan boshqa yozuvlar ham bajarilgan bo'lishi mumkin; bitta yozuvning
  vaqti deb o'qish noto'g'ri edi. Shunga qurilgan «6 × 160 ms» hisobi ham bekor.

Qotish sababi bo'yicha rad etilganlar ro'yxati: sekin disk (qisqa flush, commit-ga o'xshash, 3 daqiqalik uzluksiz — uch sinov),
Defender, «har yozuv sekin», apparat-ID o'qish (`hardware-id.ts` — bir marta o'qilib keshlanadi). **Sabab hali noma'lum**;
tashqaridan o'lchash imkoniyatlari tugadi — endi faqat dasturning o'zi yozadigan o'lchagich ko'rsata oladi.
Tick yozuvini olib tashlash g'oyasi isbot kelguncha to'xtatildi.

## 17. «Uzluksiz seans» g'oyasi — o'sha portda qayta ATTACH (21:40, hybrid, quyish buyrug'isiz)

Hozir plata seansni tashlasa: port yopiladi → 3 s kutish → portlar qayta sanaladi → yangi drayver → HELLO → ATTACH.
Buyurtma shu yerda yo'qoladi, chunki bus yozuvi o'chiriladi (§15).

Tajriba (`lab-inplace.cjs`): 3100 ms qotish → plata seansni tashladi → **portni yopmasdan** o'sha ulanishda yana ATTACH.

| Tur | Aniqlash (qotishdan keyin) | Qayta ATTACH | Keyingi seans so'rovi | Kolonka holati |
|---|---|---|---|---|
| 1 | 10 ms (`ERR_NOT_ATTACHED`) | **62 ms**, OK | OK | o'zgarmagan (tabloda 2.730 L, `retained`) |
| 2 | 4 ms | **107 ms**, OK | OK | o'zgarmagan |
| 3 | 3 ms | **69 ms**, OK | OK | o'zgarmagan |

Demak haqiqiy uzilishni 3–4 s lik to'liq qayta ulanish o'rniga ~0.1 s da tiklash mumkin; drayver obyekti va bus yozuvi
(buyurtma) joyida qoladi. К ПК da sinov — plata ulanishi kutilmoqda (uning ATTACH i kolonka bilan 3 ta Test almashadi).

Kod fakti: sotuvni «pult» yoki «ERP» deb ajratadigan yagona joy — `columns-bus.service.ts:1246`
(`const isPult = c.reason === 'pult_initiated'`); qolgan hamma narsa (to'lov, mijoz, operator, qulflangan narx, sabab
`pos`/`trk`) shu bitta bayroqqa bog'liq (BUS:1308-1309, 1433-1451, 1467-1517).

Taklif (kelishilmagan), faqat host, ikkala plataga bir xil:
1. kechikkan javob ≠ o'lik ulanish (muddatga muhlat; tekshiruv javobsiz qolsa uzmaslik);
2. plata «seans yo'q» desa — o'sha portda darhol qayta ATTACH; to'liq uzish faqat port o'lsa yoki ATTACH o'tmasa;
3. buyurtma bor va seans shu tarzda tiklangan bo'lsa — tugash xabari «pult» deb kelsa ham u ERP buyurtmasi hisoblanadi.

Ochiq nuqtalar: quyish aynan qotish ichida tugasa COMPLETED kelmaydi (§14) — bu holat 3-qoida bilan yopilmaydi;
dozasiz «to'liq quyish» da plataning 200 L nazorati seans tashlanganda yo'qoladi (bugun ham shunday).

### 17.1 К ПК da ham isbotlandi (21:48–21:49, `AZS0TO61UEC1` fw 0.04, COM76, quyishsiz)

| Tajriba | К ПК | Hybrid (§12, §17) |
|---|---|---|
| Qotish I/O callback ichida 1500 / 2400 ms | uzilmadi | uzilmadi |
| 2600 ms ×5 | **5/5** soxta uzilish, plata seansni tashlamagan | 5/5 |
| 2900 ms | soxta uzilish | soxta uzilish |
| 3100 ms dan keyin o'sha portda ATTACH ×3 | **57 / 58 / 59 ms**, OK; keyingi so'rov OK | 62 / 107 / 69 ms |

Hali sinalmagan: quyish **ketayotgan** paytda o'sha portda qayta ATTACH (ikkala platada). Hybridda tabloda tugagan quyish
turganda sinalgan (§17).

### 17.2 «Ishonching komilmi?» tekshiruvi (kod o'qildi, 21:5x)

`handleLost` ning barcha chaqiruv joylari (`dongle-pump-driver.ts`) va taklif ularga ta'siri:

| Qator | Sabab | Taklifdan keyin |
|---|---|---|
| 348 | port yopildi (USB) | o'zgarmaydi — to'liq uzish |
| 502, 526 | proshivka yangilash | o'zgarmaydi |
| 580 | keepalive yozib bo'lmadi (port) | o'zgarmaydi |
| 643 | tekshiruv: autoDetach oshgan | **o'sha portda qayta ATTACH** |
| 704 | so'rovga `ERR_NOT_ATTACHED` | **o'sha portda qayta ATTACH** |
| 708 | so'rov javobsiz (timeout) | tekshiruv so'rovi uchun: 1 marta javobsiz ≠ uzish, 2 marta ketma-ket = uzish; boshqa so'rovlar: o'zgarmaydi (faqat muddatga qisqa muhlat) |
| 721 | buzuq freym | o'zgarmaydi |
| 759 | plata «kolonka jim» dedi | o'zgarmaydi |

- O'sha portda ATTACH kodi drayverda **allaqachon bor va ishlab turibdi**: `fwReattach()` (517-529) — proshivka yangilash rad
  etilganda aynan shuni qiladi (ATTACH → `attached = true` → keepalive → autoDetach bazasi; o'tmasa to'liq uzish).
- Bus tomoni: bugun `'lost'` da 902 solishtiruvi yoqiladi (`pendingReconcile`, BUS:1124-1126) va buyurtma o'chadi. O'sha
  portda qayta ulanganda ham **xuddi shu holat** hosil qilinishi kerak (yangi drayver hodisasi + busda ~10 qator), aks holda
  uzilish ichida tugagan quyish 902 orqali yozilmay qolishi va auto-Sbros buyurtmani boshqacha ko'rishi mumkin.
  Demak 1-bosqichning ma'nosi: «bugungi qayta ulanishning o'zi, faqat 3–4 s o'rniga 0.1 s da va portni yopmasdan».
- O'zgartirilishi kerak bo'lgan mavjud testlar: `backend/test/dongle-session-watchdog-smoke.ts` ning 1, 2a, 2b va hybrid
  bandlari hozir aynan `lost` chiqishini mahkamlaydi — ular yangi qoidaga ko'chiriladi.
- So'rov muddatlari (`frame.ts:273-289`): GET_STATS 2500, ATTACH 4000, SBROS 8000, START_FILL 15000 ms.

### 17.3 Quyish KETAYOTGANDA o'sha portda qayta ATTACH — К ПК (21:53–21:55, havo, `lab-fill-inplace.cjs`)

Nima bo'ldi (rejadan biroz boshqacha, halol yozuv):
- 21:53:11 skript 10 L doza yubordi (`START_FILL` OK, narx 8000 simdan). 21:53:22 oqim boshlandi, 0.71 L da to'xtadi (kod 07).
- 21:53:40 TRK da qo'lda Sbros bosildi → `COMPLETED {0.71 L, 5680 so'm, target}` — ERP quyishi shu yerda tugadi.
- 21:53:48 TRK tugmasidan Pusk → yangi quyish, plata uni `PULT_FILL_STARTED_ARMED` (pult quyishi) deb ko'rdi.
- 21:54:00.528 **1.510 L da 3100 ms qotish.**

| O'lchov | Natija |
|---|---|
| Qotishdan keyin seans so'rovi | `ERR_NOT_ATTACHED`, autoDetach 3 → 4, 2 ms da aniqlandi |
| O'sha portda ATTACH | **OK, 59 ms** |
| Kolonka qotish paytida | quyishda davom etgan: 1.510 → 2.020 L (hostsiz) |
| Litr uzluksizligi | saqlangan: 1.55 → 2.02 → … → 3.82 L, sakrash yo'q |
| Plata tasnifi | `PULT_FILL_STARTED`, `pultFill` bayrog'i |
| **Narx va summa** | qayta ulangach `price=0`, `sum=0` — quyish oxirigacha; `COMPLETED {3.82 L, amount 0, pult_initiated}` |
| Yakun | Sbros OK (`hadFill=1`), kolonka toza (kod 05, narx 8000 yana simdan o'qildi) |

Xulosa: oqim paytida ham o'sha portda qayta ulanish ishlaydi va litr yo'qolmaydi.
Qo'shni topilma (avvaldan bor, К ПК): quyish paytida qayta ulanganda plata narxni 0 deb qulflaydi — ATTACH dan keyin
yuborilgan SEED_PRICE / SET_LEDGER_PRICE kech qoladi (birinchi so'rov ATTACH ichidayoq bajariladi). Dashboardda summa 0 ko'rinadi;
sotuv summasi esa busda litr × narx bilan hisoblanadi (`columns-bus.service.ts:1512`), shuning uchun sotuvga ta'sir qilmaydi.
Bu bugungi to'liq qayta ulanishda ham shunday bo'lishi kerak (kod tartibidan; alohida o'lchanmagan).
Bu sinovda ERP → pult qayta tasniflanishi ko'rinmadi (quyish allaqachon pult quyishi edi); hybridda u §3 da ko'rilgan.

## 18. Dala, 1.0.54: Qo'rg'ontepa 2026-11-11 15:05 — uchta К ПК bir vaqtda jim (loglar 15:26 / 15:42, foydalanuvchi yubordi)

Telegram: `column 2 (COM10): … 2 GET_STATS in a row unanswered`. Stansiya: 6 × К ПК, app 1.0.54.

| Fakt | Manba |
|---|---|
| **Uchta kolonka bir vaqtda**: col 2 COM10 (`AZS0TNNVOD5P` 0.05), col 3 COM14 (`AZS0TNNU6KYX` 0.05), col 4 COM13 (`AZS0TNNV7WS5` 0.05) — «miss 1 of 2» 15:05:08.064/.065/.065, «lost» 15:05:18.18–.42. Col 1 COM9 (0.05) va col 6 COM12 (0.04) — ta'sirlanmagan | 15:03:30–15:07:30 oynasi |
| Dastur qotmagan: `stalled` bugun 0 (o'lchagich tirik); `pump silent` 0; Windows System jurnali 15:00–15:10 bo'sh; port xatosi yo'q | kunlik hisob |
| Qayta ochishda COM10, COM14 HELLO ga ~1 ms da javob berdi; COM13 15:05:21.45 da HELLO ga javob BERMADI (jimlik ≥ 19 s), 10 s sweep ushlab turilgan probe portga urildi (`Access denied`, ma'lum `openColumn` has/set poygasi), col 4 15:05:33.64 da ulandi | oyna |
| Xuddi shu sinf 1.0.53 da ertalab: 09:48:48 col 2, 09:48:58 col 6 (fw **0.04**) — bittadan `0x05 timed out` → lost; `keepalive late` yo'q | kunlik hisob |
| Plata versiyasi emas (col 1 ham 0.05, tinch; col 6 0.04 ertalab uzilgan) | fw xaritasi |
| USB: Intel hub → Hub A (35D6:2510) {COM13, COM12, COM11, Hub B} → Hub B (35D6:2510) {COM10, COM14, COM9}. Jim qolganlar ikkala hubda, tinchlar ham ikkala hubda → bitta hub emas | `Get-PnpDevice` daraxti |
| Hublar va Intel hublarda «kompyuter qurilmani o'chirishi mumkin» YONIQ → `monoblock-setup-v2.bat` qo'llanmagan (stendda ham) | `MSPower_DeviceEnable` |
| К ПК firmware: bo'sh kolonkada poll = bitta Test almashinuvi, 600 ms (`uzsg1_link.c:155`, `pump_actor.c:284`); poll paytida kelgan so'rov `pendingValid` ga qo'yilib polldan keyin bajariladi (`dongle_session.c:451–470`) → bo'sh kolonka GET_STATS ga ≤ ~0.6 s da javob beradi; 2.5 s jimlik poll emas | kod |
| Col 5 COM11: TRK atayin o'chirilgan (foydalanuvchi); sweep uni har 10 s ochadi, ATTACH ~1.8 s dan keyin `ERR_NO_PUMP_REPLY` → yopadi. 15:05 dagi ikkala o'tkazib yuborilgan tekshiruv shu yopilishdan 0.1–0.6 s keyin yuborilgan — **mos tushish, dalil emas** | oyna vaqtlari |
| serialport 12.0.1 Windows: o'qish/yozish alohida threadlarda (`serialport_win.cpp` `CreateThread ReadThread/WriteThread`), libuv threadpool emas → «6 port, 4 thread» farazi rad | kod |

Xulosa: RJ11 emas, qotish emas, bitta hub emas; so'rov plataga yetmaganmi yoki javob kompyuterga yetmaganmi — 1.0.54 loglari ajrata olmaydi. Shu uchun 1.0.55 (§19).

## 19. 1.0.55 — hisoblagich logi (faqat log), 2026-11-11 16:00–16:18

Har javob bergan GET_STATS ning barcha u32 lari saqlanadi; host yuborgan freymlar (keepalive + so'rovlar) sanaladi. Oyna GET_STATS **so'rovida** yopiladi (`framesSentAtStats`): plata hisoblagichlarni javobni qurayotganda oladi, shuning uchun so'rovdan keyin yozilgan keepalive keyingi oynaga o'tadi — busiz stendda bir xil tikda yuborilgan keepalive yo'qotilgan tekshiruvni yashirdi (`ok +7 of 7`).

Qatorlar: `dongle counters at attach: ok= bad= toHostBytes= txDropped= ringOverflow= autoDetach=` (info, har ATTACH da); `session check answered again after N miss(es): in X s the host sent F frames; the dongle counted ok +A (expected +F) bad +B, toHost +T bytes, txDropped +…, ringOverflow +…, autoDetach a → b` (warn); uzishdan oldin `last answered session check X s ago: …; F host frames sent since` (warn). `toHost` BAYT (bitta GET_STATS javobi 12 maydonda 71 B, 13 da 75 B).

| Stend, К ПК `AZS0TO61UEC1` 0.04, COM76, `lab-stats.cjs` 16:17 | Natija |
|---|---|
| GET_STATS freymi host tomonda yutildi (portga yozilmadi) | `ok +7 (expected +8), toHost +71 bytes` — **plata ko'rmagan** |
| Freym platagacha yetdi, javob host tomonda tashlandi | `ok +8 (expected +8), toHost +142 bytes` — **plata ko'rgan va javob bergan** |

| Stend, hybrid `AZP0TMW2IIB2` 0.16 (pult + TRK), COM46, 16:31 | Natija |
|---|---|
| Ulanishda | `ok=31 … toHostBytes=684 … autoDetach=1` — 13 maydon o'qildi |
| Freym host tomonda yutildi | `ok +7 (expected +8), toHost +75 bytes` (13 maydonli bitta javob = 75 B, aynan) |
| Javob host tomonda tashlandi | `ok +8 (expected +8), toHost +150 bytes` |

O'qish qoidasi: `ok` < `expected` → freymlar plataga yetmagan (USB/host yo'li); `ok` = `expected` va `toHost` javoblarga yetarli → plata javob bergan, javob yo'lda yo'qolgan; `ok` = `expected` va `toHost` o'smagan → plata javob bermagan. Ikkala plata oilasida real platada isbotlangan.

## 20. Asboblar

Scratchpad (sessiyalar orasida o'chadi): `lab-session.cjs` (F1–F4), `lab-fill.cjs` (F6, F7: `pre|ctl|drop|fake`),
`lab-worker-heartbeat.cjs` (F8), `sqlite-commit-bench.cjs` (F5), `station-stall-census.ps1` (§5.1), `dongle-info.cjs`,
`lab-stats.cjs` (§19), `station-window-qorgontepa.ps1` / `station-day-qorgontepa.ps1` (§18).
Ishga tushirish: repo ildizidan `node <skript> COM46 1 …` (o'rnatilgan dastur portni ushlamagan bo'lishi kerak).

## 21. Dala, 1.0.55: Komakay 2026-11-12 — plataning «PC'ga yuborish» yo'li tiqilib qoladi (ikkala kolonka hybrid)

Manba: foydalanuvchi yuborgan ikki natija (13:01 va 13:08 dagi `station-komakay-0758.ps1` va `station-komakay-links.ps1`), kod va firmware o'qildi.
Ikkala plata ham hybrid: `dongle log #40` = `UZ_MSG_PULT_KEY` (pult tugmasi). Bu id faqat hybrid'da bor (`common/pult/pult_ids.h:48`).
2-kolonka statistikasi 12 maydonli: 2 ta javob = 142 B.

**Sodda qilib:** PC platadan so'raydi → plata hammasini oladi va javob beradi → lekin javob platadan chiqmay qoladi.

```
PC  ──── so'rov ────►  PLATA   ✔ yetadi   (ok +269, bad 0)
PC  ◄─── javob ─────   PLATA   ✗ chiqmaydi (txDropped 12 042 B = 223 ta HELLO javobi)
```

| Kolonka | Tiqildi | Qanday ochildi | Qancha |
|---|---|---|---|
| 1 (COM5) | 02:09:11 | o'zi, plata o'chmagan (02:49:01) | 39 daq 50 s |
| 2 (COM3) | 02:16:24 | faqat plata qayta yonganda (07:58:46) | 5 soat 42 daq |
| 1 (COM5) | 11:10:29 | plata qayta yonganda (11:12:56) | 2 daq 27 s |
| 2 (COM3) | 00:33:39, 01:03:11 | 10 s ichida o'zi | javob > 2,5 s kechikdi |

**Isbot (1-kol, 02:09 → 02:49), faqat hisoblagichlardan:**
1. `ok` 9631 → 9900 (+269). Bu 25 freym (uzishdan oldin), har ~10 s dagi HELLO urinishlari (~240 ta) va ulanish freymlari. Ya'ni PC yuborgan hamma narsa plataga yetgan, `bad` 0.
2. `txDropped` 0 → 12 042 bayt. Bu **aniq 223 × 54 B**. HELLO javobi = 6 (freym) + 1 (natija) + 16 (snapshot) + 31 (info) = 54 B. Demak plata har HELLO'ga javob bergan, lekin 1 KB chiqish navbati to'la bo'lgani uchun javoblar tashlangan.
3. `toHost` bor-yo'g'i +343 B. Hisoblagichlar nolga tushmagan, ya'ni plata qayta yonmagan.
4. 02:09 va 02:16 atrofida `EventLoop stalled` qatori yo'q, ya'ni dastur qotmagan.

**Firmware'da qayerda tiqiladi:** plata keyingi USB paketni faqat oldingisi olib ketilgandan keyin yuboradi: `TxState != 0` → `return false`.
Joylari: hybrid `boards/f4|f103/Src/usbd_cdc_if.c:94|93`, К ПК `boards/f4/Src/usbd_cdc_if.c:164`, `boards/f103/Src/usbd_cdc_if.c:163`.
Bitta paket olib ketilmasa, hammasi to'xtaydi. Vaqt chegarasi hech qayerda yo'q.
`hl_service` navbatni faqat USB «sozlanmagan» bo'lsa tozalaydi (`host_link.c:124`).
Qayta ulanishdagi belgi: `UZSG dongle VID/PID but no protocol HELLO (HELLO timeout after 2500ms)`. Port bor, lekin javob kelmaydi.

**07:58 va 11:12:** ikkala plata qayta yongan (`counters at attach: ok=4`). Hisoblagichlar faqat `session_init` da nolga tushadi (`session.c:857`, `main()` dan bir marta chaqiriladi).
Ikkala safar ham qayta yonish tiqilgan kolonkani ochgan. 07:58:49 dagi «COM port lost … Operation aborted» alerti shu qayta yonishning izi.
07:58:24 dagi 20 L sotuv undan oldin yozilgan.

**Alohida (dastur tomoni):**
- 03:35:28 va 03:36:24 da dastur 7,0 s va 9,1 s qotgan. 1-kolonka 03:35:48 dan 03:36:24 gacha uzilgan.
- 10:55 da quyish paytida dastur 2–3 s qotgan. Ikkala kolonka qayta ulangan, buyurtma tushib qolgan va sotuv «lost» bo'lib yozilgan: +20,27 L va +5,41 L.
- Uzilgan paytda pultdan quyilgan yoqilg'i keyin «lost» bo'lib yozilgan. Masalan 2-kolonka 08:05:44 da +118,35 L; 11:13 da +74,32 L va +27,03 L. Litr joyida, operator va to'lov yo'q.

**Ochiq savol:**
- Paketni kim olib ketmayapti: PC / hub / kabel tomonimi yoki platami (o'tkazib yuborilgan uzilish)? Hozirgi loglar buni ajratmaydi.
- 07:58 va 11:12 da platalarni odam qayta ulaganmi? Tasdiqlanmagan.
- Platalar quvvatni qayerdan oladi?

## 22. Dala, 1.0.55: Komakay 2026-11-16 — ikkala plata birga tiqildi, 630 L «lost» (fayl komakay.txt, foydalanuvchi yubordi 09:22)

Ikkala plata hybrid fw 0.15 (COM5 AZP0TMUQ3HHY F401, COM3 AZS0TM30U7HA F411). §21 dagi tiqilish takrorlandi, plata o'chmagan:

| Kolonka | Tiqildi | Ochildi | Davomi | Plata hisobi (ok / txDropped) | Isbot |
|---|---|---|---|---|---|
| 1 (COM5) | 00:18:28 | 08:13:23 | 7 s 55 d | ok +2856 (2850 ta HELLO), txDropped 0 → 152 766 B = **2829 × 54** | 18 javob ringga sig'adi + 2829 tashlangan = 2847 ≈ 2850 |
| 2 (COM3) | 05:22:32 | 08:14:18 | 2 s 52 d | ok +1037 (1031 ta HELLO), txDropped 0 → 54 702 B = **1013 × 54** | 18 + 1013 = 1031 = urinishlar soni |

Ochilish payti ikkalasida ham plata «pult 1500 ms jim» (LOG 41, ERROR) dedi: 1-kol 08:13:03, 2-kol 08:14:13 — ya'ni ochilish pult/kolonka tomonidagi hodisa bilan bir vaqtda (kim nima qilgani tasdiqlanmagan; IDC shinasi kolonka DGND dan izolyatsiya qilinmagan). 08:23:14 monoblok qayta yoqilgan (Nest start, ikkala plata ok=4). 09:00:33 2-kol porti USB darajasida yo'qolib 3 s da qaytdi, plata o'chmagan (ok=2496 davom etgan) — quyish paytida; qayta ulanish reconcile'i 0,22 L ni «lost» qilib yozdi, 15 ms keyin trk sotuv DUPLICATE deb bosildi (§ 11-12 17:35 bilan bir xil poyga).

Teardown'dan 3 s keyingi qayta ochish ikkalasida «Opening COMx: Access denied» (eski handle hali yopilmagan); keyingi urinishlar sababi loglanmaydi (bir martalik `not connected`). HELLO lar plataga yetgan (ok o'sgan) — PC tomoni ishlagan.

Bugungi «lost» yozuvlar: 486,71 L (1-kol, 8 soat pult quyishlari), 44,6 L (2-kol, 01:53 dastur 2–4 s qotishi → re-attach), 77,3 L (2-kol, 05:22–08:14), 10 + 10 L (restart oynasi), 0,17 + 0,76 + 0,22 L — jami ≈ 630 L operator/to'lovsiz. Dastur qotishi bugun 7 marta, eng uzuni 3,9 s (tick SQL UPDATE).

Telegram: «+2 marta takrorlandi» = bulut kaliti stansiya+kontekst, 5 daqiqa; 08:14:13 (#41) va 08:14:15 (LOST sabab 2 → «COM port lost (port closed)» deb noto'g'ri yozilgan) shu songa kirgan. «AnyDesk: {}» — stansiya id ni topgan (08:23:14 «AnyDesk id 1269402859»), kod (edge, bulut, HEAD 0a7e4af = origin/master) «{}» chiqarmaydi — sabab aniqlanmagan.

## §23. 2026-11-16 bench: tiqilish QAYTA CHIQDI, dasturiy USB reset TIKLADI (hybrid AZP0TMW2IIB2 fw 0.16, COM46, TRK ulangan)

Faktlar (bench edge logi `C:\ProgramData\AZS ERP\logs\combined-2026-11-16.log` + scratchpad skriptlar):

| Vaqt | Hodisa | Dalil |
|---|---|---|
| 11:05–11:33 | Q1 hammer: GET_STATS har 100 ms, 15 365 so'rov, 0 timeout, txDropped +0; jarayon TaskStop bilan **to'satdan o'ldirildi** | `hammer-hybrid.txt` |
| 13:29:40 | bench edge ilovasi (Eco build, 1.0.55 kodi) ishga tushdi, COM46 avto-topildi, ATTACH ok; hisoblagichlar DAVOM ETGAN: ok=17548, autoDetach=1 → o'ldirish plataga ta'sir qilmagan | `counters at attach` |
| 13:29:40 → 13:56 | smena modali ochiq qolgan → eski 5 s `reconcile-preview` → har 5,4 s READ_COUNTERS (0x1b = pultda «902» + «Сброс»); **293 ×** «snapshotLifetimeCounters column 1: 2s timeout» — plata javob bergan, lekin 2 s dan sekin | log |
| 13:55:42 | bitta 0x1b umuman javobsiz → 13:56:07 «dongle request 0x1b timed out after 25000 ms; declaring link lost»; 13:56:10 qayta ochish «Access denied» (eski handle), keyin har 10 s ochiladi, HELLO javobsiz (bir martalik `not connected`) | log |
| 14:30 | Eco backend to'xtatildi (taskkill) | — |
| 14:35:54 | dev backend COM46 ni ochdi: «UZSG dongle VID/PID but no protocol HELLO (HELLO timeout after 2500ms)»; har 10 s qayta — javob yo'q | `bench-modal/backend.out` |
| 14:37:46–59 | bo'sh portda `lab-hello.cjs`: yangi HELLO **3/3 timeout** (2500 ms) — Komakay imzosi | exit 3 |
| 14:41 | **`pnputil /restart-device "USB\VID_0483&PID_5740\AZP0TMW2IIB2"`** (admin PowerShell; USB bus reset, quvvat uzilmadi) → «Device restarted successfully» | foydalanuvchi |
| 14:41:50 | yangi HELLO **3/3 javob** (46 / 6 / 3 ms) | exit 0 |
| 14:43:41 | `counters at attach`: **ok=19831, txDropped=10854, autoDetach=2** — MCU reboot BO'LMAGAN (ok 17548 dan davom), tashlangan baytlar ≈ 200 × 54 B HELLO javobi (halqa 1 KB to'lgach) | `lab-stats.cjs` |

Xulosa:
1. Tiqilish = platadan PC ga USB IN yo'li qotadi; PC → plata ishlaydi (ok o'sadi); MCU tirik. Komakay §21/§22 bilan bir xil arifmetika.
2. **USB bus reset (qurilmani qayta ishga tushirish) tiqilishni yechadi** — kabelni sug'urish shart emas, plata reboot bo'lmaydi, hisoblagichlar saqlanadi. Stansiyada dasturiy tiklash yo'li bor (admin huquqi kerak: oldindan ro'yxatdan o'tkazilgan vazifa yoki ko'tarilgan yordamchi).
3. Stimul: READ_COUNTERS (0x1b, pultning 902 ko'rinishi) trafigi — 26 daqiqa har 5 s. 28 daqiqa GET_STATS (har 100 ms, 1,16 MB) tiqmadi. Komakay 11-08 16:16 (col 2) va 11-09 00:29 (col 1) yo'qotishlari ham «0x1b 25 s timeout» bilan boshlangan.
4. Host nuqsoni (alohida): preview har 5 s yangi readCounters navbatga qo'yadi, snapshot 2 s da taslim bo'ladi, drayver so'rovi 25 s kutadi → navbat o'sadi (B1 «stacked snapshot reads»). 1.0.56 da preview 30 s qilindi.

E2 (`lab-902.cjs`: readCounters har 5 s, har daqiqa GET_STATS, link yo'qolsa yangi HELLO ×3), 14:56–15:06, foydalanuvchi to'xtatdi: 109 so'rov — 88 javob (har biri ≈0,4 s, 13:29–13:56 dagi > 2 s EMAS), 21 tasi pult quyishlari paytida rad (code 01/03/04; bir marta LOG 45 «kolonka xatosi 1»), txDropped +0, tiqilish yo'q; oxirida HELLO 67 ms. Demak oddiy 902 o'qish trafigi yetarli emas — haqiqiy tiqilishdagi «har o'qish > 2 s» sharti (pult ekrani? tabloda qolgan quyish?) qayta yaratilmadi.

Keyingi: o'sha > 2 s shartini topib E2 ni qaytarish; keyin firmware'da 902 ko'rinishi + USB TX kesishmasini tekshirish (`pa_read_counters` → `press('9')`/`press('r')`, `USB_CRITICAL_*`, `hl_service` TxState). Stansiya uchun dasturiy tiklash (`pnputil /restart-device`, admin) — alohida taklif.

## §24. Komakay 6 kunlik o'lchov (2026-11-11 00:49 → 11-16 19:50, 139 soat, edge 1.0.55) — «ikkala TRK birdan» da'vosi

Manba: `komakay-result2.txt` (repo ildizi) — stansiyada ishlatilgan `station-diag.ps1` (uzilishlar jadvali = «uzildi» qatoridan keyingi birinchi `counters at attach` gacha; USB daraxti; Windows quvvat hodisalari; quvvat rejimi). Skript bench'ning haqiqiy loglarida va javobi ma'lum sun'iy 4 ustunli logda tekshirilgan.

| O'lchov | 1-ustun (COM5) | 2-ustun (COM3) |
|---|---|---|
| Uzun uzilishlar (≥ 1 daqiqa) | 17 | 17 |
| Jami ulanmagan vaqt | 45 soat 43 daqiqa | 53 soat 00 daqiqa |
| Eng uzuni | 12 soat 42 daqiqa | 19 soat 29 daqiqa |

- 34 uzun uzilishning **31 tasi** «session check: 2 GET_STATS in a row unanswered» bilan boshlangan (tiqilish boshlanishi).
- **Ikkala ustun bir vaqtda ulanmagan: 28 soat 28 daqiqa.**
- **Bir soniyada birga boshlangan uzun uzilishlar: 3 ta** — 11-14 16:42:04 (0,0 s farq, 19 daqiqa), 11-15 01:16:10 (0,2 s, 7 soat 06 daqiqa), 11-15 18:28:02 / :06 (4,2 s, 8 daqiqa). Oldida dastur qotishi yozuvi yo'q (11-15 01:16 da umuman yo'q).
- Tugashi: 20 tasi plata qayta yoqilishi bilan (`ok=4` — kabel qayta ulangan yoki PC o'chib yongan), 10 tasi plata tirik holda (`txDropped > 0`, hisoblagich davom etgan), 4 tasi boshqa. 34 tadan 20 tasi ikkinchi ustun qaytgan paytga (≤ 15 s) to'g'ri keladi.
- **Bir platani qayta ulash ikkinchisining tiqilishini ham ochgan, uni qayta yoqmasdan — 4 marta:** 11-14 09:12 (1-ustun `ok=28188 txDropped=82998`, 2-ustun `ok=4`), 11-14 13:14 (2-ustun `ok=3084 txDropped=21438`), 11-15 08:23 (1-ustun `ok=14540 txDropped=137268`), 11-15 18:36 (1-ustun `ok=12709 txDropped=1944`, 2-ustun porti 12 s keyin yopilgan).
- Hech kim tegmagandek ochilganlar (reboot yo'q, ikkinchi ustunda harakat yo'q): 5 ta, masalan 11-12 02:09 → 02:49, 11-14 17:15 → 19:51, 11-16 15:14 → 16:39 (16:39:12 da ishlatilmaydigan 3-ustun platasi COM8 USB'da qayta paydo bo'lgan — qo'shni kabelga tegilgan).
- Windows: reja «Высокая производительность», USB selective suspend o'chiq (tarmoqda), uyqu yo'q, hub «tejash uchun o'chirish» = False, uyqu/kutish hodisalari yo'q → **quvvat tejash sabab emas.** 3 ta iflos qayta yoqilish (11-13 15:27:48, 11-13 22:06:54, 11-16 08:19:57) + 1 ta toza restart (11-15 18:38:47).
- Dastur qotishlari ≥ 2,5 s: 6 kunda 37 ta (eng uzuni 14 680 ms, 11-12 21:02:33, `UPDATE fuel_columns SET liveLiters…`); joyida qayta ATTACH 40 ta, shundan 16 juft ikkala ustunda birga. Bular qisqa (3 s) uzilishlar, tiqilish emas.
- USB daraxti (20:10): faqat 3- va 4-ustun platalari bor (COM8 AZP0TMUX8Y67, COM10 AZP0TMYJB032), ikkalasi Intel ichki hub `USB\VID_8087&PID_0024` ning 3- va 4-portida, EHCI `1C2D`. **1- va 2-ustun platalari skript paytida USB'da yo'q edi** (1-ustun 19:25:30 dan, 2-ustun 19:50:34 dan «no pump reply»; 19:48:00 da `COM11` da boshqa plata LOG 41 bergan) — ularning hub yo'li ko'rinmadi.

Xulosa (isbotlangan): operator haq — uzun uzilishlarning bir qismi ikkala ustunda bir soniyada boshlanadi va tiklash ikkalasini birga qaytaradi. Faraz (isbotlanmagan): bir soniyada ikki mustaqil plata tiqilishi va qo'shnini qayta ulash ikkinchisini ochishi umumiy bo'g'inni ko'rsatadi — PC ning USB yo'li (hub / kontroller) yoki umumiy elektr hodisasi. Ajratuvchi dalil: fw 0.19 ning LOG 53 uch so'zi (EPENA) va har hodisadan keyin platalarning «arrived» vaqti.

## §25. 2026-11-20 — «stm32 merge'ni qisman qaytarsak-chi?» savoli (kod o'qildi; stansiya dalili kutilmoqda)

Telegram (ecogaz / ECOGAZ-FERGANA): `column 2 (COM37): … session check: 2 GET_STATS in a row unanswered` va `SerialDongleLink: port error: Writing to COM port (WriteFileEx): Invalid handle`. Bu stansiyaning plata oilasi (К ПК / gibrid) yozuvlarda yo'q (cutover jurnali: 11-14 da edge 1.0.55).

| Fakt | Manba |
|---|---|
| Merge `b9f7831` (edge 1.0.48): 76 fayl, +6380 / −6539; 23 fayl o'chgan. Dastur ichidagi Iskra drayveri = 11 fayl, **4 071 qator** (actor 882, session 433, pump-state 190, counters 197, dose 70, wire 103, protocol/uzsg1.ts 273, dev-fallback 87, serial-driver 210, uzsg1-driver 1481, native codec 145) | `git diff f455c9e b9f7831`; `git show f455c9e:<fayl> \| wc -l` |
| **К ПК proshivkasi eski tilni saqlagan — TRANSPARENT:** birinchi bayti `0x01` bo'lgan freym TRK ga uzatiladi, javob bayt-ma-bayt qaytadi; plata shu rejimda yonadi; fw 0.03 importidan beri bor (0.04 va 0.05 da ham) | `common/dongle_session.c:472–503, 559`, `common/uz_bridge.c:332–342`, `git log -S MODE_TRANSPARENT` |
| **Gibrid ham saqlagan — «Iskra yuzi»:** `0x01` → `LANE_ISKRA`, plata o'zi TRK bo'lib javob beradi (ADR-0001, 1-qoida: bitta plata 1.x bilan ham, 2.x bilan ham ishlashi shart) | hybrid `common/session.c:792–804`, `common/iskra_face.c`, `docs/adr/0001-…` |
| Eski tilda seans yo'q: KEEPALIVE, «3 s jimlik → uzish», GET_STATS tekshiruvi, HELLO / ATTACH yo'q | `README.md` (К ПК), `PROTOCOL.md` §5 |
| USB «PC ga yuborish» yo'li ikkala tilda bitta (hostTx halqasi → `chip_usb_in`) → §21–§23 tiqilishi tilga bog'liq emasligi KUTILADI, isbotlanmagan (qo'zg'atuvchi noma'lum) | `common/uz_bridge.c:344–354` |
| **2-alert = 1-alert uzishining aks-sadosi:** `handleLost('protocol')` DETACH yozadi va shu tikda portni yopadi → yozuv yopilgan handle'ga tushadi → `port error` ERROR darajasida yoziladi | `dongle-pump-driver.ts:464–471`, `dongle-link.ts:94–97`; bench 11-16 13:56:07.857 «declaring link lost» → 13:56:07.882 «Invalid handle» (25 ms) |
| 1-alert (1.0.54+ qoidasi): 10 s oraliqli 2 ta tekshiruvning ikkalasiga 2,5 s ichida javob kelmagan | `PROBE_PERIOD_MS = 10 000`, `PROBE_MISSES_LOST = 2` |

Ochiq savollar: FERGANA platasi qaysi oila; uzilish sinfi (`ok` / `expected`, `toHost`, `txDropped`); Komakay fw 0.19 dan keyin `dongle log #53` kelganmi. Skript: scratchpad `station-link.ps1` = `station-diag.ps1` + «0) BOARDS» bo'limi + `session check|pump silent|consecutive poll` qatorlari. Bench PC da foydalanuvchi 11-20 17:41 da ishga tushirdi — 0)–6) bo'limlar to'g'ri chiqdi (0) BOARDS: COM46 AZP0TMW2IIB2 fw 0.16 / COM73 AZS0TNNVX4MI fw 0.19 / COM76 AZS0TO61UEC1 fw 0.04; 2) 11-16 13:56:07 0x1b uzilishi va 15:07:15 `txDropped=10854` qaytishi; 6) 13:56:07 «will retry» → «Invalid handle» juftligi). FERGANA da hali ishga tushirilmagan (stansiya band, keyinroq). Hech qanday fix kelishilmagan.

## §26. 2026-11-20 — «К ПК o'rniga MA112 (zavod) + gibrid hozirgidek» taklifi (kod o'qildi; qaror yo'q, savollar 1-raund ochiq)

| Fakt | Manba |
|---|---|
| Bugungi exe (1.0.56) MA112 ni qabul qilmaydi: port USB `0483:5740` bo'lmasa factory «is not a UZSG dongle» deb rad etadi, kolonka «not connected» | `pump/pump-driver.factory.ts:71–77` |
| Bus protokolsiz: faqat `IPumpDriver` bilan gaplashadi; dongle'ga xos joylari ixtiyoriy (`info?`, `instanceof DonglePumpDriver` — faqat proshivka yangilash) | `serial/columns-bus.service.ts:1697, 2250, 2575–2598` |
| Qaytadigan drayver = 1.0.47 kodi (`f455c9e`): 10 fayl, **2 590 qator** (actor 882, session 433, pump-state 190, counters 197, dose 70, wire 103, protocol 273, dev-fallback 87, serial-driver 210, native kodek 145). §25 dagi 4 071 ning 1 481 qatori = `serial/uzsg1-driver.ts`, uni hech narsa import qilmagan | `git show f455c9e:<fayl> \| wc -l`; `git grep "uzsg1-driver'" f455c9e` → bo'sh |
| O'sha actor `IPumpDriver` ni amalga oshirgan; bugungi interfeysga yetishmaydigani: 5 getter (`buttonModeSupported`, `operatorDose`, `sumDoseSupported`, `shiftCounterSupported`, `fwUpdateSupported`), 2 metod (`previewLoadAmount`, `resetShiftCounter`), 3 metodda ixtiyoriy parametr; turlar `pump-events.ts` ga ko'chgan | `git diff f455c9e HEAD -- pump/pump-driver.interface.ts pump/pump-events.ts` (+41/−7, +102/−7) |
| Eski drayverning «jimlik» qoidasi: bo'sh turganda 6 ta, quyish paytida 20 ta ketma-ket javobsiz so'rov → «pump silent» → lost | `f455c9e:pump/uzsg1/uzsg1-actor.ts:278–296` |
| Eski exe'da protokol native kodekda edi (`build:exe` TS-zaxirani o'chirardi; pkg ichida native majburiy) | `f455c9e:protocol/uzsg1.ts:24–73`, `f455c9e:package.json:16` |
| MA112: USB `0E6A:0122`, serial raqami yo'q → COM raqami USB uyasiga bog'liq (09-25 bench yozuvi; bugun qayta o'lchanmagan) | xotira `com-port-identity-902-swap` |

**1-raund qarorlari (foydalanuvchi, 11-20):** har bir К ПК stansiyaga boriladi — STM32 plata olinadi, MA112 qo'yiladi, dastur o'sha yerda yangilanadi («oddiy sim» rejimi kerak emas); protokol exe'ga qaytadi (1.0.47 dagi native kodek himoyasi bilan); К ПК liniyasi muzlatiladi; borguncha К ПК stansiya operatorlari yangilamaydi (gibrid mustasno); bench TRK hozir MA112 ga ulangan; implementatsiyadan KEYIN kolonkalar almashib ketishiga qarshi himoya (faqat MA112).

| Fakt (tashrif uchun) | Manba |
|---|---|
| Eski exe + MA112 = kolonka o'chiq → stansiyada AVVAL yangilash, KEYIN platani almashtirish | `pump/pump-driver.factory.ts:71–77` |
| Dastur yangi portni faqat sozlangan port yo'qolganda va AYNAN BITTA bo'sh `COMn` bo'lganda o'zi oladi (VID/PID filtri yo'q); 0 yoki 2+ bo'lsa taxmin qilmaydi | `serial/columns-bus.service.ts:2094–2127` |

**ECOGAZ-FERGANA = К ПК** (foydalanuvchi so'zi, 11-20; §25 dagi «plata oilasi noma'lum» ochiq savoli yopildi). Uzilish sinfi hali o'qilmagan.

**2-raund qarorlari (foydalanuvchi «okay», 11-20):** yangi exe К ПК (A5) ni oxirgi almashtirishgacha hozirgidek taniydi; drayver USB id bo'yicha avtomatik tanlanadi, sozlama / `.env` kaliti yo'q (`0483:5740` → faqat dongle drayveri, eski tilga o'zi o'tmaydi; boshqa har qanday COM → Iskra drayveri); dongle/gibrid fayllari bu relizda bayt-ma-bayt o'zgarmaydi («Invalid handle» shovqini keyin alohida); bench qabul ro'yxati kelishildi (MA112 real TRK: ulanish, ERP litr + so'm, pult, to'xtatish/davom, Sbros → sotuv + 902, narx, tugma rejimi, smena, avto-Sbros, RJ11 / USB qayta ulash; gibrid — shu qisqa sinov; К ПК — ulanish + bitta quyish); kod yangi branch'da.

**3-raund qarorlari (11-20):** tashriflar ikkala ish (MA112 qo'llovi + almashib ketish himoyasi) tayyor bo'lgandan keyin, har stansiyaga bir marta; MA112 yetarli.

| Fakt (almashib ketish himoyasi uchun) | Manba |
|---|---|
| Qayta ulanishda 902 PASTROQ chiqsa — faqat log ogohlantirishi, baseline yangi qiymatga suriladi | `serial/columns-bus.service.ts:3211–3217` |
| 902 YUQORIROQ chiqsa: farq ≤ 1000 L — o'zi «lost» sotuv qilib yozadi; > 1000 L — yozmaydi, smena yopilishidagi «Farq» ga qoldiradi | `:306` (`GAP_SANITY_CAP_L = 1000`), `:3229–3260` |
| `checkDeviceIntegrity` (902 ≥ 1,5 L pasaysa `counter_drop` jurnali) quyishni TO'SMAYDI va qayta ulanishda chaqirilmaydi (faqat quyish tugaganda va hisoblagich so'rovida) | `:511, :518–609, :1387, :3005, :3074` |
| TRK'da serial raqam buyrug'i yo'q; freymda TRK manzili bor (standart «01») | `../azs-erp-firmware/reference-ts/docs/UZSG1-PROTOCOL-FULL.md:22, 276` |

Taklif (kelishilmagan): G1 «902 = nasos pasporti» (faqat MA112), G2 har bir TRK ga alohida manzil (TRK'da manzil o'zgartirilishi tekshirilmagan — foydalanuvchidan so'raldi).

**Yakuniy qamrov (foydalanuvchi, 11-20):** 902 himoyasi KEYINGA qoldirildi; G2 olib tashlandi (manzil UI da 1 qilib qotirilgan — `frontend/src/pages/Columns.tsx:278`). Hozir faqat 1-ish — MA112 qo'llovi. Tashrifda himoya bo'lmaydi: kolonkalar bittalab almashtiriladi, har birining 902 si ko'z bilan tekshiriladi. Build fakti: native kodek `backend/package.json` (`build:native`), `pkg.json`, `desktop/build.ps1` (2/5-qadam) va ildiz `package.json` (`build:exe`) orqali ulangan edi (4 fayl, `f455c9e` dan beri +16/−20); bu kompyuterda MSVC BuildTools 14.44.35207 bor. Kod yozilmagan — aniq «ha» kutilmoqda.

**Qamrov yana o'zgardi (foydalanuvchi, 11-20, oxirgi so'z):** to'liq himoya shu relizning o'zida qilinadi («bir yo'la to'liq variant»). **Yangi fakt (foydalanuvchi so'zi):** ba'zi stansiyalar 902 ni ATAYLAB orqaga qaytaradi (necha litr — noma'lum). Demak «902 orqaga ketdi» = boshqa nasos YOKI yangi miyya YOKI ataylab qaytarish; yuqoridagi «aniq boshqa nasos» degan gap bu park uchun noto'g'ri. Taklif (kelishilmagan): «almashgan» deb faqat JUFT dalil bilan aytish (bu port qo'shni pasportiga mos VA qo'shni port biznikiga mos); barcha qo'shnilar o'zini tasdiqlagan holda pasayish = qaytarish / yangi miyya → bugungidek (`counter_drop` jurnali, yopilmaydi); qo'shni o'chiq bo'lsa — «shubhali». Qaytarish siyosati so'raldi.

## §27. 2026-11-20 kechqurun — 1-ish (MA112 qo'llovi) yozildi; branch `ma112`, commit yo'q

Foydalanuvchi: «q17 okay. ha, ma112 branch och» → qaytarish siyosati = bugungidek (faqat jurnal); `git switch -c ma112` (`master` `2b622f6` dan).

| Nima qilindi | Tekshiruv |
|---|---|
| `f455c9e` (1.0.47) dan 17 fayl aynan qaytdi: `backend/native/uzsg1/*` (3), `protocol/uzsg1.ts`, `uzsg1-dev-fallback.ts`, `pump/uzsg1/*` (6), `serial/serial-driver.ts`, 5 test | `git rev-parse f455c9e:<fayl>` = `git hash-object <fayl>` — 17/17 teng |
| Virtual nasos `backend/test/simulator-serial-driver.ts` ga ko'chdi (faqat test uchun, exe'ga kirmaydi); testlarda faqat import yo'llari o'zgardi | eski faylga nisbatan 1–2 qator |
| Actor: 5 getter (`buttonModeSupported` = true, qolganlari yo'q / false) + `previewLoadAmount` + `resetShiftCounter` (simulyator bilan bir xil javoblar) | `tsc --noEmit` toza |
| Factory: plata VID/PID → faqat `DonglePumpDriver` (HELLO yo'q → xato, eski tilga o'tmaydi); OS ro'yxatidagi boshqa port → `Uzsg1PumpActor` (kech import); ro'yxatda yo'q port → «is not in the OS port list» | `pump-sim-smoke` 50 ta (shu jumladan «silent board → fail closed, no fallback») |
| Build: `backend/package.json` (`build:native` + asset), `pkg.json` (asset), ildiz `package.json` — `build:exe` endi `build:native` ni O'ZI ishga tushiradi va TS-zaxirani o'chiradi | `npm run build:exe` exit 0, exe 132 337 884 B; `dist/…/protocol` da faqat `uzsg1.js` |
| `pump/dongle/**`, `pump/sim/**`, `firmware/**`, interfeys, `pump-events.ts`, `frontend/**` | `git diff HEAD --stat` — bo'sh; busda faqat 2 ta izoh |
| Testlar: pump-v2-smoke, button-mode, chaos (TS va native kodekda), native-parity 32/32, dongle-frame / v13 / fwup 41 / session-watchdog, resolve-port 15, counter-trust, auto-sbros, sales902 | hammasi o'tdi |
| Exe boot (alohida papka, port 3999): `GET /` → 200, `/api/auth/me` → 401, shifrlangan DB + `.salt` | 20:30:41 |
| **Real TRK, MA112 (bench):** COM10, USB `0E6A:0122`, «serial» o'rnida `5&395E5249&0&8` (uya manzili). `dist` orqali (Node 22.14): ulanish 69 ms, kod 05, 902 = 66,16 L, 901 = 40,15 L, count 1600, tugma rejimi enable. **Exe orqali** (`POST /api/columns/test-connection`): `responded:true, code 05, lifetimeLiters 66.16` | 20:30:58 va 20:31:33; faqat o'qish buyruqlari |

**21:10 — qoida toraytirildi (foydalanuvchi: «Ha, cheklaymiz»):** eski drayver FAQAT MA112 USB identifikatoriga ulanadi (`PLAIN_ADAPTER_USB_IDS = 0e6a:0122`); plata ham, MA112 ham bo'lmagan qurilma → «is neither a UZSG board nor an MA112 adapter», unga hech narsa yozilmaydi (sabab: aks holda porti yo'qolgan kolonka boshqa bitta bo'sh COM qurilmaga har sweep'da Test freymi yuborardi). `pump-sim-smoke` 51 ta o'tdi, `tsc` toza; yakuniy kod bilan real TRK da qayta sinov 21:15:22 — ulanish 69 ms (TRK kod 01 da edi → hisoblagich o'qilmadi, bu to'g'ri: 902 faqat toza bo'sh holatda o'qiladi). `backend/dist-exe` dagi exe shu o'zgarishdan OLDIN yig'ilgan.

| MA112 haqida Windows nimani beradi (bench, `SerialPort.list()`) | Qiymat |
|---|---|
| `vendorId` : `productId` | `0E6A` : `0122` — «bu MA112» |
| `serialNumber` | `5&395E5249&0&8` — Windows bergan uya manzili (pnpId ning oxiri), qurilma seriali EMAS |
| `locationId` | `Port_#0008.Hub_#0002` — USB uyasi (shu uyada К ПК plata o'z seriali `AZS0TO61UEC1` ni ko'rsatgan edi) |
| `manufacturer` / `friendlyName` | `Microsoft` / `USB Serial Device (COM10)` |

**Code review (agentsiz, 21:20–21:30) va tuzatishlar (foydalanuvchi: «okay tavsiya bo'yicha»):**

| # | Topilma | Tuzatish |
|---|---|---|
| M1 | К ПК → MA112 almashtirilganda `fuel_columns.dongleSerial/dongleFirmware` eski platadan qolib ketadi (bus faqat plata bo'lganda yozadi, hech qachon o'chirmaydi; `Columns.tsx:530–532` ko'rsatadi) | `columns-bus.service.ts` open() dan keyin `else` shoxi: `info` yo'q → ikkala maydon `null`. Plata yo'li (`if (dinfo)`) o'zgarmadi; simulyator kolonkada bitta zararsiz UPDATE |
| M2 | `node-addon-api` (kodek kompilyatsiyasi uchun) hech qaysi package.json da yo'q edi — `argon2` orqali tasodifan kelgan; 1.0.47 da ham shunday | `backend/package.json` devDependencies `"node-addon-api": "^8.7.0"` + lockfile 1 qator (`npm install --package-lock-only`; oddiy `npm install --workspace` npm 11.20 / Node 26 da arborist `diff.js:76` xatosi bilan yiqildi, node_modules ga tegilmadi, o'rnatilgan 8.7.0 o'sha-o'sha) |
| Eslatmalar | COM1 (USB bo'lmagan port) endi rad etiladi (qaror bo'yicha); eski drayver info/warn loglari stansiyada yoqilgan (NODE_ENV yo'q — 1.0.48 dan oldin ham shunday); takror turlar (`CountersResult`, `LiveState`, `ButtonMode`) bir xil; `backend/package.json` `pkg.assets` bloki ishlatilmaydi (ildiz `pkg.json` ishlaydi) | tegilmadi |

Tekshiruv: `tsc` toza, `pump-sim-smoke` 51/51.

**Bench (foydalanuvchi, Node 22 da `yarn dev`, 22:36–22:42):** `yarn dev` avval Node 26 da ketgan — 22:21–22:31 oralig'ida 55 ta «unsolicited frame discarded», 27 «pump silent», 18 uzilish (2026-10-28 dagi Node 26 serialport belgisi); Node 22 ga o'tgach 0. Narx: Sozlamalar sahifasida 8000 saqlandi (PATCH — nasosga yuborilmaydi) → dashboard «Narx sozlamalardan farq qiladi» oynasi (nasos 7700) → 22:42:14 `setPriceAll` → `set price COM10: echo=8000 code=05 OK` (62 ms) — MA112 orqali birinchi YOZISH buyrug'i o'tdi.

**Qo'shimcha UI ishi (foydalanuvchi so'rovi, 11-20 ~23:00, `ma112` branch'ida):** `frontend/src/components/FillingOrderModal.tsx` — ↑/↓ focus Litr/Summa/To'liq quyish zanjiridan tashqarida bo'lsa (preset tugmasi, bo'sh joy) joriy rejim inputiga qaytaradi (o'chiq bo'lsa → To'liq quyish); input/textarea/select/combobox/yozuv maydonida tegmaydi; faqat buyurtma ko'rinishida. `kbdRef` ga `mode` qo'shildi. Preset tugmasi bosilganda focus qaytarish — RAD ETILDI (Q5 «yo'q»). `tsc` toza.

**TRK klaviaturasidagi doza dashboard'da (foydalanuvchi so'rovi «hybrid da bor», 11-20 ~23:20; A varianti — 1.0.57 dan oldin):** eski FSM kod 01 ni `pultArming` deb tanir, lekin freymdagi Volume (= terilgan doza, ml) tashlanardi. O'zgarish: `pump-state.ts` `pultArming` holatiga `doseMl`; `uzsg1-session.ts` 178 (saqlaydi) va 215 (qayta terilsa yangilaydi); `uzsg1-actor.ts` `operatorDose` getter (`{state:'entry', unit:'liters', value}`) + `emitOperatorDoseIfChanged()` (tick bilan bir kadensiyada `operatorDose` eventi) — bus/UI o'zgarmadi (gibrid yo'li: bus 1221 → realtime `operator-dose`, `listDoseFeatures` → `pultDose`, Dashboard ko'k badge). Cheklov: faqat terib BO'LINGAN doza (kod 01); terilayotgan raqamlar simda narx maydonida keladi — ko'rsatilmaydi; faqat litr. `pump-v2-smoke` +2 tekshiruv (61 L saqlanadi, 5 L ga qayta terish). `tsc` toza, smoke/button/chaos o'tdi. Benchda isbot kutilmoqda: TRK'da N L terish → dashboard «N.00 L».

**Doza — bench natijasi va KEYINGA QOLDIRILDI (23:26–23:30):** MA112 orqali TRK'da 4 L terilganda freym `01 "03" '4' 02 "000400" "000000" 51 10 "01" 03 72` — doza **Price maydonida santilitrda** (`000400` = 4,00 L), Volume `000000`; 23:27:28 da `006700` ham ko'rindi (nima terilgani aniqlanmadi). Men Volume maydonidan kutgandim → badge chiqmadi. Litr/summa bir maydonda kelishi mumkin — foydalanuvchi «boshqa safar» dedi, kod to'liq OLIB TASHLANDI: `pump-state.ts`, `uzsg1-session.ts` yana `f455c9e` bilan bayt-ma-bayt; actor'da `operatorDose` yana `null`, diagnostika qatorlari yo'q; smoke test eski holatda. Bu TRK'da (adres «03») dastur tomondan tozalash bo'lmagan — foydalanuvchining «tezda clear bo'lib ketti» savoli ochiq qoldi.

**1.0.57 (vaqtinchalik, lokal):** `tauri.conf.json` version 1.0.56 → 1.0.57 (commit yo'q). `desktop/build.ps1` ni men ishga tushira olmadim (PowerShell skript siyosati; bypass menga rad etiladi) — foydalanuvchi o'zi ishga tushiradi: `cd desktop; powershell -executionpolicy bypass -file .\build.ps1`. `release-edge.ps1` ishlatilmaydi — u `desktop/releases` ni o'zgartiradi va `git add` qiladi.

Qo'shni topilma (bizniki emas, tuzatilmadi): `backend/test/lost-retry-smoke.ts` `master` HEAD da ham yiqiladi — soxta busda `pendingReconcile` `Set`, haqiqiy busda `Map` (`.get` yo'q).

Ochiq: foydalanuvchining bench qabul ro'yxati (quyish, pult, to'xtatish/davom, Sbros → sotuv, narx, tugma rejimi, smena, avto-Sbros, RJ11 / USB qayta ulash; keyin gibrid va К ПК qisqa sinovi); so'ng 902 himoyasi (avval aniq o'zgarishlar ro'yxati + ikkinchi «ha»).
