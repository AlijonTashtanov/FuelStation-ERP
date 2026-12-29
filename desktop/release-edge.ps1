# release-edge.ps1 — one-command LOCAL edge release (free; no CI minutes, no secrets).
#
# Auto-bumps the patch version, builds azs-edge.exe (pkg) + the signed Tauri
# installer, stages the per-fillial bundle zip + OTA release, and `git add`s the
# version + bundle. You then: git commit && git push  → deploy.yml syncs it to the VPS.
#
# The signing key is read from ~/.tauri (created once with cargo-tauri signer) — so
# nothing sensitive lives in the repo or in GitHub. Run from the repo ROOT or desktop/.
#
#   Usage:  cd desktop; .\release-edge.ps1            # patch bump (1.0.6 -> 1.0.7)
#           .\release-edge.ps1 -Version 1.1.0         # explicit version
#           .\release-edge.ps1 -NoStage               # don't git-add (just build)
#           .\release-edge.ps1 -Push                  # + commit & push (full release,
#                                                     #   deploy.yml takes it from there)

param(
  [string]$Version = "",
  [switch]$NoStage,
  [switch]$Push
)

$ErrorActionPreference = "Stop"

# One builder at a time (build-guard.ps1): refuse while another build / the dev backend runs.
. (Join-Path $PSScriptRoot 'build-guard.ps1')
Assert-NoOtherBuild

# Resolve repo root (this script lives in desktop/).
$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$conf = Join-Path $PSScriptRoot "src-tauri/tauri.conf.json"

# --- 1) Version bump (regex — preserves the file's formatting) ---------------
$raw = Get-Content $conf -Raw
if ($raw -notmatch '"version":\s*"(\d+)\.(\d+)\.(\d+)"') { throw "version not found in tauri.conf.json" }
if ($Version) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "-Version must be x.y.z" }
  $new = $Version
} else {
  $new = "$($Matches[1]).$($Matches[2]).$([int]$Matches[3] + 1)"
}
$raw = $raw -replace '("version":\s*")\d+\.\d+\.\d+(")', "`${1}$new`${2}"
[IO.File]::WriteAllText($conf, $raw)
Write-Host "=== version -> $new ===" -ForegroundColor Cyan

# --- 2) Signing key (from ~/.tauri) ------------------------------------------
$keyFile  = Join-Path $env:USERPROFILE ".tauri/benzin-edge-updater.key"
$passFile = Join-Path $env:USERPROFILE ".tauri/benzin-edge-updater.pass"
if (-not (Test-Path $keyFile)) { throw "signing key not found: $keyFile" }
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $keyFile -Raw).Trim()
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = if (Test-Path $passFile) { (Get-Content $passFile -Raw).Trim() } else { "" }

# --- 3) Build exe (pkg) → resources ------------------------------------------
Set-Location $root
Write-Host "=== npm run build:exe ===" -ForegroundColor Cyan
# Native tools (npm, cargo) print progress to stderr; with ErrorActionPreference=Stop
# PowerShell 5.1 turns that into a terminating error. Relax it around native calls
# and check $LASTEXITCODE explicitly instead.
$ErrorActionPreference = 'Continue'
npm run build:exe
if ($LASTEXITCODE -ne 0) { throw "npm run build:exe failed (exit $LASTEXITCODE)" }
$ErrorActionPreference = 'Stop'
$exe = Join-Path $root "backend/dist-exe/azs-edge.exe"
if (-not (Test-Path $exe)) { throw "azs-edge.exe was not produced" }
# The exe must BOOT before it goes anywhere near the installer (torn pkg payload = 1.0.57 incident).
& (Join-Path $PSScriptRoot 'verify-edge-exe.ps1') -Exe $exe
New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot "src-tauri/resources") | Out-Null
$exeRes = Join-Path $PSScriptRoot "src-tauri/resources/azs-edge.exe"
Copy-Item $exe $exeRes -Force
if ((Get-FileHash $exe -Algorithm SHA256).Hash -ne (Get-FileHash $exeRes -Algorithm SHA256).Hash) {
  throw "resources/azs-edge.exe differs from backend/dist-exe/azs-edge.exe right after the copy - another writer is active"
}
# Board firmware images (protocol v1.6) — the same step as build.ps1: tauri.conf.json lists
# resources/dongle-fw/ (the build fails if it is missing), emptied first so only the .pbfw
# files in desktop\dongle-fw\ ship (see desktop\dongle-fw\README.md).
$fwRes = Join-Path $PSScriptRoot "src-tauri/resources/dongle-fw"
New-Item -ItemType Directory -Force $fwRes | Out-Null
Get-ChildItem $fwRes -File | Remove-Item -Force
Copy-Item (Join-Path $PSScriptRoot "dongle-fw/README.md") (Join-Path $fwRes "README.md") -Force
$pbfw = Get-ChildItem (Join-Path $PSScriptRoot "dongle-fw") -Filter *.pbfw -ErrorAction SilentlyContinue
foreach ($f in $pbfw) { Copy-Item $f.FullName (Join-Path $fwRes $f.Name) -Force }
Write-Host ("  board firmware images: " + $(if ($pbfw) { ($pbfw | ForEach-Object { $_.Name }) -join ", " } else { "none" })) -ForegroundColor DarkGray

# --- 4) Tauri build (clean stale installers first) ---------------------------
$nsis = Join-Path $PSScriptRoot "src-tauri/target/release/bundle/nsis"
if (Test-Path $nsis) { Get-ChildItem "$nsis/Benzin ERP_*_x64-setup.exe*" -EA SilentlyContinue | Remove-Item -Force -EA SilentlyContinue }
Write-Host "=== cargo tauri build ($new) ===" -ForegroundColor Cyan
Set-Location (Join-Path $PSScriptRoot "src-tauri")
$ErrorActionPreference = 'Continue'
cargo tauri build
if ($LASTEXITCODE -ne 0) { throw "cargo tauri build failed (exit $LASTEXITCODE)" }
$ErrorActionPreference = 'Stop'

# --- 5) Bundle + publish OTA -------------------------------------------------
Set-Location $PSScriptRoot
$ErrorActionPreference = 'Continue'
.\build-tauri-bundle.ps1
.\publish-edge-release.ps1
$ErrorActionPreference = 'Stop'

# --- 5b) Prune old OTA releases: keep the current + previous (N-1) version as a
#         manual-recovery safety net — a signed installer to reinstall/reference if a
#         release goes bad. NOTE: this is NOT an auto-downgrade (Tauri OTA is
#         forward-only; a true rollback ships a HIGHER version with reverted code).
#         Delete N-2 and older so the repo doesn't bloat. latest.json is kept. -------
$relDir = Join-Path $PSScriptRoot "releases"
if (Test-Path $relDir) {
  Get-ChildItem $relDir -Directory |
    Sort-Object { try { [version]$_.Name } catch { [version]'0.0.0' } } -Descending |
    Select-Object -Skip 2 |
    ForEach-Object { Write-Host "  prune old release $($_.Name)" -ForegroundColor DarkGray; Remove-Item $_.FullName -Recurse -Force }
}
Release-BuildLock

# --- 6) Stage for commit (or full commit+push with -Push) --------------------
if ($Push) {
  Set-Location $root
  git add "desktop/src-tauri/tauri.conf.json" "desktop/azs-edge-tauri-ready.zip" "desktop/releases"
  $ErrorActionPreference = 'Continue'
  # Pathspec-scoped commit: ONLY the release files go in, even if something
  # unrelated happens to be staged.
  git commit -m "edge $new" -- "desktop/src-tauri/tauri.conf.json" "desktop/azs-edge-tauri-ready.zip" "desktop/releases"
  if ($LASTEXITCODE -ne 0) { throw "git commit failed (exit $LASTEXITCODE)" }
  git push origin master
  if ($LASTEXITCODE -ne 0) { throw "git push failed - release is committed LOCALLY; pull/rebase then push manually" }
  $ErrorActionPreference = 'Stop'
  Write-Host "`n=== pushed edge $new -> deploy.yml deploys the VPS + runs the OTA smoke-test; stations install it via Settings -> Yangilash (no automatic popup) ===" -ForegroundColor Green
} elseif (-not $NoStage) {
  Set-Location $root
  git add "desktop/src-tauri/tauri.conf.json" "desktop/azs-edge-tauri-ready.zip" "desktop/releases"
  Write-Host "`n=== staged: version + bundle + OTA release. Now:  git commit -m ""edge $new"" && git push ===" -ForegroundColor Green
} else {
  Write-Host "`n=== built $new (not staged) ===" -ForegroundColor Green
}
