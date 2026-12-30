// A SIMULATED i-CARE for tests (4 Dec 2026) – listens on 127.0.0.1 only. No real i-CARE, no member data.
// Sign-in page (user + password) → "OTP Verification" page (a 6-digit code, valid CODE_MS) → home page with Patient Information.
// Sessions are session cookies (gone when the browser closes) and end after IDLE_MS without a request – like i-CARE.
// /__ctl/* lets the test act as "the person's phone" (read the code that was "sent") and as i-CARE (end all sessions).
import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';

export function startMock({ port = 0, idleMs = 45000, codeMs = 5 * 60000 } = {}) {
  const S = new Map();   // sid -> { state: 'otp' | 'in', seen, code, codeAt, err }
  const st = { logins: 0, otpSent: 0, otpOk: 0, otpBad: 0, homeHits: 0, searches: [], code: '', dropped: 0, approved: [], cancelled: 0, snapshot: [], eobAsked: [], meds: [['AMLODIPINE 5MG 30 TAB', '1 Tabs per day', 30, 'Tab', 120, 'AML5'], ['METFORMIN 500MG 50 TAB', '2 Tabs per day', 60, 'Tab', 90, 'MET5']], snapCode: 'P123', noSnap: false, refill: false };   // (22a) meds / snapCode / noSnap: set by the pull test
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
  const loginPage = () => page('i-CARE', '<h3>i-CARE Login</h3><form method="post" action="/login"><input type="text" name="u"> <input type="password" name="p"> <button type="submit">Login</button></form>');
  const otpPage = (err) => page('OTP Verification', '<h3>OTP Verification</h3><p>Secure your account now</p>' + (err ? '<p style="color:red">' + err + '</p>' : '')
    + '<form method="post" action="/otp">Enter OTP: <input type="text" name="otp" maxlength="6" autocomplete="off"> <button type="submit">Verify</button></form><a href="/resend">Resend OTP</a> <a href="/cancel">Cancel</a>');
  // (20 Dec 2026, 21b) the Enter Claim flow as SEEN LIVE on i-CARE with the team (markup in the same shape, no real data)
  const load = 'const L = (u, t) => fetch("/" + u.replace(/^(\\.\\.\\/)+/, "")).then((r) => r.text()).then((h) => { document.getElementById(t).innerHTML = h; });';
  const homeJs = String.raw`
    window.ColdFusion = { navigate: (u, t) => L(u, t), Window: { create: (n, title, u) => L(u, "Win"), onHide: () => {} } };
    window.jqiBox = (msg, names, cb) => { const d = document.createElement("div"); d.className = "jqi";
      d.innerHTML = "<div class=jqimessage>" + msg + "</div><div class=jqibuttons>" + names.map((n) => "<button id=jqi_state0_button" + n + ">" + n + "</button>").join("") + "</div>";
      document.body.appendChild(d); names.forEach((n) => { d.querySelector("#jqi_state0_button" + n).onclick = () => { d.remove(); if (cb) cb(n); }; }); };
    window.setProvider = (n, c) => { document.getElementById("txtProvider").value = n; document.getElementById("txtProviderId").value = c; document.getElementById("Win").innerHTML = ""; };
    window.mockDash = "<p>( Last visited at December 30, 2026 9:49:43. Click to refresh notifications.)</p>You have 0 Requests awaiting Approval";
    window.mockProvSearch = async () => { if ((await (await fetch("/__ctl/wipe")).text()) === "1") { document.getElementById("WorkArea").innerHTML = window.mockDash; return; } const b = document.getElementById("ProviderSearch_body"); const c = b.querySelector("input[name=txtnpcod]").value; const r = b.querySelector("#provRes");
      if (c === "P123") return setProvider("Wasfy Pharmacy", "P123");
      if (c === "P555") { r.innerHTML = "<table><tr><td><a href=# onclick=\"setProvider('Old Pharm','P555');\">Old Pharm ( )</a></td><td>Pharmacy Enddate: 01/04/2013</td></tr>"
        + "<tr><td><a href=# onclick=\"setProvider('New Pharm','P555');\">New Pharm ( Giza )</a></td><td>Pharmacy</td></tr></table>"; return; }
      if (c === "P99") { r.innerHTML = "<table><tr><td><a href=# onclick=\"setProvider('Near Pharm','P991');\">Near Pharm ( )</a></td><td>Pharmacy</td></tr></table>"; return; }
      r.innerHTML = "No record found"; };
    window.mockNext = () => { const m = document.getElementById("IndNbr").value;
      fetch("/__ctl/next?m=" + m + "&p=" + document.getElementById("txtProviderId").value + "&r=" + document.getElementById("getReasons").value);
      document.getElementById("Benefits").innerHTML = "<a>Administrative Info</a> <a>Snap shot</a><p>Prescription Date <input> Prescribing Doctor <select></select></p>";
      if (window.mockCover) setTimeout(() => { const w = document.createElement("div"); w.style = "position:fixed;inset:0;z-index:9999;background:#fff"; w.innerHTML = "<div><p>" + window.mockCover + "</p><div><button type=button>Close</button></div></div>"; w.querySelector("button").onclick = () => { w.remove(); window.mockClosed = (window.mockClosed || 0) + 1; }; document.body.appendChild(w); }, window.mockCoverMs || 100);
      if (/^55/.test(m)) setTimeout(() => jqiBox("Chronic prescription is already prepared for this month ;your patient needs to dispense it now!", ["Yes", "No"], (n) => { if (n === "Yes") L("Chronic/index.cfm", "WorkArea"); }), 300);
      return false; };
    window.checkdispensedQty = () => { const q = [...document.querySelectorAll("input[name=txtQtyDispensed]")];
      if (!q.some((e) => +e.value > 0)) { jqiBox("Chronic claim cannot be dispensed since none of the items has a valid quantity.", ["Ok"]); return false; }
      fetch("/chronic/get_basket.cfm?q=" + q.map((e) => e.value).join(",")).then((r) => r.text()).then((h) => {
        if (/type="password"/.test(h)) { document.getElementById("WorkArea").innerHTML = h; return; }
        document.getElementById("WorkArea").innerHTML = ""; jqiBox("Posted Prescription", ["Ok"]);
        fetch("/common/openEOB.cfm?&dbname=x&SSNBR=&npcod=P123&mcn=111&numSeq=48306").then((r) => r.json()).then((d) => window.open("/reports/rwservlet?cmdkey=k&report=eob.rdf&P_REP_SEQ=" + d)); });
      return false; };`;
  // st.landMs: the home page fills itself (dashboard) this late, over whatever is on the screen (seen live 30 Dec 2026) · st.wipe: it does so N times at the provider search
  const home = () => page('i-CARE', '<div>User Name : MOCK TEST USER &nbsp; <a href="/logout">[Log Out]</a></div><div>Check Eligibility · Prior Approval · Patient Information</div><div id="WorkArea"></div><div id="Win"></div>'
    + '<script>' + load + homeJs + (st.landMs ? 'L("Dashboard.cfm", "WorkArea");' : '') + '</script>');
  const enter = () => '<form id="FormName" name="FormName" onsubmit="return mockNext()"><input type="text" name="txtProvider" id="txtProvider" readonly> <img src="../images/search.gif" alt="Search providers" onclick="WinName=\'ProviderSearch\';ColdFusion.Window.create(WinName, \'Provider Search\', \'Administration/ProviderSearch.cfm?SRC=FC\')"><input type="hidden" name="txtProviderId" id="txtProviderId">'
    + '<input name="TrxDate" id="TrxDate" value="20/12/2026"><select name="hours">' + [...Array(24).keys()].map((h) => '<option>' + h + '</option>').join('') + '</select><select name="minutes">' + [...Array(60).keys()].map((h) => '<option>' + h + '</option>').join('') + '</select>'
    + '<select name="ddlReason"><option value="1" selected>Prior Approval Reason</option><option value="2">Technical Reason</option></select><select name="getReasons" id="getReasons"><option value="96" selected>IN Patient- Prior Approval</option><option value="95">Dental- Prior Approval</option><option value="98">Pharmacies - Prior Approval</option></select>'
    + '<input name="IndNbr" type="text" id="IndNbr"><input type="text" id="txtIQAMA" name="txtIQAMA"><input type="text" id="txtOTPCode" name="txtOTPCode"><input name="Submit" id="Submit" type="image" alt="Next" src="next.gif"></form><div id="Benefits"></div>';
  // the Provider Search window: text boxes named txtProvider (name) and txtnpcod (code) – no ids – a type and an image button
  const provSearch = () => '<div id="ProviderSearch_body">Provider Name <input type="text" name="txtProvider"> Provider Code <input type="text" name="txtnpcod"> Provider Type <select name="ddlprvType"><option></option><option value="H">Hospital</option><option value="P">Pharmacy</option></select> <input type="image" src="search.gif" onclick="mockProvSearch(); return false;"><div id="provRes"></div></div>';
  const posted = () => '<form name="frm_chronic"><b>Posted Prescription</b><p>Prescribing Doctor : Default Doctor · Diagnosis : Hypertension · Prescription Date : 20/12/2026</p>Invoice Number: <input type="text" name="invoice_number" id="invoice_number">'
    + '<a onclick="if(/^\\d*$/.test(document.getElementById(\'invoice_number\').value)) {ColdFusion.navigate(\'../chronic/med_check0.cfm\',\'WorkArea\');} else {alert(\'Invoice number must be numeric.\')}"><img src="../images/submit.gif"></a></form>';
  const medRow = (i, name, signa, presc, unit, amt, code) => '<tr><td>' + name + '</td><td>' + signa + '</td><td>' + presc + ' (' + unit + ')</td><td><input type="text" id="txtapprovedAmt_' + i + '" name="txtapprovedAmt" value="' + amt + '"></td><td><input type="text" name="txtQtyDispensed" value="' + presc + '"' + (st.refill ? ' onchange="this.value=' + presc + '"' : '') + '></td><td><input type="hidden" name="txtCode" value="' + code + '"></td><td><input type="hidden" name="txtqtycl" value="' + presc + '"></td></tr>';
  const meds = () => '<form id="CFForm_1"><table id="tblChronic"><tr><th>Medicine</th><th>Signa</th><th>Prescribed Qty</th><th>Total Claimed</th><th>Dispensed Qty</th></tr>'
    + st.meds.map((m, k) => medRow(k + 1, ...m.slice(0, 6))).join('') + '</table>'
    + '<input type="image" src="../images/butt1.gif" onclick="return checkdispensedQty();"> <a href="#" onclick="ColdFusion.navigate(\'Welcome.cfm\',\'WorkArea\');return(false);"><img src="../images/X-icon.gif"></a></form>';
  // a Snapshot row as i-CARE lists it after a ✓ (live shape, 20 Dec): … 9 date · 10 SSNBR · 13 Print
  const snapRow = (ss, code, base, med, qty) => { const d = new Date(), p2 = (x) => String(x).padStart(2, '0');
    return ["Chronic <input type='hidden' value='Medication' id='subcateg_desc' name='subcateg_desc'>", 'Wasfy Pharmacy', 'I10-Hypertension', med[5] + '-' + med[0] + '(' + med[3] + ')', String(med[2]), String(qty), 'approved/ Submitted', 'Approved', 'Default Doctor',
      d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.0', ss, '', '<a>View</a>',
      "<a href='javascript:void(0);' onclick='printReceiptOnFinish1(" + [base + '/reports/rwservlet', 'k', 'U', ss, '020', '1', code, 'icare2', 'U', '2', '111'].map((x) => '"' + x + '"').join(',') + ");'>Print</a>"]; };
  const search = () => '<input id="Contnbr"> <input id="txtReference"> <input id="IndNbr"> <button id="btnPatientInfo" onclick="var v = document.getElementById(\'IndNbr\').value; fetch(\'/__ctl/searched?m=\' + encodeURIComponent(v)); document.getElementById(\'WorkArea\').innerHTML = /^77/.test(v) ? \'<b>Adherent not eligible : </b><span>Specified adherent is restricted to user</span>\' : /^5[56]/.test(v) ? \'<a href=&quot;AdministrativeInfo.cfm?indnbr=\' + v + \'&amp;contnbr=900&quot;>Administrative Info</a>\' : \'No record found\';">Search</button>';   // 55… = a member with a posted prescription (tests)   // a card starting 77 = another insurer (like i-CARE)
  const sidOf = (req) => (String(req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-z0-9]+)/) || [])[1] || '';
  const body = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(new URLSearchParams(b))); });
  const send = (res, code, html, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
  const go = (res, to, headers = {}) => { res.writeHead(302, { location: to, ...headers }); res.end(); };
  const newCode = (s) => { s.code = String(randomInt(0, 1000000)).padStart(6, '0'); s.codeAt = Date.now(); st.code = s.code; st.otpSent++; };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'); const now = Date.now();
    if (u.pathname.startsWith('/__ctl/')) {
      const k = u.pathname.slice(7);
      if (k === 'state') return send(res, 200, JSON.stringify({ ...st, sessions: [...S.values()].map((s) => s.state) }), { 'content-type': 'application/json' });
      if (k === 'drop') { S.clear(); st.dropped++; return send(res, 200, '{}'); }                 // i-CARE ends every session
      if (k === 'expire-code') { for (const s of S.values()) s.codeAt = 0; return send(res, 200, '{}'); }
      if (k === 'searched') { st.searches.push(u.searchParams.get('m') || ''); return send(res, 200, '{}'); }
      if (k === 'wipe') { const w = st.wipe > 0; if (w) st.wipe--; return send(res, 200, w ? '1' : '0'); }
      if (k === 'next') { st.nexts = (st.nexts || 0) + 1; st.next = { m: u.searchParams.get('m'), p: u.searchParams.get('p'), r: u.searchParams.get('r') }; return send(res, 200, '{}'); }
      return send(res, 404, '{}');
    }
    let sid = sidOf(req); let s = S.get(sid);
    if (s && now - s.seen > idleMs) { S.delete(sid); s = null; }   // idle timeout
    if (s) s.seen = now;
    if (u.pathname === '/login' && req.method === 'POST') {
      const f = await body(req); if (!f.get('u') || !f.get('p')) return send(res, 200, loginPage());
      st.logins++; sid = randomBytes(12).toString('hex'); s = { state: 'otp', seen: now }; S.set(sid, s); newCode(s);
      return go(res, '/otpVerification.cfm', { 'set-cookie': 'sid=' + sid + '; Path=/; HttpOnly' });
    }
    if (!s) return u.pathname === '/Assistance/Index.cfm' || u.pathname.startsWith('/chronic/') ? send(res, 200, '<form><input type="password" name="p"></form>') : send(res, 200, loginPage());
    if (s.state === 'otp') {
      if (u.pathname === '/otp' && req.method === 'POST') {
        const c = (await body(req)).get('otp') || '';
        if (now - s.codeAt > codeMs) { s.err = 'OTP has expired, please request a new one'; st.otpBad++; return go(res, '/otpVerification.cfm'); }
        if (c !== s.code) { s.err = 'Invalid OTP, please try again'; st.otpBad++; return go(res, '/otpVerification.cfm'); }
        s.state = 'in'; s.err = ''; st.otpOk++; return go(res, '/');
      }
      if (u.pathname === '/resend') { newCode(s); s.err = ''; return go(res, '/otpVerification.cfm'); }
      const e = s.err; return send(res, 200, otpPage(e));
    }
    if (u.pathname === '/Dashboard.cfm') { await new Promise((r) => setTimeout(r, st.landMs || 0)); return send(res, 200, '<p>( Last visited at December 30, 2026 9:49:43. Click to refresh notifications.)</p>You have 0 Requests awaiting Approval'); }
    if (u.pathname === '/Assistance/Index.cfm') return send(res, 200, search());
    if (u.pathname === '/Eligibility/Index.cfm') return send(res, 200, enter());
    if (u.pathname === '/Administration/ProviderSearch.cfm') return send(res, 200, provSearch());
    if (u.pathname === '/Chronic/index.cfm') return send(res, 200, posted());
    if (u.pathname === '/chronic/med_check0.cfm') return send(res, 200, meds());
    if (u.pathname === '/chronic/get_basket.cfm') { st.approved.push(u.searchParams.get('q')); if (!st.noSnap) st.approved.at(-1).split(',').forEach((q, k) => { if (+q > 0) st.snapshot.push(snapRow(String(141035000 + st.approved.length), st.snapCode, 'http://' + req.headers.host, st.meds[k], st.snapQty ? st.snapQty[k] : +q)); }); if (st.personToo) st.snapshot.unshift(snapRow('141039999', st.snapCode, 'http://' + req.headers.host, st.meds[1], 60)); return send(res, 200, 'saved'); }
    if (u.pathname === '/Welcome.cfm') { st.cancelled++; return send(res, 200, 'Welcome'); }
    if (u.pathname === '/common/openEOB.cfm') { st.eobAsked.push(u.searchParams.get('SSNBR') || ''); return send(res, 200, st.eobAsked.length * 1000 + (u.searchParams.get('SSNBR') ? 1 : 0) + '', { 'content-type': 'application/json' }); }
    if (u.pathname === '/reports/rwservlet') { st.reportHits = (st.reportHits || 0) + 1; if (st.eobBlocked) return send(res, 500, '<html><style>x</style><h1>Web Page Blocked!</h1>The URL you requested has been blocked</html>'); const bySsnbr = /1$/.test(u.searchParams.get('P_REP_SEQ') || ''); if (st.eobWindowFails && !bySsnbr) return send(res, 200, 'report busy'); return send(res, 200, '%PDF-1.4\n% mock EOB\n' + 'x'.repeat(300) + '\n%%EOF', { 'content-type': 'application/pdf' }); }
    if (u.pathname === '/common/snapshot_new.cfm') return send(res, 200, '<input id="indnbr" value="' + (u.searchParams.get('indnbr') || '') + '"><input id="contnbr" value="900"><input id="tstdb" value="t"><input id="usercode" value="u"><input id="country" value="EG">');
    if (u.pathname === '/cfc/get_snapshot_claims.cfm') return send(res, 200, JSON.stringify({ aaData: st.snapshot }), { 'content-type': 'application/json' });
    if (u.pathname === '/logout') { S.delete(sid); return go(res, '/'); }
    st.homeHits++; return send(res, 200, home());
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r({ url: 'http://127.0.0.1:' + srv.address().port, st, close: () => srv.close() })));
}
