// Sarwa Chronic – mail bridge over the mail server's web service (8 Dec 2026). No Outlook.
//
// Why: the Outlook version drives Outlook itself, and Outlook asks "A program is trying to access email address information /
// send an email on your behalf" whenever the antivirus of the PC is out of date. Until someone at the PC answers, no email
// becomes a ticket and no reply goes out. This version does not touch Outlook: it talks to the mail server (Exchange Web
// Services – the service Outlook on the web uses) over HTTPS, signed in as the Windows user of this PC by Windows itself
// (curl.exe, single sign-on). No password or token is stored or seen, no security setting is changed, no prompt is answered.
//
//   1) SAVE  every new email of the Chronic mailbox (Inbox and all its subfolders) is uploaded as .eml to the helpdesk,
//            where it becomes a ticket. Emails the team sent from the mailbox join their tickets.
//   2) SEND  replies written in the helpdesk are sent from the mailbox as a reply in the original thread; the helpdesk is
//            told "sent" only after the mail server accepted it, with the people who really received it.
//
// Same state file and same helpdesk calls as Save-ChronicEmails.ps1 (the Outlook version), so an email saved by one is known
// to the other by its internet message id. Never moves, marks or deletes emails in the mailbox.
// Exit code: 0 fine · 1 this run failed (tried again next time) · 3 the web service cannot be used from here (no network /
// sign-in refused) · 4 the mailbox does not let this Windows user send (sending goes back to Outlook) · 10 replies are
// waiting and this run was told not to send.
//
//   node mail-web.mjs [--dry-run] [--draft-only] [--no-send] [--send-only] [--mailbox=a@b] [--exclude=gmhis,x] [--host=name]
//   --dry-run   look only: says what it would save and send, changes nothing anywhere
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, rmSync, appendFileSync, statSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import tls from 'node:tls';

// ------------------------------------------------------------------ pure helpers (tested in tests/regressions.mjs) ----
// which of the files are not on the sent copy (names compared without case and spaces; two files of one name are counted) – pure; tested
export const filesLeftOut = (want, on) => { const key = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ''), left = (on || []).map(key); return (want || []).filter((n) => { const i = left.indexOf(key(n)); if (i < 0) return true; left.splice(i, 1); return false; }); };
export const xesc = (s) => String(s ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
// errors that another try cannot cure (pure; tested)
export const PERMANENT = /no recipient|Attachment missing|ErrorInvalidRecipients|ErrorInvalidSmtpAddress/;
export const cleanName = (n) => String(n ?? '').replace(/[<>;"]/g, ' ').replace(/\s+/g, ' ').trim();
const lc = (s) => String(s ?? '').toLowerCase();

// a small reader for the mail server's answers (well-formed XML, no DTD): { name (without prefix), attrs, kids, text }
export function parseXml(s) {
  const root = { name: '#doc', attrs: {}, kids: [], text: '' }, stack = [root]; let i = 0; const n = s.length;
  const dec = (t) => t.indexOf('&') < 0 ? t : t.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, e) => e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'amp' ? '&' : e === 'quot' ? '"' : e === 'apos' ? "'" : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
  while (i < n) {
    const lt = s.indexOf('<', i); if (lt < 0) break;
    if (lt > i) stack[stack.length - 1].text += dec(s.slice(i, lt));
    if (s.startsWith('<?', lt)) { const e = s.indexOf('?>', lt); if (e < 0) break; i = e + 2; continue; }
    if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt); if (e < 0) break; i = e + 3; continue; }
    if (s.startsWith('<![CDATA[', lt)) { const e = s.indexOf(']]>', lt); if (e < 0) break; stack[stack.length - 1].text += s.slice(lt + 9, e); i = e + 3; continue; }
    let gt = lt + 1, q = ''; for (; gt < n; gt++) { const c = s[gt]; if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; }
    if (gt >= n) break;
    const tag = s.slice(lt + 1, gt); i = gt + 1;
    if (tag[0] === '/') { if (stack.length > 1) stack.pop(); continue; }
    const self = tag.endsWith('/'), body = self ? tag.slice(0, -1) : tag, sp = body.search(/\s/), full = sp < 0 ? body : body.slice(0, sp);
    const node = { name: full.includes(':') ? full.slice(full.indexOf(':') + 1) : full, attrs: {}, kids: [], text: '' };
    if (sp >= 0) for (const m of body.slice(sp).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[m[1].includes(':') ? m[1].slice(m[1].indexOf(':') + 1) : m[1]] = dec(m[2] ?? m[3] ?? '');
    stack[stack.length - 1].kids.push(node); if (!self) stack.push(node);
  }
  return root;
}
export const kid = (n, ...path) => { let c = n; for (const p of path) c = c && c.kids.find((k) => k.name === p); return c || null; };
export const kids = (n, name) => (n ? n.kids.filter((k) => !name || k.name === name) : []);
export const tx = (n, ...path) => { const c = path.length ? kid(n, ...path) : n; return c ? c.text : ''; };
export function all(n, name, out = []) { for (const k of (n ? n.kids : [])) { if (k.name === name) out.push(k); all(k, name, out); } return out; }

// the helpdesk's "a@b.c; Name <d@e.f>; Some Name" text -> tokens with email and/or name
export function tokens(s) {
  const out = [];
  for (let p of String(s ?? '').split(';')) { p = p.trim(); if (!p) continue;
    const ms = p.match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
    if (ms.length === 1) out.push({ email: ms[0].toLowerCase(), name: cleanName(p.replace(ms[0], '').replace(/\(\s*\)|\[\s*\]/g, '')) });
    else if (ms.length > 1) for (const m of ms) out.push({ email: m.toLowerCase(), name: '' });
    else out.push({ email: '', name: cleanName(p) }); }
  return out;
}
// one person of an email as the mail server gives it (a <Mailbox> node) -> { email ('' without a real address), name, raw, rt }
// (2 Jan 2027, CHR-004411) an email can carry a broken recipient: the "address" of one person was the text "approval <a@b.c>" in quotes.
// Copied back as it was, the server refused the whole reply. The one real address inside such a text is used; a text with "@" that
// holds no single address is marked bad and never sent (the helpdesk shows who did not get the reply). Pure; tested.
const ADDR_OK = /^[^\s<>"(),;:@\\]+@[^\s<>"(),;:@\\]+$/;
export const addrFix = (raw) => { raw = String(raw ?? '').trim(); if (ADDR_OK.test(raw) || /^"[^"<>]+"@[^\s<>"(),;:@\\]+$/.test(raw)) return raw;   // ("quoted name"@domain is a full address, kept as it is) whole pieces only – an address is never cut out of a longer word
  const ps = raw.split(/[\s<>"()\[\],;:]+/).map((x) => x.replace(/^'(.*)'$/, '$1')).filter((x) => x.includes('@'));
  return ps.length && ps.every((x) => ADDR_OK.test(x) && /\.[^.@]{2,}$/.test(x)) && new Set(ps.map((x) => x.toLowerCase())).size === 1 ? ps[0] : ''; };
export function person(m) { if (!m) return null; let raw = tx(m, 'EmailAddress'), bad = false; const rt = tx(m, 'RoutingType') || 'SMTP';
  if (rt === 'SMTP' && /@/.test(raw)) { const f = addrFix(raw); if (f) raw = f; else bad = true; }
  return { email: !bad && /@/.test(raw) && rt === 'SMTP' ? raw.toLowerCase() : '', name: tx(m, 'Name'), raw, rt, ...(bad ? { bad: true } : {}) }; }
export const people = (node) => kids(node, 'Mailbox').map(person).filter((p) => p && (p.raw || p.name));
// "Name <a@b.c>; Name2 <d@e.f>" (the helpdesk shows and answers these)
export const addrText = (ps) => ps.map((p) => { const n = cleanName(p.name); return p.email ? (n && n.toLowerCase() !== p.email ? `${n} <${p.email}>` : p.email) : n; }).filter(Boolean).join('; ');
export const recipOut = (ps, type) => ps.map((p) => ({ type, email: p.email || '', name: p.name || '' }));
// REAL Reply All, worked out here exactly as Outlook does it for the mailbox: To = the sender (or the Reply-To people) + everyone
// on To, Cc = everyone on Cc; our own mailbox is left out. Then the people the agent removed on purpose (job.removed) go and the
// people the agent added come in. A name without an address is never guessed.
export function mergeReplyAll(orig, job, own) {
  const rmE = new Set(), rmN = new Set();
  for (const t of tokens([].concat(job.removed || []).join(';'))) { if (t.email) rmE.add(t.email); else if (t.name) rmN.add(t.name.toLowerCase()); }
  const isOff = (e, n) => { n = cleanName(n).toLowerCase(); return !!((e && (e === own || rmE.has(e))) || (n && rmN.has(n))); };
  const to = [], cc = [], have = new Set(), haveN = new Set(), bad = [];
  const typed = tokens([job.to, job.cc].join(';')), typedE = new Set(typed.map((t) => t.email).filter(Boolean)), typedN = new Set(typed.filter((t) => t.email && t.name).map((t) => t.name.toLowerCase()));   // a broken person the agent typed an address for is not "missing"
  const put = (list, p) => { if (p.bad) { const n = cleanName(p.name) || cleanName(p.raw); const inside = (String(p.raw).match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map(lc);   // the agent typed every address that stands in the broken text: nobody is missing (nor when the agent removed them)
      if (!isOff('', p.name) && !isOff('', n) && !typedN.has(n.toLowerCase()) && !(inside.length && inside.every((a) => typedE.has(a) || rmE.has(a))) && !bad.some((b) => b.name === n)) bad.push({ type: list === cc ? 'cc' : 'to', email: '', name: n }); return; }   // never sent as it is
    const k = p.email || 'raw:' + lc(p.raw) + '|' + lc(p.name); if (have.has(k) || isOff(p.email, p.name)) return; have.add(k); const n = cleanName(p.name).toLowerCase(); if (n) haveN.add(n); list.push(p); };
  for (const p of ((orig.replyTo || []).length ? orig.replyTo : (orig.from || []))) if (p) put(to, p);
  for (const p of orig.to || []) put(to, p);
  for (const p of orig.cc || []) put(cc, p);
  const skipped = [];
  for (const [s, list] of [[job.to, to], [job.cc, cc]]) for (const t of tokens(s)) {
    if (t.email) put(list, { email: t.email, name: t.name, raw: t.email, rt: 'SMTP' });
    else if (t.name && !haveN.has(t.name.toLowerCase()) && !rmN.has(t.name.toLowerCase())) skipped.push(t.name);
  }
  // expected = Reply All of the email answered (real addresses) + what the agent added - what the agent removed
  const exp = new Map();
  for (const p of orig.from || []) if (p && p.email) exp.set(p.email, { type: 'to', email: p.email, name: p.name || '' });
  for (const [l, type] of [[orig.to, 'to'], [orig.cc, 'cc']]) for (const p of l || []) if (p.email && !exp.has(p.email)) exp.set(p.email, { type, email: p.email, name: p.name || '' });
  for (const [s, type] of [[job.to, 'to'], [job.cc, 'cc']]) for (const t of tokens(s)) if (t.email && !exp.has(t.email)) exp.set(t.email, { type, email: t.email, name: t.name });
  return { to, cc, expected: [...exp.values()].filter((x) => !isOff(x.email, x.name)), skipped, bad };
}
export const missingOf = (expected, actual) => { const a = new Set((actual || []).map((r) => r.email).filter(Boolean)); return (expected || []).filter((x) => x.email && !a.has(x.email)); };
export const mbXml = (ps, tag) => !ps || !ps.length ? '' : `<t:${tag}>` + ps.map((p) => '<t:Mailbox>' + (p.name ? `<t:Name>${xesc(p.name)}</t:Name>` : '') + `<t:EmailAddress>${xesc(p.raw || p.email)}</t:EmailAddress>` + (p.rt && p.rt !== 'SMTP' ? `<t:RoutingType>${xesc(p.rt)}</t:RoutingType>` : '') + '</t:Mailbox>').join('') + `</t:${tag}>`;
// the attachments of an email as the helpdesk expects them. inline = a picture really shown inside the email text (its
// Content-ID is used by the HTML); other help desks give normal attachments a Content-ID too, so that alone is not "inline".
export function attList(attsNode, html) {
  const h = lc(html);
  return kids(attsNode).filter((a) => a.name === 'FileAttachment' || a.name === 'ItemAttachment').map((a) => { const cid = tx(a, 'ContentId'), ref = !!(cid && h && h.includes('cid:' + cid.toLowerCase())); return { name: tx(a, 'Name'), size: +tx(a, 'Size') || 0, type: a.name === 'ItemAttachment' ? 5 : 1, hidden: ref, inline: ref }; });
}
export const PROP_OUT = '<t:ExtendedFieldURI DistinguishedPropertySetId="PublicStrings" PropertyName="ChronicOutId" PropertyType="String"/>';
export const PROP_CONV = '<t:ExtendedFieldURI PropertyTag="0x3013" PropertyType="Binary"/>';
const extProp = (it, test) => { const p = kids(it, 'ExtendedProperty').find((e) => test((kid(e, 'ExtendedFieldURI') || { attrs: {} }).attrs)); return p ? tx(p, 'Value') : ''; };
// the conversation id as Outlook shows it (hex) – the helpdesk threads by it, so both versions must give the same value
export const convHex = (it) => { const v = extProp(it, (a) => lc(a.PropertyTag) === '0x3013'); return v ? Buffer.from(v, 'base64').toString('hex').toUpperCase() : ''; };
export const outIdOf = (it) => extProp(it, (a) => a.PropertyName === 'ChronicOutId');
const isoZ = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const restrictSince = (field, d) => `<m:Restriction><t:IsGreaterThanOrEqualTo><t:FieldURI FieldURI="${field}"/><t:FieldURIOrConstant><t:Constant Value="${isoZ(d)}"/></t:FieldURIOrConstant></t:IsGreaterThanOrEqualTo></m:Restriction>`;
export const restrictOut = (id) => `<m:Restriction><t:IsEqualTo>${PROP_OUT}<t:FieldURIOrConstant><t:Constant Value="${xesc(id)}"/></t:FieldURIOrConstant></t:IsEqualTo></m:Restriction>`;
export const restrictMid = (mid) => `<m:Restriction><t:IsEqualTo><t:FieldURI FieldURI="message:InternetMessageId"/><t:FieldURIOrConstant><t:Constant Value="${xesc(mid)}"/></t:FieldURIOrConstant></t:IsEqualTo></m:Restriction>`;
// how an email is known: by its internet message id (the same in Outlook and on the web), else by its id on the server
export const keyOf = (mid, itemId) => (mid ? 'mid:' + String(mid).toLowerCase() : String(itemId));
const p2 = (n) => String(n).padStart(2, '0');
// pending file name: local time received + a short tag of the key (stable, so the same email never uploads under two names)
export function fileName(key, date, dir) { const d = new Date(date); return (dir === 'out' ? 'sent_' : '') + `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}_` + createHash('sha1').update(key).digest('hex').slice(0, 8) + '.eml'; }
export const localDay = (date) => { const d = new Date(date); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
// the folders to read: the Inbox itself and its subfolders, without the excluded ones and everything under them
export function pickFolders(inbox, allFolders, exclude) {
  const ex = new Set((exclude || []).map((x) => x.trim().toLowerCase())), off = new Set(); let changed = true;
  while (changed) { changed = false; for (const f of allFolders) if (!off.has(f.id) && (ex.has(f.name.trim().toLowerCase()) || off.has(f.parent))) { off.add(f.id); changed = true; } }
  return [{ id: inbox.id, name: inbox.name }, ...allFolders.filter((f) => !off.has(f.id)).map((f) => ({ id: f.id, name: f.name }))];
}
// what to do with a reply that was handed to the mail server before (journal) and is not in Sent Items yet:
// 'send' its draft is still in Drafts (it never left) · 'wait' it left Drafts a moment ago · 'lost' it left long ago – never sent again
export const afterHandOver = (handedAt, draftThere, now = Date.now()) => (draftThere ? 'send' : now - Date.parse(handedAt) < 15 * 60000 ? 'wait' : 'lost');
export const WEB_DOWN = 'WEBMAIL-DOWN: ';
export const MBX_LOST = 'MAILBOX-ACCESS-LOST: ';
// 19 Dec 2026: the PC crashed (fatal hardware error) at 09:05 while state.json was being saved; the file came back filled with
// blanks and every run then stopped at reading it ("not valid JSON") - no email in or out for 3 hours, shown as "mail server not
// reachable". Files are now saved crash-safe: written in full and flushed to the disk first, then swapped in, the previous good
// copy kept as <file>.bak. A damaged file is read from that copy, or started fresh - never a reason to stop.
export function writeSafe(f, text) {
  const tmp = `${f}.tmp-${process.pid}`, fd = openSync(tmp, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  if (existsSync(f)) { try { rmSync(f + '.bak', { force: true }); renameSync(f, f + '.bak'); } catch { } }
  renameSync(tmp, f);
}
export function readSafe(f, warn) {
  for (const p of [f, f + '.bak']) {
    if (!existsSync(p)) continue;
    try {
      const t = readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      if (!t.replace(/[\s\0]/g, '')) throw new Error('the file is blank (damaged)');
      const v = JSON.parse(t); if (!v || typeof v !== 'object') throw new Error('not a data file');
      if (p !== f && warn) warn(`${f.split(/[\\/]/).pop()} was damaged - the last good copy (.bak) was used`);
      return v;
    } catch (e) { if (p === f && warn) warn(`${f.split(/[\\/]/).pop()} cannot be read (${String(e.message).slice(0, 80)})`); }
  }
  return {};
}   // exit 5: this Windows user can no longer open the Chronic mailbox

// ------------------------------------------------------------------ the run ----
async function main(argv) {
  const flag = (n) => argv.includes('--' + n), opt = (n, d) => { const a = argv.find((x) => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
  // 8 Dec 2026: the antivirus of this PC inspects secure connections with a certificate that Windows trusts (IT installed it).
  // Node brings its own list of authorities and does not know that certificate, so every connection to the helpdesk failed
  // ("self-signed certificate in certificate chain"). This program now trusts what Windows trusts - exactly like Outlook, Chrome
  // and PowerShell on this PC. Checking of certificates stays ON, and the antivirus goes on inspecting what leaves.
  try { tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]); } catch { }
  const DRY = flag('dry-run'), DRAFT = flag('draft-only'), NOSEND = flag('no-send'), SENDONLY = flag('send-only');
  const KNOWN_BEFORE = Date.parse(opt('known-before', '')) || 0;   // by hand only - see the intake loop
  const MAILBOX = opt('mailbox', 'Chronic@sarwa.life'), EXCLUDE = opt('exclude', 'gmhis').split(',').filter(Boolean), HOST = opt('host', 'mail.contact.eg');
  const FIRST_H = 24, OVERLAP_MIN = +opt('overlap', 30), SWEEP_H = 48, SWEEP_EVERY_MIN = 5;
  const HOME = join(process.env.LOCALAPPDATA, 'ChronicIntake'), STATE = join(HOME, 'state.json'), LOGF = join(HOME, 'log.txt'), PENDING = join(HOME, 'pending'), BLOCKED = join(HOME, 'blocked');
  const WEBTMP = join(HOME, 'web-tmp'), ROUTEF = join(HOME, 'web-route.json'), FOLDERF = join(HOME, 'web-folders.json'), JOURNAL = join(HOME, 'web-send-journal.json'), LOCK = join(HOME, 'web-run.lock'), WEBSAVED = join(HOME, 'web-saved.json');
  const CURL = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe'), URL_EWS = `https://${HOST}/EWS/Exchange.asmx`, PC = os.hostname().toUpperCase();
  for (const d of [HOME, PENDING, WEBTMP]) mkdirSync(d, { recursive: true });
  const readJson = (f) => JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  const stamp = () => { const d = new Date(); return `${localDay(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };
  const log = (m) => { const line = `${stamp()}  ${m}`; if (!DRY) { try { appendFileSync(LOGF, line + '\r\n'); } catch { } } console.log(line); };
  const cfg = readJson(join(HOME, 'bridge.json'));
  const why = (e) => { const c = e && e.cause, m = String((e && e.message) || e); return c ? `${m} [${[c.code, c.message].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 160)}]` : m; };
  const bridge = async (body) => { const r = await fetch(cfg.url, { method: 'POST', headers: { 'x-bridge-token': cfg.token, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`helpdesk ${r.status}: ${j.error || ''}`); return j; };

  // one run at a time (the loop starts the runs one after the other; this guards a run started by hand)
  try { const l = readJson(LOCK); if (Date.now() - Date.parse(l.at) < 15 * 60000) { let alive = true; try { process.kill(l.pid, 0); } catch { alive = false; } if (alive) { log('Another web run is still working - skipped.'); return 0; } } } catch { }
  writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));

  // ---- the mail server ----
  const run = (file, args, ms) => new Promise((res) => execFile(file, args, { windowsHide: true, timeout: ms, maxBuffer: 1 << 20 }, (err, stdout) => res({ exit: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(stdout || '').trim() })));
  let route = null;   // '' = by name, else "host:443:address" for curl --resolve (the certificate is still checked against the name)
  const SOAP_A = '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"><soap:Header><t:RequestServerVersion Version="Exchange2013"/></soap:Header><soap:Body>', SOAP_B = '</soap:Body></soap:Envelope>';
  async function post(body, timeoutS, via) {
    const id = randomBytes(6).toString('hex'), req = join(WEBTMP, `q${id}.xml`), res = join(WEBTMP, `r${id}.xml`);
    writeFileSync(req, SOAP_A + body + SOAP_B);
    try {
      const a = ['-s', '-m', String(timeoutS), '--connect-timeout', '8', '--ntlm', '-u', ':']; if (via) a.push('--resolve', via);
      a.push('-H', 'Content-Type: text/xml; charset=utf-8', '--data-binary', '@' + req, '-o', res, '-w', '%{http_code}', URL_EWS);
      const r = await run(CURL, a, (timeoutS + 20) * 1000);
      return { code: r.out || '000', text: existsSync(res) ? readFileSync(res, 'utf8') : '' };
    } finally { for (const f of [req, res]) { try { unlinkSync(f); } catch { } } }
  }
  // how to reach the mail server: by its name, or – where the company's inner name service gives an address this PC cannot
  // reach – by the address the public name service gives for the same name
  async function routes(all) {
    let last = null;
    try { const r = readJson(ROUTEF); if (r.host === HOST) { last = r.resolve; if (!all && Date.now() - Date.parse(r.at) < 15 * 60000) return [r.resolve]; } } catch { }
    const list = last === null || last === '' ? [''] : [last, ''];   // the way that worked last time stays the first one tried
    for (const s of ['1.1.1.1', '8.8.8.8']) { try { const rs = new Resolver({ timeout: 3000, tries: 1 }); rs.setServers([s]); for (const ip of await rs.resolve4(HOST)) { const v = `${HOST}:443:${ip}`; if (!list.includes(v)) list.push(v); } } catch { } }
    return list;
  }
  async function ews(body, timeoutS = 120) {
    let r = null;
    if (route === null) {
      // 8 Dec 2026 (c): at 11:59 one connection failed and the whole round was called "mail server down". Now the way that worked
      // last is tried, then every way, then every way once more after a short wait - only then is the round given up.
      // (the first request of a run only reads; a request that sends is never repeated)
      for (let pass = 0; pass < 3 && route === null; pass++) {
        if (pass) await new Promise((res) => setTimeout(res, 3000));
        for (const via of await routes(pass > 0)) { r = await post(body, timeoutS, via); if (r.code !== '000') { route = via; try { writeFileSync(ROUTEF, JSON.stringify({ host: HOST, at: new Date().toISOString(), resolve: via })); } catch { } break; } }
      }
      if (route === null) throw new Error(WEB_DOWN + 'the mail server cannot be reached (network?)'); }
    else r = await post(body, timeoutS, route);
    if (r.code === '000') throw new Error(WEB_DOWN + 'no answer from the mail server');
    if (r.code === '401' || r.code === '403') throw new Error(WEB_DOWN + `the mail server refused the Windows sign-in of this PC (${r.code})`);
    const x = parseXml(r.text); const f = all(x, 'Fault')[0];
    if (f) throw new Error('web mail: ' + (tx(f, 'faultstring') || 'fault').replace(/\s+/g, ' ').slice(0, 300));
    if (r.code !== '200') throw new Error('web mail: http ' + r.code);
    return x;
  }
  const errOf = (x) => { const bad = (function f(n) { for (const k of n.kids) { if (k.attrs.ResponseClass === 'Error') return k; const d = f(k); if (d) return d; } return null; })(x); return bad ? `${tx(bad, 'ResponseCode')} - ${tx(bad, 'MessageText')}` : ''; };
  const check = (x, what) => { const e = errOf(x); if (e) throw new Error(`web mail (${what}): ${e}`); return x; };
  const MBX = `<t:Mailbox><t:EmailAddress>${xesc(MAILBOX)}</t:EmailAddress></t:Mailbox>`, DF = (id) => `<t:DistinguishedFolderId Id="${id}">${MBX}</t:DistinguishedFolderId>`;
  const fx = (f) => (f.dist ? DF(f.dist) : `<t:FolderId Id="${xesc(f.id)}"/>`);

  async function getFolders() {
    try { const c = readJson(FOLDERF); if (c.mailbox === MAILBOX && c.exclude === EXCLUDE.join('|') && Date.now() - Date.parse(c.at) < 30 * 60000 && c.list.length) return c.list; } catch { }
    let x = await ews(`<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI="folder:DisplayName"/></t:AdditionalProperties></m:FolderShape><m:FolderIds>${DF('inbox')}</m:FolderIds></m:GetFolder>`);
    // 13 Dec 2026, 22:22: the mail server answered "ErrorItemNotFound" for the Chronic inbox, every round, while this Windows user's
    // OWN inbox opened fine = the user's access to the Chronic mailbox had been removed on the mail server. That was reported as
    // "mail server not reachable / reports OK". Now it is told apart and reported as exactly that (exit 5), at once.
    { const e = errOf(x);
      if (e && /ErrorItemNotFound|ErrorAccessDenied|ErrorNonExistentMailbox|ErrorFolderNotFound|ErrorMailboxMoveInProgress/.test(e)) {
        const mine = errOf(await ews(`<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape></m:FolderShape><m:FolderIds><t:DistinguishedFolderId Id="inbox"/></m:FolderIds></m:GetFolder>`));
        if (!mine) throw new Error(MBX_LOST + `the mail server no longer lets this Windows user (${process.env.USERNAME || '?'}) open ${MAILBOX} (${e.split(' - ')[0]}); this user's own mailbox opens fine`);
      }
      check(x, 'inbox'); }
    const inb = all(x, 'Folder')[0], inbox = { id: kid(inb, 'FolderId').attrs.Id, name: tx(inb, 'DisplayName') };
    x = check(await ews(`<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI="folder:DisplayName"/><t:FieldURI FieldURI="folder:ParentFolderId"/></t:AdditionalProperties></m:FolderShape><m:ParentFolderIds>${DF('inbox')}</m:ParentFolderIds></m:FindFolder>`), 'folders');
    const list = pickFolders(inbox, kids(all(x, 'Folders')[0]).map((f) => ({ id: kid(f, 'FolderId').attrs.Id, name: tx(f, 'DisplayName'), parent: (kid(f, 'ParentFolderId') || { attrs: {} }).attrs.Id || '' })), EXCLUDE);
    try { writeFileSync(FOLDERF, JSON.stringify({ mailbox: MAILBOX, exclude: EXCLUDE.join('|'), at: new Date().toISOString(), list })); } catch { }
    return list;
  }
  // every item of the folders that passes the restriction: { node, folder } – one call for all folders; a folder with more than a page is read on
  async function findItems(folders, restriction, extra = '') {
    const shape = `<m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI="item:DateTimeReceived"/><t:FieldURI FieldURI="item:DateTimeSent"/><t:FieldURI FieldURI="message:InternetMessageId"/><t:FieldURI FieldURI="item:ItemClass"/>${extra}</t:AdditionalProperties></m:ItemShape>`, PAGE = 250;
    const call = (fs, offset) => ews(`<m:FindItem Traversal="Shallow">${shape}<m:IndexedPageItemView MaxEntriesReturned="${PAGE}" Offset="${offset}" BasePoint="Beginning"/>${restriction}<m:ParentFolderIds>${fs.map(fx).join('')}</m:ParentFolderIds></m:FindItem>`, 300);
    const out = [], rms = all(await call(folders, 0), 'FindItemResponseMessage');
    for (let i = 0; i < rms.length; i++) {
      let rm = rms[i]; const f = folders[i] || { name: '?' };
      if (rm.attrs.ResponseClass === 'Error') { try { unlinkSync(FOLDERF); } catch { } throw new Error(`web mail (folder ${f.name}): ${tx(rm, 'ResponseCode')}`); }
      for (let offset = 0; ;) {
        const root = kid(rm, 'RootFolder'), items = kids(kid(root, 'Items'));
        for (const it of items) out.push({ node: it, folder: f.name });
        if (!root || root.attrs.IncludesLastItemInRange !== 'false' || !items.length || offset > 20000) break;
        offset += items.length; rm = all(check(await call([f], offset), 'folder ' + f.name), 'FindItemResponseMessage')[0];
      }
    }
    return out;
  }
  const FULL = '<t:FieldURI FieldURI="item:Subject"/><t:FieldURI FieldURI="item:Body"/><t:FieldURI FieldURI="message:From"/><t:FieldURI FieldURI="message:Sender"/><t:FieldURI FieldURI="message:ReplyTo"/><t:FieldURI FieldURI="item:DateTimeReceived"/><t:FieldURI FieldURI="item:DateTimeSent"/><t:FieldURI FieldURI="message:InternetMessageId"/><t:FieldURI FieldURI="item:InReplyTo"/><t:FieldURI FieldURI="message:References"/><t:FieldURI FieldURI="item:DisplayTo"/><t:FieldURI FieldURI="item:DisplayCc"/><t:FieldURI FieldURI="message:ToRecipients"/><t:FieldURI FieldURI="message:CcRecipients"/><t:FieldURI FieldURI="message:BccRecipients"/><t:FieldURI FieldURI="item:Attachments"/>' + PROP_CONV + PROP_OUT;
  const getFull = async (itemId, mime) => kids(all(check(await ews(`<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:IncludeMimeContent>${mime ? 'true' : 'false'}</t:IncludeMimeContent><t:BodyType>HTML</t:BodyType><t:AdditionalProperties>${FULL}</t:AdditionalProperties></m:ItemShape><m:ItemIds><t:ItemId Id="${xesc(itemId)}"/></m:ItemIds></m:GetItem>`, 600), 'email'), 'Items')[0])[0];
  // our own reply (by its helpdesk id) in Sent Items / Drafts: its id on the server, or ''
  const findOut = async (dist, outId) => { const it = kids(all(check(await ews(`<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape><m:IndexedPageItemView MaxEntriesReturned="3" Offset="0" BasePoint="Beginning"/>${restrictOut(outId)}<m:ParentFolderIds>${DF(dist)}</m:ParentFolderIds></m:FindItem>`), 'looking for ' + outId), 'Items')[0])[0]; return it ? kid(it, 'ItemId').attrs.Id : ''; };
  const itemKey = async (itemId) => kid(kids(all(check(await ews(`<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape><m:ItemIds><t:ItemId Id="${xesc(itemId)}"/></m:ItemIds></m:GetItem>`), 'draft'), 'Items')[0])[0], 'ItemId').attrs;
  // a display name -> its address from the company address book; only when exactly one person matches (never guessed)
  async function resolveName(name) {
    try { const x = await ews(`<m:ResolveNames ReturnFullContactData="false" SearchScope="ActiveDirectoryContacts"><m:UnresolvedEntry>${xesc(name)}</m:UnresolvedEntry></m:ResolveNames>`);
      const ms = all(x, 'Resolution').map((r) => kid(r, 'Mailbox')).filter((m) => m && /@/.test(tx(m, 'EmailAddress'))), exact = ms.filter((m) => cleanName(tx(m, 'Name')).toLowerCase() === name.trim().toLowerCase());
      if (exact.length === 1) return tx(exact[0], 'EmailAddress').toLowerCase(); if (ms.length === 1) return tx(ms[0], 'EmailAddress').toLowerCase();
    } catch (e) { if (String(e.message).startsWith(WEB_DOWN)) throw e; }
    return '';
  }
  const recipsOf = (it) => [...recipOut(people(kid(it, 'ToRecipients')), 'to'), ...recipOut(people(kid(it, 'CcRecipients')), 'cc'), ...recipOut(people(kid(it, 'BccRecipients')), 'bcc')];

  let exit = 0;
  try {
    // --test-send=a@b.c : ONE plain test email from the mailbox to that address, run by hand when a person asked for it. It proves
    // that this Windows user may send as the mailbox (the mail server checks that only at the moment of sending). Nothing else runs.
    const TEST_TO = opt('test-send', '');
    if (TEST_TO) {
      if (!/^[^@\s<>;,]+@[^@\s<>;,]+\.[A-Za-z]{2,}$/.test(TEST_TO)) { console.log('TEST SEND: not an email address'); return 1; }
      const d = kid(kids(all(check(await ews(`<m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId>${DF('drafts')}</m:SavedItemFolderId><m:Items><t:Message><t:Subject>Test - Chronic helpdesk mail link</t:Subject><t:Body BodyType="HTML">${xesc('<p>This is a test of the direct mail link of the Chronic helpdesk. No action is needed.</p>')}</t:Body><t:ExtendedProperty>${PROP_OUT}<t:Value>test-${Date.now()}</t:Value></t:ExtendedProperty>${mbXml([{ email: TEST_TO, raw: TEST_TO, name: '', rt: 'SMTP' }], 'ToRecipients')}<t:From>${MBX}</t:From></t:Message></m:Items></m:CreateItem>`), 'test draft'), 'Items')[0])[0], 'ItemId');
      const e = errOf(await ews(`<m:SendItem SaveItemToFolder="true"><m:ItemIds><t:ItemId Id="${xesc(d.attrs.Id)}" ChangeKey="${xesc(d.attrs.ChangeKey || '')}"/></m:ItemIds><m:SavedItemFolderId>${DF('sentitems')}</m:SavedItemFolderId></m:SendItem>`));
      if (e) { console.log('TEST SEND refused by the mail server: ' + e + '  (the unsent test stays in Drafts)'); return /ErrorSendAsDenied|ErrorAccessDenied/.test(e) ? 4 : 1; }
      console.log('TEST SEND accepted by the mail server: this Windows user may send as ' + MAILBOX); return 0;
    }
    // ---- state: the same file as the Outlook version (last run, emails already saved, replies already sent) ----
    let s = readSafe(STATE, log);   // damaged -> its last good copy, else a fresh start (look back 24 h, sweep 48 h): never a stop
    // 8 Dec 2026 (b): the Outlook script can be working at the same time (its send waits for a person to answer Outlook's question)
    // and writes the state file from what it read when it started. What THIS link saved is therefore also kept in its own file
    // and read back here, so an email is never taken twice and the look-back never moves backwards.
    let ws = readSafe(WEBSAVED, log);
    const entry = (v) => typeof v === 'string' ? { t: v, mid: '' } : { t: v.t, mid: String(v.mid || '') };
    const saved = {}; for (const [k, v] of Object.entries({ ...(ws.saved || {}), ...(s.saved || {}) })) saved[k] = entry(v);
    const sentOut = { ...(s.sentOut || {}) }, retry = { ...(s.retry || {}) }, blocked = { ...(ws.blocked || s.blocked || {}) };
    const untold = { ...(ws.untold || {}) };   // 23b: what the helpdesk could not be told yet: outbox id -> { t, body } (told again until it answers; an email is never sent from here)
    const later = (a, b) => { const x = [a, b].filter(Boolean).map((v) => new Date(v)).filter((d) => !isNaN(d)); return x.length ? new Date(Math.max(...x)) : null; };
    const now = new Date(), lastRun = later(s.lastRunUtc, ws.lastRunUtc), lastSweep = later(s.lastSweepUtc, ws.lastSweepUtc), lastSent = later(s.lastSentUtc, ws.lastSentUtc);
    let since = lastRun ? new Date(lastRun - OVERLAP_MIN * 60000) : new Date(now - FIRST_H * 3600000); const normalSince = since;
    const sweep = !SENDONLY && (DRY || !lastSweep || now - lastSweep >= SWEEP_EVERY_MIN * 60000);
    if (sweep) { const sw = new Date(now - SWEEP_H * 3600000); if (sw < since) since = sw; }
    let sentSince = lastSent ? new Date(lastSent - OVERLAP_MIN * 60000) : new Date(now - 4 * 86400000); if (DRY && sweep) sentSince = new Date(now - SWEEP_H * 3600000);
    const seenMid = new Set(Object.values(saved).map((v) => lc(v.mid)).filter(Boolean)), own = MAILBOX.toLowerCase();
    const known = (key, mid) => key in saved || (mid && seenMid.has(lc(mid)));
    const fresh = new Set(), remember = (key, mid, t) => { saved[key] = { t, mid: mid || '' }; fresh.add(key); if (mid) seenMid.add(lc(mid)); };

    const folders = await getFolders();

    // one email of the mailbox -> pending\<name>.eml + .json (what the helpdesk needs to know about it)
    async function saveOne(hit, dir) {
      const it = await getFull(kid(hit.node, 'ItemId').attrs.Id, true);
      const mid = tx(it, 'InternetMessageId'), when = new Date(tx(it, dir === 'out' ? 'DateTimeSent' : 'DateTimeReceived')), key = keyOf(mid, kid(hit.node, 'ItemId').attrs.Id);
      const mime = Buffer.from(tx(it, 'MimeContent'), 'base64'); if (!mime.length) throw new Error('the mail server gave an empty email');
      const name = fileName(key, when, dir), path = join(PENDING, name);
      const from = person(kid(it, 'From', 'Mailbox')), to = people(kid(it, 'ToRecipients')), cc = people(kid(it, 'CcRecipients'));
      const meta = { subject: tx(it, 'Subject'), from: dir === 'out' ? MAILBOX : from ? (from.email || from.raw) : '', received: when.toISOString(), day: localDay(when), folder: hit.folder, dir,
        conv: convHex(it), mid, inReplyTo: tx(it, 'InReplyTo'), refs: tx(it, 'References'), to: tx(it, 'DisplayTo'), cc: tx(it, 'DisplayCc'), toAddr: addrText(to), ccAddr: addrText(cc), via: 'web' };
      if (dir === 'out') meta.sender = tx(it, 'Sender', 'Mailbox', 'Name'); else { meta.fromName = from ? from.name : ''; meta.atts = attList(kid(it, 'Attachments'), tx(it, 'Body')); }
      writeFileSync(path, mime); writeFileSync(path + '.json', JSON.stringify(meta));
      return { key, mid, t: when.toISOString(), when, subject: meta.subject };
    }

    // ================= 1) SAVE new emails to pending\, then upload =================
    // what was read and saved is written down right after the mailbox was read and again at the end (8 Dec 2026): when the
    // helpdesk could not be reached, the run used to stop before this and fetched the same emails again every round
    const persist = async () => {
      // keep 120 days of saved emails (needed to recognise an email already saved), 30 days of sent replies
      const cut = now - 120 * 86400000, cut2 = now - 30 * 86400000, keep = {}, keepOut = {};
      for (const [k, v] of Object.entries(saved)) if (Date.parse(v.t) >= cut) keep[k] = v;
      for (const [k, v] of Object.entries(sentOut)) if (Date.parse(v.t) >= cut2) keepOut[k] = v;
      for (const k of Object.keys(untold)) if (!(Date.parse(untold[k].t) >= cut2)) delete untold[k];
      const out = { lastRunUtc: (SENDONLY && lastRun ? lastRun : now).toISOString(), lastSentUtc: (SENDONLY && lastSent ? lastSent : now).toISOString(), lastSweepUtc: (sweep ? now : lastSweep || now).toISOString(), saved: keep, sentOut: keepOut, retry, blocked };
      // this link's own record first (see the note where the state is read) ...
      const mine = {}; for (const [k, v] of Object.entries(keep)) if (fresh.has(k) || (ws.saved && k in ws.saved)) mine[k] = v;
      try { writeSafe(WEBSAVED, JSON.stringify({ lastRunUtc: out.lastRunUtc, lastSentUtc: out.lastSentUtc, lastSweepUtc: out.lastSweepUtc, saved: mine, blocked, untold })); } catch (e) { log('Could not write web-saved.json: ' + String(e.message || e)); }
      // ... then the shared state file, read again first: a run of the Outlook script may have ended meanwhile, and what it
      // recorded (replies it sent, emails it saved, its retry counts when this run did not send) must not be written over
      const f = readSafe(STATE);
      for (const [k, v] of Object.entries(f.saved || {})) if (!(k in out.saved) && Date.parse(entry(v).t) >= cut) out.saved[k] = entry(v);
      for (const [k, v] of Object.entries(f.sentOut || {})) if (!(k in out.sentOut) && Date.parse(v && v.t) >= cut2) out.sentOut[k] = v;
      if (NOSEND && f.retry) out.retry = f.retry;
      for (let n = 0; ; n++) { try { writeSafe(STATE, JSON.stringify(out)); break; } catch (e) { if (n >= 4) throw e; await new Promise((r) => setTimeout(r, 400)); } }
    };
    let count = 0, errors = 0, would = 0, knownN = 0, up = 0;
    const isMail = (n) => n.name === 'Message' && /^IPM\.Note/i.test(tx(n, 'ItemClass'));
    if (!SENDONLY) {
      for (const h of await findItems(folders, restrictSince('item:DateTimeReceived', since))) {
        const n = h.node; if (!isMail(n)) continue;
        const mid = tx(n, 'InternetMessageId'), key = keyOf(mid, kid(n, 'ItemId').attrs.Id);
        if (known(key, mid)) { knownN++; continue; }
        // --known-before=<time> (run by hand after the record of saved emails was lost, 19 Dec 2026): emails received before that
        // time already reached the helpdesk - recorded as taken, not downloaded again
        if (KNOWN_BEFORE && Date.parse(tx(n, 'DateTimeReceived')) < KNOWN_BEFORE) { if (!DRY) remember(key, mid, new Date(tx(n, 'DateTimeReceived')).toISOString()); knownN++; continue; }
        if (DRY) { would++; console.log(`  would save  [${h.folder}]  received ${tx(n, 'DateTimeReceived')}`); continue; }
        try { const r = await saveOne(h, 'in'); remember(r.key, r.mid, r.t); count++;
          if (r.when < normalSince) log(`Late email recovered  [${h.folder}]  received ${stampOf(r.when)} but picked up late: ${r.subject}`);
        } catch (e) { if (String(e.message).startsWith(WEB_DOWN)) throw e; errors++; log(`ERROR  [${h.folder}]  ${e.message}`); }
      }
      // ---- emails SENT from the mailbox by the team (Sent Items) -> shown in the ticket conversation ----
      // (replies sent by the helpdesk itself carry the ChronicOutId property and are skipped: they are already in the ticket)
      try {
        for (const h of await findItems([{ dist: 'sentitems', name: 'Sent Items' }], restrictSince('item:DateTimeSent', sentSince), PROP_OUT)) {
          const n = h.node; if (!isMail(n)) continue;
          const mid = tx(n, 'InternetMessageId'), key = keyOf(mid, kid(n, 'ItemId').attrs.Id);
          if (known(key, mid)) { knownN++; continue; }
          if (KNOWN_BEFORE && Date.parse(tx(n, 'DateTimeSent')) < KNOWN_BEFORE) { if (!DRY) remember(key, mid, new Date(tx(n, 'DateTimeSent')).toISOString()); knownN++; continue; }
          const ours = !!outIdOf(n);
          if (DRY) { if (!ours) { would++; console.log(`  would save  [Sent Items]  sent ${tx(n, 'DateTimeSent')}`); } continue; }
          if (ours) { remember(key, mid, new Date(tx(n, 'DateTimeSent')).toISOString()); continue; }
          try { const r = await saveOne(h, 'out'); remember(r.key, r.mid, r.t); count++; } catch (e) { if (String(e.message).startsWith(WEB_DOWN)) throw e; errors++; log(`ERROR  [Sent Items]  ${e.message}`); }
        }
      } catch (e) { if (String(e.message).startsWith(WEB_DOWN)) throw e; log('Sent Items not read: ' + e.message); }
      if (DRY) console.log(`DRY RUN save: ${folders.length} folder(s), since ${since.toISOString().slice(0, 16)} UTC: ${knownN} email(s) already saved, ${would} would be saved now.`);
      // upload everything waiting in pending\ (also retries earlier failures, e.g. no internet) – .msg from the Outlook version too
      for (const name of readdirSync(PENDING).filter((f) => /\.(msg|eml)$/i.test(f)).sort()) {
        const file = join(PENDING, name);
        if (DRY) { console.log(`  would upload  ${name}`); continue; }
        let meta = null;
        try {
          meta = readJson(file + '.json');
          const u = await bridge({ action: 'upload', day: meta.day, name });
          if (!u.exists) {
            const r = await fetch(u.signedUrl, { method: 'PUT', headers: { 'content-type': /\.eml$/i.test(name) ? 'message/rfc822' : 'application/vnd.ms-outlook' }, body: readFileSync(file), signal: AbortSignal.timeout(300000) });
            if (!r.ok) throw new Error(`(${r.status}) ${(await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160)}`);
            await bridge({ action: 'mail_add', path: u.path, subject: meta.subject, from_email: meta.from, received_at: meta.received, direction: meta.dir === 'out' ? 'out' : 'in',
              meta: { conv: meta.conv || '', mid: meta.mid || '', inReplyTo: meta.inReplyTo || '', refs: meta.refs || '', to: meta.to || '', cc: meta.cc || '', sender: meta.sender || '', folder: meta.folder || '', toAddr: meta.toAddr || '', ccAddr: meta.ccAddr || '', fromName: meta.fromName || '', atts: meta.atts || [] } });
          }
          unlinkSync(file); try { unlinkSync(file + '.json'); } catch { }
          delete blocked[name]; up++; log(`Uploaded  [${meta.folder}]  ${name}  ${meta.subject}`);
        } catch (e) {
          const msg = why(e);
          // the antivirus of this PC refuses to let this email out ("(499) Request has been forbidden by antivirus"): it judged the
          // content dangerous. That is not worked around: after 3 refusals the file is set aside (blocked\) and the helpdesk is told.
          if (/\(499\)|forbidden by antivirus/i.test(msg)) {
            blocked[name] = (+blocked[name] || 0) + 1;
            if (blocked[name] >= 3) {
              try { mkdirSync(BLOCKED, { recursive: true }); renameSync(file, join(BLOCKED, name)); if (existsSync(file + '.json')) renameSync(file + '.json', join(BLOCKED, name + '.json')); delete blocked[name];
                log(`BLOCKED BY THE ANTIVIRUS - set aside, no ticket: ${name}  ${meta ? meta.subject : ''}`);
                await bridge({ action: 'mail_blocked', name, subject: meta ? meta.subject : '', from_email: meta ? meta.from : '', received_at: meta ? meta.received : '', reason: 'antivirus', pc: PC }).catch(() => { });
              } catch (e2) { log(`could not set aside ${name}: ${e2.message}`); }
            } else { errors++; log(`Upload refused by the antivirus (${blocked[name]}/3) ${name}`); }
          } else { errors++; log(`Upload failed (will retry) ${name}: ${msg}`); }
        }
      }
      if (count || up || errors) log(`Save done (web): ${count} new email(s), ${up} uploaded, ${errors} error(s), ${folders.length} folder(s) since ${since.toISOString().slice(0, 16)} UTC.`);
    }

    // ================= 2) SEND replies written in the helpdesk =================
    if (!DRY) await persist();
    const jobs = ((await bridge({ action: 'outbox_list' })).jobs || []).filter(Boolean);
    // 23b: "sent" / "not sent" is kept until the helpdesk answers. A "not sent" it had half recorded is not in its queue any more, so nobody would report it again
    const tell = async (body) => {
      const id = String(body.id); untold[id] = { t: (untold[id] || {}).t || new Date().toISOString(), body };
      try { await bridge(body); delete untold[id]; return true; }
      catch (e) { if (/^helpdesk 404/.test(String(e.message))) { delete untold[id]; return false; } await persist().catch(() => { }); log(`Could not tell the helpdesk yet (${body.status}), will try again: ${id}`); return false; }   // 404: a reply it does not know
    };
    const queued = new Set(jobs.map((j) => String(j.id)));
    if (!DRY) for (const [id, u] of Object.entries(untold)) {
      if (u.body.status === 'error' && sentOut[id]) { delete untold[id]; continue; }   // it went out after all
      // still queued: "not sent" waits for the check of Sent Items below (or Outlook sends it now). 25 = a full list, others may be queued too
      if (u.body.status !== 'error' || (!queued.has(id) && jobs.length < 25)) await tell(u.body);
    }
    if (NOSEND) { if (jobs.length) exit = 10; }
    else {
      let jr = readSafe(JOURNAL, log);   // the record of replies handed to the mail server (never send twice) - crash-safe too
      const saveJournal = () => { for (const k of Object.keys(jr)) if (!(Date.now() - Date.parse(jr[k]) < 30 * 86400000)) delete jr[k]; writeSafe(JOURNAL, JSON.stringify(jr)); };
      for (const j of jobs) {
        const job = j.job || {}, id = String(j.id);
        if (DRY) { console.log(`  would send  ${j.ticket}  ${id}  (${job.forward ? 'forward' : job.replyToMid ? 'reply in the thread' : 'new email'})`); continue; }
        if (sentOut[id]) { if (!untold[id]) await bridge({ action: 'outbox_done', id: j.id, status: sentOut[id].status, threaded: !!sentOut[id].threaded, pc: PC }).catch(() => { }); continue; }   // sent before, the helpdesk was not told – never send twice
        if (retry[id] && retry[id].next && Date.parse(retry[id].next) > Date.now()) continue;
        const tmp = join(HOME, 'out-tmp', 'chronic_out_' + id);
        try {
          // never send twice: a reply already in Sent Items (sent, but the confirmation was lost) is only confirmed
          let scId = await findOut('sentitems', id);
          if (scId) { const sc = await getFull(scId, false);
            sentOut[id] = { status: 'sent', threaded: true, t: new Date().toISOString() }; delete retry[id];   // 23b: noted first – a helpdesk that does not answer never turns a sent email into "not sent"
            await tell({ action: 'outbox_done', id: j.id, status: 'sent', threaded: true, pc: PC, recips: recipsOf(sc), mid: tx(sc, 'InternetMessageId'), conv: convHex(sc) }); log(`Already in Sent Items - confirmed, not sent again  ${j.ticket}  ${id}`); continue; }
          if (untold[id]) { await tell(untold[id].body); continue; }   // 23b: given up before and not in Sent Items: only said again, never sent again
          let draftId = await findOut('drafts', id);
          if (jr[id]) { const what = afterHandOver(jr[id], !!draftId);
            if (what === 'wait') continue;
            if (what === 'lost') { log(`ERROR ${id} (${j.ticket}): handed to the mail server before, but no copy in Sent Items - NOT sent again`);
              await tell({ action: 'outbox_done', id: j.id, status: 'error', error: 'Handed to the mail server, but no copy appeared in Sent Items. Check Sent Items before sending it again.', pc: PC }); continue; } }
          if (!job.to) throw new Error('Reply has no recipient.');
          const isFwd = !!job.forward; let orig = null;
          if (job.replyToMid) { const oh = (await findItems(folders, restrictMid(String(job.replyToMid))))[0];
            if (oh) { const o = await getFull(kid(oh.node, 'ItemId').attrs.Id, false); orig = { id: kid(o, 'ItemId').attrs.Id, key: kid(o, 'ItemId').attrs.ChangeKey || '', from: people(kid(o, 'From')), replyTo: people(kid(o, 'ReplyTo')), to: people(kid(o, 'ToRecipients')), cc: people(kid(o, 'CcRecipients')) }; } }
          // ---- who gets it ----
          let expected = [], toL = [], ccL = [], bccL = []; const noAddr = [];
          if (orig && !isFwd && !job.exact) {
            const m = mergeReplyAll(orig, job, own); toL = m.to; ccL = m.cc; expected = m.expected;
            if (m.skipped.length) log(`Reply All: name(s) without an address not added (not guessed): ${m.skipped.join('; ')}`);
            // (2 Jan 2027) a person of the original email who has no usable address is left out, and the ticket says so ("NOT received by …")
            if (m.bad.length) { log(`Reply All: the original email has recipient(s) without a valid address, not added: ${m.bad.map((x) => x.name).join('; ')}  ${j.ticket}`); noAddr.push(...m.bad); }
          } else {
            // forward, "only these people", or a new email: exactly what the agent typed. A name without an address is looked up in the
            // company address book; a name that cannot be found is NOT guessed: the reply goes without it and the helpdesk shows it.
            const seen = new Set();
            for (const [str, tn, list] of [[job.to, 'to', toL], [job.cc, 'cc', ccL], [job.bcc, 'bcc', bccL]]) for (const t of tokens(str)) {
              let em = t.email; if (!em && t.name) em = await resolveName(t.name);
              const k = em || 'name:' + t.name.toLowerCase(); if (seen.has(k) || em === own || /^chronic$/i.test(t.name)) continue; seen.add(k);
              if (!em) { noAddr.push({ type: tn, email: '', name: t.name }); continue; }
              list.push({ email: em, name: t.name, raw: em, rt: 'SMTP' }); expected.push({ type: tn, email: em, name: t.name });
            }
            if (noAddr.length) log(`No address found for (not added, flagged on the ticket): ${noAddr.map((x) => x.name).join('; ')}  ${j.ticket}`);
          }
          if (toL.length + ccL.length + bccL.length < 1) throw new Error('Reply has no recipient.');
          const preList = [...recipOut(toL, 'to'), ...recipOut(ccL, 'cc'), ...recipOut(bccL, 'bcc')];
          // ---- the draft (in the mailbox's own Drafts folder; a draft left by an interrupted run is used again) ----
          const fresh = !draftId;
          if (fresh) {
            const rc = mbXml(toL, 'ToRecipients') + mbXml(ccL, 'CcRecipients') + mbXml(bccL, 'BccRecipients'), fromX = `<t:From>${MBX}</t:From>`; let item;
            if (orig) { const kind = isFwd ? 'ForwardItem' : job.exact ? 'ReplyToItem' : 'ReplyAllToItem';
              item = `<t:${kind}><t:Subject>${xesc(job.subject)}</t:Subject>${rc}${fromX}<t:ReferenceItemId Id="${xesc(orig.id)}" ChangeKey="${xesc(orig.key)}"/><t:NewBodyContent BodyType="HTML">${xesc(job.html)}</t:NewBodyContent></t:${kind}>`;
            } else item = `<t:Message><t:Subject>${xesc(job.subject)}</t:Subject><t:Body BodyType="HTML">${xesc(String(job.html || '') + (isFwd && job.fwdHtml ? '<br>' + job.fwdHtml : ''))}</t:Body><t:ExtendedProperty>${PROP_OUT}<t:Value>${xesc(id)}</t:Value></t:ExtendedProperty>${rc}${fromX}</t:Message>`;
            const d = kid(kids(all(check(await ews(`<m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId>${DF('drafts')}</m:SavedItemFolderId><m:Items>${item}</m:Items></m:CreateItem>`, 300), 'creating the reply'), 'Items')[0])[0], 'ItemId');
            if (!d || !d.attrs.Id) throw new Error('the mail server did not return the draft'); draftId = d.attrs.Id;
            // tag it, so a second run and the Sent Items scan know this reply
            if (orig) check(await ews(`<m:UpdateItem MessageDisposition="SaveOnly" ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${xesc(draftId)}" ChangeKey="${xesc(d.attrs.ChangeKey || '')}"/><t:Updates><t:SetItemField>${PROP_OUT}<t:Message><t:ExtendedProperty>${PROP_OUT}<t:Value>${xesc(id)}</t:Value></t:ExtendedProperty></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`), 'tagging the reply');
          }
          // ---- attachments ----
          const cids = job.attachmentCids || [], paths = job.attachments || [], fwdPaths = job.fwdPaths || [], files = (j.files || []).filter(Boolean);
          if (files.length < paths.length) throw new Error(`Attachment missing: ${paths.length - files.length} of ${paths.length} files did not come with the reply`);   // (27 Dec 2026) never an email without its files
          const went = [];   // the files this email must carry (pictures inside the text are not counted)
          if (files.length) {
            const have = []; if (!fresh) for (const a of kids(kid(await getFull(draftId, false), 'Attachments'))) have.push(lc(tx(a, 'Name')));
            let ax = '', i = 0;
            for (const [k, fl] of files.entries()) {
              if (orig && isFwd && fwdPaths.includes(fl.path)) continue;   // the server's Forward already carries the original attachments
              if (!fl.url) throw new Error('Attachment missing: ' + fl.path);
              i++; const nm = String(fl.name || '').replace(/[\\/:*?"<>|\x00-\x1F]/g, '_') || 'file' + i, cid = files.length === paths.length && k < cids.length ? String(cids[k] || '') : ''; if (!cid) went.push(nm);   // by its place in the reply: two files with one path both took the first one's picture id
              const hi = have.indexOf(nm.toLowerCase()); if (hi >= 0) { have.splice(hi, 1); continue; }
              const r = await fetch(fl.url, { signal: AbortSignal.timeout(300000) }); if (!r.ok) throw new Error(`Attachment missing: ${fl.path} (${r.status})`);
              const bytes = Buffer.from(await r.arrayBuffer()); if (!bytes.length) throw new Error(`Attachment missing: ${fl.path} (it is empty)`);
              ax += `<t:FileAttachment><t:Name>${xesc(nm)}</t:Name>` + (cid ? `<t:ContentId>${xesc(cid)}</t:ContentId><t:IsInline>true</t:IsInline>` : '') + `<t:Content>${bytes.toString('base64')}</t:Content></t:FileAttachment>`;
            }
            if (ax) check(await ews(`<m:CreateAttachment><m:ParentItemId Id="${xesc(draftId)}"/><m:Attachments>${ax}</m:Attachments></m:CreateAttachment>`, 900), 'adding the attachments');
          }
          let status = 'draft';
          if (!DRAFT) {
            const dk = await itemKey(draftId);
            jr[id] = new Date().toISOString(); saveJournal();   // written BEFORE the send: an interrupted run never sends again
            const e = errOf(await ews(`<m:SendItem SaveItemToFolder="true"><m:ItemIds><t:ItemId Id="${xesc(dk.Id)}" ChangeKey="${xesc(dk.ChangeKey || '')}"/></m:ItemIds><m:SavedItemFolderId>${DF('sentitems')}</m:SavedItemFolderId></m:SendItem>`, 300));
            if (e) { delete jr[id]; saveJournal(); throw new Error('web mail (sending): ' + e); }
            status = 'sent';
          }
          sentOut[id] = { status, threaded: !!orig, t: new Date().toISOString() };
          // post-send check: who really received it (the copy in Sent Items, once the server has filed it) vs Reply All
          let actual = preList, mid1 = '', conv1 = '', fileCheck = null;
          if (!DRAFT) for (let w = 0; w < 10; w++) { await new Promise((r) => setTimeout(r, 2000)); scId = ''; try { scId = await findOut('sentitems', id); } catch { }
            if (!scId) continue;
            try { const sc = await getFull(scId, false), l = recipsOf(sc); if (l.some((x) => x.email)) { actual = l; if (went.length) fileCheck = { expected: went.length, missing: filesLeftOut(went, kids(kid(sc, 'Attachments')).map((a) => tx(a, 'Name'))) }; mid1 = tx(sc, 'InternetMessageId'); conv1 = convHex(sc); if (mid1) remember(keyOf(mid1), mid1, new Date().toISOString()); break; } } catch { } }
          const missing = [...missingOf(expected, actual), ...noAddr];
          const done = { action: 'outbox_done', id: j.id, status, threaded: !!orig, pc: PC, recips: actual, expected, missing }; if (mid1) done.mid = mid1; if (conv1) done.conv = conv1; if (fileCheck) done.files = fileCheck;
          await tell(done);   // 23b: with the recipient check – the second report says the same as the first
          log(`${isFwd ? 'Forward' : 'Reply'} ${status} (web)  ${j.ticket} -> ${job.to}  (${orig ? (isFwd ? 'forwarded original' : 'in thread') : 'new email'}${DRAFT ? ', draft only' : ''})  recipients: ${actual.map((r) => r.type + ':' + r.email).join(' ')}${missing.length ? '  MISSING: ' + missing.map((r) => r.email || r.name).join(', ') : ''}${fileCheck ? `  files: ${fileCheck.expected - fileCheck.missing.length} of ${fileCheck.expected}` : ''}`);
          delete retry[id];
        } catch (e) {
          const msg = String(e.message || e);
          if (msg.startsWith(WEB_DOWN)) throw e;
          // the mailbox does not let this Windows user send as it: nothing was sent; the loop hands sending back to Outlook
          if (/ErrorSendAsDenied|ErrorAccessDenied|ErrorCreateItemAccessDenied/.test(msg)) { log(`Web sending is not permitted for this Windows user (${msg.replace(/\s+/g, ' ')}) - sending goes back to Outlook`); exit = 4; break; }
          // temporary trouble: keep the reply queued and try again – 6 tries over about 30 minutes – before it is reported "not sent"
          // (2 Jan 2027) a recipient the mail server refuses stays refused: said at once, with the reason, never tried 6 times
          const permanent = PERMANENT.test(msg), n = 1 + (retry[id] ? +retry[id].n || 0 : 0);
          if (!permanent && n < 6) { retry[id] = { n, next: new Date(Date.now() + 2 * n * 60000).toISOString(), err: msg }; log(`Send failed, will try again in ${2 * n} min (try ${n}/6)  ${id} (${j.ticket}): ${msg}`); }
          else { delete retry[id]; log(`ERROR sending ${id} (${j.ticket}): ${msg}`); await tell({ action: 'outbox_done', id: j.id, status: 'error', error: n >= 6 ? msg + ' (6 tries)' : msg, pc: PC }); }
        } finally { try { rmSync(tmp, { recursive: true, force: true }); } catch { } }
      }
    }

    if (DRY) { console.log('DRY RUN: nothing was saved, uploaded, sent or written.'); return 0; }
    await persist();
    return exit;
  } catch (e) {
    const m = why(e);
    if (m.startsWith(WEB_DOWN)) { log('Web mail not usable now: ' + m.slice(WEB_DOWN.length)); return 3; }
    if (m.startsWith(MBX_LOST)) { log('MAILBOX ACCESS LOST: ' + m.slice(MBX_LOST.length) + ' - replies and new emails wait safely until access is given back'); return 5; }
    log('FAILED (web): ' + m); return 1;
  } finally { try { unlinkSync(LOCK); } catch { } }
  function stampOf(d) { return `${localDay(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}`; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((c) => { process.exitCode = c || 0; }, (e) => { console.error(e); process.exitCode = 1; });
