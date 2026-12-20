// A SIMULATED i-CARE for tests (4 Dec 2026) – listens on 127.0.0.1 only. No real i-CARE, no member data.
// Sign-in page (user + password) → "OTP Verification" page (a 6-digit code, valid CODE_MS) → home page with Patient Information.
// Sessions are session cookies (gone when the browser closes) and end after IDLE_MS without a request – like i-CARE.
// /__ctl/* lets the test act as "the person's phone" (read the code that was "sent") and as i-CARE (end all sessions).
import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';

export function startMock({ port = 0, idleMs = 45000, codeMs = 5 * 60000 } = {}) {
  const S = new Map();   // sid -> { state: 'otp' | 'in', seen, code, codeAt, err }
  const st = { logins: 0, otpSent: 0, otpOk: 0, otpBad: 0, homeHits: 0, searches: [], code: '', dropped: 0, approved: [], cancelled: 0, snapshot: [] };
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
  const loginPage = () => page('i-CARE', '<h3>i-CARE Login</h3><form method="post" action="/login"><input type="text" name="u"> <input type="password" name="p"> <button type="submit">Login</button></form>');
  const otpPage = (err) => page('OTP Verification', '<h3>OTP Verification</h3><p>Secure your account now</p>' + (err ? '<p style="color:red">' + err + '</p>' : '')
    + '<form method="post" action="/otp">Enter OTP: <input type="text" name="otp" maxlength="6" autocomplete="off"> <button type="submit">Verify</button></form><a href="/resend">Resend OTP</a> <a href="/cancel">Cancel</a>');
  // (20 Dec 2026) the Enter Claim flow as the team's screenshots show it (a guess of the real page code – tests only)
  const load = 'const L = (u, t) => fetch("/" + u.replace(/^(\\.\\.\\/)+/, "")).then((r) => r.text()).then((h) => { document.getElementById(t).innerHTML = h; });';
  const home = () => page('i-CARE', '<div>User Name : MOCK TEST USER &nbsp; <a href="/logout">[Log Out]</a></div><div>Check Eligibility · Prior Approval · Patient Information</div><div id="WorkArea"></div><div id="Win"></div>'
    + '<script>' + load + 'window.ColdFusion = { navigate: (u, t) => L(u, t), Window: { create: (n, title, u) => L(u, "Win"), onHide: () => {} } };'
    + 'window.mockReasons = () => { document.getElementById("getReasons").innerHTML = "<option value=7>IN Patient - Prior Approval</option>"; };'
    + 'window.mockProvSearch = () => { const c = document.getElementById("txtProvCode").value; document.getElementById("provRes").innerHTML = c === "P123" ? "<table><tr><td><a href=# onclick=\'document.getElementById(&quot;txtProvider&quot;).value=&quot;Wasfy Pharmacy&quot;;document.getElementById(&quot;txtProviderId&quot;).value=&quot;9001&quot;;document.getElementById(&quot;Win&quot;).innerHTML=&quot;&quot;;return false;\'>P123</a></td><td>Wasfy Pharmacy</td></tr></table>" : "No providers"; };'
    + 'window.mockNext = () => { fetch("/__ctl/next?m=" + document.getElementById("IndNbr").value + "&p=" + document.getElementById("txtProviderId").value + "&r=" + document.getElementById("getReasons").value); if (confirm("Chronic prescription is already prepared for this month; your patient needs to dispense it now!")) L("Eligibility/Posted.cfm", "WorkArea"); return false; };'
    + 'window.mockApprove = () => { const q = [...document.querySelectorAll("input[name^=DispQty]")].map((e) => e.value).join(","); fetch("/__ctl/approve?q=" + q).then(() => { document.getElementById("WorkArea").innerHTML = "<h3>Explanation of Benefits</h3><p>SSNBR: 55667788</p>"; window.open("/eob.pdf"); }); };'
    + 'window.mockCancel = () => { fetch("/__ctl/cancel"); document.getElementById("WorkArea").innerHTML = "Cancelled"; };</script>');
  const enter = () => '<form id="FormName"><input type="text" id="txtProvider" readonly> <img src="../images/search.gif" alt="Search providers" onclick="ColdFusion.Window.create(\'ProviderSearch\', \'Provider Search\', \'Administration/ProviderSearch.cfm?SRC=FC\')"><input type="hidden" id="txtProviderId">'
    + '<input id="TrxDate" value="20/12/2026"><select name="hours">' + [...Array(24).keys()].map((h) => '<option>' + h + '</option>').join('') + '</select><select name="minutes">' + [...Array(60).keys()].map((h) => '<option>' + h + '</option>').join('') + '</select>'
    + '<select name="ddlReason" onchange="mockReasons()"><option value="">-</option><option value="2">Prior Approval Reason</option></select><select id="getReasons" name="getReasons"></select>'
    + '<input type="text" id="IndNbr" name="IndNbr"><input type="text" id="txtOTPCode"><input type="image" id="Submit" name="Submit" src="next.gif" onclick="return mockNext()"></form>';
  const provSearch = () => '<div>Provider Search <input type="text" id="txtProvCode" name="txtProvCode"> <input type="text" id="txtProvName" name="txtProvName"> <input type="button" value="Search" onclick="mockProvSearch()"></div><div id="provRes"></div>';
  const posted = () => '<h3>Posted Prescription</h3><p>Doctor: Dr. Test · Diagnosis: Hypertension</p><input type="text" name="InvoiceNbr"> <input type="button" value="Submit" onclick="L(\'Eligibility/Meds.cfm\', \'WorkArea\')">';
  const meds = () => '<table><tr><th>Medicine</th><th>Prescribed Qty</th><th>Total Claimed</th><th>Dispensed Qty</th></tr>'
    + '<tr><td>AMLODIPINE 5MG 30 TAB</td><td>30</td><td>30</td><td><input type="text" name="DispQty_1" value="30"></td></tr>'
    + '<tr><td>METFORMIN 500MG 50 TAB</td><td>60</td><td>60</td><td><input type="text" name="DispQty_2" value="60"></td></tr></table>'
    + '<img src="images/check.png" alt="Approve" onclick="mockApprove()"> <img src="images/cancel.png" alt="Cancel" onclick="mockCancel()">';
  const search = () => '<input id="Contnbr"> <input id="txtReference"> <input id="IndNbr"> <button id="btnPatientInfo" onclick="var v = document.getElementById(\'IndNbr\').value; fetch(\'/__ctl/searched?m=\' + encodeURIComponent(v)); document.getElementById(\'WorkArea\').innerHTML = /^77/.test(v) ? \'<b>Adherent not eligible : </b><span>Specified adherent is restricted to user</span>\' : /^55/.test(v) ? \'<a href=&quot;AdministrativeInfo.cfm?indnbr=\' + v + \'&amp;contnbr=900&quot;>Administrative Info</a>\' : \'No record found\';">Search</button>';   // 55… = a member with a posted prescription (tests)   // a card starting 77 = another insurer (like i-CARE)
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
      if (k === 'next') { st.next = { m: u.searchParams.get('m'), p: u.searchParams.get('p'), r: u.searchParams.get('r') }; return send(res, 200, '{}'); }
      if (k === 'approve') { st.approved.push(u.searchParams.get('q')); return send(res, 200, '{}'); }
      if (k === 'cancel') { st.cancelled++; return send(res, 200, '{}'); }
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
    if (!s) return u.pathname === '/Assistance/Index.cfm' ? send(res, 200, '<form><input type="password" name="p"></form>') : send(res, 200, loginPage());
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
    if (u.pathname === '/Assistance/Index.cfm') return send(res, 200, search());
    if (u.pathname === '/Eligibility/Index.cfm') return send(res, 200, enter());
    if (u.pathname === '/Administration/ProviderSearch.cfm') return send(res, 200, provSearch());
    if (u.pathname === '/Eligibility/Posted.cfm') return send(res, 200, posted());
    if (u.pathname === '/Eligibility/Meds.cfm') return send(res, 200, meds());
    if (u.pathname === '/eob.pdf') return send(res, 200, '%PDF-1.4\n% mock EOB SSNBR 55667788\n' + 'x'.repeat(300) + '\n%%EOF', { 'content-type': 'application/pdf' });
    if (u.pathname === '/common/snapshot_new.cfm') return send(res, 200, '<input id="indnbr" value="' + (u.searchParams.get('indnbr') || '') + '"><input id="contnbr" value="900"><input id="tstdb" value="t"><input id="usercode" value="u"><input id="country" value="EG">');
    if (u.pathname === '/cfc/get_snapshot_claims.cfm') return send(res, 200, JSON.stringify({ aaData: st.snapshot }), { 'content-type': 'application/json' });
    if (u.pathname === '/logout') { S.delete(sid); return go(res, '/'); }
    st.homeHits++; return send(res, 200, home());
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r({ url: 'http://127.0.0.1:' + srv.address().port, st, close: () => srv.close() })));
}
