<#
  Stores the portal account and the Sarwa Chronic bridge token for the portal bridge, on THIS PC only.
  You type them; they are encrypted with Windows DPAPI (only this Windows user on this PC can decrypt them).
  Nothing is printed, logged or sent anywhere. Run it again to change them (e.g. after a password change).
    .\Set-PortalCredential.ps1                # account + token
    .\Set-PortalCredential.ps1 -AccountOnly   # only the portal account (the token file is kept)
    .\Set-PortalCredential.ps1 -TokenOnly     # only the token
    .\Set-PortalCredential.ps1 -Backup        # a second portal account, used only when an Admin chooses it in Sarwa Chronic (Admin > Portal)
#>
param([switch] $AccountOnly, [switch] $TokenOnly, [switch] $Backup)
$dir = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'
New-Item -ItemType Directory -Force $dir | Out-Null
if ($Backup) {
  $cred = Get-Credential -Message 'BACKUP Sarwa portal account for the Chronic Attach bridge'
  if (-not $cred) { Write-Host 'Cancelled.'; exit 1 }
  $f1 = Join-Path $dir 'portal.cred.xml'
  if ((Test-Path $f1) -and (Import-Clixml $f1).UserName -eq $cred.UserName) { Write-Host 'This is the main account. The backup must be another account. Nothing saved.'; Read-Host 'Press Enter to close' | Out-Null; exit 1 }
  $cred | Export-Clixml -Path (Join-Path $dir 'portal.cred2.xml')
  icacls $dir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
  Write-Host 'Backup account saved (encrypted). The main account and the token were not changed. It is used only after an Admin chooses it in Sarwa Chronic.'
  Read-Host 'Press Enter to close' | Out-Null; exit 0
}
if (-not $TokenOnly) {
  Write-Host 'Portal account used by the bridge (a dedicated account without a second factor is best).'
  $cred = Get-Credential -Message 'Sarwa portal account for the Chronic Attach bridge'
  if (-not $cred) { Write-Host 'Cancelled.'; exit 1 }
  $two = $null; try { $two = (Import-Clixml (Join-Path $dir 'portal.cred2.xml')).UserName } catch { }   # a missing or damaged backup never stops the main account
  if ($two -and $two -eq $cred.UserName) { Write-Host 'This is the saved BACKUP account. The main one must be another account (or choose the backup in Sarwa Chronic, Admin > Portal). Nothing saved.'; Read-Host 'Press Enter to close' | Out-Null; exit 1 }
  $cred | Export-Clixml -Path (Join-Path $dir 'portal.cred.xml')
  Write-Host 'Portal account saved (encrypted).'
}
if (-not $AccountOnly) {
  $tok = Read-Host -AsSecureString 'Sarwa Chronic portal token (chp_..., from Settings > Portal > New bridge token)'
  [pscustomobject]@{ token = $tok } | Export-Clixml -Path (Join-Path $dir 'bridge.token.xml')
  Write-Host 'Token saved (encrypted).'
}
# only this user may read the folder
icacls $dir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
Write-Host "Saved in $dir"
if ($AccountOnly -or $TokenOnly) { Read-Host 'Press Enter to close' | Out-Null }
