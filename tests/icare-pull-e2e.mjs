// End-to-end test of the i-CARE approval withdrawal (21a; 22a: only the agreed items) on the SIMULATED i-CARE (tests/icare-mock.mjs,
// 127.0.0.1) with the REAL server code of the pull (pullCheck / pullStep / pullPoll from the portal function, on a fake database row).
// Nothing here touches the real i-CARE, Supabase, a member or a phone. Each group has its own i-CARE and browser window; they run together.
//   node tests/icare-pull-e2e.mjs <folder with node_modules/playwright>
import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL, fileURLToPath } from 'node:url'; import { stripTypeScriptTypes } from 'node:module';
import { startMock } from './icare-mock.mjs';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), src = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const { chromium } = await import(pathToFileURL(path.join(process.argv[2], 'node_modules', 'playwright', 'index.mjs')).href);
const { cleanErr, isNetErr, runPull, rowsFp, approvedSince, pulledRows, typedWrong, newApprovals } = await import(pathToFileURL(path.join(root, 'tools/portal-bridge/icare-pull.mjs')).href);
const { parseSnapshotRows, snapshotMeds } = await import(pathToFileURL(path.join(root, 'tools/portal-bridge/icare-parse.mjs')).href);
const MATCH = await import('data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(src('supabase/functions/portal/pull-match.ts'))));
const portal = src('supabase/functions/portal/index.ts'), cut = (a, b) => portal.slice(portal.indexOf(a), portal.indexOf(b, portal.indexOf(a)));
const SERVER = stripTypeScriptTypes(cut('const pullItems =', '// the last question before ✓'));
let pass = 0, fail = 0; const ok = (c, m, x) => { if (c) { pass++; console.log('PASS', m); } else { fail++; console.log('FAIL', m, x === undefined ? '' : JSON.stringify(x).slice(0, 400)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();

// pure parts
ok(rowsFp([{ name: 'A', presc: 30, claimed: 30, qty: 30 }]) === rowsFp([{ name: ' a ', presc: 30, claimed: 30, qty: 30 }]) && rowsFp([{ name: 'A', qty: 30 }]) !== rowsFp([{ name: 'A', qty: 20 }]), 'the fingerprint follows names and quantities');
{ const B = [{ name: 'A TAB', qty: 1 }, { name: 'B TAB', qty: 3 }];
  ok(typedWrong(B, [{ name: 'a tab', qty: 0 }, { name: 'B TAB', qty: 3 }], [0, 3]) === '' && /"A TAB" shows 1 instead of 0/.test(typedWrong(B, B, [0, 3])) && /changed/.test(typedWrong(B, [B[1], B[0]], [3, 1])) && /changed/.test(typedWrong(B, null, [0, 3])) && /changed/.test(typedWrong(B, [B[0]], [1])), 'typed quantities: right only when every box shows what was asked'); }
{ const F = (x) => rowsFp([{ name: 'A', code: 'A1', unit: 'Box', presc: 3, claimed: 9, qty: 3, max: 3, ...x }]); ok(new Set([F({}), F({ code: 'A2' }), F({ unit: 'Strip' }), F({ max: 2 })]).size === 4, 'the fingerprint follows the code, the unit and the most allowed too');
  const r = (ss, q, st = 'Approved') => ['C', 'Ph', '', 'X1-ITEM', '3', String(q), 'approved', st, '', '2026-12-28', ss, '', '', ''];
  ok(newApprovals([r('1', 3)], [r('1', 3)]).length === 0 && newApprovals([r('1', 3)], [r('1', 3), r('2', 3)]).length === 1 && newApprovals([], [r('1', 0), r('2', 3, 'Not Approved')]).length === 0 && newApprovals([r('1', 3, 'Pending')], [r('1', 3)]).length === 1 && newApprovals(null, null).length === 0, 'second Snapshot: only a new approval counts'); }
ok(approvedSince([{ date: '19/12/2026' }, { date: '20/11/2026' }], '2026-12-01').length === 1, 'approved since the period start (dd/mm/yyyy dates)');
{
  const row = (when, code, ss, st = 'approved/ Submitted') => ['Chronic', 'P', 'I', 'X1-ITEM', '3', '3', st, 'Approved', 'D', when, ss, '', '<a>View</a>',
    "<a onclick='printReceiptOnFinish1(" + ['https://r/rw', 'k', 'U', ss, '020', '1', code, 'db', 'U', '2', '9'].map((x) => '"' + x + '"').join(',') + ");'>Print</a>"];
  const P = pulledRows([row('2026-12-20 12:31:44.0', 'P1', '141'), row('2026-12-20 12:00:00.0', 'P1', '140'), row('2026-12-20 12:40:00.0', 'P2', '142'), row('2026-12-20 12:41:00.0', 'P1', '143', 'rejected')], 'P1', '2026-12-20 12:30:00');
  ok(P.length === 1 && P[0].ssnbr === '141' && P[0].qty === 3 && P[0].print.npcod === 'P1' && P[0].print.network === 'https://r/rw', 'Snapshot rows: only this pharmacy, since ✓, not rejected – with the SSNBR and the Print details');
}

ok(cleanErr(new Error('frame.click: Timeout 10000ms\n \u001b[2m- waiting for card 55123456\u001b[22m')) === 'frame.click: Timeout 10000ms\n - waiting for card #' && !isNetErr('frame.click: Timeout 10000ms exceeded') && isNetErr('icare_pull_step: fetch failed (Sarwa Chronic not reachable)'), '29b: a slow i-CARE screen is not called “Sarwa Chronic not reachable”');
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
const AML = { n: 0, medicine: 'AMLODIPINE 5MG 30 TABS', med_code: 'AML5', qty: 30, qty_type: 'Tab' }, MET = { n: 1, medicine: 'METFORMIN 500 MG 50 TAB', med_code: 'MET5', qty: 60, qty_type: 'Tab' };
const browser = await chromium.launch({ channel: 'chrome', headless: true });
// one i-CARE + one signed-in window. run(job, agent, x): agent(row) answers when the row waits; x.gate / x.snap replace a call
async function world(fn) {
  const M = await startMock(), page = await (await browser.newContext()).newPage();
  await page.goto(M.url + '/'); await page.fill('input[name=u]', 'test'); await page.fill('input[name=p]', 'test'); await page.click('button');
  await page.fill('input[name=otp]', M.st.code); await page.click('button'); await page.waitForSelector('#WorkArea', { state: 'attached' });
  const run = async (j = {}, agent = null, x = {}) => {
    const row = { id: 1, status: 'preparing', dry: !!j.dry, mode: j.auto ? 'auto' : 'assisted', items: j.items || [AML, MET], others: j.others || [], steps: [], pharmacy_id: 9 }, pharm = { icare_name: x.known === undefined ? 'Wasfy Pharmacy' : x.known };
    const db = { from: (t) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: JSON.parse(JSON.stringify(t === 'dlv_provider' ? pharm : row)) }) }) }), update: (u) => ({ eq: async () => { Object.assign(row, u); return {}; } }) }), storage: { from: () => ({ upload: async () => ({}) }) } };
    const srv = new Function('db', 'str', 'nowIso', 'BUCKET', 'pullMatch', 'pullHave', SERVER + '\nreturn { pullCheck, pullStep, pullPoll };')(db, (v, n) => String(v ?? '').slice(0, n), () => new Date().toISOString(), 'b', MATCH.pullMatch, MATCH.pullHave);
    const S = { row, steps: [], result: null, gates: 0, page }; if (x.reload) { await page.reload(); await page.waitForSelector('#WorkArea', { state: 'attached' }); } if (x.cover !== undefined) await page.addInitScript((c) => { window.mockCover = c[0]; window.mockCoverMs = c[1]; }, [x.cover, x.coverMs || 100]).then(() => page.reload()).then(() => page.waitForSelector('#WorkArea', { state: 'attached' }));
    const call = async (action, b = {}) => {
      if (action === 'icare_pull_check') return x.check ? x.check(b) : srv.pullCheck(b);
      if (action === 'icare_pull_step') { S.steps.push(b.step); if (x.step) await x.step(b); return srv.pullStep(b); }
      if (action === 'icare_pull_poll') { if (row.status === 'waiting' && agent) await agent(row); return srv.pullPoll(b); }
      if (action === 'icare_pull_gate') { S.gates++; if (x.gate) return x.gate(b); const bad = row.rows.some((r, k) => b.qty[k] > 0 && (r.m === 'other' || (row.mode === 'auto' && (r.m !== 'agreed' || b.qty[k] > r.want)))); return bad ? { ok: false, code: 'not_agreed', why: 'not agreed by the member' } : { ok: true }; }   // the database's rule, tested on its own (SQL)
      if (action === 'icare_pull_result') { if (S.result) throw new Error('two results'); S.result = b; return { ok: true }; }
      throw new Error('unexpected ' + action);
    };
    await runPull(page, { id: 1, member: '55123456', code: 'P123', items: row.items, others: row.others, mtype: 'posted', dry: false, auto: false, since: '2026-12-01', waitMin: 1, ...j }, { call, search, readSnapshot: x.snap || readSnapshot, snapshotRows: (rows) => snapshotMeds(parseSnapshotRows(rows), { all: true }), ICARE: M.url, alive: () => { }, log: () => { }, snapMs: 2500 });
    S.r = S.result || {}; return S;
  };
  try { await fn({ M: M.st, url: M.url, run }); } catch (e) { ok(false, 'a group stopped: ' + (e && e.stack || e)); } finally { await page.context().close(); M.close(); }
}
const addTo = (M) => (code, name, ph) => { const r = ["Chronic <input type='hidden' value='Medication' name='subcateg_desc'>", ph, 'I10', (code ? code + '-' : '') + name, '30', '30', 'approved/ Submitted', 'Approved', 'D', new Date(Date.now() - 60000).toISOString().slice(0, 19).replace('T', ' ') + '.0', '14105' + M.snapshot.length, '', '', '']; M.snapshot.push(r); };
const say = (qty) => (row) => { row.status = 'approved'; row.qty = qty; };

await Promise.all([
  world(async ({ M, run }) => {   // 1. the dry run and the agent's "no"
    let S = await run({ dry: true, items: [AML], others: [{ ...MET }] });
    ok(S.r.status === 'skipped' && /quantities typed and checked \(30, 0\), ✗ pressed, nothing approved/.test(S.r.error) && M.approved.length === 0 && M.cancelled === 1 && S.gates === 0, 'dry run: 30 and 0 typed on the screen and read back, ✗ pressed, nothing approved in i-CARE', S.r);
    ok(S.row.rows.length === 2 && S.row.rows[0].m === 'agreed' && S.row.rows[0].want === 30 && S.row.rows[1].m === 'other' && S.row.rows[1].want === 0, 'ONLY the agreed item is planned: AMLODIPINE × 30, METFORMIN (not agreed) × 0', S.row.rows);
    ok(S.row.rows[0].name === 'AMLODIPINE 5MG 30 TAB' && S.row.rows[1].presc === 60 && S.row.rows[1].unit === 'Tab' && S.row.rows[0].claimed === 120 && S.row.rows[1].max === 60 && S.row.rows[0].code === 'AML5', 'the medicines rows are read (name, code, prescribed + unit, amount, most allowed)');
    ok(M.next && M.next.m === '55123456' && M.next.p === 'P123' && M.next.r === '96', 'Enter Claim: the card, the pharmacy picked by its code (one match), Reasons IN Patient- Prior Approval');
    ok(['1 enter claim', '2 already prepared', '3 posted prescription', '4 medicines', '5 quantities typed', '6 dry run – ✗ pressed'].every((s) => S.steps.includes(s)), 'a picture of every screen: ' + S.steps.join(' · '));
    M.refill = true;   // i-CARE puts its own number back
    S = await run({ dry: true, items: [AML], others: [MET] });
    ok(S.r.status === 'skipped' && /typing FAILED: "METFORMIN 500MG 50 TAB" shows 60 instead of 0/.test(S.r.error) && M.approved.length === 0, 'dry run: i-CARE puts its own quantity back → said plainly, nothing approved', S.r);
    S = await run({ items: [AML], others: [MET] }, (row) => { row.status = 'approved'; row.qty = [30, 0]; });
    ok(S.r.status === 'failed' && S.r.code === 'qty' && /stopped before ✓/.test(S.r.error) && M.approved.length === 0, 'real pull: the screen does not show the agreed quantities → stopped before ✓, nothing approved', S.r);
    M.refill = false; M.cancelled = 1;
    S = await run({}, (row) => { row.status = 'cancel'; });
    ok(S.r.status === 'cancelled' && M.approved.length === 0 && M.cancelled === 2, 'the agent cancelled → ✗, nothing approved');
    S = await run({}, (row) => { row.status = 'approved'; row.qty = [30, 60]; row.fp = 'r2-old'; });
    ok(S.r.status === 'cancelled' && S.r.code === 'changed' && M.approved.length === 0, 'a ✓ on another screen (fingerprint) is refused – nothing approved', S.r);
  }),
  world(async ({ M, run }) => {   // 2. the agent's ✓: quantities, once, the EOB
    let S = await run({}, say([31, 0]));
    ok(S.r.status === 'failed' && S.r.code === 'qty' && /must be 0 … 30/.test(S.r.error) && M.approved.length === 0, 'more than prescribed → ✗, nothing approved', S.r);
    S = await run({}, say([0, 0]));
    ok(S.r.status === 'failed' && /every quantity is 0/.test(S.r.error) && M.approved.length === 0, 'all 0 → ✗, nothing approved');
    S = await run({ items: [AML], others: [MET] }, say([30, 60]));
    ok(S.r.status === 'failed' && S.r.code === 'not_agreed' && M.approved.length === 0, 'a quantity on a medicine the member did not agree to → stopped before ✓, nothing approved', S.r);
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && M.approved.length === 1 && M.approved[0] === '30,0' && S.gates === 1, '✓ pressed once, only the agreed item (30, 0), after the last question to the server', S.r);
    ok(S.r.ssnbr === '141035001' && /^JVBERi/.test(S.r.eob || '') && !S.r.error && S.steps.includes('6 approved'), 'the SSNBR (from the Snapshot) and the EOB PDF (from i-CARE’s window) are sent');
  }),
  world(async ({ M, run }) => {   // 2b. after ✓: the lines i-CARE really approved are sent – only those of the new approval
    M.snapQty = [20, 0];
    let S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && (S.r.seen || []).length === 1 && /^AML5-/.test(S.r.seen[0].item) && S.r.seen[0].qty === 20 && /approved/i.test(S.r.seen[0].st) && S.r.qty[0] === 30, 'after ✓: the approved line is sent with i-CARE’s own code and number (20, asked 30)', S.r);
    M.snapQty = null; M.next = null; M.snapshot.splice(0); M.personToo = true;
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && (S.r.seen || []).length === 2 && S.r.seen.some((x) => /^MET5-/.test(x.item)), 'after ✓: an approval a person made at the same moment is sent too – the server asks a person', S.r);
    M.personToo = false; M.next = null; M.snapshot.splice(0); M.snapQty = [30, 0]; let n = 0;   // two asked, one came out; the last answers of i-CARE are empty
    S = await run({}, say([30, 60]), { snap: async (pg, m) => (++n > 2 && n < 6 ? { rows: [] } : readSnapshot(pg, m)) });
    ok(S.r.status === 'done' && !S.r.code && S.r.ssnbr && S.r.seen.length === 2, 'after ✓: a later empty answer of i-CARE never takes away the approval that was seen', S.r);
    M.snapQty = null; M.next = null; const old = [...M.snapshot[0]]; old[10] = '141039999'; old[3] = 'MET5-METFORMIN 500MG 50 TAB(Tab)'; M.snapshot.splice(0, 9, old); M.approved.length = 0;
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && (S.r.seen || []).length === 1 && /^AML5-/.test(S.r.seen[0].item) && !/141039999/.test(S.r.ssnbr), 'after ✓: an approval that was there before ✓ is not taken as ours, even within the 2 minutes', S.r);
  }),
  world(async ({ M, run }) => {   // 3. what is approved already is never asked again
    M.eobWindowFails = true;
    let S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && S.r.ssnbr === '141035001' && /^JVBERi/.test(S.r.eob || '') && M.eobAsked.includes('141035001'), 'EOB window failed → the EOB by Print with the SSNBR', S.r);
    M.eobWindowFails = false; M.next = null;
    S = await run({ items: [AML], others: [MET] });
    ok(S.r.status === 'skipped' && S.r.code === 'here' && S.r.ssnbr === '141035001' && /^JVBERi/.test(S.r.eob || '') && M.next === null && M.approved.length === 1, 'asked twice (a duplicate trigger): the approval is found on our pharmacy, attached, never a second one', S.r);
    M.eobBlocked = true;   // (22c) GlobeMed's firewall, as on the first real withdrawal
    S = await run({ items: [AML], others: [MET] });
    ok(S.r.status === 'skipped' && S.r.code === 'here' && !S.r.eob && /firewall blocked the PDF page/.test(S.r.error) && M.approved.length === 1, 'already approved + the PDF blocked → the reason is said, never a second approval', S.r);
    S = await run({}, say([0, 60]));
    ok(S.r.status === 'done' && S.r.ssnbr && !S.r.eob && /the approval is right, only the PDF is missing: GlobeMed’s firewall blocked/.test(S.r.error) && S.r.error.length <= 300, 'the PDF blocked after ✓ → done with its number and the real reason', S.r);
    M.eobBlocked = false;
    ok(S.row.rows[0].m !== 'agreed' && S.row.rows[0].want === 0 && S.row.rows[1].want === 60 && S.r.status === 'done' && M.approved.length === 2 && M.approved[1] === '0,60' && S.r.have.length === 1, 'one of two approved already → only the other one is withdrawn', S.r);
  }),
  world(async ({ M, run }) => {   // 4. dispensed by the member elsewhere; the wrong pharmacy; no approval seen
    M.snapCode = 'P999';
    let S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && S.r.code === 'wrong_pharmacy' && M.approved.length === 1, 'the approval came out on another pharmacy → reported as wrong_pharmacy', S.r);
    M.next = null;
    S = await run({ items: [AML], others: [MET] });
    ok(S.r.status === 'skipped' && S.r.code === 'elsewhere' && /Wasfy|at /.test(S.r.error) && M.next === null && M.approved.length === 1, 'the member dispensed it himself elsewhere → stopped before Enter Claim, nothing withdrawn', S.r);
    M.snapshot.splice(0); M.noSnap = true; M.snapCode = 'P123';
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && !S.r.ssnbr && M.approved.length === 2, '✓ pressed but no approval in the Snapshot → "done" without a number (a person answers, never tried again)', S.r);
  }),
  world(async ({ M, run }) => {   // 5. not possible yet
    let S = await run({ code: 'ZZ9' });
    ok(S.r.status === 'failed' && S.r.code === 'no_code' && /was not found/.test(S.r.error), 'unknown pharmacy code → failed, nothing approved', S.r);
    S = await run({ code: 'P99' });
    ok(S.r.status === 'failed' && S.r.code === 'no_code' && M.approved.length === 0, '30d: a list without this code → “not found” at once, never the pharmacy that looks alike', S.r);
    S = await run({ code: 'P555', dry: true });
    ok(S.r.status === 'skipped' && M.next.p === 'P555', 'Provider search list: the active pharmacy is picked, the ended one skipped');
    S = await run({ member: '56123456' });
    ok(S.r.status === 'failed' && S.r.code === 'not_posted' && /no posted chronic prescription/.test(S.r.error), 'nothing posted at 00:01 → "not_posted" (tried again by the server)', S.r);
    S = await run({ items: [{ n: 2, medicine: 'CONCOR 5 MG 30 TAB', qty: 30, qty_type: 'Tab' }], others: [AML, MET] });
    ok(S.r.status === 'failed' && S.r.code === 'not_posted' && M.approved.length === 0, 'the agreed item is not on the screen → nothing approved, tried again', S.r);
    S = await run({ member: '57123456' });
    ok(S.r.status === 'failed' && S.r.code === 'no_member', 'a card i-CARE does not know → a person');
  }),
  world(async ({ M, run }) => {   // 6. automatic
    let S = await run({ auto: true, items: [AML], others: [MET] }, () => { throw new Error('nobody should be asked'); });
    ok(S.r.status === 'done' && M.approved[0] === '30,0' && S.gates === 1, 'automatic: exactly the agreed item, no person asked', S.r);
    M.snapshot.splice(0);
    S = await run({ auto: true }, null, { gate: async () => ({ ok: false, code: 'case_closed', why: 'the case is cancelled' }) });
    ok(S.r.status === 'cancelled' && S.r.code === 'case_closed' && M.approved.length === 1, 'the member cancelled while the PC was working → stopped before ✓', S.r);
    S = await run({ auto: true }, null, { gate: async () => { throw new Error('offline'); } });
    ok(S.r.status === 'cancelled' && S.r.code === 'changed' && M.approved.length === 1, 'Sarwa Chronic does not answer the last question → ✗, never ✓', S.r);
    M.meds = [['AMLODIPINE 10MG 30 TAB', '1 Tabs per day', 30, 'Tab', 150, 'AML10'], M.meds[1]];
    M.meds = [['AMLODIPINE 5MG 30 TAB', '1 Tabs per day', 3, 'Strip', 120, 'AML5'], M.meds[1]];
    S = await run({ auto: true, items: [AML], others: [MET] }, (row) => { row.status = 'cancel'; });
    ok(S.row.mode === 'assisted' && S.row.rows[0].m === 'check' && S.row.rows[0].want === 0 && /agreed 30 Tab.*i-CARE says 3 Strip/.test(S.row.rows[0].why) && M.approved.length === 1, 'quantity: another unit on the screen → never automatic, a person sees both', S.row.rows);
    M.meds = [['AMLODIPINE 10MG 30 TAB', '1 Tabs per day', 30, 'Tab', 150, 'AML10'], M.meds[1]];
    let asked = 0; S = await run({ auto: true }, (row) => { asked++; row.status = 'cancel'; });
    ok(asked >= 1 && S.row.mode === 'assisted' && S.row.rows[0].m === 'check' && S.row.rows[0].want === 0 && M.approved.length === 1, 'another strength on the screen → never automatic: a person is asked', S.row.rows);
  }),
  world(async ({ M, run }) => {   // 10. (28 Dec 2026) before automatic: the pharmacy's name, the second Snapshot, approvals without a code
    let S = await run({ auto: true, items: [AML], others: [MET] }, (row) => { row.status = 'cancel'; }, { known: 'Other Pharmacy' });
    ok(S.row.mode === 'assisted' && /another pharmacy name/.test(S.row.auto_no) && S.row.prov_name === 'Wasfy Pharmacy' && M.approved.length === 0, 'pharmacy name: another name than the confirmed one → a person, never automatic', S.row);
    S = await run({ auto: true, items: [AML], others: [MET] }, (row) => { row.status = 'cancel'; }, { known: null });
    ok(S.row.mode === 'assisted' && M.approved.length === 0, 'pharmacy name: never confirmed → a person');
    const add = addTo(M);
    let n = 0; const later = async (pg, m) => { if (++n === 2) add('AML5', 'AMLODIPINE 5MG 30 TAB(Tab)', 'Other Pharmacy'); return readSnapshot(pg, m); };
    S = await run({ items: [AML], others: [MET] }, say([30, 0]), { snap: later });
    ok(S.r.status === 'cancelled' && S.r.code === 'changed' && /new approval since we started: AML5.*Other Pharmacy/.test(S.r.error) && M.approved.length === 0 && S.gates === 0, 'second Snapshot: another pharmacy approved it while the agent was looking → ✗, nothing approved', S.r);
  }),
  world(async ({ M, run }) => {   // 11. the second Snapshot is not a good answer
    const add = addTo(M); let S, n = 0; const lost = async (pg, m) => (++n === 2 ? { error: 'HTTP 503' } : readSnapshot(pg, m));
    S = await run({ auto: true, items: [AML], others: [MET] }, null, { snap: lost });
    ok(S.r.status === 'failed' && S.r.code === 'icare_down' && M.approved.length === 0, 'second Snapshot not readable, automatic → stopped before ✓', S.r);
  }),
  world(async ({ M, run }) => {   // 12. an approval without a code; no good second answer
    const add = addTo(M); let S, n = 0; const lost = async (pg, m) => (++n === 2 ? { error: 'HTTP 503' } : readSnapshot(pg, m));
    add('', 'AMLODIPINE 5MG 30 TAB', 'Other Pharmacy');
    S = await run({ auto: true, items: [AML], others: [MET] }, (row) => { row.status = 'cancel'; });
    ok(S.row.mode === 'assisted' && S.row.rows[0].m === 'check' && /already approved in this period: .*no code/.test(S.row.rows[0].why) && M.approved.length === 0, 'an approval without a code and with the same name → a person is told, never automatic', S.row.rows);
    M.snapshot.splice(0); add('ZZZ1', 'OTHER MEDICINE', 'Other Pharmacy');
    for (const [what, ans] of [['an empty answer', { rows: [] }], ['no answer in time', null]]) { n = 0;
      S = await run({ auto: true, items: [AML], others: [MET] }, null, { snap: async (pg, m) => (++n !== 2 ? readSnapshot(pg, m) : ans || new Promise(() => { })) });
      ok(S.r.status === 'failed' && S.r.code === 'icare_down' && M.approved.length === 0 && S.gates === 0, 'second Snapshot: ' + what + ' is not a good read → automatic stops before ✓', S.r); }
    n = 0; S = await run({ items: [AML], others: [MET] }, say([30, 0]), { snap: async (pg, m) => (++n === 2 ? { signedOut: true } : readSnapshot(pg, m)) });
    ok(S.r.status === 'cancelled' && S.r.code === 'changed' && /signed out before ✓/.test(S.r.error) && M.approved.length === 0, 'second Snapshot: i-CARE signed out → ✗ and asked again, ✓ is never pressed', S.r);
    M.snapshot.splice(0); n = 0;
    S = await run({ items: [AML], others: [MET] }, say([30, 0]), { snap: lost });
    ok(S.r.status === 'done' && M.approved.length === 1, 'second Snapshot not readable, the agent checked → goes on as before', S.r);
  }),
  world(async ({ M, run }) => {   // 9. (26 Dec 2026) the same medicine only by its exact code
    M.meds = [['AMLODIPINE PLUS 5MG 30 TAB', '1 Tabs per day', 30, 'Tab', 150, 'AMLP5'], M.meds[1]];
    let S = await run({ auto: true, items: [AML], others: [MET] }, (row) => { row.status = 'cancel'; });
    ok(S.row.mode === 'assisted' && S.row.rows[0].m === 'check' && S.row.rows[0].want === 0 && /another code in i-CARE \(AMLP5\)/.test(S.row.rows[0].why) && M.approved.length === 0, 'exact code: a “PLUS” under another code → never automatic, 0, a person is told both codes', S.row.rows);
    M.meds = [['AMLODIPINE 5MG 30 TAB', '1 Tabs per day', 30, 'Tab', 120, 'AML5'], M.meds[1]];
    S = await run({ items: [AML], others: [MET] }, say([30, 0])); ok(S.r.status === 'done' && M.approved.length === 1, 'exact code: the right code is withdrawn', S.r);
    M.meds = [['AMLODIPINE 5MG 30 TAB', '1 Tabs per day', 30, 'Tab', 120, 'AML9'], M.meds[1]];
    S = await run({ auto: true, items: [{ ...AML, med_code: 'AML9' }], others: [MET] }, (row) => { row.status = 'cancel'; });
    ok(S.row.mode === 'assisted' && S.row.rows[0].m === 'check' && S.row.rows[0].want === 0 && /already approved in this period: .*another code: AML5/.test(S.row.rows[0].why) && M.approved.length === 1, 'exact code: the same name approved this month under another code → no second one by itself, a person is told', S.row.rows);
    M.meds = [['AMLODIPINE 5MG 30 TAB', '1 Tabs per day', 30, 'Tab', 120, 'AML5'], M.meds[1]];   // the other code in the Snapshot AND on the screen
    S = await run({ items: [{ ...AML, med_code: 'AML9' }], others: [MET] }, (row) => { row.status = 'cancel'; });
    ok(S.row.rows[0].m === 'check' && S.row.rows[0].want === 0 && /^already approved in this period: .*AML5.*another code in i-CARE \(AML5\)/.test(S.row.rows[0].why) && M.approved.length === 1, 'exact code: approved already and offered again, both under the other code → the earlier approval is the first thing the person reads', S.row.rows);
    M.meds = [M.meds[1]];
    S = await run({ items: [{ ...AML, med_code: 'AML9' }], others: [MET] });
    ok(S.r.status === 'failed' && S.r.code === 'not_posted' && S.row.steps.some((s) => /alike/.test(s.step) && /AML5/.test(s.page.alike[0])), 'exact code: something alike approved, nothing on the screen → kept with the pull for the person', S.row.steps.map((s) => s.step));
  }),
  world(async ({ M, run }) => {   // 13. (29 Dec 2026) pull 137: i-CARE's information window for Platinum members lies over the question
    const PLAT = 'This is a Platinum insured member - Thank you for providing him/her with the best service and processing all claim items on I*Care';
    let S = await run({ items: [AML], others: [MET] }, say([30, 0]), { cover: PLAT });
    ok(S.r.status === 'done' && M.approved.length === 1 && M.approved[0] === '30,0', '29b: the Platinum window over “Yes” is closed and the pull goes on, ✓ once', S.r);
    M.next = null; M.snapshot.splice(0); M.approved.length = 0;
    S = await run({ items: [AML], others: [MET] }, say([30, 0]), { cover: PLAT, coverMs: 1100 });
    ok(S.r.status === 'done' && M.approved.length === 1, '29b: the same window when it comes after the question', S.r);
    M.next = null; M.snapshot.splice(0); M.approved.length = 0;
    S = await run({ items: [AML], others: [MET] }, say([30, 0]), { cover: 'Do you accept the new terms?' });
    ok(S.r.status === 'failed' && S.r.code === 'icare_layout' && /another window over the question: “Do you accept the new terms\?/.test(S.r.error) && !/Call log|\[2m|Sarwa Chronic/.test(S.r.error) && M.approved.length === 0, '29b: an unknown window is never closed – three tries, then a person, in clear words', S.r);
    ok(S.row.steps.some((s) => s.step === 'Yes could not be pressed' && /Call log|Timeout/.test(s.page.raw || '')), '29b: the technical text is kept with the step', S.row.steps.map((s) => s.step));
  }),
  world(async ({ M, url, run }) => {   // 7. i-CARE down (the last one ends the session)
    let S = await run({ auto: true }, null, { snap: async () => ({ error: 'HTTP 503' }) });
    ok(S.r.status === 'failed' && S.r.code === 'icare_down' && M.approved.length === 0, 'the Snapshot cannot be read → "icare_down", nothing approved, tried again by the server', S.r);
    S = await run({ auto: true }, null, { check: async () => ({ error: 'offline' }) });
    ok(S.r.status === 'failed' && S.r.code === 'icare_down' && M.approved.length === 0, 'the server cannot compare the Snapshot → stops before Enter Claim');
    S = await run({}, async (row) => { await fetch(url + '/__ctl/drop'); row.status = 'approved'; row.qty = [30, 60]; });
    ok(S.r.status === 'failed' && S.r.code === 'unsaved' && /signed out/.test(S.r.error) && /NOT saved/.test(S.r.error) && M.approved.length === 0, 'i-CARE signed out at ✓ → failed, NOT saved', S.r);
  }),
  world(async ({ M, run }) => {   // 9. (30 Dec 2026) pull 137: i-CARE's home page comes late, over Enter Claim
    M.landMs = 2000;
    let S = await run({ items: [AML], others: [MET] }, say([30, 0]), { reload: true });
    ok(S.r.status === 'done' && M.approved.length === 1 && M.approved[0] === '30,0' && S.steps.filter((s) => s === '1 enter claim').length === 1, '30d: the home page fills itself late after the sign-in → it is waited for, the pull goes through at the first try', [S.r, S.steps]);
    M.landMs = 0; M.wipe = 2; M.nexts = 0; M.approved.length = 0; M.snapshot.splice(0);
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'done' && M.approved.length === 1 && M.approved[0] === '30,0' && M.nexts === 1 && M.wipe === 0, '30d: Enter Claim replaced twice → filled again, Next pressed once, approved once', [S.r, S.steps]);
    M.wipe = 9; M.nexts = 0; M.approved.length = 0; M.snapshot.splice(0);
    S = await run({ items: [AML], others: [MET] }, say([30, 0]));
    ok(S.r.status === 'failed' && S.r.code === 'icare_down' && /left the Enter Claim screen/.test(S.r.error) && !/code/.test(S.r.error) && M.nexts === 0 && M.approved.length === 0 && M.wipe === 6, '30d: always replaced → 3 tries, the real cause (never “code not found”), nothing sent – the server asks again by itself', [S.r, M.wipe]);
  }),
  world(async ({ M, run }) => {   // 8. (22n) Sarwa Chronic not reachable from the PC during a pull
    // (22n) pull 124: Sarwa Chronic not reachable for a step picture after the agent's ✓
    const down = () => { throw new Error('icare_pull_step: fetch failed (Sarwa Chronic not reachable)'); };
    let S = await run({}, say([30, 0]), { step: (b) => { if (b.step === '5 quantities set') down(); } });
    ok(S.r.status === 'done' && M.approved.length === 1 && M.approved[0] === '30,0' && S.gates === 1, '22n: a picture that cannot be sent never stops the pull – ✓ pressed once, as agreed', S.r);
    S = await run({}, say([30, 0]), { step: (b) => { if (b.step === '4 medicines') down(); } });
    ok(S.r.status === 'failed' && S.r.code === 'net' && /stopped before ✓ – nothing approved/.test(S.r.error) && M.approved.length === 1 && S.gates === 0, '22n: the medicines screen cannot reach Sarwa Chronic → "net", stopped before ✓, nothing approved (asked again by the server)', S.r);
  }),
]);
await browser.close();
console.log(`\n${pass} passed, ${fail} failed (${Math.round((Date.now() - t0) / 1000)} s)`); process.exit(fail ? 1 : 0);
