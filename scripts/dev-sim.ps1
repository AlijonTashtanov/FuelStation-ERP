# Benzin ERP — local demo run: ONE process on http://localhost:3001 serving the
# API and the built web app, with an embedded SQLite database and SIMULATED
# pumps (no MySQL, no COM ports, no real dispenser needed).
#
#   powershell -ExecutionPolicy Bypass -File scripts\dev-sim.ps1            # run
#   powershell -ExecutionPolicy Bypass -File scripts\dev-sim.ps1 -Rebuild   # rebuild first
#
# Data lives in .dev-data\ (git-ignored): the database and the locally generated
# keys that encrypt it. Delete that folder to start from an empty station.
# Login: admin-azs-1 / Admin@12345
#
# REAL DISPENSER on the bench (USB<->RS-485 adapter, Wayne DART):
#   powershell -ExecutionPolicy Bypass -File scripts\dev-sim.ps1 -RealPumps
# keeps a SEPARATE database (.dev-data\benzin-real.db), opens real COM ports
# instead of virtual pumps, and logs every DART frame in hex (DART_TRACE).
param([switch]$Rebuild, [switch]$RealPumps, [int]$Port = 3001)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $root '.dev-data'
New-Item -ItemType Directory -Force $data | Out-Null

if ($Rebuild -or -not (Test-Path (Join-Path $root 'backend\dist\main.js')) -or -not (Test-Path (Join-Path $root 'frontend\dist\index.html'))) {
  Push-Location $root
  try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw 'build failed' }
  } finally { Pop-Location }
}

# Keys are generated once and kept beside the database: the same key must be
# used on every start or the encrypted database cannot be reopened.
$keyFile = Join-Path $data 'dev-keys.json'
if (-not (Test-Path $keyFile)) {
  $rand = { -join ((1..48) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) }) }
  @{ CONFIG_ENC_KEY = (& $rand); JWT_ACCESS_SECRET = (& $rand); JWT_REFRESH_SECRET = (& $rand) } |
    ConvertTo-Json | Out-File -Encoding utf8 $keyFile
}
$keys = Get-Content $keyFile -Raw | ConvertFrom-Json

$envs = @{
  NODE_ENV                 = 'development'
  PORT                     = "$Port"
  # DB_DRIVER is read at module-import time, so it must be a PROCESS env var
  # (a backend\.env entry would be read too late).
  DB_DRIVER                = 'sqlcipher'
  DB_FILE                  = (Join-Path $data 'benzin-dev.db')
  # A *_azs_erp name listed in SIMULATED_TENANTS gives every nozzle a virtual pump.
  DB_DATABASE              = 'benzindev_azs_erp'
  SIMULATED_TENANTS        = 'benzindev'
  SIMULATED_FILL_LPS       = '1'
  MULTI_TENANT             = 'false'
  SYNC_ROLE                = 'off'
  LICENSE_ENFORCE          = 'off'
  CONFIG_ENC_KEY           = $keys.CONFIG_ENC_KEY
  JWT_ACCESS_SECRET        = $keys.JWT_ACCESS_SECRET
  JWT_REFRESH_SECRET       = $keys.JWT_REFRESH_SECRET
  BOOTSTRAP_ADMIN_PASSWORD = 'Admin@12345'
  COOKIE_SECURE            = 'false'
  COOKIE_DOMAIN            = 'localhost'
  CORS_ORIGINS             = "http://localhost:$Port"
}
if ($RealPumps) {
  # Real ports: no virtual pumps, its own database, full wire trace.
  $envs.DB_FILE = (Join-Path $data 'benzin-real.db')
  $envs.DB_DATABASE = 'benzinreal'
  $envs.Remove('SIMULATED_TENANTS')
  $envs.DART_TRACE = 'on'
  Remove-Item Env:SIMULATED_TENANTS -ErrorAction SilentlyContinue
}
foreach ($k in $envs.Keys) { Set-Item -Path "env:$k" -Value $envs[$k] }

$mode = if ($RealPumps) { 'REAL pumps, DART trace on' } else { 'demo, simulated pumps' }
Write-Host "Benzin ERP ($mode) -> http://localhost:$Port   login: admin-azs-1 / Admin@12345"
Set-Location (Join-Path $root 'backend')
node dist/main.js
