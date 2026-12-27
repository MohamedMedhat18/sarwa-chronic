// Sarwa Chronic - portal bridge (no IT). Runs on the Outlook bridge PC, inside the Sarwa network.
// Supabase cannot reach the portal, so this worker drives the real portal screens in Chrome:
//   IN : Chronic Attach report + Request Timeline (page 172) + Broker Attachments (page 170) -> bridge_ingest
//   OUT: the agent's decision -> Actions (page 173) > Reply (page 168): Language, Status (the portal writes its template),
//        our text into the #comment# slot, files into the upload box, Save -> RE-READ the Request Timeline -> bridge_job_result.
//        A ticket closes / goes Pending only after that confirmation.
// Calibrated on TEST request 38218 (21 Nov 2026). Opening Reply / Broker Attachment / Sarwa Attachment was verified to
// change nothing (status, assignee and timeline unchanged); only Save on page 168 writes.
//
// Safety (enforced here):
//   - Writes need DRY_RUN=0 AND the request id in LIVE_WRITE_ALLOW. Otherwise: PREVIEW only - the form is opened, the
//     portal's real template is filled in, the exact final text is saved to previews\<job>.json, then Cancel. Nothing saved.
//   - Before Save the timeline is re-read: our reply already there (earlier attempt) -> confirmed, never sent twice.
//     A final status set by someone else -> conflict, never overwritten.
//   - One request at a time, pauses between actions, kill switch (Settings > Portal = Off) checked every cycle.
//   - Captcha / second factor / failed login -> stop + health alert; no retry loop.
//   - Credentials only in this process's environment (from Start-PortalBridge.ps1 / DPAPI). Never logged or sent anywhere.
//   - Never types a portal URL: APEX signs the user out for links without the session. Navigation is by clicking.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const SB = (env.SUPABASE_URL || '').replace(/\/$/, '');
const TOKEN = env.PORTAL_TOKEN || '';
// (27 Dec 2026) two Portal accounts may be saved on this PC (Set-PortalCredential.ps1, and -Backup). ONE is used at a time: the one an Admin chose in
// Sarwa Chronic (bridge_config.account). The bridge never changes to the other one by itself, also when the Portal refuses the one in use.
const ACCOUNTS = { main: { user: env.PORTAL_USER || '', pass: env.PORTAL_PASS || '' }, backup: { user: env.PORTAL_USER2 || '', pass: env.PORTAL_PASS2 || '' } };
let ACCT = 'main';
const acctReady = (a) => !!(ACCOUNTS[a].user && ACCOUNTS[a].pass);
const acctKey = (k, a = ACCT) => (a === 'main' ? k : k + '2');   // each account has its own refusal wait and its own sign-in count
const DATA = env.BRIDGE_DIR || join(env.LOCALAPPDATA || '.', 'ChronicPortalBridge');
const DRY = env.DRY_RUN !== '0';
const ALLOW = new Set((env.LIVE_WRITE_ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean));
const TZ = env.PORTAL_TZ || '+02:00';
const HEADLESS = env.HEADLESS === '1';
const PORTAL = 'https://sl-portal.sarwa.insurance';
const LOGIN = PORTAL + '/ords/r/sl_ws/login-application/login';
const STATUS = { Assigned: 1, Processing: 2, Pending: 3, Closed: 4, Approved: 5, Partially_Approved_Pending: 6, 'Partially Approved Pending': 6, Partially_Approved_Rejected: 7, 'Partially Approved Rejected': 7, Rejected: 8, Reopened: 9 };
const FINAL = new Set([4, 5, 7, 8]);
const EXPECTED_HEADERS = ['Request Id', 'Individual Name', 'Chronic Status Name', 'Creation User', 'Cr Type', 'Creation Date'];
const MAX_FILE = 20 * 1048576;
const READER = fileURLToPath(new URL('./portal-reader.js', import.meta.url));   // in-page reader (no clicks)
mkdirSync(join(DATA, 'previews'), { recursive: true });
const MAP = JSON.parse(readFileSync(existsSync(join(DATA, 'reply-map.json')) ? join(DATA, 'reply-map.json') : new URL('./reply-map.json', import.meta.url), 'utf8'));
const F = MAP.form;
const STATE_FILE = join(DATA, 'state.json');      // per request: timeline fingerprint, attachment ids already sent, our timeline entries
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, '')) : {};   // tolerate a BOM (file edited in PowerShell)
// written beside it and swapped in one step: a power cut never leaves half a file (the notes of saved replies are in it)
const saveState = () => { const s = JSON.stringify(state, null, 1); try { writeFileSync(STATE_FILE + '.new', s); renameSync(STATE_FILE + '.new', STATE_FILE); } catch { writeFileSync(STATE_FILE, s); } };
let trouble = false;   // the last pass failed and the portal has not opened since: "still working" is not reported (it hid the problem from the server)
const st = (id) => (state[id] ||= { tl: '', files: [], mine: [] });
// what an Admin chose. signinAt = "try the sign-in now" was pressed (also by a change of account): a new press ends the one-hour wait after a refusal, once
function useConfig(cfg) {
  if (!cfg || !cfg.ok) return;
  if (state._signinAt && (!cfg.signinAt || cfg.signinAt < state._signinAt)) return;   // an older answer (another server instance): the newest choice stays
  const want = cfg.account === 'backup' ? 'backup' : 'main';
  if (want !== ACCT) { log('Portal account in use: ' + want + ' (chosen in Sarwa Chronic)'); ACCT = want; }
  state._acct = want;
  if (cfg.signinAt && cfg.signinAt !== state._signinAt) { state._signinAt = cfg.signinAt; if (state[acctKey('_blockedUntil')]) { log('an Admin asked to try the Portal sign-in now'); delete state[acctKey('_blockedUntil')]; } }
  saveState();
}

class Blocked extends Error {}
class NotOpened extends Error {}   // a portal form did not open: nothing was filled in or saved, so the same reply can be tried again at once
const log = (...a) => console.log(new Date().toISOString(), ...a);
const pause = (min = 1500, max = 3500) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function iso(dmy) {
  const m = String(dmy || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return '';
  const [, d, mo, y, h = '00', mi = '00'] = m;
  return new Date(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:00${TZ}`).toISOString();
}
const BRIDGE_VERSION = 6;   // the server hands replies only to this version or newer (old copies cannot take and drop them)
// every call to Sarwa Chronic: a dropped connection ("fetch failed") or a server hiccup (5xx) is tried 3 times (2 s, 5 s, 10 s)
async function call(action, body = {}) {
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(SB + '/functions/v1/portal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ action, bv: BRIDGE_VERSION, pc: env.COMPUTERNAME || '', ...(action === 'bridge_health' ? { account: ACCT, backup: acctReady('backup') } : action === 'bridge_config' ? { backup: acctReady('backup') } : {}), ...body }), signal: AbortSignal.timeout(60000) }); }
    catch (e) { if (i < 3) { await new Promise((ok) => setTimeout(ok, [2000, 5000, 10000][i])); continue; } throw new Error(`${action}: ${e.message || e} (Sarwa Chronic not reachable)`); }
    if (r.status >= 500 && i < 3) { await new Promise((ok) => setTimeout(ok, [2000, 5000, 10000][i])); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`${action}: ${j.error || r.status}`);
    return j;
  }
}
// Large files go up one at a time as raw bytes; the request message then only names them (25 Nov 2026: request 38408 with all
// its files as base64 in one message ran the server out of memory - "546", no ticket). Small files stay inside the message.
const INLINE_MAX = 3 * 1048576;   // base64 characters of files kept inside one request message
async function stageFile(kind, rid, fid, b64, type) {
  const bytes = Buffer.from(b64, 'base64');
  const url = `${SB}/functions/v1/portal?stage=${kind}&rid=${encodeURIComponent(rid)}&fid=${encodeURIComponent(fid)}&type=${encodeURIComponent(type || '')}`;
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-portal-token': TOKEN }, body: bytes, signal: AbortSignal.timeout(120000) }); }
    catch (e) { if (i < 2) { await new Promise((ok) => setTimeout(ok, [3000, 10000][i])); continue; } throw new Error(`file upload: ${e.message || e} (Sarwa Chronic not reachable)`); }
    if (r.status >= 500 && i < 2) { await new Promise((ok) => setTimeout(ok, [3000, 10000][i])); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`file upload: ${j.error || r.status}`);
    return j;
  }
}
async function stageBig(kind, rid, atts) {   // biggest first, until what is left inline is small
  const list = (atts || []).filter((a) => a.content_base64).sort((a, b) => b.content_base64.length - a.content_base64.length);
  let total = list.reduce((s, a) => s + a.content_base64.length, 0); let n = 0;
  for (const a of list) {
    if (total <= INLINE_MAX) break;
    const st = await stageFile(kind, String(rid), String(a.id), a.content_base64, a.mime_type || '');
    total -= a.content_base64.length; delete a.content_base64; a.staged = st.path; a.size = st.size; a.sha256 = st.sha256; n++;
  }
  if (n) log('files sent separately for', rid, n);
  return atts;
}
// a reply's result must reach Sarwa Chronic: if it cannot be delivered now it is kept in state.json and sent first next time
async function reportResult(id, res) {
  (state._results ||= {})[id] = { ...res, at: new Date().toISOString() }; saveState();   // on disk before the call: a stop in between loses nothing
  try { await call('bridge_job_result', { id, ...res }); delete state._results[id]; if (res.result === 'sent') forgetSave({ id }); saveState(); return true; }
  catch (e) { log('result kept for later', id, res.result, String(e.message || e).slice(0, 150)); return false; }
}
async function flushResults() {
  for (const [id, res] of Object.entries(state._results || {})) { const { at, ...r } = res; if (await reportResult(id, r)) log('kept result delivered', id, r.result); else break; }
}

// ---------------- session and navigation ----------------
async function frameWith(page, selector) { for (const f of page.frames()) { try { if (await f.locator(selector).count()) return f; } catch { } } return null; }
// what the person would SEE: a captcha widget, or a code prompt in the visible text. (The page source always contains the
// "Forgot Password?" reset dialog named send-otp - seen 21 Nov 2026 - so the source must not be scanned.)
async function blockedOn(f) {
  if (await f.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, .h-captcha, [data-sitekey]').count().catch(() => 0)) return 'captcha';
  const text = (await f.locator('body').innerText().catch(() => '')).toLowerCase();
  return /one[- ]time (password|code)|verification code|authenticator|two[- ]factor|enter (the )?(otp|code)|رمز التحقق/.test(text) ? 'second factor' : '';
}
// the sign-in page is shown inside a frame of the portal home ("/"); after signing in continue at that frame's address
async function leaveLoginFrame(page) {
  if (await page.getByRole('link', { name: 'Claims' }).count().catch(() => 0)) return;
  for (const fr of page.frames()) {
    if (fr === page.mainFrame()) continue;
    if (await fr.getByRole('link', { name: 'Claims' }).count().catch(() => 0) || /home-page|medical-claims/.test(fr.url())) { await page.goto(fr.url(), { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2000); return; }
  }
}
// seen on the live portal (21 Nov 2026): after a while APEX shows "Your session has ended" with a "Sign In Again" button
async function sessionEnded(page) {
  const box = page.getByText('Your session has ended', { exact: false });
  if (!(await box.count().catch(() => 0)) || !(await box.first().isVisible().catch(() => false))) return false;
  log('portal session ended - signing in again');
  await page.getByRole('button', { name: /sign in again/i }).first().click().catch(() => { });
  await page.waitForLoadState('domcontentloaded').catch(() => { }); await page.waitForTimeout(2500);
  return true;
}
// ---- the portal session (10 Dec 2026, "portal page 168 did not open") ----
// The portal ends every session after exactly 5 hours and in its last 10-20 minutes the Reply form no longer opens, while
// the lists still load - so it looked like a changed page. Bridge log 21 Nov - 10 Dec: more than 20 min before the end
// 1,142 replies sent / 3 failed; in the last 10 min 6 sent / 42 failed, and the 3 tries were used up inside that window.
// So the bridge signs in again BEFORE that window: after 4 h 15 when no reply is waiting, at the latest after 4 h 30.
const SESSION_RENEW_MS = 4.25 * 3600000, SESSION_LATEST_MS = 4.5 * 3600000, RENEW_GAP_MS = 10 * 60000;
const sessionAge = () => (state._sess && state._sess.at ? Date.now() - state._sess.at : Infinity);   // unknown = renew once
async function renewSession(page, why) {
  if (Date.now() - (state._renewedAt || 0) < RENEW_GAP_MS) return false;   // never a sign-in loop (protects the portal account)
  state._renewedAt = Date.now(); saveState(); alive();
  log('portal session renewed early -', why);
  await closeDialogs(page).catch(() => { });
  await page.context().clearCookies({ domain: new URL(PORTAL).hostname });   // only this bridge's own portal session
  await page.goto(LOGIN, { waitUntil: 'domcontentloaded' });
  await openChronicAttach(page); await resetReport(page); alive();   // signs in (same sign-in limits as always)
  return true;
}
// planned renewal: a problem here must never stop the replies (the next step signs in by itself); "needs a person" still stops
async function renewIfOld(page, limit) {
  if (sessionAge() < limit) return false;
  const age = sessionAge();
  try { return await renewSession(page, age === Infinity ? 'its age is not known' : `${(age / 3600000).toFixed(1)} h old (the portal ends it after 5 h)`); }
  catch (e) { if (e instanceof Blocked) throw e; log('early sign-in did not finish:', String(e.message || e).slice(0, 200)); return false; }
}
// the signed-in session belongs to the other account: it is left before anything is read or sent
async function rightAccount(page) {
  if ((state._sessAcct || 'main') === ACCT) return;
  log('the Portal session belongs to the ' + (state._sessAcct || 'main') + ' account - signing in with the ' + ACCT + ' account');
  await closeDialogs(page).catch(() => { });
  await page.context().clearCookies({ domain: new URL(PORTAL).hostname });
  state._sessAcct = ACCT; delete state._sess; state._renewedAt = Date.now(); saveState();
  await page.goto(LOGIN, { waitUntil: 'domcontentloaded' });
  await openChronicAttach(page); await resetReport(page); alive();
}
async function ensureLoggedIn(page) {
  if (await sessionEnded(page)) await page.goto(LOGIN, { waitUntil: 'domcontentloaded' }).catch(() => { });
  await leaveLoginFrame(page);
  if (await page.getByRole('link', { name: 'Claims' }).count().catch(() => 0) && !(await sessionEnded(page))) return;
  if (await page.locator('#my_ir').count().catch(() => 0)) return;
  if (!(await frameWith(page, 'input[type=password]'))) await page.goto(LOGIN, { waitUntil: 'domcontentloaded' });
  // the sign-in page loads inside a frame of the portal home and can take a while: wait for the form or the signed-in menu
  let f = null;
  for (let i = 0; i < 40 && !f; i++) {
    await page.waitForTimeout(500);
    await leaveLoginFrame(page);
    if (await page.getByRole('link', { name: 'Claims' }).count().catch(() => 0)) return;
    f = await frameWith(page, 'input[type=password]');
  }
  if (!f) {   // say WHAT was shown (26 Nov 2026: 14 minutes of "not recognised" with no clue): title, address, first words – no fields
    const seen = await page.evaluate(() => ({ title: document.title, url: location.href.replace(/[?#].*$/, ''), text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 160) })).catch(() => ({ title: '?', url: page.url(), text: '' }));
    const what = /maintenance|unavailable|service|503|502|504|bad gateway|try again later|صيانة/i.test(seen.title + ' ' + seen.text) ? 'the portal says it is unavailable / under maintenance' : 'no sign-in form on the page';
    throw new Error(`login page not recognised – ${what} (page "${String(seen.title).slice(0, 60)}" at ${String(seen.url).slice(0, 80)}: "${seen.text.slice(0, 120)}")`);
  }
  const b = await blockedOn(f); if (b) throw new Blocked(`the login page asks for a ${b} - automation stopped`);
  if (!acctReady(ACCT)) throw new Blocked(ACCT === 'main' ? 'no portal account on this PC - run Set-PortalCredential.ps1' : 'the backup portal account is not saved on this PC - run Set-PortalCredential.ps1 -Backup');
  // at most 3 sign-in attempts per hour: a slow night portal must not lock the account (23-24 Nov: the bridge stopped at
  // 02:20 / 02:32 Cairo on a sign-in that was only slow - the network was asleep - and stayed down all night)
  const tries = acctKey('_signin'); state[tries] = (state[tries] || []).filter((x) => Date.now() - x < 3600000);
  if (state[tries].length >= 3) throw new Error(`3 sign-in attempts in the last hour did not complete - next attempt after ${new Date(state[tries][0] + 3600000).toISOString().slice(11, 16)} UTC (protects the portal account)`);
  state[tries].push(Date.now()); saveState();
  await f.locator('input[type=text], input:not([type])').first().fill(ACCOUNTS[ACCT].user);
  await f.locator('input[type=password]').first().fill(ACCOUNTS[ACCT].pass);
  await f.getByRole('button', { name: /sign in/i }).click();
  // signed in = the portal menu appears; give a slow portal up to 45 s instead of judging after 2.5 s
  for (let i = 0; i < 45; i++) {
    await page.waitForTimeout(1000); await leaveLoginFrame(page);
    if (await page.getByRole('link', { name: 'Claims' }).count().catch(() => 0) || await page.locator('#my_ir').count().catch(() => 0)) { state[tries] = []; state._sess = { at: Date.now() }; state._sessAcct = ACCT; delete state[acctKey('_blockedUntil')]; saveState(); return; }
    const fx = await frameWith(page, 'input[type=password]');
    if (fx && i >= 4) {   // still on the form: did the PORTAL say why? (only its own words stop the bridge)
      const said = norm(await fx.locator('.t-Alert, .a-Notification, .apex-page-error, .t-Form-error, [role=alert], .htmldbStdErr').allInnerTexts().catch(() => []).then((a) => a.join(' ')));
      const b2 = await blockedOn(fx); if (b2) throw new Blocked(`a ${b2} appeared after sign-in - automation stopped`);
      if (/invalid|incorrect|wrong|locked|expired|disabled|غير صحيح|مغلق|منتهي/i.test(said)) throw new Blocked('the portal refused the sign-in: "' + said.slice(0, 160) + '" - not retried (check the account)');
      if (said && i >= 10) throw new Error('sign-in did not complete: "' + said.slice(0, 160) + '" - will try again');
    }
  }
  const f2 = await frameWith(page, 'input[type=password]');
  if (f2) throw new Error('sign-in did not complete within 45 s (portal slow or network asleep) - will try again');
  for (const fr of page.frames()) { const b3 = await blockedOn(fr); if (b3) throw new Blocked(`a ${b3} appeared after sign-in - automation stopped`); }
  await leaveLoginFrame(page);
}
async function openChronicAttach(page, { reload = false } = {}) {
  await ensureLoggedIn(page);
  await closeDialogs(page);
  // already on the page: refresh only the report region (a full page reload re-renders tiles, menus and every tab)
  if (!reload && /\/chronic-attach/.test(page.url()) && await page.locator('#my_ir').count().catch(() => 0)) {
    const ok = await page.evaluate(() => { try { apex.region('my_ir').refresh(); return true; } catch { return false; } }).catch(() => false);
    if (ok && await waitReport(page, 30)) { trouble = false; return; }
  }
  if (/\/chronic-attach/.test(page.url())) await page.reload({ waitUntil: 'networkidle' });
  else {
    if (!/medical-claims2009/.test(page.url())) { await page.getByRole('link', { name: 'Claims' }).first().click(); await page.waitForLoadState('networkidle'); await pause(); }
    const link = page.locator('a[href*="/chronic-attach"]').first();
    if (!(await link.count())) throw new Error('Chronic Attach link not found in the Claims menu (page structure changed?)');
    // the menu entry may sit in a collapsed side menu (not clickable); its address carries the session, so open it directly
    if (await link.isVisible().catch(() => false)) await link.click();
    else await page.goto(new URL(await link.getAttribute('href'), page.url()).href, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => { });
  }
  if (await frameWith(page, 'input[type=password]')) { await ensureLoggedIn(page); return openChronicAttach(page); }   // session expired
  await page.locator('#my_ir').waitFor({ timeout: 30000, state: 'attached' });
  // the portal may reopen on the last tab (Call Center): the Chronic Attach list must be the one on screen
  if (!(await page.locator('#my_ir').isVisible().catch(() => false))) await clickTab(page, 'Chronic Attach');
  trouble = false;
}
// APEX opens dialogs as iframes; find the one showing a given page number
async function frameForPage(page, pageId, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const f of page.frames()) { try { if (await f.$eval('#pFlowStepId', (e) => e.value) === pageId) return f; } catch { } }
    await page.waitForTimeout(400);
  }
  await whatIsShown(page, pageId).catch(() => { });
  throw new NotOpened(`portal page ${pageId} did not open`);
}
// evidence when a form does not open: a picture on this PC only, and in the log only the portal's own session / error words
async function whatIsShown(page, pageId) {
  await page.screenshot({ path: join(DATA, 'previews', `not-opened-${pageId}.png`) }).catch(() => { });
  const said = [];
  for (const f of page.frames()) said.push(...await f.evaluate(() => (document.body ? document.body.innerText : '').split('\n').map((x) => x.trim()).filter((x) => x.length < 160 && /session|expire|extend|sign in|timed? ?out|unexpected|checksum/i.test(x)).slice(0, 4)).catch(() => []));
  log(`page ${pageId} did not open - session ${sessionAge() === Infinity ? 'age unknown' : (sessionAge() / 3600000).toFixed(2) + ' h old'}; on screen:`, [...new Set(said)].join(' | ').replace(/\d{6,}/g, '#').slice(0, 300) || '(no message)');
}
async function closeDialogs(page) {
  // the close button can be covered or outside the view (seen 21 Nov 2026): short click, then Escape, then jQuery UI close
  for (let i = 0; i < 5; i++) {
    const x = page.locator('.ui-dialog:visible .ui-dialog-titlebar-close'); if (!(await x.count().catch(() => 0))) break;
    try { await x.last().click({ timeout: 3000 }); }
    catch {
      await page.keyboard.press('Escape').catch(() => { });
      await page.evaluate(() => { try { window.$('.ui-dialog-content').each(function () { try { if (window.$(this).dialog('isOpen')) window.$(this).dialog('close'); } catch { } }); } catch { } }).catch(() => { });
    }
    await page.waitForTimeout(700);
  }
}
async function openDrawer(page, requestId) {
  await closeDialogs(page);
  const h = await page.evaluateHandle((id) => [...document.querySelectorAll('#my_ir a')].find((a) => new RegExp('p173_chronic_id=' + id + '(?!\\d)').test(a.getAttribute('href') || '')), String(requestId));
  const el = h.asElement(); if (!el) throw new Error('Actions link for request ' + requestId + ' not found');
  await el.click();
  const f = await frameForPage(page, MAP.drawer.page);
  const shown = await f.$eval('#P173_CHRONIC_ID', (e) => e.value);
  if (shown !== String(requestId)) throw new Error(`the Actions drawer opened for ${shown}, not ${requestId} - stopped`);
  return f;
}

// ---------------- reading ----------------
// APEX interactive report rows. The header cells repeated above each group are hidden copies with empty visible text,
// so cells are mapped by their `headers` attribute and names are read with textContent.
const IR_ROWS = (root) => {
  const name = {}; for (const el of root.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !name[el.id]) name[el.id] = t; }
  const rows = [];
  for (const tr of root.querySelectorAll('.a-IRR-table tr')) {
    const tds = [...tr.querySelectorAll('td[headers]')]; if (!tds.length) continue;
    const o = {};
    for (const td of tds) {
      const [col, grp] = (td.getAttribute('headers') || '').split(/\s+/);
      if (name[col]) o[name[col]] = td.innerText.trim();
      if (grp && name[grp]) o._indiv = name[grp].replace(/^Individual Number:\s*/i, '');
      const a = td.querySelector('a[href*="get_blob"]'); if (a) { o._blob = a.href; o._fileId = (a.href.match(/[?&]k1=([^&]+)/) || [])[1] || ''; }
    }
    if (Object.keys(o).length) rows.push(o);
  }
  return rows;
};
async function readReport(page) {
  const out = [];
  for (let n = 0; n < 50; n++) {
    out.push(...(await page.locator('#my_ir').evaluate(IR_ROWS)).filter((r) => r['Request Id']));
    const next = page.locator('#my_ir .a-IRR-pagination button[aria-label*="Next"], #my_ir .a-IRR-button--paginationNext');
    if (!(await next.count()) || await next.first().isDisabled().catch(() => true)) break;
    await next.first().click(); await page.waitForLoadState('networkidle'); await pause();
  }
  return out;
}
async function reportCount(page) {
  const t = await page.locator('#my_ir .a-IRR-pagination').first().innerText().catch(() => '');
  const m = t.match(/(\d+)\s*-\s*(\d+)(?:\s*of\s*(\d+))?/); return m ? +(m[3] || m[2]) : null;
}
// Request Timeline through the in-page reader (GET of the signed dialog address - no click on the report link)
// The report shows one page of rows at a time; a request's signed links exist only while its row is on screen. With more
// Pending requests than one page (24 Nov 2026: 16+), every request on another page failed "not on the report" and the
// failure ended the whole cycle (no reconcile, nothing after it read). Before working on a request its page is shown.
const hasRow = (page, id) => page.evaluate((x) => [...document.querySelectorAll('#my_ir a')].some((a) => new RegExp('p17[23]_chronic_id=' + x + '(?!\\d)').test(a.getAttribute('href') || '')), String(id)).catch(() => false);
async function pageBtn(page, dir) {
  const b = page.locator(`#my_ir .a-IRR-pagination button[aria-label*="${dir}"], #my_ir .a-IRR-button--pagination${dir === 'Next' ? 'Next' : 'Prev'}`);
  if (!(await b.count().catch(() => 0)) || await b.first().isDisabled().catch(() => true)) return false;
  await b.first().click(); await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(800); return true;
}
async function showRow(page, id) {
  if (await hasRow(page, id)) return true;
  for (let i = 0; i < 40 && await pageBtn(page, 'Previous'); i++);   // back to the first page
  for (let i = 0; i < 40; i++) { if (await hasRow(page, id)) return true; if (!(await pageBtn(page, 'Next'))) break; }
  return await hasRow(page, id);
}
async function readTimeline(page, requestId) {
  await showRow(page, requestId);
  if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER });
  return await page.evaluate((x) => window.SarwaPortalReader.timeline(x), String(requestId));
}
// Broker Attachments (page 170): the member's / broker's files, each with a download link carrying a stable file id (k1).
// Files not sent to Sarwa Chronic before are fetched inside the signed-in page and passed on as base64.
async function readAttachments(page, requestId) {
  const s = st(requestId); const out = [];
  const drawer = await openDrawer(page, requestId);
  await drawer.getByRole('button', { name: MAP.drawer.brokerAttachmentButton }).click();
  const f = await frameForPage(page, MAP.attachments.brokerPage);
  await f.locator('body').waitFor();
  for (const r of await f.locator('body').evaluate(IR_ROWS)) {
    if (!r._fileId) continue;
    const id = 'b-' + r._fileId, a = { id, file_name: r['File Name'] || ('file-' + r._fileId), source: 'Broker', uploaded_at: iso(r['Creation Date']) };
    if (!s.files.includes(id)) {
      const got = await f.evaluate(async (href) => { const res = await fetch(href, { credentials: 'include' }); const b = new Uint8Array(await res.arrayBuffer()); if (b.length > 20 * 1048576) return { size: b.length };
        let x = ''; for (let i = 0; i < b.length; i += 0x8000) x += String.fromCharCode(...b.subarray(i, i + 0x8000)); return { b64: btoa(x), type: res.headers.get('content-type') || '', size: b.length }; }, r._blob);
      if (got.b64 && got.size <= MAX_FILE) { a.content_base64 = got.b64; a.mime_type = got.type; }
      a.size = got.size;
    }
    out.push(a);
  }
  await closeDialogs(page); await pause(600, 1200);
  return out;
}

// Who wrote a timeline entry: proved on 38218 (21 Nov 2026) that "Creation User" is ALWAYS the requester's number, even
// on a reply saved by staff. Staff replies carry the portal's template text; the requester's own entries have no comment.
const STAFF_TEXT = /تحية طيبة من شركة ثروة|Greetings from Sarwa Life/i;
const tlId = (requestId, r) => 'tl-' + sha([requestId, r['Chronic Status Name'], norm(r['Chronic Comment']), norm(r['Extra Comment']), r['Creation User'], r['Creation Date']].join('|')).slice(0, 20);
function toRequest(row, tl, atts) {
  const id = row['Request Id']; const creator = row['Creation User'] || ''; const brokerMail = row['Broker Mail'] || '';
  const mine = new Set(st(id).mine);
  const timeline = tl.map((r) => {
    const tid = tlId(id, r);
    const actor = mine.has(tid) ? 'integration' : STAFF_TEXT.test(r['Chronic Comment'] || '') ? 'staff' : 'requester';
    // "Creation User" names the requester on every row, so it is passed on only for the requester's own entries
    return { id: tid, status_name: r['Chronic Status Name'], status_code: STATUS[r['Chronic Status Name']] ?? null, comment: r['Chronic Comment'] || '', extra_comment: r['Extra Comment'] || '', by: actor === 'requester' ? (r['Creation User'] || '') : (actor === 'integration' ? 'sarwa-chronic' : 'portal staff'), actor_type: actor, at: iso(r['Creation Date']) };
  });
  const dates = [iso(row['Creation Date']), ...timeline.map((t) => t.at), ...atts.map((a) => a.uploaded_at)].filter(Boolean).sort();
  return {
    request_id: id, individual_number: row._indiv, individual_name: row['Individual Name'], mobile: /^\d{8,15}$/.test(creator) ? creator : '', creation_user: creator,
    channel: row['Cr Type'], contract_no: row['Contract no'] || row['Contract No'] || '', policy_holder: row['Policy Holder'] || '', policy_holder_name: row['Policy Holder Name'] || '',
    broker: row['Broker'] || '', broker_mail: brokerMail, cc: [], status_name: row['Chronic Status Name'], status_code: STATUS[row['Chronic Status Name']] ?? 3,
    chronic_date: iso(row['Chronic Date']).slice(0, 10), assign_to: row['Assign To'] || '', creation_date: iso(row['Creation Date']), last_update: dates.pop() || '',
    timeline, attachments: atts,
  };
}

// ---------------- writing ----------------
// our text goes into the portal template's #comment# slot; the Approved template has none (a note goes above the closing line)
function compose(template, core) {
  if (!template) return core || '';
  if (template.includes('#comment#')) return template.replace('#comment#', core || '');
  if (!core) return template;
  const lines = template.split('\n'); lines.splice(lines.length - 1, 0, core, ''); return lines.join('\n');
}
const coreOf = (job) => norm(job.message) ? String(job.message).trim() : (job.missing || []).length ? job.missing.map((x) => '- ' + x).join('\n') : (job.reason || '');
function statusFor(job, currentCode) {
  const want = job.status_code != null ? String(job.status_code) : String(currentCode);   // Message keeps the current status
  return MAP.statusesTheFormAccepts.includes(want) ? want : '3';
}
// ---- the files of a reply (27 Dec 2026) ----
// Before: a file whose link had expired went up as an error page, a missing link was skipped, Save was pressed after a fixed wait whether the upload had
// ended or not, and nobody looked if the files arrived. Now every file is in hand (right size) before the form opens, Save waits for the end of the
// upload, and after the text is confirmed "Sarwa Attachments" of the request is read. A reply is never saved again because of its files.
// the names the client sees: as the agent sent them, no two alike (pure; tested)
function fileNames(job) {
  const used = new Set();
  return (job.files || []).map((x, i) => {
    let n = String(x.name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'file-' + (i + 1); if (n.length > 120) n = n.slice(0, 100) + n.slice(-20);
    const dot = n.lastIndexOf('.') > 0 ? n.lastIndexOf('.') : n.length; let k = n; for (let c = 2; used.has(k.toLowerCase()); c++) k = n.slice(0, dot) + ' (' + c + ')' + n.slice(dot);
    used.add(k.toLowerCase()); return k;
  });
}
async function takeFiles(job) {
  const out = [], names = fileNames(job);
  for (const [i, x] of (job.files || []).entries()) {
    let buf = null, type = '', why = x.url ? '' : job.files_error ? 'no answer from the storage' : 'it is not in the storage';
    for (let k = 0; x.url && k < 3 && !buf; k++) {
      if (k) await new Promise((r) => setTimeout(r, 2000 * k)); alive();
      try { const r = await fetch(x.url, { signal: AbortSignal.timeout(120000) }); const b = Buffer.from(await r.arrayBuffer());
        if (!r.ok) why = 'HTTP ' + r.status; else if (!b.length) why = 'it is empty'; else if (x.size && b.length !== +x.size) why = `${b.length} of ${x.size} bytes came`; else { buf = b; type = (r.headers.get('content-type') || '').split(';')[0]; } }
      catch (e) { why = 'no answer from the storage'; }
    }
    if (!buf) throw new Error(`Nothing was sent: the file "${names[i]}" could not be read (${why})`);
    out.push({ name: names[i], mimeType: type || 'application/octet-stream', buffer: buf });
  }
  return out;
}
async function putFiles(page, f, files) {
  const input = f.locator(F.fileInput).first(); if (!(await input.count())) throw new Error('Nothing was sent: the box for files was not found on the portal form');
  const open = new Set(), t0 = Date.now(); let bad = '', last = Date.now();
  const mine = (r) => r.method() !== 'GET' && r.url().startsWith(PORTAL), on = (r) => { if (mine(r)) { open.add(r); last = Date.now(); } };
  const end = async (r) => { if (!open.has(r)) return; const a = await r.response().catch(() => null); if (a && a.status() >= 400) bad = 'HTTP ' + a.status(); open.delete(r); last = Date.now(); };
  const no = (r) => { if (open.delete(r)) { bad = (r.failure() || {}).errorText || 'the upload was cut'; last = Date.now(); } };
  page.on('request', on); page.on('requestfinished', end); page.on('requestfailed', no);
  try {
    await input.setInputFiles(files);
    while (Date.now() - t0 < 5 * 60000) {
      await page.waitForTimeout(400); alive();
      const dz = await f.evaluate(() => ({ busy: document.querySelectorAll('.dz-processing:not(.dz-complete)').length, err: [...document.querySelectorAll('.dz-preview.dz-error')].map((x) => ((x.querySelector('.dz-error-message') || x).textContent || '').replace(/\s+/g, ' ').trim()).join('; ') })).catch(() => ({ busy: 0, err: '' }));
      if (bad || dz.err) throw new Error('Nothing was sent: the portal did not take the files (' + String(dz.err || bad).slice(0, 150) + ')');
      if (!open.size && !dz.busy && Date.now() - last > 1500 && Date.now() - t0 > 1500 + 500 * files.length) return;
    }
    throw new Error('Nothing was sent: the upload of the files to the portal did not end in 5 minutes');
  } finally { page.off('request', on); page.off('requestfinished', end); page.off('requestfailed', no); }
}
// which files of this reply are on the request now and were not there before the Save (pure; tested). A name the portal wrote differently still counts as one file
function filesMissing(names, before, now) {
  const key = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s_()-]+/g, ''), fresh = now.filter((x) => !before.includes(x.id)), left = fresh.map((x) => key(x.name)); let miss = [];
  for (const n of names) { const i = left.indexOf(key(n)); if (i >= 0) left.splice(i, 1); else miss.push(n); }
  return miss.slice(0, Math.max(0, names.length - fresh.length));
}
const sarwaNow = async (page, url, id) => { if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER }); return await page.evaluate(([u, x]) => window.SarwaPortalReader.sarwaList(u, x), [url, String(id)]); };
const drawerOf = async (page, id) => { if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER }); return await page.evaluate((x) => window.SarwaPortalReader.drawerUrl(x), String(id)); };
async function filesThere(page, job, url, before) {
  const names = fileNames(job); if (!names.length) return undefined;
  if (!url || !Array.isArray(before)) return { checked: false, error: 'the list before the reply is not known' };
  let miss = names, err = '', seen = false;
  for (let i = 0; i < 6; i++) {
    if (i) await page.waitForTimeout(2500); alive();
    try { miss = filesMissing(names, before, await sarwaNow(page, url, job.request_id)); seen = true; err = ''; if (!miss.length) break; } catch (e) { err = String(e.message || e).slice(0, 150); }
  }
  const at = names.map((n, i) => [n, (job.files[i] || {}).name || n]), back = miss.map((n) => (at.find((x) => x[0] === n) || [n, n])[1]);   // the names as the ticket knows them
  if (seen && miss.length) log('FILES MISSING on the portal', job.id, job.request_id, miss.length + ' of ' + names.length);
  return seen ? { checked: true, expected: names.length, missing: back } : { checked: false, error: err || 'Sarwa Attachments did not open' };
}
// fill the Reply form; returns the exact text and files. Saves only when `save` is true, otherwise Cancel.
async function fillReply(page, job, currentCode, save, beforeSave = () => { }) {
  const files = await takeFiles(job);   // all of them in hand before anything is opened
  const drawer = await openDrawer(page, job.request_id);
  await drawer.getByRole('button', { name: MAP.drawer.replyButton }).click();
  const f = await frameForPage(page, F.page);
  if (!(await f.waitForSelector('#' + F.requestIdItem, { state: 'attached', timeout: 15000 }).then(() => true, () => false))) throw new NotOpened(`portal page ${F.page} did not open completely`);
  if (await f.$eval('#' + F.requestIdItem, (e) => e.value) !== String(job.request_id)) throw new Error('Reply form opened for another request - stopped');
  const lang = job.lang === 'EN' ? 'EN' : 'AR', status = statusFor(job, currentCode);
  await f.evaluate(([it, v]) => apex.item(it).setValue(v), [F.language, lang]); await page.waitForTimeout(1500);
  await f.evaluate(([it, v]) => apex.item(it).setValue(v), [F.status, status]);
  let template = '';
  for (let i = 0; i < 25; i++) { await page.waitForTimeout(400); template = await f.$eval('#' + F.comment, (e) => e.value); if (template) break; }   // the portal writes its template
  const text = compose(template, coreOf(job));
  await f.evaluate(([it, v]) => apex.item(it).setValue(v), [F.comment, text]);
  if (files.length) { try { await putFiles(page, f, files); } catch (e) { await f.getByRole('button', { name: F.cancelButton }).click({ timeout: 3000 }).catch(() => { }); await closeDialogs(page); throw e; } }
  if (!save) { await f.getByRole('button', { name: F.cancelButton }).click(); await closeDialogs(page); return { status, lang, text, files: (job.files || []).map((x) => x.name), template }; }
  // Save exactly as the page's own Save button does (validated APEX submit). A plain click on the button did not always
  // fire on page 168 (seen on 38218), so the submit is called directly; the confirmation still comes from the Timeline.
  beforeSave();   // from here on the reply may be on the portal, whatever happens next
  const submitted = await f.evaluate(() => { const a = (window).apex; if (!a || !a.submit) return false; a.submit({ request: 'SAVE', validate: true }); return true; });
  if (!submitted) await f.getByRole('button', { name: F.saveButton }).click();
  // saved when the Reply form closes (instead of a fixed 3-5 s wait); a validation error keeps it open
  let closed = false; const turns = 40 + (files.length ? Math.min(360, 20 * files.length + Math.round(files.reduce((s, x) => s + x.buffer.length, 0) / 131072)) : 0);   // files may travel with the Save: more time, never a second Save
  for (let i = 0; i < turns; i++) {
    await page.waitForTimeout(500); alive();
    const open = page.frames().some((fr) => { try { return fr.url().includes('chronis-status') || fr.url().includes('p168'); } catch { return false; } });
    if (!open) { closed = true; break; }
    const err = await f.locator('.t-Alert--danger, .a-Notification--error, .apex-page-error').first().textContent({ timeout: 200 }).catch(() => '');
    if (norm(err) && UNSURE.test(err)) break;   // the answer was lost, not the reply: it may be saved
    if (norm(err)) { forgetSave(job); throw new Error('the portal refused the reply: ' + norm(err).slice(0, 200)); }   // the portal says so itself: nothing was saved
  }
  return { status, lang, closed, text, files: (job.files || []).map((x) => x.name), template };
}
function matchOurs(r, job, statusName, core) {
  if (STATUS[r['Chronic Status Name']] !== STATUS[statusName] && r['Chronic Status Name'] !== statusName) return false;
  return core ? norm(r['Chronic Comment']).includes(norm(core).slice(0, 40)) : true;
}
// ---- one reply = one save (27 Dec 2026) ----
// A Timeline line has no id and no time of its own: its date is the date of the REQUEST. A reply with the same text and status as an earlier one therefore looks
// like the same line; the bridge did not count it, reported "saved, but the Timeline did not show it" and saved it again on every try (CHR-003892, CHR-003743,
// CHR-001908 and 10 more). Now the matching lines are COUNTED: how many there were is written to state.json right before the save, and one more = it arrived.
// A reply that was saved and is not seen is only looked for again; it is saved a second time only after a person pressed Try again (job.asked_at).
const UNSURE = /ajax|server error|network|time ?d? ?out|failed to fetch|unavailable|HTTP ?5\d\d/i;   // words of a lost connection, not of a refusal
function noteSave(job, n, status, core, had) { (state._saves ||= {})[job.id] = { rid: String(job.request_id), n, status, ...(Array.isArray(had) ? { had } : {}), core: norm(core).slice(0, 40), asked: job.asked_at || '', at: Date.now() }; for (const [k, v] of Object.entries(state._saves)) if (Date.now() - v.at > 60 * 86400000) delete state._saves[k]; saveState(); }
function forgetSave(job) { if (state._saves && state._saves[job.id]) { delete state._saves[job.id]; saveState(); } }
function savedHow(job, closed) { const m = (state._saves || {})[job.id]; if (m) { m.closed = closed; saveState(); } }   // for the words the team reads
// one line proves one reply: the line that confirmed this reply is not counted again for another saved reply it would also match
function lineTaken(job, text) { const s = state._saves || {}, m = s[job.id]; if (!m || m.done) return; m.done = true; for (const [k, v] of Object.entries(s)) if (k !== job.id && v.rid === m.rid && v.status === m.status && norm(text).includes(v.core) && v.n <= m.n) v.n++; }   // v.n > m.n: that reply had already counted this line
// what an earlier save of this reply means now: 'sent' = its line is there, 'wait' = look again later, never save, 'go' = it may be saved (pure; tested)
// no note, but the server knows it was saved and not seen (the program before 27 Dec 2026; a lost state.json): more matching lines than confirmed replies
// (extra) = it arrived; else a person decides
const afterSave = (mark, n, asked, unseen, extra) => !mark ? (!unseen ? 'go' : extra ? 'sent' : asked ? 'go' : 'wait') : n > mark.n ? 'sent' : (asked || '') === (mark.asked || '') ? 'wait' : 'go';
const oldExtra = (ids, mine) => ids.length > new Set(ids.filter((x) => mine.includes(x))).size;
const NOT_SEEN = (closed) => `${closed === false ? 'the Reply form stayed open after Save' : 'saved on the portal'}, but the Request Timeline does not show this reply. It is not saved again by itself, so it cannot go twice. Look at the request on the portal: if the reply is there, press Mark as resolved; if it is not, press Try again.`;
// nothing was saved and the reply is not the reason: the sign-in has to wait, or the portal / network did not answer -> back in line without using one of its 3 tries (pure; tested)
const notItsFault = (e) => /sign-in attempts in the last hour|sign-in did not complete|login page not recognised|session ended|did not load|did not answer|Timeout \d+ ?ms exceeded|net::ERR_|Failed to fetch|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|signal timed out|aborted due to timeout|no answer from the storage|could not be read \(HTTP 5\d\d\)/i.test(e);
const portalAnswers = () => fetch(LOGIN, { redirect: 'manual', signal: AbortSignal.timeout(10000) }).then((r) => r.status < 500, () => false);   // no sign-in, one plain GET
// wait for the report's result itself (rows, or the portal's "no data found") - not for a spinner class
async function waitReport(page, secs = 90) {
  for (let i = 0; i < secs; i++) {
    await page.waitForTimeout(1000);
    const s8 = await page.evaluate(() => ({ busy: !!document.querySelector('.u-Processing, .u-Processing-spinner, .a-IRR-loading, .apex_wait_overlay'), rows: document.querySelectorAll('#my_ir .a-IRR-table td[headers]').length, none: !!document.querySelector('#my_ir .a-IRR-noDataMsg, #my_ir .nodatafound') })).catch(() => ({ busy: true }));
    if (!s8.busy && (s8.rows || s8.none)) return true;
  }
  return false;
}
async function cardOf(id) {   // member card number from Sarwa Chronic (function portal-info, bridge token)
  const r = await fetch(SB + '/functions/v1/portal-info', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ request_ids: [String(id)] }), signal: AbortSignal.timeout(30000) }).catch(() => null);
  if (!r || !r.ok) throw new Error('Sarwa Chronic did not answer (the member card of the request)');   // not the same as "no card": the request would look like it is not on the portal
  return ((await r.json().catch(() => ({}))).members || {})[String(id)] || '';
}
// the request on the Pending list, or - when it already left it (a final decision moves it off) - with the card filter
async function findAnywhere(page, id, card) {
  await openChronicAttach(page); await resetReport(page);
  let row = (await readReport(page)).find((r) => r['Request Id'] === String(id));
  if (row || !card) return row || null;
  await page.evaluate((c) => { apex.item('P165_INDIVIDUAL_NUM').setValue(c); apex.item('P165_STATUS').setValue(''); }, String(card));
  await page.locator('#B500203752390221333').click();
  if (!(await waitReport(page))) throw new Error('the search on the portal did not load');
  row = (await readReport(page)).find((r) => r['Request Id'] === String(id));
  return row || null;
}
async function submitReply(page, job) {
  const id = String(job.request_id); const T = { start: Date.now() }; const step = (k) => { T[k] = Date.now(); };
  try {
    let row = await findAnywhere(page, id, '');
    let card = row ? (row['Individual Number'] || row._indiv || '') : await cardOf(id);
    if (!row) row = await findAnywhere(page, id, card);
    step('found');
    if (!row && (state._saves || {})[job.id]) return { result: 'retry', error: NOT_SEEN(state._saves[job.id].closed) };
    if (!row) return { result: 'conflict', error: 'the request was not found on the portal (Chronic Attach, all statuses)' };
    card = card || row['Individual Number'] || row._indiv || '';
    const curCode = STATUS[row['Chronic Status Name']] ?? 3; const core = coreOf(job);
    const targetName = Object.keys(STATUS).find((k) => STATUS[k] === +statusFor(job, curCode) && !k.includes(' ')) || row['Chronic Status Name'];
    if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER });
    if (!(await showRow(page, id))) throw new Error('request ' + id + ' not on any page of the report');   // its links exist only on its page
    if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER });
    const tlUrl = await page.evaluate((x) => window.SarwaPortalReader.timelineUrl(x), id);   // kept: confirm with one GET
    const before = await page.evaluate((u) => window.SarwaPortalReader.timelineAt(u), tlUrl);
    step('timeline');
    if (!before.length) throw new Error('the Request Timeline did not load');   // a request always has its first line: without a real count nothing is noted, saved or confirmed
    // an earlier attempt of THIS job already went through (retry, or the request is already in the target final status)
    const mark = (state._saves || {})[job.id], ours = (lines, name) => lines.filter((r) => matchOurs(r, job, name, core));
    // the line of this reply among the matching ones: one the bridge has not confirmed yet, or (same text as an earlier reply) any of them
    const pick = (lines) => lines.find((r) => !st(id).mine.includes(tlId(id, r))) || lines[0];
    const seen = ours(before, mark ? mark.status : targetName), next = afterSave(mark, seen.length, job.asked_at, job.saved_unseen, oldExtra(seen.map((r) => tlId(id, r)), st(id).mine));
    const nFiles = (job.files || []).length, dUrl = nFiles ? await drawerOf(page, id).catch(() => '') : '';
    if (next === 'sent') return confirmed(job, pick(seen), row, undefined, await filesThere(page, job, dUrl, mark && mark.had));
    if (next === 'wait') return { result: 'retry', error: NOT_SEEN(mark && mark.closed) };
    if (FINAL.has(curCode) && job.decision !== 'Message') return { result: 'conflict', error: `the request is already ${row['Chronic Status Name']} on the portal` };
    if (job.portal_status_now && row['Chronic Status Name'] !== job.portal_status_now && FINAL.has(curCode)) return { result: 'conflict', error: `status changed on the portal to ${row['Chronic Status Name']}` };
    const had = ours(before, targetName).length, arrived = (lines) => { const now = ours(lines, targetName); return now.length > had ? pick(now) : null; };
    const was = dUrl ? await sarwaNow(page, dUrl, id).then((l) => l.map((x) => x.id), () => null) : null;   // our files on the request before this reply
    const sent = await fillReply(page, job, curCode, true, () => noteSave(job, had, targetName, core, was));
    step('saved');
    // confirm: the same Timeline address, fetched again (1 GET, no report refresh) - quick retries, then one slow check
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(i < 3 ? 1500 : 3000); alive();
      const after = await page.evaluate((u) => window.SarwaPortalReader ? window.SarwaPortalReader.timelineAt(u) : null, tlUrl).catch(() => null);
      if (!after) { await page.addScriptTag({ path: READER }).catch(() => { }); continue; }
      const hit = arrived(after);
      if (hit) { step('confirmed'); timing(job, T); return confirmed(job, hit, row, sent, await filesThere(page, job, dUrl, was)); }
    }
    const row2 = await findAnywhere(page, id, card);
    if (row2) { const hit = arrived(await readTimeline(page, id)); if (hit) { step('confirmed'); timing(job, T); return confirmed(job, hit, row2, sent, await filesThere(page, job, dUrl, was)); } }
    timing(job, T); savedHow(job, sent.closed);
    return { result: 'retry', error: NOT_SEEN(sent.closed) };
  } finally {
    await resetReport(page).catch(() => { });
  }
}
// one line per reply with the time of each stage (seconds): find on the portal, read Timeline, fill + save, confirm
function timing(job, T) {
  const s = (a, b) => (T[a] && T[b] ? ((T[b] - T[a]) / 1000).toFixed(1) : '-');
  log('timing', job.id, JSON.stringify({ find: s('start', 'found'), timeline: s('found', 'timeline'), fill_save: s('timeline', 'saved'), confirm: s('saved', 'confirmed'), total: ((Date.now() - T.start) / 1000).toFixed(1), queued_s: job.queued_s ?? null }));
}
function confirmed(job, entry, row, sent, files) {
  const tid = tlId(job.request_id, entry); const s = st(job.request_id);
  if (!s.mine.includes(tid)) s.mine.push(tid); lineTaken(job, entry['Chronic Comment']); saveState();   // the note stays until the server has the result (reportResult)
  const sName = entry['Chronic Status Name'] || row['Chronic Status Name'];
  return { result: 'sent', portal: { status_code: STATUS[sName] ?? null, status_name: sName, timeline_id: tid, last_update: iso(entry['Creation Date']) || new Date().toISOString(),
    delivered: row['Broker Mail'] ? { channel: 'email', to: row['Broker Mail'] } : { channel: 'whatsapp', to: row['Creation User'] }, text: sent ? sent.text.slice(0, 2000) : undefined, ...(files ? { files } : {}) } };
}
// Portal history row (every status) - same shape as the one-time import of 21 Nov 2026
const ddmmyyyy = (s) => { const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };
const histRow = (r, statusName) => ({ request_id: r['Request Id'], individual_number: r['Individual Number'] || r._indiv || '', individual_name: r['Individual Name'] || '',
  policy_holder: r['Policy Holder Name'] || r['Policy Holder'] || '', contract_no: r['Contract No'] || r['Contract no'] || '', channel: r['Cr Type'] || '', creation_user: r['Creation User'] || '',
  broker: r['Broker'] || '', broker_mail: r['Broker Mail'] || '', status_name: statusName || r['Chronic Status Name'] || '', status_code: STATUS[statusName || r['Chronic Status Name']] ?? null,
  chronic_date: ddmmyyyy(r['Chronic Date']), creation_date: iso(r['Creation Date']) || null, assign_to: r['Assign To'] || '' });
// two gates: this PC (DRY_RUN / LIVE_WRITE_ALLOW, '*' = every request the server allows) AND the server (Settings > Portal:
// dry run off + live list / live for all - bridge_jobs hands out nothing else)
const canWrite = (job) => DRY ? 'DRY_RUN is on' : !(ALLOW.has('*') || ALLOW.has(String(job.request_id))) ? `request ${job.request_id} is not in LIVE_WRITE_ALLOW` : '';

// the files Sarwa Chronic has now; one it says it still needs is downloaded again on the next full pass (pure; tested)
const keepFiles = (s, atts, res) => { s.files = [...new Set([...s.files, ...(atts || []).filter((a) => a.content_base64 || a.staged).map((a) => a.id)])].filter((x) => !((res && res.need) || []).includes(x)); };
// ---------------- one cycle ----------------
// which requests that are not on the list are looked at now (~15 s each): 2 whose time has come, and always one more place for a request closed until the
// papers come (every 6 hours, the one not seen for longest first). Pure (tested)
function lookNow(away, papers, look, miss, now) {
  const num = (L) => (L || []).map(String).filter((x) => /^\d+$/.test(x)), due = (x, h) => now - (look[x] || 0) >= h * 3600000;
  const A = num(away).filter((x) => due(x, (miss[x] || 0) >= 2 ? 6 : 0.5)).slice(0, 2);   // not found twice -> only every 6 h
  const P = num(papers).filter((x) => !A.includes(x) && due(x, 6)).sort((a, b) => (look[a] || 0) - (look[b] || 0)).slice(0, 1);
  return [...A, ...P];
}
async function cycle(page, full) {
  const t0 = Date.now();
  await openChronicAttach(page);
  await resetReport(page);   // no search / filter left over (an empty report has no column headers)
  const heads = await page.$$eval('#my_ir .a-IRR-header', (h) => h.map((x) => x.textContent.trim())); let none = false;
  if (!heads.length && await page.locator('#my_ir .a-IRR-noDataMsg, #my_ir .nodatafound').count().catch(() => 0)) none = true;
  if (none) log('no Pending requests on the portal');   // (27 Dec 2026) an empty list ended the pass here: Info Desk, the late checks and the lookups were then never read
  const missing = none ? [] : EXPECTED_HEADERS.filter((h) => !heads.includes(h));
  if (missing.length) { await call('bridge_health', { ok: false, loggedIn: true, pageOk: false, error: 'report columns changed: missing ' + missing.join(', '), pc: env.COMPUTERNAME || '' }); return; }
  // IN: timeline every cycle; attachments when the request is new or its timeline changed (or on the hourly full pass)
  let rows = none ? [] : await readReport(page); let shown = none ? 0 : await reportCount(page);
  // never trust one read: the portal's own total must equal the rows read (all pages); otherwise read again, then alert
  if (shown != null && shown !== rows.length) {
    log('count check: portal shows', shown, 'but', rows.length, 'rows were read - reading again');
    await resetReport(page); rows = await readReport(page); shown = await reportCount(page);
    if (shown != null && shown !== rows.length) await call('bridge_health', { ok: false, loggedIn: true, pageOk: true, error: `portal list shows ${shown} Pending requests but ${rows.length} were read`, pc: env.COMPUTERNAME || '' }).catch(() => { });
  }
  // the portal's own status counters (cards above the report, e.g. "Pending Wp") - shown next to our count in Settings > Portal
  const portalCards = await page.evaluate(() => { const L = document.body.innerText.split('\n').map((s) => s.trim()).filter(Boolean); const o = {}; for (let i = 0; i < L.length - 1; i++) if (/^(Pending|Approved|Rejected|Reopened|Partially)/i.test(L[i]) && L[i].length < 40 && /^\d{1,6}$/.test(L[i + 1])) o[L[i]] = +L[i + 1]; return o; }).catch(() => ({}));
  const requests = [];
  // read every request with the in-page reader (plain GETs of the signed dialog URLs - no clicks, nothing submitted):
  // timeline + Broker and Sarwa attachments; files already sent are listed but not downloaded again
  await page.addScriptTag({ path: READER });
  // new requests first (they must reach Sarwa Chronic fast); a known request is re-read in full only when its timeline
  // changed, or on the full pass (files added without a timeline entry are caught there)
  const fpOf = (list) => sha(JSON.stringify(list.map((e) => [e.status, norm(e.comment), norm(e.extra)])));
  const order = [...rows].sort((a, b) => (state[a['Request Id']] ? 1 : 0) - (state[b['Request Id']] ? 1 : 0));
  let skipped = 0, lastOut = Date.now();
  for (const row of order) {
    if (Date.now() - lastOut > OUT_POLL_MS) {   // a reply pressed meanwhile goes first, then reading continues
      lastOut = Date.now();
      if (await outboundNow(page)) { await openChronicAttach(page); await page.addScriptTag({ path: READER }); }
    }
    const id = row['Request Id']; const known = !!state[id] && !!state[id].tlq; const s = st(id); alive();
    // one request that cannot be read is logged and read again next cycle - it never stops the others (or the reconcile)
    try {
      if (!(await showRow(page, id))) throw new Error('not found on any page of the report');
      if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER });
      if (known && !full) {
        const raw = await page.evaluate((x) => window.SarwaPortalReader.timeline(x), id);
        if (fpOf(raw.map((e) => ({ status: e['Chronic Status Name'], comment: e['Chronic Comment'], extra: e['Extra Comment'] }))) === s.tlq) { skipped++; await pause(200, 500); continue; }
      }
      const r = await page.evaluate(({ id, skip, mine }) => window.SarwaPortalReader.readRequest(id, { skip, mine }), { id, skip: s.files, mine: s.mine });
      const fp = fpOf(r.req.timeline.map((t) => ({ status: t.status_name, comment: t.comment, extra: t.extra_comment })));
      // send each request on its own: a new one is a ticket within seconds, not after the whole list
      await stageBig('portal', r.req.request_id, r.req.attachments); const res = await call('bridge_ingest', { requests: [r.req] });
      if (!(res.errors || []).length) { s.tlq = fp; keepFiles(s, r.req.attachments, res); saveState(); }
      requests.push({ id, created: res.created || 0, updated: res.updated || 0, same: res.same || 0, error: (res.errors || [])[0] || '' });
      if (res.created) log('NEW ticket for request', id);
    } catch (e) {
      if (e instanceof Blocked || /session ended|Sarwa Chronic not reachable/.test(String(e.message))) throw e;
      requests.push({ id, created: 0, updated: 0, same: 0, error: String(e.message || e).slice(0, 160) }); log('read failed', id, String(e.message || e).slice(0, 160), '- read again next cycle');
    }
    await pause(400, 900);
  }
  // self-heal (25 Nov 2026): after a portal form failed to open, every request link was refused ('checksum') until the bridge
  // restarted. 2+ refused links in a cycle = reload the portal page; 2 such cycles in a row = restart the bridge (fresh page).
  const refusedNow = requests.filter((x) => /checksum|refused the page|did not open/i.test(x.error || '')).length;
  if (refusedNow >= 2) {
    state._refusedStreak = (state._refusedStreak || 0) + 1; saveState();
    if (state._refusedStreak >= 2) { state._refusedStreak = 0; saveState(); log('portal links refused again after a reload - restarting the bridge for a fresh page'); process.exit(6); }
    log('portal links refused (' + refusedNow + ') - reloading the portal page'); await closeDialogs(page).catch(() => { }); await openChronicAttach(page, { reload: true }).catch(() => { });
  } else if (state._refusedStreak) { state._refusedStreak = 0; saveState(); }
  log('ingest', JSON.stringify({ seen: rows.length, read: requests.length, unchanged: skipped, created: requests.reduce((a, x) => a + x.created, 0), updated: requests.reduce((a, x) => a + x.updated, 0), errors: requests.filter((x) => x.error).map((x) => x.id + ': ' + x.error) }));
  for (let i = 0; i < rows.length; i += 1000) await call('bridge_history', { rows: rows.slice(i, i + 1000).map((r) => histRow(r)) }).catch((e) => log('history:', e.message));
  const rec = await call('bridge_reconcile', { open_request_ids: rows.filter((r) => !FINAL.has(STATUS[r['Chronic Status Name']])).map((r) => r['Request Id']), portal_shown: shown, rows_read: rows.length, cards: portalCards, ingest_errors: requests.filter((x) => x.error).map((x) => x.id + ': ' + x.error).slice(0, 20) });
  log('reconcile', JSON.stringify({ shown_on_report: shown, read: rows.length, missing: rec.missing_tickets, closed_elsewhere: rec.closed_on_portal_still_open_here }));
  log('cycle', full ? 'full' : 'changed', `${((Date.now() - t0) / 1000).toFixed(0)} s`);
  await outboundNow(page);
  await lateConfirm(page).catch((e) => { log('late check failed', String(e.message || e).slice(0, 200)); if (e instanceof Blocked) throw e; });
  // requests that left the list (decided / changed directly on the portal): look each one up and send its current state
  // in - the server marks the ticket "Changed on the portal" and never overwrites. At most 5 per cycle, each every 30 min.
  state._lookup ||= {};
  state._miss ||= {}; const gone = lookNow(rec.closed_on_portal_still_open_here, rec.waiting_for_papers, state._lookup, state._miss, Date.now());
  let cards = {};
  if (gone.length) {
    const r = await fetch(SB + '/functions/v1/portal-info', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ request_ids: gone }) }).catch(() => null);
    cards = (r && r.ok ? (await r.json().catch(() => ({}))).members : null) || {};
  }
  for (const id of gone) {
    state._lookup[id] = Date.now(); saveState();
    try { const out = await lookupRequest(page, id, cards[id]); state._miss[id] = /^not found/.test(out) ? (state._miss[id] || 0) + 1 : 0; saveState(); log('changed on the portal?', id, out.slice(0, 120)); }
    catch (e) { log('lookup failed', id, String(e.message || e).slice(0, 200)); if (e instanceof Blocked) throw e; }
  }
  await mccCycle(page).catch((e) => { log('info desk read failed:', String(e.message || e).slice(0, 200)); if (e instanceof Blocked) throw e; });   // Call Center requests (Info Desk)
  await call('bridge_health', { ok: true, loggedIn: true, pageOk: true, pc: env.COMPUTERNAME || '' });
}
// find one request with the portal's card filter (Individual Number) over ALL statuses - a member has only a few requests,
// so the report answers in seconds (a text search over all ~18,000 requests never finished). The card number comes from
// Sarwa Chronic (function portal-info, bridge token). Status Filter / card filter are always put back afterwards.
async function lookupRequest(page, id, card) {
  if (!card) return 'not found on the portal (no card number known for this request)';
  await openChronicAttach(page);
  const waitResult = async () => {
    for (let i = 0; i < 90; i++) {
      await page.waitForTimeout(1000);
      const s8 = await page.evaluate(() => ({ busy: !!document.querySelector('.u-Processing, .u-Processing-spinner, .a-IRR-loading, .apex_wait_overlay'), rows: document.querySelectorAll('#my_ir .a-IRR-table td[headers]').length, none: !!document.querySelector('#my_ir .a-IRR-noDataMsg, #my_ir .nodatafound') })).catch(() => ({ busy: true }));
      if (!s8.busy && (s8.rows || s8.none)) return true;
    }
    return false;
  };
  try {
    await resetReport(page);
    await page.evaluate((c) => { apex.item('P165_INDIVIDUAL_NUM').setValue(c); apex.item('P165_STATUS').setValue(''); }, String(card));
    await page.locator('#B500203752390221333').click();
    await waitResult();
    await page.addScriptTag({ path: READER });
    const found = await page.evaluate((x) => window.SarwaPortalReader.reportRows().some((r) => r['Request Id'] === String(x)), id);
    if (!found) await page.screenshot({ path: join(DATA, 'previews', `lookup-${id}.png`), fullPage: true }).catch(() => { });   // evidence for the admin
    if (!found) return 'not found on the portal ' + JSON.stringify(await page.evaluate((x) => ({ otherReports: [...document.querySelectorAll('.a-IRR, .t-Report, .a-GV')].map((r) => { const reg = r.closest('[id^="R"], [id$="_ir"]') || r; const tab = reg.closest('.t-TabsRegion-items > div, [role=tabpanel]'); return { id: (reg.id || '').slice(0, 40), tab: tab ? (document.querySelector('[aria-controls="' + tab.id + '"]') || {}).textContent?.trim() : '', rows: r.querySelectorAll('tr').length, hasId: r.textContent.includes(x) }; }).slice(0, 8), tabLinks: [...document.querySelectorAll('.t-Tabs a, [role=tab]')].map((a) => a.textContent.trim() + '>' + (a.getAttribute('aria-controls') || a.getAttribute('href') || '').slice(0, 40)).slice(0, 6), status: apex.item('P165_STATUS').getValue(), search: !!document.querySelector('#my_ir_search_field'), filters: [...document.querySelectorAll('#my_ir .a-IRR-controls-item')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()).slice(0, 3), pag: (document.querySelector('#my_ir .a-IRR-pagination') || {}).textContent?.replace(/\s+/g, ' ').trim(), rows: window.SarwaPortalReader.reportRows().length, tabs: [...document.querySelectorAll('a,button')].map((e) => e.textContent.trim()).filter((t) => /^Chronic Attach/.test(t)).slice(0, 4) }), String(id)).catch((e) => ({ err: String(e) })));
    const s = st(id);
    const r = await page.evaluate(({ id, skip, mine }) => window.SarwaPortalReader.readRequest(id, { skip, mine }), { id, skip: s.files, mine: s.mine });
    await stageBig('portal', r.req.request_id, r.req.attachments); const res = await call('bridge_ingest', { requests: [r.req] });
    if (!(res.errors || []).length) { keepFiles(s, r.req.attachments, res); saveState(); }
    const q = r.req;   // full row for the history (every column, so nothing is blanked by the upsert)
    await call('bridge_history', { rows: [{ request_id: q.request_id, individual_number: q.individual_number, individual_name: q.individual_name, policy_holder: q.policy_holder_name || q.policy_holder, contract_no: q.contract_no, channel: q.channel, creation_user: q.creation_user, broker: q.broker, broker_mail: q.broker_mail, status_name: q.status_name, status_code: q.status_code, chronic_date: q.chronic_date || null, creation_date: q.creation_date || null, assign_to: q.assign_to }] }).catch(() => { });
    return 'now ' + r.req.status_name + ((res.errors || []).length ? ' - error ' + res.errors[0] : res.updated ? ' - ticket updated' : ' - no change');
  } finally {
    await resetReport(page).catch(() => { });
  }
}
// the report back to its normal view: every search / filter removed, Status Filter = Pending
async function resetReport(page) {
  for (let i = 0; i < 6; i++) {
    const n = await page.evaluate(() => { const b = [...document.querySelectorAll('#my_ir button, #my_ir a')].filter((x) => /Remove Filter/i.test(x.getAttribute('title') || x.getAttribute('aria-label') || '')); if (b[0]) b[0].click(); return b.length; }).catch(() => 0);
    if (!n) break;
    await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(1500);
  }
  await page.fill('#my_ir_search_field', '').catch(() => { });
  const cur = await page.evaluate(() => [apex.item('P165_STATUS').getValue(), apex.item('P165_INDIVIDUAL_NUM').getValue()]).catch(() => ['3', '']);
  if (cur[0] !== '3' || cur[1]) {
    await page.evaluate(() => { apex.item('P165_INDIVIDUAL_NUM').setValue(''); apex.item('P165_STATUS').setValue('3'); }).catch(() => { });
    await page.locator('#B500203752390221333').click().catch(() => { });
    await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(2500);
  }
  // every Pending request on ONE page (25 Nov 2026: rows per page was back to 20; the requests on page 2 got "portal refused
  // the page (checksum)" for their Timeline / Actions links, every cycle - and replies to them failed)
  const rpp = await page.evaluate(() => { try { return $('#my_ir_ir').interactiveReport('instance').options.currentRowsPerPage; } catch { return null; } }).catch(() => null);
  if (rpp && rpp < 100) {
    await page.evaluate(() => { const o = $('#my_ir_ir').interactiveReport('instance'); o.options.currentRowsPerPage = 100; o._search('SEARCH'); }).catch(() => { });
    await waitReport(page, 30); log('report rows per page', rpp, '-> 100 (every Pending request on one page)');
  }
}

// ---------------- status sync for replies that timed out (read only) ----------------
// A reply failed by the 15-minute timeout may still have reached the portal (saved, then the connection dropped). For up to
// 48 h the bridge looks for it in the request's Timeline every 15 min: found -> reported as sent (once, nothing is resent).
async function lateConfirm(page) {
  const jobs = (await call('bridge_unconfirmed', { limit: 10 })).jobs || [];
  state._late ||= {}; let checked = 0;
  for (const job of jobs) {
    if (job.kind === 'mcc' || checked >= 2 || Date.now() - (state._late[job.id] || 0) < 15 * 60000) continue;
    state._late[job.id] = Date.now(); saveState(); checked++;
    const id = String(job.request_id);
    const row = await findAnywhere(page, id, await cardOf(id));
    if (!row) { log('late check', job.id, id, 'request not found on the portal'); continue; }
    const tl = await readTimeline(page, id); const core = coreOf(job);
    const targetName = Object.keys(STATUS).find((k) => STATUS[k] === +statusFor(job, STATUS[row['Chronic Status Name']] ?? 3) && !k.includes(' ')) || row['Chronic Status Name'];
    const mark = (state._saves || {})[job.id], seen = tl.filter((r) => matchOurs(r, job, mark ? mark.status : targetName, core));   // no note and never "saved, not seen" = it was never saved: no line can be its own
    const hit = afterSave(mark, seen.length, '', job.saved_unseen, oldExtra(seen.map((r) => tlId(id, r)), st(id).mine)) === 'sent' ? seen.find((r) => !st(id).mine.includes(tlId(id, r))) || seen[0] : null;
    const fl = hit && (job.files || []).length ? await filesThere(page, job, await drawerOf(page, id).catch(() => ''), mark && mark.had) : undefined;
    await resetReport(page).catch(() => { });
    if (!hit) { log('late check', job.id, id, 'not on the portal - stays Sync failed (Try again in the ticket)'); continue; }
    await reportResult(job.id, { ...confirmed(job, hit, row, undefined, fl), late_check: true });
    log('late check', job.id, id, 'found in the Timeline - marked sent');
  }
}

// ---------------- read-only re-check of replies marked "conflict" (admin approved, 22 Nov 2026) ----------------
// For each job: find the request (Pending list or card filter), read its Request Timeline, and look for an entry that matches
// the reply (same target status; our text if there was one; on or after the day it was queued). Opens no form, submits
// nothing; writes recheck-result.json for the admin. Input: JSON [{ id, request_id, target, core, created }].
async function recheck(page, file) {
  const jobs = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const out = [];
  for (const j of jobs) {
    try {
      const card = await cardOf(j.request_id);
      const row = await findAnywhere(page, j.request_id, card);
      if (!row) { out.push({ job: j.id, request: j.request_id, found: false }); continue; }
      const tl = await readTimeline(page, j.request_id);
      const day = String(j.created || '').slice(0, 10);
      // the Timeline shows the portal's (Cairo) date, often without a time: compare that day, not a UTC conversion
      const dayOf = (s) => { const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '9999'; };
      const cands = tl.filter((e) => (STATUS[e['Chronic Status Name']] === STATUS[j.target]) && (!norm(j.core) || norm(e['Chronic Comment']).includes(norm(j.core).slice(0, 40))) && (!day || dayOf(e['Creation Date']) >= day));
      const m = cands[cands.length - 1];
      out.push({ job: j.id, request: j.request_id, found: true, status_now: row['Chronic Status Name'], matches: cands.length,
        match: m ? { timeline_id: tlId(j.request_id, m), status: m['Chronic Status Name'], at: iso(m['Creation Date']), comment_start: norm(m['Chronic Comment']).slice(0, 60) } : null,
        delivered: row['Broker Mail'] ? 'email' : 'whatsapp' });
    } catch (e) { out.push({ job: j.id, request: j.request_id, error: String(e.message || e).slice(0, 200) }); }
    await resetReport(page).catch(() => { });
  }
  writeFileSync(join(DATA, 'recheck-result.json'), JSON.stringify(out, null, 2));
  log('recheck', JSON.stringify(out.map((x) => [x.job, x.found, x.status_now, x.matches])));
}
// ---------------- scheduler: replies first, new requests fast, the rest in between ----------------
const OUT_POLL_MS = 8000;           // replies waiting? (one cheap call)
const NEW_EVERY_MS = 30000;         // new requests: report refresh, only unknown ids are read
const CHANGED_EVERY_MS = 120000;    // known requests: timeline check (+ reconcile, history, lookups)
const FULL_EVERY_MS = 10 * 60000;   // full pass: files too
const firstSeen = {};               // job id -> when the bridge first saw it queued (queue-age alert)
async function outboundNow(page) {
  if (Object.keys(state._results || {}).length) await flushResults();
  const jobs = (await call('bridge_peek', { limit: 5 })).jobs || [];
  // 12 Dec 2026: forget replies that are no longer waiting (sent from another path, cancelled, resolved, or only previewed):
  // one such left-over raised "a reply has been waiting ... 10 minutes" every 8 s from 11 Dec 20:00 although nothing waited.
  // The peek returns the OLDEST waiting replies first, so the real oldest one is always still counted.
  for (const id of Object.keys(firstSeen)) if (!jobs.some((j) => j.id === id)) delete firstSeen[id];
  for (const j of jobs) {
    if ((state._results || {})[j.id]) continue;   // its result is known and not delivered yet: only reported again, never taken again
    firstSeen[j.id] ||= Date.now(); alive();
    await renewIfOld(page, SESSION_LATEST_MS);   // before the reply is taken: never start one in the session's last minutes
    const why = canWrite(j);
    if (why) {   // preview only (this PC is in dry run / not allowed): nothing saved
      if (j.kind === 'mcc') { log('preview only (Info Desk)', j.id, j.request_id, '-', why); continue; }
      let p; try { p = await fillReply(page, j, 3, false); } catch (e) { p = { error: String(e.message || e) }; }
      writeFileSync(join(DATA, 'previews', `${j.id}.json`), JSON.stringify({ job: j.id, ticket: j.ticket, request: j.request_id, decision: j.decision, ...p, not_submitted_because: why, at: new Date().toISOString() }, null, 2));
      log('preview only', j.id, j.request_id, '-', why); continue;
    }
    await ensureLoggedIn(page);   // before the reply is taken: while the sign-in has to wait, it stays in line and keeps its 3 tries
    const claimed = ((await call('bridge_jobs', { limit: 1, id: j.id })).jobs || []).find((x) => x.id === j.id);
    if (!claimed) continue;
    claimed.queued_s = ((Date.now() - firstSeen[j.id]) / 1000).toFixed(1);
    let res, stop = null; const t0 = Date.now();
    const submit = () => (claimed.kind === 'mcc' ? submitMcc(page, claimed) : submitReply(page, claimed));
    try {
      try { res = await submit(); }
      catch (e) {   // the form did not open = nothing was saved: fresh sign-in, then the SAME reply once more, at once
        if (!(e instanceof NotOpened) || !(await renewSession(page, e.message))) throw e;
        try { res = await submit(); } catch (e2) { throw e2 instanceof NotOpened ? new Error(e2.message + ' after a fresh sign-in (page structure changed?)') : e2; }
      }
    } catch (e) {
      const why = String(e.message || e).slice(0, 300), note = (state._saves || {})[claimed.id]; if (e instanceof Blocked) stop = e;
      // it broke after the save, or an earlier try had saved it: never "nothing happened"
      if (note && !note.done && (note.at >= t0 || !(stop || notItsFault(why)))) res = { result: 'retry', error: NOT_SEEN(note.closed) + (note.at >= t0 ? '' : ' (this look failed: ' + why.split('\n')[0].slice(0, 100) + ')') };
      else res = { result: stop || notItsFault(why) || (/did not open/.test(why) && !(await portalAnswers())) ? 'hold' : 'retry', error: why };
    }
    if (/session ended/i.test(res.error || '')) { delete state._sess; saveState(); }   // the next step signs in first
    // a changed portal form / page is a problem for a person NOW (alert), not only after 3 tries
    if (res.error && /form changed|structure changed|not found on the portal form/i.test(res.error)) await call('bridge_health', { ok: false, loggedIn: true, pageOk: false, error: 'Portal form changed: ' + res.error.slice(0, 200), pc: env.COMPUTERNAME || '' }).catch(() => { });
    await reportResult(claimed.id, res); log('job', claimed.id, res.result, res.error || '');
    if (stop) throw stop;   // the sign-in needs a person: the one-hour wait starts now, the replies stay in line
    // a reply that failed on a form / link: the next try starts from a freshly loaded portal page (no half-open dialog left)
    if (res.error && /checksum|refused the page|did not open|not found on the portal form|Failed to find element/i.test(res.error)) { await closeDialogs(page).catch(() => { }); await openChronicAttach(page, { reload: true }).catch(() => { }); }
    delete firstSeen[j.id];
    await pause(1500, 3000);
  }
  // queue-age guard: a reply waiting more than 10 minutes means the bridge cannot get through - alert the admins
  const oldest = Object.values(firstSeen).length ? Math.min(...Object.values(firstSeen)) : 0;
  if (oldest && Date.now() - oldest > 10 * 60000) await call('bridge_health', { ok: false, loggedIn: true, pageOk: true, error: 'a reply has been waiting for the portal for more than 10 minutes', pc: env.COMPUTERNAME || '' }).catch(() => { });
  return jobs.length;
}
// new requests only: report refresh + read the ids the bridge has never seen (seconds, no timeline checks)
async function newRequestsNow(page) {
  await openChronicAttach(page); await resetReport(page);
  const rows = await readReport(page); const fresh = rows.filter((r) => !(state[r['Request Id']] && state[r['Request Id']].tlq));
  if (!fresh.length) return 0;
  await page.addScriptTag({ path: READER });
  for (const row of fresh) {
    const id = row['Request Id']; const s = st(id); const t0 = Date.now(); alive();
    try {
      if (!(await showRow(page, id))) throw new Error('not found on any page of the report');
      if (!(await page.evaluate(() => !!window.SarwaPortalReader).catch(() => false))) await page.addScriptTag({ path: READER });
      const r = await page.evaluate(({ id, skip, mine }) => window.SarwaPortalReader.readRequest(id, { skip, mine }), { id, skip: s.files, mine: s.mine });
      await stageBig('portal', r.req.request_id, r.req.attachments); const res = await call('bridge_ingest', { requests: [r.req] });
      if (!(res.errors || []).length) { s.tlq = sha(JSON.stringify(r.req.timeline.map((t) => [t.status_name, norm(t.comment), norm(t.extra_comment)]))); keepFiles(s, r.req.attachments, res); saveState(); }
      log(res.created ? 'NEW ticket for request' : 'read request', id, `(${((Date.now() - t0) / 1000).toFixed(1)} s, ${r.req.attachments.length} file(s))`);
    } catch (e) {
      if (e instanceof Blocked || /session ended|Sarwa Chronic not reachable/.test(String(e.message))) throw e;
      log('read failed', id, String(e.message || e).slice(0, 160), '- read again next cycle');
    }
    if (await outboundNow(page)) { await openChronicAttach(page); await page.addScriptTag({ path: READER }); }   // replies first
  }
  return fresh.length;
}
// ---------------- read-only study of a portal area (Call Center, 25 Nov 2026) ----------------
// Opens tabs and reads what is shown; reads linked request pages with plain GETs. Never clicks Reply / Save / Close / any
// action button, never submits a form. Records STRUCTURE only (tabs, columns, statuses, item names, buttons, page numbers);
// values are reduced to their shape (digits -> 9, letters -> a) so no member data leaves this PC.
const shapeOf = (v) => String(v || '').slice(0, 24).replace(/[0-9]/g, '9').replace(/[A-Za-z]/g, 'a').replace(/[؀-ۿ]/g, 'ء');
async function studyPage(page) {
  return await page.evaluate(() => {
    const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
    const txt = (e) => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
    const tabs = [...document.querySelectorAll('[role=tab], .t-Tabs-link, .a-Tabs-element a, .apex-rds-item a, .t-TabsRegion-items a')].map((a) => ({ text: txt(a), controls: a.getAttribute('aria-controls') || a.getAttribute('href') || '', selected: a.getAttribute('aria-selected') || (a.closest('.is-active, .apex-rds-selected') ? 'true' : ''), visible: vis(a) })).filter((t) => t.text);
    const regions = [...document.querySelectorAll('.a-IRR, .a-IG, .t-Report')].map((r) => {
      const reg = r.closest('[id^="R"], [id$="_ir"], .t-Region, .t-IRR-region') || r;
      const heads = [...r.querySelectorAll('.a-IRR-header, th')].map((h) => txt(h)).filter(Boolean);
      const pag = r.querySelector('.a-IRR-pagination, .t-Report-paginationText, .a-GV-pagination');
      return { id: reg.id || '', staticId: reg.getAttribute('data-region-id') || '', title: txt(reg.querySelector('.t-Region-title, h2') || document.createElement('i')), visible: vis(r), headers: [...new Set(heads)], rows: r.querySelectorAll('.a-IRR-table tr td[headers]').length ? r.querySelectorAll('.a-IRR-table tr').length : r.querySelectorAll('tbody tr').length, pagination: pag ? txt(pag) : '' };
    });
    const items = [...document.querySelectorAll('select, input[type=text], input:not([type]), textarea')].filter((e) => e.id && /^P\d+_/.test(e.id)).map((e) => ({ id: e.id, type: e.tagName.toLowerCase(), label: txt(document.querySelector('label[for="' + e.id + '"]') || document.createElement('i')), visible: vis(e), options: e.tagName === 'SELECT' ? [...e.options].map((o) => o.value + '=' + o.text) : undefined, value: e.tagName === 'SELECT' ? e.value : undefined }));
    const buttons = [...document.querySelectorAll('button, a.t-Button, input[type=button]')].filter(vis).map((b) => txt(b) || b.getAttribute('title') || b.getAttribute('aria-label') || '').filter(Boolean);
    const cards = document.body.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
    const counters = {}; for (let i = 0; i < cards.length - 1; i++) if (cards[i].length < 40 && /^\d{1,6}$/.test(cards[i + 1]) && !/^\d+$/.test(cards[i])) counters[cards[i]] = +cards[i + 1];
    return { url: location.pathname, title: document.title, tabs, regions, items, buttons: [...new Set(buttons)].slice(0, 80), counters };
  });
}
// every link / button inside the first rows of the visible report: where it goes (page number, item names), never its values
async function studyRows(page, max = 4) {
  return await page.evaluate((max) => {
    const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
    const r = [...document.querySelectorAll('.a-IRR')].find(vis); if (!r) return { rows: [] };
    const name = {}; for (const el of r.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !name[el.id]) name[el.id] = t; }
    const shape = (v) => String(v || '').slice(0, 24).replace(/[0-9]/g, '9').replace(/[A-Za-z]/g, 'a').replace(/[؀-ۿ]/g, 'ء');
    const rows = [];
    for (const tr of [...r.querySelectorAll('.a-IRR-table tr')].filter((x) => x.querySelector('td[headers]')).slice(0, max)) {
      const o = { cells: {}, links: [] };
      for (const td of tr.querySelectorAll('td[headers]')) { const col = name[(td.getAttribute('headers') || '').split(/\s+/)[0]] || '?'; o.cells[col] = shape(td.innerText.trim()); }
      for (const a of tr.querySelectorAll('a, button')) {
        const raw = (a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || '');
        const pages = [...raw.matchAll(/[/:]p?(\d{2,4})[?:/]|f\?p=\d+:(\d+)|\/([a-z0-9-]+)\?/gi)].map((m) => m[1] || m[2] || m[3]).filter(Boolean);
        const itemNames = [...raw.matchAll(/(p\d+_[a-z0-9_]+)=/gi)].map((m) => m[1].toUpperCase());
        o.links.push({ text: (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').trim().slice(0, 40), kind: /dialog\(/.test(raw) ? 'dialog' : a.tagName.toLowerCase(), pages: [...new Set(pages)].slice(0, 4), items: [...new Set(itemNames)] });
      }
      rows.push(o);
    }
    return { rows };
  }, max);
}
// a linked request page read with a GET (the signed dialog address of the first row's links): fields, buttons, reports
async function studyDialogs(page, max = 3) {
  return await page.evaluate(async (max) => {
    const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
    const r = [...document.querySelectorAll('.a-IRR')].find(vis); if (!r) return [];
    const tr = [...r.querySelectorAll('.a-IRR-table tr')].find((x) => x.querySelector('td[headers]')); if (!tr) return [];
    const urls = [];
    for (const a of tr.querySelectorAll('a, button')) { const raw = (a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || ''); const m = raw.match(/dialog\('([^']+)'/) || raw.match(/^(\/ords\/[^ ]+|https?:\/\/[^ ]+)/); if (m) urls.push({ text: (a.innerText || a.getAttribute('title') || '').trim().slice(0, 40), url: m[1].includes('\\u') ? JSON.parse('"' + m[1] + '"') : m[1] }); }
    const out = [];
    for (const u of urls.slice(0, max)) {
      try {
        const res = await fetch(u.url, { credentials: 'include', signal: AbortSignal.timeout(30000) }); const html = await res.text();
        const d = new DOMParser().parseFromString(html, 'text/html');
        const t = (e) => (e.textContent || '').replace(/\s+/g, ' ').trim();
        out.push({ link: u.text, page: (u.url.match(/\/([a-z0-9-]+)\?/i) || [])[1] || '', title: t(d.querySelector('title') || d.createElement('i')),
          items: [...d.querySelectorAll('[id^="P"]')].filter((e) => /^P\d+_/.test(e.id) && /INPUT|SELECT|TEXTAREA/.test(e.tagName)).map((e) => ({ id: e.id, type: e.tagName.toLowerCase() + (e.type ? ':' + e.type : ''), label: t(d.querySelector('label[for="' + e.id + '"]') || d.createElement('i')), options: e.tagName === 'SELECT' ? [...e.options].map((o) => o.value + '=' + o.text).slice(0, 30) : undefined })),
          buttons: [...new Set([...d.querySelectorAll('button, a.t-Button, input[type=submit], input[type=button]')].map((b) => t(b) || b.getAttribute('title') || '').filter(Boolean))].slice(0, 40),
          reports: [...d.querySelectorAll('.a-IRR, .t-Report, table')].map((x) => [...new Set([...x.querySelectorAll('th, .a-IRR-header')].map(t).filter(Boolean))]).filter((h) => h.length).slice(0, 5),
          requests: [...html.matchAll(/apex\.submit\(\{[^}]*request:\s*'([^']+)'/g)].map((m) => m[1]).concat([...html.matchAll(/"request":"([^"]+)"/g)].map((m) => m[1])).slice(0, 20) });
      } catch (e) { out.push({ link: u.text, error: String(e).slice(0, 120) }); }
    }
    return out;
  }, max);
}
async function study(page) {
  const out = { at: new Date().toISOString(), steps: [] };
  await openChronicAttach(page);
  out.steps.push({ step: 'page 165 as opened', ...(await studyPage(page)) });
  // tabs only (role=tab): switched with an in-page click (a covered tab cannot be clicked by position); the LAST match is the
  // innermost (a sub-tab "Chronic" under Call Center, not the main "Chronic Attach")
  const clickText = async (label) => {
    const r = await page.evaluate((label) => {
      const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
      const all = [...document.querySelectorAll('[role=tab], .t-Tabs-link')].filter((a) => (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim() === label);
      const el = all.filter(vis).pop() || all.pop(); if (!el) return { ok: false, found: 0 };
      el.click(); return { ok: true, found: all.length, controls: el.getAttribute('aria-controls') || el.getAttribute('href') || '' };
    }, label);
    await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(3000); return r;
  };
  for (const [main, subs] of [['Call Center', ['Chronic', 'Approval']]]) {
    const ok = await clickText(main);
    out.steps.push({ step: 'tab ' + main, clicked: ok, ...(await studyPage(page)), sample: await studyRows(page) });
    for (const s of subs) {
      const ok2 = await clickText(s);
      out.steps.push({ step: 'tab ' + main + ' > ' + s, clicked: ok2, ...(await studyPage(page)), sample: await studyRows(page), dialogs: await studyDialogs(page) });
    }
  }
  // pass 2: the lifecycle - for each Status Filter value: per sub-tab, how many rows and which CATEGORY values occur
  // (statuses, call types, request types - never names / numbers), plus the Timeline of up to 3 requests each (categories only)
  const CAT = ['Call Type', 'Current Status', 'Request Type', 'Request Priority', 'Member Source', 'Team Action Status', 'Request Annex', 'Plan Type'];
  const TLCAT = ['From Status', 'To Status', 'Reason', 'Team Action Status'];
  const opts = await page.evaluate(() => [...document.querySelectorAll('#P165_STATUS option')].map((o) => [o.value, o.text]));
  out.lifecycle = [];
  for (const [val, label] of opts) {
    await page.evaluate((v) => apex.item('P165_STATUS').setValue(v), val);
    await page.locator('#B500203752390221333').click().catch(() => { });
    await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(4000);
    for (const s of ['Chronic', 'Approval']) {
      await clickText('Call Center'); await clickText(s);
      const res = await page.evaluate(async ({ CAT, TLCAT }) => {
        const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
        const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); if (!r) return { none: true };
        const name = {}; for (const el of r.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !name[el.id]) name[el.id] = t; }
        const rows = [...r.querySelectorAll('.a-IRR-table tr')].filter((x) => x.querySelector('td[headers]'));
        const cats = {}; const combos = {};
        const tl = [];
        for (const tr of rows) {
          const o = {}; for (const td of tr.querySelectorAll('td[headers]')) { const c = name[(td.getAttribute('headers') || '').split(/\s+/)[0]]; if (c) o[c] = td.innerText.trim(); }
          for (const c of CAT) { cats[c] ||= {}; const v = (o[c] || '(empty)').slice(0, 40); cats[c][v] = (cats[c][v] || 0) + 1; }
          const k = (o['Current Status'] || '(empty)') + ' / team: ' + (o['Team Action Status'] || '(empty)'); combos[k] = (combos[k] || 0) + 1;
          o._tl = (() => { const a = [...tr.querySelectorAll('a')].find((x) => /P184_REQUEST/i.test(x.getAttribute('href') || '')); const m = a && (a.getAttribute('href') || '').match(/dialog\('([^']+)'/); return m ? JSON.parse('"' + m[1] + '"') : ''; })();
          o._done = !!o['Team Action Status'];
          tl.push(o);
        }
        const picks = [...tl.filter((x) => x._done).slice(0, 2), ...tl.filter((x) => !x._done).slice(0, 1)];
        const timelines = [];
        for (const p of picks) {
          if (!p._tl) continue;
          try {
            const d = new DOMParser().parseFromString(await (await fetch(p._tl, { credentials: 'include', signal: AbortSignal.timeout(30000) })).text(), 'text/html');
            const nm = {}; for (const el of d.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !nm[el.id]) nm[el.id] = t; }
            const lines = [...d.querySelectorAll('.a-IRR-table tr')].filter((x) => x.querySelector('td[headers]')).map((x) => {
              const o = {}; for (const td of x.querySelectorAll('td[headers]')) { const c = nm[(td.getAttribute('headers') || '').split(/\s+/)[0]]; if (!c) continue; const v = td.innerText.trim();
                o[c] = TLCAT.includes(c) ? v.slice(0, 40) : c === 'File Attach' ? (td.querySelector('a') ? 'file link' : v ? 'text' : '') : v ? 'text(' + v.length + ')' : ''; }
              return o; });
            timelines.push({ teamDone: p._done, lines });
          } catch (e) { timelines.push({ error: String(e).slice(0, 80) }); }
        }
        const pag = r.querySelector('.a-IRR-pagination');
        return { rows: rows.length, pagination: pag ? pag.textContent.replace(/\s+/g, ' ').trim() : '', categories: cats, currentVsTeam: combos, timelines };
      }, { CAT, TLCAT }).catch((e) => ({ error: String(e).slice(0, 120) }));
      out.lifecycle.push({ filter: label, sub: s, ...res });
      alive();
    }
  }
  writeFileSync(join(DATA, 'study-callcenter.json'), JSON.stringify(out, null, 1));
  log('study written to', join(DATA, 'study-callcenter.json'));
  await resetReport(page).catch(() => { });
}

// ---------------- Call Center (MCC) requests ----------------
// main tab "Call Center" > sub-tab "Chronic" / "Approval"; each row: Request Number -> MCC Request Timeline (page 184, read),
// Actions -> Team Status (page 6: P6_STATUS, P6_COMMENT, Save) = our team's only write on these requests
async function clickTab(page, label) {
  const r = await page.evaluate((label) => {
    const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
    const all = [...document.querySelectorAll('[role=tab], .t-Tabs-link')].filter((a) => (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim() === label);
    const el = all.filter(vis).pop() || all.pop(); if (!el) return false; el.click(); return true;
  }, label);
  await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(2500); return r;
}
async function openMcc(page, sub) {   // the Call Center list of one sub-tab, visible
  await openChronicAttach(page);
  if (!(await clickTab(page, 'Call Center'))) throw new Error('Call Center tab not found (page structure changed?)');
  if (!(await clickTab(page, sub))) throw new Error('Call Center > ' + sub + ' tab not found');
}
// the visible Call Center report: rows by column name + the signed dialog addresses of Timeline and Actions
const MCC_ROWS = () => {
  const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
  const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); if (!r) return null;
  const name = {}; for (const el of r.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !name[el.id]) name[el.id] = t; }
  const url = (a) => { const m = a && ((a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || '')).match(/dialog\('([^']+)'/); return m ? JSON.parse('"' + m[1] + '"') : ''; };
  return [...r.querySelectorAll('.a-IRR-table tr')].filter((x) => x.querySelector('td[headers]')).map((tr) => {
    const o = {}; for (const td of tr.querySelectorAll('td[headers]')) { const c = name[(td.getAttribute('headers') || '').split(/\s+/)[0]]; if (c) o[c] = td.innerText.trim(); }
    const links = [...tr.querySelectorAll('a, button')];
    o._timeline = url(links.find((a) => /P184_REQUEST/i.test(a.getAttribute('href') || '')));
    o._actions = url(links.find((a) => /P6_REQ/i.test(a.getAttribute('href') || '')));
    return o;
  });
};
// the MCC Request Timeline (page 184) read with a GET: one line per change, newest first as the portal shows it
async function mccTimeline(page, url) {
  return await page.evaluate(async (url) => {
    const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error('the portal page did not load (HTTP ' + r.status + ')');
    const d = new DOMParser().parseFromString(await r.text(), 'text/html');
    const nm = {}; for (const el of d.querySelectorAll('[id]')) { const t = el.textContent.trim(); if (/^[CB]\d/.test(el.id) && t && !nm[el.id]) nm[el.id] = t; }
    const base = new URL((d.querySelector('base') || {}).getAttribute?.('href') || '/ords/', location.origin);
    return [...d.querySelectorAll('.a-IRR-table tr')].filter((x) => x.querySelector('td[headers]')).map((x) => {
      const o = {}; for (const td of x.querySelectorAll('td[headers]')) { const c = nm[(td.getAttribute('headers') || '').split(/\s+/)[0]]; if (!c) continue; o[c] = td.innerText.trim(); const a = td.querySelector('a[href]'); if (a && c === 'File Attach') o._file = new URL(a.getAttribute('href'), base).href; }
      return o;
    });
  }, url);
}
// every page of the visible Call Center list
async function mccAllRows(page) {
  const out = []; out.pages = 0; out.loaded = false;
  for (let i = 0; i < 30; i++) {
    out.pages++;
    const rows = await page.evaluate(MCC_ROWS); if (rows) out.loaded = true;
    out.push(...(rows || []));
    const moved = await page.evaluate(() => { const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length)); const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); const b = r && r.querySelector('.a-IRR-pagination button[aria-label*="Next"], .a-IRR-button--paginationNext'); if (!b || b.disabled) return false; b.click(); return true; });
    if (!moved) break;
    await page.waitForLoadState('networkidle').catch(() => { }); await page.waitForTimeout(1200);
  }
  return out;
}
const MCC_KEEP = ['Request Number', 'Member Id', 'Member Name', 'Member Source', 'Call Type', 'Current Status', 'Effective Date', 'Expiry Date', 'Mobile', 'Plan Type', 'Policy Holder', 'Policy Number', 'Request Annex', 'Request Notes', 'Request Type', 'Request Priority', 'Assigned To', 'Team Action Status', 'Team Comment'];   // no national id / date of birth / gender
const mccFileId = (url) => (String(url).match(/[?&]k1=([^&]+)/) || [])[1] || sha(String(url)).slice(0, 16);
const mccLineIdOf = (no, l) => 'ml-' + sha([no, l['From Status'], l['To Status'], l['Reason'], l['Team Action Status'], l['Team Comment'], l['Update by'], l['Update Date'], l._fileId || ''].join('|')).slice(0, 20);
// the list-row fingerprint: when none of these changed, the request's Timeline is not read again (25 Nov 2026)
const MCC_FP = ['Current Status', 'Team Action Status', 'Team Comment', 'Request Notes', 'Assigned To', 'Request Annex', 'Request Priority'];
const mccFp = (row) => sha(MCC_FP.map((k) => String(row[k] ?? '').replace(/\s+/g, ' ').trim()).join('|')).slice(0, 24);
const MCC_FULL_MIN = 10;   // every 10 minutes every ticketed request's Timeline is read anyway (files the Call Center adds later)
let mccFullAt = 0;
// Info Desk read: both Call Center lists; Open = still the Call Center's (watch list, no Timeline); a Timeline only for changed
// rows, new requests and the 10-minute full pass; new files only; then the list comparison (closed = left)
async function mccCycle(page) {
  const t0 = Date.now(); const kn = await call('bridge_mcc_known'); const known = {}, watch = {};
  for (const k of (kn.known || [])) known[k.request_no] = k; for (const w of (kn.watch || [])) watch[w.request_no] = w;
  const full = Date.now() - mccFullAt > MCC_FULL_MIN * 60000;
  const open = []; let created = 0, updated = 0, watched = 0, skipped = 0, timelines = 0, pages = 0, fileReads = 0; const errors = [];
  try {
    for (const sub of ['Chronic', 'Approval']) {
      await openMcc(page, sub); pages++;
      const rows = await mccAllRows(page); pages += rows.pages || 0;
      for (const row of rows) {
        const no = row['Request Number']; if (!/^MCC-\d{4}-\d+$/.test(no || '')) continue; open.push(no); alive();
        const fp = mccFp(row), link = known[no], isOpen = /^open$/i.test(String(row['Current Status'] || '').trim());
        const kept = {}; for (const k of MCC_KEEP) if (row[k] != null) kept[k] = row[k];
        const kind = sub === 'Approval' ? 'approval' : 'chronic';
        try {
          if (!link && isOpen) {   // the Call Center is still working on it: watch list only, no Timeline, no ticket
            if (watch[no] && watch[no].fp === fp) { skipped++; continue; }
            const res = await call('bridge_mcc_ingest', { requests: [{ request_no: no, kind, row: kept, fp }] });
            watched += res.watched || 0; if ((res.errors || []).length) errors.push(res.errors[0]); continue;
          }
          if (link && link.in_list && link.fp === fp && !full) { skipped++; continue; }   // unchanged since the last read
          timelines++; pages++;
          const tl = (await mccTimeline(page, row._timeline)).map((l) => ({ ...l, _fileId: l._file ? mccFileId(l._file) : '' }));
          const have = new Set((known[no] || {}).file_ids || []); const files = [];
          for (const l of tl.filter((x) => x._file && !have.has('mcc-' + x._fileId))) {
            const f = await page.evaluate(async (u) => { const r = await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(90000) }); const type = (r.headers.get('content-type') || '').split(';')[0]; const cd = r.headers.get('content-disposition') || ''; const buf = new Uint8Array(await r.arrayBuffer()); if (!r.ok) return { error: 'HTTP ' + r.status }; if (!buf.length) return { error: 'the file came empty' }; if (/text\/html/.test(type)) return { error: 'page instead of file' }; if (buf.length > 20 * 1048576) return { error: 'over 20 MB', size: buf.length }; let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000)); return { mime: type, name: decodeURIComponent((cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i) || [])[1] || ''), b64: btoa(s), size: buf.length }; }, l._file).catch((e) => ({ error: String(e).slice(0, 80) }));
            fileReads++; pages++;
            if (f.b64) files.push({ id: l._fileId, file_name: f.name || ('callcenter-file-' + l._fileId), mime_type: f.mime, content_base64: f.b64, source: 'Call Center' }); else files.push({ id: l._fileId, file_name: 'callcenter-file-' + l._fileId, error: f.error || 'not downloaded', ...(f.size ? { size: f.size } : {}), source: 'Call Center' });   // said on the ticket, asked for again on the full pass
          }
          await stageBig('mcc', no, files); const res = await call('bridge_mcc_ingest', { requests: [{ request_no: no, kind, row: kept, fp, timeline: tl.map(({ _file, ...l }) => l), files }] });
          created += res.created || 0; updated += res.updated || 0; if ((res.errors || []).length) errors.push(res.errors[0]);
          if (res.created) log('INFO DESK new ticket for', no);
        } catch (e) { if (e instanceof Blocked || /session ended|not reachable/.test(String(e.message))) throw e; errors.push(no + ': ' + String(e.message || e).slice(0, 120)); }
      }
    }
    // form-change detector (read only, every cycle): the Team Status form of one listed request must still have its fields
    const sample = await page.evaluate(MCC_ROWS).catch(() => null);
    const act = (sample || []).find((r) => r._actions);
    if (act && full) {   // on the 10-minute full pass
      const miss = await page.evaluate(async (u) => { const d = new DOMParser().parseFromString(await (await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(30000) })).text(), 'text/html'); const need = ['P6_REQ_NO', 'P6_STATUS', 'P6_COMMENT']; const m = need.filter((x) => !d.getElementById(x)); if (![...d.querySelectorAll('button')].some((b) => /save/i.test(b.textContent))) m.push('Save button'); return m; }, act._actions).catch((e) => ['(form not readable: ' + String(e).slice(0, 60) + ')']);
      if (miss.length) await call('bridge_health', { ok: false, loggedIn: true, pageOk: false, error: 'Portal form changed: the Call Center Team Status form is missing ' + miss.join(', '), pc: env.COMPUTERNAME || '' }).catch(() => { });
    }
    if (full) pages++;   // the form-change check (full pass only)
    const secs = Math.round((Date.now() - t0) / 1000);
    const rec = await call('bridge_mcc_reconcile', { open_request_nos: open, shown: open.length, pages, timelines, secs });
    if (full) mccFullAt = Date.now();
    log('info desk', JSON.stringify({ open: open.length, watching: rec.watching || 0, created, updated, watched, skipped, timelines, files: fileReads, pages, full, closed_on_portal: rec.closed || 0, missing: (rec.missing || []).length, errors: errors.slice(0, 5), secs }));
  } finally { await clickTab(page, 'Chronic Attach').catch(() => { }); }
}
// one Info Desk reply: Team Status (decision + comment) on the request's Actions form, confirmed from its Timeline
const MCC_STATUS_VALUE = { Approved: '1', 'Partially Approved Rejected': '2', Rejected: '3', Pending: '4' };
const MCC_COMMENT_MAX = 1000;   // SL_MCC_REQUEST_HISTORY.TEAM_COMMENT (bytes)
const mccStatusKey = (s) => String(s || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const mccCommentBytes = (s) => Buffer.byteLength(String(s || '').replace(/\r?\n/g, '\r\n'), 'utf8');
async function submitMcc(page, job) {
  const no = String(job.request_id); const T = { start: Date.now() }; const core = norm(job.message);
  const value = MCC_STATUS_VALUE[job.teamStatus]; if (!value) return { result: 'error', error: 'no team decision on this reply (the portal requires one)' };
  // the portal stores the Team Comment in 1000 BYTES (UTF-8, Windows line ends): an Arabic letter is 2 bytes. Checked here, before
  // the portal is touched (26 Nov 2026: CHR-000917 1300 bytes, CHR-000850 1315 bytes -> ORA-12899, nothing saved)
  const bytes = mccCommentBytes(job.message);
  if (bytes > MCC_COMMENT_MAX) return { result: 'error', error: `Too long for the portal: ${bytes} of ${MCC_COMMENT_MAX} bytes in the Team Comment (an Arabic letter counts as 2, a new line as 2). Nothing was sent to the portal – shorten the text and send again.` };
  try {
    let row = null, loaded = false; const mark = (state._saves || {})[job.id];
    for (const sub of job.mccKind === 'approval' ? ['Approval', 'Chronic'] : ['Chronic', 'Approval']) { await openMcc(page, sub); const all = await mccAllRows(page); loaded ||= all.loaded; row = all.find((r) => r['Request Number'] === no); if (row) break; }
    if (!row && mark) return { result: 'retry', error: NOT_SEEN(mark.closed) };   // saved before the request left the lists: never "could not be posted"
    if (!row && !loaded) throw new Error('the Call Center lists did not load');
    if (!row) return { result: 'closed', error: 'the request is no longer in the Call Center lists (closed by the Call Center)' };
    T.found = Date.now();
    const tl0 = await mccTimeline(page, row._timeline); if (!tl0.length) throw new Error('the Request Timeline did not load');
    // the portal writes "Partially_Approved_Rejected" (underscores) for "Partially Approved Rejected": compared without them
    // (26 Nov 2026, CHR-000917: the saved line was never recognised, so every retry saved again)
    const mine = (l) => mccStatusKey(l['Team Action Status']) === mccStatusKey(job.teamStatus) && (!core || norm(l['Team Comment']).includes(core.slice(0, 40)));
    const seen = tl0.filter(mine), next = afterSave(mark, seen.length, job.asked_at, job.saved_unseen, false);
    if (next === 'wait') return { result: 'retry', error: NOT_SEEN(mark && mark.closed) };
    if (next === 'sent') { const hit = seen[0]; lineTaken(job, hit['Team Comment']); return { result: 'sent', portal: { team_status: job.teamStatus, status_name: job.teamStatus, line_id: mccLineIdOf(no, hit), last_update: new Date().toISOString() } }; }
    // the row's own Actions link (its page must be on screen)
    let el = null;
    for (let i = 0; i < 31 && !el; i++) {
      const h = await page.evaluateHandle((no) => { const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length)); const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); const tr = r && [...r.querySelectorAll('.a-IRR-table tr')].find((t) => (t.innerText || '').includes(no)); return tr && [...tr.querySelectorAll('a, button')].find((a) => /P6_REQ/i.test(a.getAttribute('href') || '')); }, no);
      el = h.asElement();
      if (!el) { const back = await page.evaluate(() => { const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length)); const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); const b = r && r.querySelector('.a-IRR-pagination button[aria-label*="Previous"], .a-IRR-button--paginationPrev'); if (!b || b.disabled) return false; b.click(); return true; }); if (!back) break; await page.waitForTimeout(1200); }
    }
    if (!el) return { result: 'retry', error: 'the Actions link of ' + no + ' was not found on the list' };
    await el.click();
    const f = await frameForPage(page, '6');
    // the form is still loading when its page id appears (25 Nov 2026, CHR-000830: "#P6_REQ_NO not found" on all 3 tries):
    // wait for every field we use; a field that never comes = the portal form changed (named in the alert)
    for (const sel of ['#P6_REQ_NO', '#P6_STATUS', '#P6_COMMENT']) {
      const ok = await f.waitForSelector(sel, { state: 'attached', timeout: 20000 }).then(() => true, () => false);
      if (!ok) { await closeDialogs(page); throw new Error(`Team Status form changed: ${sel} not found on the portal form (page 6)`); }
    }
    if (await f.$eval('#P6_REQ_NO', (e) => e.value) !== no) { await closeDialogs(page); throw new Error('the Team Status form opened for another request - stopped'); }
    await f.evaluate(([v, t]) => { apex.item('P6_STATUS').setValue(v); apex.item('P6_COMMENT').setValue(t); }, [value, String(job.message || '').slice(0, 3900)]);
    noteSave(job, seen.length, job.teamStatus, core); let closed = false;
    await f.evaluate(() => apex.submit({ request: 'SAVE', validate: true }));
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(500);
      const open = page.frames().some((fr) => { try { return /team-status/.test(fr.url()); } catch { return false; } });
      const err = norm(await f.locator('.t-Alert--danger, .a-Notification--error, .apex-page-error, .t-Form-error, .a-Form-error').allInnerTexts().catch(() => []).then((a) => a.join(' ')));
      if (err && UNSURE.test(err)) break;
      if (err) { forgetSave(job); await closeDialogs(page); return { result: 'error', error: 'the portal refused the reply: ' + err.slice(0, 200) }; }
      if (!open) { closed = true; break; }
    }
    await closeDialogs(page); T.saved = Date.now();
    // confirmed when there is ONE MORE matching line than before the save (the line date has no time, so an identical earlier
    // line of the same day has the same id – the count tells them apart)
    const before = seen.length;
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(i < 3 ? 1500 : 3000);
      const tl1 = await mccTimeline(page, row._timeline).catch(() => []);
      const hit = tl1.filter(mine).length > before ? tl1.find(mine) : null;
      if (hit) { lineTaken(job, hit['Team Comment']); log('timing', job.id, JSON.stringify({ find: ((T.found - T.start) / 1000).toFixed(1), save: ((T.saved - T.found) / 1000).toFixed(1), total: ((Date.now() - T.start) / 1000).toFixed(1), info_desk: true })); return { result: 'sent', portal: { team_status: job.teamStatus, status_name: job.teamStatus, line_id: mccLineIdOf(no, hit), last_update: new Date().toISOString() } }; }
    }
    savedHow(job, closed); return { result: 'retry', error: NOT_SEEN(closed) };
  } finally { await clickTab(page, 'Chronic Attach').catch(() => { }); }
}
// the ONE approved test (25 Nov 2026, MCC-2026-05976): a comment only, no status; stops without saving if that could
// touch an existing team decision. Writes mcc-test.json; changes nothing else.
async function mccTest(page, reqNo, text) {
  const out = { request: reqNo, at: new Date().toISOString() };
  try {
    let row = null;
    for (const sub of ['Chronic', 'Approval']) { await openMcc(page, sub); const rows = await page.evaluate(MCC_ROWS); row = (rows || []).find((r) => r['Request Number'] === reqNo); if (row) { out.sub = sub; break; } }
    if (!row) throw new Error(reqNo + ' is not in the Call Center lists');
    out.before = { teamStatus: row['Team Action Status'] || '', teamCommentLength: (row['Team Comment'] || '').length };
    const tl0 = await mccTimeline(page, row._timeline); out.before.timelineLines = tl0.length; out.before.linesWithText = tl0.filter((l) => (l['Team Comment'] || '').includes(text)).length;
    // open the Team Status form exactly as the Actions link does
    const h = await page.evaluateHandle((no) => { const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length)); const r = [...document.querySelectorAll('.a-IRR')].find((x) => vis(x) && /Request Number/.test(x.textContent)); const tr = [...r.querySelectorAll('.a-IRR-table tr')].find((t) => (t.innerText || '').includes(no)); return tr && [...tr.querySelectorAll('a, button')].find((a) => /P6_REQ/i.test(a.getAttribute('href') || '')); }, reqNo);
    const el = h.asElement(); if (!el) throw new Error('Actions link not found for ' + reqNo);
    await el.click();
    const f = await frameForPage(page, '6');
    const form = await f.evaluate(() => ({ reqNo: (document.querySelector('#P6_REQ_NO') || {}).value, status: (document.querySelector('#P6_STATUS') || {}).value, comment: (document.querySelector('#P6_COMMENT') || {}).value || '' }));
    out.formOpened = { reqNoMatches: form.reqNo === reqNo, statusShown: form.status || '(empty)', commentShownLength: form.comment.length };
    if (form.reqNo !== reqNo) { await closeDialogs(page); throw new Error('the form opened for another request - stopped, nothing saved'); }
    if (out.before.teamStatus && !form.status) { await closeDialogs(page); out.result = 'NOT SAVED: the request already has a team decision (' + out.before.teamStatus + ') and the form does not show it - a comment-only Save could erase it'; return out; }
    if (form.status) { await closeDialogs(page); out.result = 'NOT SAVED: the form opens with the status already filled (' + form.status + ') - a Save would re-send that decision, not a comment only'; return out; }
    await f.evaluate((t) => apex.item('P6_COMMENT').setValue(t), text);
    await f.evaluate(() => apex.submit({ request: 'SAVE', validate: true }));
    let refused = '';
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(500);
      const open = page.frames().some((fr) => { try { return /team-status|p=\d+:6:/.test(fr.url()); } catch { return false; } });
      const err = norm(await f.locator('.t-Alert--danger, .a-Notification--error, .apex-page-error, .t-Form-error, .a-Form-error').allInnerTexts().catch(() => []).then((a) => a.join(' ')));
      if (err) { refused = err; break; }
      if (!open) break;
    }
    if (refused) { await closeDialogs(page); out.result = 'REFUSED by the portal (nothing saved): ' + refused.slice(0, 200); return out; }
    await closeDialogs(page);
    // confirm: the same row and its Timeline again
    await openMcc(page, out.sub); const rows2 = await page.evaluate(MCC_ROWS); const row2 = (rows2 || []).find((r) => r['Request Number'] === reqNo);
    const tl1 = await mccTimeline(page, (row2 || row)._timeline);
    out.after = { teamStatus: row2 ? row2['Team Action Status'] || '' : '(not in the list)', timelineLines: tl1.length, linesWithText: tl1.filter((l) => (l['Team Comment'] || '').includes(text)).length, newLine: tl1.length > tl0.length ? { from: tl1[0]['From Status'], to: tl1[0]['To Status'], team: tl1[0]['Team Action Status'] || '(empty)', hasComment: (tl1[0]['Team Comment'] || '').includes(text) } : null };
    out.result = out.after.linesWithText === 1 && out.after.teamStatus === out.before.teamStatus ? 'ACCEPTED: the comment is on the Timeline exactly once; Team Action Status unchanged' : 'SAVED, check: ' + JSON.stringify(out.after);
  } catch (e) { out.error = String(e.message || e).slice(0, 300); }
  finally { writeFileSync(join(DATA, 'mcc-test.json'), JSON.stringify(out, null, 1)); log('mcc test', JSON.stringify(out)); await resetReport(page).catch(() => { }); }
  return out;
}

// ---------------- self-healing (24 Nov 2026: a portal call hung at 14:08 after "Failed to fetch"; the process stayed alive
// and frozen for 1.5 h, replies piled up). Exit codes: 10 = needs a person (Start-PortalBridge.ps1 does not restart it),
// anything else = Start-PortalBridge.ps1 starts the bridge again in 20 s; the task also starts it every 5 min if not running.
// alive(): progress mark for the watchdog AND (at most once a minute) "still working" to the server, so a long catch-up cycle
// is not mistaken for an offline bridge; a frozen bridge stops calling alive() and the server sees it within 6 minutes
let beat = Date.now(), lastHb = 0;
const alive = () => { beat = Date.now(); if (!trouble && beat - lastHb > 60000) { lastHb = beat; call('bridge_health', { ok: true, loggedIn: true, pageOk: true, working: true, pc: env.COMPUTERNAME || '' }).catch(() => { }); } };
const WATCHDOG_MS = 8 * 60000;
setInterval(() => { if (Date.now() - beat > WATCHDOG_MS) { log(`watchdog: no progress for ${WATCHDOG_MS / 60000} min (frozen on the portal or the network) - restarting`); process.exit(3); } }, 30000);
const credStamp = () => ['portal.cred.xml', 'portal.cred2.xml'].map((f) => { try { return statSync(join(DATA, f)).mtimeMs; } catch { return 0; } }).join();
const creds = credStamp();   // as they were when this process got its accounts
const browserGone = (m) => /Target page, context or browser has been closed|Browser has been closed|browser has disconnected|Target closed/i.test(m);
async function main() {
  if (!SB || !TOKEN.startsWith('chp_')) { console.error('SUPABASE_URL and PORTAL_TOKEN are required (Start-PortalBridge.ps1 sets them)'); process.exit(2); }
  const once = process.argv.includes('--once');
  // after "needs a person" (the portal itself refused the sign-in, captcha, second factor) wait an hour before trying again
  // – unless an Admin changed the account or asked to try now (asked at every start, every 5 minutes)
  ACCT = state._acct === 'backup' ? 'backup' : 'main';
  useConfig(await call('bridge_config').catch(() => null)); beat = Date.now();
  const until = state[acctKey('_blockedUntil')];
  if (!once && until && Date.now() < until) { log('waiting until', new Date(until).toISOString().slice(11, 16), 'UTC before the next sign-in (portal refused it earlier)'); process.exit(10); }
  const ctx = await chromium.launchPersistentContext(join(DATA, 'chrome-profile'), { channel: 'chrome', headless: HEADLESS, acceptDownloads: true, viewport: { width: 1400, height: 900 } });
  // headless: no images / fonts / media (not needed to read or fill forms); file downloads are fetch() calls and still work
  if (HEADLESS) await ctx.route('**/*', (route) => (['image', 'font', 'media'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  const page = ctx.pages()[0] || await ctx.newPage();
  log(`portal bridge started - ${DRY ? 'DRY RUN (previews only, nothing saved)' : 'live writes for: ' + ([...ALLOW].join(',') || 'none')}`);
  if (process.argv.includes('--mcc-test')) { await mccTest(page, process.argv[process.argv.indexOf('--mcc-test') + 1], 'اختبار من نظام Sarwa Chronic – برجاء التجاهل'); await ctx.close().catch(() => { }); process.exit(0); }
  if (process.argv.includes('--study')) { await study(page); await ctx.close().catch(() => { }); process.exit(0); }
  if (process.argv.includes('--recheck')) { await recheck(page, process.argv[process.argv.indexOf('--recheck') + 1]); await ctx.close(); return; }
  let lastNew = 0, lastChanged = 0, lastFull = 0, active = true, lastCfg = 0;
  // start-up = catch-up: the first pass sends every waiting reply and reads the whole Pending list (all files) at once
  for (;;) {
    alive();
    try {
      if (Date.now() - lastCfg > 60000) { const cfg = await call('bridge_config'); useConfig(cfg); active = !!cfg.active; lastCfg = Date.now(); if (!active) log('link is Off in Settings > Portal - idle'); }
      if (!once && credStamp() !== creds) { log('the saved Portal account changed on this PC - restarting to use it'); await ctx.close().catch(() => { }); process.exit(6); }   // between replies only
      if (active) {
        await rightAccount(page);
        if (!(await outboundNow(page))) await renewIfOld(page, SESSION_RENEW_MS);   // planned: between replies, when none is waiting
        if (Date.now() - lastChanged > CHANGED_EVERY_MS || once) {
          const full = Date.now() - lastFull > FULL_EVERY_MS; lastChanged = lastNew = Date.now(); if (full) lastFull = Date.now();
          await cycle(page, full);   // timeline checks, reconcile, history, lookups (replies are checked in between)
        } else if (Date.now() - lastNew > NEW_EVERY_MS) { lastNew = Date.now(); await newRequestsNow(page); }
      }
    } catch (e) {
      const msg = String(e.message || e).slice(0, 400); log('cycle failed:', msg); trouble = true;
      await call('bridge_health', { ok: false, loggedIn: !(e instanceof Blocked), pageOk: !/structure|not found|not recognised|did not open/.test(msg), error: msg, pc: env.COMPUTERNAME || '' }).catch(() => { });
      if (e instanceof Blocked) { state[acctKey('_blockedUntil')] = Date.now() + 3600000; saveState(); log('stopped: needs a person (see the health alert) - next try in 1 hour'); await ctx.close().catch(() => { }); process.exit(10); }
      if (browserGone(msg)) { log('the browser closed - restarting the bridge'); process.exit(4); }   // a new browser in 20 s
      await new Promise((r) => setTimeout(r, 30000));
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, OUT_POLL_MS));
  }
  await ctx.close();
}
main().then(() => process.exit(0), (e) => { log('bridge crashed:', String(e && e.stack || e).slice(0, 400)); process.exit(5); });
