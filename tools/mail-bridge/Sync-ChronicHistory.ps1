<#
  Sync-ChronicHistory.ps1 - sends the GlobeMed chronic medication history to the Sarwa Chronic helpdesk.
  Reads the monthly exports in "Chronic Validations\All chronic Sarwa" (the same files the
  "Chronic Validation Dashboard" Power BI report uses), keeps one line per member + medicine
  (the most recent month wins) and uploads only what changed since the last run.
  Not uploaded: dates of birth, staff codes.
  Mobile numbers (15 Dec 2026, decided "Upload, restricted"): each member's newest valid Egyptian mobile goes to a separate
  table (member_contact) that nobody reads directly - the helpdesk shows it masked; a full number is opened one at a time,
  with a reason, and every opening is logged. Only changed numbers are sent; more than 2,000 changed ones wait for the night.
  Usage: powershell -NoProfile -ExecutionPolicy Bypass -File Sync-ChronicHistory.ps1 [-Force]
#>
param(
  [string]$Folder = 'D:\SharePoint\OneDrive - Sarwa Life\Chronic Validations\All chronic Sarwa',
  [switch]$Force,
  [int]$BigUpload = 20000,   # more changed lines than this: uploaded only at night (22:00-06:00)
  [int]$BatchSize = 500,     # lines per call
  [int]$PauseSec = 3,        # pause after each call (30 s when the server is slow)
  [int]$BigContacts = 2000   # more changed mobile numbers than this: sent only at night (22:00-06:00)
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Home2 = Join-Path $env:LOCALAPPDATA 'ChronicIntake'
$StateFile = Join-Path $Home2 'history_state.json'
$ContactFile = Join-Path $Home2 'contact_state.json'   # ksig + one short hash per member's number (never the number itself)
$LogFile = Join-Path $Home2 'log.txt'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Cfg = [IO.File]::ReadAllText((Join-Path $Home2 'bridge.json'), $Utf8) | ConvertFrom-Json
function Log($m) { $line = '{0:yyyy-MM-dd HH:mm:ss}  History: {1}' -f (Get-Date), $m; Add-Content -Path $LogFile -Value $line -Encoding UTF8; Write-Output $line }
function Bridge($body, $timeout = 180) {
  $r = Invoke-WebRequest -Method Post -Uri $Cfg.url -Headers @{ 'x-bridge-token' = $Cfg.token } -ContentType 'application/json; charset=utf-8' -Body $Utf8.GetBytes(($body | ConvertTo-Json -Depth 6 -Compress)) -TimeoutSec $timeout -UseBasicParsing
  $ms = New-Object IO.MemoryStream; $r.RawContentStream.Position = 0; $r.RawContentStream.CopyTo($ms); $Utf8.GetString($ms.ToArray()) | ConvertFrom-Json
}
$mutex = New-Object System.Threading.Mutex($false, 'Global\ChronicHistorySync')
if (-not $mutex.WaitOne(0)) { Log 'already running - skipped'; return }
try {
  $files = @(Get-ChildItem -LiteralPath $Folder -Filter '*.xls' -File | Sort-Object LastWriteTime)
  # 'h2|' (19 Dec 2026): each line also carries the Staff Code and the net (Total Price - Copayment) - every line is sent once more (at night)
  $sig = 'h2|' + (($files | ForEach-Object { $_.Name + ':' + $_.Length + ':' + $_.LastWriteTimeUtc.Ticks }) -join '|')
  $state = @{ sig = ''; csig = ''; hashes = @{} }
  if (Test-Path $StateFile) { $s = Get-Content $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json; $state.sig = $s.sig; $state.csig = "$($s.csig)"; foreach ($p in $s.hashes.PSObject.Properties) { $state.hashes[$p.Name] = $p.Value } }
  # csig: the files the contract dates were last sent from (28 Nov 2026: contract dates added - sent once even if no file changed;
  # version 2: the policy number is the "Certificate NBR" column - the "Policy Number" column holds the holder's name;
  # version 3: the starting day of each contract is counted here and sent with the dates;
  # version 4: each member's monthly treatment cost is sent too;
  # version 5 (15 Dec 2026): the Risk Carrier (code + name) is sent with each contract - one carrier per contract in the files)
  $cver = '5'; $csigWant = "$cver|$sig"
  $kstate = @{ ksig = ''; hashes = @{} }
  if (Test-Path $ContactFile) { try { $s2 = Get-Content $ContactFile -Raw -Encoding UTF8 | ConvertFrom-Json; $kstate.ksig = "$($s2.ksig)"; foreach ($p in $s2.hashes.PSObject.Properties) { $kstate.hashes[$p.Name] = $p.Value } } catch { } }
  $kver = '1'; $ksigWant = "$kver|$sig"
  if (-not $Force -and $state.sig -eq $sig -and $state.csig -eq $csigWant -and $kstate.ksig -eq $ksigWant) { Log 'no file changed - nothing to do'; return }
  # a big upload already found for these same files waits for the night - do not read all the files again every 30 minutes
  $WaitFile = Join-Path $Home2 'history_wait.json'; $hour = (Get-Date).Hour; $night = ($hour -ge 22 -or $hour -lt 6)
  if (-not $Force -and -not $night -and (Test-Path $WaitFile)) { try { $w = Get-Content $WaitFile -Raw -Encoding UTF8 | ConvertFrom-Json; if ($w.sig -eq $sig) { Log ("{0:N0} changed lines still wait for the night upload (22:00-06:00)" -f [int]$w.count); return } } catch { } }
  # the helpdesk server must answer quickly before any upload starts (a busy database is not loaded further)
  try { $t0 = Get-Date; $null = Bridge @{ action = 'history_stats' } 20; if (((Get-Date) - $t0).TotalSeconds -gt 10) { Log 'the helpdesk server is slow - nothing sent, tried again in 30 minutes'; return } }
  catch { Log ('the helpdesk server is not answering - nothing sent, tried again in 30 minutes (' + $_.Exception.Message + ')'); return }

  $culture = [Globalization.CultureInfo]::InvariantCulture
  function D($s) { $s = "$s".Trim(); if (-not $s) { return $null }; try { return [datetime]::ParseExact($s, 'dd-MMM-yy', $culture).ToString('yyyy-MM-dd') } catch { return $null } }
  function N($s) { $s = "$s".Trim(); if (-not $s) { return $null }; $v = 0.0; if ([double]::TryParse($s, [Globalization.NumberStyles]::Float, $culture, [ref]$v)) { return $v }; return $null }

  $agg = @{}   # key member|code -> hashtable row
  $con = @{}   # contract -> dates of its newest line (Effective / Expiry DATE, Policy Number, holder)
  $cmd = @{}   # contract|member -> starting day (the server is too slow to work this out from 290,000 lines)
  $mob = @{}   # member -> newest line's mobile (d = distribution date, m = 01xxxxxxxxx or '' when not valid)
  function EgMobile($t) { $d = ("$t" -replace '\D', '') -replace '^(00)?20(?=1[0125]\d{8}$)', ''; if ($d -match '^1[0125]\d{8}$') { $d = '0' + $d }; if ($d -match '^01[0125]\d{8}$') { return $d }; return '' }
  $since = (Get-Date).AddDays(-400).ToString('yyyy-MM-dd')
  $rowsRead = 0
  foreach ($f in $files) {
    # GlobeMed exports are Arabic Windows text (code page 1256), not UTF-8 – reading them as UTF-8 broke names such as
    # "MSMEDA – The Cabinet" and Arabic holder names. Use UTF-8 only when the file really is valid UTF-8.
    $enc = [Text.Encoding]::GetEncoding(1256)
    try { $bytes = [IO.File]::ReadAllBytes($f.FullName); if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $enc = [Text.Encoding]::UTF8 } else { [void](New-Object Text.UTF8Encoding($false, $true)).GetString($bytes); $enc = [Text.Encoding]::UTF8 } } catch { }
    $bytes = $null
    $r = New-Object IO.StreamReader($f.FullName, $enc)
    $h = $r.ReadLine(); if (-not $h) { $r.Close(); continue }
    $hdr = $h.Split("`t") | ForEach-Object { $_.Trim() }
    $ix = @{}; for ($i = 0; $i -lt $hdr.Count; $i++) { if (-not $ix.ContainsKey($hdr[$i])) { $ix[$hdr[$i]] = $i } }
    if (-not $ix.ContainsKey('Individual NBR') -or -not $ix.ContainsKey('Medicine CODE')) { $r.Close(); Log "skipped $($f.Name) (not a chronic export)"; continue }
    $g = { param($c, $n) if ($ix.ContainsKey($n) -and $ix[$n] -lt $c.Count) { $c[$ix[$n]].Trim() } else { '' } }
    while ($null -ne ($l = $r.ReadLine())) {
      $c = $l.Split("`t"); if ($c.Count -lt 30) { continue }
      $member = & $g $c 'Individual NBR'; $code = & $g $c 'Medicine CODE'
      if ($member -notmatch '^\d{4,12}$' -or -not $code) { continue }
      $rowsRead++
      $dist = D (& $g $c 'Distribution Date'); $key = "$member|$code"
      $cn = & $g $c 'Contract'
      # starting day: per contract + member the day of the month of the newest line's Start Date (lines of the last 13 months)
      if ($cn -match '^\d{4,12}$' -and $dist -and $dist -ge $since) { $sd = D (& $g $c 'Start Date'); if ($sd) { $mk = "$cn|$member"; $o = $cmd[$mk]; if (-not $o -or $dist -ge $o.d) { $cmd[$mk] = @{ d = $dist; day = [int]$sd.Substring(8, 2) } } } }
      if ($cn -match '^\d{4,12}$') { $cc = $con[$cn]; if (-not $cc -or ($dist -and (-not $cc.seen -or $dist -gt $cc.seen))) { $con[$cn] = @{ contract = $cn; policy_holder = (& $g $c 'Policy Holder Name'); policy_no = $(if ((& $g $c 'Certificate NBR') -match '^\d{6,12}$') { & $g $c 'Certificate NBR' } else { & $g $c 'Policy Number' }); risk_carrier = (& $g $c 'Risk Carrier'); risk_carrier_name = (& $g $c 'Risk Carrier NAME'); effective = (D (& $g $c 'Effective DATE')); expiry = (D (& $g $c 'Expiry DATE')); seen = $dist } } }
      if ($ix.ContainsKey('Mobile')) { $om = $mob[$member]; if (-not $om -or -not $dist -or -not $om.d -or $dist -ge $om.d) { $mob[$member] = @{ d = $dist; m = (EgMobile (& $g $c 'Mobile')) } } }
      $cur = $agg[$key]
      if ($cur) {
        if ($dist) { if (-not $cur.first_dist -or $dist -lt $cur.first_dist) { $cur.first_dist = $dist }; [void]$cur.mset.Add($dist.Substring(0, 7)) }
        if ($dist -and $cur.last_dist -and $dist -lt $cur.last_dist) { continue }   # older line: keep the newer details
      } else { $cur = @{ first_dist = $dist; mset = New-Object 'System.Collections.Generic.HashSet[string]' }; if ($dist) { [void]$cur.mset.Add($dist.Substring(0, 7)) }; $agg[$key] = $cur }
      $dis = @(); foreach ($p in @(@('Disease1', 'Disease Description1'), @('Disease2', 'Disease Description2'), @('Disease3', 'Disease Decsription3'))) { $dc = & $g $c $p[0]; if ($dc) { $dis += [ordered]@{ code = $dc; desc = (& $g $c $p[1]) } } }
      $cur.member = $member; $cur.med_code = $code; $cur.med_desc = & $g $c 'Medicine Description'
      $cur.member_name = & $g $c 'Individual Name'; $cur.principal_id = & $g $c 'Principle ID'; $cur.policy_holder = & $g $c 'Policy Holder Name'; $cur.contract = & $g $c 'Contract'
      $cur.relation = & $g $c 'Relation'; $cur.gender = & $g $c 'Gender'; $ag = N (& $g $c 'Adherent Age'); $cur.age = $(if ($null -ne $ag) { [int]$ag } else { $null })
      $cur.diseases = $dis; $cur.status = & $g $c 'Medicine Status Description'
      $cur.qty = N (& $g $c 'Quantity'); $cur.qty_type = & $g $c 'Quantity Type'; $cur.units_needed = N (& $g $c 'Number of Unit Needed'); $cur.units_taken = N (& $g $c 'Number of Unit Taken')
      $cur.daily = N (& $g $c 'Daily'); $cur.monthly = N (& $g $c 'Monthly'); $cur.unit_price = N (& $g $c 'Unit Price')
      $cur.cov_start = D (& $g $c 'Start Date'); $cur.cov_end = D (& $g $c 'End Date'); $cur.provider = & $g $c 'Provider'
      $drc = & $g $c 'DRC Description'; if (-not $drc) { $drc = & $g $c 'DRC' }; $cur.drc = $drc; $cur.last_dist = $dist
      $cur.staff_code = & $g $c 'Staff Code'; $tp = N (& $g $c 'Total Price'); $cp = N (& $g $c 'Copayment'); $cur.net = $(if ($null -ne $tp) { [Math]::Round($tp - $(if ($null -ne $cp) { $cp } else { 0 }), 2) } else { $null })
    }
    $r.Close()
    Log ("read {0} ({1:N0} lines so far, {2:N0} member-medicines)" -f $f.Name, $rowsRead, $agg.Count)
  }

  # upload only new / changed lines
  $sha = [Security.Cryptography.SHA1]::Create(); $send = New-Object System.Collections.Generic.List[object]; $sendKeys = New-Object System.Collections.Generic.List[string]; $newHashes = @{}
  foreach ($k in $agg.Keys) {
    $v = $agg[$k]
    $row = [ordered]@{ member = $v.member; med_code = $v.med_code; med_desc = $v.med_desc; member_name = $v.member_name; principal_id = $v.principal_id; contract = $v.contract; policy_holder = $v.policy_holder; relation = $v.relation; gender = $v.gender; age = $v.age; diseases = @($v.diseases); status = $v.status; qty = $v.qty; qty_type = $v.qty_type; units_needed = $v.units_needed; units_taken = $v.units_taken; daily = $v.daily; monthly = $v.monthly; unit_price = $v.unit_price; cov_start = $v.cov_start; cov_end = $v.cov_end; provider = $v.provider; drc = $v.drc; first_dist = $v.first_dist; last_dist = $v.last_dist; months = $v.mset.Count; staff_code = $(if ($v.staff_code) { $v.staff_code } else { $null }); net = $v.net }
    $js = $row | ConvertTo-Json -Depth 4 -Compress
    $hh = [Convert]::ToBase64String($sha.ComputeHash($Utf8.GetBytes($js))).Substring(0, 12)
    $newHashes[$k] = $hh
    if ($Force -or $state.hashes[$k] -ne $hh) { $send.Add($row); $sendKeys.Add($k) }
  }
  # 9 Dec 2026: two uploads of ~220,000 lines in working hours (1,000 lines a call, no pause) used up the database disk's
  # allowance and took the whole helpdesk down. Now: a big upload waits for the night, every upload is paced (500 lines,
  # a pause after each call, longer when the server is slow), it stops when the server struggles, and the progress is
  # saved as it goes, so a stopped run never sends the same lines again.
  $hour = (Get-Date).Hour
  if (Test-Path $WaitFile) { Remove-Item -LiteralPath $WaitFile -ErrorAction SilentlyContinue }
  if (-not $Force -and $send.Count -gt $BigUpload -and -not ($hour -ge 22 -or $hour -lt 6)) {
    Log ("{0:N0} member-medicines, {1:N0} new or changed - a big upload: waits for the night (22:00-06:00) so the helpdesk stays fast" -f $agg.Count, $send.Count)
    [IO.File]::WriteAllText($WaitFile, ([pscustomobject]@{ sig = $sig; count = $send.Count; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress), $Utf8)
    return
  }
  Log ("{0:N0} member-medicines, {1:N0} new or changed - uploading (paced)" -f $agg.Count, $send.Count)
  $done = 0; $slowRow = 0
  function Save-Progress { [IO.File]::WriteAllText($StateFile, ([pscustomobject]@{ sig = $state.sig; csig = $state.csig; at = (Get-Date).ToString('o'); hashes = $state.hashes } | ConvertTo-Json -Depth 3 -Compress), $Utf8) }
  for ($i = 0; $i -lt $send.Count; $i += $BatchSize) {
    $n = [Math]::Min($BatchSize, $send.Count - $i); $batch = $send.GetRange($i, $n)
    $ok = $false; $t0 = Get-Date
    # short internet / DNS outages: retry up to 3 times, then stop - the next run goes on from the saved progress
    for ($try = 1; $try -le 3 -and -not $ok; $try++) { try { $res = Bridge @{ action = 'history_upsert'; rows = @($batch) } 60; if ($res.error) { throw $res.error }; $ok = $true } catch { if ($try -eq 3) { Save-Progress; throw ("server not answering - stopped after {0:N0} of {1:N0}; the rest goes in a later run" -f $done, $send.Count) }; Start-Sleep -Seconds (60 * $try) } }
    for ($j = $i; $j -lt $i + $n; $j++) { $kk = $sendKeys[$j]; $state.hashes[$kk] = $newHashes[$kk] }
    $done += $n
    $secs = ((Get-Date) - $t0).TotalSeconds
    if ($secs -gt 8) { $slowRow++ } else { $slowRow = 0 }
    if ($slowRow -ge 3) { Save-Progress; throw ("the server is slow ({0:N0} s a call) - stopped after {1:N0} of {2:N0} to keep the helpdesk fast; the rest goes in a later run" -f $secs, $done, $send.Count) }
    if ((($i / $BatchSize) % 20) -eq 19) { Save-Progress; Log ("uploaded {0:N0} / {1:N0}" -f $done, $send.Count) }
    Start-Sleep -Seconds $(if ($secs -gt 4) { 30 } else { $PauseSec })
  }
  # contract dates (a few thousand lines): all of them each time the files change; the server keeps the newest per contract
  $csig = $state.csig
  try {
    $days = @{}; foreach ($k in $cmd.Keys) { $cn = $k.Split('|')[0]; if (-not $days[$cn]) { $days[$cn] = @{} }; $dd = $cmd[$k].day; $days[$cn][$dd] = 1 + [int]$days[$cn][$dd] }
    $cl = @($con.Values | ForEach-Object {
      $row = [ordered]@{ contract = $_.contract; policy_holder = $_.policy_holder; policy_no = $_.policy_no; risk_carrier = $_.risk_carrier; risk_carrier_name = $_.risk_carrier_name; effective = $_.effective; expiry = $_.expiry; seen = $_.seen }
      $dm = $days[$_.contract]
      if ($dm) { $r = @($dm.GetEnumerator() | Sort-Object { -$_.Value }, { $_.Key }); $tot = ($dm.Values | Measure-Object -Sum).Sum
        $row.start_day = [int]$r[0].Key; $row.day_share = [Math]::Round($r[0].Value / $tot, 3); $row.members = [int]$tot; if ($r.Count -gt 1) { $row.second_day = [int]$r[1].Key } }
      $row })
    $cn = 0; for ($i = 0; $i -lt $cl.Count; $i += 1000) { $res = Bridge @{ action = 'contracts_upsert'; rows = @($cl[$i..([Math]::Min($i + 999, $cl.Count - 1))]) }; if ($res.error) { throw $res.error }; $cn += [int]$res.n }
    Log ("contract dates: {0:N0} contracts, {1:N0} updated" -f $cl.Count, $cn)
    # (each member's monthly treatment cost is recalculated every night inside the database from all the history - job
    #  member_cost_nightly - the files in this folder hold only part of it)
    $csig = $csigWant
  } catch { Log ('contract dates / member costs not sent: ' + $_.Exception.Message) }
  [IO.File]::WriteAllText($StateFile, ([pscustomobject]@{ sig = $sig; csig = $csig; at = (Get-Date).ToString('o'); hashes = $newHashes } | ConvertTo-Json -Depth 3 -Compress), $Utf8)
  # mobile numbers (restricted table): only new / changed ones, paced; a big first upload waits for the night
  try {
    $ksend = New-Object System.Collections.Generic.List[object]; $kNew = @{}; $kBad = 0
    foreach ($k in $mob.Keys) { $v = $mob[$k]; if (-not $v.m) { $kBad++; continue }
      $hh = [Convert]::ToBase64String($sha.ComputeHash($Utf8.GetBytes($k + '|' + $v.m))).Substring(0, 10); $kNew[$k] = $hh
      if ($Force -or $kstate.hashes[$k] -ne $hh) { $ksend.Add([ordered]@{ member = $k; mobile = $v.m; seen = $v.d }) } }
    $hour = (Get-Date).Hour
    if (-not $Force -and $ksend.Count -gt $BigContacts -and -not ($hour -ge 22 -or $hour -lt 6)) {
      Log ("mobiles: {0:N0} members with a valid number ({1:N0} without), {2:N0} new or changed - waits for the night (22:00-06:00)" -f $kNew.Count, $kBad, $ksend.Count)
      [IO.File]::WriteAllText($WaitFile, ([pscustomobject]@{ sig = $sig; count = $ksend.Count; what = 'mobiles'; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress), $Utf8)
    } else {
      $kdone = 0; $slowRow = 0
      function Save-Contacts($ks) { [IO.File]::WriteAllText($ContactFile, ([pscustomobject]@{ ksig = $ks; at = (Get-Date).ToString('o'); hashes = $kstate.hashes } | ConvertTo-Json -Depth 3 -Compress), $Utf8) }
      for ($i = 0; $i -lt $ksend.Count; $i += $BatchSize) {
        $n = [Math]::Min($BatchSize, $ksend.Count - $i); $batch = $ksend.GetRange($i, $n); $t0 = Get-Date
        $res = Bridge @{ action = 'contacts_upsert'; rows = @($batch) } 60; if ($res.error) { throw $res.error }
        foreach ($b in $batch) { $kstate.hashes[$b.member] = $kNew[$b.member] }
        $kdone += $n; $secs = ((Get-Date) - $t0).TotalSeconds
        if ($secs -gt 8) { $slowRow++ } else { $slowRow = 0 }
        if ($slowRow -ge 3) { Save-Contacts ''; throw ("the server is slow - stopped after {0:N0} of {1:N0} numbers; the rest goes in a later run" -f $kdone, $ksend.Count) }
        if ((($i / $BatchSize) % 20) -eq 19) { Save-Contacts '' }
        Start-Sleep -Seconds $(if ($secs -gt 4) { 30 } else { $PauseSec })
      }
      Save-Contacts $ksigWant
      Log ("mobiles: {0:N0} members with a valid number ({1:N0} without), {2:N0} sent" -f $kNew.Count, $kBad, $kdone)
    }
  } catch { Log ('mobiles not sent: ' + $_.Exception.Message) }
  Log ("done: {0:N0} uploaded, server has {1:N0} lines" -f $done, (Bridge @{ action = 'history_stats' }).rows)
  try { $cr = Bridge @{ action = 'catalog_refresh' }; Log ("medicine search list: {0:N0} medicines" -f $cr.medicines) } catch { Log ('medicine list refresh failed: ' + $_.Exception.Message) }
}
catch { Log ('FAILED: ' + $_.Exception.Message); exit 1 }
finally { $mutex.ReleaseMutex() }
