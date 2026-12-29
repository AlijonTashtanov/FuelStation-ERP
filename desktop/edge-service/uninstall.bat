@echo off
title AZS ERP Edge - Uninstaller
REM Stops + removes the AzsEdge service. Leaves C:\azs-edge (DB + config) intact
REM so a reinstall keeps local data. Delete C:\azs-edge by hand to wipe fully.

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Administrator huquqi so'ralmoqda... ^(UAC oynasida YES bosing^)
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

set NSSM=C:\azs-edge\tools\nssm.exe
if not exist "%NSSM%" set NSSM=%~dp0tools\nssm.exe

if exist "%NSSM%" (
    "%NSSM%" stop AzsEdge
    "%NSSM%" remove AzsEdge confirm
    echo Service "AzsEdge" removed.
) else (
    sc stop AzsEdge
    sc delete AzsEdge
    echo Service removed via sc ^(nssm.exe not found^).
)
echo.
echo C:\azs-edge (DB + config) saqlandi. To'liq o'chirish uchun qo'lda o'chiring.
pause
