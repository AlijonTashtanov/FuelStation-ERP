# publish-edge-release.ps1 - publish the current Tauri build as an OTA release.
#
# Copies the SIGNED installer + .sig into azs-erp-admin/assets/edge/releases/<ver>/
# and writes latest.json, so installed monobloks auto-update (Tauri updater hits
# /api/edge/update). The build MUST be signed (build.ps1 with the updater key).
#
#   cd desktop
#   .\publish-edge-release.ps1            # publish the built version
#   .\publish-edge-release.ps1 -Disable   # kill-switch: stop serving updates (rollback)
#
# After running: commit/scp azs-erp-admin/assets/edge/releases/ to the server +
# restart azs-erp-admin.
param([switch]$Disable, [string]$OutDir)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = (Resolve-Path "$here\..").Path
$nsisDir = Join-Path $here 'src-tauri\target\release\bundle\nsis'

$setup = Get-ChildItem -Path $nsisDir -Filter 'Benzin ERP_*_x64-setup.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $setup) { throw "Installer not found in $nsisDir - build first (build.ps1)." }
$sig = "$($setup.FullName).sig"
if (-not (Test-Path $sig)) { throw "Signature not found ($sig). Build with the updater key so OTA is signed (build.ps1)." }

$conf = Get-Content -Raw (Join-Path $here 'src-tauri\tauri.conf.json') | ConvertFrom-Json
$version = $conf.version

# Releases STAY in azs-erp (desktop/releases/). Admin serves them via EDGE_RELEASES_DIR.
# -OutDir writes to a shared location instead.
$relDir = if ($OutDir) { $OutDir } else { Join-Path $here 'releases' }
$verDir = Join-Path $relDir $version
New-Item -ItemType Directory -Force -Path $verDir | Out-Null
Copy-Item $setup.FullName (Join-Path $verDir $setup.Name) -Force
Copy-Item $sig (Join-Path $verDir "$($setup.Name).sig") -Force

$manifest = [ordered]@{
    version  = $version
    file     = $setup.Name
    notes    = "Benzin ERP edge $version"
    pub_date = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    enabled  = (-not $Disable.IsPresent)
}
# BOM-less UTF-8: PS5.1's `Set-Content -Encoding utf8` writes a BOM, which Node's
# JSON.parse on the admin rejects — the feed would silently serve 204 to every station.
[IO.File]::WriteAllText((Join-Path $relDir 'latest.json'), ($manifest | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

Write-Host "Published $version -> $verDir  (enabled=$(-not $Disable.IsPresent))" -ForegroundColor Green
Write-Host "Admin .env:  EDGE_RELEASES_DIR=$relDir" -ForegroundColor Gray
Write-Host "Deploy this releases/ dir to the server (scp) + restart admin." -ForegroundColor Gray
