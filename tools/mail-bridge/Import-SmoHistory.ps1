<#
  One-off (1 Dec 2026, approved by the team lead): the SMO emails of chosen past cases, still only in Outlook, go to the
  helpdesk as HISTORY – the same path as the Outlook "Done" folder: the ticket opens Closed, tagged "Historical Import",
  no acknowledgement, no rules, no SLA, no reopening. The SMO case of each then builds itself (and joins its register row).

  READ-ONLY in Outlook: nothing is moved, changed, deleted or sent. Uses the Outlook PC's own bridge settings (bridge.json) –
  no new credential. Emails the bridge already uploaded (state.json) are skipped; the helpdesk also refuses an email it has
  (same message id). Run twice: -Phase in (received emails – they open the tickets), then, after the helpdesk imported them,
  -Phase out (our own emails in Sent Items join those tickets). -DryRun lists what would go.

  -CardsFile: a text file with one card number per line (kept outside the repository – member data).
#>
param(
  [Parameter(Mandatory = $true)][string]$CardsFile,
  [ValidateSet('in', 'out')][string]$Phase = 'in',
  [string]$Mailbox = 'Chronic@sarwa.life',
  [string[]]$Exclude = @('gmhis'),
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Home2 = Join-Path $env:LOCALAPPDATA 'ChronicIntake'
$Pend = Join-Path $Home2 'pending-history'; New-Item -ItemType Directory -Force -Path $Pend | Out-Null
$LogFile = Join-Path $Home2 'history-import.log'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
function Log($msg) { $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $msg; Add-Content -Path $LogFile -Value $line -Encoding UTF8; Write-Output $line }
$Cfg = [IO.File]::ReadAllText((Join-Path $Home2 'bridge.json'), $Utf8) | ConvertFrom-Json
function Bridge($body) {
  $json = $body | ConvertTo-Json -Depth 6 -Compress
  $r = Invoke-WebRequest -Method Post -Uri $Cfg.url -Headers @{ 'x-bridge-token' = $Cfg.token } -ContentType 'application/json; charset=utf-8' -Body $Utf8.GetBytes($json) -TimeoutSec 60 -UseBasicParsing
  $ms = New-Object IO.MemoryStream; $r.RawContentStream.Position = 0; $r.RawContentStream.CopyTo($ms); $Utf8.GetString($ms.ToArray()) | ConvertFrom-Json
}
# --- the same helpers as Save-ChronicEmails.ps1 ---
function Prop($item, $tag) { try { if ($tag -is [string]) { return [string]$item.$tag }; return [string]$item.PropertyAccessor.GetProperty(('http://schemas.microsoft.com/mapi/proptag/0x{0:X8}' -f $tag)) } catch { return '' } }
function SmtpOf($r) {
  try { $ae = $r.AddressEntry; if ($ae -and $ae.Type -eq 'EX') { $u = $ae.GetExchangeUser(); if ($u) { return ([string]$u.PrimarySmtpAddress).ToLower() }; $dl = $ae.GetExchangeDistributionList(); if ($dl) { return ([string]$dl.PrimarySmtpAddress).ToLower() } } } catch { }
  try { $a = [string]$r.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001F'); if ($a -match '@') { return $a.ToLower() } } catch { }
  try { $a = [string]$r.Address; if ($a -match '@') { return $a.ToLower() } } catch { }
  return ''
}
function SenderSmtpOf($it) { try { if ($it.SenderEmailType -eq 'EX') { $u = $it.Sender.GetExchangeUser(); if ($u) { return ([string]$u.PrimarySmtpAddress).ToLower() } } } catch { }; return ([string]$it.SenderEmailAddress).ToLower() }
function CleanName($n) { (([string]$n) -replace '[<>;"]', ' ' -replace '\s+', ' ').Trim() }
function RecipText($it, $type) {
  $parts = foreach ($r in @($it.Recipients)) { if ($r.Type -ne $type) { continue }; $e = SmtpOf $r; $n = CleanName $r.Name
    if ($e) { if ($n -and $n.ToLower() -ne $e) { "$n <$e>" } else { $e } } elseif ($n) { $n } }
  (@($parts) -join '; ')
}
function OutlookAtts($it) {
  $html = ''; try { $html = [string]$it.HTMLBody } catch { }
  @(foreach ($a in @($it.Attachments)) { $cid = ''; $hid = $false; $nm = ''; $sz = 0; $ty = 1
    try { $nm = [string]$a.FileName } catch { try { $nm = [string]$a.DisplayName } catch { } }; try { $sz = [int]$a.Size } catch { }; try { $ty = [int]$a.Type } catch { }
    try { $cid = [string]$a.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x3712001F') } catch { }
    try { $hid = [bool]$a.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x7FFE000B') } catch { }
    @{ name = $nm; size = $sz; type = $ty; hidden = $hid; inline = ($hid -or ($cid -and $html.IndexOf('cid:' + $cid, [StringComparison]::OrdinalIgnoreCase) -ge 0)) } })
}

$cards = @(Get-Content -LiteralPath $CardsFile -Encoding UTF8 | ForEach-Object { ($_ -replace '\D', '') } | Where-Object { $_ -match '^\d{6,10}$' } | Select-Object -Unique)
if (-not $cards.Count) { throw 'No card numbers in the cards file' }
# emails the bridge already handled (EntryID / message id) – never uploaded twice
$known = @{}; $knownMid = @{}
$state = Join-Path $Home2 'state.json'
if (Test-Path $state) { $s = Get-Content $state -Raw -Encoding UTF8 | ConvertFrom-Json; if ($s.saved) { foreach ($p in $s.saved.PSObject.Properties) { $known[$p.Name] = 1; $m = if ($p.Value -is [string]) { '' } else { [string]$p.Value.mid }; if ($m) { $knownMid[$m.ToLower()] = 1 } } } }

$ol = New-Object -ComObject Outlook.Application; $ns = $ol.GetNamespace('MAPI')
$store = $null; foreach ($st in $ns.Stores) { if ($st.DisplayName -eq $Mailbox) { $store = $st; break } }
if (-not $store) { throw "Mailbox '$Mailbox' is not open in Outlook on this PC." }
$folders = New-Object System.Collections.Generic.List[object]
if ($Phase -eq 'in') { function Add-Tree($f) { if ($Exclude -contains $f.Name.Trim()) { return }; $folders.Add($f); foreach ($c in $f.Folders) { Add-Tree $c } }; Add-Tree ($store.GetDefaultFolder(6)) }
else { $folders.Add($store.GetDefaultFolder(5)) }
$flt = "@SQL=""urn:schemas:httpmail:subject"" LIKE '%optimi%' OR ""urn:schemas:httpmail:subject"" LIKE '%SMO%' OR ""urn:schemas:httpmail:subject"" LIKE '%WGA-%' OR ""urn:schemas:httpmail:subject"" LIKE '%Consultation%'"
$list = New-Object System.Collections.Generic.List[object]
foreach ($f in $folders) {
  foreach ($it in @($f.Items.Restrict($flt))) {
    if ($it.Class -ne 43) { continue }
    $subj = [string]$it.Subject; $num = ([regex]::Match($subj, '(?<!\d)\d{8}(?!\d)')).Value
    if (-not $num -or $cards -notcontains $num) { continue }
    $id = $it.EntryID; $mid = Prop $it 0x1035001F
    if ($known.ContainsKey($id) -or ($mid -and $knownMid.ContainsKey($mid.ToLower()))) { continue }
    if ($Phase -eq 'out') { $ours = $false; try { $ours = $null -ne $it.UserProperties.Find('ChronicOutId') } catch { }; if ($ours) { continue } }
    $list.Add([pscustomobject]@{ it = $it; card = $num; folder = $f.Name; at = $(if ($Phase -eq 'out') { [datetime]$it.SentOn } else { [datetime]$it.ReceivedTime }) })
  }
}
$list = @($list | Sort-Object at)
Log ("History import ({0}, {1}): {2} email(s) for {3} card(s){4}" -f $Phase, $Mailbox, $list.Count, @($list.card | Select-Object -Unique).Count, $(if ($DryRun) { ' – DRY RUN, nothing uploaded' } else { '' }))
if ($DryRun) { $list | Group-Object card | ForEach-Object { '  ***{0}: {1} email(s), {2:yyyy-MM-dd} – {3:yyyy-MM-dd}' -f $_.Name.Substring($_.Name.Length - 3), $_.Count, ($_.Group[0].at), ($_.Group[-1].at) }; return }

$up = 0; $err = 0
foreach ($x in $list) {
  $it = $x.it
  try {
    $sha = [Security.Cryptography.SHA1]::Create(); $tag = (-join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($it.EntryID))[0..3] | ForEach-Object { $_.ToString('x2') }))
    $name = '{0}hist_{1:yyyy-MM-dd_HHmmss}_{2}.msg' -f $(if ($Phase -eq 'out') { 'sent_' } else { '' }), $x.at, $tag
    $path = Join-Path $Pend $name
    if (-not (Test-Path -LiteralPath $path)) { $it.SaveAs($path, 9) }
    $from = if ($Phase -eq 'out') { $Mailbox } else { SenderSmtpOf $it }
    # folder "Done" = the helpdesk's own sign for "handled in Outlook before" (closed, no acknowledgement / rules / SLA / reopen)
    $meta = @{ conv = (Prop $it 'ConversationID'); mid = (Prop $it 0x1035001F); inReplyTo = (Prop $it 0x1042001F); refs = (Prop $it 0x1039001F); to = [string]$it.To; cc = [string]$it.CC
      sender = $(if ($Phase -eq 'out') { [string]$it.SenderName } else { '' }); folder = 'Done'; toAddr = (RecipText $it 1); ccAddr = (RecipText $it 2); fromName = [string]$it.SenderName; atts = @(OutlookAtts $it) }
    $u = Bridge @{ action = 'upload'; day = $x.at.ToString('yyyy-MM-dd'); name = $name }
    if (-not $u.exists) {
      Invoke-WebRequest -Method Put -Uri $u.signedUrl -InFile $path -ContentType 'application/vnd.ms-outlook' -UseBasicParsing -TimeoutSec 300 | Out-Null
      Bridge @{ action = 'mail_add'; path = $u.path; subject = [string]$it.Subject; from_email = $from; received_at = $x.at.ToUniversalTime().ToString('o'); direction = $Phase; meta = $meta } | Out-Null
    }
    Remove-Item -LiteralPath $path -Force; $up++
    Log ("  uploaded  [{0}]  {1:yyyy-MM-dd}  ***{2}" -f $x.folder, $x.at, $x.card.Substring($x.card.Length - 3))
  } catch { $err++; Log ("  FAILED ***{0} {1:yyyy-MM-dd}: {2}" -f $x.card.Substring($x.card.Length - 3), $x.at, $_.Exception.Message) }
}
Log ("History import ({0}) done: {1} uploaded, {2} failed" -f $Phase, $up, $err)
