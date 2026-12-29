# Reja: plata bilan ulanish barqarorligi — 1-bosqich (2026-11-10)

> Holat (2026-11-11 11:45): **kod yozildi (commit yo'q), testlar yashil, К ПК da stend labi o'tdi** — §10. Commit / push / release — faqat foydalanuvchi buyrug'i bilan.
> To'liq dalillar va o'lchovlar: [INVESTIGATION-2026-11-10-DONGLE-LINK-FROM-ZERO.md](INVESTIGATION-2026-11-10-DONGLE-LINK-FROM-ZERO.md).
> Qoida: har bir o'zgarish ikkala plata oilasi uchun tekshiriladi — hybrid (pult bilan) va К ПК (fw 0.04 / 0.05, pultsiz).

## 1. Maqsad va doira

**Maqsad:** ish paytida plata bilan aloqa uzilib-ulanmasin. Faqat ulanish barqarorligi.

| Doirada | Doiradan tashqarida (bu bosqichda tegilmaydi) |
|---|---|
| Sog'lom ulanishni host o'zi uzmasligi | Sotuv yozish mantig'i (to'lov, mijoz, operator, sabab) |
| Plata seansni tashlasa — portni yopmasdan 0.1 s da qayta ulanish | Buyurtmani uzilishdan keyin saqlab qolish («3-qoida») |
| Qotish o'lchagichi (faqat log) | Proshivka (К ПК va hybrid) |
| | USB jismonan uzilishi (kabel/ulagich) |

## 2. Muammo qisqacha

1.0.48 dan protokol plataga ko'chdi. O'rtada **seans** paydo bo'ldi: host 3 soniya jim qolsa, plata seansni tashlaydi.
Dastur bitta oqimda ishlaydi va ba'zan 1–7 s qotadi.

```
dastur qotadi
   ├─ 2.5–3.0 s → plata sog'lom, lekin host «javob yo'q» deb o'zi uzadi   (1.0.53 dagi tekshiruv)
   └─ > 3.0 s   → plata seansni tashlaydi → host hamma narsani buzib, 3–4 s da qayta quradi
```

## 3. Isbotlangan faktlar

| # | Fakt | Qayerda isbotlangan |
|---|---|---|
| 1 | Ikkala plata host jimligiga bir xil javob beradi: 2.9 s — tirik, 3.1 s — seans tashlanadi | stend: hybrid `AZP0TMW2IIB2` fw 0.16, К ПК `AZS0TO61UEC1` fw 0.04 |
| 2 | Plata javobi 1.5–1.7 ms; 1343 so'rovda eng sekini 33 ms | stend, hybrid |
| 3 | Qotish port hodisasi ichida 2.6 s bo'lsa — host 5/5 marta sog'lom ulanishni uzadi; plata seansni tashlamagan | stend, ikkala plata (5/5 va 5/5) |
| 4 | Asaka (4 × К ПК, 1.0.53), 2.5 kun: 50 ta soxta uzilish, 10 ta haqiqiy | `asaka-result.txt` |
| 5 | Komakay (hybrid fw 0.15, 1.0.53), 2.5 kun: 32 ta `0x05 timed out` uzilishi, plata o'zi tashlagani 0 ta | `komakay-result.txt` |
| 6 | Jalaquduq (hybrid, 1.0.52): 17 ta USB uzilishi — bo'sh ulagich (foydalanuvchi tasdiqladi) | `jalaquduq-result.txt` |
| 7 | Seans tashlangach, **o'sha ochiq portda** qayta ATTACH: hybrid 62 / 107 / 69 ms, К ПК 57 / 58 / 59 ms | stend, 3/3 va 3/3 |
| 8 | Quyish ketayotganda ham ishlaydi (К ПК, havo): 59 ms, kolonka qotish paytida quyishda davom etdi (1.51 → 2.02 L), litr uzluksiz 3.82 L gacha | stend, 21:54 |
| 9 | O'sha portda ATTACH kodi drayverda allaqachon bor: `fwReattach()` (`dongle-pump-driver.ts:517-529`) | kod |
| 10 | Istalgan so'rov javobsiz qolsa ulanish uziladi (`request()` 695-711); 1.0.53 har kolonkaga har 10 s da tekshiruv qo'shgan | kod |
| 11 | Disk, Defender, «sekin baza yozuvi», apparat-ID o'qish — qotish sababi emas | asaka: 3 xil disk sinovi; komakay; kod |

Rad etilgan yo'llar: alohida oqim (`worker_threads`) — serialport 12.0 va 13.0 da Node o'ladi; alohida jarayon — ishlaydi
(exe ichida ham), lekin katta ish, zaxirada; proshivka — К ПК da masofadan yangilash yo'q; tick yozuvini olib tashlash —
sababligi isbotlanmadi.

## 4. Yechim: uchta o'zgarish + o'lchagich

### A. Kechikkan javob ≠ o'lik ulanish
`dongle-pump-driver.ts` `rawRequest()`: muddat taymeri ishlaganda darhol rad etilmaydi — buferda turgan javobni o'qish
uchun qisqa muhlat beriladi. Hamma so'rov turlariga tegishli. Haqiqatan o'lik ulanish muhlat qadar kechroq aniqlanadi.

### B. Tekshiruv so'rovi javobsiz qolsa uzmaslik
`probeSession()`: bitta javobsiz GET_STATS — uzish uchun sabab emas. Uzish faqat ketma-ket 2 marta javobsiz qolganda.
Boshqa so'rovlar (operator buyruqlari) uchun qoida o'zgarmaydi.

### C. «Port ochiq qoladi»: seans tashlansa — o'sha portda qayta ATTACH
Plata «seans yo'q» desa (`ERR_NOT_ATTACHED`) yoki uning `autoDetach` hisoblagichi oshgan bo'lsa:
port yopilmaydi, drayver obyekti qoladi, darhol ATTACH yuboriladi (mavjud `fwReattach` naqshi).
ATTACH o'tmasa — bugungi to'liq uzish (zaxira yo'l). So'rov bergan joyga qaytadigan xato matni o'zgarmaydi.

```
BUGUN                                   KEYIN
port yopiladi                           port ochiq
3 s kutish                              darhol ATTACH (≈60–110 ms)
portlar qayta sanaladi                  —
yangi drayver                           o'sha drayver
```

### D. Bus: qayta ulanishdan keyin bugungi holatni saqlash
`columns-bus.service.ts`: drayverdan yangi hodisa kelganda bugun `'lost'` + qayta ochish beradigan **aynan o'sha holat**
hosil qilinadi: 902 solishtiruvi yoqiladi (`pendingReconcile`), 901 keshi tozalanadi, buyurtma maydonlari yangi yozuvdagi
qiymatlarga qaytadi, narx qayta yuboriladi, dashboardga bugungi ikki hodisa (uzildi → ulandi) ketma-ket boradi.
Ma'nosi: **bugungi qayta ulanishning o'zi, faqat 3–4 s o'rniga 0.1 s da.** Sotuv yozish o'zgarmaydi.

### E. Qotish o'lchagichi (faqat log)
Asosiy oqim ≥ 1 s kechiksa, logga `warn`: necha ms qotgani va oxirgi ishlar (oxirgi SQL — `SlowQueryLogger` orqali,
oxirgi HTTP so'rov, sync bosqichlari). Hech narsani o'zgartirmaydi, Telegramga ketmaydi.

## 5. `handleLost` chaqiruv joylari — ta'sir jadvali

| Qator | Sabab | Keyin |
|---|---|---|
| 348 | port yopildi (USB) | o'zgarmaydi |
| 502, 526 | proshivka yangilash | o'zgarmaydi |
| 580 | keepalive yozilmadi | o'zgarmaydi |
| 643 | tekshiruv: autoDetach oshgan | **C** |
| 704 | so'rovga `ERR_NOT_ATTACHED` | **C** |
| 708 | so'rov javobsiz | tekshiruv uchun **B**; qolganlari faqat **A** |
| 721 | buzuq freym | o'zgarmaydi |
| 759 | plata «kolonka jim» dedi | o'zgarmaydi |

## 6. Qadamlar va tekshiruv

| # | Qadam | Tekshiruv |
|---|---|---|
| 1 | Qizil testlar (`backend/test/dongle-session-watchdog-smoke.ts`): javob buferda turganda muddat o'tsa — `lost` yo'q; 1 ta javobsiz tekshiruv — `lost` yo'q, 2 ta — `lost`; «seans yo'q» — `lost` yo'q, qurilma ATTACH ni ko'radi | hozirgi kodda yiqiladi |
| 2 | Drayver: A, B, C | yangi testlar yashil; eski 1, 2a, 2b va hybrid bandlari yangi qoidaga ko'chiriladi (ular hozir `lost` ni mahkamlaydi) |
| 3 | Bus: D | `lost-retry-smoke`, `auto-sbros-smoke`, `dongle-v13-smoke`, `dongle-fwup-smoke`, `pump-sim-smoke`, `resolve-port-smoke`, `counter-trust-smoke` yashil; `tsc --noEmit` toza |
| 4 | O'lchagich: E | stendda sun'iy qotishda log qatori chiqadi |
| 5 | Exe yig'ish, stendda ikkala plata (o'rnatilgan dastur + jarayonni muzlatish): 2.6 / 2.9 / 3.1 / 5 s, bo'sh holatda va havo bilan quyish paytida | soxta uzilish 0 ta; haqiqiy uzilishdan keyin ≤ 0.2 s da ulanadi; port yopilmaydi |
| 6 | Sinov stansiyalari: asaka (К ПК) va komakay (hybrid), 3 kun; keyin Qo'rg'ontepa (fw 0.05) | `station-all` bloki: `0x05 timed out` uzilishi 0 ta; `will retry` faqat USB uzilishida |

## 7. Bu bosqich nimani YOPMAYDI (halol)

| Holat | Nima bo'ladi |
|---|---|
| Dastur 1–7 s qotadi | raqamlar qotish tugaguncha to'xtaydi, keyin darhol davom etadi (uzilish va «ulanmagan» yo'q). Sababini o'lchagich ko'rsatadi — keyingi bosqich |
| Quyish paytida plata seansni tashlasa | plata buyurtmani unutadi → sotuv bugungidek «pult / karta» bo'lib yoziladi |
| Quyish aynan qotish ichida tugasa | plata «tugadi» xabarini yubormaydi → sotuv 902 orqali «yo'qolgan» qator bo'ladi (bugungidek) |
| Dozasiz «to'liq quyish» | seans tashlanganda plataning 200 L nazorati yo'qoladi (bugungidek) |
| USB jismonan uzilsa | bugungi to'liq qayta ulanish |

## 8. Yo'l-yo'lakay topilgan, bu bosqichga kirmaydigan narsalar

1. К ПК: quyish paytida qayta ulanganda plata narxni 0 deb qulflaydi → dashboardda shu quyish summasi 0 (sotuvga ta'sir qilmaydi).
2. Buyurtma faqat xotirada; uzilishda mijoz yo'qolsa qarz daftariga yozuv tushmaydi.
3. `openColumn`: mavjudlik tekshiruvi va yozuvni qo'yish orasida ikki `await`, uch chaqiruvchi — poyga ehtimoli.
4. Kod izohi «tick sekundiga bir marta» deydi, amalda 6 ta/s; har biri bazaga yoziladi.
5. Stend dasturi 15:12 da portni logsiz qo'yib yuborgan — sababi aniqlanmagan.

## 10. Bajarilgani (2026-11-11)

| Qadam | Natija |
|---|---|
| 1. Qizil testlar | `backend/test/dongle-session-watchdog-smoke.ts` qayta yozildi: hozirgi kodda 20 ta FAIL, o'zgarmas yo'llar (2c, 3, operator so'rovi) yashil |
| 2. Drayver A, B, C | `dongle-pump-driver.ts`: `TIMER_LATE_MS 10` / `TIMEOUT_GRACE_MS 200` (`rawRequest`), `PROBE_MISSES_LOST 2` (`probeSession`), `reattachInPlace()` (ATTACH o'sha portda; `reattached` hodisasi; rad etilsa — eski uzish); `handleLost` ning `'session'` sababi olib tashlandi. `pump-events.ts`: `reattached { reason }` |
| 3. Bus D | `columns-bus.service.ts`: `'lost'` dan keyin `'reattached'` ishlovchisi — `pendingReconcile`, `shiftCounters`, `fillSeq++`, buyurtma maydonlari yangi yozuv qiymatlariga, narx qayta yuboriladi, `warn` log. Dashboardga `disconnected` yuborilMAydi (lipillamasin; EVT CONNECTED `connected` ishlovchisini yuritadi). `lost-retry-smoke.ts` 5-bo'lim |
| 4. O'lchagich E | `common/diag/stall-recorder.ts` (8 ta iz + 250 ms yurak urishi; ≥ 1 s kechikishda `warn`: «event loop stalled ≈N ms; last: sql … / http …»); izlar `SlowQueryLogger.logQuery` va `HttpLoggerInterceptor` dan; `main.ts` da `isEdge` bo'lsa ishga tushadi |
| Tekshiruv | `tsc --noEmit` toza; 10 ta smoke yashil (watchdog «all green», lost-retry 18/18, fwup 41, sim 49, resolve-port 15/15, v13, auto-sbros, counter-trust, frame, sales902) |
| 5. Stend, К ПК `AZS0TO61UEC1` fw 0.04, yangi dist (11:44) | 2.6 s ×5 va 2.9 s so'rov yo'lda — **uzilish 0** (avval 5/5); 3.1 s ×3 va 5 s — plata seansni tashladi, drayver **o'sha portda 115 ms da** qayta uladi (4/4), port yopilmadi, `lost` 0 |
| 5b. Stend, К ПК, ERP dozasi 5 L turganda (oqimsiz) 3.1 s qotish | seans tashlandi → **170 ms da o'sha portda qayta ulandi**, `lost` yo'q; plata dozani «pult quyishi» deb ko'rdi (kutilgan, §7); Sbros toza, 902 o'zgarmadi |
| 5c. Stend, hybrid `AZP0TMW2IIB2` fw 0.16 (12:08–12:10), yangi dist | javob p50 1.8 / max 3.9 ms; 2.6 s ×5 va 2.9 s — **uzilish 0**; 3.1 s ×3 va 5 s — **o'sha portda qayta ulandi 4/4**, port ochiq, `lost` 0; ERP dozasi 5 L turganda 3.1 s — **86 ms** da qayta ulandi, plata dozani «pult quyishi» + operator dozasi 5 L deb ko'rdi (kutilgan), Sbros toza, 902 o'zgarmadi |
| Log darajasi | o'sha portda qayta ulanish — `warn` (Telegramga bormaydi, o'z-o'zidan tuzaladi); haqiqiy uzish — avvalgidek `error` |

| Yengil code review (12:13–12:20) | 3 kichik tuzatish: `reattachInPlace` ATTACH dan keyin `link`/`closing` ni qayta tekshiradi; o'lchagich oraliq (`lag–lag+250 ms`) yozadi; `TIMER_LATE_MS` izohi (Windows taymer kechikishi). Exe qayta yig'ildi 12:18 |
| 5d. **O'rnatilgan dastur** (exe 12:18, hybrid COM46, jarayon `NtSuspendProcess` bilan muzlatildi), 12:44–12:46 | T1 2.6 s, T2 2.9 s, T3 3.1 s, T4 5.0 s: har birida plata seansni tashladi (muzlatish keepalive siklining istalgan nuqtasida boshlanadi → jimlik 2.6+[0..1] s) va dastur **o'sha portda ~100 ms da qayta uladi**; T5 zanjir 2.0 s + 1.5 s + 2.5 s: faqat ogohlantirishlar, seans tirik. **`lost` / `will retry` / `timed out` — 0 ta; COM46 doim dastur qo'lida (tashqaridan ochish «Access denied»).** O'lchagich har safar yozdi: `event loop stalled 2568–2818 ms; last: sql SELECT "User"…`. T2 dan keyin 902 solishtiruvi ishladi: `+8.8 L recovered as 'lost'` — stend TRK ida dasturdan tashqari (lab) quyilgan litr, dizayn bo'yicha to'g'ri |

| 5e. **Asaka zanjiri** o'rnatilgan dasturda (12:47): 1.5 s qotish → keepalive kech → tekshiruv so'rovi yo'lga chiqadi → 30 ms dan keyin 2.6 s qotish (so'rov yo'lda), va 1.2 s + 40 ms + 2.7 s | faqat ogohlantirishlar; **`timed out` yo'q** (1.0.53 da bu aynan asakadagi 50 ta soxta uzilish edi), seans tirik, qayta ulanish ham kerak bo'lmadi. Bugungi logda `error` qatori 0 ta |

Ikkala plata oilasi uchun drayver darajasida va o'rnatilgan dasturda (hybrid) isbotlangan. Qolgan: asaka + komakay (release — foydalanuvchi buyrug'i bilan).

### 10.1. 1.0.55 — hisoblagich logi (2026-11-11, faqat log; sabab: Qo'rg'ontepa 15:05, INVESTIGATION §18–19)

| Qadam | Natija |
|---|---|
| Drayver | `readStatsCounters` (barcha u32) `readAutoDetach` o'rniga; `framesSent` (keepalive + so'rovlar), `framesSentAtStats` (oyna so'rovda yopiladi, keyingi freymlar ko'chadi); `noteStats` — `attach` da info qator, o'tkazib yuborishdan keyingi javobda `warn` taqqos qatori; `logLastStats` — 2 ta o'tkazishdan keyingi uzishdan oldin. Xatti-harakat o'zgarmadi |
| Test | `dongle-session-watchdog-smoke.ts`: qurilma freymlarni va baytlarni firmware sanagan joyda sanaydi (`framesIn`, `toHostBytes`), `loseStats` (platagacha yetmagan), `delayStatsMs`; B bo'limiga 3 tekshiruv, yangi C bo'lim (keepalive aralashuvi + ko'chirish). Hammasi yashil; tsc 0; v13 / fwup 41 / frame / lost-retry 18 yashil |
| Stend, К ПК 0.04 COM76 | yutilgan freym → `ok +7 (expected +8)`; tashlangan javob → `ok +8 (expected +8), toHost +142 bytes` — ikki tomon ajraladi |
| Stend, hybrid 0.16 COM46 (pult + TRK), 16:31 | 13 maydon o'qildi; yutilgan freym → `ok +7 (expected +8), toHost +75 bytes`; tashlangan javob → `ok +8 (expected +8), toHost +150 bytes` |
| Shu relizda (aloqaga tegishli emas) | Telegram xabarining oxirgi qatori `AnyDesk: 1 124 955 332` — `common/error-report/anydesk-id.ts` (ProgramData / APPDATA dagi `AnyDesk*` papkalaridan `system.conf` → `ad.anynet.id`, bir marta, faqat raqam; topilmasa qator yo'q), `edge-error-transport.ts` va `boot-report.ts` da (xabar 540 belgida kesiladi — cloud 600 ko'rsatadi); `main.ts` ishga tushganda `AnyDesk id …` / `not found` yozadi. Stendda: transport va boot-report smoke (ALL GREEN) xabarda qatorni ko'rsatdi |

## 9. Keyingi bosqich nomzodlari (qaror o'lchagich ma'lumotidan keyin)

Qotish sababini tuzatish · buyurtmani uzilishdan olib o'tish · К ПК da narx 0 xatosi · «to'liq quyish» uchun host nazorati.
