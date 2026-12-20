// End-to-end test of the i-CARE approval pull (20 Dec 2026, 21a) on the SIMULATED i-CARE (tests/icare-mock.mjs, 127.0.0.1)
// with a fake Sarwa Chronic in this process. Nothing here touches the real i-CARE, Supabase, a member or a phone.
//   node tests/icare-pull-e2e.mjs <folder with node_modules/playwright>
import path from 'node:path'; import { pathToFileURL, fileURLToPath } from 'node:url';
import { startMock } from './icare-mock.mjs';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(pathToFileURL(path.join(process.argv[2], 'node_modules', 'playwright', 'index.mjs')).href);
const { runPull, rowsFp, approvedSince } = await import(pathToFileURL(path.join(root, 'tools/portal-bridge/icare-pull.mjs')).href);
const { parseSnapshotRows, snapshotMeds } = await import(pathToFileURL(path.join(root, 'tools/portal-bridge/icare-parse.mjs')).href);
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS', m); } else { fail++; console.log('FAIL', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const M = await startMock();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await (await browser.newContext()).newPage();
await page.goto(M.url + '/'); await page.fill('input[name=u]', 'test'); await page.fill('input[name=p]', 'test'); await page.click('button');
await page.fill('input[name=otp]', M.st.code); await page.click('button'); await page.waitForSelector('#WorkArea', { state: 'attached' });

// the bridge's own search / Snapshot reads (same code as icare-bridge.mjs)
async function search(page, member) {
  await page.evaluate(() => window.ColdFusion.navigate('../Assistance/Index.cfm', 'WorkArea')); await page.locator('#IndNbr').waitFor({ timeout: 10000 });
  await page.fill('#IndNbr', member); await page.click('#btnPatientInfo');
  for (let i = 0; i < 10; i++) { await sleep(300); const h = await page.locator('#WorkArea').innerHTML(); if (/AdministrativeInfo\.cfm\?indnbr=/i.test(h)) return h; }
  return null;
}
async function readSnapshot(page, member) {
  return page.evaluate(async (member) => {
    const h = await (await fetch('/common/snapshot_new.cfm?indnbr=' + member)).text(); const v = (n) => (h.match(new RegExp('id="' + n + '"[^>]*value="([^"]*)"')) || [])[1] || '';
    if (v('indnbr') !== member) return { error: 'another member' };
    const t = await (await fetch('/cfc/get_snapshot_claims.cfm', { method: 'POST' })).text(); return { rows: JSON.parse(t).aaData };
  }, member);
}
// the fake server: records every call; the "agent" answers the poll
function server(answer) {
  const S = { steps: [], results: [], polls: 0, waitingRows: null };
  S.call = async (action, b = {}) => {
    if (action === 'icare_pull_step') { S.steps.push(b.step); if (b.rows) { S.waitingRows = b.rows; S.fp = b.fp; } return { ok: true }; }
    if (action === 'icare_pull_poll') { S.polls++; return answer(S); }
    if (action === 'icare_pull_result') { S.results.push(b); return { ok: true }; }
    throw new Error('unexpected ' + action);
  };
  return S;
}
const h = (S) => ({ call: S.call, search, readSnapshot, snapshotRows: (rows) => snapshotMeds(parseSnapshotRows(rows)), ICARE: M.url, alive: () => { }, log: () => { } });
const job = (x) => ({ id: 1, member: '55123456', code: 'P123', items: [], mtype: 'posted', dry: false, auto: false, since: '2026-12-01', waitMin: 1, ...x });

// pure parts
ok(rowsFp([{ name: 'A', presc: 30, claimed: 30, qty: 30 }]) === rowsFp([{ name: ' a ', presc: 30, claimed: 30, qty: 30 }]) && rowsFp([{ name: 'A', qty: 30 }]) !== rowsFp([{ name: 'A', qty: 20 }]), 'the fingerprint follows names and quantities');
ok(approvedSince([{ date: '19/12/2026' }, { date: '20/11/2026' }], '2026-12-01').length === 1, 'approved since the period start (dd/mm/yyyy dates)');

// 1. DRY RUN: to the medicines screen, ✗, nothing approved
let S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ dry: true }), h(S));
ok(S.results[0] && S.results[0].status === 'skipped' && /dry run/.test(S.results[0].error), 'dry run ends "skipped – dry run"');
ok(M.st.approved.length === 0 && M.st.cancelled === 1, 'dry run: ✗ pressed, nothing approved in i-CARE');
ok(S.waitingRows && S.waitingRows.length === 2 && S.waitingRows[0].name === 'AMLODIPINE 5MG 30 TAB' && S.waitingRows[1].qty === 60 && S.waitingRows[1].presc === 60, 'the medicines rows are read (name, prescribed, quantity)');
ok(M.st.next && M.st.next.m === '55123456' && M.st.next.p === '9001' && M.st.next.r === '7', 'Enter Claim: the card, the pharmacy from Provider search (code P123), the reason IN Patient – Prior Approval');
ok(['1 enter claim', '3 posted prescription', '4 medicines'].every((s) => S.steps.includes(s)), 'a picture of every screen: ' + S.steps.join(' · '));

// 2. ASSISTED: the agent cancels → ✗
S = server(() => ({ status: 'cancel' }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && M.st.approved.length === 0 && M.st.cancelled === 2, 'the agent cancelled → ✗, nothing approved');

// 3. ASSISTED: the agent approves another screen (old fingerprint) → ✗, nothing approved
S = server(() => ({ status: 'approved', fp: 'r2-old', qty: [30, 60] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && M.st.approved.length === 0, 'a ✓ on another screen (fingerprint) is refused – nothing approved');

// 4. ASSISTED: the agent approves THIS screen with one item at 0 → ✓ once, EOB + approval number
S = server((s) => ({ status: 'approved', fp: s.fp, qty: [30, 0] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'done' && M.st.approved.length === 1 && M.st.approved[0] === '30,0', '✓ pressed once, with the agent’s quantities (30, 0)');
ok(S.results[0].ssnbr === '55667788' && /^JVBERi/.test(S.results[0].eob || ''), 'the approval number and the EOB PDF are sent');

// 5. already approved this period → nothing pulled
M.st.snapshot.push(['', '', '', '', '', '', '', '', '', '']);   // shape depends on the parser – use a real-looking row below instead
M.st.snapshot.length = 0;
S = server(() => ({ status: 'waiting' }));
const before = M.st.next; M.st.next = null;
const h5 = { ...h(S), snapshotRows: () => [{ code: 'X', date: '05/12/2026' }] };
await runPull(page, job(), h5);
ok(S.results[0].status === 'skipped' && /already has an approval/.test(S.results[0].error) && M.st.next === null && M.st.approved.length === 1, 'an approval of this period in the Snapshot → skipped before Enter Claim');
M.st.next = before;

// 6. a pharmacy code that Provider search does not know → failed, nothing pressed
S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ code: 'ZZ9' }), h(S));
ok(S.results[0].status === 'failed' && /was not found/.test(S.results[0].error) && M.st.approved.length === 1, 'unknown pharmacy code → failed, nothing approved');

await browser.close(); M.close();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
