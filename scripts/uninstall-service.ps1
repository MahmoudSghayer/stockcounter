<#
.SYNOPSIS
  Removes the scheduled task made by install-service.ps1 (stops the server first).

.DESCRIPTION
  Stops and unregisters the task. It leaves your data, backups, logs, certificates and firewall rules alone.
  To remove the firewall rules run  .\scripts\setup-firewall.ps1 -Remove.
  Use -WhatIf to see what would happen without changing anything.

.PARAMETER TaskName
  Name of the scheduled task. Default: StockCounter.

.EXAMPLE
  .\scripts\uninstall-service.ps1 -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [string]$TaskName = 'StockCounter'
)

$ErrorActionPreference = 'Stop'

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "There is no scheduled task named '$TaskName'. Nothing to remove."
  return
}

Write-Host "Found '$TaskName' (state: $($task.State))."
if ($task.State -eq 'Running') {
  if ($PSCmdlet.ShouldProcess("scheduled task '$TaskName'", 'Stop (this stops the server)')) {
    Stop-ScheduledTask -TaskName $TaskName
    Write-Host 'Stopped.'
  }
}
if ($PSCmdlet.ShouldProcess("scheduled task '$TaskName'", 'Unregister')) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Removed the scheduled task '$TaskName'." -ForegroundColor Green
  Write-Host 'Your data, backups and logs were not touched. Firewall rules stay until you run  setup-firewall.ps1 -Remove.'
}
