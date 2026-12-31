# verify-edge-exe.ps1 - prove a freshly built benzin-edge.exe is a WORKING binary before it is
# bundled or published. Called by release-edge.ps1 / build.ps1 right after `npm run build:exe`;
# also usable by hand:  .\verify-edge-exe.ps1 -Exe ..\backend\dist-exe\benzin-edge.exe
#
# What it proves (2026-11-21 incident: two concurrent builds tore the published 1.0.57 exe -
# the pkg prelude was garbled and every station that updated showed "Dastur ishga tushmadi"):
#   1) the pkg payload is intact - a torn prelude dies at once with "SyntaxError … readPrelude"
#   2) the native addons load and the app boots: HTTP 200 on / inside an ISOLATED temp dir
#      (throwaway SQLCipher DB, dummy secrets, SYNC_ROLE=off, NODE_ENV unset like the launcher)
# Nothing it does touches the installed station app or its data.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [int]$Port = 3977,
  [int]$TimeoutSec = 90
)
$ErrorActionPreference = 'Stop'

$Exe = (Resolve-Path $Exe).Path
if (-not (Test-Path $Exe)) { throw "verify: exe not found: $Exe" }
$listening = netstat -ano 2>$null | Select-String -Pattern (":" + $Port + "\s.*LISTENING")
if ($listening) { throw "verify: port $Port is busy on this PC - pass -Port <free port>" }

$dir = Join-Path $env:TEMP ("azs-edge-verify-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $dir | Out-Null
$vars = @{
  DB_DRIVER          = 'sqlcipher'
  DB_FILE            = (Join-Path $dir 'edge.db')
  MULTI_TENANT       = 'false'
  SYNC_ROLE          = 'off'
  COOKIE_SECURE      = 'false'
  PORT               = "$Port"
  CONFIG_ENC_KEY     = 'verify-only-key-0123456789abcdefghijklmnop'
  JWT_ACCESS_SECRET  = 'verify-access-0123456789abcdefghijklmnopqrstuv'
  JWT_REFRESH_SECRET = 'verify-refresh-9876543210zyxwvutsrqponmlkjihg'
}
$saved = @{}
foreach ($k in $vars.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $vars[$k]) }
# The Tauri launcher never sets NODE_ENV; under "production" weak dummy config is fatal.
$savedNodeEnv = $env:NODE_ENV
Remove-Item Env:\NODE_ENV -ErrorAction SilentlyContinue

$outFile = Join-Path $dir 'stdout.txt'
$errFile = Join-Path $dir 'stderr.txt'
$proc = Start-Process -FilePath $Exe -WorkingDirectory $dir -RedirectStandardOutput $outFile -RedirectStandardError $errFile -PassThru -WindowStyle Hidden
try {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $ok = $false
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { break }
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:" + $Port + "/") -TimeoutSec 3
      if ([int]$r.StatusCode -eq 200) { $ok = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  # The exe still holds stderr.txt open while it runs: stop it first (the check is over), then read.
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; $proc.WaitForExit(5000) | Out-Null }
  $errText = ''
  if (Test-Path $errFile) {
    $fs = [IO.File]::Open($errFile, 'Open', 'Read', 'ReadWrite'); $sr = New-Object IO.StreamReader($fs)
    try { $errText = $sr.ReadToEnd() } finally { $sr.Close() }
  }
  $errHead = $errText.Substring(0, [Math]::Min(500, $errText.Length))
  if ($errText -match 'SyntaxError|readPrelude') {
    throw "verify FAILED: $Exe is a torn/corrupt pkg binary (do NOT publish):`n$errHead"
  }
  if (-not $ok) {
    throw "verify FAILED: $Exe gave no HTTP 200 on :$Port within $TimeoutSec s (exited=$($proc.HasExited)):`n$errHead"
  }
  Write-Host ("  verify OK: " + $Exe + " boots (HTTP 200 on :" + $Port + ")") -ForegroundColor Green
} finally {
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 800 }
  foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
  if ($null -ne $savedNodeEnv) { $env:NODE_ENV = $savedNodeEnv }
  Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
}
