<#
  22u (23 Dec 2026) – installs the Chronic PC health check (Pc-Health.ps1): a task that runs it every 2 minutes, at a higher
  priority than normal programs, on battery too. It watches memory, ends a frozen bridge (its own task starts it again), keeps
  the bridges at "Above normal" priority and reports to Sarwa Chronic.  Remove with:  Unregister-ScheduledTask ChronicPcHealth -Confirm:$false
#>
param([Parameter(Mandatory)] [string] $SupabaseUrl)
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'; $app = Join-Path $base 'health'
New-Item -ItemType Directory -Force $app | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'Pc-Health.ps1') (Join-Path $app 'Pc-Health.ps1') -Force
$script = Join-Path $app 'Pc-Health.ps1'
# one hidden loop (-Loop) started at log-on, checked every 10 min (IgnoreNew while it runs): no window every 2 minutes.
# (conhost --headless was tried 23 Dec: the antivirus removes such a task – not worked around)
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -SupabaseUrl `"$SupabaseUrl`" -Loop" -WorkingDirectory $app
$trigger = @((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 3650)))
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'ChronicPcHealth' -Action $action -Trigger $trigger -Settings $settings -Description 'Sarwa Chronic: the Chronic PC health check every 2 min (memory, frozen bridges, priority) - 22u' -Force | Out-Null
Write-Host "Installed in $app - task ChronicPcHealth registered (a hidden loop, a check every 2 minutes)."
