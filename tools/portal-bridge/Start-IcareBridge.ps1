<#
  Starts the i-CARE reader (icare-bridge.mjs, read-only). Decrypts the stored i-CARE account (Set-IcareCredential.ps1) and the
  Sarwa Chronic bridge token (Set-PortalCredential.ps1) into this process's environment only.
    .\Start-IcareBridge.ps1 -SupabaseUrl https://<project>.supabase.co              # keeps running (restarts itself)
    .\Start-IcareBridge.ps1 -SupabaseUrl ... -Test 12345678                         # read ONE card number, print what was found, send nothing
#>
param([Parameter(Mandatory)] [string] $SupabaseUrl, [string] $Test = '', [string] $Dump = '', [switch] $Visible, [switch] $Login)   # -Login: sign in once (visible window; the person types i-CARE's one-time code), then stop   # -Dump <file>: with -Test, the limits area of the report for layout checks
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'
if (Test-Path (Join-Path $dir 'node\node.exe')) { $env:Path = (Join-Path $dir 'node') + ";$env:Path" }
$logFile = Join-Path $dir 'icare.log'
$credFile = Join-Path $dir 'icare.cred.xml'
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
$env:SUPABASE_URL = $SupabaseUrl
$env:PORTAL_TOKEN = & $plain ((Import-Clixml (Join-Path $dir 'bridge.token.xml')).token)
if (Test-Path $credFile) { $cred = Import-Clixml $credFile; $env:ICARE_USER = $cred.UserName; $env:ICARE_PASS = & $plain $cred.Password } else { $env:ICARE_USER = ''; $env:ICARE_PASS = '' }
$env:BRIDGE_DIR = $dir
# the key that encrypts the reader's saved i-CARE session (icare-session.bin), itself protected by Windows DPAPI (this user, this PC)
$keyFile = Join-Path $dir 'icare-session.key'
if (-not (Test-Path $keyFile)) { $kb = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($kb); (ConvertTo-SecureString (($kb | ForEach-Object { $_.ToString('x2') }) -join '') -AsPlainText -Force) | ConvertFrom-SecureString | Set-Content -Path $keyFile -Encoding ascii }
try { $env:ICARE_SESSION_KEY = & $plain ((Get-Content $keyFile -Raw).Trim() | ConvertTo-SecureString) } catch { $env:ICARE_SESSION_KEY = '' }
$env:NODE_USE_SYSTEM_CA = '1'
$env:HEADLESS = $(if ($Visible) { '0' } else { '1' })
try {
  Push-Location $PSScriptRoot
  $args2 = @('icare-bridge.mjs'); if ($Test) { $args2 += @('--test', $Test) }; if ($Test -and $Dump) { $args2 += @('--dump', $Dump) }; if ($Login) { $args2 += @('--login') }
  $ErrorActionPreference = 'Continue'
  while ($true) {
    if ($Test -or $Login) { & node @args2 2>&1 | ForEach-Object { "$_" }; break }
    & node @args2 2>&1 | ForEach-Object { "$_" } | Out-File -FilePath $logFile -Append -Encoding utf8
    $code = $LASTEXITCODE
    # 10 = i-CARE REALLY refused the account (form + error message) or a page changed: a person is needed - one try per hour, so a
    #      wrong password can never lock the account. 11 = the sign-in did not finish (i-CARE slow, PC just woke up): again in 5 min.
    if ($code -eq 10) { "$((Get-Date).ToUniversalTime().ToString('o')) i-CARE reader needs a person (sign-in refused / account / page layout) - next try in 1 hour" | Out-File -FilePath $logFile -Append -Encoding utf8; Start-Sleep -Seconds 3600; continue }
    # 12 = only in a visible window now: the background reader WAITS for the code typed in Sarwa Chronic (it never exits for it)
    if ($code -eq 12) { "$((Get-Date).ToUniversalTime().ToString('o')) i-CARE asks for a one-time code (OTP) - a person must sign in once: Sign-In-Icare.ps1 - next try in 1 hour" | Out-File -FilePath $logFile -Append -Encoding utf8; Start-Sleep -Seconds 3600; continue }
    if ($code -eq 11) { "$((Get-Date).ToUniversalTime().ToString('o')) i-CARE sign-in not finished - next try in 5 minutes" | Out-File -FilePath $logFile -Append -Encoding utf8; Start-Sleep -Seconds 300; continue }
    "$((Get-Date).ToUniversalTime().ToString('o')) i-CARE reader stopped (exit $code) - starting it again in 30 s" | Out-File -FilePath $logFile -Append -Encoding utf8
    Start-Sleep -Seconds 30
  }
} finally {
  Pop-Location
  Remove-Item Env:ICARE_PASS, Env:PORTAL_TOKEN, Env:ICARE_SESSION_KEY -ErrorAction SilentlyContinue
}
