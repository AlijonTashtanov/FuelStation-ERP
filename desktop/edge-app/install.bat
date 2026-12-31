@echo off
title Benzin ERP Edge (ilova) - o'rnatish
setlocal
REM ============================================================
REM  Benzin ERP Edge — GUI ilova (Tauri) o'rnatuvchi.
REM  currentUser install → UAC yo'q. Sozlama %APPDATA% ga.
REM ============================================================

REM --- 0) Propan dasturi (AZS ERP) bor kompyuterga O'RNATILMAYDI ---
REM  Ikkala dastur bitta portda ishlaydi va bir-birining backendini yopadi: ishlab
REM  turgan propan stansiyasi to'xtab qoladi. Benzin uchun alohida kompyuter kerak.
if exist "%LOCALAPPDATA%\AZS ERP\AZS ERP.exe" goto :propan_bor

REM --- 1) Sozlamani joylash (ilova ishga tushishidan OLDIN) ---
REM  %PROGRAMDATA% - NSIS o'chirmaydigan doimiy joy (reinstall/OTA config+DB'ni saqlaydi).
set "CFGDIR=%PROGRAMDATA%\Benzin ERP"
if not exist "%CFGDIR%" mkdir "%CFGDIR%"
if exist "%~dp0.env" (
    copy /Y "%~dp0.env" "%CFGDIR%\.env" >nul
    echo [ok] .env joylandi: %CFGDIR%\.env
    REM  A fresh .env means "re-provision from THESE secrets". Drop any stale DPAPI
    REM  blob so its (possibly half-populated) secrets can't shadow the new .env —
    REM  the backend rebuilds config.dpapi from this .env on first boot. Safe: the
    REM  admin derives CONFIG_ENC_KEY deterministically, so the SAME key re-wraps
    REM  and the encrypted DB still opens.
    if exist "%CFGDIR%\config.dpapi" del /q "%CFGDIR%\config.dpapi" >nul 2>&1
    REM #4: lokal ACL - config papkasini faqat egasi + SYSTEM + Administrators korsin
    icacls "%CFGDIR%" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" >nul 2>&1
    REM #1: Downloads'dagi ochiq .env nusxasini shred - kalit ochiq qolmasin
    del /q "%~dp0.env" >nul 2>&1
) else (
    echo.
    echo [XATO] .env topilmadi ^(install.bat yonida^)!
    echo   Ilova sozlanmaydi - login/sync ishlamaydi.
    echo   Zip'ni QAYTA, TO'LIQ ching ^(.env install.bat bilan bir papkada bo'lsin^)
    echo   yoki admin paneldan to'plamni qayta yuklab oling.
    echo.
    pause
)

REM --- 1b) Ishlab turgan ilovani yopish (YANGILASH uchun SHART) ---
REM  Windows'da ishlab turgan .exe qulflanadi -> silent o'rnatuvchi eski
REM  fayllarni almashtira olmaydi va eski versiya qoladi. Shu bois oldin
REM  bosh ilova + backend sidecar'ni majburan yopamiz.
echo [..] Eski ilova yopilmoqda (yangilash uchun)...
taskkill /F /IM "Benzin ERP.exe" /T >nul 2>&1
taskkill /F /IM "azs-edge.exe" /T >nul 2>&1
REM  Fayl qulflari bo'shashi uchun qisqa pauza.
ping -n 3 127.0.0.1 >nul 2>&1

REM --- 2) Ilovani o'rnatish (silent, currentUser) ---
set "SETUP="
for %%f in ("%~dp0Benzin ERP_*_x64-setup.exe") do set "SETUP=%%f"
if not defined SETUP (
    echo [FAIL] O'rnatuvchi ^(Benzin ERP_*_x64-setup.exe^) topilmadi.
    pause & exit /b 1
)
echo [..] O'rnatilmoqda: %SETUP%
start /wait "" "%SETUP%" /S
echo [ok] O'rnatildi.

REM --- 3) Ilovani ishga tushirish (autostart shu yerda yoqiladi) ---
set "APPEXE=%LOCALAPPDATA%\Benzin ERP\Benzin ERP.exe"
if exist "%APPEXE%" (
    start "" "%APPEXE%"
) else (
    start "" "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Benzin ERP.lnk"
)

echo.
echo ============================================================
echo  Tayyor! Ish stolida "Benzin ERP" ikonkasi. Panel ochiladi.
echo  Login + parol: OQING.txt
echo  (Ochilmasa - ikonkani qo'lda bosing.)
echo ============================================================
pause
exit /b 0

:propan_bor
echo.
echo [XATO] Bu kompyuterda AZS ERP (propan) dasturi o'rnatilgan.
echo   Benzin ERP alohida kompyuterga o'rnatiladi. Hech narsa o'zgartirilmadi.
echo.
pause
exit /b 1
