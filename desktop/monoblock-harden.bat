@echo off
title AZS Monoblok 24/7 Hardening
:: ============================================================
::  AZS ERP - Monoblok 24/7 hardening
::  O'ng tugma -> "Run as administrator" bilan oching.
::
::  Nima qiladi:
::   - Quvvat: High Performance, uyqu/standby/disk/monitor o'chirilgan
::   - USB selective suspend OFF (USB-serial adapter port tashlamasin)
::   - Windows Update: avtomatik o'rnatma/reboot yo'q (qo'lda boshqariladi)
::
::  Eslatma: policy kalitlari Windows Pro/Enterprise'da to'liq ishlaydi.
:: ============================================================

:: --- Administrator tekshiruvi ---
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo [XATO] Administrator huquqi kerak!
  echo Bu faylni o'ng tugma bosib "Run as administrator" bilan oching.
  pause
  exit /b 1
)

echo === 1/3  Quvvat rejimi: High Performance, uyqu yo'q ===
powercfg -setactive SCHEME_MIN
powercfg -change -standby-timeout-ac 0
powercfg -change -disk-timeout-ac 0
powercfg -change -monitor-timeout-ac 0
powercfg -change -hibernate-timeout-ac 0

echo === 2/3  USB selective suspend OFF (adapter port tashlamasin) ===
powercfg -setacvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0
powercfg -setdcvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0
powercfg -setactive SCHEME_CURRENT

echo === 3/3  Windows Update: kutilmagan reboot yo'q ===
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU" /v NoAutoUpdate /t REG_DWORD /d 0 /f >nul
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU" /v AUOptions /t REG_DWORD /d 2 /f >nul
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU" /v NoAutoRebootWithLoggedOnUsers /t REG_DWORD /d 1 /f >nul
gpupdate /force

echo.
echo === TAYYOR ===
echo - High Performance + uyqu o'chirildi
echo - USB selective suspend OFF
echo - Windows Update: avtomatik o'rnatma/reboot yo'q
echo.
echo Eslatma: COM29 fizik muammosi (timeoutlarning 98%%) alohida tekshiriladi.
pause
