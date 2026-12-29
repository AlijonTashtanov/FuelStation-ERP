# =============================================================================
# AZS ERP Edge - Windows service installer  (REPLACES the legacy azs-agent)
#
# Run via install.bat (double-click). It self-elevates and calls this script.
# Idempotent: safe to re-run (reinstalls the service cleanly).
#
# The edge is a SINGLE self-contained exe (azs-edge.exe) - no Node, no npm.
# Target install location is fixed: C:\azs-edge
#   - config:  C:\azs-edge\.env            (admin-generated, branch config)
#   - db:      C:\azs-edge\azs-edge.db     (+ azs-edge.db.salt)  encrypted, local
#   - logs:    C:\azs-edge\log\edge.log / error.log
#   - service: "AzsEdge" -> auto-start on boot, background, auto-restart
#
# ASCII-only (PowerShell 5.1 reads BOM-less scripts as ANSI).
# =============================================================================

$ServiceName = 'AzsEdge'
$Target      = 'C:\azs-edge'

function Info($m) { Write-Host "[setup] $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "[ ok  ] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[warn ] $m" -ForegroundColor Yellow }

try {
    $ErrorActionPreference = 'Stop'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $SourceDir = $PSScriptRoot
    Info "Source folder:  $SourceDir"
    Info "Install target: $Target"

    # --- 1. Make C:\azs-edge and copy the bundle there (if not already) ------
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    $srcFull = [IO.Path]::GetFullPath($SourceDir).TrimEnd('\')
    $tgtFull = [IO.Path]::GetFullPath($Target).TrimEnd('\')
    if ($srcFull -ne $tgtFull) {
        Info "Copying bundle into $Target ..."
        # Copy everything EXCEPT .env and the local DB (applied/preserved below).
        $rcArgs = @($SourceDir, $Target, '/E',
                    '/XF', '.env', 'azs-edge.db', 'azs-edge.db.salt',
                    '/XD', (Join-Path $SourceDir 'log'),
                    '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/NS', '/NC')
        & robocopy @rcArgs | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "robocopy failed (code $LASTEXITCODE) copying to $Target." }
        # The bundle .env (admin-generated: SYNC_* / STATION_TOKEN / CONFIG_ENC_KEY
        # / keys) is the source of truth. ALWAYS apply it, so installing a
        # DIFFERENT branch's bundle re-points this monoblock to that branch.
        $srcEnv = Join-Path $SourceDir '.env'
        $tgtEnv = Join-Path $Target '.env'
        if (Test-Path $srcEnv) {
            $replacing = Test-Path $tgtEnv
            Copy-Item $srcEnv $tgtEnv -Force
            if ($replacing) { Warn "Replaced .env with this bundle's config (new branch / settings)." }
            else            { Ok    "Applied bundle .env." }
        }
        Ok "Bundle copied."
    } else {
        Ok "Already running from the target folder."
    }

    $InstallDir = $Target
    $LogDir     = Join-Path $InstallDir 'log'
    $ToolsDir   = Join-Path $InstallDir 'tools'
    $EdgeExe    = Join-Path $InstallDir 'azs-edge.exe'
    $EnvFile    = Join-Path $InstallDir '.env'
    $EnvExample = Join-Path $InstallDir '.env.example'
    $StdoutLog  = Join-Path $LogDir 'edge.log'
    $StderrLog  = Join-Path $LogDir 'error.log'

    New-Item -ItemType Directory -Force -Path $LogDir   | Out-Null
    New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
    if (-not (Test-Path $EdgeExe)) { throw "azs-edge.exe not found in $InstallDir - the bundle is incomplete." }
    Ok "Edge exe: $EdgeExe"

    # --- 2. .env ------------------------------------------------------------
    if (-not (Test-Path $EnvFile)) {
        if (Test-Path $EnvExample) {
            Copy-Item $EnvExample $EnvFile -Force
            Warn ".env created from .env.example - EDIT $EnvFile before the service can start."
        } else {
            Warn ".env missing - the edge will not start until you create $EnvFile."
        }
    } else {
        Ok ".env present."
    }
    # Lock the .env (holds STATION_TOKEN + keys): only SYSTEM + Administrators.
    if (Test-Path $EnvFile) {
        & icacls $EnvFile /inheritance:r /grant:r '*S-1-5-18:(R)' '*S-1-5-32-544:(F)' | Out-Null
        if ($LASTEXITCODE -eq 0) { Ok ".env locked (SYSTEM + Administrators only)." }
        else { Warn "Could not harden .env permissions (icacls exit $LASTEXITCODE)." }
    }

    # --- 3. NSSM (service manager) -----------------------------------------
    $arch = if ([Environment]::Is64BitOperatingSystem) { 'win64' } else { 'win32' }
    $Nssm = Join-Path $ToolsDir 'nssm.exe'
    if (-not (Test-Path $Nssm)) {
        Info "Downloading NSSM..."
        $zip = Join-Path $env:TEMP 'nssm.zip'
        $tmp = Join-Path $env:TEMP 'nssm_extract'
        try { Invoke-WebRequest -Uri 'https://nssm.cc/release/nssm-2.24.zip' -OutFile $zip }
        catch { throw "NSSM download failed. Restore internet, or place nssm.exe ($arch) into $ToolsDir and re-run. ($($_.Exception.Message))" }
        if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
        Expand-Archive -Path $zip -DestinationPath $tmp -Force
        $found = Get-ChildItem -Path $tmp -Recurse -Filter 'nssm.exe' |
                 Where-Object { $_.FullName -match "\\$arch\\" } | Select-Object -First 1
        if (-not $found) { throw "nssm.exe ($arch) not found inside the archive." }
        Copy-Item $found.FullName $Nssm -Force
        Remove-Item $zip -Force; Remove-Item $tmp -Recurse -Force
        Ok "NSSM ready: $Nssm"
    } else {
        Ok "NSSM present: $Nssm"
    }

    # --- 4. Duplicate check + (re)install ----------------------------------
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        Warn "Service '$ServiceName' exists - removing for a clean reinstall..."
        & $Nssm stop   $ServiceName | Out-Null
        & $Nssm remove $ServiceName confirm | Out-Null
        Start-Sleep -Seconds 2
        Ok "Old service removed."
    }

    Info "Registering service '$ServiceName'..."
    & $Nssm install $ServiceName $EdgeExe | Out-Null
    & $Nssm set $ServiceName AppDirectory   $InstallDir | Out-Null   # .env + db read from here
    & $Nssm set $ServiceName DisplayName    'AZS ERP Edge' | Out-Null
    & $Nssm set $ServiceName Description     'AZS ERP offline edge: local encrypted DB + COM pumps + cloud sync.' | Out-Null
    & $Nssm set $ServiceName Start           SERVICE_AUTO_START | Out-Null
    & $Nssm set $ServiceName AppStdout       $StdoutLog | Out-Null
    & $Nssm set $ServiceName AppStderr       $StderrLog | Out-Null
    & $Nssm set $ServiceName AppRotateFiles  1 | Out-Null
    & $Nssm set $ServiceName AppRotateOnline 1 | Out-Null
    & $Nssm set $ServiceName AppRotateBytes  10485760 | Out-Null
    & $Nssm set $ServiceName AppExit Default Restart | Out-Null
    & $Nssm set $ServiceName AppRestartDelay 3000 | Out-Null
    & $Nssm set $ServiceName AppThrottle     5000 | Out-Null
    Ok "Service registered: auto-start, background, auto-restart, file logging."

    # --- 5. Start -----------------------------------------------------------
    Info "Starting service..."
    & $Nssm start $ServiceName | Out-Null
    Start-Sleep -Seconds 3
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue

    # Read PORT from .env for the URL hint (default 3001).
    $port = '3001'
    if (Test-Path $EnvFile) {
        $m = Select-String -Path $EnvFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
        if ($m) { $port = $m.Matches[0].Groups[1].Value }
    }

    if ($svc -and $svc.Status -eq 'Running') {
        Ok "Service '$ServiceName' is RUNNING (background)."
        Ok "Open the panel:  http://localhost:$port"
    } else {
        $st = if ($svc) { $svc.Status } else { 'not found' }
        Warn "Service status: $st. End of error.log:"
        if (Test-Path $StderrLog) { Get-Content $StderrLog -Tail 15 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray } }
        Warn "Most common cause: .env not configured. Re-download the branch bundle and run install.bat again."
    }

    Write-Host ''
    Ok 'Done.'
    Write-Host "  Install dir: $InstallDir" -ForegroundColor Gray
    Write-Host "  Panel:       http://localhost:$port" -ForegroundColor Gray
    Write-Host "  Logs:        $StdoutLog / $StderrLog" -ForegroundColor Gray
    Write-Host "  Config:      $EnvFile" -ForegroundColor Gray
    Write-Host "  Manage:      sc start AzsEdge | sc stop AzsEdge | services.msc" -ForegroundColor Gray
    Write-Host "  Uninstall:   run uninstall.bat" -ForegroundColor Gray
}
catch {
    Write-Host ''
    Write-Host "[FAIL] $($_.Exception.Message)" -ForegroundColor Red
    if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace -ForegroundColor DarkRed }
}
finally {
    Write-Host ''
    Read-Host 'Press Enter to close this window'
}
