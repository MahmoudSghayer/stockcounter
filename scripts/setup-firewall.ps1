<#
.SYNOPSIS
  Lets the phones on your Wi-Fi reach StockCounter: inbound Windows Firewall rules for the web ports and for the
  fixed name (multicast DNS), for the PRIVATE network profile only.

.DESCRIPTION
  Creates (or replaces) inbound TCP rules:
    "StockCounter HTTP"              the app on plain HTTP, the address phones open: HTTP_PORT from .env (default 80)
    "StockCounter HTTPS"             the optional HTTPS listener, HTTPS_PORT from .env (default 8443)
    "StockCounter certificate page"  only when HTTP_HELPER_PORT is set in .env (the helper is OFF by default)
  and one inbound UDP rule:
    "StockCounter mDNS"              UDP 5353, so phones can ask for the fixed name extramarket.local (multicast DNS).
                                     (The Node.js rules Windows makes for node.exe usually allow it already; this one does not
                                     depend on them.)
  They apply to the Private profile only (so they do nothing on a Public network such as a cafe) and, by default,
  only to addresses on your local subnet.

  Needs an ELEVATED PowerShell (Run as administrator). Use -WhatIf first: it prints the rules and changes nothing.
  Your Wi-Fi network must be set to "Private" in Windows (finish-setup-admin.ps1 does that for you).

.PARAMETER HttpPort
  Default: HTTP_PORT from .env (a number), else 80. If the server could not take port 80 and runs on 8000, pass 8000.
  `HTTP_PORT=0` or `off` in .env means no plain-HTTP port: no rule is made.
.PARAMETER HttpsPort
  Default: HTTPS_PORT from .env, else 8443.
.PARAMETER HelperPort
  Default: HTTP_HELPER_PORT from .env; when it is not set the certificate page is off and no rule is made.
.PARAMETER RemoteAddress
  Who may connect. Default LocalSubnet (devices on your own network). Use Any only if you know why.
.PARAMETER Remove
  Delete the rules instead of creating them.

.EXAMPLE
  .\scripts\setup-firewall.ps1 -WhatIf
.EXAMPLE
  .\scripts\setup-firewall.ps1          # elevated
.EXAMPLE
  .\scripts\setup-firewall.ps1 -Remove  # elevated
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [int]$HttpPort,
  [int]$HttpsPort,
  [int]$HelperPort,
  [string]$RemoteAddress = 'LocalSubnet',
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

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

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PortSetting {
  param([int]$Given, [string]$EnvName, [int]$Default)
  if ($Given -gt 0) { return $Given }
  $fromEnv = Get-DotEnvValue $EnvName
  $parsed = 0
  if ($fromEnv -and [int]::TryParse($fromEnv, [ref]$parsed) -and $parsed -gt 0) { return $parsed }
  return $Default
}

$HttpsPort = Get-PortSetting $HttpsPort 'HTTPS_PORT' 8443
# HTTP_PORT: unset or "auto" = the server tries 80 then 8000; a number = that port; 0 / "off" = no plain-HTTP port.
$httpSetting = (Get-DotEnvValue 'HTTP_PORT')
if ($HttpPort -le 0) {
  if ($httpSetting -and $httpSetting.ToLower() -in @('0', 'off')) { $HttpPort = 0 } else { $HttpPort = Get-PortSetting 0 'HTTP_PORT' 80 }
}
$HelperPort = Get-PortSetting $HelperPort 'HTTP_HELPER_PORT' 0   # off unless HTTP_HELPER_PORT is set

$rules = @()
if ($HttpPort -gt 0) { $rules += @{ Name = 'StockCounter HTTP'; Protocol = 'TCP'; Port = $HttpPort; Description = 'StockCounter app (plain HTTP, the address phones open) for phones on the private network' } }
$rules += @{ Name = 'StockCounter HTTPS'; Protocol = 'TCP'; Port = $HttpsPort; Description = 'StockCounter app (optional HTTPS) for phones on the private network' }
if ($HelperPort -gt 0) { $rules += @{ Name = 'StockCounter certificate page'; Protocol = 'TCP'; Port = $HelperPort; Description = 'StockCounter certificate download page (plain HTTP) for phones on the private network' } }
# Multicast DNS: phones ask "who is extramarket.local?" on 224.0.0.251:5353; the server answers (apps/server/src/network).
$rules += @{ Name = 'StockCounter mDNS'; Protocol = 'UDP'; Port = 5353; Description = 'StockCounter fixed name extramarket.local (multicast DNS) for phones on the private network' }
# -Remove also cleans up rules an older version of this script made.
$allNames = @('StockCounter HTTP', 'StockCounter HTTPS', 'StockCounter certificate page', 'StockCounter mDNS')

if (-not (Test-Elevated)) {
  if ($WhatIfPreference) {
    Write-Warning 'Changing firewall rules needs an elevated PowerShell (Run as administrator). Continuing because of -WhatIf.'
  } else {
    throw 'Changing firewall rules needs an elevated PowerShell: right-click PowerShell, "Run as administrator", then run this again.'
  }
}

# Read-only advice: the rules only help when the Wi-Fi is Private.
$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
foreach ($networkProfile in $profiles) {
  if ($networkProfile.NetworkCategory -ne 'Private' -and $networkProfile.IPv4Connectivity -ne 'Disconnected') {
    Write-Warning ("The network '{0}' is {1}. The rules below apply to PRIVATE networks only: set it to Private (Settings > Network and Internet > Wi-Fi > the network > Network profile type)." -f $networkProfile.Name, $networkProfile.NetworkCategory)
  }
}

if ($Remove) {
  foreach ($name in $allNames) {
    $existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if ($existing) {
      if ($PSCmdlet.ShouldProcess("firewall rule '$name'", 'Remove')) {
        $existing | Remove-NetFirewallRule
        Write-Host "Removed '$name'."
      }
    } else {
      Write-Host "No rule '$name' to remove."
    }
  }
  return
}

foreach ($rule in $rules) {
  $existing = Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
  Write-Host ("Rule '{0}': inbound {1} {2}, Private profile only, from {3}" -f $rule.Name, $rule.Protocol, $rule.Port, $RemoteAddress)
  if ($PSCmdlet.ShouldProcess("firewall rule '$($rule.Name)' (inbound $($rule.Protocol) $($rule.Port), Private profile, $RemoteAddress)", $(if ($existing) { 'Replace' } else { 'Create' }))) {
    if ($existing) { $existing | Remove-NetFirewallRule }
    New-NetFirewallRule -DisplayName $rule.Name -Description $rule.Description -Direction Inbound -Action Allow -Protocol $rule.Protocol `
      -LocalPort $rule.Port -Profile Private -RemoteAddress $RemoteAddress | Out-Null
    Write-Host "Created '$($rule.Name)'." -ForegroundColor Green
  }
}
