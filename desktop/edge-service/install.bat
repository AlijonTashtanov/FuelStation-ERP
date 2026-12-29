@echo off
title AZS ERP Edge - Installer
REM ============================================================
REM  AZS ERP Edge (monoblock) - one-click installer
REM  Double-click this file. A UAC prompt appears -> click YES.
REM  An Administrator window opens and stays open until finished.
REM ============================================================

REM --- Re-launch as Administrator if not already elevated ---
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Administrator huquqi so'ralmoqda... ^(UAC oynasida YES bosing^)
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

REM --- Elevated from here on ---
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"

echo.
echo ============================================================
echo  Installer finished. Review the messages above.
echo ============================================================
pause
