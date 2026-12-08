<#
  Chronic-Bridge-Loop.ps1 - keeps the Chronic mail bridge running all the time (like Outlook's send/receive).
  Every 20 seconds: new Chronic@sarwa.life emails -> helpdesk tickets, helpdesk replies -> sent from Outlook.
  Started at logon by the "Chronic Mail Bridge" task (Install-ChronicTask.ps1). Only one copy runs at a time.

  27 Nov 2026: while a run works, Outlook is watched every 15 s and its state is reported to the helpdesk every minute
  (bridge action mail_health): security question open ("A program is trying to access email address information" - Outlook
  asks when the antivirus is out of date), Outlook closed / not responding, a run busy for long. The helpdesk banner then
  says WHY replies wait. Nothing here answers the security question: that stays a person's decision.

  8 Dec 2026: the direct link to the mail server (mail-web.mjs, run with the Node already on this PC). It reads the mailbox
  and sends the replies through the mail server itself, signed in as the Windows user of this PC - Outlook is not used, so
  Outlook has nothing to ask. Which way is used is the admin's choice in the helpdesk (Settings > Portal > Mail link); the
  choice arrives with the answer to the health report and is kept in mail-mode.json. Default: Outlook, exactly as before.
    emails in  = direct link : every round runs mail-web.mjs. When it cannot reach the mail server (exit 3) or fails 3 rounds
                               in a row, that round runs the Outlook script instead - nothing waits.
    replies    = Outlook     : the Outlook script runs with -SendOnly, and only when a reply is waiting (exit 10).
    replies    = direct link : mail-web.mjs sends them. If the mail server says this Windows user may not send as the mailbox
                               (exit 4), sending goes back to Outlook until this loop is started again.
  8 Dec 2026 (b): with emails in = direct link, the emails never wait for Outlook. A send that waits on Outlook's security
  question is not waited for: the following rounds go on reading the mailbox through the direct link (told not to send, so
  nothing is sent twice) while the helpdesk shows why the replies wait.
  8 Dec 2026 (c): WEB ONLY. With emails in = direct link AND replies = direct link, Outlook is never started - not even when
  the mail server cannot be reached for a moment (that brought Outlook and its question back at 11:59). Such a round is simply
  tried again 20 seconds later and the helpdesk is told. Outlook is used only when the admin chose it, or when the mail server
  refuses this Windows user as sender of the mailbox (then only for the replies).
#>
param([int]$EverySeconds = 20, [switch]$Check)   # -Check: print what the watch sees now, then stop (read only)
$ErrorActionPreference = 'Continue'
$Home2  = Join-Path $env:LOCALAPPDATA 'ChronicIntake'
$script = Join-Path $Home2 'Save-ChronicEmails.ps1'
$log    = Join-Path $Home2 'log.txt'

# ---- Outlook watch (read only: window titles / texts and the antivirus status Windows reports) ----
try {
  Add-Type -ErrorAction Stop -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class ChronicOutlookWatch {
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc f, IntPtr p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  // the text of a visible Outlook dialog that asks about programmatic access ("A program is trying to ..."), else ""
  public static string Prompt(uint pid) {
    string found = "";
    EnumWindows((h, p) => {
      uint q; GetWindowThreadProcessId(h, out q); if (q != pid || !IsWindowVisible(h)) return true;
      var cl = new StringBuilder(64); GetClassName(h, cl, 64); if (cl.ToString() != "#32770") return true;
      EnumChildWindows(h, (c, p2) => { var s = new StringBuilder(400); GetWindowText(c, s, 400); var t = s.ToString(); if (t.Contains("A program is trying")) { found = t; return false; } return true; }, IntPtr.Zero);
      return found.Length == 0;
    }, IntPtr.Zero);
    return found;
  }
}
'@
} catch { }
$Utf8 = New-Object Text.UTF8Encoding($false)
$Cfg = $null; try { $Cfg = [IO.File]::ReadAllText((Join-Path $Home2 'bridge.json'), $Utf8) | ConvertFrom-Json } catch { }
$script:avText = ''; $script:avAt = [datetime]::MinValue
function Get-AvText {   # what Windows Security Center says about the antivirus (Outlook asks when it is not "on and up to date")
  if (((Get-Date) - $script:avAt).TotalMinutes -lt 10) { return $script:avText }
  $script:avAt = Get-Date
  try {
    $bad = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object {
      $s = '{0:X6}' -f $_.productState; $on = $s.Substring(2, 2) -in '10', '11'; $fresh = $s.Substring(4, 2) -eq '00'
      if ($on -and -not $fresh) { "$($_.displayName): definitions out of date" } })
    $script:avText = ($bad -join '; ')
  } catch { $script:avText = '' }
  return $script:avText
}
function Get-OutlookState($run) {
  $o = Get-Process OUTLOOK -ErrorAction SilentlyContinue | Select-Object -First 1
  $secs = if ($run) { [int]((Get-Date) - $run.StartTime).TotalSeconds } else { 0 }
  if (-not $o) { return @{ state = 'outlook_closed'; detail = 'Outlook is not running'; run_secs = $secs } }
  $p = ''; try { $p = [ChronicOutlookWatch]::Prompt([uint32]$o.Id) } catch { }
  if ($p) { return @{ state = 'security_prompt'; detail = ('Outlook asks: "' + ($p -replace '\s+', ' ').Substring(0, [Math]::Min(110, ($p -replace '\s+', ' ').Length)) + '" - waiting for someone at this PC to answer'); run_secs = $secs } }
  if (-not $o.Responding) { return @{ state = 'not_responding'; detail = 'Outlook is not responding'; run_secs = $secs } }
  if ($secs -gt 300) { return @{ state = 'run_stuck'; detail = "a mail run has been working for $([int]($secs / 60)) min"; run_secs = $secs } }
  return @{ state = 'ok'; detail = ''; run_secs = $secs }
}
# ---- the direct link to the mail server (8 Dec 2026) ----
$webScript = Join-Path $Home2 'mail-web.mjs'
$node      = Join-Path $env:LOCALAPPDATA 'ChronicPortalBridge\node\node.exe'
$modeFile  = Join-Path $Home2 'mail-mode.json'
$script:mode = @{ intake = 'outlook'; send = 'outlook' }
try { $m0 = [IO.File]::ReadAllText($modeFile, $Utf8) | ConvertFrom-Json; if ($m0.intake -eq 'web') { $script:mode.intake = 'web'; if ($m0.send -eq 'web') { $script:mode.send = 'web' } } } catch { }
$script:via = 'outlook'; $script:webNote = ''; $script:webFails = 0; $script:sendDenied = $false; $script:webDownAt = $null
function Use-Web { return ($script:mode.intake -eq 'web') -and (Test-Path $webScript) -and (Test-Path $node) }
function Send-ByWeb { return (Use-Web) -and ($script:mode.send -eq 'web') -and (-not $script:sendDenied) }
function Set-Mode($m) {   # the admin's choice, as the helpdesk answered it
  if (-not $m) { return }
  $i = if ($m.intake -eq 'web') { 'web' } else { 'outlook' }; $sd = if ($i -eq 'web' -and $m.send -eq 'web') { 'web' } else { 'outlook' }
  if ($i -eq $script:mode.intake -and $sd -eq $script:mode.send) { return }
  $script:mode = @{ intake = $i; send = $sd }; $script:sendDenied = $false; $script:webFails = 0
  try { [IO.File]::WriteAllText($modeFile, (@{ intake = $i; send = $sd; at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress), $Utf8) } catch { }
  Add-Content -Path $log -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss}  Mail link mode set in the helpdesk: emails in = {1}, replies = {2}' -f (Get-Date), $i, $sd)
}
$script:lastState = ''; $script:lastSent = [datetime]::MinValue
function Send-Health($run, $h0) {   # $h0: the state of a round that did not need Outlook (direct link)
  if (-not $Cfg) { return }
  $h = if ($h0) { $h0 } else { Get-OutlookState $run }
  $key = $h.state + '|' + $script:via + '|' + $script:webNote
  if ($key -eq $script:lastState -and ((Get-Date) - $script:lastSent).TotalSeconds -lt 60) { return }   # on change, else once a minute
  try {
    $json = @{ action = 'mail_health'; state = $h.state; detail = $h.detail; av = (Get-AvText); pc = $env:COMPUTERNAME; run_secs = $h.run_secs; via = $script:via; send = $(if (Send-ByWeb) { 'web' } else { 'outlook' }); web = $script:webNote } | ConvertTo-Json -Compress
    $r = Invoke-WebRequest -Method Post -Uri $Cfg.url -Headers @{ 'x-bridge-token' = $Cfg.token } -ContentType 'application/json; charset=utf-8' -Body $Utf8.GetBytes($json) -TimeoutSec 20 -UseBasicParsing
    if ($key -ne $script:lastState) { Add-Content -Path $log -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss}  Mail link state: {1}{2} (emails in: {3}{4})' -f (Get-Date), $h.state, $(if ($h.detail) { ' - ' + $h.detail } else { '' }), $script:via, $(if ($script:webNote) { '; direct link: ' + $script:webNote } else { '' })) }
    $script:lastState = $key; $script:lastSent = Get-Date
    try { Set-Mode (($r.Content | ConvertFrom-Json).mode) } catch { }
  } catch { }
}
# one round of the direct link. Returns what Outlook still has to do this round: 'none', 'send' (only the waiting replies) or 'all'
function Invoke-WebRound([switch]$IntakeOnly) {
  $a = @('--use-system-ca', "`"$webScript`""); if ($IntakeOnly -or -not (Send-ByWeb)) { $a += '--no-send' }
  $w = Start-Process -FilePath $node -ArgumentList $a -WindowStyle Hidden -PassThru; $null = $w.Handle
  while (-not $w.WaitForExit(15000)) {
    $secs = [int]((Get-Date) - $w.StartTime).TotalSeconds
    if ($secs -gt 1500) { try { $w.Kill() } catch { }; break }
    if ($secs -gt 300) { Send-Health $null @{ state = 'run_stuck'; detail = "the direct mail link has been working for $([int]($secs / 60)) min"; run_secs = $secs } }
  }
  $code = -1; try { $w.WaitForExit(); $code = $w.ExitCode } catch { }
  switch ($code) {
    0  { $script:via = 'web'; $script:webNote = ''; $script:webFails = 0; return 'none' }
    10 { $script:via = 'web'; $script:webNote = ''; $script:webFails = 0; return 'send' }
    4  { $script:via = 'web'; $script:webFails = 0; $script:sendDenied = $true; $script:webNote = 'the mail server does not let this Windows user send as the mailbox - replies go through Outlook (IT: Send As)'; return 'send' }
    3  { $script:via = 'outlook'; $script:webNote = 'the mail server cannot be reached directly from this PC - working through Outlook meanwhile'; return 'all' }
    default {
      $script:webFails++
      if ($script:webFails -ge 3) { $script:via = 'outlook'; $script:webNote = "the direct link failed $($script:webFails) rounds in a row (see log.txt) - working through Outlook meanwhile"; return 'all' }
      return 'none'
    }
  }
}

if ($Check) { $h = Get-OutlookState $null; 'state: ' + $h.state; 'detail: ' + $h.detail; 'antivirus: ' + (Get-AvText); 'emails in: ' + $script:mode.intake + ' (direct link installed: ' + ((Test-Path $webScript) -and (Test-Path $node)) + ')'; 'replies: ' + $script:mode.send; return }
$one = New-Object System.Threading.Mutex($false, 'Global\ChronicBridgeLoop')
if (-not $one.WaitOne(0)) { return }   # already running
try {
  Add-Content -Path $log -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss}  Bridge loop started (every {1}s, Outlook watched).' -f (Get-Date), $EverySeconds)
  $histScript = Join-Path $Home2 'Sync-ChronicHistory.ps1'; $nextHist = (Get-Date).AddMinutes(2)
  while ($true) {
    $t0 = Get-Date
    # GlobeMed chronic history: check the monthly files every 30 minutes (uploads only when they changed)
    if ($t0 -ge $nextHist -and (Test-Path $histScript)) {
      $nextHist = $t0.AddMinutes(30)
      try { Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$histScript`"") -WindowStyle Hidden | Out-Null } catch { }
    }
    try {
      # the same run as before (one at a time - the script has its own lock), now waited for while Outlook is watched
      # a run already working (e.g. started by an earlier loop, still waiting on Outlook) is watched, not started twice
      $busy = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'Save-ChronicEmails\.ps1' } | Select-Object -First 1
      $run = if ($busy) { Get-Process -Id $busy.ProcessId -ErrorAction SilentlyContinue } else { $null }
      # the direct link first (when the admin switched it on); Outlook only for what is left to it this round
      $left = 'all'
      if (-not $run) {
        if (Use-Web) {
          $left = Invoke-WebRound
          if ($left -eq 'all' -and (Send-ByWeb)) {   # web only: Outlook is not started; this round is tried again in 20 seconds
            $left = 'webdown'; $script:via = 'web'; if (-not $script:webDownAt) { $script:webDownAt = Get-Date }
            $script:webNote = 'the mail server could not be reached from this PC - trying again every 20 seconds (Outlook is not used)'
          } else { $script:webDownAt = $null }
        } else { $script:via = 'outlook'; $script:webNote = $(if ($script:mode.intake -eq 'web') { 'the direct link is not installed on this PC' } else { '' }) }
      }
      elseif ((Use-Web) -and (($busy.CommandLine -match '-SendOnly') -or ((Get-Date) - $run.StartTime).TotalSeconds -gt 120)) {
        # Outlook is still busy (a send waiting for an answer at this PC, or a run that hangs): the emails do not wait with it
        $null = Invoke-WebRound -IntakeOnly; $left = 'watch'
      }
      if ($left -eq 'watch') { Send-Health $run }
      elseif ($left -eq 'webdown') { $down = [int]((Get-Date) - $script:webDownAt).TotalSeconds; Send-Health $null @{ state = $(if ($down -ge 60) { 'run_stuck' } else { 'ok' }); detail = $(if ($down -ge 60) { $script:webNote } else { '' }); run_secs = $down } }
      elseif ($run -or $left -ne 'none') {
        if (-not $run) {
          $olArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$script`"", '-OverlapMinutes', '10'); if ($left -eq 'send') { $olArgs += '-SendOnly' }
          $run = Start-Process -FilePath 'powershell.exe' -ArgumentList $olArgs -WindowStyle Hidden -PassThru; $null = $run.Handle
        }
        if ($left -eq 'send') { if (-not $run.WaitForExit(15000)) { Send-Health $run } }   # replies only: not waited for longer
        else { while (-not $run.WaitForExit(15000)) { Send-Health $run; if ((Use-Web) -and ((Get-Date) - $run.StartTime).TotalSeconds -gt 120) { break } } }
        if ($run.HasExited) { Send-Health $null }
      } else { Send-Health $null @{ state = 'ok'; detail = ''; run_secs = 0 } }
      # keep the log small
      if ((Test-Path $log) -and (Get-Item $log).Length -gt 3MB) { $tail = Get-Content $log -Tail 4000 -Encoding UTF8; Set-Content -Path $log -Value $tail -Encoding UTF8 }
    } catch { Add-Content -Path $log -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss}  Loop error: {1}' -f (Get-Date), $_.Exception.Message) }
    $wait = $EverySeconds - ((Get-Date) - $t0).TotalSeconds
    if ($wait -gt 0) { Start-Sleep -Seconds ([int][Math]::Ceiling($wait)) }
  }
} finally { $one.ReleaseMutex() }
