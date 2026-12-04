<#
  Sign the i-CARE reader in ONCE, by a person, when i-CARE asks for a one-time code (OTP) (3 Dec 2026).
  1. The scheduled reader (task ChronicIcareReader) is paused, so its browser profile is free.
  2. The reader's own window opens; it fills the saved i-CARE account (Set-IcareCredential.ps1) as usual.
  3. YOU type the one-time code i-CARE sends, in that window. Nothing gets around the code.
  4. When i-CARE shows its home page, the session is kept in the reader's profile; the window closes and the scheduled reader
     starts again and goes on by itself until i-CARE asks for a new code.
  Run it on the Chronic PC:  powershell -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\ChronicPortalBridge\app\Sign-In-Icare.ps1"
#>
param([string] $SupabaseUrl = 'https://dqjkmhorcusaynbmjcxx.supabase.co')
$ErrorActionPreference = 'Stop'
$task = 'ChronicIcareReader'
Write-Host 'Pausing the i-CARE reader...'
try { Stop-ScheduledTask -TaskName $task -ErrorAction Stop } catch { Write-Host '(the reader was not running)' }
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*icare-bridge.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 3
Write-Host ''
Write-Host 'The i-CARE window opens now. When it asks for the one-time code (OTP), type the code you received.' -ForegroundColor Cyan
Write-Host 'You have 15 minutes. Do not close the window - it closes by itself when the sign-in is finished.' -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'Start-IcareBridge.ps1') -SupabaseUrl $SupabaseUrl -Visible -Login
Write-Host ''
Write-Host 'Starting the i-CARE reader again...'
Start-ScheduledTask -TaskName $task
Write-Host 'Done. The reader goes on by itself (see icare.log).' -ForegroundColor Green
