// End-to-end test of the i-CARE approval pull (20 Dec 2026, 21a) on the SIMULATED i-CARE (tests/icare-mock.mjs, 127.0.0.1)
// with a fake Sarwa Chronic in this process. Nothing here touches the real i-CARE, Supabase, a member or a phone.
//   node tests/icare-pull-e2e.mjs <folder with node_modules/playwright>
import path from 'node:path'; import { pathToFileURL, fileURLToPath } from 'node:url';
import { startMock } from './icare-mock.mjs';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(pathToFileURL(path.join(process.argv[2], 'node_modules', 'playwright', 'index.mjs')).href);
const { runPull, rowsFp, approvedSince, pulledRows } = await import(pathToFileURL(path.join(root, 'tools/portal-bridge/icare-pull.mjs')).href);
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
{
  const row = (when, code, ss, st = 'approved/ Submitted') => ['Chronic', 'P', 'I', 'X1-ITEM', '3', '3', st, 'Approved', 'D', when, ss, '', '<a>View</a>',
    "<a onclick='printReceiptOnFinish1(" + ['https://r/rw', 'k', 'U', ss, '020', '1', code, 'db', 'U', '2', '9'].map((x) => '"' + x + '"').join(',') + ");'>Print</a>"];
  const P = pulledRows([row('2026-12-20 12:31:44.0', 'P1', '141'), row('2026-12-20 12:00:00.0', 'P1', '140'), row('2026-12-20 12:40:00.0', 'P2', '142'), row('2026-12-20 12:41:00.0', 'P1', '143', 'rejected')], 'P1', '2026-12-20 12:30:00');
  ok(P.length === 1 && P[0].ssnbr === '141' && P[0].qty === 3 && P[0].print.npcod === 'P1' && P[0].print.network === 'https://r/rw', 'Snapshot rows: only this pharmacy, since ✓, not rejected – with the SSNBR and the Print details');
}

// 1. DRY RUN: to the medicines screen, ✗, nothing approved
let S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ dry: true }), h(S));
ok(S.results[0] && S.results[0].status === 'skipped' && /dry run – ✗ pressed/.test(S.results[0].error), 'dry run ends "skipped – dry run – ✗ pressed"');
ok(M.st.approved.length === 0 && M.st.cancelled === 1, 'dry run: ✗ pressed, nothing approved in i-CARE');
ok(S.waitingRows && S.waitingRows.length === 2 && S.waitingRows[0].name === 'AMLODIPINE 5MG 30 TAB' && S.waitingRows[1].qty === 60 && S.waitingRows[1].presc === 60 && S.waitingRows[1].unit === 'Tab' && S.waitingRows[0].claimed === 120 && S.waitingRows[1].max === 60, 'the medicines rows are read (name, prescribed + unit, amount, quantity, most allowed)');
ok(M.st.next && M.st.next.m === '55123456' && M.st.next.p === 'P123' && M.st.next.r === '96', 'Enter Claim: the card, the pharmacy picked by its code (one match), Reasons IN Patient- Prior Approval');
ok(['1 enter claim', '2 already prepared', '3 posted prescription', '4 medicines'].every((s) => S.steps.includes(s)), 'a picture of every screen: ' + S.steps.join(' · '));

// 2. ASSISTED: the agent cancels → ✗
S = server(() => ({ status: 'cancel' }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && M.st.approved.length === 0 && M.st.cancelled === 2, 'the agent cancelled → ✗, nothing approved');

// 3. ASSISTED: the agent approves another screen (old fingerprint) → ✗, nothing approved
S = server(() => ({ status: 'approved', fp: 'r2-old', qty: [30, 60] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && M.st.approved.length === 0, 'a ✓ on another screen (fingerprint) is refused – nothing approved');

// 4. quantities i-CARE would refuse → ✗ before ✓
S = server((s) => ({ status: 'approved', fp: s.fp, qty: [31, 0] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && /must be 0 … 30/.test(S.results[0].error) && M.st.approved.length === 0, 'more than prescribed → ✗, nothing approved');
S = server((s) => ({ status: 'approved', fp: s.fp, qty: [0, 0] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'cancelled' && /every quantity is 0/.test(S.results[0].error) && M.st.approved.length === 0, 'all 0 → ✗, nothing approved');

// 5. ASSISTED: the agent approves THIS screen with one item at 0 → ✓ once; the Snapshot gives the SSNBR; the EOB from i-CARE's window
S = server((s) => ({ status: 'approved', fp: s.fp, qty: [30, 0] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'done' && M.st.approved.length === 1 && M.st.approved[0] === '30,0', '✓ pressed once, with the agent’s quantities (30, 0)');
ok(S.results[0].ssnbr === '141035001' && /^JVBERi/.test(S.results[0].eob || '') && !S.results[0].error, 'the SSNBR (from the Snapshot) and the EOB PDF (from i-CARE’s window) are sent');
ok(S.steps.includes('6 approved'), 'a picture of the answer');

// 6. the EOB window fails → the EOB the way "Print" in the Snapshot does it
M.st.snapshot.splice(0); M.st.eobWindowFails = true;
S = server((s) => ({ status: 'approved', fp: s.fp, qty: [30, 60] }));
await runPull(page, job(), h(S));
ok(S.results[0].status === 'done' && S.results[0].ssnbr === '141035002' && /^JVBERi/.test(S.results[0].eob || '') && M.st.eobAsked.includes('141035002'), 'EOB window failed → the EOB by Print with the SSNBR');
M.st.eobWindowFails = false;

// 7. already approved this period → nothing pulled
S = server(() => ({ status: 'waiting' }));
const before = M.st.next; M.st.next = null;
const h7 = { ...h(S), snapshotRows: () => [{ code: 'X', date: '05/12/2026' }] };
await runPull(page, job(), h7);
ok(S.results[0].status === 'skipped' && /already has an approval/.test(S.results[0].error) && M.st.next === null && M.st.approved.length === 2, 'an approval of this period in the Snapshot → skipped before Enter Claim');
M.st.next = before; M.st.snapshot.splice(0);

// 8. a pharmacy code that Provider search does not know → failed, nothing pressed
S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ code: 'ZZ9' }), h(S));
ok(S.results[0].status === 'failed' && /was not found/.test(S.results[0].error) && M.st.approved.length === 2, 'unknown pharmacy code → failed, nothing approved');

// 9. a list with an ended pharmacy (Enddate) and the active one → the active one
S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ code: 'P555', dry: true }), h(S));
ok(S.results[0].status === 'skipped' && M.st.next.p === 'P555', 'Provider search list: the active pharmacy is picked, the ended one skipped');

// 10. a card with no posted prescription (no "already prepared" box) → failed, nothing pressed
S = server(() => ({ status: 'waiting' }));
await runPull(page, job({ member: '56123456' }), h(S));
ok(S.results[0].status === 'failed' && /no posted chronic prescription/.test(S.results[0].error) && M.st.approved.length === 2, 'nothing posted → failed before the medicines screen');

// 11. i-CARE signed out while the agent decided → ✓ answered with the sign-in page → failed "NOT saved" (last test: it ends the session)
S = server(async (s) => { if (!s.dropped) { s.dropped = true; await fetch(M.url + '/__ctl/drop'); } return { status: 'approved', fp: s.fp, qty: [30, 60] }; });
await runPull(page, job(), h(S));
ok(S.results[0].status === 'failed' && /signed out/.test(S.results[0].error) && /NOT saved/.test(S.results[0].error) && M.st.approved.length === 2, 'i-CARE signed out at ✓ → failed, NOT saved');

await browser.close(); M.close();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
