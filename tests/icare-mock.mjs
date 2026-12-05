// A SIMULATED i-CARE for tests (4 Dec 2026) – listens on 127.0.0.1 only. No real i-CARE, no member data.
// Sign-in page (user + password) → "OTP Verification" page (a 6-digit code, valid CODE_MS) → home page with Patient Information.
// Sessions are session cookies (gone when the browser closes) and end after IDLE_MS without a request – like i-CARE.
// /__ctl/* lets the test act as "the person's phone" (read the code that was "sent") and as i-CARE (end all sessions).
import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';

export function startMock({ port = 0, idleMs = 45000, codeMs = 5 * 60000 } = {}) {
  const S = new Map();   // sid -> { state: 'otp' | 'in', seen, code, codeAt, err }
  const st = { logins: 0, otpSent: 0, otpOk: 0, otpBad: 0, homeHits: 0, searches: [], code: '', dropped: 0 };
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
  const loginPage = () => page('i-CARE', '<h3>i-CARE Login</h3><form method="post" action="/login"><input type="text" name="u"> <input type="password" name="p"> <button type="submit">Login</button></form>');
  const otpPage = (err) => page('OTP Verification', '<h3>OTP Verification</h3><p>Secure your account now</p>' + (err ? '<p style="color:red">' + err + '</p>' : '')
    + '<form method="post" action="/otp">Enter OTP: <input type="text" name="otp" maxlength="6" autocomplete="off"> <button type="submit">Verify</button></form><a href="/resend">Resend OTP</a> <a href="/cancel">Cancel</a>');
  const home = () => page('i-CARE', '<div>User Name : MOCK TEST USER &nbsp; <a href="/logout">[Log Out]</a></div><div>Check Eligibility · Prior Approval · Patient Information</div><div id="WorkArea"></div>'
    + '<script>window.ColdFusion = { navigate: (u, t) => fetch("/Assistance/Index.cfm").then((r) => r.text()).then((h) => { document.getElementById(t).innerHTML = h; }) };</script>');
  const search = () => '<input id="Contnbr"> <input id="txtReference"> <input id="IndNbr"> <button id="btnPatientInfo" onclick="fetch(\'/__ctl/searched?m=\' + encodeURIComponent(document.getElementById(\'IndNbr\').value)); document.getElementById(\'WorkArea\').innerHTML = /^77/.test(document.getElementById(\'IndNbr\').value) ? \'<b>Adherent not eligible : </b><span>Specified adherent is restricted to user</span>\' : \'No record found\';">Search</button>';   // a card starting 77 = another insurer (like i-CARE)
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
    if (u.pathname === '/logout') { S.delete(sid); return go(res, '/'); }
    st.homeHits++; return send(res, 200, home());
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r({ url: 'http://127.0.0.1:' + srv.address().port, st, close: () => srv.close() })));
}
