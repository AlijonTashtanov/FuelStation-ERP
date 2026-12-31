# build-guard.ps1 - dot-source it, call Assert-NoOtherBuild at the START of a build/release
# script and Release-BuildLock at its END.
#
# Why: on 2026-11-21 two builds ran at the same time (one from a terminal, one from an
# assistant shell); both wrote backend/dist-exe/azs-edge.exe, the file was torn, the torn exe
# was signed and published as 1.0.57, and every station that updated showed
# "Dastur ishga tushmadi". One builder at a time, always.
$script:BuildLock = Join-Path $PSScriptRoot 'src-tauri/target/.build.lock'

function Assert-NoOtherBuild {
  # 1) anything that writes dist/, dist-exe/ or the Tauri bundle right now
  $busy = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -match '^(cargo-tauri|cargo|rustc|makensis)\.exe$') -or
    ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'build:exe|nest (build|start)|vite build|[\\/]pkg[\\/]|node-gyp')
  }
  if ($busy) {
    $list = ($busy | ForEach-Object { "$($_.ProcessId) $($_.Name)" }) -join ', '
    throw "another build (or the dev backend) is running: $list - stop it first; never run two builds at once."
  }
  # 2) another build SCRIPT that has not reached its first spawn yet
  if (Test-Path $script:BuildLock) {
    $owner = 0
    [int]::TryParse((Get-Content $script:BuildLock -Raw).Trim(), [ref]$owner) | Out-Null
    # $PID itself = an earlier run in this very window that stopped on an error.
    if ($owner -and $owner -ne $PID -and (Get-Process -Id $owner -ErrorAction SilentlyContinue)) {
      throw "another build script holds the lock (PID $owner): $script:BuildLock"
    }
    Remove-Item $script:BuildLock -Force -ErrorAction SilentlyContinue   # stale lock of a crashed run
  }
  New-Item -ItemType Directory -Force (Split-Path $script:BuildLock) | Out-Null
  Set-Content -Path $script:BuildLock -Value $PID -Encoding ascii
}

function Release-BuildLock {
  Remove-Item $script:BuildLock -Force -ErrorAction SilentlyContinue
}
