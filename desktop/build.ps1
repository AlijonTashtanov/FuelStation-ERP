# Full Benzin ERP desktop installer build (Windows).
# Pipeline: backend+frontend -> single .exe sidecar (pkg) -> Tauri NSIS installer (with icon).
#
#   cd desktop
#   .\build.ps1            # full build
#   .\build.ps1 -Icon      # also regenerate icons from frontend/public/azs-mark.svg
#
# Output: desktop\src-tauri\target\release\bundle\nsis\Benzin ERP_<ver>_x64-setup.exe
param([switch]$Icon)

$ErrorActionPreference = "Stop"
# One builder at a time (build-guard.ps1): refuse while another build / the dev backend runs.
. (Join-Path $PSScriptRoot 'build-guard.ps1')
Assert-NoOtherBuild
# cargo / cargo-tauri are not on the default PATH.
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$here = $PSScriptRoot
$root = (Resolve-Path "$here\..").Path

Write-Host "[1/4] build backend + frontend" -ForegroundColor Cyan
Push-Location $root; npm run build; $rc = $LASTEXITCODE; Pop-Location
if ($rc -ne 0) { throw "npm run build failed (exit $rc)" }

Write-Host "[2/4] single .exe sidecar (pkg, from repo root)" -ForegroundColor Cyan
Push-Location $root; npm run build:exe; $rc = $LASTEXITCODE; Pop-Location
if ($rc -ne 0) { throw "npm run build:exe failed (exit $rc)" }
# The exe must BOOT before it is bundled (a torn pkg payload was published as 1.0.57 on 2026-11-21).
& (Join-Path $here 'verify-edge-exe.ps1') -Exe "$root\backend\dist-exe\azs-edge.exe"

Write-Host "[3/4] copy sidecar into Tauri resources" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path "$here\src-tauri\resources" | Out-Null
Copy-Item "$root\backend\dist-exe\azs-edge.exe" "$here\src-tauri\resources\azs-edge.exe" -Force
# Board firmware images (protocol v1.6): every .pbfw in desktop\dongle-fw\ ships under resources\dongle-fw\,
# next to the exe; the backend stages them on the boards after the OTA (see desktop\dongle-fw\README.md).
New-Item -ItemType Directory -Force -Path "$here\src-tauri\resources\dongle-fw" | Out-Null
Get-ChildItem "$here\src-tauri\resources\dongle-fw" -File | Remove-Item -Force
Copy-Item "$here\dongle-fw\README.md" "$here\src-tauri\resources\dongle-fw\README.md" -Force
$pbfw = Get-ChildItem "$here\dongle-fw" -Filter *.pbfw -ErrorAction SilentlyContinue
foreach ($f in $pbfw) { Copy-Item $f.FullName "$here\src-tauri\resources\dongle-fw\$($f.Name)" -Force }
Write-Host ("  board firmware images: " + $(if ($pbfw) { ($pbfw | ForEach-Object { $_.Name }) -join ", " } else { "none" })) -ForegroundColor DarkGray

if ($Icon) {
    Write-Host "[icon] regenerate from frontend\public\azs-mark.svg" -ForegroundColor Cyan
    Push-Location $here; & cargo-tauri icon "$root\frontend\public\azs-mark.svg"; Pop-Location
}

Write-Host "[4/4] Tauri build (NSIS installer + updater signature)" -ForegroundColor Cyan
# Sign updater artifacts so OTA auto-update works. Key from `tauri signer generate`
# (kept outside the repo at ~/.tauri). Without it the build still produces the
# installer, just no `.sig` -> OTA stays off.
$updaterKey = "$env:USERPROFILE\.tauri\benzin-edge-updater.key"
if (Test-Path $updaterKey) {
    # The bundler wants the key STRING (TAURI_SIGNING_PRIVATE_KEY), not _PATH. The
    # key is password-protected (an empty password makes the signer hang on a
    # prompt); the password lives next to the key, outside the repo.
    $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -Raw $updaterKey).Trim()
    $passFile = "$env:USERPROFILE\.tauri\benzin-edge-updater.pass"
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = if (Test-Path $passFile) { (Get-Content -Raw $passFile).Trim() } else { "" }
    Write-Host "  signing updates with $updaterKey" -ForegroundColor DarkGray
} else {
    Write-Host "  WARN: updater key not found ($updaterKey) - no .sig, OTA disabled" -ForegroundColor Yellow
}
Push-Location "$here\src-tauri"; & cargo-tauri build; $rc = $LASTEXITCODE; Pop-Location
if ($rc -ne 0) { throw "cargo tauri build failed (exit $rc)" }
Release-BuildLock

Write-Host ""
Write-Host "DONE -> desktop\src-tauri\target\release\bundle\nsis\Benzin ERP_1.0.0_x64-setup.exe" -ForegroundColor Green
Write-Host "        (+ '<...>-setup.exe.sig' = OTA imzo, yonida)" -ForegroundColor Gray
