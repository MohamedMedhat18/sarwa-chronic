// End-to-end test of the portal session rules (10 Dec 2026, "portal page 168 did not open"): the REAL bridge.mjs in real
// Chrome against a FAKE portal and a FAKE Sarwa Chronic server, both on 127.0.0.1. Synthetic data only, nothing leaves the PC.
//   node tests/portal-session-e2e.mjs [path of another bridge.mjs to test instead]
// Needs Google Chrome and the Playwright library of the installed bridge (%LOCALAPPDATA%\ChronicPortalBridge\app).
import http from 'node:http'; import { createHash } from 'node:crypto'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), src = path.join(here, '..', 'tools', 'portal-bridge');
const bridgeFile = process.argv[2] ? path.resolve(process.argv[2]) : path.join(src, 'bridge.mjs');
const PW = pathToFileURL(path.join(process.env.LOCALAPPDATA, 'ChronicPortalBridge', 'app', 'node_modules', 'playwright', 'index.mjs')).href;
const RID = '900001', H = 3600000;
const OURS = 'Greetings from Sarwa Life TEST reply text Thank you';
const lineId = (c, date) => 'tl-' + createHash('sha256').update([RID, 'Pending', c, '', 'TEST USER', date].join('|')).digest('hex').slice(0, 20);   // as the bridge names a Timeline line
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else fail++; console.log(c ? 'PASS ' : 'FAIL ', m); };

function fake(opt) {
  const S = { sessions: {}, n: 0, logins: 0, users: [], saves: 0, results: [], timeline: [...(opt.lines || []), ['Pending', 'TEST request', '01/12/2026 10:00']], taken: false, tries: 0, holds: 0 };
  if (opt.old) S.sessions.old = { ending: true };   // a session in its last minutes: lists load, the Reply form does not
  const page = (body, id = '') => `<!doctype html><html><head><meta charset="utf-8"><title>fake portal</title><script>
    var apex={item:function(i){var e=document.getElementById(i);return{getValue:function(){return e?e.value:''},setValue:function(v){if(!e)return;e.value=v;if(i==='P168_STATUS')document.getElementById('P168_COMMENT').value='Greetings from Sarwa Life\\n#comment#\\nThank you'}}},
      region:function(){return{refresh:function(){}}},submit:function(){document.forms[0].submit()},navigation:{dialog:function(u){top.openDlg(u)}}};
    function openDlg(u){var d=document.createElement('div');d.className='ui-dialog';d.innerHTML='<button class="ui-dialog-titlebar-close" onclick="this.parentNode.remove()">x</button><iframe width=600 height=250 src="'+u+'"></iframe>';document.body.appendChild(d)}
    function closeAll(){document.querySelectorAll('.ui-dialog').forEach(function(x){x.remove()})}</script></head><body>${id ? `<input type="hidden" id="pFlowStepId" value="${id}">` : ''}${body}</body></html>`;
  const ir = (heads, rows) => `<table class="a-IRR-table"><tr>${heads.map((h, i) => `<th class="a-IRR-header" id="C${i + 1}">${h}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c, i) => `<td headers="C${i + 1}">${c}</td>`).join('')}</tr>`).join('')}</table>`;
  const srv = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => b += c); q.on('end', () => {
      const u = q.url, html = (x, h = {}) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...h }); r.end(x); }, go = (l, h = {}) => { r.writeHead(302, { location: l, ...h }); r.end(); };
      if (u.startsWith('/functions/v1/portal')) {   // ---- fake Sarwa Chronic
        const a = (() => { try { return JSON.parse(b); } catch { return {}; } })(); const job = { id: 'pd_test1', ticket: 'CHR-TEST', request_id: RID, decision: 'Message', message: 'TEST reply text', lang: 'EN', attempt: 1, files: (opt.files || []).map((x, i) => ({ name: x.name, size: x.size, url: x.url === '' ? '' : `http://127.0.0.1:${srv.address().port}/file/${i}` })), ...(typeof opt.more === 'function' ? opt.more(S) : opt.more || {}) };
        let o = { ok: true };
        (S.calls ||= []).push(a.action);
        if (a.action === 'bridge_config') (S.cfgBackup ||= []).push(a.backup);
        if (a.action === 'bridge_config') o = { ok: true, active: true, ...(typeof opt.cfg === 'function' ? opt.cfg(S) : opt.cfg || {}) };
        if (a.action === 'bridge_health') (S.health ||= []).push({ ok: a.ok, loggedIn: a.loggedIn, account: a.account, backup: a.backup });
        if (a.action === 'bridge_peek') o = { jobs: opt.job && !S.taken ? [job] : [] };
        if (a.action === 'bridge_jobs') { if (!S.taken) S.tries++; if (opt.again) job.attempt = (job.attempt - 1) + S.tries - S.holds; o = { jobs: S.taken ? [] : [job] }; S.taken = true; }
        if (a.action === 'bridge_job_result' && opt.lost && S.saves && (S.lost = (S.lost || 0) + 1) <= opt.lost) { if (S.lost === opt.lost) S.taken = false; r.writeHead(500); return r.end('{}'); }   // the answer does not arrive; the lease ends and the reply is offered again
        if (a.action === 'bridge_job_result') { S.results.push({ result: a.result, error: a.error || '', saves: S.saves, files: a.portal?.files }); if (a.result === 'hold') S.holds++; if (opt.again && a.result !== 'sent' && S.results.length < opt.again) S.taken = false; }
        if (a.action === 'bridge_health' && a.ok === false) (S.alerts ||= []).push(a.error);
        r.writeHead(200, { 'content-type': 'application/json' }); return r.end(JSON.stringify(o));
      }
      if (u.startsWith('/file/')) { const x = (opt.files || [])[+u.slice(6)]; r.writeHead(x.http || 200, { 'content-type': x.http ? 'application/json' : 'application/pdf' }); return r.end(x.http ? '{"error":"expired"}' : 'x'.repeat(x.real ?? x.size)); }   // our storage
      const sid = (q.headers.cookie || '').match(/sid=(\w+)/)?.[1], ses = S.sessions[sid], P = '/ords/r/sl_ws';   // ---- fake portal
      if (u.startsWith(P + '/login-application/login')) {
        if (q.method === 'POST') { const who = new URLSearchParams(b).get('u'); S.users.push(who); if ((opt.refuse || []).includes(who)) return html(page('<div class="t-Alert">1 error has occurred Username Disabled: Please contact your administrator for assistance.</div><form method="post"><input type="text" name="u"><input type="password" name="p"><button>Sign In</button></form>')); const id = 's' + (++S.n); S.sessions[id] = { ending: false }; S.logins++; return go(P + '/home-page/home', { 'set-cookie': `sid=${id}; Path=/; Max-Age=86400` }); }
        return ses ? go(P + '/home-page/home') : html(page('<form method="post"><input type="text" name="u"><input type="password" name="p"><button>Sign In</button></form>'));
      }
      if (u === '/seed') return html('ok', { 'set-cookie': 'sid=old; Path=/; Max-Age=86400' });
      if (!ses) return go(P + '/login-application/login');
      if (u.includes('/home-page')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a>`));
      if (u.includes('/medical-claims2009/home')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a> <a href="${P}/medical-claims2009/chronic-attach">Chronic Attach</a>`));
      if (u.includes('/chronic-attach')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a><input type="hidden" id="P165_STATUS" value="3"><input type="hidden" id="P165_INDIVIDUAL_NUM" value=""><div id="my_ir"><input id="my_ir_search_field">` + (opt.empty ? '<div class="a-IRR-noDataMsg">No data found.</div>' : 
        ir(['Request Id', 'Individual Name', 'Chronic Status Name', 'Creation User', 'Cr Type', 'Creation Date'], [[`<a href="javascript:apex.navigation.dialog('${P}/x/timeline?p172_chronic_id=${RID}')">${RID}</a> <a href="javascript:apex.navigation.dialog('${P}/x/drawer?p173_chronic_id=${RID}')">Actions</a>`.replace(/<a (.*?)>900001<\/a> /, '<a $1>900001</a><span hidden></span>'), 'TEST MEMBER', 'Pending', 'TEST USER', 'WhatsApp', '01/12/2026 10:00']]).replace('>Actions</a>', ' style="display:inline-block;width:20px;height:14px"></a>')) + '</div>'));
      if (u.includes('/x/timeline') && opt.drop && !S.dropped) { S.dropped = true; return html(page('Your session has ended')); }
      if (u.includes('/x/timeline') && opt.bad && opt.bad(S)) return html(page('unexpected internal application error'));
      if (u.includes('/x/timeline') && opt.down && opt.down(S, S.reads = (S.reads || 0) + 1)) { r.writeHead(503, { 'content-type': 'text/html' }); return r.end('<html><body>Service Unavailable</body></html>'); }
      if (u.includes('/x/timeline')) return html(page(ir(['Chronic Status Name', 'Chronic Comment', 'Creation User', 'Creation Date'], S.timeline.map((t) => [t[0], t[1], 'TEST USER', t[2]])), '172'));
      if (u.includes('/x/drawer')) return html(page(`<input type="hidden" id="P173_CHRONIC_ID" value="${RID}"><button onclick="apex.navigation.dialog('${P}/x/chronis-status')">Reply</button><button onclick="apex.navigation.dialog('${P}/x/empty')">Broker Attachment</button><button onclick="apex.navigation.dialog('${P}/x/sarwa')">Sarwa Attachment</button>`, '173'));
      if (u.includes('/x/sarwa')) return html(page(ir(['Attached File', 'File Name', 'Creation Date'], (S.sarwa ||= [...(opt.sarwa || [])]).map((f) => [`<a href="apex_util.get_blob?s=1&k1=${f.id}">Download</a>`, f.name, '01/12/2026 10:00'])), '166'));
      if (u.includes('/x/upload')) { S.up = (S.up || 0) + 1; const nm = decodeURIComponent(u.split('name=')[1]), n0 = S.up; return setTimeout(() => { if (opt.upFail === n0) { r.writeHead(500); return r.end('no'); } (S.staged ||= []).push(nm); r.writeHead(200); r.end('ok'); }, opt.slow || 50); }
      if (u.includes('/x/chronis-status')) {
        if (q.method === 'POST') { S.saves++; (S.atSave ||= []).push((S.staged || []).length); for (const [i, nm] of (S.staged || []).entries()) if (!(opt.lose || []).includes(nm)) (S.sarwa ||= [...(opt.sarwa || [])]).push({ id: 'n' + S.saves + i, name: nm }); S.staged = []; const code = new URLSearchParams(b).get('st'); (S.codes ||= []).push(code); const line = [code === '8' ? 'Rejected' : 'Pending', OURS, '10/12/2026 22:00']; const how = opt.save ? opt.save(S) : 'shown';   // 'shown' | 'hidden' (never on the Timeline) | 'late' (seconds later) | 'open' (the form stays open)
          if (how === 'shown') S.timeline.unshift(line); if (how === 'late') setTimeout(() => S.timeline.unshift(line), 70000);
          if (how === 'lost') return html(page('<div class="t-Alert--danger">Ajax call returned server error</div>', '168'));
          return html(how === 'open' ? page('<form></form>', '168') : '<script>top.closeAll()</script>'); }
        if (ses.ending || opt.changed) return html(page('Your session will expire soon'));   // the form never comes
        return html(page(`<form method="post"><input type="hidden" id="P168_CHRONIC_ID" value="${RID}"><input id="P168_LANGUAGE"><input id="P168_STATUS" name="st"><textarea id="P168_COMMENT"></textarea></form>${opt.files && !opt.noBox ? `<div class="dropzone"><input type="file" multiple onchange="for (const f of this.files) fetch('${P}/x/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f })"></div>` : ''}<button>Save</button><button onclick="top.closeAll()">Cancel</button>`, '168'));
      }
      return html(page('', '170'));
    });
  });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ S, srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function run(name, opt, state) {
  const f = await fake(opt); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-e2e-')), app = path.join(dir, 'app'); fs.mkdirSync(app);
  for (const x of ['portal-reader.js', 'reply-map.json']) fs.copyFileSync(path.join(src, x), path.join(app, x));
  const code = fs.readFileSync(bridgeFile, 'utf8').replace("from 'playwright'", `from '${PW}'`).replace("const PORTAL = 'https://sl-portal.sarwa.insurance'", `const PORTAL = '${f.url}'`);
  if (code.includes('sl-portal.sarwa.insurance')) throw new Error('the real portal address is still in the test copy - stopped');
  fs.writeFileSync(path.join(app, 'bridge.mjs'), code); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  if (opt.old) { const { chromium } = await import(PW); const c = await chromium.launchPersistentContext(path.join(dir, 'chrome-profile'), { channel: 'chrome', headless: true }); const p = c.pages()[0] || await c.newPage(); await p.goto(f.url + '/seed'); await c.close(); }
  const env = { ...process.env, SUPABASE_URL: f.url, PORTAL_TOKEN: 'chp_test', PORTAL_USER: 'test', PORTAL_PASS: 'test', PORTAL_USER2: opt.noBackup ? '' : 'spare', PORTAL_PASS2: opt.noBackup ? '' : 'test2', BRIDGE_DIR: dir, DRY_RUN: '0', LIVE_WRITE_ALLOW: RID, HEADLESS: '1' };
  const ch = spawn(process.execPath, ['bridge.mjs', ...(opt.loop ? [] : ['--once'])], { cwd: app, env }); let out = ''; ch.stdout.on('data', (d) => out += d); ch.stderr.on('data', (d) => out += d);
  const done = () => opt.done ? opt.done(f.S, out) : (opt.job ? f.S.results.length : f.S.logins) && /cycle (full|changed|failed)/.test(out); const end = Date.now() + 200000; let closed = false; ch.on('close', () => closed = true);
  while (!closed && !done() && Date.now() < end) await new Promise((r) => setTimeout(r, 500));
  if (!closed) { ch.kill(); await new Promise((r) => setTimeout(r, 1500)); }
  f.srv.closeAllConnections(); f.srv.close(); let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { }
  console.log('\n== ' + name); if (process.env.SHOW) console.log(out.split('\n').slice(0, 30).join('\n'));
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { }
  return { ...f.S, out, st };
}
const fresh = (r) => r.st._sess && Date.now() - r.st._sess.at < 10 * 60000;
// ---- 27 Dec 2026: two Portal accounts, one in use, chosen by an Admin only (these run at the same time, each with its own portal, server and Chrome) ----
const MAIN = 'test', SPARE = 'spare', T1 = '2026-12-27T10:00:00.000Z', T2 = '2026-12-27T11:00:00.000Z', wait = Date.now() + 40 * 60000;
// two groups, one after the other (each Chrome needs its share of the PC); inside a group everything runs at the same time
// GROUP=old | accounts | saves | lost | files | papers runs one group only (two or three can run at the same time in three windows)
const G = process.env.GROUP || '', part = (g) => !G || G === g, many = (g, a) => part(g) ? Promise.all(a()) : Promise.resolve([]);
const olds = many('old', () => [
  run('1. a reply near the end of the session (age known: 4.8 h)', { old: true, job: true }, { _sess: { at: Date.now() - 4.8 * H } }),
  run('2. the form does not open although the session looks young', { old: true, job: true }, { _sess: { at: Date.now() - 1 * H } }),
  run('3. the page really changed', { job: true, changed: true }, { _sess: { at: Date.now() - 1 * H } }),
  run('4. no reply waiting, session 4.3 h old', { old: true }, { _sess: { at: Date.now() - 4.3 * H } }),
  run('5. session 2 h old', { old: true, job: false }, { _sess: { at: Date.now() - 2 * H } })]);
const [o1, o2, o3, o4, o5] = await olds;
const [a1, a2, a3, a4, a5, a6] = await many('accounts', () => [
  run('A1. the Portal refuses the main account, nobody chose', { job: true, refuse: [MAIN], loop: true, cfg: { account: 'main' }, done: () => false }, {}),
  run('A2. an Admin chose the backup account', { old: true, job: true, refuse: [MAIN], cfg: { account: 'backup', signinAt: T2 } }, { _sess: { at: Date.now() - 1 * H }, _sessAcct: 'main', _blockedUntil: wait, _signinAt: T1 }),
  run('A3. still waiting after a refusal', { job: true, loop: true, cfg: { account: 'main', signinAt: T1 }, done: () => false }, { _blockedUntil: wait, _signinAt: T1 }),
  run('A4. "try the sign-in now"', { job: true, loop: true, cfg: { account: 'main', signinAt: T2 } }, { _blockedUntil: wait, _signinAt: T1 }),
  run('A5. changed while the bridge runs, and back', { job: false, loop: true, cfg: (S) => { S.cfgN = (S.cfgN || 0) + 1; return S.users.includes(MAIN) ? (S.cfgN % 2 ? { account: 'main', signinAt: T1 } : { account: 'backup', signinAt: T2 }) : { account: 'main', signinAt: T1 }; }, done: (S) => S.users.includes(SPARE) && S.health.some((h) => h.account === 'backup' && h.ok) }, { _signinAt: T1 }),
  run('A6. the backup is chosen but not saved on this PC', { job: true, noBackup: true, loop: true, cfg: { account: 'backup', signinAt: T2 }, done: () => false }, {})]);
if (part('accounts')) {
ok(a1.users.length === 1 && a1.users[0] === MAIN && a1.saves === 0 && a1.st._blockedUntil > Date.now(), 'refused: one try, no change to the other account by itself, one hour of waiting ' + JSON.stringify(a1.users)); ok(a1.health.some((h) => h.ok === false && h.loggedIn === false && h.account === 'main' && h.backup === true), 'the server hears which account was refused and that a backup is ready');
ok(a2.users.length === 1 && a2.users[0] === SPARE && a2.st._sessAcct === 'backup' && a2.st._blockedUntil > Date.now(), 'the backup signs in once; the main account is left alone ' + JSON.stringify(a2.users)); ok(a2.results.length === 1 && a2.results[0].result === 'sent' && a2.saves === 1, 'the waiting reply goes out once, under the backup');
ok(a3.users.length === 0 && /waiting until/.test(a3.out), 'no sign-in while it waits'); ok((a3.cfgBackup || []).includes(true) && !(a6.cfgBackup || []).includes(true), 'the server hears that a backup is saved also while it waits');
ok(a4.users.length === 1 && a4.saves === 1 && !a4.st._blockedUntil, 'a new press ends the wait, the reply goes out once ' + JSON.stringify(a4.users));
ok(a5.users.join() === 'test,spare' && a5.st._sessAcct === 'backup', 'changed between two readings: each account signs in once ' + JSON.stringify(a5.users));
ok(a6.users.length === 0 && a6.saves === 0 && /the backup portal account is not saved on this PC/.test(a6.out), 'not saved: said plainly, never another account');
}
// ---- 27 Dec 2026: "saved, but the Timeline did not show it" (the same text sent before looks like the same line: the portal's date is the REQUEST's date) and waiting that used up tries ----
const young = { _sess: { at: Date.now() - 1 * H } }, sentBefore = { [RID]: { tl: '', files: [], mine: [lineId(OURS, '10/12/2026 22:00')] } }, before = [['Pending', OURS, '10/12/2026 22:00']], n = (k) => (S) => S.results.length >= k;
const [r1, r2, r3, r4, r5, r6, r7, r8] = await many('saves', () => [
  run('R1. the same text was sent before', { job: true, loop: true, again: 3, lines: before, done: (S) => S.results.some((x) => x.result === 'sent') || S.results.length >= 3 }, { ...young, ...sentBefore }),
  run('R2. saved, never seen: checked again, not saved again', { job: true, loop: true, again: 3, save: () => 'hidden', done: n(3) }, young),
  run('R3. a person pressed Try again after that', { job: true, loop: true, again: 3, save: (S) => S.saves > 1 ? 'shown' : 'hidden', more: (S) => S.results.length >= 2 ? { asked_at: T2 } : {}, done: n(3) }, young),
  run('R4. the line comes later', { job: true, loop: true, again: 4, save: () => 'late', done: (S) => S.results.some((x) => x.result === 'sent') || S.results.length >= 4 }, young),
  run('R5. the sign-in has to wait', { job: true, loop: true, done: (S, out) => (out.match(/3 sign-in attempts/g) || []).length >= 1 && S.health.some((h) => h.ok === false) }, { _signin: [Date.now() - 1000, Date.now() - 900, Date.now() - 800] }),
  run('R6. saved more than once by the older program', { job: true, loop: true, lines: [...before, ...before], more: { attempt: 4, saved_unseen: true, asked_at: T1 }, done: n(1) }, { ...young, ...sentBefore }),
  run('R7. the session ends before anything is saved', { job: true, loop: true, again: 3, drop: true, done: (S) => S.results.some((x) => x.result === 'sent') || S.results.length >= 3 }, young),
  run('R8. the form stays open after Save', { job: true, loop: true, again: 2, save: () => 'open', done: n(2) }, young)]);
// ---- 27 Dec 2026: the files of a reply (everything in hand before Save, the end of the upload, then "Sarwa Attachments" is read) ----
const pdf = { name: 'تقرير المعمل.pdf', size: 3000 }, two = { name: 'تقرير الاشعة.pdf', size: 5000 }, same = { name: 'scan.jpg', size: 900 }, old1 = [{ id: 'o1', name: 'scan.jpg' }];
const [f1, f2, f3, f4, f5, f6, f7, f8] = await many('files', () => [
  run('F1. four files, two Arabic names, two of one name, slow upload', { job: true, loop: true, files: [pdf, two, same, same], slow: 6000, sarwa: old1, done: n(1) }, young),
  run('F2. the link of one file has expired', { job: true, loop: true, again: 3, files: [pdf, { ...two, http: 400 }], done: n(1) }, young),
  run('F3. a file is not in the storage', { job: true, loop: true, files: [pdf, { ...two, url: '' }], done: n(1) }, young),
  run('F4. the portal keeps one of two files', { job: true, loop: true, files: [pdf, same], lose: ['scan.jpg'], sarwa: old1, done: n(1) }, young),
  run('F5. the portal refuses the upload', { job: true, loop: true, files: [pdf, two], upFail: 2, done: n(1) }, young),
  run('F6. only a part of the file came', { job: true, loop: true, files: [{ ...pdf, real: 1200 }], done: n(1) }, young),
  run('F7. the line comes later: the files are still checked', { job: true, loop: true, again: 4, files: [pdf], sarwa: old1, save: () => 'late', done: (S) => S.results.some((x) => x.result === 'sent') || S.results.length >= 4 }, young),
  run('F8. the form has no box for files any more', { job: true, loop: true, files: [pdf], noBox: true, done: (S) => S.results.length && (S.alerts || []).length }, young)]);
if (part('files')) {
ok(f1.saves === 1 && f1.atSave?.[0] === 4 && f1.results[0]?.result === 'sent' && f1.results[0].files?.checked && f1.results[0].files.missing.length === 0, 'Save waits for the whole upload; all four are there ' + JSON.stringify([f1.saves, f1.atSave, f1.results]));
ok(f1.sarwa.slice(1).map((x) => x.name).sort().join('|') === ['scan.jpg', 'scan (2).jpg', pdf.name, two.name].sort().join('|'), 'the client sees the names as they were sent ' + JSON.stringify(f1.sarwa));
for (const [x, w, m] of [[f2, /HTTP 400/, 'expired link'], [f3, /not in the storage/, 'missing file'], [f6, /1200 of 3000 bytes/, 'a cut file']]) ok(x.saves === 0 && x.results[0]?.result === 'retry' && /Nothing was sent: the file/.test(x.results[0].error) && w.test(x.results[0].error), m + ': nothing is saved, the reason names the file ' + JSON.stringify([x.saves, x.results]));
ok(f4.saves === 1 && f4.results[0]?.result === 'sent' && f4.results[0].files?.missing.join() === 'scan.jpg', 'text confirmed, the missing file is named (an older file with that name does not count) ' + JSON.stringify([f4.saves, f4.results]));
ok(f5.saves === 0 && f5.results[0]?.result === 'retry' && /did not take the files/.test(f5.results[0].error), 'a refused upload: no Save ' + JSON.stringify([f5.saves, f5.results]));
ok(f7.saves === 1 && f7.results.at(-1)?.result === 'sent' && f7.results.at(-1).files?.checked && !f7.results.at(-1).files.missing.length, 'saved once; the files are checked at the later look too ' + JSON.stringify([f7.saves, f7.results.map((x) => [x.result, x.files])]));
ok(f8.saves === 0 && (f8.alerts || []).some((x) => /form changed/i.test(x)), 'no box for files: nothing sent, the admins are alerted ' + JSON.stringify([f8.saves, f8.alerts, f8.results]));
}
// -
const [q1, q2, q3, q4, q5, q6, q7] = await many('lost', () => [
  run('Q1. sent, but the server does not get the answer', { job: true, loop: true, again: 3, lost: 4, done: (S) => S.results.length >= 1 }, young),
  run('Q2. the first Timeline page is an error page, an equal older line is there, the save does not land', { job: true, loop: true, again: 3, lines: before, save: () => 'hidden', down: (S, k) => k === 1, done: n(3) }, { ...young, ...sentBefore }),
  run('Q3. the portal goes down right after the save', { job: true, loop: true, again: 2, down: (S) => S.saves > 0, save: () => 'hidden', done: n(1) }, young),
  run('Q4. an older reply that was never saved, equal copies of another reply', { job: true, loop: true, lines: [...before, ...before], more: { attempt: 4, asked_at: T1 }, done: n(1) }, { ...young, ...sentBefore }),
  run('Q5. the answer to the save is lost', { job: true, loop: true, again: 2, save: () => 'lost', done: n(2) }, young),
  run('Q6. the sign-in is refused after the reply was taken', { job: true, loop: true, drop: true, again: 3, refuse: [MAIN], old: true, done: () => false, young: true }, young),
  run('Q7. saved and not seen, then the looks fail', { job: true, loop: true, again: 3, save: () => 'hidden', bad: (S) => S.results.length >= 1, done: n(3) }, young)]);
if (part('lost')) {
ok(q1.saves === 1 && q1.results.length === 1 && q1.results[0].result === 'sent' && !q1.st._saves?.pd_test1, 'reported again, never saved again; the note goes when the server has it ' + JSON.stringify([q1.saves, q1.lost, q1.results]));
ok(q2.saves <= 1 && q2.results[0]?.result === 'hold' && !q2.results.some((x) => x.result === 'sent'), 'nothing is counted on an error page: not called sent ' + JSON.stringify([q2.saves, q2.results.map((x) => x.result)]));
ok(q3.saves === 1 && q3.results[0]?.result === 'retry' && /Request Timeline does not show/.test(q3.results[0].error), 'the team hears that it was saved ' + JSON.stringify(q3.results));
ok(q4.saves === 1 && q4.results[0]?.result === 'sent', 'it goes out: copies of another reply prove nothing for it ' + JSON.stringify([q4.saves, q4.results]));
ok(q5.saves === 1 && q5.results.every((x) => x.result === 'retry'), 'an error without a refusal is not "nothing was saved" ' + JSON.stringify([q5.saves, q5.results.map((x) => x.result)]));
ok(q7.saves === 1 && q7.results.length === 3 && q7.results.every((x) => x.result === 'retry' && /Request Timeline does not show/.test(x.error)) && /checksum/.test(q7.results[2].error), 'the last error still says that it was saved ' + JSON.stringify([q7.saves, q7.results.map((x) => x.error.slice(-60))]));
ok(q6.saves === 0 && q6.results.every((x) => x.result === 'hold') && q6.users.length === 1 && q6.st._blockedUntil > Date.now(), 'the reply stays in line, one sign-in only ' + JSON.stringify([q6.users, q6.results]));
}
if (part('saves')) {
ok(r1.saves === 1 && r1.results.length === 1 && r1.results[0].result === 'sent', 'the second copy is recognised: saved once, sent on the first try ' + JSON.stringify([r1.saves, r1.results]));
ok(r2.saves === 1 && r2.results.length === 3 && r2.results.every((x) => x.result === 'retry'), 'three tries, ONE save ' + JSON.stringify([r2.saves, r2.results.map((x) => x.result)])); ok(/not saved again/.test(r2.results[2]?.error) && /Try again/.test(r2.results[2]?.error), 'the team is told what to look at ' + JSON.stringify(r2.results[2]));
ok(r3.saves === 2 && r3.results[1]?.saves === 1 && r3.results[2]?.result === 'sent', 'only the press of a person saves it again ' + JSON.stringify([r3.saves, r3.results]));
ok(r4.saves === 1 && r4.results.at(-1)?.result === 'sent', 'found at the next look, never saved twice ' + JSON.stringify([r4.saves, r4.results]));
ok(r5.tries === 0 && r5.results.length === 0 && r5.logins === 0, 'the reply is not taken while the sign-in waits: no try is used ' + JSON.stringify([r5.tries, r5.results]));
ok(r6.saves === 0 && r6.results[0]?.result === 'sent', 'its extra copy counts: marked sent, nothing saved ' + JSON.stringify([r6.saves, r6.results]));
ok(r7.results[0]?.result === 'hold' && r7.saves === 1 && r7.results.at(-1)?.result === 'sent', 'put back without using a try, then sent once ' + JSON.stringify([r7.saves, r7.results]));
ok(r8.saves === 1 && r8.results.length === 2 && r8.results.every((x) => x.result === 'retry'), 'not called sent, not saved twice ' + JSON.stringify([r8.saves, r8.results]));
}
const [p1, p2] = await many('papers', () => [
  run('P1. a Pending that closes the request', { job: true, more: { decision: 'Pending', status_code: 8 }, done: n(1) }, young),
  run('P2. no Pending request on the portal at all', { job: false, empty: true, done: (S) => (S.calls || []).includes('bridge_reconcile') && (S.health || []).length }, young)]);
if (part('papers')) {
ok(p1.saves === 1 && p1.codes?.join() === '8' && p1.results[0]?.result === 'sent', 'saved once with status 8 and confirmed ' + JSON.stringify([p1.saves, p1.codes, p1.results]));
ok(/no Pending requests on the portal/.test(p2.out) && p2.calls.includes('bridge_unconfirmed') && !(p2.alerts || []).some((x) => /columns changed/.test(x)), 'an empty list no longer stops the pass: reconcile and the late checks run ' + JSON.stringify([p2.calls, p2.alerts]));
}
if (part('old')) {
let r = o1;
ok(r.results.length === 1 && r.results[0].result === 'sent', 'sent on the first try ' + JSON.stringify(r.results)); ok(r.saves === 1, 'saved exactly once'); ok(r.logins === 1 && fresh(r) && !/did not open/.test(r.out), 'signed in again BEFORE the form was tried');
r = o2;
ok(r.results.length === 1 && r.results[0].result === 'sent', 'fresh sign-in, same reply sent in the same try ' + JSON.stringify(r.results)); ok(r.saves === 1 && r.logins === 1, 'saved exactly once, one sign-in'); ok(/page 168 did not open - session 1\.0\d h old; on screen: Your session will expire soon/.test(r.out), 'the log says what the portal showed');
r = o3;
ok(r.results.length === 1 && r.results[0].result === 'retry' && /after a fresh sign-in \(page structure changed\?\)/.test(r.results[0].error), 'only then "page structure changed?" ' + JSON.stringify(r.results)); ok(r.saves === 0 && r.logins <= 2, 'nothing saved, no sign-in loop (' + r.logins + ')'); ok((r.alerts || []).some((x) => /Portal form changed/.test(x)), 'the admins are alerted');
r = o4;
ok(r.logins === 1 && fresh(r) && /portal session renewed early - 4\.3 h old/.test(r.out), 'renewed in the quiet time'); ok(/cycle (full|changed)/.test(r.out), 'reading goes on after it');
r = o5;
ok(r.logins === 0 && !/renewed early/.test(r.out), 'a young session is left alone');
}
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
