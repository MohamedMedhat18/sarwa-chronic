// The real portal function (supabase/functions/portal/index.ts) on a database in memory: nothing leaves this process.
// 27 Dec 2026: files between the portal and the ticket, and a Pending that closes the portal request.
//   node tests/portal-server-e2e.mjs
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url'; import { stripTypeScriptTypes } from 'node:module';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0; const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL ', n); } };
const src = stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^import .*$/gm, '').replace('constructor(public status: number, msg: string) { super(msg); }', 'status: number; constructor(status: number, msg: string) { super(msg); this.status = status; }')).replace(/^export /gm, '').replace(/\nDeno\.serve\([\s\S]*$/, '\n');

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
      const R = (T[t] ||= []), pk = PK[t] || 'id', now = new Date(W.clock += 5).toISOString(), hit = () => R.filter((r) => f.every((x) => x(r)));
      if (act === 'insert' || act === 'upsert') { const out = []; for (const r0 of [].concat(row)) { const r = JSON.parse(JSON.stringify(r0)); if (r[pk] == null) r[pk] = ++W.seq; const old = R.find((x) => x[pk] === r[pk]); if (old && act === 'insert') return { data: null, error: { message: 'duplicate key value violates unique constraint' } }; if (old) Object.assign(old, r); else R.push({ created_at: now, at: now, inserted_at: now, ...(t === 'mcc_links' ? { in_list: true } : {}), ...(t === 'portal_outbox' ? { attempts: 0, waiting_since: now, next_try_at: now } : {}), ...r }); out.push(r); } return { data: ret ? out : null, error: null }; }
      let L = hit(); if (act === 'update') { for (const r of L) Object.assign(r, JSON.parse(JSON.stringify(row))); return { data: ret ? L : null, error: null }; }
      if (act === 'delete') { T[t] = R.filter((r) => !L.includes(r)); return { data: null, error: null }; }
      const n = L.length; for (const [c, d] of ord.slice().reverse()) L = L.slice().sort((a, b) => d * cmp(val(a, c) ?? '', val(b, c) ?? '')); if (q._r) L = L.slice(q._r[0], q._r[1] + 1); L = JSON.parse(JSON.stringify(L.slice(0, lim)));
      return { data: head ? null : one ? L[0] || null : L, count: count ? n : null, error: null };
    };
    q.then = (a, b) => Promise.resolve().then(run).then(a, b); return q;
  };
  let no = 100;
  const rpc = async (n, a) => ({ error: null, data: n === 'portal_next_ticket' ? { no: 'CHR-000' + ++no, seq: no } : n === 'portal_try_lock' ? (W.locks.has(a.p_key) ? false : (W.locks.add(a.p_key), true)) : n === 'split_skip' ? [] : n === 'portal_member_context' ? {} : null });
  const storage = { from: () => ({ upload: async (p, b) => { F.set(p, b); return { data: { path: p }, error: null }; }, download: async (p) => (F.has(p) ? { data: new Blob([F.get(p)]), error: null } : { data: null, error: { message: 'not found' } }), createSignedUrls: async (L) => (W.noLink ? { data: null, error: { message: 'busy' } } : { data: L.map((p) => ({ path: p, signedUrl: F.has(p) ? 'https://files.test/' + p : null })), error: null }), move: async (a, b) => { F.set(b, F.get(a)); F.delete(a); return { error: null }; }, remove: async () => ({ error: null }), list: async () => ({ data: [], error: null }) }) };
  class D extends Date { constructor(...a) { if (a.length) super(...a); else super(W.clock); } static now() { return W.clock; } }
  T.app_secrets = [{ name: 'portal', value: JSON.stringify({ mode: 'browser', liveAll: true, alertTo: 'admin@example.com' }) }];
  const names = ['bridgeIngest', 'bridgeMccIngest', 'bridgeMccReconcile', 'bridgeReconcile', 'bridgeJobResult', 'jobViews', 'sweep', 'attMarks', 'isLost', 'lateFiles', 'sentFiles', 'runRules', 'ticketStatusOf', 'dedupe', 'wantAgain'].concat(world.more || []);
  Object.assign(W, new Function('createClient', 'Deno', 'pullMatch', 'pullHave', 'pullSeen', 'Date', 'fetch', 'console', src + '\nreturn {' + names.join(',') + '};')(() => ({ from, rpc, storage, auth: {} }), { env: { get: () => 'x' } }, null, null, null, D, async () => { throw new Error('no network in this test'); }, { ...console, warn: () => { } }));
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
//MORE
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
