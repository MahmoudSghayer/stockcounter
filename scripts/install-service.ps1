<#
.SYNOPSIS
  Makes StockCounter start by itself when this PC starts (a Windows Task Scheduler task, no downloads, no NSSM).

.DESCRIPTION
  Registers a scheduled task (default name "StockCounter") that runs scripts\run-server.ps1. That script starts the
  production server (`node apps\server\dist\server.js`, the same as `npm start`), writes its output to
  DATA_DIR\logs and starts it again whenever it exits. The task itself is also set to restart on failure.

  It does NOT touch the firewall (see setup-firewall.ps1), power settings or anything else.

  Triggers:
    Startup  (default) runs when Windows boots, before anybody signs in. Registering it needs an ELEVATED window
             (Run as administrator). The task runs as you, without storing your password (S4U).
    Logon    runs when you sign in. No administrator rights needed for your own task.

  Use -WhatIf first: it prints what would be registered and changes nothing.

.PARAMETER TaskName
  Name of the scheduled task. Default: StockCounter.
.PARAMETER Trigger
  Startup (default) or Logon.
.PARAMETER NodePath
  Full path of node.exe. Default: the node on the PATH.
.PARAMETER Force
  Replace a task with the same name.
.PARAMETER StartNow
  Start the task right after registering it.

.EXAMPLE
  .\scripts\install-service.ps1 -WhatIf
.EXAMPLE
  .\scripts\install-service.ps1 -StartNow        # from an elevated PowerShell
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [string]$TaskName = 'StockCounter',
  [ValidateSet('Startup', 'Logon')]
  [string]$Trigger = 'Startup',
  [string]$NodePath,
  [switch]$Force,
  [switch]$StartNow
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$runScript = Join-Path $PSScriptRoot 'run-server.ps1'

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# --- checks (read-only) --------------------------------------------------------------------------------------
if (-not $NodePath) {
  $found = Get-Command node -ErrorAction SilentlyContinue
  if ($found) { $NodePath = $found.Source }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  throw 'Node.js was not found. Install Node.js 22.13 or newer (https://nodejs.org) and run this again.'
}
if (-not (Test-Path -LiteralPath $runScript)) { throw "Missing $runScript" }
foreach ($built in @('apps\server\dist\server.js', 'apps\web\dist\index.html')) {
  if (-not (Test-Path -LiteralPath (Join-Path $repoRoot $built))) {
    Write-Warning "The app is not built yet ($built is missing). Run  npm run build  before the task starts, or it will wait."
  }
}
$account = '{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME
if ($Trigger -eq 'Startup' -and -not (Test-Elevated)) {
  if ($WhatIfPreference) {
    Write-Warning 'The Startup trigger needs an elevated PowerShell (Run as administrator). Continuing because of -WhatIf.'
  } else {
    throw 'The Startup trigger needs an elevated PowerShell: right-click PowerShell, "Run as administrator", then run this again. (Or use -Trigger Logon.)'
  }
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and -not $Force) {
  throw "A scheduled task named '$TaskName' already exists. Use -Force to replace it, or uninstall-service.ps1 to remove it."
}

# --- the task definition (objects only: nothing is registered yet) ------------------------------------------------
$arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -NodePath "{1}"' -f $runScript, $NodePath
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $repoRoot
if ($Trigger -eq 'Startup') {
  $taskTrigger = New-ScheduledTaskTrigger -AtStartup
  $taskTrigger.Delay = 'PT30S'   # let the network come up first
  $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Limited
} else {
  $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $account
  $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -MultipleInstances IgnoreNew -Hidden

Write-Host ''
Write-Host "Task name:      $TaskName"
Write-Host "Runs as:        $account ($(if ($Trigger -eq 'Startup') { 'at Windows startup, no password stored' } else { 'when you sign in' }))"
Write-Host "Command:        powershell.exe $arguments"
Write-Host "Restarts:       the launcher restarts the server when it exits; the task restarts the launcher on failure (every minute)"
Write-Host "Logs:           DATA_DIR\logs\server-YYYYMMDD.log (14 days kept)"
Write-Host ''

if ($PSCmdlet.ShouldProcess("scheduled task '$TaskName' (trigger: $Trigger, user: $account)", 'Register')) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $taskTrigger -Principal $principal -Settings $settings `
    -Description 'StockCounter: local inventory counting server (restarts automatically)' -Force:$Force | Out-Null
  Write-Host "Registered the scheduled task '$TaskName'." -ForegroundColor Green
  if ($StartNow -and $PSCmdlet.ShouldProcess("scheduled task '$TaskName'", 'Start')) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Host 'Started. Check it with  .\scripts\check-host.ps1' -ForegroundColor Green
  } else {
    Write-Host "It starts at the next $(if ($Trigger -eq 'Startup') { 'boot' } else { 'sign-in' }), or now with:  Start-ScheduledTask -TaskName $TaskName"
  }
}
