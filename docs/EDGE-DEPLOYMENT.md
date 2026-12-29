# Edge (monoblok) — qurish, deploy va har fillialga o'rnatish

> Operatsion how-to. **Arxitektura** (edge/cloud/admin, flag'lar, data joylashuvi, xavfsizlik,
> self-heal, sync) — [`ARCHITECTURE.md`](ARCHITECTURE.md). Sync/litsenziyani yoqish e2e —
> [`../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md`](../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md).
>
> Edge = monoblokda to'liq AZS ERP: **lokal shifrlangan DB** (SQLCipher) + **to'g'ridan COM** +
> bulutga sync. Yagona station to'plami — **Tauri ilova** (ikonka + tray + autostart + watchdog +
> OTA). Eski `azs-agent` va oynasiz NSSM servis to'plamlari **olib tashlangan**.

---

## 0. Bir martalik tayyorgarlik (admin server)

Admin panel (`azs-erp-admin`) litsenziya imzolaydi va to'plam yasaydi. `.env`da:

```env
CONFIG_ENC_KEY=<≥32 belgi>           # master: har-station edge kalitlari shundan HKDF bilan chiqariladi
LEASE_SIGNING_KEY=<ed25519 PRIVATE>  # litsenziyani imzolaydi; bundle'ga PUBLIC kalit qo'shiladi
TENANT_HOST_SUFFIX=azs-erp.uz        # {slug}.<suffix> → edge'ning SYNC_CLOUD_URL'i
LEASE_RELAY_SECRET=<tasodifiy>       # cloud↔admin litsenziya relay (DEPLOY-STEPS Phase 2)
# Bundle/reliz manzillari — admin azs-erp/desktop'dagi fayllarni O'QIYDI (nusxa shart emas):
EDGE_TAURI_BUNDLE_ZIP=/home/silkwaylabs/azs-erp/desktop/azs-edge-tauri-ready.zip
EDGE_RELEASES_DIR=/home/silkwaylabs/azs-erp/desktop/releases
```

> ⚠️ `CONFIG_ENC_KEY` **barqaror** bo'lishi shart — har edge'ning DB kaliti, JWT sirlari,
> bootstrap paroli shundan chiqariladi. O'zgartirsangiz mavjud edge DB'lar ochilmaydi.
> Bir marta: `openssl rand -base64 48`.

> **Zip qayerda?** Tauri bundle zip **azs-erp/desktop/**da (git'ga commit qilingan, ~32MB) —
> admin repoga nusxa qilinmaydi. `git pull` VPS'ga keltiradi; admin `EDGE_TAURI_BUNDLE_ZIP`
> orqali o'qiydi. Admin zip'ni **mtime bo'yicha keshlaydi** — yangilangan zip avtomatik olinadi,
> `pm2 reload` shart emas. (Eski admin build'da bo'lsa — bir marta `pm2 restart azs-erp-admin`.)

---

## 1. Tauri bundle'ini qurish (har relizda bir marta)

```powershell
# tauri.conf.json: version oshiring (masalan 1.0.6 → 1.0.7) — HAR o'zgarishda majburiy
npm run build:exe                                    # ROOT'dan → backend/dist-exe/azs-edge.exe
Copy-Item backend/dist-exe/azs-edge.exe desktop/src-tauri/resources/azs-edge.exe -Force
cd desktop/src-tauri; cargo tauri build              # imzolangan NSIS installer + .sig
cd ..; .\build-tauri-bundle.ps1                      # → desktop/azs-edge-tauri-ready.zip (commit qilinadi)
.\publish-edge-release.ps1                           # → desktop/releases/<ver>/ (OTA)
```
Server: `git pull` (admin mtime-cache tufayli reload shart emas).

> **Imzo kaliti (bir marta):** `cargo-tauri signer generate -w "$env:USERPROFILE\.tauri\benzin-edge-updater.key" -p <parol>`.
> PUBLIC → `tauri.conf.json` `plugins.updater.pubkey` (bor). PRIVATE + parol `~/.tauri/`da
> (repo'dan tashqari, **yo'qotmang**). Build skriptlari ularni avtomatik ishlatadi.

---

## 2. Fillial uchun o'rnatuvchi (admin panel)

Admin → **Tenant** → fillial (kodi bo'lsin, masalan `MSI-FERGANA`) → **Agent** tab →
**"Edge ilova (.zip) — ikonka + OTA"** → `azs-edge-tauri-<slug>-<KOD>.zip` yuklanadi. Panel
o'sha fillial uchun `.env` + `OQING.txt` inject qiladi:

- `SYNC_ROLE=edge`, `MULTI_TENANT=false`, `DB_DRIVER=sqlcipher`
- `SYNC_CLOUD_URL`, `SYNC_TENANT_CODE`, `SYNC_FILLIAL_CODE`, `STATION_TOKEN`
- `CONFIG_ENC_KEY`, `JWT_*`, `BOOTSTRAP_ADMIN_PASSWORD` — **HKDF**dan (qayta-download'da o'zgarmaydi)
- `LICENSE_PUBLIC_KEY` · `LICENSE_ENFORCE=off` (§6da yoqiladi)
- `EDGE_PROTECT_SECRET=on`, `EDGE_BIND_DB_HW=on` — xavfsizlik (ARCHITECTURE.md §4)

Qayta yuklang — kalitlar o'zgarmaydi.

---

## 3. Monoblokka o'rnatish (operator)

1. Zip'ni oching → **`install.bat`** ni 2x bosing (UAC yo'q — currentUser install).
2. `install.bat`: `.env`ni **`C:\ProgramData\AZS ERP\`**ga joylaydi + papkani icacls-qulflaydi +
   Downloads'dagi ochiq `.env`ni shred qiladi → installerni silent o'rnatadi → ilovani ochadi.
3. Splash boot davomida turadi (spinner + "…tayyorlanmoqda"), keyin panel/login ochiladi.

**Joylashuvlar** (to'liq: ARCHITECTURE.md §9):
- Ilova: `%LOCALAPPDATA%\AZS ERP\` (yangilanishda almashadi)
- Sozlama + DB + loglar: **`C:\ProgramData\AZS ERP\`** (`.env`, `azs-edge.db` + `.salt`,
  `config.dpapi`, `logs/`) — **doimiy, reinstall/OTA o'chirmaydi**

**Xatti-harakat:** oyna yopilsa **tray**'ga tushadi (backend ishlayveradi). Chiqish: tray →
**"Chiqish"**. Backend yiqilsa **watchdog** qayta ko'taradi.

> **Hech qachon o'chirmang** `C:\ProgramData\AZS ERP` ichini — shifrlangan DB `.salt` +
> `config.dpapi` (DPAPI-o'ralgan kalit)siz ochilmaydi. (Birinchi 1.0.4+ boot'da eski
> `%APPDATA%\uz.azs-erp.edge` avtomatik ko'chiriladi.)

---

## 4. ⚠️ Windows auto-login (monoblok sharti)

Tauri GUI ilova **login bo'lgan sessiya**da ishlaydi. Monoblok tok o'chib-yongach o'zi
ishlashi uchun **kiosk userga avtomatik login** sozlang: `Win+R` → `netplwiz` → "Users must
enter a password" ni o'chiring. So'ng: yoqildi → auto-login → autostart → ilova.

---

## 5. Tekshirish + birinchi kirish

Panel: **http://localhost:3001**.

**Login** (`OQING.txt`da): `admin-{slug(SYNC_FILLIAL_CODE)}` / yaratilgan parol. Masalan
`SYNC_FILLIAL_CODE=MSI-FERGANA` → **`admin-msi-fergana`**. **Kirgach darhol o'zgartiring.**

- Bulut: admin → tenant → **Holat** tab station'ni online ko'rsatadi (heartbeat, ~20s); tenant DB sync sotuvlarni oladi (~5s).
- To'liq e2e: `../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md` §2F.

---

## 6. Litsenziya majburlash (tasdiqlangach)

`C:\ProgramData\AZS ERP\.env` → `LICENSE_ENFORCE=on` → ilovani qayta ishga tushiring. Endi
litsenziya yaroqsiz bo'lsa quyish bloklanadi (to'langan + shu mashinaga bog'langan + muddati
o'tmagan). Tenant admin'da (Billing) **to'langan** bo'lishi shart. Flow: ARCHITECTURE.md §6.

---

## 7. OTA — yangi versiya chiqarish

Eng oson: **`desktop/release-edge.ps1 -Version x.y.z`** — versiyani oshiradi, exe + Tauri bundle quradi,
OTA relizini chiqaradi, eski relizlarni tozalaydi (joriysini qoldiradi), hammasini commit uchun
tayyorlaydi. `git push` → `deploy.yml` VPS'ni yangilaydi → admin yangi bundle + OTA feed'ni **avtomatik**
beradi (build mashinasidan SSH shart emas).

Monobloklar `https://admin.<suffix>/api/edge/update/...` ni **boot'da + har `OTA_CHECK_MINUTES`
(default 15 daq, `.env`'da sozlanadi)** **jimgina** tekshiradi (faqat `logs/app.log`ga yozadi) —
smena o'rtasida hech qanday dialog chiqmaydi. O'rnatish **faqat Settings → "Yangilash"** (`settings.write`
huquqi) bosilganda: shunda operatordan so'raydi ("Yangi versiya … yangilaysizmi?"), "Keyinroq" bosilsa
keyingi jadvalli tekshiruv **2 soat** kutadi. Yangi imzolangan versiya → yuklaydi → imzo
tekshiradi → o'rnatadi → restart. **Konfig + DB (`C:\ProgramData\AZS ERP`) saqlanadi.**

- **Rollback:** `.\publish-edge-release.ps1 -Disable` (`latest.json` `enabled:false`).
- `releases/` git'da **committed** (joriy versiya) — push → deploy.yml VPS'ga sinxronlaydi.

---

## 8. Token rotatsiyasi (qayta-kalitlash)

Token sizib chiqsa: fillial bundle'ini **`?rotate=1`** bilan yuklang
(`/api/tenants/<id>/fillials/<fid>/edge-app?rotate=1`) → yangi station token (eski tokendagi
mashinalar autentifikatsiyadan o'tmaydi), qayta o'rnating. DB kaliti o'zgarmaydi.

---

## 9. Nosozliklarni bartaraf etish

| Belgisi | Sabab + yechim |
|---|---|
| **MySQL xatosi** (`ER_ACCESS_DENIED`) | Edge SQLite ishlatishi kerak. `.env`da `DB_DRIVER=sqlcipher` borligini tekshiring (launcher uni process env sifatida beradi). |
| **`EADDRINUSE :3001`** (dev laptop) | Qoldiq `npm run dev` backend band qilgan. Yoping. Watchdog `free_listener` avtomatik bo'shatadi. Haqiqiy monoblokda bo'lmaydi. |
| **Admin eski bundle beradi** | Admin zip'ni mtime bo'yicha keshlaydi — yangilangan zip avtomatik. Eski admin build'da bo'lsa: `pm2 restart azs-erp-admin`. |
| **Yangi build o'rnatilmaydi** | install.bat (1.0.9+) ishlab turgan ilovani o'zi yopadi. Baribir qolsa: qo'lda yoping (tray → Chiqish + Task Manager `AZS ERP.exe` + `azs-edge.exe`), yoki versiyani oshiring. |
| **`JWT ... not set` / `requires STATION_TOKEN`** (ayniqsa **boot 1 ishlab, quit→rerun'da o'ladi**) | Eski build'da DPAPI blob yozilib, qayta o'qilmagan → `.env` tozalanib sir yo'qolgan. **1.0.12+** buni oldini oladi (verify-before-strip + ishonchli DPAPI). Tiklash: ilovani yoping → `C:\ProgramData\AZS ERP\config.dpapi` ni o'chiring → to'plamni admin'dan **qayta yuklab** (zip'ni to'liq oching, `.env` yashirin fayl — `install.bat` yonida bo'lsin) → `install.bat`. Kalitlar deterministik → DB ochiladi. `edge.log`da `round-trip verified` yoki `verification FAILED` qatorini qidiring. |
| **`SQLITE_NOTADB` / DB buzilgan** | **O'zi tuzaladi** — backend buzilgan DB'ni `.corrupt-<vaqt>`ga nomlab, toza DB yaratadi + cloud'dan re-sync qiladi (self-heal). Qo'lda aralashuv shart emas. |
| **Splash spinner qotib qolgan / xato ko'rinmaydi** | 1.0.12+ da watchdog `edge.log` (stdout) + `error.log` (stderr) ni o'qib splash'da haqiqiy xatoni ko'rsatadi. Loglar: `C:\ProgramData\AZS ERP\logs\`. |
| **Login noto'g'ri** | Username = `admin-{slug(SYNC_FILLIAL_CODE)}` (OQING.txt). |
| **Ikonka eski** | Windows icon kesh: `ie4uinit.exe -show`. Manba = `frontend/public/azs-mark.svg`. |

---

## Flot bo'ylab yoyish

Monobloklarni edge'ga **bittalab** ko'chiring (o'rnat → tekshir → `LICENSE_ENFORCE=on`).
`../protokol/HYBRID-OFFLINE-DEPLOY-STEPS.md` Phase 4.
