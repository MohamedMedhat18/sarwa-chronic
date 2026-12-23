<#
  22u (23 Dec 2026) – the Chronic PC's own health check, every 2 minutes (task ChronicPcHealth, one hidden loop: -Loop), separate from the bridges.
  That afternoon Power BI Desktop refreshed a dashboard on this PC: memory ran out (1.5 GB of 47 GB commit left, 43,000 pages/s)
  and the four bridges (portal, i-CARE, WhatsApp, mail) froze for an hour – their own watchdogs froze with them.
    * memory: free RAM / commit, paging, and the programs using most of it (process names only, never window titles or files)
    * a bridge that did not use any CPU for 10 minutes is frozen: while memory is fine it is ended (taskkill /T) and its task
      loop starts it again in 20–30 s; while memory is low it is NOT ended (it would freeze again) – the reason is reported instead
    * the bridges run with "Above normal" priority, so another program cannot starve them
    * reports to Sarwa Chronic (action pc_health): the banner then names the real cause; the admins get one email
  Settings (Admin › WhatsApp & SMS › Chronic PC): watchdog on/off, the free memory below which it is "low".
  Nothing here reads member data. The log (pc-health.log) names bridges and numbers only.
    .\Pc-Health.ps1 -SupabaseUrl https://<project>.supabase.co            # one check (the task runs it every 2 min)
    .\Pc-Health.ps1 -SupabaseUrl ... -DryRun                              # shows what it would do, ends nothing, sends nothing
#>
param([Parameter(Mandatory)] [string] $SupabaseUrl, [string] $TokenFile = '', [switch] $DryRun, [switch] $Loop)
$ErrorActionPreference = 'Stop'
# -Loop (the task): ONE hidden process that runs the check every 2 minutes – no window opens every 2 minutes. Each check runs in
# its own child PowerShell (same hidden console), so one failing check never ends the loop.
if ($Loop) {
  $ErrorActionPreference = 'Continue'
  while ($true) {
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-SupabaseUrl', $SupabaseUrl); if ($TokenFile) { $a += @('-TokenFile', $TokenFile) }
    & powershell.exe @a 2>&1 | Out-Null
    Start-Sleep -Seconds 120
  }
}
$dir = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge'
$stateFile = Join-Path $dir 'pc-health.json'; $logFile = Join-Path $dir 'pc-health.log'
function Write-Log($t) { $l = "$((Get-Date).ToUniversalTime().ToString('o')) $t"; if ($DryRun) { $l } else { $l | Out-File -FilePath $logFile -Append -Encoding utf8 } }
$st = @{ procs = @{}; cfg = @{ watchdog = $true; minFreeGb = 3; frozenMin = 10 } }
if (Test-Path $stateFile) { try { $j = Get-Content $stateFile -Raw | ConvertFrom-Json; foreach ($p in $j.procs.PSObject.Properties) { $st.procs[$p.Name] = $p.Value }; if ($j.cfg) { $st.cfg = @{ watchdog = $j.cfg.watchdog -ne $false; minFreeGb = [double]$j.cfg.minFreeGb; frozenMin = [int]$j.cfg.frozenMin } } } catch { } }
if (-not ($st.cfg.minFreeGb -ge 1)) { $st.cfg.minFreeGb = 3 }; if (-not ($st.cfg.frozenMin -ge 5)) { $st.cfg.frozenMin = 10 }

# ---- memory ----
$os = Get-CimInstance Win32_OperatingSystem
$ramFree = [int]($os.FreePhysicalMemory / 1KB); $commitFree = [int]($os.FreeVirtualMemory / 1KB); $ramTotal = [int]($os.TotalVisibleMemorySize / 1KB)
$pages = 0; try { $pages = [int](Get-Counter '\Memory\Pages/sec' -ErrorAction Stop).CounterSamples[0].CookedValue } catch { }
$friendly = @{ 'PBIDesktop' = 'Power BI Desktop'; 'msmdsrv' = 'Power BI Desktop'; 'Microsoft.Mashup.Container.NetFX45' = 'Power BI / Excel data refresh'; 'Microsoft.Mashup.Container' = 'Power BI / Excel data refresh';
  'EXCEL' = 'Excel'; 'chrome' = 'Google Chrome'; 'msedge' = 'Microsoft Edge'; 'msedgewebview2' = 'Edge WebView (Teams / Outlook)'; 'ms-teams' = 'Teams'; 'OUTLOOK' = 'Outlook'; 'node' = 'Sarwa Chronic bridges'; 'avp' = 'Kaspersky' }
$top = Get-Process | Group-Object { $n = $_.ProcessName; if ($friendly.ContainsKey($n)) { $friendly[$n] } else { $n } } |
  ForEach-Object { [pscustomobject]@{ name = $_.Name; mb = [int](($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB) } } | Sort-Object mb -Descending | Select-Object -First 4
# (23 Dec 18:35) RAM alone is NOT "out of memory": right after waking from sleep Windows reads pages back (233 MB RAM free,
# 120,000 pages/s) while 11.8 GB were free – the banner blamed Chrome for a sleep. Low = the commit really runs out (Power BI that
# afternoon: 1.5 GB), or RAM thrashing in 3 checks in a row (6 minutes) – never one reading.
$prevRuns = 0; if (Test-Path $stateFile) { try { $prevRuns = [int](Get-Content $stateFile -Raw | ConvertFrom-Json).ramRuns } catch { } }
$ramRuns = if ($ramFree -lt 400 -and $pages -gt 5000) { $prevRuns + 1 } else { 0 }; $st.ramRuns = $ramRuns
$low = ($commitFree -lt $st.cfg.minFreeGb * 1024) -or ($ramRuns -ge 3)

# ---- the bridges: frozen = no CPU at all for N minutes ----
$now = Get-Date; $bridges = @(); $restarted = @()
$kinds = [ordered]@{ 'icare-bridge.mjs' = 'i-CARE reader'; 'wa-bridge.mjs' = 'WhatsApp'; 'mail-web.mjs' = 'mail bridge'; 'bridge.mjs' = 'portal bridge' }
$seen = @{}
foreach ($p in Get-CimInstance Win32_Process -Filter "Name='node.exe'") {
  $kind = $null; foreach ($k in $kinds.Keys) { if ($p.CommandLine -match [regex]::Escape($k)) { $kind = $kinds[$k]; break } }; if (-not $kind) { continue }
  $cpu = [double]($p.KernelModeTime + $p.UserModeTime) / 1e7; $key = [string]$p.ProcessId; $seen[$key] = $true
  $prev = $st.procs[$key]; $since = $now
  if ($prev -and [math]::Abs([double]$prev.cpu - $cpu) -lt 0.001) { $since = [datetime]$prev.since } elseif (-not $prev) { $since = $now }
  $st.procs[$key] = @{ cpu = $cpu; since = $since.ToString('o'); kind = $kind }
  $frozenMin = [int]($now - $since).TotalMinutes
  try { $gp = Get-Process -Id $p.ProcessId -ErrorAction Stop; if ($gp.PriorityClass -ne 'AboveNormal' -and -not $DryRun) { $gp.PriorityClass = 'AboveNormal' } } catch { }
  $b = [ordered]@{ name = $kind; frozenMin = $frozenMin; restarted = $false }
  if ($frozenMin -ge $st.cfg.frozenMin) {
    if ($low) { Write-Log "$kind frozen for $frozenMin min – NOT ended: memory is low (commit free $commitFree MB) – it would freeze again" }
    elseif ($st.cfg.watchdog) {
      Write-Log "$kind frozen for $frozenMin min (no CPU) – ended, its task starts it again"
      if (-not $DryRun) { & taskkill.exe /T /F /PID $p.ProcessId 2>&1 | Out-Null }; $b.restarted = $true; $restarted += $kind; $st.procs.Remove($key)
    }
  }
  $bridges += [pscustomobject]$b
}
foreach ($k in @($st.procs.Keys)) { if (-not $seen[$k]) { $st.procs.Remove($k) } }
if ($low) { Write-Log ("memory low: commit free $commitFree MB, RAM free $ramFree MB, $pages pages/s – " + (($top | ForEach-Object { "$($_.name) $($_.mb) MB" }) -join ', ')) }

# ---- report ----
$body = @{ action = 'pc_health'; pc = $env:COMPUTERNAME; ramFreeMb = $ramFree; ramTotalMb = $ramTotal; commitFreeMb = $commitFree; pagesSec = $pages; low = $low; top = @($top); bridges = @($bridges); restarted = @($restarted) }
if ($DryRun) { $body | ConvertTo-Json -Depth 4; exit 0 }
try {
  if (-not $TokenFile) { $TokenFile = Join-Path $dir 'bridge.token.xml' }
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Import-Clixml $TokenFile).token))
  $r = Invoke-RestMethod -Method Post -Uri ($SupabaseUrl.TrimEnd('/') + '/functions/v1/portal') -Headers @{ 'x-portal-token' = $plain } -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 4 -Compress) -TimeoutSec 30
  if ($r.cfg) { $st.cfg = @{ watchdog = $r.cfg.watchdog -ne $false; minFreeGb = [double]$r.cfg.minFreeGb; frozenMin = [int]$r.cfg.frozenMin } }
} catch { Write-Log ("report not sent: " + $_.Exception.Message) }
$st | ConvertTo-Json -Depth 4 | Out-File -FilePath $stateFile -Encoding utf8
# keep the log small
if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 2MB) { Get-Content $logFile -Tail 2000 | Out-File "$logFile.tmp" -Encoding utf8; Move-Item "$logFile.tmp" $logFile -Force }
