// Sarwa Chronic – i-CARE reader (28 Nov 2026). Runs on the Chronic PC next to the portal bridge, in its OWN Chrome profile and
// process, so an i-CARE problem never touches the portal bridge.
// READ-ONLY: it signs in, types the card number in Patient Information and presses its search button (the way a person does it),
// reads Administrative Info, the Notice of Insurance Coverage and the coverage report (limits), and sends them to Sarwa Chronic,
// which writes them on the ticket. It never opens a form that changes anything in i-CARE.
//   - one member at a time, 10 s between members; jobs come from the app (verified / confirmed card, open ticket, nothing fresh)
//   - signed out → signs in again (once per job); sign-in refused / no account → stops for an hour + health alert
//   - a page without its usual labels → "layout changed" alert; nothing guessed, the ticket says "Not available" with the reason
//   - member data is never written to the log; the log names tickets and reasons only
//   - the account comes from Set-IcareCredential.ps1 (Windows DPAPI) through Start-IcareBridge.ps1, only in this process's memory
import { chromium } from 'playwright';
import { join } from 'node:path';
import { parseAdmin, parseClasses, pdfItems, parseCoverage, parseSnapshotRows, snapshotMeds } from './icare-parse.mjs';
import { runPull, settle } from './icare-pull.mjs';
import { pdfWatch } from './icare-pdf.mjs';
import { webcrypto, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { uptime } from 'node:os';

const env = process.env;
const SB = (env.SUPABASE_URL || '').replace(/\/$/, '');
const TOKEN = env.PORTAL_TOKEN || '';
const USER = env.ICARE_USER || '', PASS = env.ICARE_PASS || '';
const DATA = env.BRIDGE_DIR || join(env.LOCALAPPDATA || '.', 'ChronicPortalBridge');
const HEADLESS = env.HEADLESS !== '0';
// tests only: a SIMULATED i-CARE on this PC (http://127.0.0.1:<port>, tests/icare-mock.mjs) – never any other address
const ICARE = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(env.ICARE_TEST_URL || '') ? env.ICARE_TEST_URL : 'https://i-care.globemedegypt.com:8034';
const ICARE_HOST = new URL(ICARE).hostname;
const REPORTS = /^https:\/\/i-gemereports\.globemedegypt\.com(:443)?\/reports\/rwservlet\?/;
const GAP_MS = 10000, POLL_MS = 20000, PC = env.COMPUTERNAME || '';
const DUMP = process.argv.includes('--test') && process.argv.includes('--dump') ? process.argv[process.argv.indexOf('--dump') + 1] : '';

class Blocked extends Error {}     // needs a person: no account, sign-in refused
class Layout extends Error {}      // a page without its usual labels
class SignedOut extends Error {}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const safe = (s) => norm(s).replace(/\d{6,}/g, '#').slice(0, 200);   // reasons only – never member numbers in logs / server errors

// (22n) opts.waits: longer waits between tries (the i-CARE pull uses 2 s … 30 s, about 1½ minutes in all)
async function call(action, body = {}, opts = {}) {
  const W = Array.isArray(opts.waits) && opts.waits.length ? opts.waits : [2000, 5000, 10000];
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(SB + '/functions/v1/portal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ action, pc: PC, ...body }), signal: AbortSignal.timeout(60000) }); }
    catch (e) { if (i < W.length) { await sleep(W[i]); continue; } throw new Error(`${action}: ${e.message || e} (Sarwa Chronic not reachable)`); }
    if (r.status >= 500 && i < W.length) { await sleep(W[i]); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`${action}: ${j.error || r.status}`);
    return j;
  }
}
// ---- the i-CARE session (4 Dec 2026): kept alive, saved encrypted, and when it ends anyway the REAL reason is found ----
// i-CARE ends a session after ~10 min without activity, when the internet or the PC is off for 10+ min, or when the browser is
// closed – and the next sign-in costs a verification code. So: a keep-alive every 3–5 min while idle, the session cookies saved
// encrypted (AES-256-GCM, key protected by Windows DPAPI via Start-IcareBridge.ps1) after every read and restored after a
// restart, and the reason of every end reported (idle / internet / PC off or restarted / reader restarted / i-CARE itself).
const SESS = { okAt: 0, prevOk: 0, signedInAt: 0, netFailFrom: 0, gaps: [], restored: false, procStart: Date.now(), ended: null };
const STATE_FILE = join(DATA, 'icare-reader-state.json');   // times only – no member data, no code, no cookie
const hm = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' });
const iso = (t) => (t ? new Date(t).toISOString() : '');
function loadLocalState() {
  try {
    const p = JSON.parse(readFileSync(STATE_FILE, 'utf8')); const now = Date.now(), boot = now - uptime() * 1000;
    if (p.aliveAt && now - p.aliveAt > 2 * 60000) SESS.gaps.push({ from: p.aliveAt, to: now, kind: boot > p.aliveAt ? 'restart' : 'off' });
    SESS.okAt = SESS.prevOk = +p.okAt || 0;
  } catch { }
}
function saveLocalState() { try { writeFileSync(STATE_FILE, JSON.stringify({ aliveAt: Date.now(), okAt: SESS.okAt })); } catch { } }
let lastTick = Date.now();
setInterval(() => { const now = Date.now(); if (now - lastTick > 2 * 60000) SESS.gaps.push({ from: lastTick, to: now, kind: 'sleep' }); lastTick = now; saveLocalState(); }, 30000);
const markOk = () => { SESS.okAt = Date.now(); SESS.netFailFrom = 0; SESS.gaps = SESS.gaps.filter((g) => Date.now() - g.to < 86400000); saveLocalState(); };
// why the session ended – pure function of the times above (tested in tests/regressions.mjs)
function endReason(S = SESS, now = Date.now()) {
  const ok = S.okAt;
  if (!ok) return { code: 'first', text: 'first sign-in of the reader on this PC' };
  const gap = S.gaps.filter((g) => g.to > ok && g.to - g.from >= 5 * 60000).sort((a, b) => (b.to - b.from) - (a.to - a.from))[0];
  if (gap) return { code: gap.kind === 'restart' ? 'pc_restart' : 'pc_off', text: (gap.kind === 'restart' ? 'the Chronic PC restarted' : 'the Chronic PC was asleep / off, or the reader was stopped') + ' from ' + hm(gap.from) + ' to ' + hm(gap.to) + ' (' + Math.round((gap.to - gap.from) / 60000) + ' min)' };
  if (S.netFailFrom && now - S.netFailFrom >= 5 * 60000) return { code: 'internet', text: 'the internet / i-CARE was not reachable from ' + hm(S.netFailFrom) + ' (' + Math.round((now - S.netFailFrom) / 60000) + ' min)' };
  if (now - ok >= 10 * 60000) return { code: 'idle', text: 'no activity on i-CARE for ' + Math.round((now - ok) / 60000) + ' min (last at ' + hm(ok) + ')' };
  if (S.procStart > ok) return { code: 'reader_restart', text: 'the reader restarted at ' + hm(S.procStart) + ' and the saved session was not accepted' };
  return { code: 'icare_policy', text: 'i-CARE ended the session ' + Math.max(1, Math.round((now - ok) / 60000)) + ' min after the last activity (' + hm(ok) + ') – the same account signed in somewhere else, or i-CARE’s own rule' };
}
// the saved session: only the i-CARE cookies, encrypted; never in the log
const SKEY = /^[0-9a-f]{64}$/i.test(env.ICARE_SESSION_KEY || '') ? Buffer.from(env.ICARE_SESSION_KEY, 'hex') : null;
const SFILE = join(DATA, 'icare-session.bin');
let CTX = null, savedAt = 0;
async function saveSession(force = false) {
  if (!SKEY || !CTX || (!force && Date.now() - savedAt < 60000)) return; savedAt = Date.now();
  try {
    const cookies = await CTX.cookies([ICARE + '/']);
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', SKEY, iv);
    const body = Buffer.concat([c.update(JSON.stringify({ at: Date.now(), host: ICARE_HOST, cookies }), 'utf8'), c.final()]);
    writeFileSync(SFILE + '.tmp', Buffer.concat([Buffer.from('ICS1'), iv, c.getAuthTag(), body])); renameSync(SFILE + '.tmp', SFILE);
  } catch (e) { log('session not saved:', safe(e.message)); }
}
async function restoreSession() {
  if (!SKEY || !CTX || !existsSync(SFILE)) return 0;
  try {
    const b = readFileSync(SFILE); if (b.subarray(0, 4).toString() !== 'ICS1') return 0;
    const d = createDecipheriv('aes-256-gcm', SKEY, b.subarray(4, 16)); d.setAuthTag(b.subarray(16, 32));
    const o = JSON.parse(Buffer.concat([d.update(b.subarray(32)), d.final()]).toString('utf8'));
    if (o.host !== ICARE_HOST || Date.now() - o.at > 12 * 3600000) return 0;
    const ck = (o.cookies || []).filter((c) => !(c.expires > 0) || c.expires * 1000 > Date.now());
    if (ck.length) await CTX.addCookies(ck);
    return ck.length;
  } catch { log('the saved session could not be opened – a normal sign-in follows'); return 0; }
}
let hState = '', hAt = 0, done = 0, pendingEnded = null;
async function health(state, detail = '') {
  if (state === hState && !pendingEnded && Date.now() - hAt < 60000) return;
  hState = state; hAt = Date.now();
  const session = { since: iso(SESS.signedInAt), keepAlive: iso(SESS.okAt), restored: SESS.restored };
  await call('icare_health', { state, detail: safe(detail), done, session, ...(pendingEnded ? { ended: pendingEnded } : {}) }).then(() => { pendingEnded = null; }, (e) => log('health not sent:', safe(e.message)));
}
// the session is gone: remember why (sent with the next health report and with the code request)
function sessionEnded() {
  if (SESS.ended) return;   // already known (a long wait for a person must not turn it into "idle")
  if (!SESS.okAt && !SESS.prevOk) { SESS.ended = { ...endReason(), at: iso(Date.now()) }; return; }
  SESS.ended = { ...endReason(), at: iso(Date.now()) }; pendingEnded = SESS.ended;
  log('the i-CARE session ended –', SESS.ended.text);
}

class SlowLogin extends Error {}   // the sign-in did not finish in time (i-CARE slow, PC just woke up) – tried again in a few minutes
// 3 Dec 2026: i-CARE asks for a one-time code (OTP) after the password ("OTP Verification – Enter OTP – Secure your account now").
// The reader never tries to get past it: it stops (one try an hour, so no new code is sent every 5 minutes) and a PERSON signs in
// once with Sign-In-Icare.ps1 (the reader's window opens, the person types the code; the session is kept in the reader's profile).
class NeedsOtp extends Error {}
class OtpRenew extends Error {}   // a Supervisor / Admin pressed "Send a new code": sign in again from the start
const OTP_RE = /OTP\s*Verification|Enter\s*OTP|Resend\s*OTP|one[-\s]?time\s*(pass(word|code)?|code)|رمز\s*التحقق/i;
const isOtpPage = (text, url) => OTP_RE.test(String(text || '')) || /otpVerification/i.test(String(url || ''));
// Signed in = the i-CARE home page: "User Name : …", "[Log Out]", the menu – in ANY frame – and no password box. 28 Nov 2026 20:48:
// the old check (an <a> "Log Out" in the main frame, 25 s) missed a home page that arrived at second 22 after the PC woke up, and
// called a good sign-in "not accepted" (stopped for an hour). Pure function on the page text (tested in tests/regressions.mjs).
const SIGNED_IN_RE = /\[?\s*Log\s?-?\s?Out\s*\]?/i, HOME_RE = /User\s*Name\s*:|Check Eligibility|Prior Approval|Patient Information/i;
const REFUSED_RE = /invalid|incorrect|wrong|not valid|locked|disabled|password\s*(has\s*)?expired|denied|(login|sign.?in|authentication)\s*failed|غير صحيح|خطأ|مغلق/i;
function signedInText(text, hasPassword) { const t = norm(text); return !hasPassword && SIGNED_IN_RE.test(t) && HOME_RE.test(t); }
async function pageState(page) {
  let text = '', pw = false;
  for (const f of page.frames()) {
    try { const r = await f.evaluate(() => ({ t: document.body ? document.body.innerText : '', p: !!document.querySelector('input[type=password]') })); text += '\n' + r.t; pw = pw || r.p; } catch { }
  }
  return { text, pw };
}
const signedIn = async (page) => { const s = await pageState(page); return signedInText(s.text, s.pw); };
// the reliable proof: Patient Information (member search) opens with its card number field
async function searchReady(page) {
  try {
    const ok = await page.evaluate(() => { if (!window.ColdFusion || !window.ColdFusion.navigate) return false; window.ColdFusion.navigate('../Assistance/Index.cfm', 'WorkArea'); return true; });
    if (!ok) return false;
    await page.locator('#IndNbr').waitFor({ timeout: 30000 }); return true;
  } catch { return false; }
}
async function login(page) {
  if (!USER || !PASS) throw new Blocked('no i-CARE account on this PC – run Set-IcareCredential.ps1');
  await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch((e) => { throw new SlowLogin('i-CARE did not open (' + safe(e.message) + ')'); });
  // the session saved in the reader's own profile is reused – a new sign-in only when it has really expired
  for (let i = 0; i < 5; i++) { if (await signedIn(page)) { if (await searchReady(page)) { await onSignedIn(false); return; } break; } await sleep(1000); }
  { const s1 = await pageState(page); if (isOtpPage(s1.text, page.url())) {
    if (!SESS.ended) sessionEnded();
    // the code on this page expired / was refused and a person asked for a new one: i-CARE's own "Resend OTP" (what a person
    // presses); without that button, a fresh sign-in from the start
    if (SESS.wantNewCode && HEADLESS) { SESS.wantNewCode = false; if (!(await resendOtp(page))) { await CTX.clearCookies(); return login(page); } }
    await otpStep(page); await onSignedIn(true); return;
  } }
  const pw = page.locator('input[type=password]').first();
  try { await pw.waitFor({ timeout: 30000 }); } catch { if (await signedIn(page) && await searchReady(page)) { await onSignedIn(false); return; } const s0 = await pageState(page); throw new SlowLogin('the i-CARE sign-in page did not show its form' + (s0.text.trim() ? ' – the page shows: ' + safe(norm(s0.text).slice(0, 160)) : ' – the page is empty') + ' [' + safe(page.url()).slice(0, 80) + ']'); }
  sessionEnded();
  // the password makes i-CARE send a NEW code: not while the last code expired / was refused and nobody asked for a new one
  if (HEADLESS) {
    let g; try { g = await call('icare_otp_gate', {}); } catch (e) { throw new SlowLogin('Sarwa Chronic not reachable before the sign-in (' + safe(e.message) + ')'); }
    if (!g.signIn) throw new NeedsOtp(g.why || 'waiting for "Send a new code" in Sarwa Chronic');
  }
  await page.locator('input[type=text], input:not([type])').first().fill(USER);
  await pw.fill(PASS); await pw.press('Enter');
  for (let i = 0; i < 90; i++) {   // up to 90 s: i-CARE can be slow, especially right after the PC wakes up
    await sleep(1000);
    if (i % 3 === 2) { const so = await pageState(page); if (isOtpPage(so.text, page.url())) { await otpStep(page); await onSignedIn(true); return; } }
    if (await signedIn(page)) { if (await searchReady(page)) { log('signed in to i-CARE' + (i > 25 ? ' (slow: ' + i + ' s)' : '')); await onSignedIn(true); return; } throw new SlowLogin('signed in, but Patient Information did not open'); }
  }
  const s = await pageState(page);
  if (signedInText(s.text, s.pw) && await searchReady(page)) { log('signed in to i-CARE (very slow)'); await onSignedIn(true); return; }
  // refused only when the sign-in form is still there AND i-CARE shows an error; anything else is "not finished yet"
  if (s.pw && REFUSED_RE.test(s.text)) throw new Blocked('i-CARE did not accept the sign-in – the page says: ' + safe(norm(s.text).slice(0, 160)));
  throw new SlowLogin('the i-CARE sign-in did not finish in 90 s' + (s.text.trim() ? ' – the page shows: ' + safe(norm(s.text).slice(0, 120)) : ''));
}
async function onSignedIn(fresh) {
  if (fresh && CTX && CTX.pages()[0]) await settle(CTX.pages()[0]);   // (30 Dec 2026) the home page fills itself late after a sign-in and would replace the next screen
  if (fresh || !SESS.signedInAt) SESS.signedInAt = Date.now();
  if (!fresh && !SESS.okAt) SESS.restored = true;
  SESS.ended = null; markOk(); await saveSession(true);
}
const otpStep = (page) => (HEADLESS ? otpFlow(page) : waitForPerson(page));
// the visible sign-in (Sign-In-Icare.ps1): the PERSON types the one-time code in the window; up to 15 minutes
async function waitForPerson(page) {
  log('i-CARE asks for a one-time code – waiting for a person to type it in the window (up to 15 min)');
  for (let i = 0; i < 900; i++) { await sleep(1000); beat = Date.now(); if (await signedIn(page)) { if (await searchReady(page)) { log('signed in to i-CARE (one-time code entered by a person)'); return; } } }
  throw new NeedsOtp('the one-time code was not entered within 15 minutes');
}
// ---- the verification code typed in Sarwa Chronic (4 Dec 2026) ----
// A key pair is made for THIS code request only (RSA-OAEP 2048); the private key exists only in this process's memory. The
// app encrypts the code with the public key; the server holds only ciphertext, hands it over once, and deletes it. The code is
// typed into i-CARE and forgotten – never logged, saved or sent anywhere else. Nothing reads a code from email / SMS / phone.
const OTP_INPUTS = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=image]):not([disabled]):not([readonly])';
const OTP_GO = /verify|submit|confirm|continue|validate|log\s*-?\s*in|sign\s*in|^ok$|^send$|تأكيد|تحقق|دخول|متابعة/i, OTP_NOT = /resend|re-send|cancel|back|إلغاء|الغاء|إعادة|اعادة/i;
const OTP_BAD = /invalid|incorrect|wrong|not\s*valid|mismatch|does\s*not\s*match|غير\s*صحيح|خطأ|خاطئ/i, OTP_OLD = /expired|انته[تى]/i;
async function otpFrame(page) { for (const f of page.frames()) { try { const t = await f.evaluate(() => (document.body ? document.body.innerText : '')); if (isOtpPage(t, f.url())) return f; } catch { } } return page.mainFrame(); }
// the code page's form for the log / server: field kinds and button labels – never a value
async function otpFormInfo(page) {
  const f = await otpFrame(page);
  return f.evaluate((sel) => {
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const ins = [...document.querySelectorAll(sel)].filter(vis).map((i) => (i.type || 'text') + (i.maxLength > 0 && i.maxLength < 20 ? '/' + i.maxLength : ''));
    const bs = [...document.querySelectorAll('button, input[type=submit], input[type=button], a')].filter(vis).map((b) => (b.innerText || b.value || '').trim().slice(0, 20)).filter(Boolean).slice(0, 8);
    return 'inputs: ' + (ins.join(',') || 'none') + ' · buttons: ' + (bs.join(' | ') || 'none');
  }, OTP_INPUTS).then((x) => safe(x), () => 'not readable');
}
async function typeOtp(page, code) {
  const f = await otpFrame(page); const before = norm((await pageState(page)).text);
  const all = f.locator(OTP_INPUTS); const n = await all.count(); const vis = [];
  for (let i = 0; i < n && vis.length < 12; i++) { const b = all.nth(i); if (await b.isVisible().catch(() => false)) vis.push(b); }
  if (!vis.length) return { result: 'page_gone', detail: 'no box for the code on the i-CARE page' };
  const ml = await Promise.all(vis.map((b) => b.getAttribute('maxlength').catch(() => null)));
  const perDigit = vis.length >= code.length && ml.slice(0, code.length).every((m) => m === '1');
  if (perDigit) { for (let i = 0; i < code.length; i++) await vis[i].fill(code[i]); } else await vis[0].fill(code);
  // the button that sends the code – never "Resend" / "Cancel"; otherwise Enter in the box
  const btns = f.locator('button, input[type=submit], input[type=button], a'); const m = Math.min(await btns.count(), 40); let clicked = false;
  for (let i = 0; i < m && !clicked; i++) {
    const b = btns.nth(i); if (!(await b.isVisible().catch(() => false))) continue;
    const t = norm((await b.innerText().catch(() => '')) || (await b.getAttribute('value').catch(() => '')) || '');
    if (t && OTP_GO.test(t) && !OTP_NOT.test(t)) { await b.click().catch(() => { }); clicked = true; }
  }
  if (!clicked) await vis[perDigit ? code.length - 1 : 0].press('Enter').catch(() => { });
  for (let i = 0; i < 60; i++) {
    await sleep(1000); beat = Date.now();
    const s = await pageState(page); const t = norm(s.text);
    if (!isOtpPage(t, page.url())) {
      if (signedInText(t, s.pw)) return { result: 'accepted', detail: (await searchReady(page)) ? '' : 'signed in (Patient Information slow)' };
      if (s.pw) return { result: 'page_gone', detail: 'i-CARE went back to its sign-in page' + (OTP_OLD.test(t) ? ' (code expired)' : '') };
      continue;
    }
    if (i >= 2 && OTP_OLD.test(t) && (!OTP_OLD.test(before) || i >= 10)) return { result: 'expired', detail: 'i-CARE says the code has expired' };
    if (i >= 2 && OTP_BAD.test(t) && (!OTP_BAD.test(before) || i >= 10)) return { result: 'rejected', detail: 'i-CARE says the code is not correct' };
  }
  return { result: 'rejected', detail: 'i-CARE stayed on the code page (no message)' };
}
async function resendOtp(page) {
  const f = await otpFrame(page); const b = f.locator('a, button, input[type=button], input[type=submit]').filter({ hasText: /resend|re-send|إعادة\s*الإرسال|اعادة\s*ارسال/i }).first();
  if (!(await b.count()) || !(await b.isVisible().catch(() => false))) { log('no "Resend OTP" on the code page – signing in again from the start'); return false; }
  await b.click().catch(() => { }); await sleep(3000); log('asked i-CARE to send a new code ("Resend OTP")'); return true;
}
async function otpFlow(page) {
  const kp = await webcrypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['encrypt', 'decrypt']);
  const pub = await webcrypto.subtle.exportKey('jwk', kp.publicKey);
  const form = await otpFormInfo(page); const why = SESS.ended || { ...endReason(), at: iso(Date.now()) };
  log('i-CARE asks for a verification code – the code page has', form);
  let ev; try { ev = await call('icare_otp_open', { pub: { kty: pub.kty, n: pub.n, e: pub.e }, reason: why.code, reasonText: why.text, form }); }
  catch (e) { throw new SlowLogin('the code request could not reach Sarwa Chronic (' + safe(e.message) + ')'); }
  const until = Date.parse(ev.expiresAt);
  log('waiting for the code from Sarwa Chronic until', hm(until), 'Cairo');
  await health('otp_needed', 'i-CARE needs a verification code – a Supervisor / Admin enters it in Sarwa Chronic (until ' + hm(until) + ' Cairo)');
  let look = Date.now();
  for (;;) {
    beat = Date.now(); await sleep(3000);
    if (Date.now() > until + 60000) { await call('icare_otp_result', { id: ev.id, result: 'expired', detail: 'no code before ' + hm(until) }).catch(() => { }); throw new NeedsOtp('the verification code was not entered in time'); }
    let r; try { r = await call('icare_otp_take', { id: ev.id }); } catch (e) { log('code channel not reachable:', safe(e.message)); await sleep(10000); continue; }
    if (r.renew) throw new OtpRenew('a new code was asked for in Sarwa Chronic');
    if (r.gone || r.closed) throw new NeedsOtp(r.closed === 'failed' ? 'the code was refused too many times' : 'the code request was closed (' + (r.closed || 'replaced') + ')');
    if (!r.enc) {
      if (Date.now() - look > 20000) {   // a person may have typed it at the PC, or i-CARE left the code page
        look = Date.now(); const s = await pageState(page);
        if (!isOtpPage(s.text, page.url())) {
          if (signedInText(s.text, s.pw) && await searchReady(page)) { await call('icare_otp_result', { id: ev.id, result: 'person', detail: 'signed in at the Chronic PC' }).catch(() => { }); log('signed in to i-CARE (code typed at the Chronic PC)'); return; }
          if (s.pw) { await call('icare_otp_result', { id: ev.id, result: 'page_gone', detail: 'i-CARE went back to its sign-in page' }).catch(() => { }); throw new NeedsOtp('i-CARE left the code page'); }
        }
      }
      continue;
    }
    let code = '';
    try {
      const pt = await webcrypto.subtle.decrypt({ name: 'RSA-OAEP' }, kp.privateKey, Buffer.from(r.enc, 'base64'));
      const o = JSON.parse(Buffer.from(pt).toString('utf8'));
      if (o.e === ev.id && Math.abs(Date.now() - (+o.t || 0)) < 10 * 60000) code = String(o.c || '').replace(/\s+/g, '');
    } catch { }
    if (!/^[0-9A-Za-z]{4,10}$/.test(code)) { await call('icare_otp_result', { id: ev.id, result: 'error', detail: 'the code could not be opened on the Chronic PC – enter it again' }).catch(() => { }); continue; }
    const res = await typeOtp(page, code); code = '';
    log('verification code entered (by ' + safe(r.by || 'a Supervisor / Admin') + ') – i-CARE:', res.result + (res.detail ? ' – ' + safe(res.detail) : ''));
    const st = await call('icare_otp_result', { id: ev.id, result: res.result, detail: res.detail }).catch(() => ({}));
    if (res.result === 'accepted') return;
    if (res.result === 'rejected' && st.status !== 'failed') continue;
    throw new NeedsOtp(res.result === 'rejected' ? 'the code was refused too many times' : 'the code page closed (' + res.result + ')');
  }
}
// sign in, and while a person is needed WAIT here (reads stay queued, nothing fails, no new code is asked for by itself)
async function signIn(page) {
  for (;;) {
    try { await login(page); return; }
    catch (e) {
      if (e instanceof OtpRenew) { log('a new code was asked for in Sarwa Chronic – signing in again'); SESS.wantNewCode = true; continue; }
      if (!(e instanceof NeedsOtp) || !HEADLESS) throw e;
      log('waiting for a person –', safe(e.message));
      await health('otp_needed', e.message);
      for (;;) {
        beat = Date.now(); await sleep(30000);
        const g = await call('icare_otp_gate', {}).catch(() => null);
        if (g && g.signIn) { SESS.wantNewCode = true; break; }
        await health('otp_needed', (g && g.why) || e.message);
      }
    }
  }
}
// while idle: one light visit every few minutes (the home page + Patient Information, read-only) so i-CARE does not end the session
const ICARE_TEST = ICARE !== 'https://i-care.globemedegypt.com:8034';   // the simulated i-CARE: a short keep-alive may be set for the test
let KEEP_MS = ICARE_TEST && +env.ICARE_TEST_KEEP_MS > 0 ? +env.ICARE_TEST_KEEP_MS : 4 * 60000;
async function keepAlive(page) {
  if (Date.now() - SESS.okAt < KEEP_MS) return;
  if (!ICARE_TEST) call('icare_otp_gate', {}).then((g) => { if (g && g.keepAliveMin) KEEP_MS = Math.max(3, Math.min(5, +g.keepAliveMin)) * 60000; }, () => { });
  let s;
  try { await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }); s = await pageState(page); }
  catch (e) {
    if (!SESS.netFailFrom) SESS.netFailFrom = Date.now();
    log('keep-alive: i-CARE not reachable –', safe(e.message));
    await health('unreachable', 'i-CARE not reachable since ' + hm(SESS.netFailFrom) + ' Cairo (internet or i-CARE down) – the session ends after 10 min of this');
    return;
  }
  if (signedInText(s.text, s.pw) && await searchReady(page)) { markOk(); await saveSession(); return; }
  await signIn(page);
}
// rows of a page inside the signed-in i-CARE (same origin, the page's own session); null = signed out
const rowsOf = (page, url) => page.evaluate(async (u) => {
  const t = await (await fetch(u, { credentials: 'same-origin' })).text();
  if (/j_password|type=["']?password/i.test(t)) return null;
  const d = new DOMParser().parseFromString(t, 'text/html');
  return [...d.querySelectorAll('tr')].filter((tr) => !tr.querySelector('table')).map((tr) => [...tr.children].map((c) => c.textContent.replace(/\s+/g, ' ').trim()));
}, url);

// i-CARE's own words when the card is not ours (only i-CARE's fixed message is kept – never member data)
const NOT_ELIGIBLE = /adherent\s+not\s+eligible|restricted\s+to\s+user/i;
const NOT_ELIGIBLE_MSG = (txt) => { const m = txt.match(/adherent\s+not\s+eligible\s*:?\s*([A-Za-z ,.'-]{0,80}?restricted to user)?/i); return ('Adherent not eligible' + (m && m[1] ? ': ' + m[1].trim() : /restricted to user/i.test(txt) ? ': Specified adherent is restricted to user' : '')).slice(0, 120); };
// Patient Information: card number → the result area (HTML) with the member's links; null = not found; { notEligible } = not a Sarwa Life member
async function search(page, member) {
  if (!(await signedIn(page))) throw new SignedOut('signed out');
  await settle(page);   // the home page's late dashboard would replace this screen: “card not found” about a real card
  await page.evaluate(() => window.ColdFusion.navigate('../Assistance/Index.cfm', 'WorkArea'));
  try { await page.locator('#IndNbr').waitFor({ timeout: 30000 }); } catch { if (await page.locator('input[type=password]').count()) throw new SignedOut('signed out'); throw new Layout('Patient Information did not open (no card number field)'); }
  await page.fill('#Contnbr', ''); await page.fill('#txtReference', ''); await page.fill('#IndNbr', member);
  await page.click('#btnPatientInfo');
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const html = await page.locator('#WorkArea').innerHTML().catch(() => '');
    if (/AdministrativeInfo\.cfm\?indnbr=/i.test(html)) return html;
    if (await page.locator('input[type=password]').count()) throw new SignedOut('signed out');
    const txt = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
    // 5 Dec 2026: "Adherent not eligible : Specified adherent is restricted to user" = the card is not a Sarwa Life member (another insurer on GlobeMed)
    if (NOT_ELIGIBLE.test(txt)) return { notEligible: NOT_ELIGIBLE_MSG(txt) };
    if (i >= 4 && /no (record|data|result|patient)|not found|does not exist|invalid/i.test(txt)) return null;
  }
  return null;
}

async function readMember(page, member) {
  const html = await search(page, member);
  if (html && html.notEligible) return { status: 'notfound', code: 'not_eligible', error: 'i-CARE: ' + html.notEligible + ' – the card is not a Sarwa Life member', icareMsg: html.notEligible };
  if (!html) return { status: 'notfound', error: 'i-CARE Patient Information has no Administrative Info for this card number' };
  const m = html.match(/AdministrativeInfo\.cfm\?indnbr=(\d+)&(?:amp;)?contnbr=(\d+)/i);
  if (!m || m[1] !== member) return { status: 'notfound', error: 'i-CARE returned another member for this card number' };
  const rows = await rowsOf(page, '/assistance/AdministrativeInfo.cfm?indnbr=' + m[1] + '&contnbr=' + m[2]);
  if (!rows) throw new SignedOut('signed out');
  const A = parseAdmin(rows);
  if (A.missing.includes('name') || A.missing.includes('individual')) throw new Layout('Administrative Info: the usual labels (Adherent Name, Individual Number) are missing');
  if (A.admin.individual !== member) return { status: 'notfound', error: 'Administrative Info showed another member' };
  // Notice of Insurance Coverage: class of cover (In-Hospital / Out-Patient / Dental / Optical / Pharmacy)
  let classes = [];
  const cu = (html.match(/eligibility\/cov_desc\.cfm\?[^'"]+/i) || [])[0];
  if (cu) { const r2 = await rowsOf(page, '/' + cu.replace(/&amp;/g, '&')); if (r2) classes = parseClasses(r2); }
  // coverage report (limits): asked for right after the search (the report link is short-lived), checked to be this member
  let cov = null, limitsNote = '';
  for (let k = 0; k < 2 && !cov; k++) {
    if (k) await search(page, member);
    const rep = await page.evaluate(async () => { const t = await (await fetch('/assistance/DynamicCoverageDesc.cfm', { credentials: 'same-origin' })).text(); return (t.match(/location\.href\s*=\s*"([^"]+)"/) || [])[1] || ''; });
    if (!REPORTS.test(rep)) { limitsNote = 'i-CARE gave no coverage report link'; continue; }
    const res = await fetch(rep, { signal: AbortSignal.timeout(90000) });
    const buf = Buffer.from(await res.arrayBuffer());
    let C, IT; try { IT = pdfItems(buf); C = parseCoverage(IT); } catch (e) { limitsNote = 'the coverage report could not be read (' + safe(e.message) + ')'; continue; }
    // --dump <file> (test mode only): the limits area of the report (positions + text, the pages from the limits header on) for layout checks
    if (DUMP) { const { writeFileSync } = await import('node:fs'); writeFileSync(DUMP, JSON.stringify(C.cells || [])); }   // the table cells only
    if (C.cover.beneficiary !== member) { limitsNote = C.cover.beneficiary ? 'the coverage report showed another member' : 'the coverage report came back empty'; continue; }
    if (C.problems.length) { limitsNote = 'coverage report: ' + C.problems.join('; '); if (C.problems.includes('limits table not found')) await health('layout_changed', 'coverage report: the limits table (Level / Description / Financial Limit / Used / Balance) was not found'); }
    cov = C;
  }
  // the medicines approved lately (Snapshot) – what the delivery cycle must not offer twice in the same period
  let meds = null, medsNote = '';
  try { const sn = await readSnapshot(page, member, m[2]); if (sn.signedOut) throw new SignedOut('signed out'); if (sn.error) medsNote = sn.error; else meds = snapshotMeds(parseSnapshotRows(sn.rows)); }
  catch (e) { if (e instanceof SignedOut) throw e; medsNote = 'Snapshot not read (' + safe(e.message) + ')'; }
  return { status: 'done', meds, medsNote, admin: A.admin, dependants: A.dependants, exclusions: A.exclusions, notes: A.notes, limits: cov ? cov.limits : [], cover: cov ? { ...cov.cover, classes } : { classes }, limitsNote: cov ? limitsNote : (limitsNote || 'limits not available'), fetchedAt: new Date().toISOString() };
}

// 18 Dec 2026: Snapshot – the medicines i-CARE shows approved in the last 70 days (read-only: the same data call the Snapshot page
// makes when it opens; never Enter Claim, never a submit). null = could not be read (the rest of the read still counts).
async function readSnapshot(page, member, contnbr) {
  return page.evaluate(async ({ member, contnbr }) => {
    const h = await (await fetch('/common/snapshot_new.cfm?indnbr=' + member + '&contnbr=' + contnbr, { credentials: 'same-origin' })).text();
    if (/j_password|type=["']?password/i.test(h)) return { signedOut: true };
    const v = (n) => (h.match(new RegExp('id="' + n + '"[^>]*value="([^"]*)"')) || [])[1] || '';
    if (v('indnbr') !== member) return { error: 'the Snapshot page showed another member' };
    const md = (d) => String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0') + '/' + d.getFullYear();
    const to = new Date(), from = new Date(Date.now() - 70 * 864e5);
    const body = new URLSearchParams({ sEcho: '1', iColumns: '14', iDisplayStart: '0', iDisplayLength: '-1', txtStartDate: md(from), txtEndDate: md(to), dbname: v('tstdb'), contnbr: v('contnbr'), indnbr: v('indnbr'), usercode: v('usercode'), country: v('country') });
    const r = await fetch('/cfc/get_snapshot_claims.cfm', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    const t = await r.text(); try { const j = JSON.parse(t); return Array.isArray(j.aaData) ? { rows: j.aaData } : { error: 'the Snapshot answer had no table (' + r.status + ')' }; } catch { return { error: 'the Snapshot answer was not a table (' + r.status + ')' }; }
  }, { member, contnbr });
}
class TooSlow extends Error {}
const MEMBER_MS = 3 * 60000;   // the most one member may take (search + Administrative Info + coverage report)
const withTimeout = (p, ms) => { let tm; p.catch(() => { });   // the abandoned read may still fail later – never an unhandled error
  return Promise.race([p, new Promise((_, rej) => { tm = setTimeout(() => rej(new TooSlow('too slow')), ms); })]).finally(() => clearTimeout(tm)); };
let beat = Date.now();
setInterval(() => { if (Date.now() - beat > 8 * 60000) { log('watchdog: no progress for 8 min – restarting'); process.exit(3); } }, 30000);
async function main() {
  if (!SB || !TOKEN.startsWith('chp_')) { console.error('SUPABASE_URL and PORTAL_TOKEN are required (Start-IcareBridge.ps1 sets them)'); process.exit(2); }
  const test = process.argv.includes('--test') ? process.argv[process.argv.indexOf('--test') + 1] : '';
  loadLocalState();
  // (22e) an approval PDF a person downloaded goes to its case by itself – on its own clock, also while i-CARE waits for a sign-in
  if (!test && !process.argv.includes('--login')) { const look = pdfWatch({ call, dir: env.EOB_DIR || join(env.USERPROFILE || '.', 'Downloads'), log }); look(); setInterval(look, 30000).unref(); }
  const ctx = await chromium.launchPersistentContext(join(DATA, 'icare-profile'), { channel: 'chrome', headless: HEADLESS, viewport: { width: 1300, height: 900 } });
  CTX = ctx; const restored = await restoreSession(); if (restored) log('saved i-CARE session restored (' + restored + ' cookie(s))');
  if (HEADLESS) await ctx.route('**/*', (route) => (['image', 'font', 'media'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  const page = ctx.pages()[0] || await ctx.newPage();
  try {
    await signIn(page);
    if (process.argv.includes('--login')) { log('sign-in finished – the session is saved for the reader'); await ctx.close(); return; }
    if (test) {   // read-only test of one card number: prints what was found (field names, counts, limits) – nothing is sent
      const r = await readMember(page, String(test).replace(/\D/g, ''));
      const a = r.admin || {};
      console.log(JSON.stringify({ status: r.status, error: r.error, fields: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v ? (/date|start|expiry|dob/i.test(k) ? v : '[' + String(v).length + ' chars]') : '(empty)'])), dependants: (r.dependants || []).length, exclusions: (r.exclusions || []).length, limits: r.limits, cover: r.cover && { effective: r.cover.effective, expiry: r.cover.expiry, eligibility: r.cover.eligibility, classes: r.cover.classes, benefits: (r.cover.benefits || []).length }, limitsNote: r.limitsNote }, null, 1));
      await ctx.close(); return;
    }
    await health('ok', 'signed in');
    let lastMember = '';
    for (;;) {
      beat = Date.now();
      // (20 Dec 2026) a one-off READ-ONLY study asked on this PC (study-request.json in the bridge folder, never from the
      // internet): icare-study.mjs is loaded fresh each time, reads pages with GET only, and writes study-result.json here
      // (page structure only – numbers masked, no member data). Never a click on a button that saves anything.
      if (existsSync(join(DATA, 'study-request.json'))) {
        const out = join(DATA, 'study-result.json');
        try {
          const req = JSON.parse(readFileSync(join(DATA, 'study-request.json'), 'utf8')); renameSync(join(DATA, 'study-request.json'), join(DATA, 'study-request.taken.json'));
          const mod = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'icare-study.mjs')).href + '?t=' + Date.now());
          writeFileSync(out, JSON.stringify(await withTimeout(mod.run(page, req, { search, ICARE, lastMember }), 5 * 60000), null, 1));
          log('study done (read-only):', String(req.step || ''));
        } catch (e) { writeFileSync(out, JSON.stringify({ error: safe(e.message || e) })); log('study failed:', safe(e.message || e)); }
        await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
      }
      // (20 Dec 2026, 21a) the approval pull first – only when Admin › i-CARE reader › Approval pull is on (off = nothing here)
      try {
        const pj = await call('icare_pull_next', { v: 29 });
        if (pj.job) {
          log('pull', pj.job.id, pj.job.dry ? 'dry run' : pj.job.auto ? 'automatic' : 'assisted');
          const r = await withTimeout(runPull(page, pj.job, { call, search, readSnapshot, snapshotRows: (rows) => snapshotMeds(parseSnapshotRows(rows), { all: true }), ICARE, alive: () => { beat = Date.now(); }, log }), 30 * 60000)
            .catch((e) => ({ error: safe(e.message || e) }));
          log('pull', pj.job.id, 'finished', r && r.error ? safe(r.error) : (r && r.member) || '');
          // i-CARE did not answer: ask for a sign-in / a fresh page now, so the next try (5 min) finds it ready
          if (r && (r.error || r.code === 'icare_down')) { SESS.okAt = Math.min(SESS.okAt, Date.now() - KEEP_MS - 1000); await keepAlive(page).catch((e) => log('after the pull:', safe(e.message || e))); }
          else { markOk(); await saveSession(); }
          await sleep(GAP_MS); continue;
        }
      } catch (e) { log('pull queue not reachable:', safe(e.message)); }
      let jobs = [];
      try { const j = await call('icare_next', { limit: 1 }); jobs = j.jobs || []; if (j.off) { await health('ok', 'switched off in Sarwa Chronic'); await sleep(60000); continue; } }
      catch (e) { log('queue not reachable:', safe(e.message)); await sleep(60000); continue; }
      if (!jobs.length) { await keepAlive(page); await health('ok', 'idle'); await sleep(POLL_MS); continue; }
      for (const job of jobs) {
        beat = Date.now(); let r;
        for (let k = 0; ; k++) {
          try { r = await withTimeout(readMember(page, job.member), MEMBER_MS); break; }
          catch (e) {
            if (e instanceof SignedOut && k === 0) { log(job.ticket, 'signed out – signing in again'); await signIn(page); continue; }
            if (e instanceof Layout) { await health('layout_changed', e.message); r = { status: 'error', error: e.message }; break; }
            if (e instanceof TooSlow) {   // one slow member never freezes the run: reported, the page is reset, the next member goes on
              r = { status: 'error', error: 'i-CARE did not answer within ' + MEMBER_MS / 60000 + ' minutes for this member (tried again later)' };
              await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { }); break;
            }
            throw e;
          }
        }
        if (r.status === 'done') lastMember = job.member;   // (20 Dec 2026) the study uses the last member read (the number stays on this PC)
        if (r.status !== 'error') { markOk(); await saveSession(); }
        await call('icare_result', { id: job.id, ticket: job.ticket, member: job.member, ...r, error: r.error ? safe(r.error) : '' });
        done++; log(job.ticket, r.status, r.status === 'done' ? (r.limits.length + ' limit(s)' + (r.limitsNote ? ' – ' + r.limitsNote : '')) : safe(r.error));
        if (r.status !== 'error' || hState !== 'layout_changed') await health('ok', 'working');
        await sleep(GAP_MS);
      }
    }
  } catch (e) {
    const msg = safe(e.message || e);
    if (e instanceof Blocked) { await health(/no i-CARE account/.test(msg) ? 'no_account' : 'login_failed', msg); log('stopped: needs a person –', msg); await ctx.close().catch(() => { }); process.exit(10); }
    if (e instanceof NeedsOtp) { await health('login_failed', msg); log('stopped: needs a person –', msg); await ctx.close().catch(() => { }); process.exit(12); }
    if (e instanceof SlowLogin) { await health('unreachable', msg); log('sign-in not finished – trying again in 5 min:', msg); await ctx.close().catch(() => { }); process.exit(11); }
    if (e instanceof Layout) { await health('layout_changed', msg); log('stopped:', msg); await ctx.close().catch(() => { }); process.exit(10); }
    await health('unreachable', msg); log('failed:', msg); await ctx.close().catch(() => { }); process.exit(4);
  }
}
main().then(() => process.exit(0), (e) => { log('crashed:', safe(e && e.stack || e)); process.exit(5); });
