<#
.SYNOPSIS
  Looks at this PC and tells you whether it is ready to be the StockCounter server. READ ONLY: it changes nothing.

.DESCRIPTION
  Checks and prints OK / WARN / INFO lines for: Node.js, the build, the data folder and its free space, the database,
  the newest backup, the scheduled task, the firewall rules, the Wi-Fi network profile, the power settings (sleep,
  lid), whether the server answers, and the addresses phones should use.
  Nothing is installed, started or changed. Run it any time:  .\scripts\check-host.ps1

.PARAMETER TaskName
  Name of the scheduled task. Default: StockCounter.
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'StockCounter'
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
$script:warnings = 0

function Show {
  param([ValidateSet('OK', 'WARN', 'INFO')][string]$Level, [string]$Text)
  $color = switch ($Level) { 'OK' { 'Green' } 'WARN' { 'Yellow' } default { 'Gray' } }
  if ($Level -eq 'WARN') { $script:warnings += 1 }
  Write-Host ('[{0,-4}] {1}' -f $Level, $Text) -ForegroundColor $color
}

function Get-DotEnvValue {
  param([string]$Name)
  $file = Join-Path $repoRoot '.env'
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  foreach ($line in Get-Content -LiteralPath $file) {
    if ($line -match '^\s*#' -or $line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { continue }
    if ($Matches[1] -eq $Name) { return $Matches[2].Trim().Trim('"').Trim("'") }
  }
  return $null
}

Write-Host ''
Write-Host 'StockCounter host check (read only)' -ForegroundColor Cyan
Write-Host ''

# --- software ------------------------------------------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
  $version = (& $node.Source --version)
  $major = [int](($version -replace '^v', '') -split '\.')[0]
  if ($major -ge 22) { Show OK "Node.js $version" } else { Show WARN "Node.js $version is too old: install 22.13 or newer" }
} else {
  Show WARN 'Node.js was not found on the PATH'
}
if ((Test-Path -LiteralPath (Join-Path $repoRoot 'apps\server\dist\server.js')) -and (Test-Path -LiteralPath (Join-Path $repoRoot 'apps\web\dist\index.html'))) {
  Show OK 'The app is built (npm run build)'
} else {
  Show WARN 'The app is not built yet: run  npm run build'
}
if (Test-Path -LiteralPath (Join-Path $repoRoot '.env')) { Show OK '.env exists' } else { Show WARN '.env is missing: copy .env.example to .env' }

# --- data ----------------------------------------------------------------------------------------------------
$dataValue = $env:DATA_DIR
if (-not $dataValue) { $dataValue = Get-DotEnvValue 'DATA_DIR' }
if (-not $dataValue) { $dataDir = Join-Path $env:USERPROFILE 'StockCounter-data' }
elseif ([System.IO.Path]::IsPathRooted($dataValue)) { $dataDir = $dataValue }
else { $dataDir = [System.IO.Path]::GetFullPath((Join-Path $repoRoot $dataValue)) }
Show INFO "Data folder: $dataDir"
if (Test-Path -LiteralPath $dataDir) {
  $drive = Get-PSDrive -Name ([System.IO.Path]::GetPathRoot($dataDir).Substring(0, 1)) -ErrorAction SilentlyContinue
  if ($drive) {
    $freeGb = [Math]::Round($drive.Free / 1GB, 1)
    if ($freeGb -ge 5) { Show OK "Free disk space: $freeGb GB" } else { Show WARN "Only $freeGb GB free on the data drive" }
  }
  $db = Join-Path $dataDir 'stockcounter.db'
  if (Test-Path -LiteralPath $db) { Show OK ('Database: {0:N2} MB' -f ((Get-Item -LiteralPath $db).Length / 1MB)) } else { Show INFO 'No database yet (it is created when the server starts)' }
  $backups = Join-Path $dataDir 'backups'
  $newest = $null
  if (Test-Path -LiteralPath $backups) {
    $newest = Get-ChildItem -LiteralPath $backups -Filter 'stock-*.db' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  }
  if ($newest) {
    $ageHours = [Math]::Round(((Get-Date) - $newest.LastWriteTime).TotalHours, 1)
    if ($ageHours -le 24) { Show OK "Newest backup: $($newest.Name) ($ageHours h ago)" } else { Show WARN "Newest backup is $ageHours h old ($($newest.Name))" }
  } else {
    Show WARN 'There is no backup yet (the server makes one shortly after it starts, or run: npm run backup)'
  }
} else {
  Show INFO 'The data folder does not exist yet (it is created when the server starts)'
}

# --- the service ---------------------------------------------------------------------------------------------
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  $taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
  Show OK "Scheduled task '$TaskName': $($task.State)$(if ($taskInfo -and $taskInfo.LastRunTime.Year -gt 2000) { ", last run $($taskInfo.LastRunTime)" })"
} else {
  Show WARN "No scheduled task '$TaskName': the server will not start by itself (scripts\install-service.ps1)"
}

# --- is it answering? ----------------------------------------------------------------------------------------
$httpsPort = Get-DotEnvValue 'HTTPS_PORT'; if (-not $httpsPort) { $httpsPort = '8443' }
$httpPort = Get-DotEnvValue 'PORT'; if (-not $httpPort) { $httpPort = '3030' }
$answered = $false
$curl = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($curl) {
  foreach ($url in @("https://localhost:$httpsPort/api/health", "http://localhost:$httpPort/api/health")) {
    $out = & curl.exe -sk --max-time 3 $url 2>$null
    if ($out -match '"status"\s*:\s*"ok"') { Show OK "The server answers at $url"; $answered = $true; break }
  }
}
if (-not $answered) { Show INFO 'The server is not answering on its HTTPS or HTTP port (fine if it is stopped)' }

# --- network -------------------------------------------------------------------------------------------------
$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
foreach ($p in $profiles) {
  if ($p.IPv4Connectivity -eq 'Disconnected') { continue }
  if ($p.NetworkCategory -eq 'Private') { Show OK "Network '$($p.Name)' is Private" }
  else { Show WARN "Network '$($p.Name)' is $($p.NetworkCategory): set it to Private, or phones are blocked" }
}
$helperPort = Get-DotEnvValue 'HTTP_HELPER_PORT'; if (-not $helperPort) { $helperPort = '8080' }
foreach ($ruleName in @('StockCounter HTTPS', 'StockCounter certificate page')) {
  $rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  if ($rule) { Show OK "Firewall rule '$ruleName' exists (enabled: $($rule.Enabled), profile: $($rule.Profile))" }
  else { Show WARN "No firewall rule '$ruleName' (scripts\setup-firewall.ps1)" }
}
# Only the adapters that really reach the network (a default gateway): no virtual WSL / Hyper-V switches.
$lan = Get-NetIPConfiguration -ErrorAction SilentlyContinue | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' }
foreach ($config in $lan) {
  foreach ($address in $config.IPv4Address) { Show INFO ('Phones can open  https://{0}:{1}  ({2})' -f $address.IPAddress, $httpsPort, $config.InterfaceAlias) }
}
Show INFO "Certificate page for phones: http://<address above>:$helperPort"

# --- power (parsed from the hexadecimal values, so it works in any Windows language) ----------------------------
function Get-PowerValue {
  param([string]$SubGroup, [string]$Setting)
  # /qh (not /query) so settings that the PC maker hid from the Power Options pages are listed too.
  $out = & powercfg.exe /qh SCHEME_CURRENT $SubGroup $Setting 2>$null
  $values = @()
  foreach ($line in $out) { if ($line -match '0x[0-9a-fA-F]{8}\s*$') { $values += [Convert]::ToInt32(($Matches[0].Trim()), 16) } }
  return $values
}
$scheme = (& powercfg.exe /getactivescheme 2>$null) -join ' '
if ($scheme) { Show INFO ("Power plan: " + ($scheme -replace '^.*?:\s*', '')) }
$sleep = Get-PowerValue 'SUB_SLEEP' 'STANDBYIDLE'
if ($sleep.Count -ge 1) {
  # values come as: AC then DC (a PC without a battery lists only one). Seconds; 0 = never.
  if ($sleep[0] -eq 0) { Show OK 'Sleep on AC power: never' } else { Show WARN ("The PC goes to sleep after {0} min on AC power: set it to Never" -f [Math]::Round($sleep[0] / 60)) }
}
$lid = Get-PowerValue 'SUB_BUTTONS' 'LIDACTION'
if ($lid.Count -ge 1) {
  if ($lid[0] -eq 0) { Show OK 'Closing the lid on AC power: do nothing' } else { Show WARN 'Closing the lid on AC power does something (sleep/hibernate/shut down): set it to "Do nothing"' }
}
$onBattery = (Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1)
if ($onBattery -and $onBattery.BatteryStatus -eq 1) { Show WARN 'The PC is running on battery right now: keep it plugged in while counting' }

Write-Host ''
if ($script:warnings -eq 0) { Write-Host 'Everything checked looks fine.' -ForegroundColor Green }
else { Write-Host "$script:warnings thing(s) to look at (see WARN above). docs\DEPLOY-windows.md explains each one." -ForegroundColor Yellow }
