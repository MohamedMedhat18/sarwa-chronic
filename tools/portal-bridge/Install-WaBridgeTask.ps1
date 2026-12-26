<#
  Installs the WhatsApp linked device (team number) on the Chronic PC: its own folder (%LOCALAPPDATA%\ChronicPortalBridge\wa) with
  the whatsapp-web.js library (uses the installed Google Chrome, no extra browser download) and a task that starts it at log-on and
  every 10 minutes if it stopped. Link the number first with:  .\Start-WaBridge.ps1 -SupabaseUrl ... -Visible  (scan the QR).
  Remove with:  Unregister-ScheduledTask ChronicWhatsApp -Confirm:$false
#>
param([Parameter(Mandatory)] [string] $SupabaseUrl)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'; $app = Join-Path $base 'wa'
New-Item -ItemType Directory -Force $app | Out-Null
foreach ($f in 'wa-bridge.mjs', 'wa-start.mjs', 'wa-keep.mjs', 'Start-WaBridge.ps1', 'wa-journal.mjs') { Copy-Item (Join-Path $PSScriptRoot $f) (Join-Path $app $f) -Force }
# the Sarwa Life picture cards on top of the member messages
New-Item -ItemType Directory -Force (Join-Path $app 'cards') | Out-Null; Copy-Item (Join-Path $PSScriptRoot 'cards\*.png') (Join-Path $app 'cards') -Force
if (-not (Test-Path (Join-Path $app 'node_modules\whatsapp-web.js'))) {
  $env:Path = (Join-Path $base 'node') + ";$env:Path"; $env:PUPPETEER_SKIP_DOWNLOAD = '1'; $env:NODE_USE_SYSTEM_CA = '1'
  Push-Location $app; try { if (-not (Test-Path package.json)) { '{ "name": "chronic-wa-link", "version": "1.0.0", "private": true, "type": "module" }' | Out-File -Encoding ascii package.json }; npm install --no-audit --no-fund whatsapp-web.js@1.34.8 } finally { Pop-Location }
}
$script = Join-Path $app 'Start-WaBridge.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -SupabaseUrl `"$SupabaseUrl`"" -WorkingDirectory $app
$trigger = @((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 3650)))
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'ChronicWhatsApp' -Action $action -Trigger $trigger -Settings $settings -Description 'Sarwa Chronic WhatsApp linked device (team number): sends PSP approvals to provider groups when an agent presses Send, reads provider confirmations' -Force | Out-Null
Write-Host "Installed in $app - task ChronicWhatsApp registered."
