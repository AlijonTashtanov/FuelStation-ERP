# Dongle jim auto-detach: backend 3 s to'xtasa, kolonka restart'gacha "o'ladi"

> Voqea: **2026-11-08, asaka (DESKTOP-MLL09JE)**, edge 1.0.52, 4 ta К ПК dongle fw 0.04.
> Simptom: quyilish kartasi «quyilmoqda» da qotadi, Stop/Sbros «Column COM18 not connected» deydi,
> faqat «Chiqish» + qayta kirish tuzatadi. 1.0.47 → 1.0.50/51 dan boshlangan.
> Holat: **TASHXIS ISBOTLANGAN** (stansiya loglari + kod + protokol + bench takrorlash, 2026-11-08).
> **FAZA 1 (host) KOD YOZILDI va shu laptopda ikkala plata bilan ISBOTLANDI** (2026-11-08 11:17 hybrid, 11:19 К ПК, §4.3).
> Commit/release qilinmagan. Faza 2 (firmware 6 s) va faza 3 (stall sababi) — ixtiyoriy, keyin.

---

## 0. Ishonch darajasi - halol

| Da'vo | Daraja | Nima bilan isbotlangan |
|---|---|---|
| Backend 07:02:55–07:02:59 javob bermadi | **isbot** | perf log `http=FAIL(4003ms)`, azs-edge CPU 0.4 % |
| Dongle'lar sessiyani tashladi, hech kimga aytmadi | **isbot** | protokol §5 + firmware kodi + bench: `autoDetach` 2 → 3 → 4 |
| Backend buni bilmaydi, qayta ulanmaydi | **isbot** | kod (`request()`, `reconnectSweep`) + bench: log jim, karta «Ulangan», test «not connected» |
| Sababi 3000 ms host jimligi | **isbot** | firmware'da auto-detach'ning yagona trigger'i |
| Nega keepalive 3 s yetib bormadi | 90 % | serial yozuv alohida thread'da → event loop ≥3 s turgan (perf bilan mos) yoki USB yozuvi kechikkan |
| **Nima** 4 s to'xtatdi | **ochiq** | §6 |

---

## 1. Muammo bir rasmda

```
   NORMAL                                     HODISA (asaka 08.11 07:02:55)

BACKEND ──"tirikman"──► DONGLE               BACKEND ≥3 s javob bermadi
   har 1000 ms             │                    ...jim... ...jim... ...jim...
                           ▼                 DONGLE: 3000 ms xo'jayin yo'q → auto-detach
                        POMPA                        hisoblagich +1, HECH NARSA YUBORMAYDI
                                             POMPA: o'zi quyaveradi (42.66 L topildi)
   dongle pompani so'rab turadi,             BACKEND uyg'ondi: attached=true deb o'ylaydi
   litr ekranga keladi                       EKRAN: tick yo'q — «quyilmoqda» qotdi
                                             Operator Stop → dongle: RESULT ERR_NOT_ATTACHED
                                             backend: «Column COM18 not connected», QAYTA ULANMAYDI
                                             → faqat restart (07:13) yordam berdi
```

Protokol «jim host = o'lgan host» deb faraz qilgan (`PROTOCOL.md` §5: «the host is gone in the other
two cases»). To'xtab qolgan host o'lmagan, u o'zini ulangan deb hisoblaydi.

---

## 2. Stansiya dalillari (asaka, 2026-11-08, loglar `asaka/edge-2026-11-08.log`, `error-2026-11-08.log`, perf log)

| Vaqt | Fakt | Manba |
|---|---|---|
| 06:54–07:00 | Kolonka 2/3/4 da 5 ta normal sotuv (id 40274–40278) | edge log |
| 07:02:39.909 | Kolonka 2 (COM20): dose cap 12.98 L → Ostanov yuborildi | edge log |
| 07:02:38 → 07:03:09 | Bo'sh RAM 4770 → 3395 MB (−1.4 GB, 20 s), 07:03:58 da 4781 ga qaytdi; iste'molchi noma'lum | perf log |
| 07:02:59 | `http=FAIL(4003ms)`, azs-edge CPU 0.4 % / 155 MB | perf log |
| 07:03:33 | `GET /api/license/status → 200 1236ms` — backend tirik | edge log |
| 07:03:41.978 | `POST /api/columns/4/stop-fill → Column COM18 not connected` | error log |
| 07:03:42 → 07:13:11 | **Hech qanday log yo'q**: 4 kolonkada 0 sotuv (odatda ~1/daqiqa), `transport lost` yo'q, EVT LOST yo'q, timeout yo'q | edge + error log |
| 07:13:11 | Restart. 07:13:12 kolonka 2: 12.98 L retained; 07:13:13 kolonka 4: 42.66 L retained (`no tracked fill — recovered`) | edge log |

Nega bu auto-detach (boshqa narsa emas):
- STOP ga dongle **javob berdi** (timeout bo'lmadi, `transport lost` yo'q) → USB link tirik edi.
- Javob matni «not connected» = natija kodi 3 (`ERR_NOT_ATTACHED`) yoki 7 (`ERR_NOT_CONNECTED`). Ikkalasi
  bir xil matn (`dongle-texts.ts`). 7 pompa yo'qolganda keladi, lekin pompa yo'qolsa dongle avval
  `EVT LOST` yuboradi → host `transport lost` yozadi. Yo'q. Demak dongle sessiyasiz (TRANSPARENT) edi.
- 4 kolonka bir vaqtda jim bo'ldi → sabab bitta umumiy: host.

---

## 3. Kod va protokol faktlari

| Qism | Fakt | Joy |
|---|---|---|
| Host keepalive | `setInterval` 1000 ms → `link.send` → `port.write` (navbatsiz) | `backend/src/modules/columns/pump/dongle/dongle-pump-driver.ts` `startKeepalive`, `dongle-link.ts` `send` |
| Serial yozuv Windows'da | serialport 12.0.0 / bindings-cpp 12.0.1: `CreateThread(WriteThread)` — libuv threadpool EMAS | `node_modules/@serialport/bindings-cpp/src/serialport_win.cpp:431` |
| Firmware jimlik qoidasi | `now - lastHostFrameAt > UZ_HOST_SILENCE_MS (3000)` → `auto_detach()`: `stats.autoDetach++`, sessiya tashlanadi, **frame yuborilmaydi** | `../azs-erp-firmware/common/dongle_session.c:531,136`; hybrid `../azs-erp-firmware-hybrid/common/session.c:828` |
| Protokol | DISCONNECTED faqat aniq DETACH'da; TRANSPARENT'da sessiya so'rovlari → `ERR_NOT_ATTACHED` | `PROTOCOL.md` §5 (144–149), 160-qator |
| Host natijani tekshirmaydi | `request()` faqat throw (timeout/protocol) bo'lsa `handleLost`; natija kodi qaralmaydi | `dongle-pump-driver.ts` `request()` |
| Host EVT DISCONNECTED'ni e'tiborsiz qoldiradi | «confirmation only» | `dongle-pump-driver.ts` `Ev.DISCONNECTED` |
| Bus zombi driver'ni tekshirmaydi | `reconnectSweep` (10 s) driver'i bor kolonkani o'tkazib yuboradi | `columns-bus.service.ts` `reconnectSweep` |
| Dongle guvohligi bor | `GET_STATS` ikkala rejimda javob beradi, 12-maydon = `autoDetach` (hybrid'da 13 maydon, `autoDetach` 12-chi) | `PROTOCOL.md` 176-qator; `dongle_session.c:253`; hybrid `session.c:572` |
| Launcher «Chiqish» | `taskkill /F /IM azs-edge.exe /T` → DETACH yuborilmaydi → ulangan dongle 3 s dan keyin auto-detach (+1, zararsiz) | `desktop/src-tauri/src/lib.rs` `kill_orphans` |
| Launcher health-kill qilmaydi | `http_ready` faqat splash → oyna navigatsiyasi uchun; backend faqat process o'lganda qayta tushadi | `lib.rs` |

---

## 4. Bench takrorlash (2026-11-08 10:05–10:12, laptop, o'rnatilgan edge 1.0.52, dongle AZS0TO61UEC1 fw 0.04, COM76, pompa javob beradi, 902 = 35.39 L)

Kod o'zgartirilmagan. Stall = `azs-edge.exe` ni 4.5 s «uxlatish» (stansiyadagi 4 s to'xtashning aniq nusxasi).

| Raund | Qadam | Natija |
|---|---|---|
| 1 | suspend 10:05:26.793 → 10:05:31.311 (4518 ms) | log 15 → 15 qator (jim), error log yo'q |
| 1 | Sozlamalar → «Ulanishni tekshirish» | toast **«Kolonka javob bermadi — Column COM76 not connected»**, karta «Ulangan» |
| 1 | Chiqish → qayta kirish 10:08:08 | ATTACH o'tdi, test OK (= stansiyadagi «restart tuzatadi») |
| 1 | Chiqish → GET_STATS 10:09:10 | `autoDetach = 2` (stall +1, ulangan holda Chiqish +1; 1-chiqish +0, chunki dongle allaqachon tashlagan edi) |
| 2 | kirish 10:10:13 → suspend 10:10:55.377 → 10:10:59.900 (4523 ms) → log 463 → 463 → Chiqish → GET_STATS 10:11:25 | **`autoDetach = 3`** (faqat stall +1, bashorat qilingan) |
| 3 | kirish 10:11:47 → stall'siz darhol Chiqish → GET_STATS 10:12:20 | **`autoDetach = 4`** (ulangan holda majburiy kill +1, bashorat qilingan) |

Har uch raund oldindan aytilgan qiymatni berdi. Stall = +1, DETACH'siz kill = +1, boshqa hech narsa +0.

**Hybrid raundi (2026-11-08 10:34–10:36, plata AZP0TMW2IIB2 fw 0.16, protokol v1.7, COM46, pult liniyasi faol — «column message head 0x13»):**

| Qadam | Natija |
|---|---|
| dastur yopiq holda GET_STATS 10:34:17 (baza) | `autoDetach = 1` (13 maydon) |
| kirish 10:34:30 → ATTACH 10:34:32 | xato yo'q |
| suspend 10:35:11.181 → 10:35:15.687 (4506 ms) | log 1222 → 1222 qator (jim) |
| «Ulanishni tekshirish» → Chiqish → GET_STATS 10:36:40 | **`autoDetach = 2`** (baza + 1, bashorat qilingan) |

К ПК 0.04 va hybrid 0.16 bir xil: 3 s jimlik → jim auto-detach, host hech narsa yozmaydi.

### 4.3 Fix isboti (faza 1 exe bench'da, 2026-11-08 11:16–11:20; o'sha stall injektori, operator hech narsa bosmaydi)

| Plata | Stall | Log (host o'zi) | Tiklanish |
|---|---|---|---|
| hybrid AZP0TMW2IIB2 fw 0.16, COM46 | 11:16:57.176 → 11:17:01.700 (4524 ms) | 01.707 `keepalive 4466 ms late — checking the dongle session` → 01.714 `dongle session lost — autoDetach 3 → 4 (stall check); re-attaching` → 01.736 `column 1 (COM46) lost — will retry` → 04.762 `dongle link opened` → ATTACH, `column message head 0x13` | stall tugagach **3.1 s**; «Ulanishni tekshirish» OK |
| К ПК AZS0TO61UEC1 fw 0.04, COM76 | 11:19:24.915 → 11:19:29.435 (4520 ms) | 29.435 `keepalive 4253 ms late` → 29.437 `dongle session lost — autoDetach 0 → 1 (stall check)` → 29.455 `lost — will retry` → 31.830 `dongle link opened` → ATTACH | stall tugagach **2.4 s**; «Ulanishni tekshirish» OK |

Smoke: `backend/test/dongle-session-watchdog-smoke.ts` 26/26 (NOT_ATTACHED → lost; davriy va stall probe; ERR_BUSY = tirik;
ALREADY_ATTACHED → DETACH → ATTACH; STATS'siz qurilma so'ralmaydi; hybrid 13 maydon); `dongle-v13-smoke` o'tdi;
`dongle-fwup-smoke` 41/41 (3 ta ketma-ketlik kutilmasiga ATTACH'dan keyingi GET_STATS qo'shildi); `tsc` 0 xato.

O'zgargan fayllar: `backend/src/modules/columns/pump/dongle/dongle-pump-driver.ts` (H1–H3, probe, baza, `readAutoDetach`),
`frame.ts` (HELLO/GET_STATS timeout 500 → 2500), `backend/src/common/db/slow-query.logger.ts` (yangi) +
`tenant-connection.service.ts` (`maxQueryExecutionTime: 1000`), `backend/test/dongle-session-watchdog-smoke.ts` (yangi),
`backend/test/dongle-fwup-smoke.ts` (3 kutilma).

### 4.4 1.0.53 dan keyin: `0x05 timed out after 2500 ms` (ASAKA-LUKOIL 12:25, MARKAZIY 12:35 ×2, 17:14 ×2)

0x05 = GET_STATS, ya'ni yangi probe'ning o'zi 2.5 s da javob olmay linkni «yo'qolgan» deb e'lon qilgan (`handleLost('protocol')`,
`dongle link fault`). Ikki nomzod sabab tekshirildi:

1. **«Dongle band» (К ПК aktori bloklovchi):** firmware'da `verified_sbros` (7 s gacha) faqat host SBROS/CLOSE_SHIFT ichida ishlaydi,
   ularni host navbati ketma-ket qiladi; dongle'ning o'z ishlari (poll Test 600 + pult magic 1000 + doza Ostanov 600 ms) ≤ ~2.2 s.
   **Bench o'lchovi 2026-11-08 17:30–17:35 (К ПК 0.04 + quruq TRK, skript `dongle-latency.cjs`: ATTACH + har 1 s KEEPALIVE + GET_STATS,
   operator 5 ta quruq quyish, Sbros, Pusk qildi):** n=298, p50 2 ms, p95 35 ms, p99 71 ms, **max 104 ms**, >500 ms: 0, timeout: 0,
   207 tick, 5 COMPLETED. → К ПК uchun bu sabab **rad etildi**.
2. **Host qotgan paytda probe kutib turgan:** Node uyg'onganda avval muddati o'tgan timer'larni ishlatadi, keyin portdan o'qiydi →
   2.5 s dan uzun stall paytida kutilayotgan har qanday so'rov «timed out» bo'ladi, javob buferda turgan bo'lsa ham. Asaka va
   MARKAZIY qotadigan stansiyalar (MARKAZIY 10:53 da 8 s lik so'rov). → qolgan yagona izoh (hybrid o'lchovi §4.5 da).

**T3, quyish paytida stall (К ПК 0.04 + quruq TRK, rasmiy 1.0.53, 2026-11-08 17:37):** ERP 5 L doza quyilayotganda
4.5 s stall (17:37:40.116 → 44.631) → 44.625 `keepalive 4265 ms late` → 44.656 `session lost (autoDetach 3 → 4)` → 47.687 qayta
ATTACH → 47.800 firmware: `pult (kolonka) fill STARTED` (ERP quyish endi pult quyishi, pompa to'xtamadi). Karta: «Bo'sh / Ulangan»,
Litr 5.13, **Summa 0** (dongle yangi aktor, narx xotirasi bo'sh; bench TRK'da narx registri ham 0), «Buyurtma 5.00 L» yorlig'i
Sbros'gacha turdi. Sbros 17:41:23: `fill complete 5.13 L / 0 so'm` → 17:41:26 **`SALE trk 5.13 L / 41040 so'm / op=Administrator /
pay=card`** — summa = litr × sozlamalar narxi (bus `Math.round(liters × ppl)`), ekrandagi 0 pulga ta'sir qilmadi; yo'qolgani —
tur (`trk`, `pos` emas), operator/to'lov standart, mijoz yo'q (= «pasport»). Yonida 17:41:25 `+4.54 L recovered as 'lost'` — bu
§4.4 o'lchov skripti paytida serversiz quyilgan litrlar, 902 reconcile ularni to'g'ri topdi (xato emas).

Telegram'dagi xuddi shu imzo 2026-11-08 (boshqa stansiyalar, 1.0.52): MARKAZIY 09:17, 10:44, 10:53 va KOMAKAY 11:02 —
`stop-fill → Column COMx not connected`, oldin error darajali transport yo'qotish yo'q; KOMAKAY'da 12 s keyin
`COM port lost (ReadIOCompletion: Operation aborted)` = operator USB'ni qayta ulagan (ishchi usul). Fix bilan bu
`dongle session lost — autoDetach N → N+1` + 3–5 s o'zi tiklanishga aylanadi. ECOGAZ 08:44 `Writing to COM port … error 433`
(ERROR_NO_SUCH_DEVICE) — bu boshqa narsa: USB qurilma yo'qoldi (kabel/hub/quvvat), mavjud reconnect yopadi.

### 4.1 Stall injektori (PowerShell, admin shart emas, o'z jarayoni)

```powershell
$sig='[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$nt = Add-Type -MemberDefinition $sig -Name Nt -Namespace W -PassThru
$p = Get-Process azs-edge
$r1 = $nt::NtSuspendProcess($p.Handle)
try { Start-Sleep -Milliseconds 4500 } finally { $r2 = $nt::NtResumeProcess($p.Handle) }
"suspend rc=$r1 resume rc=$r2"
```

### 4.2 Dongle guvohligini o'qish (`dongle-stats.cjs`, port bo'sh bo'lishi kerak: avval Chiqish)

```js
// node dongle-stats.cjs COM76   — GET_STATS (0x05): ikkala rejimda javob beradi, pompaga tegmaydi
const { SerialPort } = require('C:/Users/ramic/Projects/azs-erp/node_modules/serialport');
const F = require('C:/Users/ramic/Projects/azs-erp/backend/dist/modules/columns/pump/dongle/frame.js');
const path = process.argv[2] || 'COM76';
const NAMES = ['fromHost','uartRx','echoDropped','echoTimeouts','toHost','uartErr','ringOverflow','txDropped',
  'hostFramesOk','hostFramesBad','passthruDropped','autoDetach','rejected(hybrid fw0.16+)'];
const port = new SerialPort({ path, baudRate: 9600, autoOpen: false });
const parser = new F.FrameParser(); const SEQ = 7;
const timer = setTimeout(() => { console.error('no reply in 2500 ms'); port.close(() => process.exit(3)); }, 2500);
port.on('data', (chunk) => {
  for (const f of parser.push(chunk, Date.now())) {
    if (f.op !== (F.Op.GET_STATS | F.RESPONSE_FLAG) || f.seq !== SEQ) continue;
    clearTimeout(timer);
    const body = f.payload.subarray(1 + F.SNAPSHOT_LEN); // RESULT u8 · SNAPSHOT[16] · n × u32 LE
    console.log(`${path}: RESULT ${f.payload[0]}, ${body.length / 4} x u32`);
    for (let i = 0; i + 4 <= body.length; i += 4) console.log(`  ${(NAMES[i / 4] || 'u32#' + i / 4).padEnd(26)} ${body.readUInt32LE(i)}`);
    port.close(() => process.exit(0));
  }
});
port.open((err) => { if (err) { console.error(`open ${path} failed: ${err.message}`); process.exit(2); } port.write(F.encodeFrame(SEQ, F.Op.GET_STATS)); });
```

---

## 5. Qamrov: boshqa stansiyalar

- **1.0.48+ dagi har bir stansiya** shu kodda ishlaydi, К ПК dongle ham, hybrid plata ham (ikkalasida 3000 ms qoidasi, ikkalasi jim tashlaydi).
- Farq faqat backend'ning ≥3 s to'xtash chastotasida. Bir marta bo'lsa ham o'sha kolonka restart'gacha o'ladi.
- 1.0.47 (jarayon ichidagi actor) stall'ni kechirar edi, shuning uchun muammo upgrade'dan keyin boshlandi.
- Stansiya logida imzo: `not connected`, undan oldin `transport lost` / `lost — will retry` **yo'q**;
  yoki boot'da `found X L retained on tablo with no tracked fill`.
- Firmware yangilash yechim emas: К ПК F103 0.04 dalada yangilanmaydi (faqat SWD); host baribir tuzatilishi kerak.

---

## 6. Ochiq savollar (tashxisga aralashtirilmagan)

**6.0 JAVOB TOPILDI (asaka, 1.0.53 logi, 2026-11-08 17:5x da olingan):** stall = **sinxron SQLite YOZUVLARI** soniyalab
kutadi (disk I/O, CPU 0.4 % bilan mos). `slow query` qatorlari, hammasi bitta qatorli, PK bo'yicha:
`INSERT INTO sales … 7794 ms` (17:13:48 → shu soniyada 4 kolonkada `keepalive 7509 ms late`, 4 ta dongle detach, 4 ta
tiklanish), `UPDATE terminal_state SET lastSeenAt 3594 ms` (17:13:59 → stall 2625 ms, COM20 START_FILL ERR_NOT_ATTACHED → H1 tikladi),
`UPDATE fuel_columns SET liveLiters… 1081 / 2947 / 1159 ms` (17:14:49, 17:37:21, 17:37:22). `fuel_columns` yozuvi = har TICK'da
(4 kolonka × 5 tick/s = 20 tagacha tranzaksiya/s), journal rejimi kodda sozlanmagan (SQLite default DELETE: har commit = journal
fayl yaratish + 2 fsync + o'chirish; Defender real-time skaneri bunday fayl oqimini sekinlashtirishi mumkin — tekshirilmagan).
11:50–17:42 oralig'ida 8 ta stall ≥1 s (eng uzuni 7.5 s) + soniyadan qisqa zanjirlar; dongle hisoblagichlari 17–20 (00:05 dan).
Davo yo'nalishi (3-faza): (a) WAL journal rejimi (+ ehtiyoj bo'lsa synchronous=NORMAL), (b) har tick'da yozmaslik (1/s yoki holat
o'zgarganda), (c) `C:\ProgramData\AZS ERP` uchun Defender istisnosi. Alohida vazifa, o'z smoke'lari bilan (`edge-db-powercut-smoke`).

**6.0b MARKAZIY (hybrid, 1.0.53, 2026-11-08 11:44–17:14):** 12 ta stall ≥1 s (eng uzuni 5775 ms, 14:50:48), **bitta ham slow query yo'q**,
va 12 ta `0x05 timed out` ning hammasi stall klasterlari bilan bir soniyada (12:10, 13:30, 14:50, 15:44, 16:11, 17:14) — demak hybrid'da
ham sabab plata emas, host. Slow query'siz ko'p soniyalik stall = **ko'p mayda sinxron statement'lar zanjiri**: sync pull har entity
uchun 200 tagacha qatorni bittalab `update/insert` qiladi (`sync-pull.service.ts:129–143`), push har outbox qatorini alohida
`update` bilan belgilaydi (`sync-push.service.ts:112–117`); better-sqlite3 sinxron, `await` orasidagi davom microtask → 200 × 5–20 ms
davomida event loop timer/port'ga qaytmaydi, bitta statement ham 1 s dan oshmaydi. Davo (3-faza): qatorlar orasida loop'ga yo'l berish
(`setImmediate`), kichikroq batch, WAL; va attributsiya uchun «stall reporter» (lag ≥1 s bo'lganda oxirgi 2 s dagi statement'lar
ro'yxatini warn bilan yozish) — ikkala stansiya turi uchun.

1. **Nima 4 s to'xtatdi?** (07:02:55 epizodi — 6.0/6.0b bilan bir xil sinf deb taxmin qilinadi, lekin o'sha paytda slow-query logi yo'q edi) HTTP handler ishlamayotgan edi (sekin so'rov warn'i yo'q). Davriy sinxron
   fayl/PowerShell chaqiruv yo'q (DPAPI, hardware-id faqat boot/rotation'da). better-sqlite3 har so'rovi
   sinxron, lekin TypeORM `maxQueryExecutionTime` o'rnatilmagan → sekin SQL logi yo'q. Shu 20 s da
   bo'sh RAM −1.4 GB (perf logger RAM bo'yicha top yozmaydi). Yoki OS darajasidagi xotira hodisasi,
   yoki fon ishidagi sinxron chaqiruv. Javob §7 dagi diagnostika qatlamidan keladi.
2. 07.11 23:55 → 08.11 00:05 epizodi: 00:02:24 da smena ochishda 4 kolonka 902 ni 3 urinishda
   o'qitmadi (`error log`). Bu boshqa imzo (javob bermaslik, detach emas), alohida tekshirilmagan.

---

## 7. Yechim - TAKLIF (kelishilmagan)

Hammasi host'da, `DonglePumpDriver` ichida, mavjud `handleLost` → bus 3 s dan keyin qayta ATTACH yo'liga
tushadi (har boot'da ishlaydigan, isbotlangan yo'l; firmware ATTACH'da retained litrni topadi, Sbros'da
902 orqali sotuv yoziladi — 07:13 da aynan shu ishladi).

| # | Qatlam | Nima qiladi | Nimani yopadi |
|---|---|---|---|
| 1 | Natija darajasi | har qanday so'rovga `ERR_NOT_ATTACHED` → `handleLost` (xato matni hozirgidek qaytadi, 4 s da kolonka o'zi qaytadi) | operator bosganida darhol tiklanish |
| 2 | Stall detektor | keepalive callback o'z kechikishini o'lchaydi (≥1.5 s) → warn log «event loop N ms turdi» + darhol probe | event loop stall'i; §6.1 ga o'lchov beradi |
| 3 | Probe | `GET_STATS` → `autoDetach` ni ATTACH'dan keyin o'qilgan baza bilan solishtirish; oshgan → lost; `ERR_BUSY` → tirik; timeout → mavjud lost yo'li. Timeout 2500 ms (500 ms sog' К ПК linkini uzgan, 2026-11-07) | dongle'ning o'z guvohligi, noto'g'ri signal yo'q |
| 4 | Davriy probe 10 s | 3-qatlam, triggersiz | host sezmaydigan USB kechikishi |
| + | Diagnostika | TypeORM `maxQueryExecutionTime` 1 s → Nest logger; perf logger'ga RAM top-3 | §6.1 |

Rad etilganlar: worker thread'ga ko'chirish (katta diff, USB variantini yopmaydi); firmware o'zgarishi
(К ПК 0.04 yangilanmaydi, host baribir kerak); driver ichida qayta ATTACH (narx seed, reconcile,
shiftCounters qayta kerak bo'ladi — bus'ning tayyor yo'li bor).

Operator ko'radigani: karta 4–5 s «Ulanmagan», keyin qaytadi, retained litr bilan; Sbros → sotuv.
ERP buyurtmaning mijoz/to'lov ma'lumoti yo'qoladi (USB uzilishidagi kabi), operator Sbros'da tanlaydi.

Isbot mezoni (release'dan oldin, shu bench'da): §4.1 stall → ≤5 s ichida logda «keepalive late ~4500 ms»
+ «autoDetach N→N+1 — reattaching» → karta qaytadi; «Ulanishni tekshirish» OK; smoke test
(`FakeDongleLink` ga jimlik/auto-detach modeli) yashil.

Keyingi qadam: hybrid plata bilan §4 ni takrorlash (bir xil natija kutiladi), so'ng kod.
