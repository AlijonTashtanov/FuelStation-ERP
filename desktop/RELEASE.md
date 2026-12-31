# Edge release (OTA) — qadamlar

Yangi versiyani monobloklarga chiqarish. Kod o'zgarishlari **commit qilingan** bo'lishi kerak.

## 0. Birinchi marta (bir marta sozlash)

PowerShell default'da `.ps1` skriptlarni bloklaydi (`running scripts is disabled on this system`). Bir marta ruxsat bering — **admin kerak emas**:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

`RemoteSigned` = lokal skriptlar ishlaydi, internetdan yuklangan imzosizlar bloklanadi (Microsoft'ning dasturchi sozlamasi). Qaytarish: `... -ExecutionPolicy Restricted`.
Yoki faqat shu safar, doimiy o'zgartirmasdan:
```powershell
powershell -ExecutionPolicy Bypass -File .\release-edge.ps1 -Push
```

GitHub'da shu reponing Settings → Secrets and variables → Actions bo'limida server kalitlari bo'lishi kerak: `SSH_HOST`, `SSH_USER`, `SSH_KEY` (port 22 bo'lmasa `SSH_PORT` ham) — qiymatlari azs-erp reposidagidek. Ularsiz `deploy.yml` fayllarni serverga yetkaza olmaydi.

Imzo kaliti `~/.tauri/benzin-edge-updater.key` da bo'lishi kerak (bir marta sozlangan; repoda yo'q). Ochiq qismini (`.key.pub`) skript dasturga o'zi yozadi; kalit almashgan bo'lsa, relizni to'xtatadi.

## 1. Release (bitta buyruq)

```powershell
cd C:\Users\ramic\Projects\azs-erp-petrol\desktop
.\release-edge.ps1 -Push
```

Avtomatik: `version++` (tauri.conf.json) → `build:exe` (backend+frontend → benzin-edge.exe) → `cargo tauri build` (imzolangan installer + .sig) → OTA publish (`latest.json`, BOM'siz) → eski release prune → **commit + push** → `deploy.yml` (reliz fayllarini serverga yetkazadi + OTA smoke-test).
Vaqt: ~10–15 daqiqa.

## 2. Tekshirish

```powershell
# GitHub Actions "Deliver the Benzin release to the VPS" yashil bo'lsin, keyin:
curl https://admin.azs-erp.uz/api/edge/petrol/update/windows-x86_64/x86_64/0.0.1
```
Javobda yangi `version` + `url` (`admin.azs-erp.uz`, `localhost` EMAS) bo'lsin.

## 3. Monoblok

Birinchi reliz (1.0.59) chiqqunga qadar o'rnatilgan stansiya o'zi yangilana olmaydi: unda yangilanish manzili ham, kaliti ham yo'q. Unga dasturni admindan yuklab, bir marta qo'lda o'rnating.

App'ni oching (yoki ≤15 daq kuting) → *"Yangi versiya … yangilaysizmi?"* → **Yangilash**.
Yoki Settings → "Tizim" → **Yangi versiyani tekshirish** → **Yangilash**.

---

## Muqobil (build'ni push'siz sinash)

```powershell
cd C:\Users\ramic\Projects\azs-erp-petrol\desktop
.\release-edge.ps1                 # build + stage, push YO'Q
cd ..
git commit -m "edge X.Y.Z" -- desktop/src-tauri/tauri.conf.json desktop/azs-edge-tauri-ready.zip desktop/releases
git push origin main
```

## Talablar / eslatmalar

- Imzo kaliti: `~/.tauri/benzin-edge-updater.key` (bir marta sozlangan; repoda emas).
- `-Version x.y.z` bilan aniq versiya berish mumkin (default: patch++).
- `cargo tauri build`da qizil matn = normal (native tool'lar stderr'ga yozadi); skript `$LASTEXITCODE` bilan tekshiradi.
- Rollback / update to'xtatish: `.\publish-edge-release.ps1 -Disable`, keyin commit + push (feed 204 qaytaradi). GitHub Actions bunda qizil chiqadi, lekin o'chirish serverga yetgan bo'ladi.
- Kod o'zgarishi stansiyaga faqat reliz bilan yetadi: bu repodan serverda hech narsa ishlamaydi, oddiy `git push` hech narsani yangilamaydi.
