<#
  Starts the WhatsApp linked device (wa-bridge.mjs) for the team number. Decrypts the Sarwa Chronic bridge token
  (Set-PortalCredential.ps1) into this process's environment only. The WhatsApp link itself is WhatsApp's own session in
  %LOCALAPPDATA%\ChronicPortalBridge\wa-session (made when the team phone scanned the QR).
    .\Start-WaBridge.ps1 -SupabaseUrl https://<project>.supabase.co             # keeps running (restarts itself), hidden
    .\Start-WaBridge.ps1 -SupabaseUrl https://<project>.supabase.co -Visible    # first link: a Chrome window shows the QR
  Optional: -TokenFile <path to a bridge.token.xml> (tests on the TEST project use their own token).
#>
param([Parameter(Mandatory)] [string] $SupabaseUrl, [switch] $Visible, [string] $TokenFile = '')
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'
if (Test-Path (Join-Path $dir 'node\node.exe')) { $env:Path = (Join-Path $dir 'node') + ";$env:Path" }
$logFile = Join-Path $dir 'wa.log'
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
if (-not $TokenFile) { $TokenFile = Join-Path $dir 'bridge.token.xml' }
$env:SUPABASE_URL = $SupabaseUrl
$env:PORTAL_TOKEN = & $plain ((Import-Clixml $TokenFile).token)
$env:BRIDGE_DIR = $dir
$env:NODE_USE_SYSTEM_CA = '1'
$env:HEADLESS = $(if ($Visible) { '0' } else { '1' })
$app = Join-Path $dir 'wa'
try {
  Push-Location $app
  $ErrorActionPreference = 'Continue'
  while ($true) {
    & node wa-bridge.mjs 2>&1 | ForEach-Object { $l = "$_"; $l; $l | Out-File -FilePath $logFile -Append -Encoding utf8 }   # one encoding (UTF-8) in wa.log
    $code = $LASTEXITCODE
    if ($code -eq 10) { "$((Get-Date).ToUniversalTime().ToString('o')) WhatsApp link cannot start (settings / Chrome) - next try in 1 hour" | Out-File -FilePath $logFile -Append -Encoding utf8; Start-Sleep -Seconds 3600; continue }
    "$((Get-Date).ToUniversalTime().ToString('o')) WhatsApp link stopped (exit $code) - starting it again in 30 s" | Out-File -FilePath $logFile -Append -Encoding utf8
    Start-Sleep -Seconds 30
  }
} finally {
  Pop-Location
  Remove-Item Env:PORTAL_TOKEN -ErrorAction SilentlyContinue
}
