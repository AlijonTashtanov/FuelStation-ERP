# build-edge-bundle.ps1 - assemble the one-click EDGE service bundle.
#
# Produces  azs-edge-ready.zip  =  azs-edge/  { azs-edge.exe + install.bat +
# setup.ps1 + uninstall.bat + .env.example + tools/ }  and copies it to
# azs-erp-admin/assets/edge/ (which the admin panel injects a per-branch .env
# into on download). This is the EDGE equivalent of azs-agent/build-zip.ps1 and
# REPLACES the agent bundle.
#
#   cd desktop
#   .\build-edge-bundle.ps1            # uses an existing backend\dist-exe\benzin-edge.exe
#   .\build-edge-bundle.ps1 -Build     # also (re)builds the exe (npm run build:exe)
#
# NOTE: the exe is ~140 MB, so azs-edge-ready.zip is NOT committed to git. The
# build copies it to the admin assets dir for local runs; on the server place it
# at assets/edge/azs-edge-ready.zip (or point EDGE_BUNDLE_ZIP at it).
param([switch]$Build, [string]$OutDir)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = (Resolve-Path "$here\..").Path
$exe  = Join-Path $root 'backend\dist-exe\benzin-edge.exe'

if ($Build -or -not (Test-Path $exe)) {
    Write-Host "[1/3] building benzin-edge.exe (npm run build:exe)" -ForegroundColor Cyan
    Push-Location $root; npm run build:exe; Pop-Location
}
if (-not (Test-Path $exe)) { throw "benzin-edge.exe not found at $exe (run with -Build)." }

Write-Host "[2/3] staging bundle" -ForegroundColor Cyan
$stage = Join-Path $env:TEMP "azs-edge-bundle-$PID"
$pkg   = Join-Path $stage 'azs-edge'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $pkg 'tools') | Out-Null

Copy-Item $exe (Join-Path $pkg 'azs-edge.exe') -Force
foreach ($f in @('install.bat', 'setup.ps1', 'uninstall.bat', '.env.example')) {
    Copy-Item (Join-Path $here "edge-service\$f") (Join-Path $pkg $f) -Force
}
# Pre-bundle nssm.exe if it sits next to this script (else setup.ps1 downloads it).
$localNssm = Join-Path $here 'edge-service\tools\nssm.exe'
if (Test-Path $localNssm) { Copy-Item $localNssm (Join-Path $pkg 'tools\nssm.exe') -Force }

Write-Host "[3/3] zipping + copying to admin assets" -ForegroundColor Cyan
$out = Join-Path $here 'azs-edge-ready.zip'
if (Test-Path $out) { Remove-Item $out -Force }
Add-Type -AssemblyName System.IO.Compression | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
# Build entries by hand with FORWARD-SLASH names. (PS 5.1's .NET Framework
# CreateFromDirectory writes backslash separators, which are non-standard and
# break extraction + the admin .env-injection's prefix detection.)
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

# The zip STAYS in azs-erp (desktop/). The admin reads it via EDGE_BUNDLE_ZIP — no
# copy into the admin repo. -OutDir also drops it in a shared location.
if ($OutDir) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    Copy-Item $out (Join-Path $OutDir 'azs-edge-ready.zip') -Force
    Write-Host "copied to: $((Resolve-Path (Join-Path $OutDir 'azs-edge-ready.zip')).Path)" -ForegroundColor Green
}
Write-Host "Admin .env:  EDGE_BUNDLE_ZIP=$(if ($OutDir) { Join-Path $OutDir 'azs-edge-ready.zip' } else { $out })" -ForegroundColor Gray
$size = [math]::Round((Get-Item $out).Length / 1MB, 1)
Write-Host "DONE -> $out ($size MB). Restart azs-erp-admin to serve the new bundle." -ForegroundColor Green
