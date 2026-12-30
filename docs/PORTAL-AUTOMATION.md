# Portal cycle automation (Chronic Attach -> Sarwa Chronic -> portal / WhatsApp)

Status: 21 Nov 2026. Live project, dry run ON.

## 1. Inbound: request -> ticket with all files

| Step | How |
|---|---|
| List of requests | Chronic Attach report (page 165), read in the signed-in page |
| Request Timeline | page 172 - the signed dialog URL is in every report row; fetched with a plain GET |
| Broker / Sarwa attachments | the Actions drawer (page 173, signed URL in the row) carries signed URLs of pages 170 and 166; their `apex_util.get_blob` links are resolved against `<base href="/ords/">` and downloaded in the same session |
| Code | `tools/portal-bridge/portal-reader.js` (read only, no clicks); `bridge.mjs` injects it |
| Server | `portal` function `bridge_ingest` -> ticket (folder "Sarwa Chronic Portal", tag `chronic_portal`), files in the private `chronic` bucket at `hd/files/<ticket>/p_<portal file id>_<name>` (one object per portal file - never stored twice) |

Root cause of the first import without files (21 Nov): the importer did not open the attachment pages (rule: do not click
Broker / Sarwa Attachment on live requests), so it sent `attachments: []`. A second trap was found while fixing it: the
download link is relative; resolved against the page URL it returns a 683-byte "page isn't available" HTML page.
Backfill: `bridge_ingest` with `backfill: true` adds the files to the original request (no customer-response, no reopen).

## 2. Arrival checks (rules engine, server)

Every rule result is logged (`portal_sync_log`, action `rule:R1`...`rule:R5`, then `suggestion`) and shown on the ticket
("Checks on arrival").

| Rule | Check | Result |
|---|---|---|
| R1 Documents present | files from the portal on the ticket (readable by the AI reader or not) | fail = no file -> suggest Pending - Missing documents |
| R2 Duplicate request | other OPEN ticket or other OPEN portal request for the same member | warn -> suggest review as possible duplicate |
| R3 Recent portal decision | same member decided on the portal in the last 30 days | warn |
| R4 Starting Day alignment | Starting Day of the policy holder -> the monthly cycle that contains the request date (e.g. day 1, request 21/11/2026 -> treatment start 01/11/2026, next cycle 01/12/2026) | info / warn if no Starting Day |
| R5 Contract active / eligible | needs i-CARE (agent button / i-CARE helper) | info |
| Items (app) | after the AI reader read the prescription: item codes vs the confirmed team rules and past decisions (`suggestedDecision`) | Approve / Partial / Reject / Pending with confidence |

## 3. Automation levels (Settings > Portal, per decision type)

| Decision type | Recommended | Why |
|---|---|---|
| Pending - missing documents (no file at all) | Level 2 now; Level 1 candidate | objective (R1), the message is the portal's own Pending template with the missing list; low risk, it does not close anything |
| Approve (all items approved by confirmed team rules) | Level 2 | money decision; the AI reading of a prescription can be wrong; one click keeps a person accountable |
| Reject (item not covered by a confirmed rule) | Level 2 | final and sent to the member; needs a person to read the justification |
| Partially approved | Level 3 | mixed outcome, wording matters |
| Duplicate request | Level 3 | linking / merging needs judgement |
| Needs review / conflicting past decisions | Level 3 | uncertain by definition |
| Refer to medical team | Level 3 (locked) | internal, medical judgement |

Level 1 is locked in the app and nothing executes automatically. A Level 1 rule needs: the admin's written approval
of that rule, dry-run evidence on 20+ real tickets with 0 wrong suggestions, and its own kill switch.

## 4. Outbound: reply delivery

| Requester | Path | Status |
|---|---|---|
| Broker (Cr Type BROKER) | the portal's own Reply (page 168): status + message + files -> Request Timeline -> the portal emails the broker | works (bridge; confirmed by Request Timeline). Live writes are allowed per request only (`LIVE_WRITE_ALLOW`) |
| Member on WhatsApp (Cr Type WhatsApp / Clinic) | the SAME portal Reply: the portal sends the message and the attached files on WhatsApp to the request's Creation User | works - proven on test request 38218 (message + image received on WhatsApp, 21 Nov 2026) |
| Direct WhatsApp from Sarwa Chronic (optional) | WhatsApp Business Platform (Cloud API, official) | not built - needs the items below |

Recommendation: keep replies going through the portal's Reply. One action writes the decision, the Request Timeline,
the portal status AND the WhatsApp / email - the portal stays the record, and no second WhatsApp number is needed.

Direct WhatsApp (only if wanted, e.g. reminders without a portal status change) - what Sarwa must provide:
1. A Meta Business Manager account for Sarwa Life (business verification done).
2. A WhatsApp Business Account (WABA) and a phone number registered to the Cloud API (not used in the WhatsApp app). If the
   portal's WhatsApp number already runs on the Cloud API through a provider, its provider's API access instead.
3. A permanent System User access token with `whatsapp_business_messaging` (stored only in Supabase secrets).
4. Approved message templates (Arabic + English) for messages sent outside the 24-hour window (e.g. "missing documents",
   "decision ready"); free-form text is allowed only within 24 hours of the member's last message.
5. Opt-in: the member contacted Sarwa first on WhatsApp (portal bot) - keep that record; offer opt-out.
6. A webhook URL for delivery receipts (a Supabase function) so a ticket is "delivered" only on the receipt.
Unofficial WhatsApp automation (WhatsApp Web scripts, unofficial libraries) is not used.

### First live reply from Sarwa Chronic (21 Nov 2026, test request 38234, approved by the admin)

| Cairo time | Step |
|---|---|
| 17:53 | test request created on WhatsApp (2 files) |
| 17:54 | portal agent imported it by itself (ticket, both files, arrival checks R1-R5) |
| 17:56 | Send on the ticket (Pending - missing documents + test image); live list = this request only |
| 17:58 | agent filled the portal's Reply form (status 3, AR, template + text, file) and saved it |
| 17:58 | new entry found in the Request Timeline -> job "sent" on attempt 1 -> ticket Pending |
| 17:58 | WhatsApp with the message and the image received on the requester's phone (confirmed) |

Settings > Portal: dry run OFF, Live requests = the approved request numbers; "Live for all" stays off until approved.

## 5. Done only after confirmation

A decision or message is "sent" only when the bridge sees the new entry in the portal's Request Timeline. Failures are
retried (1, 2, 4, 8, 16 min); then the job goes to "Portal - Sync failed" and an admin alert email is queued. A request
changed on the portal by someone else is never overwritten ("Changed on the portal").

## Stuck replies: safeguards (22 Nov 2026)

Incident: CHR-000361 / request 38219 (Rejected) showed "Waiting for the portal" for 10 h. The server marked the job
`sending` while the bridge's connection to Supabase dropped (09:42-09:49 UTC, "fetch failed"), so the bridge never got it;
the bridge only looks at `queued` jobs and nothing timed it out. Fixed by one retry on 22 Nov 20:19 UTC (portal Timeline
checked first; confirmed Rejected, WhatsApp by the portal).

What prevents it now:
| Safeguard | Where |
|---|---|
| Lease: a claimed reply with no answer for 5 min goes back to the queue; the retry is attempt 2+, so the bridge checks the Request Timeline before Save (never twice) | `sweep()` in the portal function, `portal_claim_*` |
| At most 3 tries (back-off 1 min, 3 min), then Sync failed + admin email | `MAX_ATTEMPTS`, `RETRY_MIN` |
| 15-minute timeout: not confirmed -> `dead` (http 408) with the cause (bridge silent, sign-in expired, last error); one alert email; ticket shows "Failed - not confirmed in 15 min" + Try again | `sweep()` step 2 |
| Status sync: the app's view (portal.status events) is compared with the queue every minute and corrected | `sweep()` step 3 |
| Late confirmation: for 48 h the bridge looks for timed-out replies in the portal Timeline (read only) and marks the ones that arrived as sent | `bridge_unconfirmed`, `lateConfirm()` |
| Results are kept in state.json on the bridge PC until Sarwa Chronic receives them; network calls are retried 3 times | `reportResult()`, `call()` |
| Bridge silent 6+ min or portal sign-in expired: shown in Settings > Portal > Portal health and emailed (hourly); replies stay queued | `bridgeProblem()` |
| Old bridge copies (and the old in-page agent) cannot claim replies (version 6+) | `BRIDGE_MIN_VERSION` |
| Daily list (07:00 Cairo) of every reply not confirmed in the last 7 days, to the admins | `sweep()` step 5 |

The sweep runs inside the portal function at most once a minute, triggered by the bridge's polls and by every open app's
tick, so it also runs while the bridge PC is down. One job per ticket while open (`portal_outbox_one_open`), job id =
idempotency key.

## One request = one ticket: email + portal in the same ticket (23 Nov 2026)

CHR-000348 (email) and portal request #38210 (WhatsApp, same member, same day) were linked on 21 Nov by a one-off data
update the app did not read: the ticket stayed "email only", was answered and closed by email, and #38210 stayed Pending on
the portal with no way to answer it from the ticket. Now:

* `portal.link` event: a portal request linked to an email ticket gives that ticket the full portal channel (`t.portal`).
  A merge carries the portal request to the target ticket; the server sends later portal updates to the ticket a request
  was merged into (`finalTicket()`).
* Reply box of an email + portal ticket: tick **Email (Reply All)** and/or **Portal -> WhatsApp / broker email**; the
  recipients of each channel show before sending; each channel shows its own status (email: Outlook; portal: confirmed in
  the portal Timeline; never "waiting" for more than 15 min). WhatsApp is the portal's own delivery for WhatsApp requests
  (no second, unofficial WhatsApp).
* Decision buttons on such a ticket send the decision through the portal and, ticked by default, the same text by email.
* Portal panel: **Close portal request: Approved / Partially approved / Rejected**, also when the ticket is already closed
  (warning "Closed here, but still Pending on the portal"). An already decided request shows why nothing can be closed.
* Duplicate rule: merged / linked automatically only when certain - same member card AND a byte-identical file (SHA-256,
  table `file_hashes`) AND within 3 days; only tickets created after 23 Nov 09:05 UTC, never one already answered, never
  two different portal requests (each needs its own answer). A new portal request that is already here by email is linked
  to that ticket on arrival. Anything less: a "Possible duplicate / Same request?" banner with Merge... for the team.

## Portal vs Sarwa Chronic count (24 Nov 2026)

Seen: portal Pending 16 vs 9 tickets in the Sarwa Chronic Portal queue. Causes found (bridge log + Windows events):
1. The bridge stopped at 02:20 Cairo: after a slow night sign-in it judged "wrong password" after 2.5 s and stopped for good
   (same on 23 Nov 02:32). The stored password was right: it signed in at once in the morning.
2. This PC went into Modern Standby from 18:40 (network throttled: "Sarwa Chronic not reachable") and slept 03:28-10:10.
3. With more Pending requests than one report page, requests on another page could not be read ("not on the report") and
   one such error - or a request decided during the cycle - ended the whole cycle, so nothing after it was read.
Fixed 24 Nov: 11 missing requests became tickets within minutes of the restart; 17 shown = 17 read = 17 with a ticket.

Guards: sign-in waits up to 45 s and stops only on the portal's own refusal text (max 3 attempts / hour, then waits);
the bridge keeps the PC out of standby while it runs (Windows power request, no setting changed); the page of each
request is shown before it is read; one unreadable request is logged and retried, never ends the cycle; portal total vs
rows read is checked every cycle (re-read, then alert); the server keeps the "Portal vs Sarwa Chronic" counter
(Settings > Portal > Portal health) and emails the admins when a request has no ticket for 10+ minutes; the daily
07:00 email carries the comparison. Note: the portal's "Pending Wp" card is not the same as the report's Pending list.

## "Sync failed" = only what needs a person (25 Nov 2026)

The folder showed a ticket while its LAST portal reply was refused / failed, and nothing ever settled that: CHR-000361
(our Rejected reached the member 22/11; a later Approved was refused because the portal had already decided) stayed there
after the ticket was resolved. Now a failed reply becomes **resolved** (status `resolved`, history kept, note in the ticket)
automatically, every minute, when: a later reply for the ticket was confirmed; or the portal already shows the intended
final decision; or the portal had already decided and the ticket was closed after the refusal. A person can also
**Mark as resolved** with a required note. States: Waiting (goes out by itself) / Failed (needs a person) / Resolved.
The folder count is the same filter as its list. Left for a person on purpose: a refusal where the portal's decision
differs from ours and nobody has looked at it since (e.g. CHR-000382 / 38234).

## Info Desk – Call Center requests (25 Nov 2026)

Portal Medical Claims > Call Center > **Chronic** / **Approval** (request numbers MCC-YYYY-NNNNN). The Call Center creates the
request (Call Type WP = the member wrote on WhatsApp, INCOMING = phone call), works it ("Open" -> "In Progress", reasons,
files) and closes it; it answers the member. Our team's only action: **Actions -> Team Status** (page 6): Status (Approved /
Partially Approved Rejected / Rejected / Pending, **required** – a comment alone is refused: tested 25 Nov on MCC-2026-05976,
"Status must have some value", nothing saved) + Comment + Save. The list shows every request still "In Progress" (the Status
Filter does not apply to it); a request closed by the Call Center leaves the list.

| Portal | Ticket (folder **Info Desk**, tags info_desk / mcc / chronic or approval) |
|---|---|
| new request | one ticket (key = request number, table `mcc_links`), details + Timeline + files |
| Call Center follow-up / new file / back in the list | same ticket, note "Follow-up from / Reopened by the Call Center", reopened |
| our reply (decision + comment), confirmed in the Timeline | Pending - Awaiting Call Center (or Closed if the agent chose it) |
| left the list | note "Closed by the Call Center on ..."; the ticket closes if our team had decided, else stays open |
| reply after the Call Center closed it | Resolved: "reply saved on the ticket only" (never Waiting / Failed) |

**Files on a reply (30 Dec 2026, 30h).** The Team Status form has no place for a file, so the files go as one protected link at the
end of the comment: `m.html#f.<token>` on the Sarwa address. Order: upload to `hd/mccfile/<reply id>/` -> portal action `mcc_link`
(checks the files, takes the card from `mcc_links`, stores only the hash in `mcc_file_link`) -> only then the reply is queued. No upload or
no link = no reply. The page (server function `member`, action `files`) asks for the last 4 digits of the card; 14 days; 5 wrong tries = 30
minutes closed, 20 = stopped; every opening is in `mcc_file_open` and on the ticket, where the team can stop the link or give it 14 more
days. The link counts in the 1000 bytes. Switch: Admin > Portal. The PC programs are not involved.

No email / WhatsApp to the member. Linked (not merged) to a Chronic Attach ticket of the same card. Approval requests: same
folder, tag approval, "Forward to Approval team" (Approval@sarwa.life) – preview only until the template is approved
(`MCC_FORWARD_LIVE`). Same safeguards as the other portal flows (queue, Timeline check, retries, sweep, alerts, sync light).

### Open vs In Progress: who owns the request (25 Nov 2026, approved)

The list column **Current Status** decides, not the Timeline (every Call Center save writes an "Open -> In Progress" line
there, even while the list still says Open):

| Current Status (list) | Meaning | Sarwa Chronic |
|---|---|---|
| Open | the Call Center is still working on it | **no ticket** – watch list `mcc_watch`, sidebar "Call Center working" |
| In Progress | handed to the Chronic team | one Info Desk ticket (created at handover, note "Handed to the Chronic team …") |
| In Progress -> Open | returned to the Call Center | note, ticket Pending – Awaiting Call Center, hidden from Info Desk |
| -> Pending Info | waiting for the Call Center / member | note, ticket Pending – Awaiting Call Center |
| Open / Pending Info -> In Progress | back to us | note "Back from the Call Center", ticket Open again |
| left the list while Open | closed by the Call Center | removed from the watch list, nothing else (no ticket existed) |

A reply on a request that is still Open is possible but asks for confirmation first.

**Performance.** The bridge keeps a fingerprint of each list row (Current Status, Team Action Status, Team Comment, Request
Notes, Assigned To, Request Annex, Request Priority). Unchanged rows are skipped; a Timeline is read only for a changed row, a
new handover, or the full pass every 10 minutes (files the Call Center adds later). Open rows never read a Timeline. Files are
downloaded once (known file ids). Each cycle logs `pages`, `timelines`, `skipped`, `secs`; the server keeps them in
`portal_state.mcc_reconcile`.

## Large files go up one at a time (25 Nov 2026)

Request 38408 had no ticket for about 2.5 hours: all its files were sent as base64 inside one message and the server ran
out of memory ("546 Memory limit exceeded") on every try. Now the bridge sends a request's biggest files separately, one
call each as raw bytes, to `hd/staging/…` (until what is left inside the message is under 3 MB). The message only names
them; the server copies them into the ticket's folder inside storage and removes the staged copy. The SHA-256 is taken at
upload (duplicate rule, `file_hashes`). Same for Info Desk (Call Center) files. Bridge token only; bad paths are refused.

When the portal confirms a reply, the ticket status chosen with it is applied only if nobody changed the ticket's status
after the reply was queued; otherwise the later status stays and a note says so.

## New email – start a new conversation from the helpdesk (26 Nov 2026)

"✉ New email" (header, shortcut **C**) works like Outlook's New Message. One new email = **one new ticket**
(source `outbound`, tag "New email", assigned to the sender). The ticket number is added to the subject
(`Subject [CHR-000123]`), so the recipient's reply joins the ticket; the copy Outlook files in Sent Items is recognised
(ChronicOutId tag + ticket number) and never makes a second ticket. No auto-acknowledgement (that only answers incoming
email) and no "email without ticket" (the ticket exists before the email leaves).

- From: the shared mailbox only. To / Cc / Bcc with suggestions from past contacts; max 25 recipients.
- Warnings before sending: no subject, attachment mentioned but none attached, more than 10 recipients, an address never
  emailed before. One confirmation lists To / Cc / Bcc and the domains.
- Same editor as Reply (RTL for Arabic, pasted pictures, templates with {{placeholders}} filled at send, signature), files
  up to 20 MB in total.
- Ticket details: folder (group), priority, type, tags, member card, related ticket (a note on both), status after sending
  (default Pending – Awaiting customer info; the reply opens it again).
- Draft: saved on this PC every second of typing (text, settings, files), one per agent, restored when New email opens.
- Undo: nothing is written for 10 seconds after Send. Closing the page in that time sends nothing (the draft stays).
- Schedule send: `job.sendAt`; the bridge function's `outbox_list` holds the email until then. "Cancel sending" on the
  ticket (RPC `outbox_cancel`, until 1 minute before) marks it `cancelled` – nothing is deleted.
- Sent by the Outlook PC through the same queue as replies (Sent Items check, 6 retries, never twice). A retry after a lost
  connection reuses the draft's queue id and ticket, so it can never queue the email twice.
- Bcc: the Outlook PC script adds `job.bcc` as Bcc recipients (one line; replies have no bcc and are unchanged).
- The bridge function source is now in the repo (`supabase/functions/bridge`).

## One reply = one save (27 Dec 2026)

- **What happened**: 19 replies (29 Nov – 27 Dec) ended with "saved, but the Request Timeline did not show the reply yet"; most had the same text and status as an
  earlier reply of the same request. The Timeline's Creation Date is the date of the request, so both lines got the same id in the bridge; the new one was
  not counted as new and **every try saved it again** (reproduced on the fake portal: 3 tries = 3 saves).
- **Now**: matching lines are counted. The count is written to `state.json` (`_saves`) before the save and stays until the server has the result; one more = sent. One line proves one reply. An empty or error page is never counted. A saved reply that is not seen is only
  looked for again; the bridge saves it a second time only after a person pressed **Try again** (`job.askedAt` -> `asked_at`). Same for the Info Desk.
- **Waiting is not a try**: the bridge signs in before it takes a reply; a wait for the sign-in, or a portal / network that does not answer, before anything is noted, gives the try
  back (result `hold`; the 15-minute rule still applies). A saved reply that is not seen after 3 looks is shown as failed (code 425) and still looked for, read only, for 48 hours. Deploy the `portal` function **before** the bridge file (an older function does not know `hold`).

## Failures of 26 Nov 2026 and what now prevents them

| Ticket | What happened | Root cause | Now |
|---|---|---|---|
| CHR-000898 | Approved refused "request changed on the portal", Try again pressed 4 times | the request was already Rejected **by our own team from the same ticket**; a decided request takes no new decision (bridge guard), but the app let it be queued and the message blamed the portal | the app checks before queuing and offers to send the text as a Message; the server says who decided it; "Send as message" replaces Try again; same status + no text = closed as done |
| CHR-000917, CHR-000850 | "Refused by the portal" ORA-12899 | the Call Center Team Comment holds **1000 bytes** (UTF-8, CRLF – an Arabic letter is 2); 1300 / 1315 were sent | live byte counter + Shorten in the reply box; refused before queuing and in the bridge before the portal is touched; "Shorten & edit" on the failed reply |
| 5 tickets on 26 Nov | the member got the same letter twice (Message, then Approved with the same text) | the warning only offered "send again" or "cancel" | "Approved without sending the text again" is offered first (the portal posts Approved without text) |
| 3 replies 14:44–14:58 | "login page not recognised" for 14 min | the portal did not show its sign-in form (portal side); the bridge did not say what it showed | the error now carries the page title, address and first words, and says when the portal reports maintenance |

Also: a warning when a reply names another ticket number (CHR-000917's letter named CHR-000908); one admin alert per failed
reply; the daily check has a **Health** section (kinds of errors of 24 h, NEW ones marked, double letters, emails not sent,
Info Desk counts); a **new kind of error** is emailed at once (once per kind); admin action `health_report` (read only).
Regression checks: `node tests/regressions.mjs` (23 checks, no network, synthetic texts).

## Member card no., contract dates, starting day, Till renewal date (28 Nov 2026)
* Why: one ticket got the sender's office phone (from the email signature) as the member card, because the old rule skipped a
  number written after "-" (subject "XX-COMPANY-NAME-<card>") and took the first 8-digit number of the email. 33 tickets had a
  phone, policy or contract number as the card; 9 sent replies quoted it.
* Now every 8-digit number of the subject, the email text, attachment names, the form (AI reader) and the Portal field is a
  candidate with a score: where it is, the words before it (card / member / CN# up; policy / contract / "Approval No." down;
  Tel / Fax / +20 = dropped), dates and amounts dropped, the GlobeMed files (known member up; contract and policy numbers never a
  card), numbers the team corrected away for that sender dropped. Starting with 5 is a small bonus, never a rule.
* Ticket > Patient info: the card, its status (Verified / Needs review / Not found / Mismatch) and why, the other candidates,
  "Confirm member ID" (who and when are saved) and the history of every change. A ticket is always created; only a validation
  and Approved / Partially approved / Rejected (email and Portal) wait for a verified or confirmed card. Pending is always allowed.
* The system corrects only a card IT set, on tickets created from 28 Nov, when the form gives a high-confidence number. Older
  tickets are never changed automatically (the review list is kept outside the repository and approved by the team first).
* Contracts (table contract_info): effective / expiry dates and policy number from the GlobeMed monthly files (sent by
  Sync-ChronicHistory.ps1, newest line wins) and the standard starting day of each contract (the day most of its members start
  on). Starting day used: set by the team for the contract › for the holder › the contract's own day › the holder's day.
* Chronic validation: "Starting day must be 01" when the start is another day (warning + suggested date, never a block) and
  "Till renewal date": the end date becomes the contract expiry (GlobeMed files, else i-CARE); unknown = the person enters it.
  The decision email then says "until <date> (the contract renewal date)".

## i-CARE reader and the first-monthly-treatment rule (28 Nov 2026)
* i-CARE reader (tools/portal-bridge/icare-bridge.mjs, task ChronicIcareReader): read-only, its own Chrome profile next to the
  portal bridge. Signs in (account from Set-IcareCredential.ps1, DPAPI), types the card in Patient Information and presses its
  search button, then reads Administrative Info (all labels, dependants, exclusions, notes), the Notice of Insurance Coverage
  (class of cover) and the coverage report PDF from the GlobeMed report server (policy dates, eligibility, class, restrictions,
  disease conditions and the limits table read by position: level, description, pool, limit, used, balance, per transaction).
  The report link is short-lived and reflects the last search: it is asked for right after the search and must name the same
  beneficiary, else it is retried once and the ticket says "Not available – reason".
* Jobs: the app queues open tickets with a verified / confirmed card (icare_queue), again after 24 h or with "Read from i-CARE".
  The server writes the result on the ticket once (icare.check via bridge, plus name / mobile like the manual check), refuses a
  result for another member, and has a kill switch (portal_state icare_config.off). One member at a time, 10 s apart.
* Health: ok / login_failed / no_account / layout_changed / unreachable in portal_state icare_health, the daily Health section
  and one admin email per 6 h for a problem that needs a person. No member data in the reader's log or the queue.
* i-CARE allows ONE session per account: the reader needs its own read-only user, or it signs out whoever uses the same account.
* Starting day: contract set by the team › holder set by the team › the contract's own members (one is enough) › the holder's
  earlier contracts › none = first monthly treatment → day 01. Start = the current cycle (latest standard day on or before the
  requested start), never before the contract start or the member's eligibility (then the next one), with warnings for the last
  month before expiry and unknown dates. "Till renewal date" is ticked for the first one when the expiry is known. Another day
  can be kept with a note; contract day changes are kept with who / when / why; the decision email names the starting day.

## Limits: one Chronic & Pre-existing limit, exhausted / partial replies, AML report (28 Nov 2026)
* The chronic limit is ONE line: a Disease Related Condition line naming both chronic and pre-existing conditions ("Combined
  (POOL) DRC Limitation for: Chronic related conditions … Pre-existing conditions …"). Dental / Sight related conditions are
  Dental / Optical; delivery / pregnancy lines are Maternity; Exception cases and Congenital are named but not chronic; any other
  DRC line is "Other DRC line (needs review)" and never used for decisions. No combined line = chronic and pre-existing are
  covered up to the AML ("balance = AML balance"). The usable chronic balance is the combined balance capped by the AML balance.
  Same rules in the app (limitKind / chronicLimit) and the server (monthly report) – a regression check compares them.
* Levels: 80% used = watch, 90% = warning, 100% = exhausted. AML exhausted / chronic exhausted = red note on the ticket and in
  the validation, the matching reply first in the reply box (team wording: "المخصص المالي السنوي تم استنفاذه ولذلك نعتذر عن
  التغطية التأمينية" / "المخصص المالي الخاص بالأمراض المزمنة والسابقة عن التعاقد تم استنفاذه"). A balance shorter than the request:
  months covered estimated from GlobeMed prices (full price, co-payment not deducted) and a partial reply with amount and period.
  An approving reply / decision while a limit is exhausted is asked about before sending (Email, Info Desk, Portal). Nothing is
  sent automatically.
* AML – needs attention: members whose AML is used up or has <= threshold % (default 10, admin-set) left, from member_icare (the
  latest i-CARE read of each member: tickets + monthly night reads). Excel download, views and downloads recorded (audit). Monthly
  email on the 1st (07:00 Cairo, internal addresses only) once an admin sets the address; preview: portal action
  aml_report_config {preview:true}. The system never stops an ID.
* Night reads: from the 1st, the 1,500 members with the highest monthly treatment cost not read for 25 days are queued; the
  reader takes them only 20:00–07:00 Cairo and always after ticket jobs. Member monthly cost (member_cost) is recalculated every
  night inside the database (pg_cron job member_cost_nightly, 01:30 UTC) from all of member_meds.

## Requests without a card number or medical documents (28 Nov 2026)

Email tickets only – never Portal or Info Desk (the Call Center talks to the member).

* **At import (app)** every new email ticket gets an `intake` check (in its `ticket.create`): is it clearly a request, how many
  real documents (signature logos, small inline pictures, icons under 15 KB and calendar files do not count; photos pasted into
  the text do), is there any 8-digit number. It is marked `empty` only when it is a clear request with no document and no
  number, and none of these apply: reply / forward of an earlier email, follow-up / reminder, question or complaint, unreadable
  (RTF) text, longer than 500 characters, internal / own / no-reply / automatic sender, newsletter / survey, thank-you, Chronic
  only in copy, email older than 2 days. On the last 30 days this marks 8 tickets – the same ones the team asked by hand.
* **Server (sweep, step 8)** after the grace period (15 min) looks 72 h back for the same sender (`docreq_related`: same
  address, same name, same company domain, same mobile) and decides (pure function `docreqDecide`, tested):
  * **merge** – the same personal address (free mail, one member) sent the documents or the card number in ONE other open
    email ticket within 24 h → normal merge (`merge` event, auto, with the reason); nothing is deleted, no email is sent;
  * **possible duplicate** – anything less certain (company address, several tickets, closed ticket, more than 24 h, Portal /
    Info Desk request, already asked this sender, an earlier empty email still open, similar name or domain with another address);
  * **request** – nothing related: in *Suggest only* the ticket shows "Preview & send"; in *Automatic* the server sends ONE Reply
    All (same thread, ticket number in the subject) through the Outlook queue, then Pending – Missing documents, tag
    "Auto-requested documents", note. Held (suggestion instead) when the daily limit is reached; waits while someone is typing
    in the ticket (`ticket_typing`, 5 min). A last look right before sending; outbox id `out_docreq_<ticket>` is fixed, so a restart
    or two runs can never queue it twice (a restart in between only completes the ticket).
* Every decision is a `docreq` event (Activity: what was checked, why) and a `portal_sync_log` row (`docreq_<stage>`); the daily
  health report has a line. Admin › Missing-documents request: Off / Suggest only / Automatic, wait, daily limit (server state
  `docreq`, portal action `docreq_config`). Started in Suggest only on 28 Nov 2026.
* Views: Documents request suggested · Possible duplicate – check · Auto-requested documents.
* Fix in the same change: a ticket created from an email whose email was never added (the import stopped between the two
  steps – CHR-001055 and 5 more) gets the email on the next try instead of being skipped as "already processed".

## i-CARE reader – automatic every 10 minutes (28 Nov 2026, evening)

* **What went wrong (28 Nov, 20:46–20:48 Cairo):** the Chronic PC woke from sleep; Windows ended the reader's PowerShell
  (exit code 4 – the same second also ended a one-off history-sync helper, exit code 4) and the task started it again at logon.
  The fresh sign-in reached the normal i-CARE home page ("User Name … [Log Out] … Check Eligibility …") at second ~22, but
  the old check waited 25 s for an `<a>Log Out` in the main frame only → "i-CARE did not accept the sign-in" → stopped for an
  hour + an admin alert. A sign-in tested at 21:28 took 34 s – the old reader would have failed again.
* **Signed in now** = the home page text (User Name / [Log Out] / i-CARE menu) in any frame with no password box, PROVEN by
  Patient Information opening (`#IndNbr`); up to 90 s. "Refused" only when the sign-in form is still there with an error
  message (exit 10: one try per hour, so a wrong password cannot lock the account). Anything else = not finished (exit 11:
  again in 5 minutes). The saved session is reused; a new sign-in only when it has expired (no keep-alive pings).
* **Every 10 minutes without the app:** the reader asks for work every 20 s (`icare_next`); at most every 10 minutes the server
  queues the due tickets (`icare_due()`): open, not merged, card in the GlobeMed files / confirmed or set by a person / from the
  Portal / read from the form / high confidence, never read or read more than 24 h ago. Not again while waiting, after a read or
  "not found" in the last 24 h; a failure is retried after 1, 2 and 4 h, then left with its reason on the ticket. Medium /
  unknown-confidence cards stay manual (⚡ Read from i-CARE / Check all unverified – same queue). One i-CARE visit per member:
  the read is copied to the member's other waiting tickets. Limits: one member at a time, 10 s between members, 3 minutes per
  member (then "not answered in time", next member), 8-minute watchdog, night reads only 20:00–07:00 Cairo.
* **Self-monitoring:** `icare_health` keeps `lastOk` and the last problem; `icare_auto` keeps the last 12 runs, the next run and
  the waiting count. The ticket's i-CARE panel shows ✓ working / last good run / next automatic check / waiting, or ⛔ with the
  real reason after 20 minutes without a good report. The sweep emails the admins once per 6 h per reason when nothing was read
  for 20 minutes while tickets wait. The daily health report has the line.
* **Keeps running:** Windows task ChronicIcareReader (at logon + every 10 minutes, one instance), the PowerShell loop restarts
  the reader after any stop. A PC that sleeps stops everything (reader, portal bridge, Outlook) – keep it awake on power.

## Closing, reopening, SMO (HealPath) and cost avoided (29 Nov 2026)

* **What was wrong:** the Info Desk sync turned Call Center status-only lines ("In Progress → Closed (user)") into a
  "follow-up" and reopened our closed ticket – 34 reopens on 32 tickets (27 were the Call Center closing its own request);
  33 had to be closed again by hand. Now a line reopens only with text (reason / comment / reply mail, not "→ Closed") or a
  new file; status-only lines are saved with `noReopen` and logged as `mcc_status_only`. In the app (`reopenKind`) only real
  new content reopens: client (note "Reopened: client replied"), Sarwa colleague, Call Center line with content; never our
  own mailbox, automatic mail, or SMO HealPath on an answered / closed ticket (SMO reopens only a waiting ticket).
* **Decisions:** Approved / Partial / Pending / Rejected only. Approved, Partial and Rejected make the ticket **Answered**
  (status value `Resolved`); the server closes it after 3 working days (Sun–Thu, Cairo) without a new message
  (`answered_due`, state `close_rules.since` = switch-on 29 Nov 18:45 UTC – older Answered tickets are never touched;
  Info Desk tickets wait for the Call Center). Pending as before.
* **Who closes:** Supervisor (new role, Admin › Team) and Admin – "Close ticket" / bulk Close with a reason, Reopen.
  Database trigger `events_close_guard` refuses a manual Closed from anyone else (server jobs and the pending auto-close
  are allowed). "Supervisor review – Rejected / Partial" view + "Mark reviewed". Closed tickets are out of the problem views
  (Reply All check, Attachments missing, Portal failed) – except "Replies not sent".
* **SMO:** table `smo_cases` (history of every change, RLS). The sweep (`smoSync`, from the switch-on) opens / moves the case
  of a ticket from emails to / from / in copy of `@healpath.care` (Sent to SMO → SMO replied, never backwards). Folder
  "SMO (HealPath)" has the rule "any email from / to / cc @healpath.care" (+ every ticket with an SMO case). Ticket › SMO
  panel: case fields, "Send to SMO…" (a NEW email to smo@healpath.care with the case details and the ticket's files, shown
  and confirmed before it goes; Outlook queue), earlier SMO cases of the member, "Probably needs SMO" hint (biologic, 8+
  medicines, not-justified item for a register diagnosis – suggestion only). Views: SMO waiting / replied / probably needs SMO.
  Register import (admin, once): SMO page › Import, `smo_import` (no ticket link, `import_key` refuses duplicates).
* **Cost avoided (estimate):** `med_cost` = median monthly cost per medicine from the GlobeMed files (pg_cron
  `med_cost_nightly` 01:50 UTC); `cost_avoided(from, to)` = items not approved by our validation (NOT_COVERED,
  NOT_COVERED_DX, NOT_JUSTIFIED) on answered tickets × usual monthly cost × months (1–12), once per member + medicine per
  year. SMO: rejected after SMO = monthly requested × months; accepted for less = the difference × months.
* **SMO & savings page** (`#/smo`, Supervisor / Admin; views and exports logged): tiles, by month / diagnosis / reason /
  provider / holder / handler, cost avoided by month and reason, decisions by month, Excel. Monthly email on the 1st
  (`smo_report_config`, internal addresses only). Daily health report: auto-closed, status-only lines, SMO waiting / replied.

## SMO register – automatic from the emails (30 Nov 2026)

* The manual "SMO Work Sheet" is replaced by `smo_cases`, filled from the emails to / from / in copy of `@healpath.care`.
  Every case is REBUILT from its ticket's events (and the tickets merged into it) by `smoRebuild` – idempotent: a restart, a
  second run or the backfill gives the same result; only automatic fields are written, what a person entered is kept.
* Status: Sent to SMO → Waiting for SMO (HealPath's own sentences: "appointment has been scheduled for …", "contacted multiple
  times …", "Kindly provide further clarification") → SMO replied ("attended … the final report is attached", or a report
  file) → Decision recorded (our Approved / Partial / Pending / Rejected AFTER the report) → Closed (our reply to the client
  confirmed sent by Outlook, or the Portal). A closed case reopens only for a new SMO email or a real client email.
* Files: what we send and what SMO sends (report, invoice) are listed on the case with name, size, date and a link; SMO's
  signature banner (an image repeated in 3+ SMO emails, e.g. 165 KB "3.png") is left out.
* The SMO report is read once by the AI reader (one device claims it) and stored as "needs review" until a person confirms;
  confirming sets the SMO outcome. SMO outcome and our decision are shown side by side; a disagreement is flagged.
* Reminder suggested (never sent automatically) after 7 days without an SMO email, or 3 days after the appointment without a
  report – "Remind SMO" prepares a reply in the SMO thread. Views: SMO – needs attention / waiting / differs.
* Excel register keeps the 15 columns of the old sheet (same names and order) + ticket, our decision, days, within 7 days,
  SMO vs our decision, reminder, amounts, SMO fee, cost avoided, net. Admin: SMO page › "SMO cases from past emails"
  (`smo_backfill`, preview first) and "Import the old SMO register" (`smo_import`, preview first).

## Pictures: signature or content (30 Nov 2026, CHR-001212)

* What went wrong: `classify()` hid every inline picture under 60 KB as "signature logo / small inline picture". In CHR-001212 the
  Call Center pasted a 10.7 KB screenshot ("Dr. Adel Pharmacy – 6th October") – it was saved but hidden; ~300 pictures in 60
  days the same way (list kept outside the repository). Nothing was lost.
* Now a picture is hidden only when (a) its fingerprint – the MD5 of the file, the same as the storage eTag – is in `img_lib`
  as a signature (learned every hour by `img_lib_learn()`: the identical file in 3+ tickets of 3+ different members, e.g. the
  award badge in 127 tickets; or marked "Signature" by a person), or (b) it is a tiny icon (< 2.5 KB). A "Content" mark always
  wins. Anything uncertain is shown. Emails imported before are re-judged when the ticket is opened (`att_kinds`), without
  changing them.
* Every picture has "Signature" / "Content" (team learning) and "Read text" (AI reader, Arabic / English). Pasted pictures
  of new emails are read automatically (once per file, `img_ocr`); the text shows as "Text read from picture" and is used by
  the member card detection. The missing-documents check counts content pictures as documents.
* Daily health report: pictures shown / hidden as signature / tiny, and any still hidden by the old rule.

## Original view and email snapshots (30 Nov 2026)

* Every email has "🖹 Original view" / "≡ Simplified view" (and a default switch next to "Newest first", saved per PC). The
  original view shows the email's own HTML with a header block (From, Sent, To, Cc, Subject, attachments); pasted pictures
  are put back in their place by Content-ID, else by file name (Outlook's "image004.png@…"), else in order. Signatures stay in
  place here – hiding them is only for the simplified view. The quoted history is folded under "Show quoted text".
* Safety: the email is cleaned (scripts, frames, plugins, forms, on… handlers, javascript: links removed) and shown in a frame
  with no scripts and no forms; its Content-Security-Policy allows only pictures embedded in the email – outside pictures
  load only after "Load external pictures". Links open in a new tab.
* Snapshot: a PNG of the original view (html2canvas 1.4.1, 900 px wide, at most 14,000 px tall), made in the background by a
  signed-in app – newest first over the last 60 days, CHR-001212 first, 4 per 2 minutes, one device per email (`msg_snap`
  claim), failures kept with the reason and retried up to 3 times. Stored in the ticket's storage folder. Buttons: Snapshot,
  ⬇, Copy as image, Attach to reply. The email itself is never changed. Daily health report line.

## One SMO register for every channel (1 Dec 2026)

- **Send to SMO** fills itself: card, name, mobile and holder from i-CARE / the GlobeMed files; diagnosis and medicines from the
  validation, else read from the ticket's files by the AI reader (marked "check"). Files: the client's documents and pasted
  pictures ticked; more can be added (button, drop, paste). The email is the team's usual format. Nothing goes until Send.
- **New SMO case** (top bar, SMO page, every ticket): for cases that came by WhatsApp, phone, the Portal or a client (NASCO).
  Paste the text – ID / Diagnosis / Required / mobile fill themselves; the member's details come from i-CARE and the GlobeMed
  files; an open case of the same member is shown first (no duplicates). Without a ticket a new one (tag SMO) holds the text
  and the files. The i-CARE reader is asked for the member. Nothing is sent.
- **Stages** (worked out, nothing stored): New → Sent to second party → Booking confirmed → Seen by doctor → Report received →
  Decision recorded → Closed. HealPath's appointment email = booking confirmed; the report = seen by doctor. For providers
  reached by WhatsApp / phone: the short "Booking confirmed…" form (dates, doctor, specialty, their reference).
- **HealPath's automatic "we received your request" reply** is ignored (its SLA text says "Final Report" – it was being read as
  the report). The report is also recognised by its file name `<card>_<Name>_SMO_report`.
- **A separate email about the same case** (another ticket, same card number in the ticket or the subject, within 60 days) joins
  the existing case (`linked_tickets`) – one case, all its emails and files.
- **Estimate and saving:** the case estimate (whole case, EGP) is suggested from the requested medicines × the usual monthly cost
  × months and confirmed by a person. Saving = the estimate when our decision after SMO is Rejected; estimate − the approved part
  when Partial; 0 when Approved / Pending. The formula is shown on the case. Older rows keep the monthly rule.
- **Files:** each case shows the SMO report (pinned), the client's files of all its tickets (signature logos left out), the files
  sent to SMO; "⬇ Case folder (zip)" downloads them in folders (audit-logged). **History:** every change, who, when, from → to.
- **Needs attention:** not sent yet (WhatsApp / phone case after 3 days), booking not confirmed (3 days after sending), no
  report (reminder), report without our decision, decision without the client answer. **Folder:** "SMO (HealPath) – open cases".
- **Register / Excel / monthly report:** the old sheet's 15 columns first ("Request Status" = the stage), then channel, linked
  tickets, booking / appointment / seen dates, estimate, approved part, saving, net of the SMO fee, client files, SMO files.
- **Register import:** reasons are written the same way ("Unjustified Protocol" = "Unjustified protocol"); channel "Register".
- Migration `20261201090000_smo_register_one.sql` (new columns only; `smo_saving()` gives the same saving in SQL).
- **One row per case:** an email case takes over the imported register row of the same card (within 60 days) – the register's
  values stay, the emails add dates, files and the report; the register import fills only the EMPTY fields of a case already on a
  ticket. A ticket holding only HealPath's automatic reply joins the member's case and never opens one.
- **Past SMO emails (history import, 1 Dec 2026, approved):** `tools/mail-bridge/Import-SmoHistory.ps1 -CardsFile <local list>
  -Phase in` then `-Phase out` – read-only in Outlook, through the bridge's own settings. The emails arrive as history (folder
  "Done"): Closed tickets tagged "Historical Import", no acknowledgement, rules, SLA or reopening; cases built from them are
  Closed (or the register's status) and never "need attention". Our first sent email of an old thread joins its history ticket.

## Banners, counters and their lists always match (1 Dec 2026, CHR-001370 / 001371)

- The "Reply All check" banner said 2, its view showed 0: the banner counted every ticket, the view only open ones – both
  tickets had been answered (Resolved) right after the reply. Now every banner and left-pane counter counts with its view's own
  rule (`viewMatch` / `viewTickets` / `vc`), so the number and the list cannot differ. The Attachments banner had the same issue.
- Both flags were false alarms: the Outlook PC read the Sent Items copy before Exchange had filled in its recipients (one empty
  entry → everyone "missing"); the Sent copies show everyone received both replies. The Outlook PC now waits (up to ~20 s) for a
  copy with real addresses, else uses the list it sent with; the helpdesk treats a list with no address as "not checked".
- "Reply All check failed" view: open, answered and closed tickets; each flagged reply with should reach / Outlook sent it to /
  missing; "Send this reply to them only…" (a person sends) and "Mark as reviewed…" (note required, nothing sent).
- The list says when the person's own filters or search hide tickets of the view ("Show all"). A banner number that its list
  does not show is recorded and appears in the daily health report, with the Reply All check of the last 24 h.

## Roles, menu, Team workload, queue auto-assign, policy tasks, member card, pictures (2 Dec 2026)

- **Roles:** Agent · Senior (management views, read only) · Supervisor (+ changes, closing) · Admin. The database now allows
  Senior and Supervisor (the old check allowed only admin / assessor / agent).
- **Menu:** My work · Needs fixing · Team queues · SMO (SMO & savings and AML for every role) · Portal · Management (Senior+:
  Supervisor review, Dashboard, Reports, Contacts, Emails not turned into tickets, Pending, Decisions) · All tickets. Red only for
  real problems. A typed link to a refused page / view shows "Not available for your role" (audit-logged). The database refuses
  settings changes (queues: Supervisor / Admin; everything else: Admin) and tickets made from ignored emails (Supervisor / Admin).
- **Team workload:** Open · Overdue · Waiting · Answered · Closed today · Closed 7 days per agent – each number opens exactly its
  tickets (view `a:<kind>:<agent>`, the same rule); filter by team; an Agent / Senior sees only his own row.
- **Auto-assign by team queue** (Edit queue › Auto-assign): people, fewest open or round-robin, max open per person, default
  owner, fallback person, working hours. Only people with their own Auto-assign On; never reassigns; reason in the history;
  "Test – who gets the next ticket?".
- **Chronic Task:** policy-level tasks (renew a whole contract, a contract's chronic report / list / itemized sheet) are suggested
  (banner + "Policy task?" view) until 9 Dec, then moved automatically when the confidence is high (Edit queue › mode).
- **Needs member ID:** open tickets only (old review list: Management). Search in every email and note, picture text, PDF / Excel,
  the form, the Portal, a private sender's confirmed card; i-CARE is asked for the best number; confirmed automatically only when
  the GlobeMed files and i-CARE agree.
- **Pictures:** Outlook's own file list decides pasted-in-text vs attachment; the Original view is the team default; pasted
  pictures the email does not place are added at its end; click = full size; no picture shown twice; Portal pictures as pictures.

## Requests without an email address, old i-CARE limits (2–3 Dec 2026, CHR-001585 / CHR-001290)

- A request with no email address (Call Center / Info Desk / Portal) is never sent an email: the reply goes through its own
  channel. A failed email that could never go, or whose same text went out later, is not "not sent", so the folder clears by itself.
- Every i-CARE reading shows its date and age. A reading older than 24 h (6 h when it said "exhausted") is "old": it is read again
  when the ticket is opened, and the "exhausted" replies are hidden until a fresh reading arrives.

## i-CARE verification code (OTP) typed in Sarwa Chronic (4 Dec 2026)

i-CARE asks for a one-time code when a session ends: about 10 minutes without activity, the internet or the PC off for 10+
minutes, the browser closed, or the same account signed in elsewhere. A person still types every code; it is never read from
email, SMS or a phone, and nothing gets around it.

**What happens**
1. The reader stays on i-CARE's code page; i-CARE checks wait in the queue (nothing fails). It makes a key pair for this request
   only (RSA-OAEP 2048; the private key exists only in the reader's memory) and opens a code request on the server.
2. One email per request goes to the two people set in Admin › i-CARE reader (all admins if none). No second email within 20
   minutes, and none when a person just pressed "Send a new code".
3. Everyone sees a red banner "i-CARE needs a verification code" with the time left. A Supervisor / Admin presses **Enter OTP**
   and types the code. The browser encrypts it with the reader's public key, so the server only carries ciphertext it cannot
   read. The reader takes it once (the ciphertext is deleted in the same step), types it into i-CARE, and reports accepted,
   refused or expired. The box is cleared at once. The code is never in a log, ticket, event, email or the repository; the audit
   says who entered a code and when.
4. Up to 10–15 minutes (setting) to enter it. A wrong code can be retried without a restart, up to 1–5 attempts (setting, default
   3); then it stops to protect the account.
5. After the time runs out or too many wrong codes, the reader asks for **nothing** by itself: it waits until a Supervisor /
   Admin presses **Send a new code**. So i-CARE never sends codes in a loop. Before this, the hourly retry sent a new code every hour.

**Fewer codes**
- Keep-alive: while idle, a read-only visit to the i-CARE home page and Patient Information every 3–5 minutes (setting).
- The session cookies are saved encrypted (AES-256-GCM; the key is protected by Windows DPAPI, made by Start-IcareBridge.ps1)
  after every read, and restored when the reader or the PC restarts (at most 12 h old).
- Every session end gets a reason: idle, internet, PC asleep / off, PC restarted, reader restarted, or "i-CARE ended a session in
  use" (same account signed in elsewhere). The reason shows in the banner, the email, Admin › i-CARE reader and the daily health report.
- Run the reader on an always-on PC: never sleep, no automatic restart in working hours, wired network. Locking the screen is fine.
  Best: its own read-only i-CARE account.

**Where to see it:** Admin › i-CARE reader (state, signed in since, last keep-alive, last read, queued checks, last session end,
the code requests, settings). The daily health report has an "i-CARE verification codes" line.

**Tests:** `node tests/regressions.mjs` (encryption round trip, session-end reasons, never logging the code).
`node tests/icare-otp-e2e.mjs <TEST url> <test token file> <folder with node_modules>` runs the real reader against a simulated
i-CARE on 127.0.0.1 (tests/icare-mock.mjs) and the TEST project. It covers: code asked, wrong code, right code, queued reads in
order, keep-alive, PC restart, session ended by i-CARE, three wrong codes, Send a new code, expired code, and nobody entering it.

## i-CARE "Adherent not eligible" – not a Sarwa Life member (5 Dec 2026, CHR-001754)

When i-CARE answers a card number with *Adherent not eligible : Specified adherent is restricted to user*, the card belongs to
another insurer served by GlobeMed. The reader now recognises the message at once (before it was saved as "not found" after a
30-second wait) and the server writes `icare.noteligible` on the ticket, once per card. The ticket shows a red box
"Not a Sarwa Life member" with two buttons, Reply (Arabic) and Reply (English), and the same replies come first in the reply
list. The reply asks the provider to resend the request to their own insurer, or to follow up with GlobeMed Approvals
(approvals@globemedegypt.com). The reply goes into the reply box only: a person checks it and presses Send.
The list shows a "Not Sarwa" chip, and the daily health report counts these results.

## PSP register (5 Dec 2026)

`#/psp` (menu › PSP › PSP register). It holds the monthly PSP treatments, which are medicines with a direct discount or an
offer such as one box free.

- **Plan:** one per member and medicine. It holds the quantity, how many days one approval lasts, monthly approvals or one
  approval for several months, start date, approved-until date, prescription end, provider and the provider's WhatsApp group.
- **Approval (issue):** one per EOB. It holds the approval number, date, quantity, provider, the EOB and the request's files
  it was based on, and a tracking code `PSP-000123`.
- **Next due date:** the last approval's date plus the days one approval lasts, multiplied by the months it covers. The app
  asks for the approval **7 working days before** it is due (Sunday–Thursday, plus the holidays in Admin › PSP register).
  The "Due & refills" tab lists what is overdue or due now. It also warns when the due date is after "approved until"
  (renew) or after the prescription ends (a new Rx is needed).
- **From a ticket:** saving an EOB on a PSP ticket opens the register. If the member already has an open plan for the
  medicine, a new approval is added to it; otherwise a new plan is opened, prefilled from the EOB. The ticket's PSP panel then
  shows the code and whether the provider has confirmed.
- **WhatsApp:** you chose the safe route on 5 Dec 2026. No automation is linked to the number (WhatsApp's rules forbid it, and
  the official API cannot use the existing provider groups). The app builds the message with the tracking code. A person copies
  it, or uses "Open WhatsApp" and picks the group, sends it from 01008033327, and presses "Mark as sent to the group".
  The provider answers "تم التواصل PSP-000123". To record it, press "✓ Confirmed", or paste the group's messages into
  "Paste provider replies", which finds the approvals by code or approval number. Who and when are saved each time.
  The later move to the official API (Meta business verification, new groups of up to 8 members per provider) only changes
  how a message is sent.
- **Money (Senior / Supervisor / Admin only, enforced by the database):** the Drug Eye price and offer per medicine, kept as
  dated history; total claimed after the offer; net (risk net); saving = original − net, computed by the database.
  The "Saving & providers" tab breaks these down by provider (approvals routed), month, medicine and policy holder.
  An agent's approval stores the EOB amounts, but the agent cannot read them back. Agents never see prices, offers or saving
  (row-level security on `psp_issue_money` and `psp_price`).
- **Audit and deletion:** every insert or update is written to `psp_audit` with who, when, and old → new. Nothing can be
  deleted: a plan is stopped or ended, and an approval is cancelled with a reason.
- **Import:** "Import working sheet" (Senior+) reads the PSP working sheet. Every tab with Individual NBR and Medicine
  Description is read. It shows a preview, never overwrites anything, and skips approval numbers already in the register.
  Dates it cannot read and impossible NET values are listed by sheet and row, never guessed.
- **Health report:** shows active plans, overdue, due now, approvals waiting for the provider (late after 2 working days)
  and approvals not yet sent to the group.

Tests: `node tests/regressions.mjs` covers due dates, working days and holidays, offers, the import, reply matching, and the
database role rules (read from the migration). `snaptest/psp.html?run=1` runs the real register code with synthetic data and a
fake database that applies the same role rules: 21 checks.

## Company name, ICD-10, PSP from the card / the validation, monthly cycle, WhatsApp linked device (5 Dec 2026)
- **Company name**: replies always use `CO_AR` = **ثروة لايف للتأمين** / `CO_EN` = Sarwa Life Insurance. A test fails if any file writes an Arabic transliteration of "Sarwa". (A reply on CHR-001789 went out with the wrong name before this.)
- **ICD-10** (`icd_ref`): GlobeMed's "Chronic Diseases List التشخيصات المزمنة" (name, Arabic, chronic / critical) + the ICD-10 (WHO) name of every code in the claim files. Typing a code (E14.9) shows "Diabetes – مرض السكري" and whether it is on the chronic list; name search works in English and Arabic. Where the GlobeMed list and ICD-10 differ (G58.7 used for MS = G35, L53.3 for SLE = M32.9, H10.4 dry eye = H04.1, K76.1 fatty liver = K76.0, N30.2 calculus = N20.9) a ⚠ note says so.
- **New PSP plan**: the card number fills the rest – i-CARE (name, holder, cover end), the GlobeMed files (diagnoses, medicines – PSP first, provider), the member's tickets (mobile), earlier plans (group). What the agent typed is never overwritten; an open plan for the same medicine is flagged.
- **PSP medicine in a new request**: the validation marks PSP items (Admin › PSP register: brand list + "Not PSP"; plus any name with "PSP", the register and the price list). Approved PSP items get their own section in the decision email (programme, approvals month by month, the provider will contact, from month – to month, number of months) and are added to the register on save (an open plan is extended, never doubled).
- **Monthly cycle (Log PSP)** – #/psp opens on the month: closed cycles (approval no.), open (to issue), planned. "PSP Dispensed" of the month exports in the sheet's own columns (money only for Senior+); "Log PSP" exports the whole register.
- **WhatsApp linked device** (`tools/portal-bridge/wa-bridge.mjs`, task `ChronicWhatsApp`): the team number is linked once by QR (Admin › WhatsApp & SMS or the PC window). It sends ONLY what an agent queued with "Send to the group now" (or an admin test to a listed test number): the server checks on/off, allowed groups (provider → group, Admin), limits per hour / day, one open send per approval, the code + approval number in the text. `wa_sent_at` is set only after WhatsApp accepted the message. Provider replies with "تم" + a PSP code / approval number (or a quote-reply to our message) mark the approval confirmed; nothing else from the groups leaves the PC. Every step is in the audit log and the daily health report.
  - Library note: whatsapp-web.js's default user agent says Chrome 101 – WhatsApp Web (Dec 2026) then logs the device out ("disconnected LOGOUT", no QR). The bridge sends the installed Chrome's real version.
  - TEST 5 Dec 2026: linked as the team number, test message to the listed test number sent (wa_outbox #1, status sent).
## PSP tracking by WhatsApp, PSP items in a ticket, removal with a reason, the approval PDF, dashboards (6 Dec 2026)
- **Ticket lists:** *Unassigned* = open requests nobody has taken (status Open only – not Pending / Waiting, not answered). *All open* no longer shows Pending / Waiting (they stay under On hold / Pending – all).
- **PSP item:** a requested item is a PSP item when its name is a PSP brand (Admin › PSP register list) or has "PSP", or its GlobeMed monthly cost is above the Admin threshold (**5,000 EGP** by default – about 95 % of such items are PSP). The validation marks them; the ticket shows a **💊 PSP items** panel with **📒 Register in PSP** per item (opens the plan prefilled; it appears in the register at once).
- **New PSP plan › Request ticket:** a list of the card's tickets that HAVE a PSP item; picking one fills the medicine, quantity and dates. A ticket without a PSP item (or of another card) cannot be saved as the request ticket.
- **Remove (🗑):** a plan or an approval is removed with a reason from a list (Test entry, Duplicate, Entered by mistake, Wrong member, Wrong medicine / quantity, Approval cancelled by GlobeMed, The member stopped …, Other + note). Nothing is deleted: the row keeps `removed_reason / removed_by / removed_at` (approvals: `cancel_reason / cancelled_by / cancelled_at`), the audit log has it, and Plans › "Show removed entries" lists them with **↩ Restore** (Senior+).
- **Approval PDF:** the approval dialog has **⬆ Upload the approval PDF – fills everything**: the GlobeMed approval (EOB) is read (approval no., date, quantity, provider, amounts) and checked against the plan (same card, same medicine – a mismatch is shown and asked). The PDF is stored with the approval and sent with the WhatsApp message.
- **WhatsApp to the provider** ("📲 WhatsApp" on an approval): the agreed Arabic message **with the approval PDF** + a **poll** in the same group: ✅ تم التواصل مع العميل · 📦 تم توصيل الدواء للعميل · 📵 لم نتمكن من الوصول للعميل · ⏳ العميل طلب التأجيل · ⚠️ الدواء غير متوفر حالياً · ❌ العميل لا يحتاج الدواء. The provider's vote (or a reply naming the code) sets the status in the register at once (`provider_status`, `communicated_at`, `delivered_at`). A person can also set it with **Status**. If the provider's group is not linked yet, an admin links it in the dialog (saved in Admin › WhatsApp & SMS, audit log). "I sent it by hand" is kept only as a fallback with a confirm.
  - Root cause of the first test (5 Dec): no provider group was linked (`groupMap` empty), so direct send was refused and the approval was only *marked* sent by hand – nothing went out.
- **Automatic follow-up:** after **24 h** without an answer the PC posts a follow-up poll ("🔔 متابعة – برجاء الإفادة بآخر تحديث") in the same group – at most **3** times, only **09:00–21:00 Cairo**, only to linked groups, within the hourly / daily limits (Admin › WhatsApp & SMS: on/off, hours, max, time window).
- **Member messages (customer satisfaction)** – switched by an admin, **off by default** and **test numbers only** until "test numbers only" is unticked (a confirm): (1) when the approval goes to the provider: "تم إصدار موافقة علاجكم الشهري…" + the PDF; (2) when the provider chooses *contacted*: "تم التواصل مع سيادتكم من قبل مقدم الخدمة (provider)…"; (3) when *delivered*: "تم توصيل دوائكم بنجاح…" + a 1–5 ★ rating poll (stored as `feedback_score`). Company name always **ثروة لايف للتأمين**. No e-mail is sent to members (standing rule).
- **Imported history** (old working sheet) is marked `tracked = false`: it shows as "history (imported)", never gets WhatsApp messages or follow-ups, and does not count in the tracking numbers.
- **Register:** opens on a **📊 Dashboard** – KPI cards (active plans, need an approval now, approvals this month, sent to the provider, delivered, waiting, member rating; net and saving for Senior+), approvals per month, net and saving per month (two series with a legend and a table view), the **WhatsApp tracking funnel** (issued → sent → answered → contacted → delivered → rated, with median hours), provider answers, top providers / medicines, member satisfaction and a provider performance table; 30 days / 90 days / 12 months. **📲 Approvals & tracking** lists every approval with its tracking chips (📤 ☎ 📦 👤, status, follow-ups, ★) and filters (not sent, waiting, contacted, delivered, problems).
- **Admin / audit / health:** every new setting (cost threshold, follow-up, member messages) has its Admin screen, is in the audit log, and is in the daily health report (PSP line: threshold; WhatsApp line: follow-up, member messages, counts).
- Database: `20261206090000_psp_tracking.sql` – new columns only, `wa_outbox` gets `purpose / media_path / poll / auto` and one open message per approval **and purpose**; nothing removed.

## Pasted pictures in the Original view (CHR-001729, 5 Dec 2026)
- Symptom: screenshots visible in Outlook, "none" in the ticket. Nothing was lost – every file was saved (attCheck: Outlook 9 / saved 9, Outlook 2 / saved 2).
- Cause: Outlook keeps many emails as RTF, so the ticket has only their text. In the Original view (team default since 2 Dec) the pasted pictures that the text cannot place were added at the END of the email frame, and the frame stops at 2400 px – a 150–211-line email is 3,000–7,000 px, so the pictures were cut off; the header's "Attachments" line left them out and the picture strip showed only in the Simplified view.
- Fix: the Original view shows every picture it does not place **below the frame** ("📎 N picture(s) pasted in this email", click for full size, Save, Signature), and the Attachments line counts them. The snapshot still has them inside. Applies to every ticket at once (354 emails / 193 tickets in the last 30 days had this shape); no data change needed.

## One WhatsApp number for the whole ticketing system (6 Dec 2026)

- Every WhatsApp message goes out from the team number linked on the Chronic PC (the same linked device as the PSP messages):
  ticket › 💬 WhatsApp › Send queues a `wa_outbox` row of kind `ticket` (server action `wa_direct`), the PC sends it, and the
  ticket shows "Waiting for the Chronic PC" until WhatsApp accepted it, then "Sent" (`msg.sms.state` written by the server).
  A failure is written in the ticket too. One message per ticket event (`ref`, unique) – no double send. Kill switch, hourly /
  daily limits and the audit log are the same as for PSP.
- The number shown in the PSP WhatsApp window is the number really linked (`wa_link.phone`), not the Admin text setting.
- If the team WhatsApp is switched off, the ticket falls back to the WhatsApp Business account (if connected) or opens WhatsApp.

## Old PSP working sheet import from the Chronic PC (6 Dec 2026)

- Server action `psp_import` (Admin, or the PC's portal token): the same rules as the app's import dialog – nothing overwritten,
  approval numbers already in the register skipped, every imported approval is history (`tracked = false`: no WhatsApp, no
  follow-up, no member message). A dry run (counts only) unless `dry: false`. Logged as `psp_import` in the audit log.

## PSP prices & offers, price alarms, approvals due today (6 Dec 2026)
- **Price list** (PSP register › Prices & offers, Senior / Supervisor / Admin): one line per GlobeMed item (name from the GlobeMed list, item code filled) and provider (empty = every provider; a provider's own line wins): the Drug Eye price per unit and the offer – discount %, buy X get Y, or an offer price per unit. A change is a new line from its date; old lines stay for past approvals (audit trigger on `psp_price`). A line with an item code is used only for that code.
- **What the approvals cost**: learned from the amounts already in the register (last 13 months) – per item and provider the median Drug Eye price per unit, the median charged per unit (total claimed) and the offer it means; the cheapest provider is marked. “Create from the approvals” turns these into price lines (marked *learned*, ticked only when ≥ 2 approvals) after a manager ticks them.
- **Price alarms** on every approval (table chip, Prices & offers › Price alarms, the new-approval and amounts windows – saving with a ⛔ alarm asks for a confirmation):
  - ⛔ charged more than the price list after the offer (shows what it should be and how much more),
  - ⛔ offer not applied (full Drug Eye price where the provider usually gives its offer),
  - ⚠ higher than usual at this provider / the same item cheaper at another provider,
  - ⚠ Drug Eye price on the approval above the price list.
- **Due alarms**: an alarm bar on every tab of the register (due today, overdue, to issue now, later this month, approval period ended / ending, price alarms) – each opens the matching list; Due & refills says “Issue today” / “N days late” / “Issue now” and checks the start and end dates (no start date, end before start, period ended or ending before the next due date, prescription ending). The 💊 icon in the left rail shows how many approvals must be issued now (red when one is due today or overdue).
- Daily health report: due today, overdue, to issue now, approval periods ended / ending; imported history is not counted as waiting for the provider.
- Database (`20261206150000_psp_prices_v2.sql`, additive): `psp_price.item_code`, `provider`, `offer_price`, `source` ('manual' | 'learned'), offer kind 'net_price'.
