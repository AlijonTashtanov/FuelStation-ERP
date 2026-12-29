# build-tauri-bundle.ps1 - assemble the per-fillial EDGE GUI APP bundle base.
#
# Produces  azs-edge-tauri-ready.zip = azs-edge-app/ { Benzin ERP_*-setup.exe +
# install.bat + .env.example }  and copies it to azs-erp-admin/assets/edge/
# (the admin injects a per-branch .env on download). This is the Tauri/icon
# counterpart of build-edge-bundle.ps1 (the headless NSSM bundle).
#
#   cd desktop
#   .\build-tauri-bundle.ps1            # uses the existing NSIS installer
#   .\build-tauri-bundle.ps1 -Build     # full rebuild first (build.ps1 → signed installer)
#
# NOTE: ~140 MB → not committed; copied to admin assets for local runs, placed on
# the server out-of-band (or EDGE_TAURI_BUNDLE_ZIP).
param([switch]$Build, [string]$OutDir)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = (Resolve-Path "$here\..").Path
$nsisDir = Join-Path $here 'src-tauri\target\release\bundle\nsis'

if ($Build) {
    Write-Host "[build] full Tauri build (build.ps1)" -ForegroundColor Cyan
    & (Join-Path $here 'build.ps1')
}

$setup = Get-ChildItem -Path $nsisDir -Filter 'Benzin ERP_*_x64-setup.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $setup) { throw "Installer not found in $nsisDir (run with -Build first)." }

Write-Host "[stage] $($setup.Name)" -ForegroundColor Cyan
$stage = Join-Path $env:TEMP "azs-edge-app-$PID"
$pkg = Join-Path $stage 'azs-edge-app'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $pkg | Out-Null
Copy-Item $setup.FullName (Join-Path $pkg $setup.Name) -Force
foreach ($f in @('install.bat', '.env.example')) {
    Copy-Item (Join-Path $here "edge-app\$f") (Join-Path $pkg $f) -Force
}

Write-Host "[zip] forward-slash entries" -ForegroundColor Cyan
$out = Join-Path $here 'azs-edge-tauri-ready.zip'
if (Test-Path $out) { Remove-Item $out -Force }
Add-Type -AssemblyName System.IO.Compression | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
$za = [System.IO.Compression.ZipFile]::Open($out, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($f in Get-ChildItem -Recurse -File -LiteralPath $stage) {
        $rel = $f.FullName.Substring($stage.Length).TrimStart('\').Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($za, $f.FullName, $rel) | Out-Null
    }
} finally {
    $za.Dispose()
}
Remove-Item $stage -Recurse -Force

# The zip STAYS in azs-erp (desktop/). The admin reads it via EDGE_TAURI_BUNDLE_ZIP
# — no copy into the admin repo. -OutDir also drops it in a shared location.
if ($OutDir) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    Copy-Item $out (Join-Path $OutDir 'azs-edge-tauri-ready.zip') -Force
    Write-Host "copied to: $((Resolve-Path (Join-Path $OutDir 'azs-edge-tauri-ready.zip')).Path)" -ForegroundColor Green
}
$size = [math]::Round((Get-Item $out).Length / 1MB, 1)
Write-Host "DONE -> $out ($size MB)" -ForegroundColor Green
Write-Host "Admin .env:  EDGE_TAURI_BUNDLE_ZIP=$(if ($OutDir) { Join-Path $OutDir 'azs-edge-tauri-ready.zip' } else { $out })" -ForegroundColor Gray
