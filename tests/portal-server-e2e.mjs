// The real portal function (supabase/functions/portal/index.ts) on a database in memory: nothing leaves this process.
// 27 Dec 2026: files between the portal and the ticket, and a Pending that closes the portal request.
//   node tests/portal-server-e2e.mjs
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url'; import { stripTypeScriptTypes } from 'node:module';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0; const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL ', n); } };
const src = stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^import .*$/gm, '').replace('constructor(public status: number, msg: string) { super(msg); }', 'status: number; constructor(status: number, msg: string) { super(msg); this.status = status; }')).replace(/^export /gm, '').replace(/\nDeno\.serve\(/, '\nconst handler = Deno.serve(');

// ---- a small database: the calls of supabase-js this function makes ----
function world() {
  const T = {}, F = new Map(), W = { T, F, seq: 0, clock: Date.parse('2026-12-28T09:00:00Z'), locks: new Set(), noLink: false };
  const PK = { portal_links: 'request_id', mcc_links: 'request_no', mcc_watch: 'request_no', portal_state: 'key', app_secrets: 'name', portal_outbox: 'id', outbox: 'id', events: 'id' };
  const val = (r, c) => { const m = String(c).match(/^(\w+)(->>?)(\w+)$/); if (!m) return r[c]; const v = (r[m[1]] || {})[m[3]]; return m[2] === '->>' && v != null && typeof v !== 'string' ? JSON.stringify(v) : v; };
  const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0), like = (p) => new RegExp('^' + String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[\\s\\S]*').replace(/_/g, '.') + '$');
  const OPS = { eq: (a, b) => a != null && String(a) === String(b), neq: (a, b) => a != null && String(a) !== String(b), gt: (a, b) => a != null && cmp(a, b) > 0, gte: (a, b) => a != null && cmp(a, b) >= 0, lt: (a, b) => a != null && cmp(a, b) < 0, lte: (a, b) => a != null && cmp(a, b) <= 0, is: (a, b) => (b === null || b === 'null' ? a == null : a === b), in: (a, b) => b.map(String).includes(String(a)), like: (a, b) => a != null && like(b).test(a), ilike: (a, b) => a != null && like(String(b).toLowerCase()).test(String(a).toLowerCase()) };
  const from = (t) => {
    const f = []; let act = 'select', row, one = '', lim = 1e9, ord = [], count = false, head = false, ret = false, conflict; const q = {};
    for (const o of Object.keys(OPS)) q[o] = (c, v) => { f.push((r) => OPS[o](val(r, c), v)); return q; };
    q.not = (c, o, v) => { f.push((r) => !OPS[o](val(r, c), v)); return q; };
    q.or = (s) => { const L = s.split(/,(?![^(]*\))/).map((x) => { const m = x.match(/^([\w>-]+)\.(\w+)\.(.*)$/); if (!m || !OPS[m[2]]) throw new Error('or: ' + x); return (r) => OPS[m[2]](val(r, m[1]), m[3]); }); f.push((r) => L.some((x) => x(r))); return q; };
    q.select = (c, o = {}) => { if (act !== 'select') ret = true; count = !!o.count; head = !!o.head; return q; }; q.order = (c, o = {}) => { ord.push([c, o.ascending === false ? -1 : 1]); return q; };
    q.limit = (n) => { lim = n; return q; }; q.range = (a, b) => { q._r = [a, b]; return q; }; q.maybeSingle = () => { one = 'maybe'; return q; }; q.single = () => { one = 'one'; return q; };
    q.insert = (r) => { act = 'insert'; row = r; return q; }; q.update = (r) => { act = 'update'; row = r; return q; }; q.upsert = (r, o = {}) => { act = 'upsert'; row = r; conflict = o.onConflict; return q; }; q.delete = () => { act = 'delete'; return q; };
    const run = () => {
      if (W.failNote && t === 'events' && act === 'insert' && [].concat(row).some((r) => r.type === 'note')) return { data: null, error: { message: 'note not saved' } };
      const R = (T[t] ||= []), pk = PK[t] || 'id', now = new Date(W.clock += 5).toISOString(), hit = () => R.filter((r) => f.every((x) => x(r)));
      if (act === 'insert' || act === 'upsert') { const out = []; for (const r0 of [].concat(row)) { const r = JSON.parse(JSON.stringify(r0)); if (r[pk] == null) r[pk] = ++W.seq; const old = R.find((x) => x[pk] === r[pk]); if (old && act === 'insert') return { data: null, error: { message: 'duplicate key value violates unique constraint' } }; if (!old && t === 'portal_links' && R.some((x) => x.ticket === r.ticket && x.replaced_by == null)) return { data: null, error: { message: 'duplicate key value violates unique constraint "portal_links_ticket_live"' } }; if (old) Object.assign(old, r); else R.push({ created_at: now, at: now, inserted_at: now, ...(t === 'mcc_links' ? { in_list: true } : {}), ...(t === 'portal_outbox' ? { attempts: 0, waiting_since: now, next_try_at: now } : {}), ...r }); out.push(r); } return { data: ret ? out : null, error: null }; }
      let L = hit(); if (act === 'update') { for (const r of L) Object.assign(r, JSON.parse(JSON.stringify(row))); return { data: ret ? L : null, error: null }; }
      if (act === 'delete') { T[t] = R.filter((r) => !L.includes(r)); return { data: null, error: null }; }
      const n = L.length; for (const [c, d] of ord.slice().reverse()) L = L.slice().sort((a, b) => d * cmp(val(a, c) ?? '', val(b, c) ?? '')); if (q._r) L = L.slice(q._r[0], q._r[1] + 1); L = JSON.parse(JSON.stringify(L.slice(0, lim)));
      return { data: head ? null : one ? L[0] || null : L, count: count ? n : null, error: null };
    };
    q.then = (a, b) => Promise.resolve().then(run).then(a, b); return q;
  };
  let no = 100;
  const rpc = async (n, a) => ({ error: null, data: n === 'portal_next_ticket' ? { no: 'CHR-000' + ++no, seq: no } : n === 'portal_try_lock' ? (W.locks.has(a.p_key) ? false : (W.locks.add(a.p_key), true)) : n === 'split_skip' ? [] : n === 'portal_member_context' ? {} : null });
  const storage = { from: () => ({ list: async (d) => ({ data: [...F.keys()].filter((k) => k.startsWith(d + '/')).map((k) => ({ name: k.slice(d.length + 1), metadata: { size: F.get(k).length, mimetype: 'application/pdf' } })), error: null }), upload: async (p, b) => { if (W.busy) return { data: null, error: { message: 'storage busy' } }; F.set(p, b); return { data: { path: p }, error: null }; }, download: async (p) => (F.has(p) ? { data: new Blob([F.get(p)]), error: null } : { data: null, error: { message: 'not found' } }), createSignedUrls: async (L) => (W.noLink ? { data: null, error: { message: 'busy' } } : { data: L.map((p) => ({ path: p, signedUrl: F.has(p) ? 'https://files.test/' + p : null })), error: null }), move: async (a, b) => { F.set(b, F.get(a)); F.delete(a); return { error: null }; }, remove: async () => ({ error: null }) }) };
  class D extends Date { constructor(...a) { if (a.length) super(...a); else super(W.clock); } static now() { return W.clock; } }
  T.app_secrets = [{ name: 'portal', value: JSON.stringify({ mode: 'browser', liveAll: true, alertTo: 'admin@example.com' }) }];
  const names = ['bridgeIngest', 'bridgeMccIngest', 'bridgeMccReconcile', 'bridgeReconcile', 'bridgeJobResult', 'jobViews', 'sweep', 'attMarks', 'isLost', 'lateFiles', 'sentFiles', 'runRules', 'ticketStatusOf', 'dedupe', 'wantAgain', 'mccLinkMake', 'mccFilesHealth', 'mccFilesOn'].concat(world.more || [], ['portalOf', 'insertEv', 'handler', 'conflictWhy', 'recordSent', 'alertAdmin', 'papersWatch', 'closedForPapers', 'waitsForClient']);
  Object.assign(W, new Function('createClient', 'Deno', 'pullMatch', 'pullHave', 'pullSeen', 'Date', 'fetch', 'console', src + '\nreturn {' + names.join(',') + '};')(() => ({ from, rpc, storage, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }), { env: { get: () => 'x' }, serve: (h) => h }, null, null, null, D, async () => { throw new Error('no network in this test'); }, { ...console, warn: () => { } }));
  T.profiles = [{ id: 'u1', name: 'Test Admin', email: 'admin@example.com', role: 'admin', active: true }]; W.act = async (action, b = {}) => await (await W.handler(new Request('https://x.test/portal', { method: 'POST', headers: { Authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ action, ...b }) }))).json();
  W.ev = (t, type) => (T.events || []).filter((e) => (!t || e.t === t) && (!type || e.type === type)); W.link = (id) => T.portal_links.find((l) => l.request_id === String(id)); W.db = { from };
  W.notes = (t) => W.ev(t, 'note').map((e) => e.d.html).join('\n'); W.mails = () => (T.outbox || []).map((o) => o.job.subject + ' ' + o.job.html);
  return W;
}
const b64 = (s) => Buffer.from(s).toString('base64'), pdf = (id, o = {}) => ({ id, file_name: 'تقرير ' + id + '.pdf', mime_type: 'application/pdf', source: 'Member', content_base64: b64('%PDF-1.4 ' + id + ' '.repeat(50)), ...o });
const lostF = (id) => ({ id, file_name: 'تقرير ' + id + '.pdf', source: 'Member', error: 'HTTP 500' });
const req = (id, o = {}) => ({ request_id: String(id), individual_number: '90000001', individual_name: 'Test Member', channel: 'WhatsApp', mobile: '01000000001', status_code: 1, creation_date: '2026-12-28T08:00:00Z', last_update: '2026-12-28T08:00:00Z', timeline: [], attachments: [], ...o });
const errs = (r) => r.errors.join(' | ');

// ---- files that come in ----
{
  const W = world(); let r = await W.bridgeIngest([req(5001, { attachments: [pdf('1'), lostF('2')] })]); const t = W.link(5001)?.ticket;
  const atts = () => W.ev(t, 'msg.in').flatMap((e) => e.d.atts || []);
  ok(!errs(r) && r.created === 1 && r.need.join() === '2' && W.link(5001).att_ids.sort().join() === '!2,1', 'a file that did not come is remembered as missing and asked for again ' + JSON.stringify([r, W.link(5001)]));
  ok(atts().length === 2 && atts().some((a) => a.failed && !a.path) && atts().some((a) => a.path), 'the ticket shows the missing file as failed, not nothing ' + JSON.stringify(atts()));
  r = await W.bridgeIngest([req(5001, { attachments: [pdf('1'), lostF('2')] })]); ok(r.same === 1 && r.need.join() === '2' && atts().length === 2, 'still missing: asked for again, said once');
  r = await W.bridgeIngest([req(5001, { attachments: [pdf('1'), pdf('2')] })]);
  const late = W.ev(t, 'msg.in').at(-1); ok(!r.need.length && atts().filter((a) => a.path).length === 2 && late.d.initial === true && late.d.backfill === true && W.link(5001).att_ids.sort().join() === '1,2', 'it comes later: added to the ticket without opening it ' + JSON.stringify([r, late.d, W.link(5001).att_ids]));
  r = await W.bridgeIngest([req(5001, { attachments: [pdf('1'), pdf('2')] })]); ok(r.same === 1 && atts().filter((a) => a.path).length === 2, 'read again: nothing twice');
}
{ // only lost files: never "missing documents"
  const W = world(); await W.bridgeIngest([req(5002, { attachments: [lostF('7')] })]); const e = W.ev(W.link(5002).ticket, 'portal.rules').at(-1);
  ok(e && e.d.suggestion.kind === 'review' && e.d.checks.find((c) => c.id === 'R1').result === 'warn', 'files that could not be loaded are not "Missing documents" ' + JSON.stringify(e && e.d.suggestion));
  await W.bridgeIngest([req(5003, { individual_number: '90000003' })]); ok(W.ev(W.link(5003).ticket, 'portal.rules').at(-1).d.suggestion.kind === 'missing_docs', 'no file at all: still "Missing documents"');
}
{ // every type of file
  const W = world(), L = [['a.pdf', 'application/pdf'], ['b.jpg', 'image/jpeg'], ['c.png', 'image/png'], ['ملف.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']];
  await W.bridgeIngest([req(5004, { attachments: L.map(([n, m], i) => pdf(String(i), { file_name: n, mime_type: m })) })]); const a = W.ev(W.link(5004).ticket, 'msg.in')[0].d.atts;
  ok(a.length === 4 && a.every((x) => x.path && W.F.has(x.path)) && new Set(a.map((x) => x.path)).size === 4 && a.map((x) => x.name).join() === L.map((x) => x[0]).join(), 'PDF, JPG, PNG, DOCX with an Arabic name: all stored under their own names ' + JSON.stringify(a.map((x) => [x.name, x.path])));
}
{ // Info Desk
  const W = world(), row = { 'Member Id': '90000009', 'Member Name': 'T', 'Current Status': 'In Progress' }, q = (files) => ({ request_no: 'MCC-2026-90001', kind: 'chronic', row, timeline: [], files, fp: 'x' });
  let r = await W.bridgeMccIngest([q([{ id: '1', file_name: 'a.pdf', error: 'HTTP 500' }])]); const l = () => W.T.mcc_links[0], t = l().ticket; ok(!errs(r) && l().file_ids.join() === '!mcc-1' && W.ev(t, 'msg.in')[0].d.atts[0].failed, 'Info Desk: a lost file is shown and remembered ' + JSON.stringify([r, l()]));
  r = await W.bridgeMccIngest([q([{ id: '1', file_name: 'a.pdf', content_base64: b64('%PDF x') }])]); ok(l().file_ids.join() === 'mcc-1' && W.ev(t, 'msg.in').length === 2 && W.ev(t, 'msg.in')[1].d.atts[0].path && !W.ev(t, 'update').length, 'Info Desk: it comes later and is added, the status stays ' + JSON.stringify([r, l()]));
}
// ---- files that go out ----
const job = (W, id, t, o = {}, st = 'sending') => { const j = { id, ticket: t, request_id: '6001', status: st, attempts: 1, job: { decision: 'Message', text: 'hello', agent: 'A', attachments: ['hd/portal/' + id + '/1_a.pdf', 'hd/portal/' + id + '/2_a.pdf'], attachmentNames: ['a.pdf', 'b.pdf'], attachmentSizes: [10, 20], ...o } }; return W.db.from('portal_outbox').insert(j).then(() => j); };
{
  const W = world(); await W.bridgeIngest([req(6001)]); const t = W.link(6001).ticket; await job(W, 'pd_1', t); W.F.set('hd/portal/pd_1/1_a.pdf', 'x');
  const v = (await W.jobViews(W.T.portal_outbox))[0].files; ok(v.length === 2 && v[0].url && v[1].url === '' && v[1].name === 'b.pdf' && v[1].size === 20, 'a file without a link is still listed (the bridge then stops) ' + JSON.stringify(v));
  W.noLink = true; ok((await W.jobViews(W.T.portal_outbox))[0].files.every((x) => x.url === ''), 'no links at all: the files are listed too'); W.noLink = false;
  await W.bridgeJobResult({ id: 'pd_1', result: 'sent', portal: { timeline_id: '77', files: { checked: true, expected: 2, missing: ['b.pdf'] } } });
  const st = W.ev(t, 'portal.status').at(-1).d; ok(st.status === 'sent' && st.files.missing.join() === 'b.pdf' && /1 of 2 file\(s\) did not reach/.test(W.notes(t)) && W.mails().filter((m) => /1 of 2 file/.test(m)).length === 1, 'one file missing on the portal: on the message, in a note, and to the admins ' + JSON.stringify([st, W.mails()]));
  await W.bridgeJobResult({ id: 'pd_1', result: 'sent', portal: {} }); ok(W.ev(t, 'portal.status').length === 1, 'the same answer twice: recorded once');
  await job(W, 'pd_2', t); await W.bridgeJobResult({ id: 'pd_2', result: 'sent', portal: { files: { checked: true, expected: 2, missing: [] } } }); const s2 = W.ev(t, 'portal.status').at(-1).d; ok(s2.files.checked && !s2.files.missing.length && W.ev(t, 'note').length === 1, 'all there: said on the message, no note');
  await job(W, 'pd_3', t); await W.bridgeJobResult({ id: 'pd_3', result: 'sent', portal: {} }); ok(W.ev(t, 'portal.status').at(-1).d.files.checked === false, 'not looked at (older program): "not checked", never "arrived"');
  await job(W, 'pd_4', t, { attachments: [], attachmentNames: [] }); await W.bridgeJobResult({ id: 'pd_4', result: 'sent', portal: {} }); ok(!('files' in W.ev(t, 'portal.status').at(-1).d), 'text only: nothing about files');
}
// ---- Pending closes the portal request; the papers come in a new one ----
const wait = async (W, id, o = {}, jobO = {}) => {   // a request, answered "Pending – Missing documents" and closed on the portal
  await W.bridgeIngest([req(id, o)]); const t = W.link(id).ticket, jid = 'pc_' + id;
  await W.db.from('portal_outbox').insert({ id: jid, ticket: t, request_id: String(id), status: 'sending', attempts: 1, job: { decision: 'Pending', close: true, member: o.individual_number || '90000001', text: 'x', missing: ['HbA1c'], agent: 'A', ticketUpdate: { status: 'Pending', pendingReason: 'Missing documents' }, ...jobO } });
  const view = (await W.jobViews(W.T.portal_outbox.filter((j) => j.id === jid)))[0];
  await W.bridgeJobResult({ id: jid, result: 'sent', portal: { status_code: 8, status_name: 'Rejected', timeline_id: 'T' + id } }); W.clock += 3600000; return { t, view };
};
const st = (W, t) => W.ticketStatusOf(t), nu = (W, id, o = {}) => req(id, { creation_date: new Date(W.clock).toISOString(), ...o });
{
  const W = world(), { t, view } = await wait(W, 7001); const s = W.ev(t, 'portal.status').at(-1).d;
  ok(view.status_code === 8, 'a closing Pending is saved as 8 on the portal ' + view.status_code); ok(s.papers && s.papers.list.join() === 'HbA1c' && /closed until the papers come/.test(W.notes(t)) && await st(W, t) === 'Pending', 'our ticket stays Pending and says what is needed ' + JSON.stringify(s));
  let r = await W.bridgeIngest([nu(W, 7002, { attachments: [pdf('p1')] })]); const l = W.ev(t, 'portal.link').at(-1), m = W.ev(t, 'msg.in').at(-1).d;
  ok(!errs(r) && W.link(7002).ticket === t && l.d.replaces === '7001' && m.atts[0].path && !m.initial && await st(W, t) === 'Open' && W.ev(null, 'ticket.create').length === 1, 'the new request joins the ticket with its files and opens it ' + JSON.stringify([r, l && l.d, await st(W, t)]));
  r = await W.bridgeIngest([nu(W, 7002, { attachments: [pdf('p1')] })]); ok(r.same === 1 && W.ev(t, 'portal.link').length === 1, 'the same request again: nothing twice ' + JSON.stringify(r));
  await W.bridgeIngest([nu(W, 7003)]); ok(W.link(7003).ticket !== t, 'one more request later, when the ticket no longer waits: its own ticket');
  ok(await W.portalOf(t) === '7002', 'the ticket now belongs to the new request');
}
{
  const W = world(), a = await wait(W, 7101), b = await wait(W, 7102, { creation_date: '2026-12-28T09:30:00Z' }); // the second one came while the first was answered: it is its own ticket only if the first no longer waited
  ok(a.t === b.t || W.link(7102).ticket !== a.t, 'setup'); const W2 = world(); await W2.bridgeIngest([req(7201), req(7202)]);
  for (const id of [7201, 7202]) { await W2.db.from('portal_outbox').insert({ id: 'q' + id, ticket: W2.link(id).ticket, request_id: String(id), status: 'sending', attempts: 1, job: { decision: 'Pending', close: true, member: '90000001', missing: ['x'], ticketUpdate: { status: 'Pending', pendingReason: 'Missing documents' } } }); await W2.bridgeJobResult({ id: 'q' + id, result: 'sent', portal: { status_code: 8, status_name: 'Rejected' } }); }
  W2.clock += 3600000; await W2.bridgeIngest([nu(W2, 7203)]); const n = W2.link(7203).ticket; ok(![W2.link(7201).ticket, W2.link(7202).ticket].includes(n) && /2 tickets that wait for papers/.test(W2.notes(n)), 'two tickets wait for the same card: nobody guesses, the new ticket names both');
}
{
  const W = world(), { t } = await wait(W, 7301); await W.bridgeIngest([nu(W, 7302, { individual_number: '90000002' })]); ok(W.link(7302).ticket !== t && await st(W, t) === 'Pending', 'another card, same name and mobile: never joined');
  await W.insertEv('A', 'update', t, { member: '90000005' }); await W.bridgeIngest([nu(W, 7303)]); ok(W.link(7303).ticket !== t, 'the card of the ticket was corrected: the old number no longer joins');
}
{
  const W = world(), { t } = await wait(W, 7401, {}, { close: undefined, decision: 'Rejected', ticketUpdate: { status: 'Closed' } }); await W.bridgeIngest([nu(W, 7402)]); ok(W.link(7402).ticket !== t && await st(W, t) === 'Closed', 'a real rejection stays closed; the new request is its own ticket');
  const X = world(), x = await wait(X, 7403, {}, { close: undefined, ticketUpdate: { status: 'Pending', pendingReason: 'Missing documents' } }); ok(x.view.status_code === 3, 'the switch is off: Pending stays 3 on the portal'); await X.bridgeIngest([nu(X, 7404)]); ok(X.link(7404).ticket !== x.t, '… and nothing joins');
}
{
  const W = world(), { t } = await wait(W, 7501); await W.insertEv('A', 'update', t, { pendingReason: 'Awaiting medical team decision', status: 'Pending' }); await W.bridgeIngest([nu(W, 7502)]); ok(W.link(7502).ticket !== t, 'the ticket now waits for our own team: not joined');
  const X = world(), x = await wait(X, 7503); await X.bridgeIngest([req(7504, { creation_date: '2026-12-20T10:00:00Z' })]); ok(X.link(7504).ticket !== x.t, 'a request older than our answer is not the answer');
}
{ // a second decision on the closed request, and a failed closing Pending when somebody else rejected it
  const W = world(), { t } = await wait(W, 7601); const c = await W.conflictWhy({ id: 'z', ticket: t, request_id: '7601', created_at: new Date(W.clock).toISOString(), job: { decision: 'Approved' } }, 'the request is already Rejected on the portal'); ok(c && /closed on the portal until the papers come/.test(c.text) && c.resolve === false, 'a decision on the closed request says why it cannot go ' + JSON.stringify(c));
  const r = await W.bridgeReconcile([], { portal_shown: 0, rows_read: 0 }); ok(r.waiting_for_papers.join() === '7601' && !r.closed_on_portal_still_open_here.includes('7601'), 'an empty portal list is accepted; the closed request is watched ' + JSON.stringify(r));
}
{ // Info Desk: the Call Center closes after our Pending
  const W = world(), row = { 'Member Id': '90000009', 'Member Name': 'T', 'Current Status': 'In Progress' }; await W.bridgeMccIngest([{ request_no: 'MCC-2026-90002', kind: 'chronic', row, timeline: [], files: [], fp: 'x' }]); const l = W.T.mcc_links[0];
  Object.assign(l, { team_status: 'Pending', seen_at: '2026-12-01T00:00:00Z', last_seen: '2026-12-01T00:00:00Z' }); await W.insertEv('A', 'update', l.ticket, { status: 'Pending', pendingReason: 'Missing documents' });
  W.clock += 3600000;  W.T.app_secrets[0].value = JSON.stringify({ mode: 'browser', liveAll: true, pendingClose: 'on' }); await W.bridgeMccReconcile([]);
  ok(await st(W, l.ticket) === 'Pending', 'Info Desk closed after our Pending: our ticket goes on waiting ' + await st(W, l.ticket) + ' ' + W.notes(l.ticket).slice(0, 200));
  l.in_list = true; W.clock += 3600000; W.T.app_secrets[0].value = JSON.stringify({ mode: 'browser', liveAll: true }); await W.bridgeMccReconcile([]); ok(await st(W, l.ticket) === 'Closed', 'switch off: closed here too, as before');
}
{ // one request per ticket is being answered; the closed one names the one after it
  const W = world(), { t } = await wait(W, 7801); await W.bridgeIngest([nu(W, 7802)]); ok(W.link(7801).replaced_by === '7802' && W.link(7802).replaced_by == null && W.link(7802).ticket === t, 'the closed request names the new one ' + JSON.stringify(W.T.portal_links));
  const X = world(), a = await wait(X, 7811); await X.insertEv('A', 'update', a.t, { status: 'Pending' }); X.link(7811).status_code = 3; await X.bridgeIngest([nu(X, 7812)]); ok(X.link(7812).ticket !== a.t && X.link(7811).replaced_by == null, 'the first request was opened again on the portal: the ticket goes on with it');
}
{ // the join stops half way
  const W = world(), { t } = await wait(W, 7821), q = () => nu(W, 7822, { attachments: [pdf('p1')] }); W.busy = true; let r = await W.bridgeIngest([q()]); ok(/storage busy/.test(errs(r)) && !W.ev(t, 'portal.link').length && W.link(7822).last_hash === '', 'the files could not be kept: nothing is said on the ticket yet ' + JSON.stringify(r));
  W.busy = false; r = await W.bridgeIngest([q()]); ok(/still joining/.test(errs(r)) && !W.ev(t, 'portal.link').length, 'another run at the same moment waits ' + JSON.stringify(r));
  W.clock += 4 * 60000; r = await W.bridgeIngest([q()]); const L = W.ev(t, 'portal.link'); ok(!errs(r) && L.length === 1 && L[0].d.replaces === '7821' && W.ev(t, 'msg.in').filter((e) => e.d.key === 'portal:7822:init').length === 1 && W.ev(t, 'msg.in').at(-1).d.atts[0].path && await st(W, t) === 'Open' && W.ev(null, 'ticket.create').length === 1, 'tried again: it joins fully, once ' + JSON.stringify([r, L.length]));
  W.link(7822).last_hash = ''; r = await W.bridgeIngest([q()]); ok(W.ev(t, 'portal.link').length === 1 && W.ev(t, 'msg.in').filter((e) => e.d.key === 'portal:7822:init').length === 1 && W.ev(t, 'note').filter((e) => e.d.joined === '7822').length === 1, 'only the last step was missing: nothing is written twice');
}
{ // the waiting ticket had the request's own ticket merged into it
  const mg = async (W, id) => { await W.bridgeIngest([req(id)]); const a = W.link(id).ticket; await W.insertEv('A', 'ticket.create', 'E1', { no: 'E1', status: 'Open', member: '90000001', source: 'email' }); await W.insertEv('A', 'merge', a, { into: 'E1' });
    await W.db.from('portal_outbox').insert({ id: 'pc_' + id, ticket: 'E1', request_id: String(id), status: 'sending', attempts: 1, job: { decision: 'Pending', close: true, member: '90000001', missing: ['x'], agent: 'A', ticketUpdate: { status: 'Pending', pendingReason: 'Missing documents' } } }); await W.bridgeJobResult({ id: 'pc_' + id, result: 'sent', portal: { status_code: 8, status_name: 'Rejected' } }); W.clock += 3600000; };
  const W = world(); await mg(W, 7861); W.busy = true; const q = () => nu(W, 7862, { attachments: [pdf('p1')] }); await W.bridgeIngest([q()]); W.busy = false; ok(W.link(7862).ticket === 'E1' && W.link(7861).replaced_by === '7862', 'merged: the closed request is found and named ' + JSON.stringify(W.T.portal_links)); W.clock += 4 * 60000; const r = await W.bridgeIngest([q()]);
  ok(!errs(r) && W.ev('E1', 'portal.link').length === 1 && W.ev('E1', 'portal.link')[0].d.replaces === '7861' && await st(W, 'E1') === 'Open', 'merged: a join that stopped is finished ' + JSON.stringify(r));
  const X = world(); await mg(X, 7863); X.link(7863).status_code = 3; await X.bridgeIngest([nu(X, 7864)]); ok(X.link(7864).ticket !== 'E1', 'merged: the first request is open again there: the new one does not join');
}
{ // new things that come between the two tries
  const W = world(), { t } = await wait(W, 7871); W.failNote = true; const q = (o) => nu(W, 7872, { attachments: [pdf('p1')], ...o }); let r = await W.bridgeIngest([q()]); W.failNote = false; ok(errs(r) && W.ev(t, 'msg.in').filter((e) => e.d.key === 'portal:7872:init').length === 1, 'setup: stopped after the first message ' + JSON.stringify(r));
  W.clock += 4 * 60000; r = await W.bridgeIngest([q({ attachments: [pdf('p1'), pdf('p2')], status_code: 3 })]); const F2 = W.ev(t, 'msg.in').flatMap((e) => e.d.atts || []).filter((a) => a.path).map((a) => a.portalId); ok(!errs(r) && F2.join() === 'p1,p2' && W.link(7872).status_code === 3 && W.link(7872).att_ids.join() === 'p1,p2' && W.ev(t, 'portal.link').length === 1, 'the later file and the new status are on the ticket too ' + JSON.stringify([r, F2, W.link(7872)]));
}
{ // three in a row: the second one was really rejected, the ticket waits again by hand
  const W = world(), { t } = await wait(W, 7891); await W.bridgeIngest([nu(W, 7892)]); W.link(7892).status_code = 8; await W.insertEv('A', 'update', t, { status: 'Pending', pendingReason: 'Missing documents' }); W.clock += 3600000; const r = await W.bridgeIngest([nu(W, 7893)]);
  ok(!errs(r) && W.link(7893).ticket === t && W.link(7891).replaced_by === '7893' && W.link(7892).replaced_by === '7893', 'the third request joins too, it is never refused for good ' + JSON.stringify([r, W.T.portal_links.map((l) => [l.request_id, l.ticket, l.replaced_by])]));
}
{ // finished on the second try: the checks run; merged between the two tries: written once
  const W = world(), { t } = await wait(W, 7894), q = () => nu(W, 7895, { attachments: [pdf('p1')] }), n = W.ev(t, 'portal.rules').length; W.failNote = true; await W.bridgeIngest([q()]); W.failNote = false; await W.insertEv('A', 'ticket.create', 'E1', { no: 'E1', status: 'Open', source: 'email' }); await W.insertEv('A', 'merge', t, { into: 'E1' }); W.clock += 4 * 60000; const r = await W.bridgeIngest([q()]);
  ok(r.updated === 1 && W.ev(null, 'portal.rules').length > n && W.ev(null, 'msg.in').filter((e) => e.d.key === 'portal:7895:init').length === 1 && W.ev(null, 'portal.link').length === 1, 'said once, and the checks look at the new files ' + JSON.stringify(r));
}
{ // a name left behind by a join that never happened
  const W = world(), { t } = await wait(W, 7896); W.link(7896).replaced_by = '7897'; await W.insertEv('A', 'update', t, { status: 'Closed' }); await W.bridgeIngest([nu(W, 7897)]); const n = W.link(7897).ticket; W.link(7897).last_hash = ''; W.clock += 4 * 60000; await W.bridgeIngest([nu(W, 7897)]); ok(n !== t && !W.ev(n, 'portal.link').length && !/joined this ticket/.test(W.notes(n)), 'its own ticket is not called "joined"');
}
{ // two new requests at the same moment
  const W = world(), { t } = await wait(W, 7881); await Promise.all([W.bridgeIngest([nu(W, 7882)]), W.bridgeIngest([nu(W, 7883)])].map((p) => p.catch((e) => e))); W.clock += 4 * 60000; for (const id of [7882, 7883]) await W.bridgeIngest([nu(W, id)]);
  const on = [7882, 7883].filter((id) => W.link(id) && W.link(id).ticket === t), L = W.T.portal_links.filter((l) => l.ticket === t && !l.replaced_by); ok(on.length === 1 && L.length === 1 && W.link(7881).replaced_by === String(on[0]) && W.link(7882) && W.link(7883), 'one joins, the other gets its own ticket ' + JSON.stringify(W.T.portal_links.map((l) => [l.request_id, l.ticket, l.replaced_by])));
}
{ // a real rejection that was refused because the request is closed for papers stays in Sync failed
  const W = world(), { t } = await wait(W, 7831); await W.db.from('portal_outbox').insert({ id: 'rej', ticket: t, request_id: '7831', status: 'conflict', job: { decision: 'Rejected', text: 'x' } }); await W.act('sweep'); ok(W.T.portal_outbox.find((j) => j.id === 'rej').status === 'conflict', 'not cleared as "already Rejected": the client never got it');
  const X = world(), x = await wait(X, 7832, {}, { close: undefined, decision: 'Rejected', ticketUpdate: { status: 'Pending', pendingReason: 'Awaiting medical team decision' } }); await X.db.from('portal_outbox').insert({ id: 'rej', ticket: x.t, request_id: '7832', status: 'conflict', job: { decision: 'Rejected', text: 'x' } }); await X.act('sweep'); ok(X.T.portal_outbox.find((j) => j.id === 'rej').status === 'resolved', 'a request that really is rejected: cleared, as before');
}
{ // the watch: worked out every 30 minutes, answered ones take no place
  const W = world(), { t } = await wait(W, 7841); for (let i = 0; i < 260; i++) { W.T.portal_outbox.push({ id: 'old' + i, ticket: 'X' + i, request_id: String(90000 + i), status: 'sent', sent_at: new Date(W.clock).toISOString(), created_at: new Date(W.clock).toISOString(), job: { close: true, member: '1' } }); W.T.events.push({ id: 'oe' + i, t: 'X' + i, type: 'update', ts: new Date(W.clock).toISOString(), d: { status: 'Closed' } }); }
  ok((await W.papersWatch()).join() === '7841', '260 answered ones do not hide the one that waits'); await W.insertEv('A', 'update', t, { status: 'Closed' }); ok((await W.papersWatch()).join() === '7841', 'kept for 30 minutes'); W.clock += 31 * 60000; ok(!(await W.papersWatch()).length, 'then worked out again');
}
{ // two problems of one request: two emails
  const W = world(), j = { ticket: 'T1', request_id: '5' }; await W.alertAdmin(j, 'files', 'x', '<p>files</p>'); await W.alertAdmin(j, 'error', 'x'); await W.alertAdmin(j, 'error', 'x'); ok(W.T.outbox.length === 2 && /files missing/.test(W.T.outbox[0].job.subject) && /sync failed/.test(W.T.outbox[1].job.subject), 'missing files never hide a failed reply ' + JSON.stringify(W.T.outbox.map((o) => o.job.subject)));
}
{ // saved but not seen; a person looks and says it is closed
  const W = world(); await W.bridgeIngest([req(7851)]); const t = W.link(7851).ticket, row = { id: 'pc', ticket: t, request_id: '7851', status: 'dead', attempts: 3, created_at: new Date(W.clock).toISOString(), job: { decision: 'Pending', close: true, member: '90000001', missing: ['HbA1c'], agent: 'A', ticketUpdate: { status: 'Pending', pendingReason: 'Missing documents' } } }; await W.db.from('portal_outbox').insert(row);
  const c = await W.conflictWhy(row, 'the request is already Rejected on the portal'); ok(c && c.resolve === false && /may have closed it/.test(c.text), 'Try again says that our own try may have closed it ' + JSON.stringify(c));
  ok(/may have closed it/.test((await W.conflictWhy({ ...row, attempts: 1, job: { ...row.job, triedBefore: 3 } }, 'the request is already Rejected on the portal')).text), '… also after a person pressed Try again');
  { const X = world(); await X.bridgeIngest([req(7853)]); const n = X.link(7853).ticket; await X.db.from('portal_outbox').insert({ ...row, id: 'pd', ticket: n, request_id: '7853', created_at: new Date(X.clock).toISOString() }); X.clock += 60000; await X.insertEv('S', 'update', n, { status: 'Closed' }); for (const e of X.T.events) e.inserted_at = e.ts; await X.act('resolve', { id: 'pd', note: 'seen there', closed: true }); ok(await st(X, n) === 'Closed' && !/stays Pending\. A new/.test(X.notes(n)) && /is not waiting/.test(X.notes(n)), 'closed meanwhile: it stays closed and the note says so ' + X.notes(n)); }
  const w = await W.act('resolve', { id: 'pc', note: 'seen on the portal', closed: true }); ok(w.ok && W.T.portal_outbox[0].status === 'sent' && W.link(7851).status_code === 8 && await st(W, t) === 'Pending' && W.ev(t, 'portal.status').at(-1).d.papers.list.join() === 'HbA1c', 'counted as sent: the ticket waits ' + JSON.stringify([w, W.T.portal_outbox[0].status, W.link(7851)]));
  W.clock += 3600000; await W.bridgeIngest([nu(W, 7852)]); ok(W.link(7852).ticket === t, '… and the papers find it');
}
{ // the switch in Settings > Portal
  const W = world(); let r = await W.act('set_config', { mode: 'browser', dryRun: false, liveAll: true, pendingClose: 'test', pendingCloseCards: '53911657, 90000001' }); const s = await W.act('status');
  ok(!r.error && s.pendingClose === 'test' && s.pendingCloseCards.join() === '53911657,90000001', 'saved and read back ' + JSON.stringify([r, s.pendingClose, s.pendingCloseCards])); r = await W.act('set_config', { mode: 'browser', dryRun: false, liveAll: true, pendingClose: 'off' }); ok((await W.act('status')).pendingClose === 'off', '… and off again');
}
{ // 30h: the protected link for the files of a Call Center reply
  const W = world(); W.T.mcc_links = [{ request_no: 'MCC-1', ticket: 'CHR-1', member_id: '53911657' }, { request_no: 'MCC-2', ticket: 'CHR-2', member_id: '' }]; W.T.portal_outbox = [{ id: 'pd_queued1', status: 'queued' }]; W.F.set('hd/mccfile/pd_abc1234/1_a.pdf', new Uint8Array(7));
  const f = { name: 'تقرير.pdf', size: 7, path: 'hd/mccfile/pd_abc1234/1_a.pdf' }, mk = (o) => W.mccLinkMake({ id: 'pd_abc1234', ticket: 'CHR-1', request: 'MCC-1', files: [f], ...o }, 'Agent A');
  const r = await mk({}), L = () => W.T.mcc_file_link || [], x = L()[0];
  ok(r.ok && /^https:\/\/sarwalifechronic-coder\.github\.io\/m\.html#f\.[a-f0-9]{32}$/.test(r.url) && x.member === '53911657' && x.token_hash.length === 64 && !JSON.stringify(W.T).includes(r.url.split('#f.')[1]) && x.files[0].name === 'تقرير.pdf', 'made: card from the request, only the hash kept ' + JSON.stringify(r));
  { const X = world(); X.T.mcc_links = W.T.mcc_links; X.F.set(f.path, new Uint8Array(7)); const a = await X.act('mcc_link', { id: 'pd_abc1234', ticket: 'CHR-1', request: 'MCC-1', files: [f] }), y = (X.T.mcc_file_link || [])[0]; ok(a.ok && a.url && y && y.created_by_name === 'Test Admin', 'through the real door of the server, with the name of the person ' + JSON.stringify(a));
    X.T.app_secrets[0].value = JSON.stringify({ mode: 'browser', mccFiles: false }); X.clock += 3600000; ok(/switched off/.test((await X.act('mcc_link', { id: 'pd_abc1235', ticket: 'CHR-1', request: 'MCC-1', files: [f] })).error), '… and refused with the switch off'); }
  ok(/another ticket/.test((await mk({ ticket: 'CHR-9' })).error) && /no card number/.test((await mk({ ticket: 'CHR-2', request: 'MCC-2' })).error) && /Not a Call Center/.test((await mk({ request: 'MCC-9' })).error), 'refused: another ticket, no card, unknown request');
  ok(/not uploaded/.test((await mk({ files: [{ ...f, path: 'hd/files/CHR-1/x.pdf' }] })).error) && /not uploaded/.test((await mk({ files: [{ ...f, path: 'hd/mccfile/pd_abc1234/2_b.pdf' }] })).error) && /completely/.test((await mk({ files: [{ ...f, size: 9 }] })).error) && /bad file/.test((await mk({ files: [] })).error) && /already queued/.test((await mk({ id: 'pd_queued1' })).error), 'refused: a file from elsewhere, missing or cut, none, a reply that is already queued');
  ok(W.mccFilesOn({}) && !W.mccFilesOn({ mccFiles: false }), 'on unless switched off'); await W.act('set_config', { mode: 'browser', dryRun: false, liveAll: true, mccFiles: false }); ok((await W.act('status')).mccFiles === false, 'the switch is saved and read back'); await W.act('set_config', { mode: 'browser', dryRun: false, liveAll: true }); ok((await W.act('status')).mccFiles === false, '… and an older open page does not turn it on again');
  W.T.mcc_file_open = [{ id: 1, link_id: 1, what: 'opened', at: new Date(W.clock).toISOString() }, { id: 2, link_id: 1, what: 'locked', at: new Date(W.clock).toISOString() }]; for (const y of L()) y.created_at = new Date(W.clock).toISOString(); ok(/<b>on<\/b> · last 24 h: 1 link\(s\) made, 1 opening\(s\), 1 wrong tries · <b>1 locked/.test(await W.mccFilesHealth({}, W.clock + 1000)), 'the line in the daily report');
}

//MORE
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
