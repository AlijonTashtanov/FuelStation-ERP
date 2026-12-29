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

Imzo kaliti `~/.tauri/benzin-edge-updater.key` da bo'lishi kerak (bir marta sozlangan; repoda yo'q).

## 1. Release (bitta buyruq)

```powershell
cd C:\Users\ramic\Projects\azs-erp\desktop
.\release-edge.ps1 -Push
```

Avtomatik: `version++` (tauri.conf.json) → `build:exe` (backend+frontend+native → azs-edge.exe) → `cargo tauri build` (imzolangan installer + .sig) → OTA publish (`latest.json`, BOM'siz) → eski release prune → **commit + push** → `deploy.yml` (cloud deploy + OTA smoke-test).
Vaqt: ~10–15 daqiqa.

## 2. Tekshirish

```powershell
# GitHub Actions "Deploy to VPS" yashil bo'lsin, keyin:
curl https://admin.<benzin-domen>/api/edge/update/windows-x86_64/x86_64/0.0.1
```
Javobda yangi `version` + `url` (`admin.<benzin-domen>`, `localhost` EMAS) bo'lsin.

## 3. Monoblok

App'ni oching (yoki ≤15 daq kuting) → *"Yangi versiya … yangilaysizmi?"* → **Yangilash**.
Yoki Settings → "Tizim" → **Yangi versiyani tekshirish** → **Yangilash**.

---

## Muqobil (build'ni push'siz sinash)

```powershell
cd C:\Users\ramic\Projects\azs-erp\desktop
.\release-edge.ps1                 # build + stage, push YO'Q
cd ..
git commit -m "edge X.Y.Z" -- desktop/src-tauri/tauri.conf.json desktop/azs-edge-tauri-ready.zip desktop/releases
git push origin master
```

## Talablar / eslatmalar

- Imzo kaliti: `~/.tauri/benzin-edge-updater.key` (bir marta sozlangan; repoda emas).
- `-Version x.y.z` bilan aniq versiya berish mumkin (default: patch++).
- `cargo tauri build`da qizil matn = normal (native tool'lar stderr'ga yozadi); skript `$LASTEXITCODE` bilan tekshiradi.
- Rollback / update to'xtatish: `.\publish-edge-release.ps1 -Disable` (feed 204 qaytaradi).
- Faqat cloud/frontend o'zgarishi (edge'ga tegmaydi) → versiyani ko'tarmang, oddiy `git push` yetadi.
