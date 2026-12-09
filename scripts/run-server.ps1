<#
.SYNOPSIS
  Runs the StockCounter server and keeps it running: restarts it when it exits, and writes its output to a log file.

.DESCRIPTION
  This is what the scheduled task made by install-service.ps1 starts (at boot or at logon). You can also run it
  yourself from a PowerShell window to see how the server behaves under supervision.

  - Starts `node apps\server\dist\server.js` (exactly what `npm start` runs) with NODE_ENV=production.
  - Appends everything the server prints to  DATA_DIR\logs\server-YYYYMMDD.log  (DATA_DIR comes from .env).
  - When the server exits for ANY reason it is started again after a short pause. A server that dies within seconds
    is retried more and more slowly (up to 2 minutes) so a broken installation does not spin the CPU.
  - Log files older than -KeepLogDays days are deleted (the ollama-*.log files of earlier versions too).
  - The app no longer uses Ollama or any AI: this script does not start or watch it any more.

  Stop it with  Stop-ScheduledTask -TaskName StockCounter  (or close the window if you started it by hand).
  Nothing here changes Windows settings.

.PARAMETER NodePath
  Full path of node.exe. Default: the node that is on the PATH.
.PARAMETER KeepLogDays
  How many days of log files to keep (default 14).
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$NodePath,
  [int]$KeepLogDays = 14
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

# --- helpers -------------------------------------------------------------------------------------------------
function Get-DotEnvValue {
  param([string]$Name)
  $file = Join-Path $repoRoot '.env'
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  foreach ($line in Get-Content -LiteralPath $file) {
    if ($line -match '^\s*#' -or $line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { continue }
    if ($Matches[1] -eq $Name) {
      $value = $Matches[2].Trim()
      if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      return $value
    }
  }
  return $null
}

function Resolve-DataDir {
  $value = $env:DATA_DIR
  if (-not $value) { $value = Get-DotEnvValue 'DATA_DIR' }
  if (-not $value) { return (Join-Path $env:USERPROFILE 'StockCounter-data') }
  if ([System.IO.Path]::IsPathRooted($value)) { return $value }
  return [System.IO.Path]::GetFullPath((Join-Path $repoRoot $value))
}

function Add-LogLine {
  param([string]$File, [string]$Message)
  $line = '{0:yyyy-MM-dd HH:mm:ss} [run-server] {1}' -f (Get-Date), $Message
  Write-Host $line
  if ($WhatIfPreference) { return }
  # A log that cannot be written (open in another program) must never stop the supervisor.
  try { Add-Content -LiteralPath $File -Value $line -Encoding UTF8 } catch { Write-Host "(could not write $File)" }
}

function Write-Log {
  param([string]$Message)
  Add-LogLine $script:logFile $Message
}

# --- set-up --------------------------------------------------------------------------------------------------
$dataDir = Resolve-DataDir
$logDir = Join-Path $dataDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$script:logFile = Join-Path $logDir ('server-{0:yyyyMMdd}.log' -f (Get-Date))
if (-not $NodePath) {
  $found = Get-Command node -ErrorAction SilentlyContinue
  if ($found) { $NodePath = $found.Source }
}
$entry = Join-Path $repoRoot 'apps\server\dist\server.js'
$webIndex = Join-Path $repoRoot 'apps\web\dist\index.html'

if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  Write-Log 'Node.js was not found. Install Node.js 22.13 or newer and try again.'
  exit 2
}
if (-not (Test-Path -LiteralPath $entry) -or -not (Test-Path -LiteralPath $webIndex)) {
  Write-Log "The app is not built yet ($entry or $webIndex is missing). Run:  npm run build"
  Start-Sleep -Seconds 60
  exit 2
}
if (-not $PSCmdlet.ShouldProcess("$NodePath $entry", 'Start and supervise the server')) { exit 0 }

$env:NODE_ENV = 'production'
# Tells the server that it is started again when it exits: the Settings page then offers "Restart server".
$env:STOCKCOUNTER_SUPERVISED = '1'
$delay = 5
Write-Log "Supervising the server. node: $NodePath   data: $dataDir   logs: $logDir"

# --- supervise -----------------------------------------------------------------------------------------------
while ($true) {
  # Rotate: delete old logs once per (re)start.
  Get-ChildItem -LiteralPath $logDir -File -ErrorAction SilentlyContinue |
    Where-Object { ($_.Name -like 'server-*.log' -or $_.Name -like 'ollama-*.log') -and $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepLogDays) } |
    Remove-Item -Force -ErrorAction SilentlyContinue
  $script:logFile = Join-Path $logDir ('server-{0:yyyyMMdd}.log' -f (Get-Date))

  $started = Get-Date
  Write-Log 'Starting the server.'
  # cmd.exe appends stdout and stderr of node to the log file (Start-Process cannot append).
  # The whole command is wrapped in one more pair of quotes: cmd strips the outer pair when a command line starts
  # with a quote, and the paths inside need theirs (spaces in a user name, for example).
  $command = '""{0}" "{1}" >> "{2}" 2>&1"' -f $NodePath, $entry, $script:logFile
  $process = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $command -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru
  $null = $process.Handle   # keeps ExitCode readable after the process ends
  $process.WaitForExit()
  $seconds = [int]((Get-Date) - $started).TotalSeconds
  Write-Log ('The server exited with code {0} after {1} s.' -f $process.ExitCode, $seconds)

  if ($seconds -ge 30) { $delay = 5 } else { $delay = [Math]::Min($delay * 2, 120) }
  Write-Log "Restarting in $delay s."
  Start-Sleep -Seconds $delay
}
