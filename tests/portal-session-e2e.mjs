// End-to-end test of the portal session rules (10 Dec 2026, "portal page 168 did not open"): the REAL bridge.mjs in real
// Chrome against a FAKE portal and a FAKE Sarwa Chronic server, both on 127.0.0.1. Synthetic data only, nothing leaves the PC.
//   node tests/portal-session-e2e.mjs [path of another bridge.mjs to test instead]
// Needs Google Chrome and the Playwright library of the installed bridge (%LOCALAPPDATA%\ChronicPortalBridge\app).
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), src = path.join(here, '..', 'tools', 'portal-bridge');
const bridgeFile = process.argv[2] ? path.resolve(process.argv[2]) : path.join(src, 'bridge.mjs');
const PW = pathToFileURL(path.join(process.env.LOCALAPPDATA, 'ChronicPortalBridge', 'app', 'node_modules', 'playwright', 'index.mjs')).href;
const RID = '900001', H = 3600000;
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else fail++; console.log(c ? 'PASS ' : 'FAIL ', m); };

function fake(opt) {
  const S = { sessions: {}, n: 0, logins: 0, saves: 0, results: [], timeline: [['Pending', 'TEST request', '01/12/2026 10:00']], taken: false };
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
        const a = (() => { try { return JSON.parse(b); } catch { return {}; } })(); const job = { id: 'pd_test1', ticket: 'CHR-TEST', request_id: RID, decision: 'Message', message: 'TEST reply text', lang: 'EN', attempt: 1, files: [] };
        let o = { ok: true };
        if (a.action === 'bridge_config') o = { active: true };
        if (a.action === 'bridge_peek') o = { jobs: opt.job && !S.taken ? [job] : [] };
        if (a.action === 'bridge_jobs') { o = { jobs: S.taken ? [] : [job] }; S.taken = true; }
        if (a.action === 'bridge_job_result') S.results.push({ result: a.result, error: a.error || '' });
        if (a.action === 'bridge_health' && a.ok === false) (S.alerts ||= []).push(a.error);
        r.writeHead(200, { 'content-type': 'application/json' }); return r.end(JSON.stringify(o));
      }
      const sid = (q.headers.cookie || '').match(/sid=(\w+)/)?.[1], ses = S.sessions[sid], P = '/ords/r/sl_ws';   // ---- fake portal
      if (u.startsWith(P + '/login-application/login')) {
        if (q.method === 'POST') { const id = 's' + (++S.n); S.sessions[id] = { ending: false }; S.logins++; return go(P + '/home-page/home', { 'set-cookie': `sid=${id}; Path=/; Max-Age=86400` }); }
        return ses ? go(P + '/home-page/home') : html(page('<form method="post"><input type="text" name="u"><input type="password" name="p"><button>Sign In</button></form>'));
      }
      if (u === '/seed') return html('ok', { 'set-cookie': 'sid=old; Path=/; Max-Age=86400' });
      if (!ses) return go(P + '/login-application/login');
      if (u.includes('/home-page')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a>`));
      if (u.includes('/medical-claims2009/home')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a> <a href="${P}/medical-claims2009/chronic-attach">Chronic Attach</a>`));
      if (u.includes('/chronic-attach')) return html(page(`<a href="${P}/medical-claims2009/home">Claims</a><input type="hidden" id="P165_STATUS" value="3"><input type="hidden" id="P165_INDIVIDUAL_NUM" value=""><div id="my_ir"><input id="my_ir_search_field">` +
        ir(['Request Id', 'Individual Name', 'Chronic Status Name', 'Creation User', 'Cr Type', 'Creation Date'], [[`<a href="javascript:apex.navigation.dialog('${P}/x/timeline?p172_chronic_id=${RID}')">${RID}</a> <a href="javascript:apex.navigation.dialog('${P}/x/drawer?p173_chronic_id=${RID}')">Actions</a>`.replace(/<a (.*?)>900001<\/a> /, '<a $1>900001</a><span hidden></span>'), 'TEST MEMBER', 'Pending', 'TEST USER', 'WhatsApp', '01/12/2026 10:00']]).replace('>Actions</a>', ' style="display:inline-block;width:20px;height:14px"></a>') + '</div>'));
      if (u.includes('/x/timeline')) return html(page(ir(['Chronic Status Name', 'Chronic Comment', 'Creation User', 'Creation Date'], S.timeline.map((t) => [t[0], t[1], 'TEST USER', t[2]])), '172'));
      if (u.includes('/x/drawer')) return html(page(`<input type="hidden" id="P173_CHRONIC_ID" value="${RID}"><button onclick="apex.navigation.dialog('${P}/x/chronis-status')">Reply</button><button onclick="apex.navigation.dialog('${P}/x/empty')">Broker Attachment</button><button onclick="apex.navigation.dialog('${P}/x/empty')">Sarwa Attachment</button>`, '173'));
      if (u.includes('/x/chronis-status')) {
        if (q.method === 'POST') { S.saves++; S.timeline.unshift(['Pending', 'Greetings from Sarwa Life TEST reply text Thank you', '10/12/2026 22:00']); return html('<script>top.closeAll()</script>'); }
        if (ses.ending || opt.changed) return html(page('Your session will expire soon'));   // the form never comes
        return html(page(`<form method="post"><input type="hidden" id="P168_CHRONIC_ID" value="${RID}"><input id="P168_LANGUAGE"><input id="P168_STATUS"><textarea id="P168_COMMENT"></textarea></form><button>Save</button>`, '168'));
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
  const env = { ...process.env, SUPABASE_URL: f.url, PORTAL_TOKEN: 'chp_test', PORTAL_USER: 'test', PORTAL_PASS: 'test', BRIDGE_DIR: dir, DRY_RUN: '0', LIVE_WRITE_ALLOW: RID, HEADLESS: '1' };
  const ch = spawn(process.execPath, ['bridge.mjs', '--once'], { cwd: app, env }); let out = ''; ch.stdout.on('data', (d) => out += d); ch.stderr.on('data', (d) => out += d);
  const done = () => (opt.job ? f.S.results.length : f.S.logins) && /cycle (full|changed|failed)/.test(out); const end = Date.now() + 200000; let closed = false; ch.on('close', () => closed = true);
  while (!closed && !done() && Date.now() < end) await new Promise((r) => setTimeout(r, 500));
  if (!closed) { ch.kill(); await new Promise((r) => setTimeout(r, 1500)); }
  f.srv.closeAllConnections(); f.srv.close(); let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { }
  console.log('\n== ' + name); if (process.env.SHOW) console.log(out.split('\n').slice(0, 30).join('\n'));
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { }
  return { ...f.S, out, st };
}
const fresh = (r) => r.st._sess && Date.now() - r.st._sess.at < 10 * 60000;
let r = await run('1. a reply near the end of the session (age known: 4.8 h)', { old: true, job: true }, { _sess: { at: Date.now() - 4.8 * H } });
ok(r.results.length === 1 && r.results[0].result === 'sent', 'sent on the first try ' + JSON.stringify(r.results)); ok(r.saves === 1, 'saved exactly once'); ok(r.logins === 1 && fresh(r) && !/did not open/.test(r.out), 'signed in again BEFORE the form was tried');
r = await run('2. the form does not open although the session looks young', { old: true, job: true }, { _sess: { at: Date.now() - 1 * H } });
ok(r.results.length === 1 && r.results[0].result === 'sent', 'fresh sign-in, same reply sent in the same try ' + JSON.stringify(r.results)); ok(r.saves === 1 && r.logins === 1, 'saved exactly once, one sign-in'); ok(/page 168 did not open - session 1\.0\d h old; on screen: Your session will expire soon/.test(r.out), 'the log says what the portal showed');
r = await run('3. the page really changed', { job: true, changed: true }, { _sess: { at: Date.now() - 1 * H } });
ok(r.results.length === 1 && r.results[0].result === 'retry' && /after a fresh sign-in \(page structure changed\?\)/.test(r.results[0].error), 'only then "page structure changed?" ' + JSON.stringify(r.results)); ok(r.saves === 0 && r.logins <= 2, 'nothing saved, no sign-in loop (' + r.logins + ')'); ok((r.alerts || []).some((x) => /Portal form changed/.test(x)), 'the admins are alerted');
r = await run('4. no reply waiting, session 4.3 h old', { old: true }, { _sess: { at: Date.now() - 4.3 * H } });
ok(r.logins === 1 && fresh(r) && /portal session renewed early - 4\.3 h old/.test(r.out), 'renewed in the quiet time'); ok(/cycle (full|changed)/.test(r.out), 'reading goes on after it');
r = await run('5. session 2 h old', { old: true, job: false }, { _sess: { at: Date.now() - 2 * H } });
ok(r.logins === 0 && !/renewed early/.test(r.out), 'a young session is left alone');
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
