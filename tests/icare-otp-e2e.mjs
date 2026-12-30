// End-to-end test of the i-CARE verification code typed in Sarwa Chronic (4 Dec 2026).
// TEST project + SIMULATED i-CARE only (tests/icare-mock.mjs on 127.0.0.1): the real reader (icare-bridge.mjs) runs headless in
// its own temporary profile; this script plays the Supervisor (the app's own otpEncrypt, sent with the TEST bridge token).
//   node tests/icare-otp-e2e.mjs <test-supabase-url> <file with the TEST bridge token> <folder with node_modules/playwright>
// Nothing here touches the real i-CARE, the production project, a member or a real phone.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto'; import { fileURLToPath } from 'node:url';
import { startMock } from './icare-mock.mjs';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [SB, tokenFile, modDir] = process.argv.slice(2);
if (!/^https:\/\/znoqhqqfwwshmqzhfqpt\.supabase\.co$/.test(SB || '')) { console.error('TEST project only'); process.exit(2); }
const TOKEN = fs.readFileSync(tokenFile, 'utf8').trim();
const app = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const enc0 = app.slice(app.indexOf('async function otpEncrypt'), app.indexOf('\nasync function otpRefresh'));
const { otpEncrypt } = new Function(enc0 + '\nreturn { otpEncrypt };')();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const ts = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(4) + 's';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log(ts(), 'PASS', m); } else { fail++; console.log(ts(), 'FAIL', m); } };
async function portal(body) {
  const r = await fetch(SB + '/functions/v1/portal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status); return j;
}
const status = () => portal({ action: 'otp_status' });
async function until(fn, ms, what) { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) { console.log(ts(), 'timeout:', what); return null; } await sleep(2000); } }
// each submit remembers the last result it saw; resultAfter waits for a NEW result (not the one before)
let LAST = '';
const submit = async (o, code) => { const s = (await status()).otp; LAST = (s && s.lastResult && s.lastResult.at) || ''; return portal({ action: 'otp_submit', id: o.id, enc: await otpEncrypt(o, code) }); };
const resultAfter = () => until(async () => { const s = (await status()).otp; return s && s.lastResult && s.lastResult.at !== LAST && !['submitted', 'checking'].includes(s.status) ? s : null; }, 120000, 'result');

// ---- the simulated i-CARE and the reader in a temporary folder ----
const mock = await startMock({ idleMs: 45000 });
const mst = () => fetch(mock.url + '/__ctl/state').then((r) => r.json());
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'icare-otp-e2e-'));
for (const f of ['icare-bridge.mjs', 'icare-parse.mjs', 'icare-pull.mjs', 'icare-pdf.mjs']) fs.copyFileSync(path.join(root, 'tools/portal-bridge', f), path.join(work, f));
fs.symlinkSync(path.join(modDir, 'node_modules'), path.join(work, 'node_modules'), 'junction');
const KEY = randomBytes(32).toString('hex'); const logFile = path.join(work, 'reader.log');
let child = null;
function startReader() {
  child = spawn(process.execPath, ['icare-bridge.mjs'], { cwd: work, env: { ...process.env, SUPABASE_URL: SB, PORTAL_TOKEN: TOKEN, ICARE_USER: 'mock-user', ICARE_PASS: 'mock-pass-not-real', BRIDGE_DIR: work, EOB_DIR: work, HEADLESS: '1', ICARE_TEST_URL: mock.url, ICARE_TEST_KEEP_MS: '8000', ICARE_SESSION_KEY: KEY, NODE_USE_SYSTEM_CA: '1' } });
  const out = fs.createWriteStream(logFile, { flags: 'a' }); child.stdout.pipe(out); child.stderr.pipe(out);
}
async function stopReader() { if (!child) return; child.kill(); await sleep(6000); child = null; }
const readerLog = () => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';

try {
  await portal({ action: 'otp_config', notify: 'otp-test-1@example.test; otp-test-2@example.test', waitMin: 10, maxTries: 3, keepAliveMin: 3 });
  const before = (await status()).otp;
  // 1. i-CARE asks for a code → an event with a public key, one email, the reader waits (reads stay queued)
  startReader();
  const e1 = await until(async () => { const s = (await status()).otp; return s && s.id !== (before && before.id) && s.status === 'waiting' ? s : null; }, 120000, 'first code request');
  ok(!!e1 && e1.pub && e1.pub.n.length > 300 && !('enc' in e1) && (await mst()).otpSent === 1, '1 OTP requested: the reader waits on the code page, an event with a fresh public key (no ciphertext shown), 1 code sent');
  ok(!!e1 && !!e1.notified && e1.notifiedTo === 2 && e1.reason === 'first', '1 one email to the two named people (test addresses), reason "first sign-in"');
  // 2. a wrong code: refused, retry allowed without a restart
  let at = Date.now(); await submit(e1, '000000' === (await mst()).code ? '111111' : '000000');
  let twice = ''; try { await submit(e1, '123123'); } catch (e) { twice = e.message; }
  ok(/just entered|wait/i.test(twice), '2 a second code while the first is checked is refused ("' + twice + '")');
  let r2 = await resultAfter(at);
  ok(!!r2 && r2.status === 'waiting' && r2.tries === 1 && r2.lastResult.result === 'rejected', '2 wrong code: i-CARE refused it, 1 of 3 used, still waiting (no restart)');
  // 3. the right code (the "phone" = the simulator) → accepted, the reader goes on
  at = Date.now(); await submit(r2 || e1, (await mst()).code);
  const r3 = await resultAfter(at);
  ok(!!r3 && r3.status === 'accepted' && (await mst()).otpOk === 1, '3 right code: accepted, i-CARE signed in');
  const h3 = await until(async () => { const s = await status(); return s.reader.state === 'ok' ? s : null; }, 60000, 'reader ok');
  ok(!!h3 && !!h3.reader.session && !!h3.reader.session.since, '3 the reader reports "signed in" with its session');
  ok(!readerLog().includes((await mst()).code), '3 the code is nowhere in the reader log');
  // reads that waited during the code (2 TEST queue rows, members 90000001 / 90000002, asked in that order) go on, in order
  const q3 = await until(async () => { const m = await mst(); return m.searches.includes('90000002') ? m : null; }, 240000, 'queued reads');
  ok(!!q3 && q3.searches.indexOf('90000001') >= 0 && q3.searches.indexOf('90000001') < q3.searches.indexOf('90000002'), '3 the reads that waited go on by themselves, in the order they were asked (' + (q3 ? q3.searches.join(', ') : 'none') + ')');
  // 4. idle 100 s with i-CARE ending idle sessions after 45 s: the keep-alive holds it, no new code
  const hits0 = (await mst()).homeHits; await sleep(100000); const m4 = await mst();
  ok(m4.otpSent === 1 && m4.sessions.includes('in') && m4.homeHits > hits0, '4 keep-alive: 100 s idle (i-CARE idle limit 45 s) – still signed in, no new code (' + (m4.homeHits - hits0) + ' keep-alive visits)');
  // 5. "PC restart": the reader and its browser stop; the saved (encrypted) session is restored – no code
  await stopReader(); startReader();
  await until(async () => /saved i-CARE session restored/.test(readerLog()) && (await status()).reader.state === 'ok', 90000, 'restored');
  await sleep(15000); const m5 = await mst();
  ok(/saved i-CARE session restored/.test(readerLog()) && m5.otpSent === 1 && m5.logins === 1, '5 reader / PC restart: the encrypted session is restored, no new sign-in, no new code');
  ok(fs.existsSync(path.join(work, 'icare-session.bin')) && !fs.readFileSync(path.join(work, 'icare-session.bin')).includes('sid'), '5 the saved session file is encrypted (no cookie name readable)');
  // 6. i-CARE ends the session itself → the reader finds out at the next keep-alive, says why, asks once (no second email in 20 min)
  await fetch(mock.url + '/__ctl/drop');
  const e6 = await until(async () => { const s = (await status()).otp; return s && s.id !== e1.id && s.status === 'waiting' ? s : null; }, 120000, 'second code request');
  ok(!!e6 && e6.reason === 'icare_policy' && (await mst()).otpSent === 2, '6 session ended by i-CARE: a new code request, reason "i-CARE ended the session although it was in use"');
  ok(!!e6 && e6.notified === e1.notified, '6 no second email within 20 minutes');
  // 7. three wrong codes → stopped to protect the account; nothing more is typed, no new code by itself
  for (let i = 0; i < 3; i++) { at = Date.now(); const s = (await status()).otp; await submit(s, '00000' + i === (await mst()).code ? '99999' + i : '00000' + i); await resultAfter(at); }
  const r7 = (await status()).otp; await sleep(70000); const m7 = await mst();
  ok(r7.status === 'failed' && r7.tries === 3 && m7.otpSent === 2 && m7.otpBad === 4, '7 three wrong codes: stopped (failed), no further code typed or asked for');
  const g7 = await portal({ action: 'icare_otp_gate' });
  ok(g7.signIn === false && /refused/.test(g7.why), '7 the reader may not sign in again until a person asks ("' + g7.why + '")');
  // 8. "Send a new code" → a new sign-in, a new code; an EXPIRED code typed → expired
  await portal({ action: 'otp_renew' });
  const e8 = await until(async () => { const s = (await status()).otp; return s && s.id !== e6.id && s.status === 'waiting' ? s : null; }, 120000, 'renewed request');
  ok(!!e8 && e8.reason === 'renew' && e8.renewOf === 'bridge token' && (await mst()).otpSent === 3, '8 Send a new code: the reader signs in again, i-CARE sends a new code');
  await fetch(mock.url + '/__ctl/expire-code'); at = Date.now(); await submit(e8, (await mst()).code);
  const r8 = await resultAfter(at);
  ok(!!r8 && r8.status === 'expired', '8 a code typed after i-CARE expired it: "expired" (asks for a new one)');
  // 9. nobody enters the code: the request expires after 10 min, ONE email only, nothing fails, no new code by itself
  await portal({ action: 'otp_renew' });
  const e9 = await until(async () => { const s = (await status()).otp; return s && s.id !== e8.id && s.status === 'waiting' ? s : null; }, 120000, 'request 4');
  ok(!!e9 && (await mst()).otpSent === 4, '9 a new request (code 4 sent) – now nobody enters it');
  const r9 = await until(async () => { const s = (await status()).otp; return s && s.id === e9.id && s.status === 'expired' ? s : null; }, 13 * 60000, 'expiry');
  await sleep(90000); const m9 = await mst(); const s9 = await status();
  ok(!!r9 && m9.otpSent === 4 && s9.reader.state === 'otp_needed', '9 nobody entered it: expired after 10 min, the reader waits ("otp_needed"), no new code by itself');
  // 10. reads resume in order after the code
  await portal({ action: 'otp_renew' });
  const e10 = await until(async () => { const s = (await status()).otp; return s && s.id !== e9.id && s.status === 'waiting' ? s : null; }, 120000, 'request 5');
  at = Date.now(); await submit(e10, (await mst()).code); const r10 = await resultAfter(at);
  ok(!!r10 && r10.status === 'accepted', '10 the code entered after the long wait: signed in again');
  const hist = (await status()).history.map((h) => h.status).slice(0, 5).join(',');
  ok(/accepted,expired,expired,failed,accepted/.test(hist), '10 the history shows every request: ' + hist);
} catch (e) { fail++; console.log(ts(), 'ERROR', e.message); }
finally {
  await stopReader(); mock.close();
  console.log('\n--- reader log ---\n' + readerLog().split('\n').slice(-60).join('\n'));
  console.log(`\n${pass} passed, ${fail} failed (work folder ${work})`); process.exit(fail ? 1 : 0);
}
