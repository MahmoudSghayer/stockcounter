<#
.SYNOPSIS
  The ONE command that finishes the Windows setup of the StockCounter server. Run it once, in an ELEVATED PowerShell
  (right-click PowerShell, "Run as administrator"). It prints every step, can be repeated safely, and has a -WhatIf mode.

.DESCRIPTION
  The server itself (plain HTTP on port 80, optional HTTPS on 8443) is already running without any of this. Steps 1 to 4
  need Administrator rights (step 5 belongs to the same one-time setup), which is why they are here and not automatic:

    1. Wi-Fi network profile -> Private.
       Windows treats a "Public" network as untrusted and blocks incoming connections: phones cannot reach the app.
    2. Firewall: inbound TCP 80 ("StockCounter HTTP") and 8443 ("StockCounter HTTPS"), and inbound UDP 5353 ("StockCounter mDNS",
       the fixed name extramarket.local), Private profile only, from your own subnet only (scripts\setup-firewall.ps1).
    3. Firewall: the "Node.js JavaScript Runtime" allow rules of THIS PC's node.exe are narrowed from Private+Public to
       Private only. Before, any open Wi-Fi this laptop joined (a cafe) could reach the app. Rules of any OTHER program
       called node.exe (another tool's own copy) are left alone.
    4. Start at boot: the scheduled task "StockCounter" is registered with the Startup trigger (the server starts when
       Windows starts, before anybody signs in, and is restarted if it ever exits), replacing the sign-in task that the
       installer made without Administrator rights. If the server is not running afterwards, the task is started.

    5. Power, so the server survives the lid: ON AC POWER ONLY, closing the lid does nothing and the PC never goes to sleep.
       Battery settings are not touched. (Before: closing the lid on AC put the PC to sleep and the server stopped.)

  Step 3 is skipped (with a warning) while the Wi-Fi is not Private, so this script can never lock the phones out.
  Nothing here changes passwords or the data folder.

  Undo:  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 1; powercfg /setactive SCHEME_CURRENT   (lid close = sleep again on AC)
         .\scripts\setup-firewall.ps1 -Remove                          (the StockCounter rules)
         Set-NetFirewallRule -DisplayName 'Node.js JavaScript Runtime' -Profile Private,Public    (the old Node rules)
         .\scripts\uninstall-service.ps1                               (the start-at-boot task)
         Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Public                  (the network profile)

.PARAMETER SkipNetwork
  Do not change the network profile (step 1).
.PARAMETER SkipFirewall
  Do not create the StockCounter firewall rules (step 2).
.PARAMETER SkipNodeRules
  Do not narrow the Node.js rules (step 3).
.PARAMETER SkipService
  Do not (re)register the start-at-boot task (step 4).
.PARAMETER SkipPower
  Do not change the power settings (step 5).
.PARAMETER TaskName
  Name of the scheduled task. Default: StockCounter.

.EXAMPLE
  .\scripts\finish-setup-admin.ps1 -WhatIf     # shows everything it would do; works without Administrator rights
.EXAMPLE
  .\scripts\finish-setup-admin.ps1             # elevated: does it
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [switch]$SkipNetwork,
  [switch]$SkipFirewall,
  [switch]$SkipNodeRules,
  [switch]$SkipService,
  [switch]$SkipPower,
  [string]$TaskName = 'StockCounter'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Write-Step {
  param([int]$Number, [string]$Text)
  Write-Host ''
  Write-Host ("[{0}] {1}" -f $Number, $Text) -ForegroundColor Cyan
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

if (-not (Test-Elevated)) {
  if ($WhatIfPreference) {
    Write-Warning 'This PowerShell is not elevated: showing what WOULD happen (-WhatIf). Nothing is changed.'
  } else {
    Write-Host ''
    Write-Host 'This needs Administrator rights. Close this window, then:' -ForegroundColor Yellow
    Write-Host '  1. Start menu > type "PowerShell" > right-click "Windows PowerShell" > Run as administrator'
    Write-Host ('  2. Paste:   & "{0}"' -f $MyInvocation.MyCommand.Path)
    Write-Host '(Add -WhatIf to the end to only see what it would do.)'
    exit 1
  }
}

Write-Host 'StockCounter: finishing the Windows setup' -ForegroundColor Green
Write-Host ('Repository: {0}' -f $repoRoot)

# --- 1. network profile ---------------------------------------------------------------------------------------------------
$wifiPrivate = $true
if ($SkipNetwork) {
  Write-Step 1 'Wi-Fi network profile: skipped (-SkipNetwork)'
} else {
  Write-Step 1 'Wi-Fi network profile -> Private'
  $wifi = @(Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' -and $_.InterfaceAlias -match 'Wi-?Fi|WLAN|Wireless' })
  if ($wifi.Count -eq 0) {
    Write-Warning 'No connected Wi-Fi network found (is this PC on Ethernet?). Set the network you use to Private in Windows settings; the steps below still run.'
  }
  foreach ($networkProfile in $wifi) {
    $label = "'{0}' (adapter {1})" -f $networkProfile.Name, $networkProfile.InterfaceAlias
    if ($networkProfile.NetworkCategory -eq 'Private') {
      Write-Host "  $label is already Private."
    } elseif ($PSCmdlet.ShouldProcess("network $label, now $($networkProfile.NetworkCategory)", 'Set the network category to Private')) {
      Set-NetConnectionProfile -InterfaceIndex $networkProfile.InterfaceIndex -NetworkCategory Private
      Write-Host "  $label is now Private." -ForegroundColor Green
    } else {
      $wifiPrivate = $false
    }
  }
  if (-not $WhatIfPreference) {
    $stillPublic = @(Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' -and $_.InterfaceAlias -match 'Wi-?Fi|WLAN|Wireless' -and $_.NetworkCategory -ne 'Private' })
    $wifiPrivate = ($stillPublic.Count -eq 0)
  } else {
    $wifiPrivate = $true   # a dry run assumes step 1 works, so step 3 shows what a real run would do
  }
}

# --- 2. StockCounter firewall rules -------------------------------------------------------------------------------------------
if ($SkipFirewall) {
  Write-Step 2 'Firewall rules for ports 80, 8443 and mDNS (UDP 5353): skipped (-SkipFirewall)'
} else {
  Write-Step 2 'Firewall: inbound TCP 80 and 8443 and UDP 5353 (mDNS), Private profile, local subnet only'
  & (Join-Path $PSScriptRoot 'setup-firewall.ps1') -WhatIf:$WhatIfPreference -Confirm:$false
}

# --- 3. narrow the Node.js allow rules ----------------------------------------------------------------------------------------------
if ($SkipNodeRules) {
  Write-Step 3 'Node.js firewall rules: skipped (-SkipNodeRules)'
} else {
  Write-Step 3 'Firewall: "Node.js JavaScript Runtime" allow rules of this PC''s node.exe -> Private only'
  $nodePath = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $wifiPrivate) {
    Write-Warning 'The Wi-Fi is not Private, so the Node.js rules are NOT narrowed (that would block the phones). Run this script again after step 1 succeeded.'
  } else {
    $nodeRules = @(Get-NetFirewallRule -DisplayName 'Node.js JavaScript Runtime' -ErrorAction SilentlyContinue | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' })
    if ($nodeRules.Count -eq 0) { Write-Host '  No such rule found: nothing to do.' }
    foreach ($rule in $nodeRules) {
      $program = ($rule | Get-NetFirewallApplicationFilter).Program
      $protocol = ($rule | Get-NetFirewallPortFilter).Protocol
      $label = "{0} {1} ({2}, profile {3})" -f $protocol, $program, $rule.DisplayName, [string]$rule.Profile
      if ($nodePath -and $program -and -not [string]::Equals($program, $nodePath, [StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "  left alone (a different node.exe than the one that runs the server): $label"
      } elseif ([string]$rule.Profile -notmatch 'Public|Any|Domain') {
        Write-Host "  already Private only: $label"
      } elseif ($PSCmdlet.ShouldProcess($label, 'Restrict to the Private profile')) {
        Set-NetFirewallRule -Name $rule.Name -Profile Private
        Write-Host "  restricted to Private: $label" -ForegroundColor Green
      }
    }
  }
}

# --- 4. start at boot ----------------------------------------------------------------------------------------------------------------
if ($SkipService) {
  Write-Step 4 'Start at boot: skipped (-SkipService)'
} else {
  Write-Step 4 "Start at boot: scheduled task '$TaskName' with the Startup trigger"
  & (Join-Path $PSScriptRoot 'install-service.ps1') -TaskName $TaskName -Trigger Startup -Force -WhatIf:$WhatIfPreference -Confirm:$false
  if (-not $WhatIfPreference) {
    $apiPort = Get-DotEnvValue 'PORT'
    if (-not $apiPort) { $apiPort = '3030' }
    $healthy = $false
    try { $healthy = ((Invoke-RestMethod -Uri "http://127.0.0.1:$apiPort/api/health" -TimeoutSec 5).status -eq 'ok') } catch { $healthy = $false }
    if ($healthy) {
      Write-Host '  The server is running now.' -ForegroundColor Green
    } else {
      Write-Host '  The server did not answer: starting the task.' -ForegroundColor Yellow
      Start-ScheduledTask -TaskName $TaskName
    }
  }
}

# --- 5. power (AC only) -------------------------------------------------------------------------------------------------------------------
if ($SkipPower) {
  Write-Step 5 'Power: skipped (-SkipPower)'
} else {
  Write-Step 5 'Power on AC: closing the lid does nothing, the PC never sleeps (battery settings are not touched)'
  if ($PSCmdlet.ShouldProcess('the active power plan, AC power only', 'Lid close = do nothing, sleep timeout = never')) {
    powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
    powercfg /setactive SCHEME_CURRENT
    powercfg /change standby-timeout-ac 0
    Write-Host '  done.' -ForegroundColor Green
  }
}

# --- result -------------------------------------------------------------------------------------------------------------------------------
Write-Host ''
Write-Host 'Result' -ForegroundColor Green
Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' } | ForEach-Object { Write-Host ("  network '{0}' ({1}): {2}" -f $_.Name, $_.InterfaceAlias, $_.NetworkCategory) }
Get-NetFirewallRule -DisplayName 'StockCounter*' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ("  firewall rule '{0}': {1}, profile {2}" -f $_.DisplayName, $_.Enabled, [string]$_.Profile) }
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) { Write-Host ("  scheduled task '{0}': {1} (trigger: {2})" -f $task.TaskName, $task.State, (($task.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace '^MSFT_TaskTrigger', '' -replace 'Trigger$', '' }) -join ', ')) }
if ($WhatIfPreference) { Write-Host '  (-WhatIf: nothing above was changed.)' -ForegroundColor Yellow }
