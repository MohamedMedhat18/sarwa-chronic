// Sarwa portal (Oracle APEX "Chronic Attach", Medical Claims app 2009 / page 165) <-> Sarwa Chronic helpdesk.
//
// IN : every request on the portal becomes ONE ticket (key = portal request id, table portal_links). Later changes on the
//      portal (new files, the member answered on WhatsApp, the request reopened, or someone decided directly in the portal)
//      are added to that ticket. A requester answer reopens a pending ticket with the "customer_response" tag (same rule as email).
// OUT: the agent's decision / message is queued in portal_outbox by the app and posted here to the portal's decision endpoint,
//      which runs the portal's own Reply logic (status, Request Timeline, WhatsApp / broker email). The ticket only changes
//      (Closed / Pending) after the portal confirmed - a ticket never shows "replied" while the portal is still open.
//
// The portal credentials (OAuth2 client credentials) stay on the server (app_secrets, readable by the service role only).
// Callers: signed-in team members (tick / push / retry / status), admins (settings, sync now), and a scheduler or test
// script with the portal token (x-portal-token; only its SHA-256 is stored).
import { createClient } from 'npm:@supabase/supabase-js@2';
import { pullMatch, pullHave, pullSeen } from './pull-match.ts';

const SB_URL = Deno.env.get('SUPABASE_URL')!;
const db = createClient(SB_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false, autoRefreshToken: false } });
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-portal-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
const BUCKET = 'chronic';
const HD = 'hd';
const MAX_ATT = 20 * 1048576;          // per file
const MAX_POST_ATT = 15 * 1048576;     // all files of one decision together
const RETRY_MIN = [1, 3];              // minutes before attempt 2 and 3
const MAX_ATTEMPTS = 3;                // then "Sync failed" + admin alert (portal_claim_* also stop at 3)
const LEASE_MIN = 5;                   // a claimed job with no answer from the bridge for 5 min is taken back (lost connection)
const TIMEOUT_MIN = 15;                // a reply not confirmed by the portal within 15 min -> Failed with the reason + alert
const BRIDGE_MIN_VERSION = 6;          // older bridge / in-page agent copies may not claim replies any more
const UNSEEN_CODE = 425;               // http_code of a reply that was saved but never seen on the Timeline (the bridge keeps looking for it, read only, for 48 h)
const TIMEOUT_CODE = 408;              // http_code of a job failed by the 15-min timeout (the bridge re-checks the Timeline for it)

// ---------- portal status codes (read from the page's Status Filter, P165_STATUS) ----------
const PORTAL_STATUS: Record<number, string> = { 1: 'Assigned', 2: 'Processing', 3: 'Pending', 4: 'Closed', 5: 'Approved', 6: 'Partially_Approved_Pending', 7: 'Partially_Approved_Rejected', 8: 'Rejected', 9: 'Reopened' };
const FINAL = new Set([4, 5, 7, 8]);
// helpdesk decision -> what is posted to the portal (decision code + the portal status it must end in)
export const DECISION_MAP: Record<string, { code: string; portalStatus: number | null }> = {
  'Approved': { code: 'APPROVE', portalStatus: 5 },
  'Partially approved': { code: 'PARTIAL', portalStatus: 7 },
  'Rejected': { code: 'REJECT', portalStatus: 8 },
  'Pending': { code: 'PENDING_DOCS', portalStatus: 3 },   // NOT closed: stays Pending with the missing-documents list sent
  'Message': { code: 'MESSAGE', portalStatus: null },     // a message / reminder only, the status does not change
};

// (27 Dec 2026) a Pending that waits for the client's papers CLOSES the request on the portal: the form has no "closed" of its own, so the status is 8 and
// the text says what is needed and that the request is closed until it comes. Only a job marked `close` does that (Settings > Portal); our ticket stays
// Pending. The papers come in a new portal request, which joins the waiting ticket (joinWaiting). Pure (tested)
const CLOSED_FOR_PAPERS = 8;
const jobStatus = (job: any): number | null => (job?.close === true && job.decision === 'Pending' ? CLOSED_FOR_PAPERS : DECISION_MAP[job?.decision]?.portalStatus ?? null);
const WAIT_CLIENT = ['Missing documents', 'Awaiting customer info', 'Awaiting pharmacy & branch selection'];   // the app: PR_CUSTOMER

// ---------- small helpers ----------
class HttpErr extends Error { constructor(public status: number, msg: string) { super(msg); } }
async function sha256(s: string) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
const rand = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => 'abcdefghijklmnopqrstuvwxyz0123456789'[x % 36]).join('');
const safe = (s: string) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').slice(0, 120);
const str = (v: unknown, n = 500) => String(v ?? '').slice(0, n);
let lastTs = 0;
// strictly increasing timestamps: events are folded in (ts, id) order, so a ticket.create must sort before its first message
function nowIso() { let t = Date.now(); if (t <= lastTs) t = lastTs + 1; lastTs = t; return new Date(t).toISOString(); }
const evId = (ts: string) => ts.replace(/\D/g, '').slice(0, 17) + '_' + rand(6);
const phoneLocal = (s: unknown) => { let d = String(s || '').replace(/\D/g, ''); if (d.startsWith('0020')) d = d.slice(4); if (d.startsWith('20') && d.length === 12) d = d.slice(2); if (d.length === 10 && d.startsWith('1')) d = '0' + d; return d; };
const EXT_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf', heic: 'image/heic', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const mimeOf = (name: string, m?: string) => { const x = String(m || '').toLowerCase(); if (x && !/octet-stream|unknown|binary/.test(x)) return x; return EXT_MIME[String(name).toLowerCase().split('.').pop() || ''] || 'application/octet-stream'; };
const readable = (mime: string) => /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(mime);
function b64(bytes: Uint8Array) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }
// 26 Dec 2026: a ticket that held two people was split: these rows belong to its other ticket (the database function split_skip; the app: splitParts)
async function splitSkip(nos?: string[]): Promise<Set<string>> {
  const { data, error } = await db.rpc('split_skip', { p_tickets: nos || null }); if (error) throw new Error('split_skip: ' + error.message);
  return new Set((Array.isArray(data) ? data : []).map((r: any) => String(r.id)));
}
const errMsg = (e: unknown) => String((e as Error)?.message || e).slice(0, 500);

// (24b) a raw database error names internal tables and does not say what to do; messages our own code and rules raise are not matched
const DB_RAW = /row-level security|violates .*constraint|duplicate key value|permission denied for|(?:relation|column|function|type) .+ does not exist|schema cache|invalid input syntax|statement timeout|deadlock detected|JSON object requested/i;

async function insertEv(actor: string, type: string, t: string | null, d: Record<string, unknown>) {
  const ts = nowIso();
  const { error } = await db.from('events').insert({ id: evId(ts), ts, actor, pc: 'portal-sync', type, t, d });
  if (error) throw new Error('event ' + type + ': ' + error.message);
}
async function log(row: Record<string, unknown>) { await db.from('portal_sync_log').insert(row).then(() => {}, () => {}); }
async function getState(key: string) { const { data } = await db.from('portal_state').select('value').eq('key', key).maybeSingle(); return (data?.value || {}) as Record<string, any>; }
async function setState(key: string, value: unknown) { await db.from('portal_state').upsert({ key, value, updated_at: new Date().toISOString() }); }

// ---------- configuration (Settings > Portal; stored server-side) ----------
// mode: off | mock (built-in test portal) | live (ORDS HTTP, needs IT) | browser (local bridge PC drives the real portal UI, no IT)
type Cfg = { mode: 'off' | 'mock' | 'live' | 'browser'; dryRun: boolean; baseUrl: string; tokenUrl: string; clientId: string; clientSecret: string; intervalMin: number; since: string; group: string; alertTo: string; mailbox: string };
const serverReaches = (c: Cfg) => c.mode === 'mock' || c.mode === 'live';   // in browser mode the portal is reachable only from the bridge PC
// 9 Dec 2026: every call read the same settings / token from the database (about 26 000 reads in a working day, two per call).
// A secret read is now kept for SECRET_TTL_MS in this server instance; a change made here is seen at once, a change made by
// another instance within SECRET_TTL_MS. A copy is handed out, so nothing can change the kept value by mistake.
const SECRET_TTL_MS = 20000;
const SECRETS = new Map<string, { at: number; raw: string | null }>();
async function readSecret(name: string) {
  let s = SECRETS.get(name);
  if (!s || Date.now() - s.at > SECRET_TTL_MS) {
    const { data, error } = await db.from('app_secrets').select('value').eq('name', name).maybeSingle();
    if (error) { if (!s) return null; } else { s = { at: Date.now(), raw: data ? String(data.value) : null }; SECRETS.set(name, s); }
  }
  try { return s && s.raw ? JSON.parse(s.raw) : null; } catch { return null; }
}
async function writeSecret(name: string, value: unknown, by?: string) { const raw = JSON.stringify(value); const { error } = await db.from('app_secrets').upsert({ name, value: raw, updated_at: new Date().toISOString(), updated_by: by || null }); if (error) throw new Error(error.message); SECRETS.set(name, { at: Date.now(), raw }); }
async function config(): Promise<Cfg> {
  const c = { mode: 'off', dryRun: true, baseUrl: '', tokenUrl: '', clientId: '', clientSecret: '', intervalMin: 5, since: '', group: '', alertTo: '', mailbox: 'Chronic@sarwa.life', ...(await readSecret('portal') || {}) } as Cfg;
  if (c.mode === 'mock') { const m = await readSecret('portal_mock') || {}; c.baseUrl = SB_URL + '/functions/v1/portal-mock'; c.tokenUrl = c.baseUrl + '/oauth/token'; c.clientId = m.clientId || ''; c.clientSecret = m.clientSecret || ''; }
  return c;
}

// ---------- portal API (ORDS, OAuth2 client credentials) ----------
let TOK = { v: '', exp: 0, key: '' };
async function token(c: Cfg) {
  const key = c.tokenUrl + '|' + c.clientId;
  if (TOK.v && TOK.key === key && Date.now() < TOK.exp - 60000) return TOK.v;
  const r = await fetch(c.tokenUrl, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + btoa(c.clientId + ':' + c.clientSecret) }, body: 'grant_type=client_credentials' });
  if (!r.ok) throw new HttpErr(r.status, 'portal sign-in failed (' + r.status + '): ' + (await r.text()).slice(0, 200));
  const j = await r.json(); TOK = { v: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000, key };
  return TOK.v;
}
async function api(c: Cfg, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  if (c.mode === 'off' || !c.baseUrl) throw new HttpErr(503, 'The portal connection is off (Settings > Portal)');
  const r = await fetch(c.baseUrl.replace(/\/$/, '') + path, { method, signal: AbortSignal.timeout(30000), headers: { Authorization: 'Bearer ' + await token(c), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) TOK.v = '';
  return r;
}
async function apiJson(c: Cfg, path: string) { const r = await api(c, 'GET', path); if (!r.ok) throw new HttpErr(r.status, 'GET ' + path + ' -> ' + r.status + ' ' + (await r.text()).slice(0, 200)); return r.json(); }

// ---------- the portal request (contract in docs/PORTAL-INTEGRATION.md) ----------
type Att = { id: string | number; file_name?: string; mime_type?: string; size?: number; source?: string; uploaded_at?: string };
type Tl = { id: string | number; status_code?: number; status_name?: string; comment?: string; extra_comment?: string; by?: string; actor_type?: string; source?: string; at?: string };
type Req = {
  request_id: string | number; individual_number?: string; individual_name?: string; mobile?: string; channel?: string; contract_no?: string; policy_holder?: string; policy_holder_name?: string;
  broker?: string; broker_mail?: string; cc?: string[]; status_code: number; status_name?: string; chronic_date?: string; assign_to?: string; creation_user?: string; creation_date?: string; last_update?: string;
  request_type?: string; item_codes?: { code?: string; name?: string; dose?: string; quantity?: number }[]; starting_day?: number; notes?: string; attachments?: Att[]; timeline?: Tl[];
};
const statusName = (q: Req) => q.status_name || PORTAL_STATUS[q.status_code] || String(q.status_code);
const isOurs = (x: Tl) => x.actor_type === 'integration' || x.source === 'integration' || /^sarwa[- ]chronic/i.test(String(x.by || ''));
const isRequester = (q: Req, x: Tl) => x.actor_type === 'requester' || ['whatsapp', 'broker', 'member'].includes(String(x.source || '').toLowerCase()) ||
  (!!x.by && [q.creation_user, q.mobile, q.broker_mail].filter(Boolean).map((v) => String(v).toLowerCase()).includes(String(x.by).toLowerCase()));

function portalInfo(q: Req, hd: any) {
  const startDay = q.starting_day ?? hd?.start_day ?? null;
  return {
    requestId: String(q.request_id), channel: q.channel || '', mobile: phoneLocal(q.mobile || q.creation_user), individual: q.individual_number || '',
    policyHolder: q.policy_holder || q.policy_holder_name || '', contractNo: q.contract_no || '', broker: q.broker || '', brokerMail: q.broker_mail || '', cc: q.cc || [],
    statusCode: q.status_code, statusName: statusName(q), chronicDate: q.chronic_date || '', createdAt: q.creation_date || '', lastUpdate: q.last_update || '', assignTo: q.assign_to || '',
    requestType: q.request_type || '', items: (q.item_codes || []).slice(0, 60), startDay, startDaySrc: q.starting_day != null ? 'portal' : hd ? 'holder_days (' + hd.via + ')' : '',
    secondDay: hd?.second_day ?? null,
  };
}
function requestText(q: Req, p: ReturnType<typeof portalInfo>) {
  const L = [`Chronic Attach request No. ${q.request_id} - ${p.channel || 'portal'}`,
    `Member: ${q.individual_name || '-'} (${q.individual_number || '-'})${p.mobile ? ' - mobile ' + p.mobile : ''}`,
    `Policy holder: ${p.policyHolder || '-'}${p.contractNo ? ' - contract ' + p.contractNo : ''}${p.startDay != null ? ' - Starting Day ' + p.startDay : ''}`];
  if (p.broker || p.brokerMail) L.push(`Broker: ${p.broker || ''} ${p.brokerMail ? '<' + p.brokerMail + '>' : ''}`.trim());
  if ((q.item_codes || []).length) L.push('Items:', ...(q.item_codes || []).map((i) => `- ${i.code || ''} ${i.name || ''}${i.dose ? ' - ' + i.dose : ''}${i.quantity ? ' x ' + i.quantity : ''}`.trim()));
  if (q.notes) L.push('Notes: ' + q.notes);
  return L.join('\n');
}

async function copyAtts(c: Cfg, no: string, q: Req, list: Att[]) {
  const out = [];
  for (const a of list) {
    const r = await api(c, 'GET', `/requests/${encodeURIComponent(String(q.request_id))}/attachments/${encodeURIComponent(String(a.id))}`);
    if (!r.ok) throw new HttpErr(r.status, 'attachment ' + a.id + ' -> ' + r.status);
    const buf = new Uint8Array(await r.arrayBuffer());
    const name = a.file_name || ('file-' + a.id); const mime = mimeOf(name, a.mime_type || r.headers.get('content-type') || '');
    if (buf.length > MAX_ATT) { out.push({ name, mime, size: buf.length, path: '', cls: 'unreadable', why: 'larger than 20 MB - open it in the portal', via: 'portal', portalId: String(a.id), source: a.source || '' }); continue; }
    const path = `${HD}/files/${no}/${rand(5)}_${safe(name)}`;
    const { error } = await db.storage.from(BUCKET).upload(path, buf, { contentType: mime, upsert: true });
    if (error) throw new Error('upload ' + name + ': ' + error.message);
    out.push({ name, mime, size: buf.length, path, cls: readable(mime) ? 'readable' : 'unreadable', why: readable(mime) ? '' : 'open it in the portal / Word', via: 'portal', portalId: String(a.id), source: a.source || '' });
  }
  return out;
}

// browser mode: the bridge PC already downloaded the file in the real browser and sends its bytes as base64
// Large files come separately, one call each, as raw bytes (stageUpload) and the request then only names them (`staged`):
// 25 Nov 2026 request 38408 - all its files as base64 inside one JSON message ran the server out of memory (546).
type InlineAtt = Att & { content_base64?: string; staged?: string; sha256?: string; lost?: boolean; error?: string };
// (27 Dec 2026) files that arrived without their content (the portal gave a page, an error or nothing). Before, their id was noted as
// stored: they were never asked for again and the ticket said nothing. Now "!id" is noted (seen, not stored), the ticket shows the file
// as failed, and it is added when a later read brings it. Pure (tested)
const isLost = (a: any) => !a.content_base64 && !a.staged && !/sarwa/i.test(String(a.source || '')) && !(+(a.size || 0) > MAX_ATT);
function attMarks(prev: string[] | null, list: any[]): string[] {
  const s = new Set<string>((prev || []).map(String));
  for (const a of list || []) { const id = String(a.id); if (s.has(id)) continue; if (a.lost) s.add('!' + id); else { s.delete('!' + id); s.add(id); } }
  return [...s];
}
const lateFiles = (known: string[] | null, list: any[]) => (list || []).filter((a) => (known || []).includes('!' + String(a.id)) && (a.content_base64 || a.staged));   // failed before, here now
const fromB64 = (s: string) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const STAGE = `${HD}/staging/`;
async function stageUpload(req: Request, u: URL) {
  const who = await caller(req); if (!who || who.kind !== 'token') return json({ error: 'Bridge token required' }, 403);
  const kind = u.searchParams.get('stage') || '', rid = u.searchParams.get('rid') || '', fid = u.searchParams.get('fid') || '', type = u.searchParams.get('type') || '';
  if (!['portal', 'mcc'].includes(kind) || !/^[\w.-]{1,80}$/.test(rid) || !/^[\w.=-]{1,120}$/.test(fid)) return json({ error: 'bad file reference' }, 400);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) return json({ error: 'empty file' }, 400);
  if (bytes.length > MAX_ATT) return json({ error: 'larger than 20 MB' }, 413);
  const path = `${STAGE}${kind}/${rid}/${safe(fid)}`;
  const { error } = await db.storage.from(BUCKET).upload(path, bytes, { contentType: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream', upsert: true });
  if (error) return json({ error: 'file not stored: ' + error.message }, 500);
  return json({ ok: true, path, size: bytes.length, sha256: await shaBytes(bytes) });
}
async function saveInlineAtts(no: string, list: InlineAtt[]) {
  const out = [];
  for (const a of list) {
    const name = a.file_name || ('file-' + a.id); const mime = mimeOf(name, a.mime_type || '');
    if (a.staged) {   // already in storage (staging): copied into place inside storage, never held in memory here
      if (!a.staged.startsWith(STAGE) || a.staged.includes('..')) throw new Error('bad staged file ' + name);
      const path = `${HD}/files/${no}/p_${safe(String(a.id))}_${safe(name)}`;
      const { error } = await db.storage.from(BUCKET).copy(a.staged, path);
      if (error && !/exist/i.test(error.message)) throw new Error('copy ' + name + ': ' + error.message);   // exists = same portal file id, stored before
      await db.storage.from(BUCKET).remove([a.staged]).catch(() => null);
      const size = +(a.size || 0);
      if (a.sha256) await db.from('file_hashes').upsert({ path, size, sha256: a.sha256 });
      out.push({ name, mime, size, path, cls: readable(mime) ? 'readable' : 'unreadable', why: readable(mime) ? '' : 'open it to view (Word / Excel download)', via: 'portal', portalId: String(a.id), source: a.source || '', ...((a as any).extra_comment ? { note: str((a as any).extra_comment, 300) } : {}) });
      continue;
    }
    if (!a.content_base64) { const big = +(a.size || 0) > MAX_ATT; out.push({ name, mime, size: a.size || 0, path: '', cls: 'unreadable', why: a.lost ? 'the portal did not give the file' + (a.error ? ': ' + str(a.error, 120) : '') : big ? 'larger than 20 MB - open it in the portal' : 'not downloaded (open it in the portal)', ...(a.lost || big ? { failed: true } : {}), ...(big ? { big: true } : {}), via: 'portal', portalId: String(a.id), source: a.source || '' }); continue; }
    const bytes = fromB64(a.content_base64);
    if (bytes.length > MAX_ATT) { out.push({ name, mime, size: bytes.length, path: '', cls: 'unreadable', why: 'larger than 20 MB - open it in the portal', via: 'portal', portalId: String(a.id), source: a.source || '' }); continue; }
    // one path per portal file id: a re-run overwrites the same object instead of storing the file twice
    const path = `${HD}/files/${no}/p_${safe(String(a.id))}_${safe(name)}`;
    const { error } = await db.storage.from(BUCKET).upload(path, bytes, { contentType: mime, upsert: true });
    if (error) throw new Error('upload ' + name + ': ' + error.message);
    out.push({ name, mime, size: bytes.length, path, cls: readable(mime) ? 'readable' : 'unreadable', why: readable(mime) ? '' : 'open it to view (Word / Excel download)', via: 'portal', portalId: String(a.id), source: a.source || '', ...((a as any).extra_comment ? { note: str((a as any).extra_comment, 300) } : {}) });
  }
  return out;
}
type AttFn = (no: string, list: InlineAtt[]) => Promise<any[]>;

// ---------- IN: portal -> tickets ----------
async function syncIn(c: Cfg, force = false) {
  const cur = await getState('cursor');
  if (!force && cur.lastRun && Date.now() - Date.parse(cur.lastRun) < Math.max(1, c.intervalMin) * 60000 - 20000) return { skipped: 'not due' };
  const { data: got } = await db.rpc('portal_try_lock', { p_key: 'lock:sync', p_secs: 240 });
  if (!got) return { skipped: 'another sync is running' };
  const startedAt = new Date().toISOString();
  const since = cur.since || c.since || new Date(Date.now() - 3 * 86400000).toISOString();
  const from = new Date(Date.parse(since) - 120000).toISOString();   // 2 minutes overlap - re-reads are cheap and idempotent
  const res = { seen: 0, created: 0, updated: 0, same: 0, skipped: 0, errors: [] as string[] };
  let maxTs = since;
  try {
    let offset = 0;
    for (let page = 0; page < 40; page++) {
      const j = await apiJson(c, `/requests?changed_since=${encodeURIComponent(from)}&limit=50&offset=${offset}`);
      const items: { request_id: string; last_update?: string; status_code?: number }[] = j.items || [];
      for (const s of items) {
        res.seen++;
        try {
          const r = await syncOne(c, String(s.request_id), s.last_update);
          (res as any)[r]++;
          if (s.last_update && s.last_update > maxTs) maxTs = s.last_update;
        } catch (e) {
          res.errors.push(s.request_id + ': ' + errMsg(e));
          await log({ direction: 'in', action: 'sync_request', request_id: String(s.request_id), ok: false, http_code: (e as HttpErr).status || null, error: errMsg(e) });
        }
      }
      if (!j.hasMore || !items.length) break;
      offset += items.length;
    }
    // the cursor only moves when everything up to it was taken in (a failed request is read again next time)
    await setState('cursor', { since: res.errors.length ? since : maxTs, lastRun: startedAt, lastOk: res.errors.length ? cur.lastOk || null : startedAt, lastError: res.errors[0] || null, last: res });
    if (res.created || res.updated || res.errors.length) await log({ direction: 'in', action: 'sync', ok: !res.errors.length, detail: res, error: res.errors[0] || null });
    return res;
  } catch (e) {
    await setState('cursor', { ...cur, lastRun: startedAt, lastError: errMsg(e) });
    await log({ direction: 'in', action: 'sync', ok: false, http_code: (e as HttpErr).status || null, error: errMsg(e) });
    throw e;
  } finally {
    await db.from('portal_state').update({ updated_at: new Date(Date.now() - 86400000).toISOString() }).eq('key', 'lock:sync');
  }
}

async function syncOne(c: Cfg, id: string, lastUpdate?: string): Promise<'created' | 'updated' | 'same' | 'skipped'> {
  const { data: link } = await db.from('portal_links').select('*').eq('request_id', id).maybeSingle();
  if (link && lastUpdate && link.portal_updated_at && Date.parse(link.portal_updated_at) >= Date.parse(lastUpdate)) return 'same';
  const q: Req = await apiJson(c, `/requests/${encodeURIComponent(id)}`);
  const hash = await reqHash(q);
  if (link && link.last_hash === hash) { await db.from('portal_links').update({ synced_at: new Date().toISOString() }).eq('request_id', id); return 'same'; }
  const attFn: AttFn = (no, list) => copyAtts(c, no, q, list);
  return link ? await updateTicket(c, q, link, hash, attFn) : await createTicket(c, q, hash, attFn);
}
const reqHash = (q: Req) => sha256(JSON.stringify([q.status_code, q.last_update || '', (q.attachments || []).map((a) => String(a.id)).sort(), (q.timeline || []).map((x) => String(x.id)).sort()]));

// ---------- one request = one ticket (duplicate rule, 23 Nov 2026) ----------
// Merged / linked automatically ONLY when it is certain: the same member card on both AND at least one byte-identical file
// (SHA-256) AND within 3 days. Anything less is only shown in the app as "Possible duplicate" for the team to confirm.
// A ticket answers ONE portal request: two different portal requests are never merged (each needs its own answer).
const DAY = 86400000;
const shaBytes = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
async function fileHash(path: string): Promise<string> {
  const { data: h } = await db.from('file_hashes').select('sha256').eq('path', path).maybeSingle();
  if (h) return h.sha256;
  const { data, error } = await db.storage.from(BUCKET).download(path); if (error || !data) return '';
  const bytes = new Uint8Array(await data.arrayBuffer()); const sha = await shaBytes(bytes);
  await db.from('file_hashes').upsert({ path, size: bytes.length, sha256: sha });
  return sha;
}
async function mergedInto(no: string): Promise<string> { const { data } = await db.from('events').select('d').eq('type', 'merge').eq('t', no).limit(1); return (data && data[0]?.d?.into) || ''; }
async function finalTicket(no: string) { let n = no; for (let i = 0; i < 5; i++) { const nx = await mergedInto(n); if (!nx) break; n = nx; } return n; }   // portal updates follow a merge
// (23b) every ticket merged into this one, also through another merge
async function mergedFromAll(no: string): Promise<string[]> {
  const all: string[] = []; let from = [no];
  for (let i = 0; i < 5 && from.length; i++) { const { data } = await db.from('events').select('t').eq('type', 'merge').in('d->>into', from).limit(100); from = [...new Set(((data || []) as any[]).map((e) => String(e.t)))].filter((x) => x !== no && !all.includes(x)); all.push(...from); }
  return all;
}
// (23b) a message somebody has to read: not automatic mail, our own mailbox, SMO, a status-only Call Center line or old history (the app's reopen rule) – pure; tested
const AUTO_SUBJ = /^\s*(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|رد تلقائي|undeliver|delivery (status|failure|has failed)|mail delivery|returned mail|ticket received|read:)|no reply mail/i;
const clientMsg = (d: any) => { const from = String((d && d.fromEmail) || '').toLowerCase(); return !!d && !d.automated && !d.historical && !d.noReopen && !d.backfill && !AUTO_SUBJ.test(String(d.subject || '')) && from !== 'chronic@sarwa.life' && !from.includes('@healpath.care'); };
// (23b) the exact same email delivered twice: the same Message-ID, or the same sender, subject, text and files within 10 minutes – pure; tested
function sameMail(a: any, b: any) {
  const id = (x: any) => String(x.mid || '').trim().toLowerCase().replace(/^<|>$/g, ''), sq = (x: unknown) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (id(a) && id(a) === id(b)) return true;
  const key = (x: any) => JSON.stringify([sq(x.fromEmail || x.fromName), sq(x.subject), sq(x.text), ((x.atts || []) as any[]).filter((f) => !f.hidden).map((f) => sq(f.name) + '|' + (+f.size || 0)).sort()]);
  return Math.abs(Date.parse(a.date) - Date.parse(b.date)) <= 10 * 60000 && key(a) === key(b);
}
// (23b) must the target of an automatic merge open again? Yes when it is not Open (or its decision is still on the way to the portal)
// and the merged ticket – open, never answered – holds a client message the target does not have already (the same email twice)
async function mergeReopens(no: string, target: string): Promise<boolean> {
  let done = 0;   // a person finished it already: only what the client wrote after that counts (server times; the app opened it again by itself)
  if (['Resolved', 'Closed'].includes(await ticketStatusOf(no))) { const { data: u } = await db.from('events').select('inserted_at').eq('t', no).eq('type', 'update').not('d->>status', 'is', null).order('ts', { ascending: false }).limit(1); done = Date.parse((u && u[0] && (u[0] as any).inserted_at) || '') || 1; }
  if ((await ticketStatusOf(target)) === 'Open') { const { count } = await db.from('portal_outbox').select('id', { count: 'exact', head: true }).eq('ticket', target).in('status', ['queued', 'sending']); if (!count) return false; }
  const msgs = async (nos: string[], after = 0) => (((await db.from('events').select('d,inserted_at').in('t', nos).eq('type', 'msg.in').limit(500)).data || []) as any[])
    .filter((e) => !after || (Date.parse(e.inserted_at) > after && !(e.d || {}).initial && !(Date.parse((e.d || {}).date || '') < after - 3 * DAY))).map((e) => e.d || {});
  const have = await msgs([target, ...(await mergedFromAll(target))]);
  return (await msgs([no], done)).some((m) => clientMsg(m) && !have.some((h) => sameMail(m, h)));
}
async function portalOf(no: string): Promise<string> { const { data } = await db.from('portal_links').select('request_id').eq('ticket', no).order('created_at', { ascending: false }).limit(1); return (data && data[0]?.request_id) || ''; }
async function ticketFiles(no: string) {   // the member's own files (no inline logos / signatures, nothing tiny)
  const { data } = await db.from('events').select('id,d').eq('t', no).eq('type', 'msg.in'); const skip = await splitSkip([no]);
  return ((data || []) as any[]).filter((e) => !skip.has(e.id)).flatMap((m) => m.d?.atts || []).filter((a: any) => a.path && !a.inline && +a.size > 20000 && a.source !== 'Sarwa');
}
async function sameFile(a: any[], b: any[]): Promise<string> {
  for (const x of a) for (const y of b) if (+x.size === +y.size && x.path !== y.path) { const [h1, h2] = [await fileHash(x.path), await fileHash(y.path)]; if (h1 && h1 === h2) return x.name || y.name || 'file'; }
  return '';
}
// a new portal request that is already here by email (same card + identical file): linked to that ticket, no second ticket
async function linkToEmailTicket(q: Req, hash: string): Promise<'updated' | 'skipped' | null> {
  const member = String(q.individual_number || ''); if (!member) return null;
  const at = Date.parse(q.creation_date || '') || Date.now();
  const mine = new Map<string, string>();   // sha -> file name (the portal's files, already in this request)
  for (const a of (q.attachments || []) as InlineAtt[]) {
    if (/sarwa/i.test(String(a.source || ''))) continue;
    if (a.staged && a.sha256) { if (+(a.size || 0) > 20000) mine.set(a.sha256, a.file_name || String(a.id)); continue; }   // fingerprint taken when it was stored
    if (!a.content_base64) continue;
    const bytes = fromB64(a.content_base64); if (bytes.length > 20000) mine.set(await shaBytes(bytes), a.file_name || String(a.id));
  }
  if (!mine.size) return null;
  const { data: cands } = await db.from('events').select('t,ts,d').eq('type', 'ticket.create').eq('d->>member', member).neq('d->>source', 'portal').neq('d->>source', 'callcenter')
    .gte('ts', new Date(at - 3 * DAY).toISOString()).lte('ts', new Date(at + 3 * DAY).toISOString()).order('ts', { ascending: false }).limit(10);
  for (const cnd of (cands || []) as any[]) {
    const no = await finalTicket(cnd.t);
    if (await portalOf(no)) continue;   // that ticket already answers another portal request
    for (const f of await ticketFiles(no)) {
      const sha = await fileHash(f.path);
      if (sha && mine.has(sha)) return await linkPortal(q, hash, no, `same member card ${member} and the identical file "${f.name}"`);
    }
  }
  return null;
}
async function linkPortal(q: Req, hash: string, no: string, why: string): Promise<'updated' | 'skipped'> {
  const id = String(q.request_id);
  const { error } = await db.from('portal_links').insert({ request_id: id, ticket: no, last_hash: '', status_code: q.status_code, status_name: statusName(q), portal_updated_at: q.last_update || null });
  if (error) { if (/duplicate|unique/i.test(error.message)) return 'skipped'; throw new Error(error.message); }
  const { data: hd } = await db.rpc('portal_holder_day', { p_holder: q.policy_holder || q.policy_holder_name || '', p_member: q.individual_number || '' });
  const p = portalInfo(q, hd);
  const atts = await saveInlineAtts(no, (q.attachments || []) as InlineAtt[]);
  await insertEv('Portal sync', 'portal.link', no, { requestId: id, portal: p, why, auto: true });
  await insertEv('Portal sync', 'msg.in', no, { key: `portal:${id}:init`, portal: true, channel: p.channel, fromName: q.individual_name || p.broker || '', fromEmail: p.brokerMail, to: '', cc: (q.cc || []).join('; '), date: q.creation_date || new Date().toISOString(), subject: `Chronic Attach #${id}`, text: requestText(q, p), atts });
  await insertEv('Portal sync', 'note', no, { auto: true, html: `<b>The same request also came on the portal</b> (Chronic Attach #${id}, ${String(p.channel || 'portal').replace(/</g, '&lt;')}): ${why.replace(/</g, '&lt;')}. It was added to this ticket instead of opening a second one. Answer once here: in the reply box tick <b>Email</b> and/or <b>Portal</b> (the portal sends it by ${p.brokerMail ? 'email to the broker' : 'WhatsApp'}).` });
  await db.from('portal_links').update({ last_hash: hash, att_ids: attMarks([], q.attachments || []), timeline_ids: (q.timeline || []).map((x) => String(x.id)), synced_at: new Date().toISOString() }).eq('request_id', id);
  await log({ direction: 'in', action: 'link_ticket', request_id: id, ticket: no, detail: { why, files: atts.length } });
  return 'updated';
}
// every 5 minutes: a NEW ticket that is certainly the same request as an older one (same card + identical file, 3 days) is
// merged into the older one - only tickets created after this rule went live, and never one somebody already answered
async function dedupe(now: number) {
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'lock:dedupe', p_secs: 280 }); if (!go) return 0;
  const st0 = await getState('dedupe'); if (!st0.since) { await setState('dedupe', { since: new Date(now).toISOString() }); return 0; }
  const from = new Date(Math.max(Date.parse(st0.since), now - 6 * 3600000)).toISOString();
  const { data: fresh } = await db.from('events').select('t,ts,d').eq('type', 'ticket.create').gte('ts', from).order('ts', { ascending: false }).limit(60);   // (24b) the newest 60, looked at oldest first: a new ticket never waits behind 60 older ones
  let merged = 0;
  for (const n of ((fresh || []) as any[]).reverse()) {
    const no = n.t, member = String(n.d?.member || ''); if (!member || n.d?.source === 'callcenter' || await mergedInto(no)) continue;   // Info Desk tickets are linked, never merged
    const { count: acted } = await db.from('events').select('id', { count: 'exact', head: true }).eq('t', no).in('type', ['msg.out', 'portal.queued']);
    if (acted) continue;
    const { data: olds } = await db.from('events').select('t,ts,d').eq('type', 'ticket.create').eq('d->>member', member).lt('ts', n.ts).gte('ts', new Date(Date.parse(n.ts) - 3 * DAY).toISOString()).neq('t', no).order('ts', { ascending: false }).limit(10);
    if (!olds || !olds.length) continue;
    const mine = await ticketFiles(no); if (!mine.length) continue;
    if ((await waRepliesAt(no)).length) continue;   // (23b) answered with "Reply on WhatsApp": somebody answered it, like an email
    const myPortal = await portalOf(no);
    for (const o of olds as any[]) {
      if (o.d?.source === 'callcenter') continue;
      const target = await finalTicket(o.t); if (target === no) continue;
      if (myPortal && await portalOf(target)) continue;   // two portal requests: each keeps its own ticket (suggestion only)
      const file = await sameFile(mine, await ticketFiles(target)); if (!file) continue;
      const why = `same member card ${member} and the identical file "${file}"`;
      const reopen = await mergeReopens(no, target);   // (23b) an unanswered request never disappears inside an answered, closed or pending ticket
      await insertEv('Duplicate check', 'merge', no, { into: target, auto: true, why, ...(reopen ? { reopen: true } : {}) });
      if (reopen) await insertEv('System (duplicate check)', 'update', target, { status: 'Open' });   // the server's own status reads (auto-close, Info Desk) see it too
      await insertEv('Duplicate check', 'note', target, { auto: true, html: `<b>${no} was merged into this ticket automatically</b>: ${why.replace(/</g, '&lt;')}. Its messages${myPortal ? ' and portal request #' + myPortal : ''} show here with their original dates; nothing was deleted.${reopen ? ' The request in it was not answered yet, so this ticket is open again.' : ''}` });
      await log({ direction: 'system', action: 'auto_merge', ticket: target, detail: { from: no, into: target, why, portal: myPortal || null, reopen } });
      merged++; break;
    }
  }
  return merged;
}

// ---- papers that come in a NEW request (27 Dec 2026) ----
// the replies that closed a request for papers: all of a member (card), or of these requests
async function closedForPapers(by: { member?: string; requests?: string[]; days?: number }): Promise<any[]> {
  let x = db.from('portal_outbox').select('id,ticket,request_id,sent_at,job').eq('status', 'sent').eq('job->>close', 'true').gte('sent_at', new Date(Date.now() - (by.days || 90) * DAY).toISOString());
  if (by.member != null) x = x.eq('job->>member', by.member); if (by.requests) x = x.in('request_id', by.requests);
  const { data, error } = await x.order('sent_at', { ascending: false }).limit(500); if (error) throw new Error('closed for papers: ' + error.message); return data || [];
}
// is this ticket still waiting for the client? (its latest status is Pending, with a reason that waits for the client)
async function waitsForClient(no: string): Promise<boolean> {
  if (await ticketStatusOf(no) !== 'Pending') return false;
  const skip = await splitSkip([no]);
  const { data } = await db.from('events').select('id,d').eq('t', no).eq('type', 'update').not('d->>pendingReason', 'is', null).order('ts', { ascending: false }).limit(1 + skip.size);
  const e = ((data || []) as any[]).find((r) => !skip.has(r.id)); return !!e && WAIT_CLIENT.includes(String(e.d.pendingReason));
}
// the member's card on the ticket now (an agent may have corrected it)
async function cardOnTicket(no: string): Promise<string> {
  const skip = await splitSkip([no]);
  const { data } = await db.from('events').select('id,d').eq('t', no).in('type', ['ticket.create', 'update']).not('d->>member', 'is', null).order('ts', { ascending: false }).limit(1 + skip.size);
  return String((((data || []) as any[]).find((r) => !skip.has(r.id)) || { d: {} }).d.member || '').trim();
}
// a ticket that answers another request which is still open there takes no second one
async function openRequestOf(no: string): Promise<boolean> {
  const { data, error } = await db.from('portal_links').select('status_code').in('ticket', [no, ...await mergedFromAll(no)]).is('replaced_by', null).limit(200); if (error) throw new Error(error.message);
  return ((data || []) as any[]).some((l) => !FINAL.has(+l.status_code));   // also the requests of tickets merged into it
}
// exactly the same card number and exactly ONE ticket waiting: the request joins it. Two waiting = a person decides. Never by name or mobile (CHR-003700)
async function joinWaiting(q: Req, hash: string, attFn: AttFn): Promise<{ joined?: 'updated' | 'skipped'; several?: string[] }> {
  const card = String(q.individual_number || '').trim(), id = String(q.request_id); if (!/^\d{5,12}$/.test(card)) return {};
  const made = Date.parse(q.creation_date || ''), W = new Map<string, any>();
  for (const r of await closedForPapers({ member: card })) {
    if (String(r.request_id) === id || made < Date.parse(r.sent_at) - 36 * 3600000) continue;   // an older request is not the answer (the portal shows some dates without a time)
    const no = await finalTicket(r.ticket); if (!W.has(no) && await cardOnTicket(no) === card && await waitsForClient(no) && !(await openRequestOf(no))) W.set(no, r);
  }
  if (W.size > 1) return { several: [...W.keys()] }; if (!W.size) return {};
  const [no, r] = [...W][0], old = String(r.request_id);
  // the closed request(s) of the ticket name the one that comes after them: one request per ticket is being answered (unique index), also when two come at once
  // only requests that are decided there are marked, so a request that joined a moment ago stays the live one and the second insert is refused
  const { data: ol, error: oe } = await db.from('portal_links').select('replaced_by').eq('request_id', old).maybeSingle(); if (oe) throw new Error(oe.message);
  const nx = ol?.replaced_by && ol.replaced_by !== id ? (await db.from('portal_links').select('status_code,replaced_by').eq('request_id', ol.replaced_by).maybeSingle()).data : null;
  if (nx && !nx.replaced_by && !FINAL.has(+nx.status_code)) throw new Error('request #' + ol.replaced_by + ' joined this ticket at the same moment - read again');
  const mark = async (by: string) => { for (const q2 of [db.from('portal_links').update({ replaced_by: by }).eq('request_id', old), db.from('portal_links').update({ replaced_by: by }).eq('ticket', no).neq('request_id', id).is('replaced_by', null).in('status_code', [...FINAL])]) { const { error: ue } = await q2; if (ue) throw new Error(ue.message); } };
  await mark(id);
  const { error } = await db.from('portal_links').insert({ request_id: id, ticket: no, last_hash: '', status_code: q.status_code, status_name: statusName(q), portal_updated_at: q.last_update || null, timeline_ids: (q.timeline || []).map((x) => String(x.id)) });
  if (error) {
    const { data: mine } = await db.from('portal_links').select('request_id').eq('request_id', id).maybeSingle(); if (mine) return { joined: 'skipped' };
    const { data: live } = await db.from('portal_links').select('request_id').eq('ticket', no).is('replaced_by', null).maybeSingle(); if (live) await mark(String(live.request_id));   // the other one was first: the closed request names that one
    throw new Error('not joined, tried again: ' + error.message); }
  await finishJoin(q, hash, attFn, no, old, r.sent_at); return { joined: 'updated' };
}
// what a joined request writes on the ticket. Can run again after a failure: what is written already is not written twice.
// What it marks as seen is what the first message really holds; anything newer is left for the normal comparison (again = true)
async function finishJoin(q: Req, hash: string, attFn: AttFn, no: string, old: string, sentAt: string, again = false) {
  const id = String(q.request_id);
  try {
    const { data: had, error: he } = await db.from('events').select('type,d').in('t', [no, ...await mergedFromAll(no)]).in('type', ['portal.link', 'msg.in', 'note']).order('ts', { ascending: false }).limit(1000); if (he) throw new Error(he.message);
    const H = (had || []) as any[], done = (type: string, f: (d: any) => boolean) => H.some((e) => e.type === type && f(e.d || {}));
    const { data: hd } = await db.rpc('portal_holder_day', { p_holder: q.policy_holder || q.policy_holder_name || '', p_member: String(q.individual_number || '').trim() });
    const p = portalInfo(q, hd), key = `portal:${id}:init`;
    let atts: any[] = (H.find((e) => e.type === 'msg.in' && e.d?.key === key)?.d.atts) || [];
    if (!done('msg.in', (d) => d.key === key)) {
      atts = await attFn(no, q.attachments || []);   // the files first: when they fail nothing is said yet
      if (!done('portal.link', (d) => String(d.requestId) === id)) await insertEv('Portal sync', 'portal.link', no, { requestId: id, portal: p, auto: true, replaces: old, why: 'the papers for request #' + old + ' (same card number, this ticket was waiting for them)' });
      await insertEv('Portal sync', 'msg.in', no, { key, portal: true, channel: p.channel, fromName: q.individual_name || p.broker || '', fromEmail: p.brokerMail, to: '', cc: (q.cc || []).join('; '), date: Date.parse(q.creation_date || '') > Date.parse(sentAt) ? q.creation_date : new Date().toISOString(), subject: `Chronic Attach #${id}`, text: requestText(q, p), atts });   // a date without a time would look older than our own reply
    }
    if (!done('note', (d) => d.joined === id)) {
      await insertEv('System (portal sync)', 'update', no, { status: 'Open' });   // the server's own status reads see it too; the client's message is what opened it
      await insertEv('Portal sync', 'note', no, { auto: true, joined: id, html: `<b>New portal request #${id} joined this ticket</b>: the same card number, and this ticket was waiting for papers after request #${old} was closed on the portal. Check that the files are the ones we asked for. The decision now goes to #${id}.` });
    }
    const { error } = await db.from('portal_links').update({ last_hash: again ? 'joined' : hash, att_ids: atts.filter((a) => a.portalId).map((a) => (a.failed && !a.path ? '!' : '') + a.portalId), synced_at: new Date().toISOString() }).eq('request_id', id); if (error) throw new Error(error.message);
    await log({ direction: 'in', action: 'papers_joined', request_id: id, ticket: no, detail: { after: old, files: (q.attachments || []).length } });
  } catch (e) { await log({ direction: 'in', action: 'papers_joined', request_id: id, ticket: no, ok: false, error: errMsg(e) }); throw e; }
}
async function createTicket(c: Cfg, q: Req, hash: string, attFn: AttFn): Promise<'created' | 'skipped'> {
  const id = String(q.request_id);
  // a request that is already decided in the portal and was never in the helpdesk is not imported (history before go-live)
  if (FINAL.has(+q.status_code)) { await log({ direction: 'in', action: 'skip_final', request_id: id, detail: { status: statusName(q) } }); return 'skipped'; }
  const wait = await joinWaiting(q, hash, attFn); if (wait.joined) return wait.joined as any;   // a failed read throws: read again in the next cycle, never a second ticket by mistake
  const linked = await linkToEmailTicket(q, hash).catch((e) => { console.warn('link check', errMsg(e)); return null; });
  if (linked) return linked as any;
  const { data: hd } = await db.rpc('portal_holder_day', { p_holder: q.policy_holder || q.policy_holder_name || '', p_member: q.individual_number || '' });
  const { data: nt, error: e1 } = await db.rpc('portal_next_ticket');
  if (e1 || !nt) throw new Error('ticket number: ' + (e1?.message || 'none'));
  const no = (nt as any).no as string, seq = (nt as any).seq as number;
  // claim the request first: the primary key makes a second run (or a second server) stop here - no duplicate ticket
  const { error: e2 } = await db.from('portal_links').insert({ request_id: id, ticket: no, last_hash: '', status_code: q.status_code, status_name: statusName(q), portal_updated_at: q.last_update || null });
  if (e2) { if (/duplicate|unique/i.test(e2.message)) return 'skipped'; throw new Error(e2.message); }
  try {
    const p = portalInfo(q, hd);
    const atts = await attFn(no, q.attachments || []);
    const created = q.creation_date || new Date().toISOString();
    const channelTag = String(p.channel || 'portal').toLowerCase().replace(/[^a-z0-9]+/g, '_');
    await insertEv('Portal sync', 'ticket.create', no, {
      no, seq, source: 'portal', subject: `Chronic Attach #${id} - ${q.individual_name || q.individual_number || ''}`.trim(),
      requester: { name: p.broker || q.individual_name || '', email: p.brokerMail, phone: p.mobile }, member: q.individual_number || '', memberName: q.individual_name || '',
      lang: 'AR', status: q.status_code === 9 ? 'Open' : 'Open', priority: 'Medium', type: /renew/i.test(q.request_type || '') ? 'Renewal' : 'New chronic request',
      group: c.group || 'Chronic review', agent: '', tags: ['portal', 'chronic_portal', channelTag], ruleNames: [], createdAt: created, requestId: '', portal: p, mobile: p.mobile,
    });
    await insertEv('Portal sync', 'msg.in', no, {
      key: `portal:${id}:init`, initial: true, portal: true, channel: p.channel, fromName: q.individual_name || p.broker || '', fromEmail: p.brokerMail, to: '', cc: (q.cc || []).join('; '),
      date: created, subject: `Chronic Attach #${id}`, text: requestText(q, p), atts,
    });
    await db.from('portal_links').update({ last_hash: hash, att_ids: attMarks([], q.attachments || []), timeline_ids: (q.timeline || []).map((x) => String(x.id)), synced_at: new Date().toISOString() }).eq('request_id', id);
    if (wait.several) await insertEv('Portal sync', 'note', no, { auto: true, html: `<b>This may be the answer to one of ${wait.several.length} tickets that wait for papers of the same card</b>: ${wait.several.join(', ')}. More than one is waiting, so nothing was joined by itself. If it belongs to one of them, use <b>Merge</b>.` });
    await log({ direction: 'in', action: 'create_ticket', request_id: id, ticket: no, new_status: statusName(q), detail: { attachments: atts.length, startDay: p.startDay, policyHolder: p.policyHolder } });
    return 'created';
  } catch (e) {
    // leave the link with an empty hash: the next run completes the ticket (files / first message) instead of creating another one
    await log({ direction: 'in', action: 'create_ticket', request_id: id, ticket: no, ok: false, error: errMsg(e) });
    throw e;
  }
}

async function updateTicket(c: Cfg, q: Req, link: any, hash: string, attFn: AttFn): Promise<'updated' | 'same'> {
  const id = String(q.request_id), no = await finalTicket(link.ticket as string);   // merged: updates go to the ticket it was merged into
  const { data: created } = await db.from('events').select('id').eq('type', 'ticket.create').eq('t', link.ticket).maybeSingle();
  if (!created) { await db.from('portal_links').delete().eq('request_id', id); return await createTicket(c, q, hash, attFn) as any; }   // half-made earlier: start again
  let joinedNow = false;
  if (link.last_hash === '') {   // joined a waiting ticket and stopped half way: finished here, never treated as a small change
    const { data: named, error: pe } = await db.from('portal_links').select('request_id,ticket').eq('replaced_by', id).limit(50); if (pe) throw new Error(pe.message);
    const jobs = named && named.length ? await closedForPapers({ requests: named.map((x: any) => String(x.request_id)) }) : [], prev: string[] = [];   // only the requests of THIS ticket: a join that never happened leaves a name behind
    for (const x of (named || []) as any[]) { const on = [x.ticket, ...jobs.filter((j) => String(j.request_id) === String(x.request_id)).map((j) => j.ticket)]; for (const n of new Set(on)) if (await finalTicket(n) === no) { prev.push(String(x.request_id)); break; } }
    if (prev.length) {
      if (Date.now() - Date.parse(link.created_at) < 3 * 60000) throw new Error('request ' + id + ' is still joining its ticket - read again in a moment');
      const was = jobs.find((j) => prev.includes(String(j.request_id))); await finishJoin(q, hash, attFn, no, String(was?.request_id || prev[0]), was?.sent_at || link.created_at, true);
      const { data: now, error: ne } = await db.from('portal_links').select('*').eq('request_id', id).single(); if (ne) throw new Error(ne.message); link = now; joinedNow = true;   // then what came since the first try
    }
  }
  const knownAtt = new Set<string>(link.att_ids || []), knownTl = new Set<string>(link.timeline_ids || []);
  if (lateFiles(link.att_ids, q.attachments || []).length) await addLateFiles(q, { ...link, ticket: no });
  const newAtts = (q.attachments || []).filter((a) => !knownAtt.has(String(a.id)) && !knownAtt.has('!' + String(a.id)) && !/sarwa/i.test(String(a.source || '')));   // one that failed before is shown once; it comes in through addLateFiles
  const newTl = (q.timeline || []).filter((x) => !knownTl.has(String(x.id)) && !isOurs(x));
  const fromReq = newTl.filter((x) => isRequester(q, x)), staff = newTl.filter((x) => !isRequester(q, x));
  const oldCode = +link.status_code, newCode = +q.status_code;
  const p = portalInfo(q, null);
  let changed = joinedNow;
  // a) the requester answered: new documents, a WhatsApp / email answer, or the request reopened -> reopens the ticket (customer_response)
  if (newAtts.length || fromReq.length || (newCode === 9 && oldCode !== 9)) {
    const atts = await attFn(no, newAtts);
    const text = fromReq.map((x) => [x.comment, x.extra_comment].filter(Boolean).join('\n')).filter(Boolean).join('\n\n')
      || (newAtts.length ? `New document(s) added on the portal: ${newAtts.map((a) => a.file_name || a.id).join(', ')}` : 'The request was reopened on the portal.');
    const at = [...fromReq.map((x) => x.at || ''), ...newAtts.map((a) => a.uploaded_at || ''), q.last_update || ''].filter(Boolean).sort().pop() || new Date().toISOString();
    await insertEv('Portal sync', 'msg.in', no, { key: `portal:${id}:${hash.slice(0, 16)}`, portal: true, channel: p.channel, fromName: q.individual_name || p.broker || '', fromEmail: p.brokerMail, to: '', cc: (q.cc || []).join('; '), date: at, subject: `Chronic Attach #${id} - answer`, text, atts });
    await log({ direction: 'in', action: 'customer_response', request_id: id, ticket: no, old_status: PORTAL_STATUS[oldCode], new_status: statusName(q), detail: { files: atts.length, messages: fromReq.length } });
    changed = true;
  }
  // b) the status changed on the portal without the helpdesk (someone used Reply / changed it in the portal directly)
  if (oldCode !== newCode) {
    const who = staff.map((x) => x.by).filter(Boolean)[0] || '';
    const direct = newCode !== 9 && staff.length > 0;
    await insertEv('Portal sync', 'portal.update', no, { requestId: id, statusCode: newCode, statusName: statusName(q), from: PORTAL_STATUS[oldCode] || String(oldCode), by: who, direct, lastUpdate: q.last_update || '', assignTo: q.assign_to || '' });
    if (direct && FINAL.has(newCode)) {
      await insertEv('Portal sync', 'note', no, { auto: true, html: `<b>Decided directly on the portal</b>${who ? ' by ' + who.replace(/</g, '&lt;') : ''}: ${statusName(q)}. The helpdesk did not send this decision. Check it, then close the ticket here (no second message is sent).` });
    }
    await log({ direction: 'in', action: direct ? 'portal_direct_change' : 'portal_status', request_id: id, ticket: no, ok: !direct, actor: who || null, old_status: PORTAL_STATUS[oldCode], new_status: statusName(q) });
    changed = true;
  } else if (staff.length) {
    await insertEv('Portal sync', 'portal.update', no, { requestId: id, statusCode: newCode, statusName: statusName(q), by: staff[0].by || '', direct: true, comment: str(staff.map((x) => x.comment || '').join(' / '), 500), lastUpdate: q.last_update || '' });
    changed = true;
  }
  await db.from('portal_links').update({ last_hash: hash, status_code: newCode, status_name: statusName(q), portal_updated_at: q.last_update || null,
    att_ids: attMarks(link.att_ids, q.attachments || []), timeline_ids: (q.timeline || []).map((x) => String(x.id)), synced_at: new Date().toISOString() }).eq('request_id', id);
  return changed ? 'updated' : 'same';
}

// The ticket status saved with a reply is applied when the portal confirms it - unless someone (or a member's answer) changed
// the ticket's status after the reply was queued: that later change wins (25 Nov 2026: CHR-000856 closed 15 s after the reply
// was queued, then set back to Pending by the confirmation). Server times (inserted_at) are compared, not PC clocks.
const STATUS_KEYS = ['status', 'pendingReason', '_pendingNote'];
// (23b) the portal showing OUR OWN reply back (its text and / or its files): not a client message – pure; tested
function ownEcho(d: any, jobs: any[]) {
  if (!d.portal && !d.mcc) return false;
  const sq = (x: unknown) => String(x || '').replace(/\s+/g, ' ').trim(); let left = sq(d.text).replace(/^New document\(s\) added on the portal:.*$/, '');
  const names = jobs.flatMap((x) => ((x || {}).attachmentNames || []).map(sq)), files = (d.atts || []) as any[]; if (files.some((a) => !names.includes(sq(a.name)))) return false;
  if (!left) return files.length > 0;
  for (const x of jobs) { const t = sq((x || {}).text); if (!t) continue; if (left.length >= 20 && t.startsWith(left)) return true; left = left.replace(t, '').trim(); }
  return !left;
}
// (23b) the newest client message that reached the ticket after this decision was queued (server time: the agent had not seen it).
// A copy of an old email saved later (more than 3 days older than the decision) is history, not a new message.
// "Try again" pressed by a person later than the message: that person decided with the message on the ticket (the automatic send again does not count).
async function newClientMsg(j: any) {
  const { data: rq } = await db.from('events').select('actor,d,inserted_at').eq('t', j.ticket).eq('type', 'portal.status').eq('d->>jobId', String(j.id)).eq('d->>status', 'requeued').gt('inserted_at', j.created_at).order('inserted_at', { ascending: false }).limit(20);
  const again = ((rq || []) as any[]).find((e) => !e.d.auto && e.actor !== 'Portal token'), since = again ? again.inserted_at : j.created_at;
  const { data } = await db.from('events').select('id,ts,d,inserted_at').eq('t', j.ticket).eq('type', 'msg.in').gt('inserted_at', since).order('inserted_at', { ascending: false }).limit(50);
  let L = ((data || []) as any[]).filter((e) => e.d && !e.d.initial && clientMsg(e.d) && !(Date.parse(e.d.date || '') < Date.parse(j.created_at) - 3 * DAY));
  if (L.some((e) => e.d.portal || e.d.mcc)) { const { data: js } = await db.from('portal_outbox').select('job').eq('request_id', j.request_id).order('created_at', { ascending: false }).limit(10); const jobs = [j.job || {}, ...((js || []) as any[]).map((x) => x.job || {})]; L = L.filter((e) => !ownEcho(e.d, jobs)); }
  if (L.some((e) => e.d.wa)) { const at = await waRepliesAt(j.ticket); L = L.filter((e) => !(e.d.wa && at.some((x) => x > Date.parse(e.inserted_at)))); }   // a WhatsApp already answered on WhatsApp; an email still waits
  return L[0] || null;
}
// (23b) when agents answered from this ticket with "Reply on WhatsApp" (server times). Failed, cancelled or never confirmed = not an answer
async function waRepliesAt(no: string): Promise<number[]> {
  const { data: rs } = await db.from('events').select('id,d,inserted_at').eq('t', no).eq('type', 'msg.sms').eq('d->>waReply', 'true').order('inserted_at', { ascending: false }).limit(50); if (!rs || !rs.length) return [];
  const { data: st } = await db.from('events').select('d').eq('t', no).eq('type', 'msg.sms.state').order('inserted_at', { ascending: false }).limit(500); if (!st) return [];
  return (rs as any[]).filter((r) => !/fail|cancel|not confirmed/i.test(String(((st as any[]).find((s) => s.d.ref === r.id) || r).d.state || ''))).map((r) => Date.parse(r.inserted_at));
}
async function ticketUpdateNow(j: any, tu: Record<string, unknown>) {
  if (!tu || tu.status == null || !j.created_at) return tu;
  const { data } = await db.from('events').select('actor,d,inserted_at').eq('t', j.ticket).eq('type', 'update').gt('inserted_at', j.created_at).order('inserted_at', { ascending: false }).limit(50);
  const later = ((data || []) as any[]).find((e) => e.d && e.d.status != null);
  const rest: Record<string, unknown> = {}; for (const [k, v] of Object.entries(tu)) if (!STATUS_KEYS.includes(k)) rest[k] = v;
  // (23b) the client wrote after the decision was queued and nobody set a status since: the decision is confirmed, but the ticket stays open
  const msg = String(tu.status) === 'Open' ? null : await newClientMsg(j);
  if (msg && !(later && Date.parse(later.inserted_at) >= Date.parse(msg.inserted_at))) {
    const { data: outs } = await db.from('events').select('type,d').eq('t', j.ticket).in('type', ['msg.out', 'portal.queued']).gt('inserted_at', msg.inserted_at).limit(50);
    const answered = ((outs || []) as any[]).some(({ type, d }) => type === 'portal.queued' ? (d || {}).jobId !== j.id : d && !d.auto && !d.forward && !d.newEmail && (!d.outlook || Date.parse(d.date) > Date.parse(msg.d.date || msg.ts)));
    const open = !answered && !(await mergedInto(j.ticket));   // answered meanwhile: that answer decides the status
    await insertEv('Portal sync', 'note', j.ticket, { auto: true, html: `Reply confirmed by the portal. The client wrote after the reply was queued, so the status chosen with it (${String(tu.status).replace(/</g, '&lt;')}) was not applied${open ? ' and the ticket stays <b>Open</b> – read the new message' : ''}.` });
    if (open) {
      const { data: tv } = await db.from('events').select('d').eq('t', j.ticket).in('type', ['ticket.create', 'update']).not('d->tags', 'is', null).order('ts', { ascending: false }).limit(1);
      const tags = (((tv && tv[0] && (tv[0] as any).d.tags) || []) as string[]).filter((x) => x !== 'customer_response');
      await insertEv('System (portal sync)', 'update', j.ticket, { status: 'Open', _custResp: { at: msg.ts, from: String(tu.status), reason: 'written while our reply was on its way to the portal' }, tags: [...tags, 'customer_response'] });
    }
    await log({ direction: 'out', action: 'status_kept', request_id: String(j.request_id), ticket: j.ticket, detail: { job: j.id, kept: open ? 'Open' : 'as it was', skipped: tu.status, by: 'a client message' } });
    return rest;
  }
  if (!later || String(later.d.status) === String(tu.status)) return tu;
  await insertEv('Portal sync', 'note', j.ticket, { auto: true, html: `Reply confirmed by the portal. The ticket stays <b>${String(later.d.status).replace(/</g, '&lt;')}</b> – ${String(later.actor || 'someone').replace(/</g, '&lt;')} set it after the reply was queued, so the status chosen with the reply (${String(tu.status).replace(/</g, '&lt;')}) was not applied.` });
  await log({ direction: 'out', action: 'status_kept', request_id: String(j.request_id), ticket: j.ticket, detail: { job: j.id, kept: later.d.status, skipped: tu.status, by: later.actor || null } });
  return rest;
}
// (27 Dec 2026) what happened to the FILES of a confirmed reply: the bridge looks in "Sarwa Attachments" of the request after the Save.
// Before, a reply counted as sent when its text was seen - 10 replies had only some of their files on the portal and nobody knew. Pure (tested)
function sentFiles(job: any, res: any) {
  const names: string[] = job?.attachmentNames || []; if (!names.length) return null;
  const f = res?.files; if (!f || !f.checked) return { checked: false, expected: names.length, error: str(f?.error || (res?.via === 'browser' ? '' : 'not checked on this connection'), 200) };
  return { checked: true, expected: names.length, missing: ((f.missing || []) as unknown[]).map((x) => str(x, 200)).slice(0, 60) };
}
async function filesNotThere(j: any, res: any) {
  const f: any = sentFiles(j.job || {}, res); if (!f || !f.checked || !f.missing.length) return;
  const L = f.missing.map((x: string) => x.replace(/</g, '&lt;')).join(', ');
  await insertEv('Portal sync', 'note', j.ticket, { auto: true, html: `<b>⚠ Reply posted, but ${f.missing.length} of ${f.expected} file(s) did not reach portal request ${j.request_id}</b>: ${L}. The text was sent once and is not sent again. Open the reply and press <b>Send the missing file(s)</b>.` });
  await log({ direction: 'out', action: 'reply_files_missing', request_id: String(j.request_id), ticket: j.ticket, ok: false, error: `${f.missing.length} of ${f.expected} file(s) of a reply are not on the portal`, detail: { job: j.id } });
  await alertAdmin(j, '', '', `<p>The reply on <b>${j.ticket}</b> is on portal request ${j.request_id}, but ${f.missing.length} of ${f.expected} file(s) did not arrive there.</p><p>Open the ticket: the reply has a button that sends only the missing files. The text is not sent again.</p>`).catch(() => {});
}
// apply a successful decision result (from the ORDS HTTP response, or from the bridge PC's browser result)
const papersOf = (job: any, at: string) => (job?.close === true ? { papers: { at, by: job.agent || '', list: (job.missing || []).slice(0, 30).map((x: unknown) => str(x, 300)) } } : {});
async function recordSent(j: any, link: any, res: any, httpCode: number | null) {
  const job = j.job || {}; const id = String(j.request_id); const by = (job.agent || 'Agent') + ' (via portal)';
  const sentAt = new Date().toISOString();
  const { error: se } = await db.from('portal_outbox').update({ status: 'sent', http_code: httpCode, result: res, error: null, sent_at: sentAt }).eq('id', j.id);
  if (se) throw new Error('not recorded: ' + se.message);   // the bridge keeps the result and reports it again
  await db.from('portal_links').update({ status_code: res.status_code ?? link?.status_code, status_name: res.status_name || link?.status_name, portal_updated_at: res.last_update || link?.portal_updated_at,
    timeline_ids: [...new Set([...(link?.timeline_ids || []), ...(res.timeline_id ? [String(res.timeline_id)] : [])])], synced_at: sentAt }).eq('request_id', id);
  await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'sent', statusCode: res.status_code ?? null, statusName: res.status_name || '', timelineId: res.timeline_id || '', delivered: res.delivered || null, sentAt, ...papersOf(job, sentAt), ...(sentFiles(job, res) ? { files: sentFiles(job, res) } : {}) });
  await filesNotThere(j, res).catch((e) => console.warn('files note', errMsg(e)));
  if (job.ticketUpdate && Object.keys(job.ticketUpdate).length) { const tu = await ticketUpdateNow(j, job.ticketUpdate); if (Object.keys(tu).length) await insertEv(by, 'update', j.ticket, tu); }
  if (job.close === true) await insertEv('Portal sync', 'note', j.ticket, { auto: true, html: `<b>Portal request #${id} is closed until the papers come</b> (Pending – ${String(job.ticketUpdate?.pendingReason || 'waiting for the client').replace(/</g, '&lt;')}). Needed: ${((job.missing || []) as unknown[]).map((x) => str(x, 300).replace(/</g, '&lt;')).join('; ') || '-'}. ${await waitsForClient(await finalTicket(j.ticket)) ? 'This ticket stays Pending. A new request with the same card number joins it and opens it again.' : 'This ticket is not waiting (its status was changed meanwhile), so a new request opens its own ticket.'}` });
  await log({ direction: 'out', action: 'decision', request_id: id, ticket: j.ticket, http_code: httpCode, actor: job.agent || null, old_status: link?.status_name || null, new_status: res.status_name || null, detail: { job: j.id, decision: job.decision, ...(job.close === true ? { closed_for_papers: true } : {}), delivered: res.delivered || null, attempts: j.attempts, via: res.via || 'api' } });
}
// a transient failure: queue again with back-off (minutes; seconds on the mock with fastRetry)
async function recordRetry(c: Cfg, j: any, status: number | null, text: string): Promise<'retrying'> {
  const unit = (c as any).fastRetry ? 1000 : 60000;   // seconds instead of minutes when fast-retry is on (tests)
  const next = new Date(Date.now() + RETRY_MIN[Math.min(j.attempts - 1, RETRY_MIN.length - 1)] * unit).toISOString();
  await db.from('portal_outbox').update({ status: 'queued', next_try_at: next, http_code: status || null, error: text }).eq('id', j.id);
  await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'retrying', attempt: j.attempts, nextTry: next, error: str(text, 300), http: status || null });
  await log({ direction: 'out', action: 'decision', request_id: j.request_id, ticket: j.ticket, ok: false, http_code: status || null, error: text, detail: { job: j.id, attempt: j.attempts, nextTry: next } });
  return 'retrying';
}

// ---------- OUT: decisions -> portal ----------
async function pushOut(c: Cfg) {
  const out = { sent: 0, retrying: 0, failed: 0 };
  for (let round = 0; round < 5; round++) {
    const { data: jobs, error } = await db.rpc('portal_claim_outbox', { n: 10 });
    if (error) throw new Error(error.message);
    if (!jobs || !jobs.length) break;
    for (const j of jobs as any[]) { const r = await pushOne(c, j); (out as any)[r]++; }
  }
  return out;
}

async function pushOne(c: Cfg, j: any): Promise<'sent' | 'retrying' | 'failed'> {
  const job = j.job || {}; const id = String(j.request_id); const by = (job.agent || 'Agent') + ' (via portal)';
  const { data: link } = await db.from('portal_links').select('*').eq('request_id', id).maybeSingle();
  let r: Response | null = null, problem = '';
  try {
    const files = []; let total = 0;
    for (let i = 0; i < (job.attachments || []).length; i++) {
      const path = job.attachments[i]; const { data, error } = await db.storage.from(BUCKET).download(path);
      if (error || !data) throw new Error('attachment not found: ' + path);
      const bytes = new Uint8Array(await data.arrayBuffer()); total += bytes.length;
      if (total > MAX_POST_ATT) throw new HttpErr(413, 'attachments over 15 MB together - send fewer files');
      const name = (job.attachmentNames || [])[i] || path.split('/').pop();
      files.push({ file_name: name, mime_type: mimeOf(name, data.type), content_base64: b64(bytes) });
    }
    const map = DECISION_MAP[job.decision] || DECISION_MAP.Message;
    const body = {
      decision: map.code, status_code: jobStatus(job) ?? map.portalStatus, message: str(job.text, 8000), message_html: str(job.html, 60000), reason: str(job.reason, 500), missing_documents: (job.missing || []).slice(0, 30),
      agent_name: str(job.agent, 200), agent_email: str(job.agentEmail, 200), ticket: j.ticket, base_last_update: link?.portal_updated_at || null, source: 'sarwa-chronic', attachments: files,
    };
    r = await api(c, 'POST', `/requests/${encodeURIComponent(id)}/decision`, body, { 'Idempotency-Key': j.id });
  } catch (e) { problem = errMsg(e); if (e instanceof HttpErr && e.status === 413) return await fail(j, 'dead', 413, problem); }

  if (r && r.ok) { const res = await r.json().catch(() => ({})); await recordSent(j, link, res, r.status); return 'sent'; }
  const status = r ? r.status : 0;
  const text = r ? (await r.text().catch(() => '')).slice(0, 400) : problem;
  if (status === 409) return await fail(j, 'conflict', 409, 'The request changed on the portal after this ticket was last updated - refresh, check, then send again. ' + text);
  const transient = !r || status === 401 || status === 408 || status === 425 || status === 429 || status >= 500;
  if (transient && j.attempts < MAX_ATTEMPTS) return await recordRetry(c, j, status, text);
  return await fail(j, transient ? 'dead' : 'error', status || null, text || ('HTTP ' + status));
}

// a job that will not go through by itself: the ticket shows it (Sync failed queue) and the admin gets an email
async function fail(j: any, status: 'conflict' | 'error' | 'dead', http: number | null, error: string): Promise<'failed'> {
  await db.from('portal_outbox').update({ status, http_code: http, error }).eq('id', j.id);
  await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status, http, error: str(error, 500), attempts: j.attempts });
  await log({ direction: 'out', action: 'decision', request_id: j.request_id, ticket: j.ticket, ok: false, http_code: http, error, detail: { job: j.id, final: status, attempts: j.attempts } });
  if (status !== 'conflict') await alertAdmin(j, status, error).catch(() => {});
  return 'failed';
}
// ---------- health: kinds of errors (26 Nov 2026 - see the error before the team does) ----------
// one "kind" = the action + the error text with numbers / ids taken out, so the same failure on 10 tickets counts as one kind
const errorKind = (action: string, error: string) => (action + ': ' + String(error || ''))
  .replace(/pd_[a-z0-9]+|out_[a-z0-9_]+|CHR-\d+|MCC-\d{4}-\d+/gi, '#').replace(/\d+/g, '#').replace(/["'\s]+/g, ' ').trim().slice(0, 110);
async function errorKinds(now: number, recentMs: number) {
  // (24b) all of them, in pages (rows without an error text are not errors): a cut list hid new errors and called old ones new
  const data = await allPages(() => db.from('portal_sync_log').select('id,at,action,error,ticket').eq('ok', false).gte('at', new Date(now - 8 * DAY).toISOString()).neq('action', 'new_error_kind').not('error', 'is', null).order('id'));
  const recent = new Map<string, { kind: string; n: number; tickets: string[]; sample: string; last: string }>(), before = new Set<string>();
  for (const r of data) {
    if (!r.error || /^rule:/.test(r.action)) continue; const k = errorKind(r.action, r.error);   // rule results are not errors
    if (now - Date.parse(r.at) <= recentMs) { const x = recent.get(k) || { kind: k, n: 0, tickets: [], sample: r.error || r.action, last: r.at }; x.n++; if (r.ticket && !x.tickets.includes(r.ticket)) x.tickets.push(r.ticket); if (r.at > x.last) x.last = r.at; recent.set(k, x); }
    else if (now - Date.parse(r.at) <= recentMs + 7 * DAY) before.add(k);
  }
  return [...recent.values()].map((x) => ({ ...x, fresh: !before.has(x.kind) })).sort((a, b) => b.n - a.n);
}
// the Outlook PC's health as the mail bridge loop reports it (bridge action mail_health); older than 3 min = not reporting
// 8 Dec 2026: + the mode the admin chose for the mail link (mail_mode) and the emails the antivirus of that PC held back (7 days)
const mailMode = (m: Record<string, any>) => ({ intake: m.intake === 'web' ? 'web' : 'outlook', send: m.send === 'web' ? 'web' : 'outlook', by: m.by || '', at: m.at || '' });
async function mailHealth() {
  const m = await getState('mail_health'), mode = mailMode(await getState('mail_mode')); const b = await getState('mail_blocked'); const wk = Date.now() - 7 * 86400000;
  const blocked = (Array.isArray(b.list) ? b.list : []).filter((x: any) => Date.parse(x.at) > wk);
  if (!m.at) return mode.intake === 'web' || blocked.length ? { state: 'unknown', stale: true, ageMin: 0, mode, blocked } : null;
  const age = (Date.now() - Date.parse(m.at)) / 60000; return { ...m, stale: age > 3, ageMin: Math.round(age), mode, blocked };
}
// (26 Dec 2026) how emails joined tickets, and a loud line when somebody who was not on a ticket got in
async function mailJoinHealth(now: number) {
  const { data, error } = await db.rpc('mail_join_report', { p_since: new Date(now - DAY).toISOString() }); if (error) throw new Error(error.message);
  const r = (data || {}) as any, e = (s: unknown) => String(s ?? '').replace(/</g, '&lt;'), l = (a: any) => (Array.isArray(a) ? a : []) as string[];
  const by = Object.entries(r.joined || {}).map(([k, n]) => `${n} by ${e(k)}`).join(', '), bad = l(r.strangers), wait = l(r.waiting);
  return `<p>Emails added to tickets: ${by || 'none'} · ${+r.apart || 0} kept apart as a new ticket with a note`
    + (wait.length ? ` · <b>${wait.length} ticket(s) with a new person to confirm</b>: ${wait.slice(0, 10).map(e).join(', ')}` : '')
    + (bad.length ? ` · <b style="color:#b00020">⚠ an email of somebody who was not on the ticket was added to ${bad.slice(0, 20).map(e).join(', ')} – check before any reply</b>` : '')
    + (+r.failed ? ` · <b>${+r.failed} email(s) saved without the sender check</b>` : '') + '</p>';
}
async function healthHtml(now: number) {
  let kErr = ''; const kinds = await errorKinds(now, DAY).catch((e) => { kErr = errMsg(e); return [] as Awaited<ReturnType<typeof errorKinds>>; }); const esc2 = (s: unknown) => String(s ?? '').replace(/</g, '&lt;');
  // the same text sent twice to one portal request within 30 minutes (e.g. Message, then Approved with the same letter)
  const { data: ps } = await db.from('portal_outbox').select('ticket,request_id,job,created_at').eq('status', 'sent').gte('created_at', new Date(now - DAY - 1800000).toISOString()).order('created_at');
  const twice: string[] = []; const seen = new Map<string, number>();
  for (const r of (ps || []) as any[]) { const tx = String(r.job?.text || '').trim().split('\n').slice(0, r.job?.linkFiles?.length ? -2 : undefined).join('\n').trim(); if (!tx) continue;   // (30h) without its link line: every link is different
    const key = r.request_id + '|' + tx; const at = Date.parse(r.created_at); const prev = seen.get(key); if (prev && at - prev < 1800000 && at > now - DAY) twice.push(`${r.ticket} (${r.request_id})`); seen.set(key, at); }
  const { data: em } = await db.from('outbox').select('ticket,status,error,created_at,job').or(`and(status.eq.error,created_at.gte.${new Date(now - DAY).toISOString()}),and(status.eq.queued,created_at.lte.${new Date(now - 15 * 60000).toISOString()})`).limit(50);
  const emails = ((em || []) as any[]).filter((x) => x.status === 'error' || !x.job?.sendAt);
  const mr = await getState('mcc_reconcile'); const mh = await mailHealth(); const ih = await getState('icare_health');
  const { count: icDone } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('status', 'done').gte('done_at', new Date(now - DAY).toISOString());
  const { count: icBad } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['error', 'notfound']).gte('done_at', new Date(now - DAY).toISOString());
  // 8 Dec 2026 (b): emails a supervisor set aside (no ticket) – the app's "Set aside" on a failed import
  const { count: setAside } = await db.from('events').select('id', { count: 'exact', head: true }).eq('type', 'email.ignored').not('d->>setAsideBy', 'is', null).gte('ts', new Date(now - DAY).toISOString());
  const html = `<h3 style="margin:12px 0 4px">Health (last 24 h)</h3>`
    + (mh ? `<p>Mail PC (${esc2(mh.pc)}): <b>${mh.stale ? 'not reporting for ' + mh.ageMin + ' min' : esc2(mh.state)}</b>${mh.detail ? ' – ' + esc2(mh.detail) : ''}${mh.av ? ' · antivirus: ' + esc2(mh.av) : ''}`
      + ` · emails come in through <b>${mh.via === 'web' ? 'the mail server directly (no Outlook)' : 'Outlook'}</b>, replies go out through <b>${mh.send === 'web' ? 'the mail server directly' : 'Outlook'}</b>`
      + `${mh.mode.intake === 'web' && mh.via !== 'web' ? ' – <b>the direct link is switched on but not in use' + (mh.web ? ': ' + esc2(mh.web) : '') + '</b>' : ''}</p>`
      + (setAside ? `<p><b>${setAside} email(s) set aside by a supervisor</b> (no ticket – listed under "Emails not turned into tickets" with the name and the reason)</p>` : '')
      + (mh.blocked.length ? `<p><b>${mh.blocked.length} email(s) held back by the antivirus of the mail PC in the last 7 days</b> (no ticket was made – read them in the mailbox): ${mh.blocked.slice(0, 8).map((x: any) => esc2(cairo(new Date(x.received || x.at)))).join(', ')}</p>` : '') : '')
    + (ih.at ? `<p>i-CARE reader: <b>${now - Date.parse(ih.at) > 30 * 60000 ? 'not reporting since ' + cairo(new Date(ih.at)) : esc2(ih.state)}</b>${ih.detail && ih.state !== 'ok' ? ' – ' + esc2(ih.detail) : ''} · ${icDone || 0} member(s) read, ${icBad || 0} not found / failed · last good report ${ih.lastOk ? cairo(new Date(ih.lastOk)) : 'never'} · automatic queue every 10 min (last ${(await getState('icare_auto')).at ? cairo(new Date((await getState('icare_auto')).at)) : 'not yet'}, ${(await getState('icare_auto')).waiting ?? '?'} waiting)${icareProblem(ih, now) ? ' · <b>' + esc2(icareProblem(ih, now)) + '</b>' : ''}</p>` : '')
    + await slaModeHealth().catch((e) => '<p>SLA clock: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await portalAccountHealth().catch((e) => '<p>Portal account: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await config().then((c) => mccFilesHealth(c, now)).catch((e) => '<p>Files on Call Center replies: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await config().then((c) => papersHealth(c, now)).catch((e) => '<p>Pending on the portal: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await mailJoinHealth(now).catch((e) => '<p>Emails added to tickets: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await otpHealthLine(now).catch((e) => '<p>i-CARE verification codes: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await pspHealthLine(now).catch((e) => '<p>PSP register: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await dlvHealthLine(now).catch((e) => '<p>Chronic delivery: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await refillHealth(now).catch((e) => '<p>Automatic cycle (paper run): could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await dlvPullHealth(now).catch((e) => '<p>Approval withdrawals: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await dlvOfferHealth(now).catch((e) => '<p>Member offers: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await dlvBatchHealth(now).catch((e) => '<p>Pharmacy batches: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await appSpeedHealth(now).catch((e) => '<p>App speed: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await chronicHealth(now).catch((e) => '<p>Chronic members: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await waHealthLine(now).catch((e) => '<p>WhatsApp: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await (async () => { const on = (await cloudCfg()).on !== false; const { data: cl } = await db.from('portal_sync_log').select('ok,detail').eq('action', 'cloud_fetch').gte('at', new Date(now - DAY).toISOString()).limit(500);
      const L = (cl || []) as any[], sv = L.reduce((a, x) => a + (+x.detail?.saved || 0), 0), ac = L.reduce((a, x) => a + (+x.detail?.access || 0), 0), fl = L.reduce((a, x) => a + (+x.detail?.failed || 0), 0);
      return `<p>Files sent as Google Drive links: fetching <b>${on ? 'on' : 'off'}</b> · ${L.length} email(s) · ${sv} file(s) saved in the ticket${ac ? ` · <b>${ac} need permission</b> (the ticket asks the agent to request them)` : ''}${fl ? ` · <b>${fl} could not be fetched</b>` : ''}</p>`; })().catch((e) => '<p>Google Drive files: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await (async () => { const ar = await getState('aml_report'); const { count: mi } = await db.from('member_icare').select('member', { count: 'exact', head: true }); return `<p>AML report: ${ar.to ? 'monthly to ' + esc2(String(ar.to).split(';').length) + ' internal address(es), threshold ' + (+ar.threshold || 10) + '%' + (ar.lastMonth ? ', last sent for ' + esc2(ar.lastMonth) + ' (' + (ar.lastRows ?? '?') + ' members)' : '') : '<b>no address set yet</b> (Needs attention › AML report › Settings)'} · ${mi || 0} member(s) with an i-CARE read${ar.lastError ? ' · last error: ' + esc2(ar.lastError) : ''}</p>`; })()
    + await (async () => { const dc = { ...DOCREQ_DEFAULT, ...(await getState('docreq')) }; const { data: dr } = await db.from('events').select('d').eq('type', 'docreq').gte('ts', new Date(now - DAY).toISOString()).limit(500);
      const n = (s: string) => ((dr || []) as any[]).filter((x) => x.d?.stage === s).length;
      return `<p>Requests without documents: <b>${esc2(dc.mode === 'auto' ? 'automatic' : dc.mode === 'off' ? 'off' : 'suggest only')}</b> (wait ${+dc.graceMin} min, at most ${+dc.dailyLimit} a day) · last 24 h: ${n('merged')} merged, ${n('possible')} possible duplicate(s), ${n('suggest')} suggested, ${n('sent')} sent, ${n('skipped')} skipped</p>`; })()
    + await (async () => { const since = new Date(now - DAY).toISOString();
      const cnt = async (a: string) => (await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', a).gte('at', since)).count || 0;
      const { count: ac } = await db.from('events').select('id', { count: 'exact', head: true }).eq('type', 'update').eq('actor', 'Auto-close').gte('ts', since);
      const { count: sw } = await db.from('smo_cases').select('id', { count: 'exact', head: true }).is('joined_into', null).in('status', ['Sent to SMO', 'Waiting for SMO']);
      const { count: sr } = await db.from('smo_cases').select('id', { count: 'exact', head: true }).is('joined_into', null).eq('status', 'SMO replied');
      const sr2 = await getState('smo_report');
      return `<p>Closing: ${ac || 0} answered ticket(s) closed automatically · ${await cnt('mcc_status_only')} Call Center status-only line(s) not reopening a closed ticket (last 24 h)</p><p>SMO: ${sw || 0} case(s) waiting for SMO · ${sr || 0} replied (to act on) · monthly report ${sr2.to ? 'to ' + esc2(String(sr2.to).split(';').length) + ' internal address(es)' : '<b>no address set yet</b>'}</p><p>Manual "Send now" (last 24 h): AML report ${await cnt('aml_report_manual')} · SMO report ${await cnt('smo_report_manual')}</p>${await picHealth(now).catch((e) => '<p>Pictures: could not be read (' + esc2(errMsg(e)) + ')</p>')}`; })()
    + await replyAllHealth(now).catch((e) => '<p>Reply All check: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + await teamHealth(now).catch((e) => '<p>Team queues: could not be read (' + esc2(errMsg(e)) + ')</p>')
    + (kinds.length ? `<p>Kinds of errors (${kinds.length}):</p><ul>${kinds.slice(0, 25).map((k) => `<li>${k.fresh ? '<b style="color:#b0281c">NEW</b> ' : ''}${k.n}× ${esc2(k.kind)}${k.tickets.length ? ' – ' + k.tickets.slice(0, 6).join(', ') : ''}</li>`).join('')}</ul>` : kErr ? '<p><b>The error list could not be read</b> (' + esc2(kErr) + ')</p>' : '<p>No errors in the last 24 hours.</p>')
    + (twice.length ? `<p><b>The same text went twice to the same portal request</b> (member got it twice): ${esc2(twice.join(', '))}</p>` : '')
    + (emails.length ? `<p><b>Emails not sent</b>: ${esc2(emails.map((x) => x.ticket + ' ' + x.status + (x.error ? ' (' + String(x.error).slice(0, 80) + ')' : '')).join('; '))}</p>` : '')
    + (mr.at ? `<p>Info Desk: ${mr.portal_open ?? '?'} Call Center requests in the lists, ${mr.with_ticket ?? '?'} with a ticket, ${mr.watching ?? 0} still with the Call Center, ${(mr.missing || []).length} missing; last read ${mr.secs ?? '?'} s.</p>` : '');
  return { html, kErr, list: kinds, kinds: kinds.length, fresh: kinds.filter((k) => k.fresh).length };
}
// "already Rejected on the portal": who decided it, and whether there is anything left to do (26 Nov 2026, CHR-000898: our own
// earlier decision from the same ticket; the old text "request changed on the portal" sent the team to Try again 4 times)
async function conflictWhy(j: any, error: string): Promise<{ text: string; resolve: boolean }> {
  const m = error.match(/already (.+?) on the portal/i); if (!m) return { text: error, resolve: false };
  const now = m[1].trim(), asked = String(j.job?.decision || '');
  const norm = (s: string) => s.toLowerCase().replace(/partially approved.*/, 'partially approved').trim();
  if (norm(now) === norm(asked) && !String(j.job?.text || '').trim()) return { text: `Already ${now} on the portal – nothing to change.`, resolve: true };
  const { data } = await db.from('portal_outbox').select('ticket,job,sent_at').eq('request_id', String(j.request_id)).eq('status', 'sent').order('sent_at', { ascending: false }).limit(30);
  const ours = ((data || []) as any[]).find((r) => r.job?.decision && (r.job.close === true || !['Message', 'Pending'].includes(r.job.decision)));
  if (ours?.job.close === true) return { text: `Not posted: request ${j.request_id} was closed on the portal until the papers come (by ${ours.job.agent || 'our team'} on ${cairo(new Date(ours.sent_at))}). A closed request takes no new decision. Use "Send as message" to give the member this text, or wait for the new request: it joins this ticket.`, resolve: false };
  const who = ours ? `decided by ${ours.job.agent || 'our team'} from ${ours.ticket === j.ticket ? 'this ticket' : ours.ticket} on ${cairo(new Date(ours.sent_at))} (${ours.job.decision})` : 'decided directly on the portal (not from Sarwa Chronic)';
  if (j.job?.close === true && !ours && (+j.attempts || 0) + (+j.job?.triedBefore || 0) > 1) return { text: `Not posted again: request ${j.request_id} is already ${now} on the portal. An earlier try of this same reply may have closed it. Look at the request there: if our text is on it, press Mark as resolved and say that it is closed (the ticket then waits for the papers).`, resolve: false };
  return { text: `Not posted: request ${j.request_id} is already ${now} on the portal – ${who}. A decided request takes no new decision, so Try again cannot help. Use "Send as message" to give the member this text (the portal stays ${now}), or Mark as resolved.`, resolve: false };
}
async function alertAdmin(j: any, status: string, error: string, own = '') {
  const c = await config(), subject = `[Portal ${own ? 'files missing' : 'sync failed'}] ${j.ticket} / request ${j.request_id}`;   // two different problems: one never hides the other
  // one alert per reply: a second failure of the same reply within 6 hours is not emailed again (CHR-000917 got 2 in 25 s)
  const { data: prev } = await db.from('outbox').select('id').eq('ticket', j.ticket).eq('job->>subject', subject).gte('created_at', new Date(Date.now() - 6 * 3600000).toISOString()).limit(1);
  if (prev && prev.length) return;
  const to = c.alertTo || ((await db.from('profiles').select('email').eq('role', 'admin').eq('active', true)).data || []).map((p: any) => p.email).filter(Boolean).join('; ');
  if (!to) return;
  const outId = 'out_portal_' + Date.now().toString(36) + rand(4);
  const html = own || `<p>The decision on <b>${j.ticket}</b> (portal request ${j.request_id}) could not be posted to the portal: <b>${status}</b>.</p><p>${String(error).replace(/</g, '&lt;')}</p><p>Open the ticket > Portal panel > Try again, or the "Portal - sync failed" queue. The request is still open on the portal.</p>`;
  await db.from('outbox').insert({ id: outId, ticket: j.ticket, status: 'queued', job: { outId, ticket: j.ticket, to, cc: '', replyAll: false, subject, html, replyToMid: '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'Portal sync', queuedAt: new Date().toISOString(), internal: true } });
}

// ---------- i-CARE reader (28 Nov 2026) ----------
// icare-bridge.mjs on the Chronic PC reads i-CARE (Administrative Info + the coverage report with the limits) for the jobs the app
// queued and sends the result here; the result is written on the ticket ONCE (event icare.check, via 'bridge'), with the member's
// name and mobile like the manual check. Member data goes only into the ticket's events – never into logs or the queue.
const ICARE_ADMIN_KEYS = ['riskCarrier', 'holder', 'name', 'individual', 'mobile', 'cls', 'contract', 'contractType', 'dob', 'relation', 'gender', 'marital', 'start', 'expiry', 'uw', 'gr', 'grDate', 'baby', 'blacklistDate', 'blacklistReason'];
// ---- PSP: i-CARE check of the plans (6 Dec 2026) ----
// PSP › Plans › "🔎 i-CARE check": the reader on the Chronic PC (read-only on i-CARE, the OTP stays a human step) reads each plan's
// member once – jobs in icare_queue with ticket 'PSP', taken after the open tickets and before the night reads. The read fills ONLY
// empty plan fields (member name, policy holder, mobile): nothing the team typed is changed, every change is in psp_audit.
const PSP_ICARE = 'PSP';
const pspBlank = (v: unknown) => !String(v ?? '').trim();
// which members to read (pure; tested): 'missing' = a plan without name / holder / mobile, or never read in i-CARE; 'all' = every plan
// member; a member waiting already, or read by this check lately (7 days for 'missing', 1 day for 'all'), is not asked again
function pspIcarePick(plans: any[], read: Set<string>, open: Set<string>, recent: Map<string, number>, scope: string, now: number) {
  const by = new Map<string, boolean>();
  for (const p of plans) { const m = String(p.member || ''); if (!/^\d{6,10}$/.test(m)) continue; by.set(m, !!by.get(m) || pspBlank(p.member_name) || pspBlank(p.holder) || pspBlank(p.mobile)); }
  const out: string[] = []; let miss = 0, never = 0, waiting = 0, lately = 0; const gap = (scope === 'all' ? 1 : 7) * 864e5;
  for (const [m, isMiss] of by) {
    if (isMiss) miss++; if (!read.has(m)) never++;
    if (scope !== 'all' && !isMiss && read.has(m)) continue;
    if (open.has(m)) { waiting++; continue; } if (recent.has(m) && now - (recent.get(m) as number) < gap) { lately++; continue; }
    out.push(m);
  }
  return { members: by.size, miss, never, waiting, lately, pick: out };
}
async function pspIcareCheck(who: any, body: any) {
  if (!who || who.kind !== 'user') return { error: 'Sign in first', status: 403 };
  const one = String(body.member || '').replace(/\D/g, ''); const mgr = isSupervisor(who) || who.role === 'senior';
  if (!one && !mgr) return { error: 'The i-CARE check of all plans is for Senior / Supervisor / Admin – open one plan to read its member', status: 403 };
  if ((await getState('icare_config')).off === true) return { error: 'The i-CARE reader is switched off (Admin)', status: 409 };
  const scope = body.scope === 'all' ? 'all' : 'missing';
  const { data: plans, error } = await db.from('psp_plan').select('member,member_name,holder,mobile,status').in('status', one ? ['active', 'paused', 'stopped', 'ended'] : ['active', 'paused']);
  if (error) return { error: error.message, status: 400 };
  const L = ((plans || []) as any[]).filter((p) => !one || p.member === one); if (one && !L.length) return { error: 'No plan with this card number', status: 404 };
  const ids = [...new Set(L.map((p) => String(p.member)))]; const read = new Set<string>(), open = new Set<string>(), recent = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 300) {
    const part = ids.slice(i, i + 300);
    const { data: r } = await db.from('member_icare').select('member').in('member', part); for (const x of (r || []) as any[]) read.add(x.member);
    const { data: q } = await db.from('icare_queue').select('member,status,done_at').eq('ticket', PSP_ICARE).in('member', part).gte('requested_at', new Date(Date.now() - 8 * 864e5).toISOString());
    for (const x of (q || []) as any[]) { if (['queued', 'taken'].includes(x.status)) open.add(x.member); else if (x.status === 'done' && x.done_at) recent.set(x.member, Math.max(recent.get(x.member) || 0, Date.parse(x.done_at))); }
  }
  const P = one ? { members: 1, miss: 0, never: read.has(one) ? 0 : 1, waiting: open.has(one) ? 1 : 0, lately: 0, pick: open.has(one) ? [] : [one] } : pspIcarePick(L, read, open, recent, scope, Date.now());
  const { count: ahead } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).neq('ticket', '');
  const etaMin = Math.ceil(((ahead || 0) + P.pick.length) * 0.75);
  const res = { ok: true, scope, members: P.members, missing: P.miss, never: P.never, waiting: P.waiting, lately: P.lately, toRead: P.pick.length, ahead: ahead || 0, etaMin };
  if (body.dry === true) return res;
  if (!P.pick.length) return { ...res, queued: 0 };
  let queued = 0;
  for (let i = 0; i < P.pick.length; i += 200) {
    const { data: ins, error: e } = await db.from('icare_queue').insert(P.pick.slice(i, i + 200).map((m) => ({ ticket: PSP_ICARE, member: m, requested_by: who.name + ' · PSP i-CARE check' }))).select('id');
    if (e && !/duplicate|unique/i.test(e.message)) return { error: e.message, status: 400 }; queued += (ins || []).length;
  }
  const at = nowIso(); if (!one) await setState('psp_icare', { at, by: who.name, scope, queued, filled: { plans: 0, member_name: 0, holder: 0, mobile: 0 } });
  await log({ direction: 'system', action: 'psp_icare_check', ok: true, actor: who.name, detail: { scope: one ? 'one plan' : scope, queued } });
  return { ...res, queued, at };
}
// the read of one PSP job: kept as the member's latest read, and the plan's EMPTY fields filled
async function pspIcareResult(b: any, id: number, member: string, status: string, short: string) {
  let filled: Record<string, number> = {};
  if (status === 'done') {
    const a = b.admin || {}; const admin: Record<string, string> = {}; for (const k of ICARE_ADMIN_KEYS) admin[k] = cleanStr(a[k], 160);
    if (admin.individual !== member) return { error: 'the details belong to another member – not saved' };
    const limits = (Array.isArray(b.limits) ? b.limits : []).slice(0, 60).map((l: any) => ({ level: cleanStr(l.level, 60), desc: cleanStr(l.desc, 160), curr: cleanStr(l.curr, 6), limit: cleanNum(l.limit), used: cleanNum(l.used), balance: cleanNum(l.balance), perTransaction: !!l.perTransaction, pool: cleanStr(l.pool, 40) }));
    const cv = b.cover || {};
    await db.from('member_icare').upsert({ member, d: { admin: icareKeep(admin), limits, cover: { effective: cleanStr(cv.effective, 12), expiry: cleanStr(cv.expiry, 12) }, meds: icareMeds(b.meds), fetchedAt: cleanStr(b.fetchedAt, 30) || nowIso() }, read_at: nowIso() });
    const mob = phoneLocal(admin.mobile); const vals: Record<string, string> = { member_name: admin.name, holder: admin.holder, mobile: /^01[0125]\d{8}$/.test(mob) ? mob : '' };
    const touched = new Set<number>();
    for (const [k, v] of Object.entries(vals)) {
      if (!v) continue;   // only an empty field is filled – .or() keeps every value the team typed
      const { data: u } = await db.from('psp_plan').update({ [k]: v }).eq('member', member).neq('status', 'removed').or(`${k}.is.null,${k}.eq.`).select('id');
      if (u && u.length) { filled[k] = u.length; for (const x of u as any[]) touched.add(x.id); }
    }
    if (touched.size) {
      const st = await getState('psp_icare'); if (st.at) { const f = st.filled || {}; for (const k of Object.keys(filled)) f[k] = (f[k] || 0) + filled[k]; f.plans = (f.plans || 0) + touched.size; await setState('psp_icare', { ...st, filled: f }); }
    }
  }
  await db.from('icare_queue').update({ status, done_at: nowIso(), error: status === 'done' ? null : short }).eq('id', id);
  await log({ direction: 'system', action: 'psp_icare_read', ok: status !== 'error', error: status === 'done' ? null : status + (short ? ': ' + short : ''), detail: { filled } });   // field counts only, no member data
  return { ok: true };
}
// progress of the last check (PSP › Plans): the jobs since it started, the fields filled, members i-CARE did not find (card numbers only)
async function pspIcareStatus(who: any) {
  if (!who || who.kind !== 'user') return { error: 'Sign in first', status: 403 };
  const st = await getState('psp_icare'); const h = await getState('icare_health');
  const reader = { state: h.state || 'unknown', at: h.at || null, detail: h.state === 'ok' ? '' : cleanStr(h.detail, 160), off: (await getState('icare_config')).off === true };
  if (!st.at) return { ok: true, last: null, reader };
  const { data: q } = await db.from('icare_queue').select('member,status,error').eq('ticket', PSP_ICARE).gte('requested_at', new Date(Date.parse(st.at) - 1000).toISOString()).limit(2000);
  const n: Record<string, number> = { queued: 0, taken: 0, done: 0, notfound: 0, error: 0 }; const notFound: string[] = [], failed: string[] = [];
  for (const x of (q || []) as any[]) { n[x.status] = (n[x.status] || 0) + 1; if (x.status === 'notfound') notFound.push(x.member); if (x.status === 'error') failed.push(x.member); }
  const { count: ahead } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).neq('ticket', '').neq('ticket', PSP_ICARE);
  return { ok: true, last: { at: st.at, by: st.by, scope: st.scope, queued: st.queued, filled: st.filled || {} }, counts: n, notFound: notFound.slice(0, 200), failed: failed.slice(0, 200), ticketsAhead: ahead || 0, reader };
}
const ICARE_COVER_KEYS = ['holder', 'effective', 'expiry', 'beneficiary', 'eligibility', 'cls', 'sheet', 'annualMax', 'printed'];
const cleanStr = (v: unknown, n = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const cleanNum = (v: unknown) => v == null || v === '' || !isFinite(+v) ? null : Math.round(+v * 1000) / 1000;
// what the member's latest read keeps (member_icare): the AML report fields, plus – for the delivery cycle (14 Dec 2026) – the
// mobile i-CARE has (the member is contacted only on it or a number the team set) and the blacklisting
function icareKeep(admin: Record<string, string>) {
  const mob = phoneLocal(admin.mobile);
  return { name: admin.name, holder: admin.holder, contract: admin.contract, start: admin.start, expiry: admin.expiry,
    mobile: /^01[0125]\d{8}$/.test(mob) ? mob : '', blacklistDate: admin.blacklistDate || '', blacklistReason: admin.blacklistReason || '' };
}
// 18 Dec 2026: the medicines i-CARE's Snapshot shows approved lately (code, date, qty) – kept with the member's read so the
// delivery cycle never offers twice in the same period (null = the Snapshot was not read; pure; tested)
function icareMeds(x: unknown) {
  if (!Array.isArray(x)) return null;
  return x.slice(0, 80).map((m: any) => ({ code: cleanStr(m && m.code, 16).toUpperCase().replace(/[^A-Z0-9]/g, ''), item: cleanStr(m && m.item, 160), svc: cleanStr(m && m.svc, 40), prov: cleanStr(m && m.prov, 80),
    qty: cleanNum(m && m.qty), date: /^\d{4}-\d{2}-\d{2}$/.test(String(m && m.date)) ? String(m.date) : '', disp: cleanStr(m && m.disp, 30) })).filter((m) => m.code && m.date);
}
// ---------- 22t (23 Dec 2026): the medicines' state LIVE from i-CARE ----------
// After every read the Snapshot (70 days) is compared with the read before it and with our own pulls. Only PROOF changes a line:
//   cancelled – an approval seen before (or made by our pull) in the last 45 days is no longer in i-CARE → GlobeMed's "dispensed" becomes "ready"
//   approved  – i-CARE has an approval newer than a GlobeMed line that says "ready" → "dispensed"
// A line i-CARE never showed stays as GlobeMed says. No Snapshot (null) = no evidence = nothing changes. (pure; tested)
// (22v, 23 Dec 2026 – the user's choice "Snapshot rule only") GlobeMed says dispensed on D, but the i-CARE Snapshot read now has
// NO approval of that medicine around D: i-CARE has nothing for it (53911657: the 01/12 approvals were deleted before any read, the
// card said "dispensed" while i-CARE's medicines screen still offered both). The line is ready again; LIVE_NONE marks it.
const LIVE_DAYS = 45, LIVE_NEAR = 3, LIVE_NONE = 'not in i-CARE';
const cairoDay = () => new Date(Date.now() + cairoOffsetMs(Date.now())).toISOString().slice(0, 10);
function liveAddDays(d: string, n: number) { return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
function icareLiveDiff(gm: any[], seen: any[], now: any[] | null, have: any[], today: string) {
  if (!Array.isArray(now)) return { up: [] as any[], drop: [] as string[] };
  const minD = liveAddDays(today, -LIVE_DAYS), near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= LIVE_NEAR * 86400000;
  const inNow = (code: string, date: string) => now.some((m) => m.code === code && near(m.date, date));
  const up: any[] = [], drop: string[] = [];
  for (const g of gm) {
    const prev = have.find((h) => h.med_code === g.code), ready = /^ready/i.test(String(g.status || ''));
    let row: any = null;
    const gone = [...seen.filter((x) => x.code === g.code && x.date >= minD && x.date <= today),
      ...(prev && prev.live === 'cancelled' && prev.icare_date ? [{ code: g.code, date: prev.icare_date, prov: prev.prov, item: prev.item, why: prev.why }] : [])]
      .filter((x) => !inNow(g.code, x.date)).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
    if (gone && !ready && (!g.last || g.last <= liveAddDays(gone.date, LIVE_NEAR))) row = { live: 'cancelled', icare_date: gone.date, prov: gone.prov || '', item: gone.item || '', why: gone.why || 'read' };
    else if (!ready && g.last && g.last >= minD && g.last <= today && !now.some((m) => m.code === g.code && m.date >= liveAddDays(g.last!, -LIVE_NEAR))) row = { live: 'cancelled', icare_date: g.last, prov: LIVE_NONE, item: '', why: 'snapshot' };
    else if (ready) { const nw = now.filter((m) => m.code === g.code && m.date >= minD && (!g.last || m.date > g.last)).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
      if (nw) row = { live: 'approved', icare_date: nw.date, prov: nw.prov || '', item: nw.item || '', why: 'read' }; }
    if (row) { if (!prev || prev.live !== row.live || prev.icare_date !== row.icare_date) up.push({ med_code: g.code, ...row }); }
    else if (prev) drop.push(g.code);
  }
  for (const h of have) if (!gm.some((g) => g.code === h.med_code) && !drop.includes(h.med_code)) drop.push(h.med_code);
  return { up, drop };
}
async function icarePrevMeds(member: string) {
  const { data } = await db.from('member_icare').select('d').eq('member', member).maybeSingle();
  const m = (data as any)?.d?.meds; return Array.isArray(m) ? m : [];
}
async function icareLive(member: string, prevMeds: any[], nowMeds: any[] | null) {
  if (!Array.isArray(nowMeds) || !(await liveCfg()).on) return;
  const { data: gmRows } = await db.from('member_meds').select('med_code,med_desc,status,last_dist').eq('member', member).gte('last_dist', liveAddDays(cairoDay(), -LIVE_DAYS - 31));
  const gm = ((gmRows || []) as any[]).map((r) => ({ code: String(r.med_code || '').toUpperCase(), desc: r.med_desc || '', status: r.status || '', last: r.last_dist || '' })).filter((g) => g.code);
  if (!gm.length) return;
  // a case item is a GlobeMed line by its code (26 Dec 2026); only an item without a code by exactly the same name
  const itemIs = (i: any, g: any) => { const c = String(i.med_code || '').trim().toUpperCase(); return c ? c === g.code : String(i.medicine || '').trim().toUpperCase() === g.desc.trim().toUpperCase(); };
  // what our own pulls really approved (got, never all that was asked): the code of i-CARE's row, else of the case item
  const gotCode = (p: any, o: any) => { const has = (L: any) => (Array.isArray(L) ? L : []).find((x: any) => o.n != null && x.n === o.n), it = has(p.items);
    const c = String(o.code || has(p.rows)?.code || it?.med_code || '').trim().toUpperCase(); return c || (it && gm.find((g) => itemIs(it, g))?.code) || ''; };
  const { data: pulls } = await db.from('icare_pull').select('case_id,got,items,rows,done_at').eq('member', member).eq('status', 'done').eq('dry', false).is('alert', null).gte('done_at', new Date(Date.now() - LIVE_DAYS * 86400000).toISOString());
  const seen = [...prevMeds.map((m: any) => ({ code: String(m.code || ''), date: String(m.date || ''), prov: m.prov || '', item: m.item || '', why: 'read' })),
    ...((pulls || []) as any[]).flatMap((p) => (Array.isArray(p.got) ? p.got : []).map((o: any) => ({ code: gotCode(p, o), date: String(p.done_at || '').slice(0, 10), why: 'pull' })))].filter((x) => x.code && /^\d{4}-\d{2}-\d{2}$/.test(x.date));
  const { data: have } = await db.from('member_med_live').select('med_code,live,icare_date,prov,item,why').eq('member', member);
  const { up, drop } = icareLiveDiff(gm, seen, nowMeds, (have || []) as any[], cairoDay());
  if (!up.length && !drop.length) return;
  if (up.length) await db.from('member_med_live').upsert(up.map((r) => ({ member, ...r, at: nowIso() })), { onConflict: 'member,med_code' });
  if (drop.length) await db.from('member_med_live').delete().eq('member', member).in('med_code', drop);
  await db.rpc('member_live_apply', { p_member: member });
  // a cancelled approval on an open delivery case: the case's agent is told (once per case, medicine and approval)
  const gone = up.filter((r) => r.live === 'cancelled'); let told = 0;
  if (gone.length) {
    const { data: cs } = await db.from('dlv_case').select('id,agent,items,stage').eq('member', member).is('removed_at', null).not('stage', 'in', '(closed,cancelled,delivered,rated,not_needed)');
    for (const c of (cs || []) as any[]) for (const r of gone) {
      const g = gm.find((x) => x.code === r.med_code); if (!g) continue;
      if (!(Array.isArray(c.items) ? c.items : []).some((i: any) => itemIs(i, g))
        && !((pulls || []) as any[]).some((p) => p.case_id === c.id && (Array.isArray(p.got) ? p.got : []).some((o: any) => gotCode(p, o) === g.code))) continue;   // also what a person approved for this case under another code
      const { error } = await db.from('dlv_notice').insert({ audience: 'team', agent: c.agent || null, case_id: c.id, kind: 'icare_cancelled', level: 'warn',
        title: (r.prov === LIVE_NONE ? 'No approval in i-CARE – case #' : 'Approval cancelled in i-CARE – case #') + c.id, body: g.desc + (r.prov === LIVE_NONE ? ': GlobeMed says dispensed ' + r.icare_date.split('-').reverse().join('/') + ', but i-CARE has no approval of it (read ' + cairo(new Date()) + ').' : ': the approval of ' + r.icare_date.split('-').reverse().join('/') + ' is no longer in i-CARE (read ' + cairo(new Date()) + ').') + ' The medicine shows “ready” again – make a new approval before it is dispensed.',
        once_key: 'icx:' + c.id + ':' + r.med_code + ':' + r.icare_date });
      if (!error) told++;
    }
  }
  await log({ direction: 'system', action: 'icare_live', ok: true, detail: { cancelled: gone.length, approved: up.length - gone.length, back: drop.length, told } });
}
const LIVE_DEF = { on: true, caseHours: 3 };
async function liveCfg() { const v = await getState('icare_live_config'); return { on: v.on !== false, caseHours: Math.max(1, Math.min(24, Math.round(+v.caseHours || LIVE_DEF.caseHours))), setBy: v.setBy || '', setAt: v.setAt || '' }; }
async function icareResult(b: any) {
  const id = +b.id, ticket = cleanStr(b.ticket, 12), member = cleanStr(b.member, 12).replace(/\D/g, '');
  const { data: job } = await db.from('icare_queue').select('id,ticket,member,status').eq('id', id).maybeSingle();
  if (!job || job.ticket !== ticket || job.member !== member) return { error: 'unknown job' };
  const status = ['done', 'notfound', 'error'].includes(b.status) ? b.status : 'error';
  const short = cleanStr(b.error, 300);   // a reason, never member data (the reader sends only its own messages)
  if (ticket === PSP_ICARE) return await pspIcareResult(b, id, member, status, short);
  if (status === 'done' && !ticket) {   // a night read for the monthly AML report (no ticket): only the member's latest read is kept
    const a = b.admin || {}; const admin: Record<string, string> = {}; for (const k of ICARE_ADMIN_KEYS) admin[k] = cleanStr(a[k], 160);
    if (admin.individual !== member) return { error: 'the details belong to another member – not saved' };
    const limits = (Array.isArray(b.limits) ? b.limits : []).slice(0, 60).map((l: any) => ({ level: cleanStr(l.level, 60), desc: cleanStr(l.desc, 160), curr: cleanStr(l.curr, 6), limit: cleanNum(l.limit), used: cleanNum(l.used), balance: cleanNum(l.balance), perTransaction: !!l.perTransaction, pool: cleanStr(l.pool, 40) }));
    const cv = b.cover || {};
    const prevMeds = await icarePrevMeds(member);   // (22t) the read before, for the live state
    await db.from('member_icare').upsert({ member, d: { admin: icareKeep(admin), limits, cover: { effective: cleanStr(cv.effective, 12), expiry: cleanStr(cv.expiry, 12) }, meds: icareMeds(b.meds), fetchedAt: cleanStr(b.fetchedAt, 30) || nowIso() }, read_at: nowIso(), ticket: '' });
    await icareLive(member, prevMeds, icareMeds(b.meds)).catch((e) => log({ direction: 'system', action: 'icare_live', ok: false, error: errMsg(e) }));
  } else if (status === 'done') {
    const a = b.admin || {}; const admin: Record<string, string> = {}; for (const k of ICARE_ADMIN_KEYS) admin[k] = cleanStr(a[k], 160);
    if (admin.individual !== member) return { error: 'the details belong to another member – not saved' };
    const cv = b.cover || {}; const cover: Record<string, unknown> = {}; for (const k of ICARE_COVER_KEYS) cover[k] = cleanStr(cv[k], 160);
    cover.benefits = (Array.isArray(cv.benefits) ? cv.benefits : []).slice(0, 30).map((x: unknown) => cleanStr(x, 200));
    cover.conditions = (Array.isArray(cv.conditions) ? cv.conditions : []).slice(0, 20).map((x: unknown) => cleanStr(x, 120));
    cover.classes = (Array.isArray(cv.classes) ? cv.classes : []).slice(0, 10).map((x: any) => ({ name: cleanStr(x && x.name, 60), covered: cleanStr(x && x.covered, 20) }));
    const limits = (Array.isArray(b.limits) ? b.limits : []).slice(0, 60).map((l: any) => ({ level: cleanStr(l.level, 60), desc: cleanStr(l.desc, 160), curr: cleanStr(l.curr, 6), limit: cleanNum(l.limit), used: cleanNum(l.used), balance: cleanNum(l.balance), perTransaction: !!l.perTransaction, pool: cleanStr(l.pool, 40) }));
    const table = (rows: unknown, n: number) => (Array.isArray(rows) ? rows : []).slice(0, n).map((r: any) => Object.fromEntries(Object.entries(r || {}).slice(0, 12).map(([k, v]) => [cleanStr(k, 40), cleanStr(v, 120)])));
    const d = { admin, limits, cover, dependants: table(b.dependants, 15), exclusions: table(b.exclusions, 30), notes: cleanStr(b.notes, 600), verdict: 'read by the i-CARE reader', issues: [], via: 'bridge', fetchedAt: cleanStr(b.fetchedAt, 30) || nowIso(), limitsNote: cleanStr(b.limitsNote, 200) };
    await insertEv('i-CARE reader', 'icare.check', ticket, d);
    // the member's latest read (for the monthly AML report – members with tickets and the night reads together)
    const prevMeds = await icarePrevMeds(member);   // (22t)
    await db.from('member_icare').upsert({ member, d: { admin: icareKeep(admin), limits, cover: { effective: cover.effective, expiry: cover.expiry }, meds: icareMeds(b.meds), fetchedAt: d.fetchedAt }, read_at: nowIso(), ticket });
    await icareLive(member, prevMeds, icareMeds(b.meds)).catch((e) => log({ direction: 'system', action: 'icare_live', ok: false, error: errMsg(e) }));
    // the member's name and mobile from i-CARE, like the manual check (a name set from i-CARE before is kept up to date)
    const { data: evs } = await db.from('events').select('id,type,d').eq('t', ticket).in('type', ['ticket.create', 'update']).order('seq', { ascending: true }), skip = await splitSkip([ticket]);
    let name = '', nameSrc = '', mobile = '';
    for (const e of (evs || []) as any[]) { if (skip.has(e.id)) continue; const x = e.d || {}; if ('memberName' in x) name = x.memberName || ''; if ('_memberSrc' in x) nameSrc = x._memberSrc || ''; if ('mobile' in x) mobile = x.mobile || ''; }
    const ch: Record<string, unknown> = {};
    if (admin.name && (!name || nameSrc !== 'i-CARE') && admin.name !== name) { ch.memberName = admin.name; ch._memberSrc = 'i-CARE'; }
    const mob = phoneLocal(admin.mobile); if (/^01[0125]\d{8}$/.test(mob) && phoneLocal(mobile) !== mob) { ch.mobile = mob; ch._mobileSrc = 'i-CARE'; }
    if (Object.keys(ch).length) await insertEv('i-CARE reader', 'update', ticket, ch);
    // the same member waiting on other tickets: the same read is written there too (one i-CARE visit per member)
    const { data: twins } = await db.from('icare_queue').select('id,ticket').eq('member', member).eq('status', 'queued').neq('ticket', ticket).neq('ticket', '').limit(10);
    for (const tw of (twins || []) as any[]) {
      const { data: took } = await db.from('icare_queue').update({ status: 'done', done_at: nowIso(), error: null }).eq('id', tw.id).eq('status', 'queued').select('id').maybeSingle();
      if (took) await insertEv('i-CARE reader', 'icare.check', tw.ticket, { ...d, via: 'bridge (same member, read for ' + ticket + ')' });
    }
  }
  // 5 Dec 2026: i-CARE says "Adherent not eligible – restricted to user" = not a Sarwa Life member → written on the ticket once
  // (the app shows it with a ready reply; nothing is sent). Only i-CARE's fixed message is kept.
  if (status === 'notfound' && b.code === 'not_eligible' && ticket) {
    const msg = /adherent not eligible/i.test(String(b.icareMsg || '')) ? cleanStr(b.icareMsg, 120).replace(/[^A-Za-z :,.'-]/g, '') : 'Adherent not eligible: Specified adherent is restricted to user';
    const { data: last } = await db.from('events').select('d').eq('t', ticket).eq('type', 'icare.noteligible').order('seq', { ascending: false }).limit(1);
    const prevMember = last && last[0] && (last[0] as any).d && (last[0] as any).d.member;
    if (prevMember !== member) await insertEv('i-CARE reader', 'icare.noteligible', ticket, { member, msg, via: 'bridge', fetchedAt: cleanStr(b.fetchedAt, 30) || nowIso() });
  }
  await db.from('icare_queue').update({ status, done_at: nowIso(), error: status === 'done' ? null : short }).eq('id', id);
  await log({ direction: 'system', action: 'icare_read',ok: status !== 'error', error: status === 'done' ? null : status + (short ? ': ' + short : ''), detail: { ticket } });
  return { ok: true };
}
// every 10 minutes (asked by the reader's own polling – no app needs to be open): the open tickets due a read go into the queue
const ICARE_AUTO_MIN = 10;
async function icareAutoEnqueue() {
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'icare_auto', p_secs: ICARE_AUTO_MIN * 60 - 10 }); if (!go) return 0;
  const { data: due, error } = await db.rpc('icare_due', { p_limit: 40 }); if (error) throw new Error('icare_due: ' + error.message);
  let n = 0;
  for (const r of (due || []) as any[]) {   // the unique index (ticket, member, waiting) refuses a second waiting job
    const { error: e } = await db.from('icare_queue').insert({ ticket: r.ticket, member: r.member, requested_by: 'automatic (every ' + ICARE_AUTO_MIN + ' min)' });
    if (!e) n++;
  }
  const { count: waiting } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).neq('ticket', '');
  // (20 Dec 2026) every chronic member once a month: the queue is filled again while fewer than 300 reads wait
  const { count: chronicWait } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).eq('ticket', '');
  // (22t) live reads: open delivery cases every N hours, members on / before their dispense day
  let live: any = null; const lc = await liveCfg();
  if (lc.on) { const { data: lv, error: le } = await db.rpc('icare_live_refill', { p_case_hours: lc.caseHours, p_limit: 300 }); if (le) await log({ direction: 'system', action: 'icare_live_refill', ok: false, error: le.message }); else live = lv; }
  if (live && (live.cases || live.day)) await log({ direction: 'system', action: 'icare_live_refill', ok: true, detail: live });
  let refill = 0; if ((chronicWait || 0) < 300) { const { data: k, error: ke } = await db.rpc('dlv_icare_refill', { p_limit: 500 }); if (ke) await log({ direction: 'system', action: 'icare_refill', ok: false, error: ke.message }); else refill = +k || 0; }
  if (refill) await log({ direction: 'system', action: 'icare_refill', ok: true, detail: { queued: refill } });
  const prev = await getState('icare_auto'); const at = nowIso();
  const runs = [{ at, queued: n, waiting: waiting || 0 }, ...((Array.isArray(prev.runs) ? prev.runs : []) as any[])].slice(0, 12);   // the last 12 runs (proof of the rhythm)
  await setState('icare_auto', { at, queued: n, due: (due || []).length, waiting: waiting || 0, next: new Date(Date.now() + ICARE_AUTO_MIN * 60000).toISOString(), runs });
  if (n) await log({ direction: 'system', action: 'icare_auto', ok: true, detail: { queued: n, waiting } });
  return n;
}
// why the reader has not worked (shown in the app and in the alert): the PC / reader silent, or the state it reported
function icareProblem(h: any, now: number) {
  if (!h || !h.at) return 'the i-CARE reader has never reported';
  if (now - Date.parse(h.at) > 20 * 60000) return 'the Chronic PC / i-CARE reader is not reporting since ' + cairo(new Date(h.at)) + ' (PC off, asleep, or no internet)';
  if (h.state === 'ok') return '';
  return ({ otp_needed: 'i-CARE needs a verification code (OTP) – a Supervisor / Admin enters it in Sarwa Chronic', login_failed: 'i-CARE refused the sign-in', no_account: 'no i-CARE account on the Chronic PC', layout_changed: 'an i-CARE page changed its layout', unreachable: 'i-CARE is not reachable or too slow', error: 'reader error' } as Record<string, string>)[h.state] + (h.detail ? ' – ' + h.detail : '');
}
async function icareWatch(c: Cfg, now: number) {
  const h = await getState('icare_health'); const why = icareProblem(h, now);
  const lastGood = Date.parse(h.lastOk || '') || 0;
  if (!why || now - lastGood < 20 * 60000) return;
  if (h.state === 'otp_needed' && now - Date.parse(h.at) < 20 * 60000) return;   // already told once for this code (otpNotify)
  const { count: waiting } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).neq('ticket', '');
  if (!waiting) return;
  const kind = why.split(' – ')[0].replace(/ since .*$/, '');
  const subject = '[i-CARE reader] not working: ' + kind;
  const { data: sent } = await db.from('outbox').select('id').eq('job->>subject', subject).gte('created_at', new Date(now - 6 * 3600000).toISOString()).limit(1);
  if (sent && sent.length) return;
  await internalMail(c, '', subject, `<p>The i-CARE reader has not read anything for ${lastGood ? Math.round((now - lastGood) / 60000) + ' minutes' : 'a long time'} and <b>${waiting}</b> ticket(s) are waiting.</p><p>Reason: <b>${String(why).replace(/</g, '&lt;')}</b>.</p><p>It starts again by itself (every 10 minutes, at sign-in and after a restart). If the PC is asleep or off, wake it; if i-CARE refused the sign-in, check the account (Set-IcareCredential.ps1). This email is sent at most once every 6 hours for the same reason.</p>`);
  await log({ direction: 'system', action: 'icare_alert', ok: false, error: why, detail: { waiting } });
}
async function icareHealth(b: any) {
  const state = ['ok', 'login_failed', 'layout_changed', 'unreachable', 'error', 'no_account', 'otp_needed'].includes(b.state) ? b.state : 'error';
  const prev = await getState('icare_health'); const now = nowIso();
  const v: any = { at: now, state, detail: cleanStr(b.detail, 300), pc: cleanStr(b.pc, 60), since: prev.state === state ? (prev.since || now) : now, done: +b.done || 0, lastOk: state === 'ok' ? now : (prev.lastOk || ''), lastProblem: state === 'ok' ? (prev.lastProblem || '') : state + ': ' + cleanStr(b.detail, 200),
    session: b.session && typeof b.session === 'object' ? { since: cleanStr(b.session.since, 40), keepAlive: cleanStr(b.session.keepAlive, 40), restored: !!b.session.restored } : (prev.session || null),
    ended: b.ended && typeof b.ended === 'object' ? { code: cleanStr(b.ended.code, 30), text: cleanStr(b.ended.text, 200), at: cleanStr(b.ended.at, 40) } : (prev.ended || null) };
  if (b.ended && typeof b.ended === 'object') await log({ direction: 'system', action: 'icare_session_ended', ok: false, error: cleanStr(b.ended.text, 200), detail: { reason: cleanStr(b.ended.code, 30) } });
  if (state === 'ok' && prev.state && prev.state !== 'ok') await log({ direction: 'system', action: 'icare_recovered', ok: true, detail: { from: prev.state } });
  await setState('icare_health', v);
  if (prev.state !== state) await log({ direction: 'system', action: 'icare_health', ok: state === 'ok', error: state === 'ok' ? null : state + ': ' + v.detail });
  // a sign-in or page-layout problem needs a person: one email to the admins per 6 hours
  if (['login_failed', 'layout_changed', 'no_account'].includes(state)) {
    const subject = '[i-CARE reader] ' + (state === 'login_failed' ? 'sign-in failed' : state === 'no_account' ? 'no i-CARE account on the Chronic PC' : 'an i-CARE page changed its layout');
    const { data: sent } = await db.from('outbox').select('id').eq('job->>subject', subject).gte('created_at', new Date(Date.now() - 6 * 3600000).toISOString()).limit(1);
    if (!(sent && sent.length)) {
      const c = await config(); const to = c.alertTo || ((await db.from('profiles').select('email').eq('role', 'admin').eq('active', true)).data || []).map((p: any) => p.email).filter(Boolean).join('; ');
      if (to) { const outId = 'out_portal_' + Date.now().toString(36) + rand(4); await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to, cc: '', replyAll: false, subject, html: `<p>The i-CARE reader on the Chronic PC stopped: <b>${subject.replace('[i-CARE reader] ', '')}</b>.</p><p>${v.detail.replace(/</g, '&lt;')}</p><p>Nothing is changed in i-CARE. Tickets keep the i-CARE details they already have; new checks wait until this is fixed.</p>`, replyToMid: '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'i-CARE reader', queuedAt: now, internal: true } }); }
    }
  }
  return { ok: true };
}

// ---------- i-CARE verification code (OTP) typed in the app (4 Dec 2026) ----------
// When i-CARE asks the reader for a one-time code, the reader stays on that page and opens an "OTP event" here with a NEW public
// key (RSA-OAEP 2048, made for this event only; the private key never leaves the reader's memory). A Supervisor / Admin types the
// code in Sarwa Chronic; the APP encrypts it with that public key, so the server only ever holds ciphertext it cannot read, and
// only until the reader takes it (single use: the ciphertext is deleted in the same step). The reader types it into i-CARE and
// reports accepted / rejected / expired. The code is never written to a log, ticket, event, email or the repository; the audit
// says who entered A code and when. Nothing here reads a code from email / SMS / phone: a person always types it.
// State: portal_state 'icare_otp' (server only, no RLS policy), settings: 'icare_otp_config', history: 'icare_otp_log'.
const OTP_DEF = { notify: '', waitMin: 15, maxTries: 3, keepAliveMin: 4, dayReads: true };   // dayReads (20 Dec 2026): the chronic members' i-CARE reads also in the day
async function otpCfg() { return { ...OTP_DEF, ...(await getState('icare_otp_config')) } as typeof OTP_DEF & Record<string, any>; }
const OTP_OPEN = ['waiting', 'submitted', 'checking'];
const otpExpired = (s: any, now = Date.now()) => OTP_OPEN.includes(s.status) && Date.parse(s.expiresAt || '') < now;
// what the app may see: never the ciphertext
function otpPublic(s: any) {
  if (!s || !s.id) return null;
  const { enc: _e, ...rest } = s; return { ...rest, hasCode: !!s.enc };
}
// compare-and-set on the event (one writer wins: two people typing at once, or the reader and a person)
async function otpSwap(prev: any, next: any) {
  const { data } = await db.from('portal_state').update({ value: next, updated_at: nowIso() }).eq('key', 'icare_otp').eq('value->>id', String(prev.id || '')).eq('value->>status', String(prev.status || '')).select('key');
  return !!(data && data.length);
}
async function otpLogAdd(s: any) {   // the last 60 events, for the health report and the Admin screen (no code, no ciphertext)
  const L = await getState('icare_otp_log'); const rows = ((L.rows || []) as any[]).filter((r) => r.id !== s.id);
  rows.unshift({ id: s.id, openedAt: s.openedAt, closedAt: s.closedAt || nowIso(), status: s.status, tries: s.tries || 0, reason: s.reason || '', by: s.acceptedBy || '', renewBy: s.renewOf || '', detail: s.lastResult?.detail || '' });
  await setState('icare_otp_log', { rows: rows.slice(0, 60) });
}
// the time on the server ran out: the event is closed as expired (the reader then waits for "Send a new code")
async function otpRead() {
  const s = await getState('icare_otp');
  if (otpExpired(s)) { const n = { ...s, status: 'expired', enc: undefined, closedAt: nowIso(), lastResult: { result: 'expired', at: nowIso(), detail: 'nobody entered the code within ' + Math.round((Date.parse(s.expiresAt) - Date.parse(s.openedAt)) / 60000) + ' minutes' } }; delete n.enc;
    if (await otpSwap(s, n)) { await otpLogAdd(n); await log({ direction: 'system', action: 'icare_otp_expired', ok: false, error: 'i-CARE verification code not entered in time', detail: { event: s.id } }); return n; }
    return await getState('icare_otp'); }
  return s;
}
const OTP_REASON: Record<string, string> = { idle: 'no activity on i-CARE for 10+ minutes', internet: 'the internet / i-CARE was not reachable for 10+ minutes', pc_off: 'the Chronic PC was off, asleep or the reader was stopped', pc_restart: 'the Chronic PC restarted', reader_restart: 'the reader restarted and its saved session was not accepted', icare_policy: 'i-CARE ended the session although it was in use (the same account signed in elsewhere, or i-CARE’s own rule)', first: 'first sign-in', renew: 'a new code was asked for in Sarwa Chronic' };
async function otpNotify(s: any, cfg: any) {
  const c = await config();
  const to = String(cfg.notify || '').split(/[;,\s]+/).filter((x) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(x)).slice(0, 2).join('; ') || await adminsTo(c);
  if (!to) return '';
  const until = cairo(new Date(s.expiresAt)).slice(-5);
  const html = `<p>i-CARE asks the reader on the Chronic PC for a <b>verification code (OTP)</b>. Reading members from i-CARE is paused; the waiting checks stay in the queue (nothing fails).</p>`
    + `<p><b>What to do:</b> open Sarwa Chronic → the red banner "i-CARE needs a verification code" → <b>Enter OTP</b>, and type the code i-CARE sent. It can be entered until <b>${until}</b> (Cairo).</p>`
    + `<p>Why the session ended: ${String(s.reasonText || OTP_REASON[s.reason] || s.reason || 'unknown').replace(/</g, '&lt;')}.</p>`
    + `<p style="color:#666">Never send the code by email or chat – type it only in Sarwa Chronic (Supervisor / Admin). This email is sent once for this request.</p>`;
  const outId = 'out_icareotp_' + String(s.id).replace(/[^a-z0-9_]/gi, '');   // fixed id: one email per OTP event, even after a retry
  const { error } = await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to, cc: '', replyAll: false, subject: '[i-CARE reader] verification code needed', html, replyToMid: '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'i-CARE reader', queuedAt: nowIso(), internal: true } });
  if (error && !/duplicate key|already exists/i.test(error.message)) throw new Error('outbox: ' + error.message);
  return to;
}
// reader: i-CARE shows the code page → a new event (replaces an open one: the reader restarted, or a person asked for a new code)
async function otpOpen(b: any) {
  const pub = b.pub; if (!pub || pub.kty !== 'RSA' || typeof pub.n !== 'string' || pub.n.length < 300 || pub.e !== 'AQAB') throw new Error('a public key is required');
  const cfg = await otpCfg(); const prev = await otpRead(); const now = Date.now();
  const id = 'otp_' + now.toString(36) + rand(6);
  const personAsked = !!(prev.renew && now - Date.parse(prev.renew.at) < 20 * 60000);
  const reason = personAsked ? 'renew' : cleanStr(b.reason, 40);
  if (personAsked) b.reasonText = 'a new code was asked for in Sarwa Chronic by ' + prev.renew.by + (b.reasonText ? ' (the session had ended: ' + cleanStr(b.reasonText, 120) + ')' : '');
  const s: any = { id, status: 'waiting', openedAt: new Date(now).toISOString(), expiresAt: new Date(now + Math.max(10, Math.min(15, +cfg.waitMin || 15)) * 60000).toISOString(),
    pub: { kty: 'RSA', n: pub.n, e: pub.e, alg: 'RSA-OAEP-256' }, tries: 0, maxTries: Math.max(1, Math.min(5, +cfg.maxTries || 3)), reason, reasonText: cleanStr(b.reasonText, 200), pc: cleanStr(b.pc, 60),
    renewOf: personAsked ? prev.renew.by : '', notified: '', notifiedTo: 0, form: cleanStr(b.form, 300) };
  if (prev.id && OTP_OPEN.includes(prev.status)) { const old = { ...prev, status: 'replaced', closedAt: nowIso() }; delete old.enc; await otpLogAdd(old); }
  // one email per OTP event; none when a person just pressed "Send a new code" (they are looking at it), and none twice within
  // 20 minutes (a reader restart while waiting opens a new event for the same sign-in)
  const lastMail = Date.parse(prev.notified || '') || 0;
  await setState('icare_otp', s);
  if (!personAsked && now - lastMail > 20 * 60000) { try { const to = await otpNotify(s, cfg); s.notified = nowIso(); s.notifiedTo = to ? to.split(';').length : 0; } catch (e) { s.notifyError = errMsg(e); } }
  else s.notified = prev.notified || '';
  await setState('icare_otp', s);
  await log({ direction: 'system', action: 'icare_otp_requested', ok: false, error: 'i-CARE asks for a verification code', detail: { event: id, reason, notified: !!s.notifiedTo, renewBy: s.renewOf || null } });
  return { ok: true, id, expiresAt: s.expiresAt, maxTries: s.maxTries };
}
// reader: is there a code? The ciphertext is handed over ONCE and deleted in the same step
async function otpTake(b: any) {
  const s = await otpRead();
  if (!s.id || s.id !== String(b.id || '')) return { ok: true, gone: true };
  if (s.renew && Date.parse(s.renew.at) > Date.parse(s.openedAt)) return { ok: true, renew: true };
  if (s.status === 'expired' || s.status === 'failed' || s.status === 'replaced') return { ok: true, closed: s.status };
  if (s.status !== 'submitted' || !s.enc) return { ok: true, wait: true, expiresAt: s.expiresAt };
  const n = { ...s, status: 'checking', checkingAt: nowIso() }; delete n.enc;
  if (!(await otpSwap(s, n))) return { ok: true, wait: true, expiresAt: s.expiresAt };
  return { ok: true, enc: s.enc, by: s.by };
}
// reader: what i-CARE said after the code was typed
async function otpResult(b: any) {
  const s = await getState('icare_otp'); if (!s.id || s.id !== String(b.id || '')) return { ok: true, gone: true };
  const result = ['accepted', 'rejected', 'expired', 'page_gone', 'error', 'person'].includes(b.result) ? b.result : 'error';
  const detail = cleanStr(b.detail, 200), at = nowIso();
  const n: any = { ...s, lastResult: { result, at, detail, by: s.by || '' } }; delete n.enc;
  if (result === 'accepted' || result === 'person') { n.status = 'accepted'; n.closedAt = at; n.acceptedBy = result === 'person' ? 'a person at the Chronic PC' : (s.by || ''); }
  else if (result === 'rejected' || result === 'error') { n.tries = (s.tries || 0) + (result === 'rejected' ? 1 : 0); n.status = n.tries >= (s.maxTries || 3) ? 'failed' : 'waiting'; if (n.status === 'failed') n.closedAt = at; }
  else { n.status = 'expired'; n.closedAt = at; }
  await setState('icare_otp', n);
  if (n.closedAt) await otpLogAdd(n);
  await log({ direction: 'system', action: 'icare_otp_' + (n.status === 'accepted' ? 'accepted' : n.status === 'failed' ? 'failed' : result === 'rejected' ? 'rejected' : n.status === 'expired' ? 'expired' : 'error'), ok: n.status === 'accepted', error: n.status === 'accepted' ? null : (detail || result), detail: { event: s.id, tries: n.tries || 0, by: s.by || null } });
  return { ok: true, status: n.status, tries: n.tries || 0, maxTries: s.maxTries || 3 };
}
// reader, before it types the password: may it start a sign-in (which makes i-CARE send a NEW code)? Not while the last code
// expired / was refused and nobody asked for a new one – so codes are never sent in a loop while nobody is there.
async function otpGate() {
  const s = await otpRead(); const cfg = await otpCfg();
  const renewed = !!(s.renew && Date.parse(s.renew.at) > Date.parse(s.closedAt || s.openedAt || 0));
  const blocked = (s.status === 'expired' || s.status === 'failed') && !renewed;
  return { ok: true, signIn: !blocked, why: blocked ? (s.status === 'failed' ? 'the code was refused ' + (s.tries || 0) + ' times' : 'the verification code was not entered in time') + ' – a Supervisor / Admin presses "Send a new code" in Sarwa Chronic' : '', keepAliveMin: Math.max(3, Math.min(5, +cfg.keepAliveMin || 4)) };
}
// app: a Supervisor / Admin sends the ENCRYPTED code (the server cannot read it)
async function otpSubmit(who: Who, b: any) {
  if (!isSupervisor(who)) throw new Error('Only a Supervisor or an Admin can enter the i-CARE code');
  const enc = String(b.enc || ''); if (!/^[A-Za-z0-9+/=]{300,700}$/.test(enc)) throw new Error('The code was not encrypted – reload the page and try again');
  const s = await otpRead(); const by = who.kind === 'user' ? who.name : 'bridge token';
  if (!s.id || s.id !== String(b.id || '')) throw new Error('This code request is no longer open – reload');
  if (s.status === 'submitted' || s.status === 'checking') throw new Error('A code was just entered – wait for i-CARE’s answer');
  if (s.status !== 'waiting') throw new Error(s.status === 'accepted' ? 'i-CARE is already signed in' : 'This code request has ' + (s.status === 'expired' ? 'expired' : 'ended') + ' – press "Send a new code"');
  const n = { ...s, status: 'submitted', enc, encAt: nowIso(), by, byId: who.kind === 'user' ? who.id : '' };
  if (!(await otpSwap(s, n))) throw new Error('Someone else entered a code at the same moment – wait for the result');
  await log({ direction: 'system', action: 'icare_otp_entered', ok: true, actor: by, detail: { event: s.id, attempt: (s.tries || 0) + 1 } });   // who and when – never the code
  return { ok: true };
}
// app: "Send a new code" – the reader signs in again from the start (i-CARE sends a new code)
async function otpRenew(who: Who) {
  if (!isSupervisor(who)) throw new Error('Only a Supervisor or an Admin can ask for a new code');
  const s = await otpRead(); const by = who.kind === 'user' ? who.name : 'bridge token';
  if (s.status === 'submitted' || s.status === 'checking') throw new Error('A code is being checked – wait for the result');
  if (s.renew && Date.now() - Date.parse(s.renew.at) < 60000) throw new Error('A new code was asked for less than a minute ago');
  const n = { ...s, renew: { by, at: nowIso() } }; delete n.enc;
  await setState('icare_otp', n);
  await log({ direction: 'system', action: 'icare_otp_renew', ok: true, actor: by, detail: { event: s.id || null, was: s.status || null } });
  return { ok: true };
}
// what the banner and the Admin screen show: the event (no ciphertext), the reader's state, the queue, the settings
async function otpStatus() {
  const s = await otpRead(); const h = await getState('icare_health'); const cfg = await otpCfg();
  const { count: queued } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).in('status', ['queued', 'taken']).neq('ticket', '');
  const { data: last } = await db.from('icare_queue').select('done_at').eq('status', 'done').order('done_at', { ascending: false }).limit(1);
  return { ok: true, otp: otpPublic(s), reader: { state: h.state || '', detail: h.detail || '', at: h.at || '', lastOk: h.lastOk || '', session: h.session || null, ended: h.ended || null, problem: icareProblem(h, Date.now()) }, queued: queued || 0, lastRead: (last || [])[0]?.done_at || '', config: { notify: cfg.notify, waitMin: cfg.waitMin, maxTries: cfg.maxTries, keepAliveMin: cfg.keepAliveMin, setBy: cfg.setBy || '', setAt: cfg.setAt || '' }, live: { ...(await liveCfg()), ...(await liveStats()) }, history: ((await getState('icare_otp_log')).rows || []).slice(0, 15) };
}
// (22t) the live state's numbers (Admin › i-CARE reader and the daily report)
async function liveStats() {
  const since = new Date(Date.now() - 86400000).toISOString();
  const n = async (q: any) => { const { count } = await q; return count || 0; };
  return { cancelled: await n(db.from('member_med_live').select('member', { count: 'exact', head: true }).eq('live', 'cancelled')),
    approved: await n(db.from('member_med_live').select('member', { count: 'exact', head: true }).eq('live', 'approved')),
    cases24: await n(db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('requested_by', 'i-CARE live – open delivery case').gte('requested_at', since)),
    day24: await n(db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('requested_by', 'i-CARE live – dispense day').gte('requested_at', since)),
    card24: await n(db.from('icare_queue').select('id', { count: 'exact', head: true }).like('requested_by', 'Member card – %').gte('requested_at', since)),
    told24: await n(db.from('dlv_notice').select('id', { count: 'exact', head: true }).eq('kind', 'icare_cancelled').gte('at', since)) };
}
async function liveConfigSet(who: Who, b: any) {
  if (!isAdmin(who)) throw new Error('Only an admin can change the live i-CARE reads');
  const prev = await liveCfg(); const by = who.kind === 'user' ? who.name : 'bridge token';
  const v = { on: b.on !== false, caseHours: Math.max(1, Math.min(24, Math.round(+b.caseHours || 3))), setBy: by, setAt: nowIso() };
  await setState('icare_live_config', v);
  const changed = (['on', 'caseHours'] as const).filter((k) => String((prev as any)[k]) !== String((v as any)[k])).map((k) => k + ': ' + String((prev as any)[k]) + ' → ' + String((v as any)[k]));
  await log({ direction: 'system', action: 'icare_live_config', ok: true, actor: by, detail: { changed } });
  return { ok: true, live: v };
}
async function otpConfigSet(who: Who, b: any) {
  if (!isAdmin(who)) throw new Error('Only an admin can change the i-CARE code settings');
  const mails = String(b.notify || '').split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
  if (mails.length > 2) throw new Error('At most two people');
  if (mails.some((x) => !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(x))) throw new Error('Not an email address: ' + mails.find((x) => !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(x)));
  const prev = await otpCfg(); const by = who.kind === 'user' ? who.name : 'bridge token';
  const v = { notify: mails.join('; '), waitMin: Math.max(10, Math.min(15, Math.round(+b.waitMin || 15))), maxTries: Math.max(1, Math.min(5, Math.round(+b.maxTries || 3))), keepAliveMin: Math.max(3, Math.min(5, Math.round(+b.keepAliveMin || 4))), dayReads: b.dayReads === undefined ? (prev as any).dayReads !== false : b.dayReads !== false, setBy: by, setAt: nowIso() };
  await setState('icare_otp_config', v);
  const changed = (['notify', 'waitMin', 'maxTries', 'keepAliveMin', 'dayReads'] as const).filter((k) => String((prev as any)[k]) !== String((v as any)[k])).map((k) => k + ': ' + String((prev as any)[k] ?? '') + ' → ' + String((v as any)[k]));
  await log({ direction: 'system', action: 'icare_otp_config', ok: true, actor: by, detail: { changed } });
  return { ok: true, config: v };
}
// daily health report: the codes of the last 24 h and why the sessions ended
// 5 Dec 2026 – PSP register in the daily health report: approvals overdue / due within the lead time (working days Sun–Thu,
// the holidays from Admin › PSP), approvals the provider has not confirmed; and the i-CARE "not a Sarwa Life member" results.
// Counts only – no member data in the email.
async function pspHealthLine(now: number) {
  const { data: setEv } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'psp').order('seq', { ascending: false }).limit(1);
  const S = ((setEv && setEv[0] && (setEv[0] as any).d && (setEv[0] as any).d.value) || {}) as any;
  const lead = Math.max(1, Math.min(20, +S.leadDays || 7)), confirmDays = Math.max(1, Math.min(10, +S.confirmDays || 2)), costMin = Math.max(500, +S.costMin || 5000);
  const hol = new Set<string>((S.holidays || []).filter((x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x)));
  const day = (iso: string) => new Date(iso + 'T12:00:00Z'); const isoOf = (d: Date) => d.toISOString().slice(0, 10);
  const work = (d: Date) => d.getUTCDay() !== 5 && d.getUTCDay() !== 6 && !hol.has(isoOf(d));
  const minusWork = (iso: string, n: number) => { const d = day(iso); let k = 0; while (k < n) { d.setUTCDate(d.getUTCDate() - 1); if (work(d)) k++; } return isoOf(d); };
  const workBetween = (a: string, b: string) => { const d = day(a), e = day(b); let k = 0; while (d < e) { d.setUTCDate(d.getUTCDate() + 1); if (work(d)) k++; } return k; };
  const today = cairo(new Date(now)).slice(0, 10).split('/').reverse().join('-');
  const { data: plans, error } = await db.from('psp_plan').select('id,days_per_issue,start_date,end_date,status,member_name,holder,mobile').eq('status', 'active'); if (error) throw new Error(error.message);
  const { data: iss } = await db.from('psp_issue').select('plan_id,issue_date,months,next_due,wa_sent_at,communicated_at,tracked').eq('status', 'issued');
  const last = new Map<number, any>(); for (const i of (iss || []) as any[]) { const o = last.get(i.plan_id); if (!o || String(i.issue_date) > String(o.issue_date)) last.set(i.plan_id, i); }
  let overdue = 0, dueNow = 0, dueToday = 0, ending = 0;
  for (const p of (plans || []) as any[]) {
    const l = last.get(p.id); const due = l ? (l.next_due || isoOf(new Date(day(l.issue_date).getTime() + (+p.days_per_issue || 30) * (+l.months || 1) * 864e5))) : (p.start_date || '');
    if (p.end_date && (String(p.end_date) < today || String(p.end_date).slice(0, 7) === today.slice(0, 7) || (due && due > String(p.end_date)))) ending++;
    if (!due) continue; if (today > due) overdue++; else if (today === due) dueToday++; else if (today >= minusWork(due, lead)) dueNow++;
  }
  const recent = ((iss || []) as any[]).filter((i) => i.tracked !== false && !i.communicated_at && String(i.issue_date) >= isoOf(new Date(now - 60 * 864e5)));
  const late = recent.filter((i) => workBetween(i.wa_sent_at ? String(i.wa_sent_at).slice(0, 10) : String(i.issue_date), today) >= confirmDays).length;
  const notSent = recent.filter((i) => !i.wa_sent_at).length;
  const { count: ne } = await db.from('events').select('id', { count: 'exact', head: true }).eq('type', 'icare.noteligible').gte('ts', new Date(now - DAY).toISOString());
  return `<p>PSP register: ${(plans || []).length} active plan(s) · <b>${dueToday} due today</b> · <b>${overdue} overdue</b> · ${dueNow} to issue now (due within ${lead} working days) · ${ending} approval period(s) ended / ending – renew or end · ${recent.length} approval(s) waiting for the provider's "تم التواصل"${late ? ' – <b>' + late + ' over ' + confirmDays + ' working days</b>' : ''} · ${notSent} not sent to the provider group · a requested item counts as PSP above ${costMin.toLocaleString('en')} EGP a month (Admin › PSP)</p>`
    + await (async () => { const P = (plans || []) as any[]; const nm = P.filter((p) => pspBlank(p.mobile)).length, nn = P.filter((p) => pspBlank(p.member_name) || pspBlank(p.holder)).length; const st = await getState('psp_icare'); const f = st.filled || {};
        return `<p>PSP plans missing data: ${nm} without a mobile · ${nn} without a name / policy holder${st.at ? ` · last i-CARE check ${cairo(new Date(st.at))} by ${String(st.by || '').replace(/</g, '&lt;')}: ${st.queued || 0} member(s) asked, ${f.plans || 0} plan(s) filled (empty fields only)` : ' · no i-CARE check run yet (PSP › Plans › 🔎 i-CARE check)'}</p>`; })()
    + `<p>i-CARE "Adherent not eligible" (not a Sarwa Life member): ${ne || 0} in 24 h – each ticket shows a ready reply (resend to their insurer / GlobeMed Approvals); nothing is sent automatically</p>`;
}
// 12 Dec 2026 – Chronic delivery (phases 1–2) in the daily health report: this month's cases by step, cases waiting at a pharmacy
// for more than 48 h, missing items, and the pharmacy portal (on / off, sign-ins, passwords set, password requests waiting, refused
// sign-ins, locked numbers – mobile number + password since 13 Dec 2026). Counts only.
// ---- Chronic Delivery v2, step 2 (15 Dec 2026): the offer to the member ----
// "Send offers" (Supervisor / Senior / Admin): a one-time link per case (only its SHA-256 is kept, dlv_link), the case moves to
// "offered", and ONE WhatsApp message is queued: the Sarwa Life card with the text below, then the branded PDF (made on the Chronic PC
// from dlvPdfHtml when it sends). Only while Admin › Delivery offers is on; to the WhatsApp test numbers only while "test numbers
// only" is on (the default); never twice while one waits. "Link only" makes a new link for the agent to send by hand (nothing queued).
// (22r, 23 Dec 2026) the member sees a Sarwa Life address: the same page, copied every 30 min from this repo to the Sarwa Life
// GitHub account (sarwaLifechronic-coder.github.io, workflow sync.yml there). Links sent before keep working on the old address.
const DLV_PAGE = 'https://sarwalifechronic-coder.github.io/m.html';
const DLV_LOGO = 'https://sarwalifechronic-coder.github.io/brand/sarwa-life-logo.png';
// (19 Dec 2026) the contact line members see (the page, the PDF, the message): the chronic team's WhatsApp and the chronic mailbox.
// Offers are still SENT from the team number (01008033327); only the number members are asked to contact changes.
const DLV_HELP_WA = '01011990539';
const DLV_HELP_MAIL = 'Chronic@sarwa.life';
const DLV_MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const dlvMonthAr = (cycle: string) => DLV_MONTHS_AR[+String(cycle).slice(5, 7) - 1] + ' ' + String(cycle).slice(0, 4);
const dlvDmy = (iso: unknown) => /^\d{4}-\d{2}-\d{2}/.test(String(iso || '')) ? String(iso).slice(0, 10).split('-').reverse().join('/') : '';
// 18 Dec 2026: the member is told the exact period of their cycle (from the Starting Day), never only "this month" – with one
// dispense per period, so nobody reads the offer as a second dispense (pure; tested). Without a cycle start: the month, as before.
function dlvPeriodAr(c: any) {
  const m = String(c && c.cycle || '').slice(0, 7), cs = String(c && c.cycle_start || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cs) || cs.slice(0, 7) !== m) return 'لشهر ' + dlvMonthAr(m);
  const y = +m.slice(0, 4), mo = +m.slice(5, 7), d = +cs.slice(8, 10);
  const end = new Date(Date.UTC(y, mo, Math.min(d, new Date(Date.UTC(y, mo + 1, 0)).getUTCDate()))); end.setUTCDate(end.getUTCDate() - 1);
  return 'للفترة من ' + dlvDmy(cs) + ' إلى ' + dlvDmy(end.toISOString());
}
async function dlvOfferCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvOffer').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean; testOnly?: boolean; free?: boolean; linkDays?: number; dailyCap?: number; sendFrom?: number; sendTo?: number; gapMin?: number; gapMax?: number; noFriday?: boolean; remind?: boolean; reply?: string; oneRemind?: boolean; talk?: string; ask?: string; autoSend?: string; autoPharm?: number[] };
}
// (34b, 1 Jan 2027) the same rule as the database's dlv_auto_on: 'on' | 'test' (test cards) | anything else = off (pure; tested)
export const dlvAutoOn = (v: unknown, member: unknown) => v === 'on' || (v === 'test' && ['53911657', 'TRIAL-53911657'].includes(String(member || '')));
// ---- Chronic Delivery v3, A-3 (16 Dec 2026): member offers at a safe pace + two reminders ----
// Until the official WhatsApp platform is live the team number sends through WhatsApp Web; thousands of identical messages in a
// day can get the number blocked (that would stop pharmacy passwords, PSP approvals and every other WhatsApp flow). So offers and
// reminders wait in the queue and the Chronic PC gets them only inside the sending hours (default 10:00–20:00 Cairo, not on Fridays),
// at most dailyCap a day (default 300), with a random pause between two (default 30–90 s). Every other WhatsApp message goes first.
// Reminders (Admin can switch them off): no answer 24 h after the offer was sent → reminder 1 with the same link; 48 h → reminder 2;
// 72 h → the case moves to "No reply" (the team calls). Hours are counted without Fridays. Each reminder is queued once per offer
// (ref dlv:<case>:remind<n>:<offer job>) and checked again when the PC takes it (switches, test numbers, opt-out list, still no
// answer, the link still works). A reminder that could not be sent counts as given, so the case still reaches "No reply".
const DLV_PACE_DEF = { dailyCap: 300, sendFrom: 10, sendTo: 20, gapMin: 30, gapMax: 90, noFriday: true, remind: true };
const DLV_MEMBER_PURPOSES = ['dlv_offer', 'dlv_remind', 'dlv_talk'];   // (34b) dlv_talk = the system asks for a missing address / day / time; by its name it goes before reminders and offers (order purpose desc)
// (22o) the team's own notices: they wait when the hour is nearly full, so passwords and members' messages always get through
const WA_LOW_PURPOSES = ['dlv_agent', 'dlv_digest', 'dlv_summary'];   // (28a) the summaries too; an urgent notice (dlv_agent_now) goes with the first ones
export const waReserve = (perHour: number) => Math.max(3, Math.ceil((+perHour || 20) * 0.25));   // the part of the hour kept for urgent messages (pure; tested)
export const waLowOk = (sentH: number, perHour: number) => (sentH || 0) < (+perHour || 20) - waReserve(perHour);   // (31d) offers and reminders too: 20 of them filled an hour, and the members' answers waited 13 minutes
// (22a) a withdrawal ends at 00:05: the member hears it between 9:00 and 22:00 Cairo; the pharmacy and the agent at once (pure; tested)
export const dlvQuiet = (now: number, off: number) => { const h = new Date(now + off).getUTCHours(); return h < 9 || h >= 22; };
// (28a) with the agents' summary on, a member's step messages (sent, ready, dispensed, delivered, rating) also wait for the morning – in the order they were made
// (34b) the automatic send works on a Friday too (a delivery on Saturday), but the member's “sent to the pharmacy” waits for Saturday
const dlvFridaySent = async (): Promise<string[]> => { const now = Date.now(); if (new Date(now + cairoOffsetMs(now)).getUTCDay() !== 5) return []; const o: any = await dlvOfferCfg(); return o.autoSend === 'on' && o.noFriday !== false ? ['dlv_sent'] : []; };
export const dlvHeld = (quiet: boolean, cfg: any) => !quiet ? [] : ['dlv_pulled', ...(cfg?.mode === 'on' && cfg?.memberQuiet !== false ? ['dlv_sent', 'dlv_ready', 'dlv_dispensed', 'dlv_delivered', 'dlv_rating'] : [])];
let digestCfgAt = 0, digestCfgV: any = {};
async function dlvDigestCfg() {   // the PC asks every 5 s: read once a minute
  if (Date.now() - digestCfgAt > 60000) {
    const { data, error } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvDigest').order('seq', { ascending: false }).limit(1);
    if (!error) { digestCfgV = (data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}; digestCfgAt = Date.now(); }
  }
  return digestCfgV;
}
// the pacing settings with their limits (pure; tested)
export function dlvPaceCfg(cfg: any) {
  const n = (v: unknown, d: number, lo: number, hi: number) => { const x = Math.round(Number(v)); return v === null || v === '' || !Number.isFinite(x) ? d : Math.max(lo, Math.min(hi, x)); };
  const from = n(cfg?.sendFrom, DLV_PACE_DEF.sendFrom, 0, 23), to = n(cfg?.sendTo, DLV_PACE_DEF.sendTo, 1, 24), gMin = n(cfg?.gapMin, DLV_PACE_DEF.gapMin, 5, 600);
  return { dailyCap: n(cfg?.dailyCap, DLV_PACE_DEF.dailyCap, 1, 5000), sendFrom: from < to ? from : DLV_PACE_DEF.sendFrom, sendTo: from < to ? to : DLV_PACE_DEF.sendTo,
    gapMin: gMin, gapMax: Math.max(gMin, n(cfg?.gapMax, DLV_PACE_DEF.gapMax, 5, 900)), noFriday: cfg?.noFriday !== false, remind: cfg?.remind !== false };
}
// Cairo's offset from UTC at that moment, in ms (Egypt has summer time) (pure; tested)
export function cairoOffsetMs(ms: number) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  const g = (t: string) => +((p.find((x) => x.type === t) || { value: '0' }).value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute')) - Math.floor(ms / 60000) * 60000;
}
const cairoDayStart = (ms: number, off: number) => Math.floor((ms + off) / 864e5) * 864e5 - off;
const cairoHour = (ms: number) => new Date(ms + cairoOffsetMs(ms)).getUTCHours();
const cairoMonthStart = (y: number, m: number) => { const u = Date.UTC(y, m, 1); return new Date(u - cairoOffsetMs(u)).toISOString(); };   // 00:00 in Cairo on the 1st (m: 0 = January)
// may a member offer / reminder go now? '' = yes, else why not (pure; tested)
export function dlvPaceWhy(p: any, nowMs: number, off: number, sentToday: number, nextAtMs: number) {
  const c = new Date(nowMs + off), h = c.getUTCHours();
  if (p.noFriday && c.getUTCDay() === 5) return 'no member messages on Fridays';
  if (h < p.sendFrom || h >= p.sendTo) return `outside the sending hours (${p.sendFrom}:00–${p.sendTo}:00 Cairo)`;
  if (sentToday >= p.dailyCap) return `today's limit of ${p.dailyCap} member messages is reached`;
  if (nextAtMs && nowMs < nextAtMs) return 'pause between two member messages';
  return '';
}
// hours between two moments, Fridays (Cairo) not counted (pure; tested)
export function hoursExFri(fromMs: number, toMs: number, off: number) {
  let ms = 0, t = fromMs;
  while (t < toMs) { const next = Math.min(cairoDayStart(t, off) + 864e5, toMs); if (new Date(t + off).getUTCDay() !== 5) ms += next - t; t = next; }
  return ms / 3600000;
}
// what the reminders do for one case now: 'r1' | 'r2' | 'no_reply' | '' (pure; tested)
export function dlvRemindStep(c: any, nowMs: number, off: number) {
  if (!c || c.stage !== 'offered' || c.answer_at || !c.offer_sent_at) return '';
  const h = hoursExFri(Date.parse(c.offer_sent_at), nowMs, off), r = +c.reminders || 0;
  const since = c.reminded_at ? hoursExFri(Date.parse(c.reminded_at), nowMs, off) : Infinity;
  if (r === 0) return h >= 24 ? 'r1' : '';
  if (r === 1) return h >= 48 && since >= 20 ? 'r2' : '';
  return h >= 72 && since >= 20 ? 'no_reply' : '';
}
// ---------- (30b, 29 Dec 2026) the offer answered on WhatsApp: 1 home / 2 work / 3 no; reminders every 8 h after the member read it ----------
// Switch: dlvOffer.reply = 'off' (default) | 'test' (the test cards of Admin › WhatsApp & SMS › Member messages) | 'on'. Only an offer whose own message
// carried the three choices works this way (dlv_offer_wa.lang); every other one keeps the 24 / 48 / 72 h above. Buttons need the official
// WhatsApp platform, so the member sends the number; the link stays in the message.
export const dlvReplyOn = (cfg: any, member: unknown, testCards: string[]) => cfg?.reply === 'on' || (cfg?.reply === 'test' && !!member && (testCards || []).includes(dlvCardOf(member)));
// (30c) a TRIAL offer of the test card: a case whose member is 'TRIAL-<card>' (made only by dlv_trial_open). The database never lets it reach a pharmacy or a pull.
export const dlvIsTrial = (c: any) => /^TRIAL-\d{4,12}$/.test(String(c?.member ?? ''));
export const dlvCardOf = (member: unknown) => String(member ?? '').replace(/^TRIAL-(?=\d{4,12}$)/, '');
export const DLV_TRIAL_MARK = '🧪 تجربة – مش عرض حقيقي\n';
// minutes between the steps of a trial's reminders (10 … 480); every other case: the 8 hours, whatever is written on it (pure; tested)
export const dlvEveryH = (c: any) => { const m = dlvIsTrial(c) ? +(c.checks?.trial?.every) : 0; return m >= 10 && m <= 480 ? m / 60 : DLV_FAST.every; };
// (31a, 30 Dec 2026) dlvOffer.oneRemind: the 8-hour reminders are the only ones. The 24 / 48 / 72 h above stay in the code but never run, and a member
// for whom the answers are not on (reply 'test' / 'off') gets no reminder at all. Not set = as before.
export const dlvOneRemind = (cfg: any) => cfg?.oneRemind === true;
export const DLV_FAST = { every: 8, max: 2, from: 9, to: 22, undelivered: 24 };
// may a message of these reminders go now? 09:00–22:00 Cairo, never on a Friday when the Admin keeps Fridays free ('' = yes) (pure; tested)
export function dlvFastWhy(p: any, nowMs: number, off: number) { return p.noFriday && new Date(nowMs + off).getUTCDay() === 5 ? 'no member messages on Fridays' : dlvQuiet(nowMs, off) ? 'quiet hours (22:00–9:00 Cairo)' : ''; }
// the next step for one case now: 'r1' | 'r2' | 'no_reply' | 'undelivered' | '' (pure; tested). w = its dlv_offer_wa row. The hours count from "read",
// else from "delivered" (read receipts switched off), else – when the PC never told anything – from the send. On no phone after 24 h: a person calls.
export function dlvFastStep(c: any, w: any, nowMs: number, off: number, p: any) {
  if (!c || c.stage !== 'offered' || c.answer_at || !c.offer_sent_at || !w || dlvFastWhy(p, nowMs, off)) return '';
  const h = (t: unknown) => (nowMs - Date.parse(String(t))) / 3600000, every = dlvEveryH(c);
  if (w.replied_at) return w.asked_at && w.asked_at === w.replied_at && h(w.asked_at) >= every ? 'unclear' : '';   // "ok", asked for 1 / 2 / 3, then nothing: a person calls
  const r = +c.reminders || 0, base = w.read_at || w.delivered_at || (w.ack == null ? c.offer_sent_at : null);
  // "on no phone" only when the PC looked at this very message again after those 24 h (it may have been off meanwhile)
  if (r === 0) return !base ? (h(c.offer_sent_at) >= DLV_FAST.undelivered && (Date.parse(w.looked_at) || 0) >= Date.parse(c.offer_sent_at) + DLV_FAST.undelivered * 3600000 ? 'undelivered' : '') : h(base) >= every ? 'r1' : '';
  if (h(c.reminded_at || c.offer_sent_at) < every) return '';
  return r < DLV_FAST.max ? 'r2' : 'no_reply';
}
const dlvEnMonth = (cycle: unknown) => new Date(Date.UTC(+String(cycle).slice(0, 4), +String(cycle).slice(5, 7) - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
const dlvFirst = (c: any) => String(c?.member_name || '').trim().split(/\s+/)[0] || '';
export const DLV_CHOICES: Record<string, string> = { ar: 'ابعت رقم الاختيار:\n1️⃣ أيوه وصّلوه البيت\n2️⃣ وصّلوه الشغل\n3️⃣ لا شكراً', en: 'Reply with the number:\n1️⃣ Yes, deliver home\n2️⃣ Deliver to work\n3️⃣ No, thanks' };
// the offer with the three choices (pure; tested). It is the caption of the PDF: under 1,024 characters
export function dlvAskText(c: any, link: string, lang: string, free: boolean, contact = '') {
  const n = dlvFirst(c), soon = (c.items || []).filter((i: any) => i.ends_soon && i.cov_end).slice(0, 3);
  if (lang === 'en') return [`Hi${n ? ' ' + n : ''} 👋`, `Your ${dlvEnMonth(c.cycle)} monthly medicine is ready to be delivered to you${free ? ' for free' : ''} – at home or at work, no pharmacy visit needed. The details are in the attached file.`,
    ...soon.map((i: any) => `⚠️ The approval of ${String(i.medicine).slice(0, 60)} ends on ${dlvDmy(i.cov_end)} – we will help you renew it.`),
    '', 'Would you like us to deliver it?', DLV_CHOICES.en, '', 'Or choose the day and the time here:', link, '', `Questions: chronic medication team on WhatsApp ${(contact.match(/01[0125]\d{8}/) || [DLV_HELP_WA])[0]}`, 'Sarwa Life Insurance – Chronic medication team'].join('\n');
  return [`أهلاً${n ? ' أ/ ' + n : ''} 👋`, `علاجك الشهري لشهر ${dlvMonthAr(String(c.cycle))} جاهز نوصّله لحد عندك${free ? ' مجاناً' : ''} – في البيت أو في الشغل، من غير ما تروح الصيدلية. التفاصيل في الملف المرفق.`,
    ...soon.map((i: any) => `⚠️ موافقة ${String(i.medicine).slice(0, 60)} بتنتهي يوم ${dlvDmy(i.cov_end)} – هنساعدك تجدّدها.`),
    '', 'تحب نوصّله؟', DLV_CHOICES.ar, '', 'أو اختار اليوم والمعاد من هنا:', link, '', contact || `للاستفسار: واتساب فريق الأدوية المزمنة ${DLV_HELP_WA}`, `فريق رعاية الأمراض المزمنة – ${CO_AR_SRV}`].join('\n');
}
export function dlvAskAgainText(c: any, link: string, n: number, lang: string, free: boolean) {   // reminder 1 / 2 (pure; tested)
  const f = dlvFirst(c);
  if (lang === 'en') return [`Hi${f ? ' ' + f : ''} 👋`, n === 1 ? `A quick reminder: your ${dlvEnMonth(c.cycle)} medicine is ready, and we can deliver it to you${free ? ' for free' : ''}.` : `This is our last reminder about delivering your ${dlvEnMonth(c.cycle)} medicine.`, '', DLV_CHOICES.en, '', 'Or from here:', link, '', 'No more messages? Send: stop', 'Sarwa Life Insurance'].join('\n');
  return [`أهلاً${f ? ' أ/ ' + f : ''} 👋`, n === 1 ? `بنفكّرك إن علاجك لشهر ${dlvMonthAr(String(c.cycle))} جاهز، ونقدر نوصّله لحد عندك${free ? ' مجاناً' : ''}.` : `ده آخر تذكير بخصوص توصيل علاجك لشهر ${dlvMonthAr(String(c.cycle))}.`, '', DLV_CHOICES.ar, '', 'أو من هنا:', link, '', 'لو مش عايز رسايل تانية ابعت: إيقاف', CO_AR_SRV].join('\n');
}
// what the member wrote, only when the WHOLE message is one of the known answers: 1 | 2 | 3 | 'ok' (تمام / 👍: asked again) | 'stop' | 0 (pure; tested)
const DLV_WORDS: [number | string, RegExp][] = [
  [1, /^(?:1|ايوه|ايوا|اه|نعم|موافق|موافقه|وصلوه|وصلوه البيت|ايوه وصلوه|ايوه وصلوه البيت|البيت|yes|yes please|yes deliver|yes deliver home|home)$/], [2, /^(?:2|وصلوه الشغل|ايوه الشغل|الشغل|شغل|work|deliver to work|yes work)$/],
  [3, /^(?:3|لا|لا شكرا|شكرا لا|مش محتاج|مش محتاجه|مش عايز|مش عايزه|no|no thanks|no thank you)$/], ['stop', /^(?:ايقاف|وقف|وقف الرسايل|ايقاف الرسايل|stop|unsubscribe)$/]];
const dlvPlain = (t: unknown) => WI_DIG(t).toLowerCase().replace(/[\u064B-\u0652\u0640\u200e\u200f\ufe0f\u20e3]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200d]/gu, (ch) => /\d/.test(ch) ? ch : ' ').replace(/[!.،,؛;:()\-–_*"']+/g, ' ').replace(/\s+/g, ' ').trim();
// (32b) more ways to say it, only where the follow-up calls are on (more = true): still the WHOLE message, but for polite words around it. 'self' = "I collect it myself"
const DLV_POLITE = '(?:شكرا(?: (?:جزيلا|ليك|ليكم|لكم|يا فندم))?|متشكر(?:ه|ين)?|خلاص|لو سمحت(?:وا|م|ي)?|من فضلك(?:م)?|معلش|يا فندم|حضرتك|اسف|please|pls|thanks?|thank you|thx)', DLV_POLITE_1 = new RegExp('^' + DLV_POLITE + ' '), DLV_POLITE_2 = new RegExp(' ' + DLV_POLITE + '$');
const DLV_MORE: [number | string, RegExp][] = [
  ['stop', /^(?:اوقف|اوقفوا|وقفوا|وقفو|ايقاف|وقف)(?: (?:ال)?(?:رسايل|رسائل)(?: دي)?)?$|^(?:اوقف|اوقفوا|وقفوا|ايقاف|وقف) (?:ال)?ارسال(?: (?:ال)?(?:رسايل|رسائل))?$|^(?:بطلوا|كفايه) (?:ال)?(?:رسايل|رسائل)(?: دي| بقي)?$|^لا (?:اريد|ارغب في) (?:ال)?(?:رسايل|رسائل)(?: اخري)?$|^(?:مش )(?:عايز|عايزه|عاوز|عاوزه) (?:ال)?(?:رسايل|رسائل)(?: (?:تاني|تانيه|منكم|دي))?$|^(?:ما? ?)?(?:تبعتوش|تبعتوليش)(?: (?:لي|ليا))? (?:(?:ال)?(?:رسايل|رسائل)(?: تاني| تانيه)?|تاني)$|^(?:stop|no more) (?:(?:sending )?(?:me )?(?:messages|messaging)|sending)$|^(?:don ?t|do not) (?:send (?:me )?(?:any |more |any more )?messages|message me|text me)(?: again| anymore| any more)?$/],
  [3, /^(?:لا )?(?:مش (?:لازم|عاوز|عاوزه|محتاجين|عايزين)|بلاش|لا داعي|مالوش لزوم|مالهوش لزوم|ملوش لزوم|not needed|no need|(?:i )?(?:don ?t|do not) need(?: it)?)$|^(?:لاء|لا (?:اريد|ارغب)|غير محتاجه?)$|^(?:لا )?مش (?:محتاج|محتاجه|عايز|عايزه|عاوز|عاوزه)(?: (?:دلوقتي|حاليا|الشهر ده))?$|^(?:لا )?مش (?:محتاج|محتاجه|عايز|عايزه|عاوز|عاوزه) (?:ال)?توصيل$/],
  ['self', /^(?:لا )?(?:و)?(?:انا )?(?:(?:سوف |س|ه)?(?:اقوم|قوم) ?(?:بصرفه|بالصرف|بصرف (?:ال)?(?:علاج|دواء|دوا))|(?:س|ه)ا?(?:صرف|خد|جيب|شتري)(?:ه|ها|هم)?(?: (?:ال)?(?:علاج|دواء|دوا|ادويه))?|(?:اشتريت|جبت|صرفت|استلمت)(?:ه|ها|هم)?(?: (?:ال)?(?:علاج|دواء|دوا|ادويه))?) (?:بنفسي|انا)$/]];
// (32b) why the member does not need it, in words that need no answer: a CLOSED list of short reasons (price, has it, bought it, travels, the doctor changed it, next month), alone or two of them
// together. One word more – a side effect, a question, a wish, a complaint, anything not in the list – and a person reads it on a ticket, as before (pure; tested)
const DLV_MED = '(?:ال)?(?:علاج|دوا|دواء)';
const DLV_WHY = new RegExp('^(?:و|لان |لاني |عشان |علشان |because |as )?(?:' + [
  '(?:(?:ال)?سعر(?:ه|ها)? |' + DLV_MED + ' )?غاليه?(?: (?:عليا|عليه|اوي|قوي|جدا|شويه))*', '(?:انا )?(?:لسه )?عندي (?:منه|منها|منهم|كميه|مخزون|' + DLV_MED + ')(?: (?:كفايه|لسه|كتير|زياده|مكفي|يكفي|مكفيني|الشهر ده))*',
  '(?:' + DLV_MED + ' )?(?:متوفر|موجود) عندي', '(?:انا )?مسافره?(?: (?:الشهر ده|بره مصر|برا مصر|بره|دلوقتي|حاليا))?', '(?:انا )?(?:اشتريت|جبت|صرفت)(?:ه|ها|هم| ' + DLV_MED + ')(?: (?:من (?:ال)?صيدليه(?: (?:تانيه|اخري))?|من بره|الشهر ده|خلاص))?',
  '(?:ال)?(?:دكتور|دكتوري|طبيب) (?:غير|وقف|بدل)(?:ه|ها|لي|هولي)?(?: ' + DLV_MED + ')?', '(?:انا )?(?:غيرت|بدلت|وقفت|بطلت) ' + DLV_MED, DLV_MED + ' اتغير', '(?:ال)?شهر (?:الجاي|القادم)',
  '(?:it s |its |too |very |so )*expensive', '(?:i )?(?:already )?(?:have|got|bought) (?:it|some|enough)(?: already)?', '(?:i m |i am |im )?travell?ing(?: this month)?', '(?:the |my )?doctor (?:has )?changed (?:it|the medicine)', '(?:the |my )?medicine (?:has )?changed', '(?:i )?stopped (?:it|the (?:medicine|treatment))', 'next month'].join('|') + ')(?: |$)');
export function dlvPlainWhy(t: unknown): boolean {
  const s = String(t ?? ''); let x = dlvPlain(s), n = 0; if (!x || x.length > 80 || /[?؟]/.test(s)) return false;
  x = x.replace(/(?:^| )(?:مش (?:محتاج|عايز|عاوز)(?:ه|ها)?|غير محتاجه?)(?: (?:(?:ال)?توصيل|دلوقتي|حاليا|الشهر ده))?(?= |$)|(?:^| )(?:i )?(?:don ?t|do not|no) (?:need|want)(?: it)?(?= |$)/g, ' ').replace(/ +/g, ' ').trim();
  for (let i = 0; i < 6 && x; i++) { const y = x.replace(DLV_POLITE_1, '').replace(DLV_POLITE_2, '').replace(new RegExp('^' + DLV_POLITE + '$'), ''), z = y.replace(DLV_WHY, ''); if (z !== y) n++; if (z === x) return false; x = z.trim(); }
  return !x && n > 0;
}
export function dlvAnswerOf(t: unknown, more = false): number | string {
  const x = dlvPlain(t); for (const [v, re] of DLV_WORDS) if (re.test(x)) return v; if (wiIsAck(t)) return 'ok'; if (!more || x.length > 80 || /[?؟]/.test(String(t ?? ''))) return 0;
  let k = x; for (let i = 0; i < 3; i++) k = k.replace(DLV_POLITE_1, '').replace(DLV_POLITE_2, '');
  for (const [v, re] of [...DLV_WORDS.filter(([v]) => v === 3 || v === 'stop'), ...DLV_MORE]) if (!/^\d$/.test(k) && re.test(k)) return v; return 0;
}
// (33a) the number of a choice in more ways: "رقم 1", "الاختيار 1", "1 شكرا", "تمام 1", "1 وصلوه البيت", "الاول". Still the WHOLE message; two numbers, a question or one word more = '' (pure; tested).
// step: '' = the offer itself (also "ايوه شكرا", "توصيل للبيت") | 'reason' | 'window' (digits only: "واحد" may be an hour). Never for the address: there "رقم 1" is a building
const DLV_YES = '(?:ايوه|ايوا|نعم|موافقه?|تمام|ماشي|حاضر|طيب|اوك|اوكي|ok|okay|yes)', DLV_PICK = '(?:(?:ال)?(?:رقم|اختيار|خيار)|(?:ه|ب|انا )?(?:ا?ختار|اخترت)|number|no|option|choice)';
const DLV_ORD: [string, RegExp][] = [['1', /^(?:(?:(?:ال)?(?:اختيار|خيار|رقم) )?(?:واحد|الاول)|اول (?:واحد|اختيار|خيار)|one|first|the first)$/], ['2', /^(?:(?:(?:ال)?(?:اختيار|خيار|رقم) )?(?:اتنين|اثنين|التاني|الثاني)|(?:تاني|ثاني) (?:واحد|اختيار|خيار)|two|second|the second)$/], ['3', /^(?:(?:(?:ال)?(?:اختيار|خيار|رقم) )?(?:تلاته|ثلاثه|التالت|الثالث)|(?:تالت|ثالث) (?:واحد|اختيار|خيار)|three|third|the third)$/]];
const DLV_WHERE: [string, RegExp][] = [['1', /^(?:(?:ايوه |نعم )?(?:عايز(?:ه|ين)? )?(?:توصيل|وصلوه|توصله|يوصل)? ?(?:علي |في |ل|ع )?(?:ال|ل)?(?:بيت|منزل)|(?:deliver )?(?:to )?(?:my )?home)$/], ['2', /^(?:(?:ايوه |نعم )?(?:عايز(?:ه|ين)? )?(?:توصيل|وصلوه|توصله|يوصل)? ?(?:علي |في |ل|ع )?(?:(?:ال|ل)?شغل|(?:ال|ل)عمل)|(?:deliver )?(?:to )?(?:my )?work)$/]];
export function dlvChoice(t: unknown, step = ''): string {
  const s = String(t ?? ''), x = dlvPlain(s); if (!x || x.length > 60 || /[?؟]/.test(s) || step === 'address' || /(?:^| )(?:خلاص|معلش|اسف)(?: |$)/.test(x)) return '';   // "yes, done already", "sorry, …" are no choice
  if (/(?:^|\s)no\s*[,،;؛:!\-–\n]\s*[12١٢]/i.test(s)) return '';   // "No, 1" is not "no. 1"
  let k = x.replace(/ و ?(?=شكرا|متشكر)/g, ' '); for (let i = 0; i < 3; i++) k = k.replace(DLV_POLITE_1, '').replace(DLV_POLITE_2, '');
  const m = new RegExp('^(?:' + DLV_YES + ' )?(?:' + DLV_PICK + ' ?){0,3}([1-6])(?: ' + DLV_YES + ')?(?: (.+))?$').exec(k);
  if (m && m[1] === '3' && /^(?:ايوه|ايوا|نعم|موافقه?|yes) | (?:ايوه|ايوا|نعم|موافقه?|yes)$/.test(k)) return '';   // "yes 3" says two things
  if (m) { if (!m[2]) return step === 'window' || step === 'day' || +m[1] <= 3 ? m[1] : ''; return step === '' && (DLV_WHERE.some(([d, r]) => d === m[1] && r.test(m[2])) || (m[1] === '3' && /^(?:لا|لاء|no)$/.test(m[2]))) ? m[1] : ''; }
  if (step === 'window' || step === 'day') return ''; const o = DLV_ORD.find(([, r]) => r.test(k)); if (o) return o[0]; if (step) return '';
  if (/^في /.test(k)) return '';   // "at work" may be where the member is now
  const w = DLV_WHERE.find(([, r]) => r.test(k)); if (w) return w[0]; const y = k !== x ? DLV_WORDS.find(([v, r]) => (v === 1 || v === 2) && r.test(k)) : null; return y ? String(y[0]) : '';
}
// a map link the member sent (Google Maps), or '' ; an address = enough words, not a question (pure; tested)
const dlvMapIn = (t: unknown) => (String(t ?? '').match(/https:\/\/(?:maps\.google\.com\/|www\.google\.com\/maps|google\.com\/maps|maps\.app\.goo\.gl\/|goo\.gl\/maps\/)[^\s<>"']{0,280}/) || [''])[0];
// it must look like one: a street / building / area word, and no refusal, "later" or request in it – anything else goes to a person
const DLV_ADDR = /(^| )(?:و|ب|في )?(?:ال)?(?:شارع|ش|عماره|عمارات|برج|مبني|دور|طابق|شقه|فيلا|ميدان|حي|كمبوند|مدينه|منطقه|حاره|مجاوره|بلوك|ابراج|امام|قدام|جنب|خلف|بجوار|متفرع|street|st|building|bldg|floor|flat|apartment|apt|villa|compound|tower|road|rd|square|district|block)( |\d|$)/;
const DLV_NOT_ADDR = /(^| )(?:لا|مش|خلاص|بعدين|هبعت\S*|ابعت\S*|بعت\S*|لما|ليه|كلم\S*|اتصل\S*|عندكم|نفس|عايز\S*|عاوز\S*|محتاج\S*|مستني\S*|الغي|الغيه|الغوه|الغوا|الغاء|الغيت|تلغي|تلغوه|يتلغي|بكره|علاج\S*|العلاج|الدواء|الدوا|دواء|not|dont|don't|later|call|same|cancel|want|need|medicine|why|when|how)( |$)/;
// more words of a refusal, a question or a complaint (30e, from the review): never an address, never answered by the machine
const DLV_NOT_ADDR2 = /(^| )(?:كنسل\S*|بلاش|ما?ينفعش|مفيش|ولا واحد|غيرت|غيروا|اتغير|صرفته|جبته|اشتريته|اخدته|هاخد\S*|اخده|هياخد\S*|هجيب\S*|اجيب\S*|هاجي|هروح|بنفسي|بره|هل|احذف\S*|امسح\S*|مبقتش|ماعاد\S*|مبقاش|هستلم\S*|استلم\S*|مسافر\S*|ما?توصلوش|ما?تبعت\S*|نقلت|المندوب|مين|بكام|امتي|ازاي|انهي|فين|مجاني|مجانا|يكلمني|رنوا|رن|زعلان\S*|زفت|سيئه|عايزين|bought|changed|nobody|none|who|what|where|free|pick|don t|do not|no thanks?|i am|i m|i will|i ll|anymore|any more|msh|mesh|mish|la2|kalem\S*|kalmoni)( |$)/;
// harmless words that hold one of them: "بطرس غالي", "العلاج الطبيعي", "رن الجرس", "العنوان اتغير", "chocolate"
const dlvNotAddr = (t: unknown) => { const x = String(t ?? '').replace(/بطرس\s+غالي|(?:ال)?علاج\s+(?:ال)?طبيعي|رن(?:وا)?\s+(?:ال)?جرس|(?:نقلت|غيرت)\s+العنوان|العنوان\s+اتغير/g, ' ').replace(/\bi am (?:in|at)\b|\bfree zone\b/gi, ' ').replace(/\b(?!later?\b)[a-z]*late[a-z]*\b/gi, ' '), k = dlvPlain(x); return DLV_NOT_ADDR.test(k) || DLV_NOT_ADDR2.test(k) || wiProblem(x); };
export const dlvAddressOk = (t: unknown) => { const x = String(t ?? '').replace(/\s+/g, ' ').trim(), k = dlvPlain(x); return DLV_ADDR.test(k) && !dlvNotAddr(x) && x.length >= 8 && x.length <= 300 && !/[?؟<>]/.test(x) && !/https?:/i.test(x) && x.split(' ').length >= 2 && (x.match(/\p{L}/gu) || []).length >= 5 && !wiIsAck(x) && !dlvAnswerOf(x); };
// (30e) a day or an hour written beside the address ("… بكره الساعه 10") is not part of it: { addr, time } (pure; tested). Only a whole phrase at the
// start or the end of a line, and never after a word that makes it a name or a number of the place ("ميدان الساعة 5", "شارع أبو بكر", "الدور 3").
// What is not surely a time stays in the address: the member reads the address back in our answer.
const DLV_T_WD = '(?:(?:ال)?(?:سبت|حد|احد|اتنين|اثنين|تلات|ثلاثاء|اربع|اربعاء|خميس|جمعه))', DLV_T_N = '(?:[0-9]{1,2}|واحده|اتنين|تلاته|اربعه|خمسه|سته|سبعه|تمانيه|تسعه|عشره|حداشر|اتناشر)';
const DLV_T_DAY = '(?:(?:يوم )?(?:بعد )?(?:بكره|بكرا|باكر|غدا|النهارده|النهاردا|انهارده)|يوم ' + DLV_T_WD + '(?: (?:الجاي|القادم))?|' + DLV_T_WD + ' (?:الجاي|القادم)|tomorrow|tonight|on (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))';
const DLV_T_PART = '(?:(?:بعد |قبل |في )?(?:الصبح|صباحا|الضهر|الظهر|العصر|المغرب|العشا|العشاء|مساء|بليل|بالليل)|(?:in the )?(?:morning|afternoon|evening))', DLV_T_SOFT = '(?:(?:بعد|قبل) (?:الضهر|الظهر|العصر|المغرب|العشا|العشاء))';
const DLV_T_HOUR = '(?:(?:(?:بعد|قبل|من|علي|at|after|before) )?(?:الساعه|ساعه) (?:' + DLV_T_N + '|[0-9]{3,4})(?: (?:ونص|ونصف|وربع|وتلت|الا ربع|الا تلت))?(?: (?:ل|لحد|الي|للساعه|لغايه)(?: الساعه)? ' + DLV_T_N + ')?(?: (?:ص|م))?|من ' + DLV_T_N + ' (?:ل|لحد|الي|لغايه) ' + DLV_T_N + '|(?:(?:at|after|before) )?[0-9]{1,4} ?(?:am|pm)|' + DLV_T_N + ' ' + DLV_T_PART + ')';
const DLV_TIME = new RegExp('^(?:(?:ممكن|ياريت|يا ريت|المعاد|الوقت|وابعتوه) )?(?:(?:' + DLV_T_DAY + '|(?:بكر|اليوم|today|' + DLV_T_WD + ')(?= (?:' + DLV_T_HOUR + '|' + DLV_T_PART + ')(?: |$)))(?: ' + DLV_T_HOUR + ')?(?: ' + DLV_T_PART + ')?|' + DLV_T_HOUR + '(?: ' + DLV_T_PART + ')?(?: ' + DLV_T_DAY + ')?|' + DLV_T_SOFT + ')(?: (?:ان شاء الله|لو سمحت|من فضلك|تقريبا|please))?$'), DLV_PART_ONLY = new RegExp('^' + DLV_T_PART + '$');
const DLV_T_EXCEPT = /^(?:الا|ماعدا|عدا|غير|مش|اجازه|except|but|not)$/;   // "any day except Friday": the opposite of a wish, nothing is cut
const DLV_NAME_BEFORE = /^(?:(?:و|ب|في)?(?:ال)?(?:شارع|ش|ميدان|عماره|عمارات|برج|مبني|دور|طابق|شقه|فيلا|حي|بلوك|مجاوره|رقم|قطعه|مدخل)|محطه|كوبري|مسجد|جامع|مدرسه|كافيه|مول|محل|قهوه|عند|جنب|قدام|امام|خلف|بجوار|ابو|ابي|ابن|سيدي|كيلو|اخبار|جريده|street|st|building|bldg|floor|flat|apartment|apt|villa|tower|road|rd|square|block|no|number)$/;
export function dlvSplitTime(t: unknown): { addr: string; time: string } {
  const out: string[] = [], time: string[] = []; let last = '';   // the last word kept so far, also of the line before
  for (const line of String(t ?? '').slice(0, 1000).split(/\r?\n/)) {
    let w = line.trim().split(/\s+/).filter(Boolean); const plain = () => w.map((x) => dlvPlain(x).replace(/ /g, '')), say = (a: string[]) => a.filter(Boolean).join(' ');
    let k = plain();
    if (DLV_PART_ONLY.test(say(k)) && !DLV_NAME_BEFORE.test(last)) { time.push(w.join(' ')); continue; }
    for (let i = Math.max(0, w.length - 10); i < w.length; i++) if (k[i] && DLV_TIME.test(say(k.slice(i)))) {
      if (DLV_T_EXCEPT.test(k.slice(0, i).filter(Boolean).pop() || '')) break;
      if (DLV_NAME_BEFORE.test(k.slice(0, i).filter(Boolean).pop() || last)) { if (/^(?:ال)?ساعه$/.test(k[i])) break; continue; }   // "ميدان الساعة 5 …": the name of the place, nothing is cut
      time.push(w.slice(i).join(' ')); w = w.slice(0, i); break;
    }
    k = plain();
    for (let j = Math.min(10, w.length - 1); j > 0; j--) if (k[j - 1] && DLV_TIME.test(say(k.slice(0, j))) && !DLV_NAME_BEFORE.test(last)) { time.push(w.slice(0, j).join(' ')); w = w.slice(j); break; }
    const s = w.join(' ').replace(/^[\s،,\-–.;:]+|[\s،,\-–;:]+$/g, ''); if (s) { out.push(s); last = plain().filter(Boolean).pop() || last; }
  }
  return { addr: out.join(' ').trim(), time: time.join(' ').trim() };
}
// a question, a refusal, a problem, "later" or a request: a person answers, the same question is not asked again
const dlvForPerson = (t: unknown) => { const x = String(t ?? ''); return x.length > 300 || /[?؟]/.test(x) || /https?:/i.test(x) || dlvNotAddr(x) || dlvAnswerOf(x) === 3; };
// only the inside of a building ("عمارة 10 الدور 3"): half an address – never saved alone
const DLV_UNIT = /^(?:(?:و|ب|في)?(?:ال)?(?:عماره|دور|طابق|شقه|رقم|مدخل|برج|مبني|اول|تاني|ثاني|تالت|ثالث|رابع|خامس|سادس|سابع|ثامن|تامن|تاسع|عاشر|حادي|عشر|ارضي|اخير|علوي|يمين|شمال|باب|مكتب)|building|bldg|floor|flat|apartment|apt|office|door|ground|first|second|third|fourth|fifth|sixth|no|number|[0-9]+(?:st|nd|rd|th|[a-zا-ي])?|[a-zا-ي])$/;
// words that name a place: a known area, or a street / landmark word. Only such an earlier message is joined with the next one ("hello" + "building 10" is not an address)
const DLV_AREA = /(^| )(?:في )?(?:المعادي|معادي|مدينه نصر|مصر الجديده|التجمع|القاهره الجديده|الرحاب|مدينتي|الشروق|العبور|مدينه بدر|المقطم|حلوان|الزمالك|وسط البلد|جاردن سيتي|المنيل|شبرا|عين شمس|حدايق|حدائق|القبه|الزيتون|المرج|الدقي|المهندسين|العجوزه|الهرم|فيصل|امبابه|اكتوبر|زايد|العباسيه|الضاهر|السيده زينب|المطريه|النزهه|الاسكندريه|اسكندريه|سموحه|سيدي بشر|سيدي جابر|ميامي|العجمي|طنطا|المنصوره|الزقازيق|بنها|الاسماعيليه|السويس|بورسعيد|دمياط|الفيوم|بني سويف|المنيا|اسيوط|سوهاج|قنا|الاقصر|اسوان|الغردقه|maadi|nasr city|heliopolis|new cairo|tagamoa|rehab|madinaty|shorouk|obour|mokattam|helwan|zamalek|downtown|dokki|mohandessin|agouza|haram|faisal|october|zayed|alexandria)( |$)/;
const dlvPlace = (t: unknown) => { const k = dlvPlain(t); return DLV_AREA.test(k) || (DLV_ADDR.test(k.split(' ').filter((w) => !DLV_UNIT.test(w)).join(' ')) && k.split(' ').length >= 2); };
// "this is my location" beside a map link says nothing more than the link
const DLV_PIN_WORD = /^(?:ده|دا|دي|هذا|هو|هي|اهو|و|(?:و|في|ب)?(?:ال)?(?:لوكيشن|لوكشن|موقع|عنوان|مكان|خريطه|شغل|بيت)|موقعي|عنواني|مكاني|علي|بتاعي|location|my|this|is|the|here|map|address|home|work)$/;
const dlvUnitsOnly = (t: unknown) => dlvPlain(t).split(' ').filter(Boolean).every((w) => DLV_UNIT.test(w));
// (31d) "19شارع.عدلى.عمارة5": the same words with their spaces back (dots, slashes and numbers that touch a word). A number (10.30, 5/3), a link or an e-mail stays as it is (pure; tested)
export const dlvSpaced = (t: unknown) => { const s = String(t ?? ''); if (/@|https?:|www\.|\.(?:com|net|org|eg)(?:[^a-z]|$)/i.test(s)) return s;
  return s.replace(/(\p{L}\p{M}*)[._/\\|،,-]+(?=[\p{L}\p{Nd}])/gu, '$1 ').replace(/(\p{Nd})[._/\\|،,-]+(?=\p{L})/gu, '$1 ').replace(/(\p{Nd})(?=[\u0621-\u064A])/gu, '$1 ').replace(/([\u0621-\u064A]\p{M}*)(?=\p{Nd})/gu, '$1 ')
    .replace(/([a-z]{4,})(?=\d)/gi, '$1 ').replace(/(\d)(?=(?:street|building|floor|flat|apartment|villa|tower|road)(?![a-z]))/gi, '$1 ').replace(/(^|\s)((?:ال)?شارع)(?=[\u0621-\u064A]{3})/g, '$1$2 '); };
// what was put back together must be an address beyond doubt: EVERY word is a known part of one – a number, a building word, a known area, a street or landmark
// word and the name after it. One word that is not ("sold", "how much", "enough for 3 months") and it is asked again, as before. No list of refusals can be complete
const DLV_ST = /^(?:و|ب|في)?(?:ال)?(?:شارع|ش|ميدان|حاره|street|st|road|rd|square)$/, DLV_NEAR = /^(?:و)?(?:امام|قدام|جنب|خلف|بجوار|متفرع)$/, DLV_MARK = /^(?:ال)?(?:بنك|مسجد|جامع|كنيسه|مدرسه|مستشفي|صيدليه|محطه|كوبري|مول|سنتر|كافيه|نادي)$/;
const DLV_PART = /^(?:و|ب|في)?(?:ال)?(?:حي|كمبوند|مجاوره|مجموعه|مرحله|بلوك|ابراج|برج|فيلا|عمارات|villa|tower|compound|district|block|group|bldg)$/;   // never with a free word after them ("villa sold")
const DLV_SENTENCE = /(^| )(?:لا|لاء|مش|انا|احنا|كنت|لسه|ممكن|عشان|علشان|اللي|بس|كام|يوم|كفايه|غلط|(?:ال)?قديم\S*|شكرا|معرف\S*|مافيش|نسي\S*|(?:ال)?(?:تاني|تانيه|ثاني|ثانيه)|غير\S*|ايه|اسمه|مجهول|مقفول\S*|قافل\S*|مكسر|مقطوع|فاضي\S*|بعن\S*|سبن\S*|سبت\S*|ات(?:باع|هد|اجر)\S*|(?:ا?ت|ا?نت|ن|ي|ا)?نقل\S*|\S*(?:توصيل|وصلو)\S*|\S*عزل(?:نا|ت|وا)|no|not|old|new|wrong|sold|refuse\S*|skip|stop|moved?|left|leave|died|dead|closed?|empty|another|other|which|unknown|forgot|expensive|to|my|him|we|i)( |$)/;
const dlvSureAddr = (t: unknown) => { let k = dlvPlain(t); if (/\d{7,}/.test(k.replace(/(\d)[\s./-]+(?=\d)/g, '$1'))) return false;   // a phone or a card number, also written in groups
  k = k.replace(/^(?:العنوان|عنواني|address) /, '').replace(/مصر القديمه|الشيخ زايد|sheikh zayed/g, '#'); for (let i = 0; i < 6 && DLV_AREA.test(k); i++) k = k.replace(DLV_AREA, '$1#$2'); k = k.replace(/(^| )(?:القاهره|الجيزه|مصر|cairo|giza)(?= |$)/g, '$1#').replace(/# (?:الجديده|الجديد)(?= |$)/g, '#');
  const w = k.split(' '), num = (x: string) => /^\d+[a-zا-ي]?$/.test(x), known = (i: number) => w[i] === '#' || num(w[i]) || [DLV_ST, DLV_NEAR, DLV_MARK, DLV_PART].some((r) => r.test(w[i])) || /^(?:و|في|ب)$/.test(w[i]) || (/^(?:no|رقم)$/.test(w[i]) ? num(w[i + 1] || '') : DLV_UNIT.test(w[i]));
  for (let i = 0; i < w.length; i++) { if (!known(i)) return false; let from = i + 1; const near = DLV_NEAR.test(w[i]);
    if (near) { if (w[from] === 'من' && /متفرع$/.test(w[i])) from++; if (DLV_MARK.test(w[from] || '')) from++; }   // "beside the X school": only a landmark with such a word before it has a name
    else if (!DLV_ST.test(w[i])) continue;
    else if (/^(?:تاني|ثاني)$/.test(w[from] || '')) return false;   // "another street", not "the second floor"
    let j = from; while (j < w.length && !known(j)) j++;
    // the name: one word, or two or three Arabic ones when something known comes after them ("طلعت حرب وسط البلد"); a name with ال is one word (النيل), but for titles (الملك فيصل)
    if (j - from > (j < w.length && /^[ء-ي]/.test(w[from]) && !/^ال(?!ملك|شيخ|دكتور|شهيد|سيد|حاج|امام|مشير|لواء|عميد|نبي|اميره?$)/.test(w[from]) ? 3 : 1) || DLV_SENTENCE.test(w.slice(from, j).join(' '))) return false; i = j - 1; }
  const st = w.some((x) => DLV_ST.test(x)), ar = w.includes('#'), n = w.some(num); return (st && (n || ar)) || (ar && n); };
// the kinds of building words in a text: "عمارة 5" and "برج 12" are the same kind
const DLV_KINDS: [string, RegExp][] = [['b', /^(?:و|ب|في)?(?:ال)?(?:عماره|عمارات|برج|مبني|فيلا|building|bldg|tower|villa)$/], ['f', /^(?:و|ب|في)?(?:ال)?(?:دور|طابق|floor)$/], ['a', /^(?:و|ب|في)?(?:ال)?(?:شقه|flat|apartment|apt)$/], ['o', /^(?:و|ب|في)?(?:ال)?(?:مكتب|office)$/]];
const dlvKinds = (t: unknown) => { const w = dlvPlain(dlvSpaced(t)).split(' '); return DLV_KINDS.filter(([, r]) => w.some((x) => r.test(x))).map(([n]) => n); };
// (34b) the day the member means, out of the list that was sent ('2027-01-05', …): its number, or a date / weekday that fits exactly ONE of them; 0 = not clear, never guessed (pure; tested)
const DLV_WD: RegExp[] = [/^(?:يوم (?:ال)?|ال)(?:حد|احد)$|^sunday$/, /^(?:يوم (?:ال)?|ال)(?:اتنين|اثنين)$|^monday$/, /^(?:يوم (?:ال)?|ال)(?:تلات|ثلاثاء|ثلاثا|تلاتاء)$|^tuesday$/, /^(?:يوم (?:ال)?|ال)(?:اربع|اربعاء|اربعا)$|^wednesday$/, /^(?:يوم (?:ال)?|ال)خميس$|^thursday$/, /^(?:يوم (?:ال)?|ال)جمعه$|^friday$/, /^(?:يوم (?:ال)?|ال)سبت$|^saturday$/];
export function dlvDayPick(t: unknown, days: string[]): number {
  const wdOk = (w: string) => DLV_WD.some((r) => r.test(w));
  const L = Array.isArray(days) ? days : [], x = dlvPlain(t); if (/^\d$/.test(x)) return +x >= 1 && +x <= L.length ? +x : 0;
  const m = /(?:^| )(\d{1,2}) ?[/ ] ?(\d{1,2})(?: ?[/ ] ?(?:20)?(\d\d))?$/.exec(x), w = (m ? x.slice(0, m.index) : x).trim(); if (!m && !w) return 0;
  if (m && !wdOk(w) && !/\d\s*[/\-–.]\s*\d/.test(WI_DIG(t))) return 0;   // "2 1" = two answers, not the 2nd of January
  const wd = w && w !== 'يوم' ? DLV_WD.findIndex((r) => r.test(w)) : -1; if ((w && w !== 'يوم' && wd < 0) || (!m && wd < 0)) return 0;
  const hit = L.map((d, i) => ({ d, i })).filter(({ d }) => (!m || (+d.slice(8, 10) === +m[1] && +d.slice(5, 7) === +m[2] && (!m[3] || d.slice(2, 4) === m[3]))) && (wd < 0 || new Date(d + 'T00:00:00Z').getUTCDay() === wd)); return hit.length === 1 ? hit[0].i + 1 : 0;
}
const DLV_EN_DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dlvDayName = (d: string, en: boolean, year = false) => (en ? DLV_EN_DAY : WI_DAY)[new Date(d + 'T00:00:00Z').getUTCDay()] + ' ' + d.slice(8, 10) + '/' + d.slice(5, 7) + (year ? '/' + d.slice(0, 4) : '');
// one step of the conversation (pure; tested). s: { step, text, media, windows, asked } → { kind: what dlv_wa_answer writes, p, person: true = the message also goes to the ticket }
export function dlvTalkStep(s: any): { kind: string; p?: Record<string, string>; person?: boolean } {
  const help = { kind: 'help', person: true }; if (s.media) return help; const pick = s.raw ? '' : dlvChoice(s.text, s.step || ''); if (pick) return dlvTalkStep({ ...s, text: pick, raw: true });   // (33a)
  const a = dlvAnswerOf(s.text, s.calls === true), x = dlvPlain(s.text), map = dlvMapIn(s.text);   // (32b) calls: a person calls this member anyway – "no" in more words, and the reason in words needs no ticket
  if (a === 'stop') return { kind: 'stop' };
  // (30e) not clear: the same question once more, then a person. `asked` = already asked again at this question, or a person was promised. `early` = written before
  // that second question went out: no answer to it, the words are only added. Words (not a bare "1", "ok" or a time) also go to the team at once: nothing is lost.
  const said = String(s.text ?? '').replace(/\s+/g, ' ').trim(), before = String(s.heard || ''), other = (a === 1 && s.dest === 'work') || (a === 2 && s.dest === 'home');
  const again = (words: boolean) => s.asked && !s.early ? help : { kind: 'ask', p: { heard: s.early && before && !dlvAnswerOf(before) && !wiIsAck(before) ? (words ? before + ' ' + said.slice(0, 200) : before) : said.slice(0, 200), ...(words ? { person: '1' } : {}), ...(s.early ? { quiet: '1' } : {}) }, ...(words ? { person: true } : {}) };
  if (s.step === 'address') {
    const { addr, time } = dlvSplitTime(String(s.text ?? '').replace(map, ' ')), note: Record<string, string> = time ? { note: time.slice(0, 100) } : {}, bare = !addr || wiIsAck(addr) || !!dlvAnswerOf(addr);
    // (31d) not understood as it is written: once more with the spaces put back. Only a clear address counts; anything else is answered as before
    const glued = () => { const wide = s.spaced || map ? '' : dlvSpaced(s.text); if (!wide || wide === String(s.text ?? '')) return null; const r = dlvTalkStep({ ...s, text: wide, spaced: true }); return r.kind === 'address' && dlvSureAddr(r.p!.address) ? { ...r, p: { ...r.p!, person: '1' }, person: true } : null; };   // the team sees the member's own words too
    if (addr && dlvForPerson(addr)) return glued() || help;
    if (map) return { kind: 'address', p: { map_link: map, address: bare ? '' : addr, ...note } };
    // the address in two messages: the half that was not clear + this one
    const half0 = dlvSplitTime(before).addr, h1 = dlvSplitTime(dlvSpaced(before)).addr, re = !dlvUnitsOnly(half0) && !dlvPlace(half0) && h1 !== half0 && dlvUnitsOnly(h1) && dlvSureAddr(dlvSpaced(addr) + ' ' + h1) && ((n) => n.length > 0 && !n.some((q) => dlvKinds(addr).includes(q)))(dlvKinds(h1)), half = re ? h1 : half0, has = new Set(dlvPlain(addr).split(' ')), whole = dlvPlain(half).split(' ').every((w) => has.has(w)), hu = dlvUnitsOnly(half);
    if (!bare && half && !whole && !dlvAnswerOf(half) && !wiIsAck(half) && !dlvNotAddr(half) && dlvPlace(hu ? addr : half) && !(hu && dlvUnitsOnly(addr))) { const rest = half.split(' ').filter((w) => !has.has(dlvPlain(w))).join(' '), keep = DLV_AREA.test(dlvPlain(rest)) ? rest : half, both = hu ? addr + '، ' + half : keep + '، ' + addr; if (dlvAddressOk(both)) return { kind: 'address', p: { address: both, ...note, ...(re ? { person: '1' } : {}) }, ...(re ? { person: true } : {}) }; }
    if (dlvAddressOk(addr) && !dlvUnitsOnly(addr)) return { kind: 'address', p: { address: addr, ...note } };
    return glued() || again(!bare || other);
  }
  // (31d) the place on the map after the address was written: kept beside it, the question about the time stays. Other words beside the link: a person reads them too
  if (map && s.pin && !dlvForPerson(String(s.text).replace(map, ' '))) { const rest = dlvPlain(String(s.text).replace(map, ' ')), says = (r: RegExp) => rest.split(' ').some((q) => r.test(q)); if ((s.dest !== 'work' && says(/^(?:و|في|ب)?(?:ال)?شغل$|^work$/)) || (s.dest !== 'home' && says(/^(?:و|في|ب)?(?:ال)?بيت$|^home$/))) return help;   // the place of the other address
    const words = !!rest && !rest.split(' ').every((q) => DLV_PIN_WORD.test(q)) && !wiIsAck(rest); return { kind: 'map', p: { map_link: map, ...(words ? { person: '1' } : {}) }, ...(words ? { person: true } : {}) }; }
  if (s.step === 'day') { const k = dlvDayPick(s.text, s.days); if (s.unread && k) return a === 3 && !/^\d$/.test(x) ? help : again(false);   // (34b) a number written before the list was on the phone is not a day of it
    return k ? { kind: 'day', p: { day: s.days[k - 1] } } : ((r) => !!r && !/^[\d\s:/]+$/.test(dlvPlain(r)) && !wiIsAck(r) && !/^(?:يوم|(?:يوم )?(?:ال)?(?:حد|احد|اتنين|اثنين|تلات|ثلاثاء|اربع|اربعاء|خميس|جمعه|سبت))$/.test(dlvPlain(r)))(dlvSplitTime(s.text).addr) ? help : again(false); }
  if (s.step === 'window') { const k = /^\d$/.test(x) ? +x : (s.windows || []).findIndex((w: string) => dlvPlain(w) === x) + 1; if (s.unread && k) return a === 3 ? help : again(false);   // (30e) a number written before the question about the time was on the phone is not a time
    return k >= 1 && k <= (s.windows || []).length ? { kind: 'window', p: { window: s.windows[k - 1] } } : ((r) => !!r && !/^[\d\s:]+$/.test(dlvPlain(r)) && !wiIsAck(r))(dlvSplitTime(s.text).addr) ? help : again(false); }   // only a time, a number or an "ok" is asked again; any other words (the rest of the address, a question) → a person
  if (s.step === 'reason' && !/^\d$/.test(x) && (a === 1 || a === 2)) return help;   // changed the mind: a person
  const why = s.calls ? String(s.text ?? '').replace(/غال(?:ي[ةه]?|ى)(?![\u0621-\u064A])/g, '') : s.text;   // "too expensive" is a reason of the list, not a problem to answer: the call follows
  if (s.step === 'reason' && s.calls && !/^\d$/.test(x)) { if (a === 'self') return { kind: 'reason', p: { reason: 'self' } }; if (a === 3) return { kind: 'skip' }; if (wiAttn(why)) return help; }
  if (s.step === 'reason') return ['1', '2', '3'].includes(x) ? { kind: 'reason', p: { reason: ['self', 'stopped', 'other'][+x - 1] } } : a === 'ok' ? { kind: 'skip' } : !x || /[?؟]/.test(String(s.text)) || wiProblem(why) || x.length > 200 ? help : { kind: 'reason', p: { reason: 'other', note: String(s.text).trim().slice(0, 300) }, ...(s.calls && dlvPlainWhy(s.text) ? {} : { person: true }) };   // in words: kept as the reason, and the team reads it too
  if (a === 1) return { kind: 'yes' }; if (a === 2) return { kind: 'work' }; if (a === 3) return { kind: 'no' }; if (a === 'self') return { kind: 'no', p: { reason: 'self' } };
  return a === 'ok' && !s.asked ? { kind: 'ask' } : help;
}
// what the member reads after an answer (pure; tested). r = what dlv_wa_answer returned
export function dlvTalkText(kind: string, r: any, lang: string, link: string, windows: string[]) {
  if (r.quiet) return '';   // (30e) written before our question went out: it was asked already
  if (kind === 'no' && r.kept) return lang === 'en' ? 'We got your answer 🙏 One of our team will contact you about this order.' : 'وصلنا ردك 🙏 حد من فريقنا هيتواصل معاك بخصوص الطلب ده.';   // (33a) agreed before with an agent: nothing is cancelled by a message
  if (kind === 'help' && !r.told) return '';   // a person answers
  if (kind === 'help') return lang === 'en' ? 'We got your message 🙏 One of our team will read it and contact you.' : 'وصلتنا رسالتك 🙏 حد من فريقنا هيقراها ويتواصل معاك.';   // (30e) in the middle of the questions: said once
  const en = lang === 'en', work = r.dest === 'work', where = r.address || (r.map ? (en ? 'the location you sent' : 'الموقع اللي بعته') : ''), list = windows.map((w, i) => (i + 1) + '️⃣ ' + w).join('\n');
  // (30f) the time was just chosen by its number: it is written, and not asked for again (the page may still ask for the area)
  const slot = r.window && r.day ? (en ? '\nDay: ' : '\nاليوم: ') + r.day + (en ? '\nTime: ' : '\nالمعاد: ') + r.window   // (33a) the agent wrote both already
    : r.window ? (en ? '\nTime: ' + r.window : '\nالمعاد: ' + r.window) + (link ? (en ? '\nChoose the day and confirm here:\n' : '\nاختار اليوم وأكّد الطلب من هنا:\n') + link : (en ? '\nWe will confirm the day with you.' : '\nوهنأكد معاك اليوم.'))
    : link ? (en ? '\nChoose the day and the time here:\n' + link : '\nاختار اليوم والمعاد من هنا:\n' + link) : (en ? '\nWe will confirm the day with you.' : '\nوهنأكد معاك اليوم والمعاد.');
  const at = where ? (en ? '\nAddress: ' + where : '\nالعنوان: ' + where) : '';
  if (r.au && !(kind === 'ask' && r.next !== 'day')) {   // (34b) the bot asks for everything: the day from a list, then the time, then the whole order once more
    const days = (Array.isArray(r.days) ? r.days : []).map((d: string, i: number) => (i + 1) + '️⃣ ' + dlvDayName(d, en)).join('\n'), on = r.date ? (en ? '\nDay: ' : '\nاليوم: ') + dlvDayName(r.date, en, true) : '', tm = r.slot ? (en ? '\nTime: ' : '\nالمعاد: ') + r.slot : '';
    const moved = r.known && where ? (en ? '\nIf the address is different now, write it here and our team will change it.' : '\nلو العنوان اتغيّر، اكتبهولنا هنا والفريق هيعدّله.') : '', pinned = kind === 'map' ? (en ? '✅ Thank you, your location on the map is saved with the address.' : '✅ شكراً ليك، اتسجّل موقعك على الخريطة مع العنوان.') : '';
    if (kind === 'ask' && r.next === 'day') return (en ? 'Please choose the day by its number 🙏\n' : 'من فضلك اختار اليوم برقمه 🙏\n') + days;
    if (r.next === 'day') return (r.gone ? (en ? 'That day is not available any more 🙏' : 'اليوم ده مبقاش متاح 🙏') : pinned || (en ? '✅ Noted.' + at : '✅ تمام، اتسجّل.' + at) + moved) + (en ? '\nWhich day suits you? Reply with the number:\n' : '\nإيه اليوم المناسب للتوصيل؟ ابعت الرقم:\n') + days;
    if (r.next === 'window' && kind !== 'map') return (en ? '✅ Noted.' : '✅ تمام، اتسجّل.') + at + on + moved + (en ? '\nWhich time suits you? Reply with the number:\n' : '\nإيه المعاد المناسب؟ ابعت الرقم:\n') + list;
    if (r.full) return pinned || (en ? '✅ Your delivery is confirmed.' : '✅ تمام، طلب التوصيل اتأكّد.') + at + on + tm + (en ? '\nIf you want to change anything, write to us here.' : '\nلو حابب تغيّر أي حاجة، اكتبلنا هنا.');
    if (r.noday) return pinned || (en ? '✅ Your delivery is noted.' + at + '\nOur team will call you to agree the day.' : '✅ تمام، اتسجّل طلب التوصيل.' + at + '\nوحد من فريقنا هيكلّمك يتفق معاك على اليوم.');
  }
  if (kind === 'ask' && r.next === 'address') return en ? 'We still need the full ' + (work ? 'work' : 'home') + ' address 🙏\nPlease send it in one message: area, street name, building number, floor.\nExample: Maadi, Street 9, building 12, floor 3' : 'محتاجين عنوان ' + (work ? 'الشغل' : 'البيت') + ' بالتفصيل 🙏\nمن فضلك ابعته كله في رسالة واحدة: المنطقة، اسم الشارع، رقم العمارة، الدور.\nمثال: المعادي، شارع 9، عمارة 12، الدور 3';
  if (kind === 'ask' && r.next === 'window') return (en ? 'Please choose the time by its number 🙏\n' : 'من فضلك اختار المعاد برقمه 🙏\n') + list;
  if (kind === 'map') return (en ? '✅ Thank you, your location on the map is saved with the address.' : '✅ شكراً ليك، اتسجّل موقعك على الخريطة مع العنوان.') + (r.next === 'window' ? (en ? '\nWhich time suits you? Reply with the number:\n' : '\nفاضل المعاد المناسب، ابعت الرقم:\n') + list : '');   // (31d)
  if (r.next === 'address') return en ? '✅ Great, we will deliver it. Please send the full ' + (work ? 'work' : 'home') + ' address in one message (area, street, building, floor).' : '✅ تمام، هنوصّله. من فضلك ابعت عنوان ' + (work ? 'الشغل' : 'البيت') + ' بالتفصيل في رسالة واحدة (المنطقة، الشارع، رقم العمارة، الدور).';
  if (r.next === 'window') return (en ? '✅ Noted.' + at + '\nWhich time suits you? Reply with the number:\n' : '✅ تمام، اتسجّل.' + at + '\nإيه المعاد المناسب؟ ابعت الرقم:\n') + list;
  if (r.next === 'reason') return en ? 'Noted, we will not deliver it this month 🙏\nIf you like, tell us why:\n1️⃣ I bought it myself\n2️⃣ My medicine changed\n3️⃣ Other' : 'تمام، مش هنوصّله الشهر ده 🙏\nلو تحب تقولنا السبب، ابعت الرقم:\n1️⃣ اشتريته بنفسي\n2️⃣ العلاج اتغيّر\n3️⃣ سبب تاني';
  if (kind === 'yes' || kind === 'work' || kind === 'address' || kind === 'window') return (en ? '✅ Your delivery is noted.' : '✅ تمام، اتسجّل طلب التوصيل.') + at + slot + (kind === 'yes' && r.known ? (en ? '\nIs the address different now? Change it from the same link.' : '\nلو العنوان اتغيّر، عدّله من نفس الرابط.') : '');
  if (kind === 'no') return en ? 'Noted, we will not deliver it this month 🙏' : 'تمام، مش هنوصّله الشهر ده 🙏';   // (32b) the reason was in the message
  if (kind === 'reason') return en ? 'Thank you, noted 🙏' : 'شكراً ليك، اتسجّل 🙏';
  if (kind === 'stop') return en ? 'Done – we will not send you more messages about this. Your medicine and your cover do not change.' : 'تمام، مش هنبعت لك رسايل تانية بخصوص التوصيل. علاجك وتغطيتك زي ما هما.';
  if (kind === 'ask') return (en ? 'Just to be sure 🙏\n' : 'علشان نتأكد 🙏\n') + DLV_CHOICES[en ? 'en' : 'ar'];
  return '';
}
// the reminder text (pure; tested) – short, the same link, the member decides
export function dlvRemindText(c: any, link: string, n: number, free: boolean) {
  const first = String(c.member_name || '').trim().split(/\s+/)[0] || '', hi = `أهلاً${first ? ' ' + first : ''} 🌿`, m = dlvPeriodAr(c);
  return (n === 1
    ? [hi, `بنفكّرك إن علاجك الشهري ${m} جاهز، ونقدر نوصّلهولك لحد باب البيت${free ? ' مجاناً' : ''} في المعاد اللي يناسبك 🚚`, 'اختار من هنا (أقل من دقيقة):', link, '',
      'ولو هتصرفه بنفسك الشهر ده، عرّفنا من نفس الرابط علشان مانزعجكش 🙏']
    : [hi, `ده آخر تذكير بخصوص توصيل علاجك ${m}${free ? ' (التوصيل مجاني)' : ''}.`, 'لو حابب نوصّله، اختار المعاد والمكان من هنا:', link, '',
      `ولو مش محتاجه، عرّفنا من نفس الرابط. فريق الأدوية المزمنة – ${CO_AR_SRV}`]).join('\n');
}
// about how many days the waiting offers need at this pace (pure; tested; the app has the same)
export function dlvPaceDays(waiting: number, sentToday: number, cap: number) {
  if (!(waiting > 0)) return 0; const c = Math.max(1, cap || 1), today = Math.max(0, c - Math.max(0, sentToday || 0));
  return waiting <= today ? 1 : 1 + Math.ceil((waiting - today) / c);
}
const dlvCaseOfRef = (ref: unknown) => +((String(ref || '').match(/^dlv:(\d+):(?:offer|remind|talk|dispensed|delivered|rating)/) || [])[1]) || 0;
const dlvReplyCase = (ref: unknown) => +((String(ref || '').match(/^dlv:(\d+):reply:/) || [])[1]) || 0;   // our answer to a member's message
const dlvRemindN = (ref: unknown) => +((String(ref || '').match(/^dlv:\d+:remind([12]):\d+$/) || [])[1]) || 0;
async function dlvOfferMark(r: any, kind: string, status: string) {
  const id = dlvCaseOfRef(r.ref); if (!id || /:offer@/.test(String(r.ref))) return;   // (32a) an offer a newer one replaced says nothing about the case any more
  const { error } = await db.rpc('dlv_offer_mark', { p_case: id, p_kind: kind, p_status: str(status, 200) });
  if (error && kind !== 'no_reply') await dlvOfferStatus(r, status);
}
// member offers / reminders sent (or being sent) since midnight Cairo
async function dlvSentToday(now: number, off: number) {
  const { count } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('purpose', DLV_MEMBER_PURPOSES).is('doc->>trial', null).in('status', ['sent', 'sending'])
    .gte('taken_at', new Date(cairoDayStart(now, off)).toISOString());
  return count || 0;
}
// every 10 minutes (with the WhatsApp follow-ups): queue the reminders that are due, give up the ones that could not be sent,
// and move cases without an answer after two reminders to "No reply"
async function dlvReminders(now: number) {
  const cfg = await dlvOfferCfg(); const p = dlvPaceCfg(cfg);
  if (cfg.on !== true || !p.remind) return;
  const off = cairoOffsetMs(now), one = dlvOneRemind(cfg); let queued = 0, noReply = 0, gaveUp = 0;
  // offers sent before the switch get their own row first; not possible = nothing goes out this time
  if (one && cfg.reply === 'on') { const { error: ea } = await db.rpc('dlv_offer_adopt'); if (ea) throw new Error('dlv_offer_adopt: ' + ea.message); }
  const { data: cs, error } = await db.from('dlv_case').select('id,cycle,cycle_start,member_name,stage,answer_at,offer_sent_at,reminders,reminded_at,items,member,checks')
    .eq('stage', 'offered').is('answer_at', null).not('offer_sent_at', 'is', null).order('offer_sent_at').limit(3000);
  if (error) throw new Error('dlv_case: ' + error.message);
  // (30b) the offer's own row (ticks, 1 / 2 / 3) and "the member wrote on WhatsApp": who wrote after the offer gets no reminder any more – a person reads it
  const OW = new Map<number, any>(), WR = new Map<number, string>(), all = ((cs || []) as any[]).map((c) => c.id), cards = wiCfgOf(await getState('wa_in_config')).testCards, stopped = new Set<string>();
  for (let i = 0; i < all.length; i += 200) {
    const part = all.slice(i, i + 200), a = await db.from('dlv_offer_wa').select('*').in('case_id', part), b = await db.from('dlv_case_wa').select('case_id,last_in_at').in('case_id', part);
    if (a.error || b.error) throw new Error('offer answers: ' + (a.error || b.error)!.message);   // not known who answered: nothing goes out this time
    for (const r of (a.data || []) as any[]) OW.set(+r.case_id, r); for (const r of (b.data || []) as any[]) WR.set(+r.case_id, r.last_in_at);
  }
  // only where the answers on WhatsApp are on: else the 24 / 48 / 72 h go on as they always did
  const wrote = (c: any) => { if (!dlvReplyOn(cfg, c.member, cards)) return false; const w = OW.get(+c.id), t = WR.get(+c.id), s = Date.parse(c.offer_sent_at); return !!(w && w.replied_at && w.replied_at !== w.asked_at) || (!!t && Date.parse(t) > s); };
  const fast = (c: any) => { const w = OW.get(+c.id); return w && w.lang && dlvReplyOn(cfg, c.member, cards) ? w : null; };
  { const mem = [...new Set(((cs || []) as any[]).filter((c) => fast(c)).map((c) => String(c.member || '')))];
    for (let i = 0; i < mem.length; i += 200) { const { data: oo, error: eo } = await db.from('dlv_optout').select('member').in('member', mem.slice(i, i + 200)).is('removed_at', null); if (eo) throw new Error('dlv_optout: ' + eo.message); for (const r of (oo || []) as any[]) stopped.add(String(r.member)); } }
  // (32a) the member has a second case of the same month and answered there (or got a newer offer there): no reminder here
  const twin = new Map<number, number>();
  for (let i = 0; i < all.length; i += 200) { const { data: tw, error: et } = await db.rpc('dlv_offer_twin', { p_ids: all.slice(i, i + 200) }); if (et) throw new Error('dlv_offer_twin: ' + et.message); for (const r of (Array.isArray(tw) ? tw : []) as any[]) twin.set(+r.case_id, +r.twin); }
  const due = ((cs || []) as any[]).filter((c) => !wrote(c)).map((c) => {
    if (twin.has(+c.id)) { const w = fast(c), last = w ? dlvFastStep({ ...c, reminders: DLV_FAST.max }, w, now, off, p) : dlvRemindStep({ ...c, reminders: 2 }, now, off); return { c, w, s: ['no_reply', 'unclear'].includes(last) ? 'other_case' : '' }; }   // it does not stay open for ever: a person closes it
    const w = fast(c); if (w) { const none = Array.isArray(c.items) && !c.items.length;
      // (31a) no messages wanted: none goes out, and the case does not stay open for ever – a person closes it
      if (one && stopped.has(String(c.member))) return { c, w, s: dlvFastStep({ ...c, reminders: DLV_FAST.max }, w, now, off, p) === 'no_reply' ? 'stopped' : '' };
      const s = stopped.has(String(c.member)) ? '' : dlvFastStep(none ? { ...c, reminders: DLV_FAST.max } : c, w, now, off, p); return { c, w, s: none && !['no_reply', 'unclear'].includes(s) ? '' : s }; }
    if (one) return { c, w: null as any, s: '' };   // (31a) never the old ones
    // (28k) nothing valid left in the case: no reminder, only the step to “No reply”, where the team calls
    const none = Array.isArray(c.items) && !c.items.length, s = dlvRemindStep(none ? { ...c, reminders: 2 } : c, now, off); return { c, w: null as any, s: none && s !== 'no_reply' ? '' : s }; }).filter((x) => x.s);
  for (let i = 0; i < due.length; i += 100) {
    const part = due.slice(i, i + 100);
    const { data: offers } = await db.from('wa_outbox').select('id,ref,status,chat_id,chat_name,text').in('ref', part.map((x) => 'dlv:' + x.c.id + ':offer')).eq('status', 'sent').order('id', { ascending: false });
    const lastOffer = new Map<string, any>(); for (const o of (offers || []) as any[]) if (!lastOffer.has(o.ref)) lastOffer.set(o.ref, o);
    const want = part.map((x) => { const o = lastOffer.get('dlv:' + x.c.id + ':offer'); return o ? { ...x, o, ref: ['no_reply', 'undelivered', 'unclear', 'stopped', 'other_case'].includes(x.s) ? '' : `dlv:${x.c.id}:remind${x.s === 'r1' ? 1 : 2}:${o.id}` } : null; }).filter(Boolean) as any[];
    const { data: had } = await db.from('wa_outbox').select('ref,status,error,resent,taken_at,created_at').in('ref', want.filter((w) => w.ref).map((w) => w.ref));
    // (32a) a reminder that failed is tried once more by itself after 10 minutes: before that it is not counted as given (else it was counted twice, and two reminders came one after the other)
    const again = (h: any) => h.status === 'failed' && !(+h.resent > 0) && !/^(not sent|no answer from the PC|not a|group no longer)/i.test(String(h.error || '')) && now - Date.parse(h.taken_at || h.created_at) < 40 * 60000;
    const H = new Map<string, string[]>(); for (const h of (had || []) as any[]) H.set(h.ref, [...(H.get(h.ref) || []), again(h) ? 'again' : h.status]);
    for (const w of want) {
      if (w.s === 'unclear') { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'unclear OK, no choice after ' + (dlvEveryH(w.c) < 1 ? Math.round(dlvEveryH(w.c) * 60) + ' min' : +dlvEveryH(w.c).toFixed(1) + ' h')); noReply++; continue; }
      if (w.s === 'undelivered') { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'not delivered in ' + DLV_FAST.undelivered + ' h – the phone is off or has no WhatsApp'); noReply++; continue; }
      if (w.s === 'stopped') { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'do not contact – no reminder sent'); noReply++; continue; }
      if (w.s === 'other_case') { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'other case #' + twin.get(+w.c.id) + ' has the answer or a newer offer – no reminder sent'); noReply++; continue; }
      if (w.s === 'no_reply') { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'no answer after 2 reminders'); noReply++; continue; }
      const n = w.s === 'r1' ? 1 : 2, st = H.get(w.ref) || [];
      // (31a) not sent because the link or an approval ended: a second try says the same – a person sends the offer again, and nobody is told "2 reminders, no answer"
      if (one && st.length && st.every((s) => s === 'cancelled') && ((had || []) as any[]).some((h) => h.ref === w.ref && /the link ended|ended meanwhile/.test(String(h.error || '')))) { await dlvOfferMark({ ref: 'dlv:' + w.c.id + ':offer' }, 'no_reply', 'out of date: the link or an approval ended – no reminder sent'); noReply++; continue; }
      if (st.length) { if (st.every((s) => s === 'failed' || s === 'cancelled')) { await dlvOfferMark({ ref: w.ref }, 'remind', `reminder ${n} not sent`); gaveUp++; } continue; }
      const link = (String(w.o.text || '').match(/https:\/\/\S+?m\.html#[A-Za-z0-9_-]{32,64}/) || [])[0]; if (!link) continue;
      const { error: e2 } = await db.from('wa_outbox').insert({ kind: 'member', purpose: 'dlv_remind', ref: w.ref, chat_id: w.o.chat_id, chat_name: w.o.chat_name,
        text: w.w ? (dlvIsTrial(w.c) ? DLV_TRIAL_MARK : '') + dlvAskAgainText(w.c, link, n, w.w.lang, cfg.free === true) : dlvRemindText(w.c, link, n, cfg.free === true), ...(w.w ? { doc: { flow: w.w.lang, ...(dlvIsTrial(w.c) ? { trial: true } : {}) } } : {}), created_by_name: 'Reminders', auto: true });
      if (e2) { if (!/duplicate key|wa_outbox_dlv_open/.test(e2.message)) throw new Error('wa_outbox: ' + e2.message); continue; }
      await dlvOfferStatus({ ref: w.ref }, `reminder ${n} queued`); queued++;
    }
  }
  if (queued || noReply || gaveUp) await log({ direction: 'out', action: 'dlv_remind', ok: true, actor: 'Reminders', detail: { queued, noReply, gaveUp, test: cfg.testOnly !== false } });
}
// the WhatsApp text (pure; tested) – warm, the member decides; "free" only when the Admin says delivery is free
function dlvOfferText(c: any, link: string, free: boolean, contact = '') {   // contact (21c) = the case's agent line when an agent is set
  const first = String(c.member_name || '').trim().split(/\s+/)[0] || '';
  const n = (c.items || []).length; const soon = (c.items || []).filter((i: any) => i.ends_soon && i.cov_end);
  return [`أهلاً وسهلاً${first ? ' ' + first : ''} 🌿`, `معاك فريق الأدوية المزمنة من ${CO_AR_SRV}.`,
    `علاجك لشهر ${dlvMonthAr(String(c.cycle))} جاهز ✅ (${n === 1 ? 'صنف واحد' : n === 2 ? 'صنفين' : n + ' أصناف'}) – التفاصيل في الملف المرفق.`,
    /^\d{4}-\d{2}-\d{2}/.test(String(c.next_day || '')) ? `🗓 معاد الصرف الجاي: ${dlvDmy(c.next_day)}` : `🗓 ${dlvPeriodAr(c)}`,
    `علشان نريّحك من مشوار الصيدلية: نوصّلهولك لحد باب البيت${free ? ' مجاناً' : ''} في اليوم والمعاد اللي يناسبك 🚚`,
    ...soon.slice(0, 3).map((i: any) => `⚠️ موافقة ${String(i.medicine).slice(0, 60)} بتنتهي يوم ${dlvDmy(i.cov_end)} – هنساعدك تجدّدها علشان علاجك مايقفش.`),
    'اختار الأصناف والمعاد والمكان من هنا (أقل من دقيقة):', link, '',
    // (20 Dec 2026) the closing: delivery as the easier way, signed by the team (the user's choice)
    'ده نفس علاجك الشهري المعتاد، وبيتصرف مرة واحدة بس في الفترة دي – من غير مشوار ولا انتظار في الصيدلية: إحنا بنتابع كل حاجة لحد ما يوصلك في معاده كل شهر.', '',
    contact || `للاستفسار: واتساب فريق الأدوية المزمنة ${DLV_HELP_WA} أو ${DLV_HELP_MAIL}`, '', 'صحتك ورعايتك تهمّنا 💙', `فريق رعاية الأمراض المزمنة – ${CO_AR_SRV}`].join('\n');
}
const dlvEsc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[ch]);
// the branded PDF (pure; tested): A4, Arabic, the logo, this month's items – made into a PDF by the Chronic PC's Chrome
function dlvPdfHtml(d: any) {
  const rows = (d.items || []).map((i: any, k: number) => `<tr><td class="n">${k + 1}</td><td dir="auto">${dlvEsc(i.medicine)}</td><td class="c" dir="ltr">${i.qty != null ? dlvEsc(i.qty) + ' ' + dlvEsc(i.qty_type || '') : '—'}</td><td class="c">${i.cov_end ? dlvDmy(i.cov_end) : '—'}</td><td class="c">${i.ends_soon ? '<span class="w">⚠️ تنتهي قريباً</span>' : '<span class="ok">✓ متاح</span>'}</td></tr>`).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
@page{size:A4;margin:16mm 14mm} body{font-family:'Segoe UI',Tahoma,'Noto Naskh Arabic',Arial,sans-serif;color:#17312b;margin:0;font-size:13px}
.top{display:flex;align-items:center;justify-content:space-between;border-bottom:3px solid #c9a24b;padding-bottom:10px} .top img{height:74px}
.brand{text-align:left;color:#1d5c4f;font-weight:700;font-size:14px} .brand small{display:block;color:#7a8b86;font-weight:400}
h1{color:#1d5c4f;font-size:22px;margin:18px 0 4px} .sub{color:#56706a;margin:0 0 14px}
.who{display:flex;gap:24px;background:#f4f7f5;border-radius:10px;padding:10px 14px;margin-bottom:14px} .who b{display:block;font-size:15px}
table{width:100%;border-collapse:collapse} th{background:#1d5c4f;color:#fff;font-weight:600;padding:8px;text-align:right} td{padding:8px;border-bottom:1px solid #e3ebe8}
td.n,td.c{text-align:center} .ok{color:#2f8a4f;font-weight:600} .w{color:#b4690e;font-weight:600}
.how{margin-top:18px;display:grid;grid-template-columns:repeat(4,1fr);gap:10px} .how div{background:#f4f7f5;border-radius:10px;padding:10px;text-align:center} .how b{display:block;color:#1d5c4f;font-size:18px}
.cta{margin-top:16px;background:#1d5c4f;color:#fff;border-radius:10px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px} .cta a{background:#c9a24b;color:#17312b;font-weight:700;text-decoration:none;border-radius:8px;padding:8px 16px;white-space:nowrap}
.foot{margin-top:18px;border-top:1px solid #e3ebe8;padding-top:8px;color:#7a8b86;font-size:11px;display:flex;justify-content:space-between}
</style></head><body>
<div class="top"><img src="${DLV_LOGO}" alt="Sarwa Life"><div class="brand">${CO_AR_SRV}<small>فريق الأدوية المزمنة · Chronic Medication Team</small></div></div>
${d.trial ? '<p class="w" style="margin:14px 0 0;font-size:15px">🧪 تجربة – مش عرض حقيقي، ومفيش دواء هيتصرف</p>' : ''}<h1>علاجك الشهري – ${dlvEsc(d.monthAr)}</h1><p class="sub">ملخص الأصناف المعتمدة لك في الفترة دي – كل صنف بيتصرف مرة واحدة</p>
<div class="who"><div>الاسم<b>${dlvEsc(d.name || '')}</b></div><div>رقم الكارت<b dir="ltr">${dlvEsc(d.card || '')}</b></div><div>الفترة<b>${dlvEsc(d.monthAr)}</b></div></div>
<table><thead><tr><th style="width:36px">#</th><th>الصنف</th><th>الكمية الشهرية</th><th>الموافقة حتى</th><th>الحالة</th></tr></thead><tbody>${rows}</tbody></table>
<div class="how"><div><b>١</b>اختار الأصناف</div><div><b>٢</b>اختار اليوم والمعاد</div><div><b>٣</b>حدد المكان</div><div><b>٤</b>استلم علاجك وادّي المندوب الكود</div></div>
<div class="cta"><span>اختار التوصيل والمعاد من الرابط اللي في رسالة الواتساب أو من الزرار ده.<br>والقرار قرارك – تقدر تصرفه بنفسك زي كل شهر.</span><a href="${dlvEsc(d.link || DLV_PAGE)}">اضغط هنا للاختيار</a></div>
<div class="foot"><span>للمساعدة: واتساب فريق الأدوية المزمنة <span dir="ltr">${DLV_HELP_WA}</span> · <span dir="ltr">${DLV_HELP_MAIL}</span></span><span>${CO_AR_SRV}</span></div>
</body></html>`;
}
// ---- (22f, 21 Dec 2026) Sarwa Life's own approval notice: A4, Arabic, the number, the items – made into a PDF by the WhatsApp PC like the offer ----
const NOTICE_UNIT: Record<string, string> = { strip: 'شريط', strips: 'شريط', box: 'علبة', boxes: 'علبة', tab: 'قرص', tabs: 'قرص', tablet: 'قرص', tablets: 'قرص', cap: 'كبسولة', caps: 'كبسولة', capsule: 'كبسولة', capsules: 'كبسولة', vial: 'فيال', vials: 'فيال', pen: 'قلم', pens: 'قلم', amp: 'أمبول', amps: 'أمبول', bottle: 'زجاجة' };
const noticeUnit = (u: unknown) => NOTICE_UNIT[String(u || '').trim().toLowerCase()] || String(u || '');
// i-CARE's dose in Arabic only when it is the plain "N Tabs per day"; anything else stays exactly as i-CARE wrote it (pure; tested)
function noticeDose(s: unknown) { const t = String(s || '').trim(), m = t.match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s+per\s+day$/i); return m && NOTICE_UNIT[m[2].toLowerCase()] ? m[1] + ' ' + NOTICE_UNIT[m[2].toLowerCase()] + ' يومياً' : t || '—'; }
function dlvNoticeHtml(d: any) {
  const items = (d.items || []) as any[], ltr = (s: string) => /[A-Za-z]/.test(s) ? `<span dir="ltr">${dlvEsc(s)}</span>` : dlvEsc(s);
  const rows = items.map((i, k) => `<tr><td class="c">${k + 1}</td><td class="med"><b dir="ltr">${dlvEsc(i.medicine)}</b></td><td class="c">${ltr(noticeDose(i.signa))}</td><td class="c q">${i.qty != null ? `<b>${dlvEsc(i.qty)}</b> ` + ltr(noticeUnit(i.unit)) : '—'}</td></tr>`).join('');
  const next = d.stage === 'delivered' ? 'علاجك وصلك بالفعل، ومش محتاج تعمل أي حاجة.' : d.stage === 'way' ? 'علاجك في الطريق ليك.' : 'الصيدلية بتجهّز علاجك بالموافقة دي، وهنبلغك أول ما يكون جاهز.';
  const nos = String(d.no || '').split(' ').filter(Boolean);
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>إشعار موافقة ${dlvEsc(nos.join(' - '))}</title><style>
@page{size:A4;margin:12mm 15mm 10mm} *{box-sizing:border-box} body{margin:0;font-family:'Segoe UI',Tahoma,Arial,sans-serif;color:#17312b;font-size:13.5px;line-height:1.55}
.page{position:relative;min-height:273mm;display:flex;flex-direction:column} .bar{height:3mm;border-radius:99px;background:linear-gradient(90deg,#1d5c4f 0 78%,#c9a24b 78%)}
.top{display:flex;justify-content:space-between;align-items:center;margin-top:3mm} .top img{height:82px} .co{text-align:left;color:#1d5c4f;font-weight:700;font-size:16px} .co small{display:block;font-weight:400;color:#6d7f79;font-size:11.5px}
h1{font-size:25px;color:#1d5c4f;margin:7mm 0 0;line-height:1.3} .en{color:#8b7434;font-size:12px;letter-spacing:.6px;margin-bottom:5mm}
.hero{display:flex;justify-content:space-between;align-items:center;background:#1d5c4f;color:#fff;border-radius:14px;padding:16px 22px} .hero small{display:block;color:#cfe3dc;font-size:12px} .no{font-size:32px;font-weight:700;letter-spacing:2px;line-height:1.25} .st{background:#fff;color:#1f7a45;border-radius:99px;padding:7px 18px;font-weight:700;font-size:14px}
.who{display:grid;grid-template-columns:1.35fr .8fr 1.25fr;border:1px solid #dfe8e4;border-radius:14px;margin:5mm 0 6mm;overflow:hidden} .who div{padding:10px 16px;border-bottom:1px solid #edf2f0} .who div:nth-last-child(-n+3){border-bottom:0} .who small{display:block;color:#6d7f79;font-size:11.5px} .who b{font-size:14.5px}
h2{font-size:15.5px;color:#1d5c4f;margin:0 0 6px} table{width:100%;border-collapse:separate;border-spacing:0;border:1px solid #dfe8e4;border-radius:14px;overflow:hidden} th{background:#eef5f2;color:#1d5c4f;font-size:12.5px;padding:9px 14px;text-align:right} td{padding:11px 14px;border-top:1px solid #edf2f0} .c{text-align:center} .med{text-align:right} .q b{font-size:17px;color:#1d5c4f} tr{break-inside:avoid}
.next{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:6mm 0} .box{background:#f6f9f8;border-radius:14px;padding:12px 16px;border-right:4px solid #1d5c4f} .box.g{border-color:#c9a24b;background:#fbf7ec} .box b{display:block;color:#1d5c4f;margin-bottom:2px} .box p{margin:0;font-size:12.8px}
.next,.foot{break-inside:avoid} thead{display:table-header-group} .many td{padding:3px 14px} .foot{margin-top:auto;border-top:1px solid #dfe8e4;padding-top:8px;font-size:11px;color:#6d7f79} .foot div{display:flex;justify-content:space-between} .foot p{margin:0 0 4px}
.late{margin-top:5mm;border:1px solid #ecd9a8;background:#fbf7ec;border-radius:14px;padding:10px 16px;font-size:12.8px}
</style></head><body><div class="page"><div class="bar"></div>
<div class="top"><img src="${DLV_LOGO}" alt="Sarwa Life"><div class="co">${CO_AR_SRV}<small>فريق الأدوية المزمنة · Chronic Medication Team</small></div></div>
<h1>إشعار موافقة على صرف علاجك الشهري</h1><div class="en" dir="ltr" style="text-align:right">MEDICATION APPROVAL NOTICE</div>
<div class="hero"><div><small>رقم الموافقة · <span dir="ltr">Approval No.</span></small><div class="no" dir="ltr">${nos.map(dlvEsc).join('<br>')}</div></div><div class="st">✓ تمت الموافقة</div></div>
<div class="who"><div><small>الاسم</small><b dir="auto">${dlvEsc(d.name || '—')}</b></div><div><small>رقم الكارت</small><b dir="ltr">${dlvEsc(d.card || '—')}</b></div><div><small>تاريخ الموافقة</small><b dir="ltr">${dlvEsc(dlvDmy(d.date) || '—')}</b></div>
<div><small>الصيدلية</small><b dir="auto">${dlvEsc(d.pharmacy || '—')}</b></div><div><small>رقم الطلب</small><b dir="ltr">#${dlvEsc(d.case)}</b></div><div><small>معاد التوصيل</small><b dir="ltr">${dlvEsc(d.slot || 'هنبلغك بيه')}</b></div></div>
<h2>الأصناف الموافق عليها</h2><table${items.length > 6 ? ' class="many"' : ''}><thead><tr><th class="c" style="width:44px">#</th><th>الصنف</th><th class="c" style="width:130px">الجرعة</th><th class="c" style="width:120px">الكمية</th></tr></thead><tbody>${rows}</tbody></table>
${(d.missing || []).length ? `<div class="late"><b>لسه موافقته ما طلعتش:</b> <span dir="ltr">${(d.missing as unknown[]).map(dlvEsc).join(' · ')}</span><br>بنتابعها، وهنبلغك أول ما تطلع.</div>` : ''}
<div class="next"><div class="box"><b>الخطوة الجاية</b><p>${next}</p></div><div class="box g"><b>نسبة تحمّلك</b><p>لو عليك نسبة تحمّل حسب وثيقتك، بتدفعها وقت الاستلام. اسأل الصيدلية عن قيمتها.</p></div></div>
<div class="foot"><p>الإشعار ده صادر من ${CO_AR_SRV} للعلم. الموافقة نفسها مسجّلة على نظام i-CARE بالرقم اللي فوق، وبتتصرف مرة واحدة من الصيدلية المذكورة.</p><div><span>${dlvEsc(d.contact || '')}</span><span>${CO_AR_SRV}</span></div></div>
</div></body></html>`;
}
function dlvToken() { const b = new Uint8Array(32); crypto.getRandomValues(b); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
// when the Chronic PC takes an offer: still allowed? ('' = yes). The kill switch and "test numbers only" are checked again here,
// the case must still wait for the member, and the link in the text must still be the case's live link (a newer one stops it).
const DLV_NOT_NOW = 'could not be checked – again in a moment', DLV_REPLY_OFF = 'the answers on WhatsApp were switched off – the usual reminder comes instead', DLV_OLD_REMIND = 'a reminder of the old kind – only the 8-hour reminders go out';
const DLV_MAYBE = 'failed: maybe sent – look at the chat on the team phone before you send it again', DLV_JOIN_MS = 2 * 60000;   // (32a)
const DLV_REF_FREE = [DLV_REPLY_OFF, DLV_OLD_REMIND];   // not sent and not counted as given: its number is free again
async function dlvOfferCheck(r: any): Promise<string> {
  const cfg = await dlvOfferCfg(); if (cfg.on !== true) return 'delivery offers are switched off (Admin › Member offers)';
  const to = waLocal(String(r.chat_id).replace(/@c\.us$/, ''));
  if (cfg.testOnly !== false && !((await waCfg()).testNumbers || []).includes(to)) return 'not a WhatsApp test number – add it in Admin › WhatsApp & SMS › Test numbers (while “test numbers only” is on in Admin › Pharmacy portal › Member offers)';
  const rem = dlvRemindN(r.ref), id = rem ? dlvCaseOfRef(r.ref) : +(String(r.ref || '').match(/^dlv:(\d+):offer$/) || [])[1] || 0; if (!id) return 'no case';
  if (rem && !dlvPaceCfg(cfg).remind) return 'reminders are switched off (Admin › Member offers)';
  const { data: c } = await db.from('dlv_case').select('stage,member,answer_at,items,offer_sent_at').eq('id', id).maybeSingle();
  if (!c || !['offered', 'no_reply', 'call_list'].includes((c as any).stage)) return 'the case moved on (' + ((c as any)?.stage || 'removed') + ')';
  if (dlvIsTrial(c) && !((await waCfg()).testNumbers || []).includes(to)) return 'a trial goes only to a WhatsApp test number';   // (30c) also when real members get offers
  if (rem && ((c as any).stage !== 'offered' || (c as any).answer_at)) return 'the member answered / the case moved on';
  if (rem) { const { data: tw, error: et } = await db.rpc('dlv_offer_twin', { p_ids: [id] }); if (et) return DLV_NOT_NOW; if (Array.isArray(tw) && tw.length) return 'the member answered / the case moved on (case #' + (tw[0] as any).twin + ')'; }   // (32a) on the other case of this month
  const flow = !!(r.doc && r.doc.flow), rOn = (flow || rem > 0) && dlvReplyOn(cfg, (c as any).member, (flow || cfg.reply === 'test') ? wiCfgOf(await getState('wa_in_config')).testCards : []);
  if (flow && !rOn) return rem ? DLV_REPLY_OFF : 'the answers on WhatsApp were switched off – send the offer again';   // "send 1, 2 or 3" and nobody takes the number
  if (rem && !flow && dlvOneRemind(cfg)) return DLV_OLD_REMIND;   // (31a) one that waited in the queue at the switch
  if (rem && rOn) {   // (30b) the member wrote meanwhile: no reminder any more
    const [a, b] = [await db.from('dlv_offer_wa').select('sent_at,replied_at').eq('case_id', id).maybeSingle(), await db.from('dlv_case_wa').select('last_in_at').eq('case_id', id).maybeSingle()];
    if (a.error || b.error) return DLV_NOT_NOW;
    const w = a.data as any, t = (b.data as any)?.last_in_at, s = w?.sent_at || (c as any).offer_sent_at; if (w?.replied_at || (t && s && Date.parse(t) > Date.parse(s))) return 'the member answered / the case moved on';
  }
  // (28k) an approval can end while the offer or the reminder waits: never sent as available
  const day = new Date(Date.now() + cairoOffsetMs(Date.now())).toISOString().slice(0, 10), gone = (Array.isArray((c as any).items) ? (c as any).items : []).find((i: any) => i && i.cov_end && String(i.cov_end).slice(0, 10) < day);
  if (gone) return 'the approval of ' + str(gone.medicine, 60) + ' ended meanwhile – send the offer again, it checks the medicines';
  const { data: oo, error: eo } = await db.from('dlv_optout').select('id').eq('member', String((c as any).member || '')).is('removed_at', null).limit(1);
  if (eo) return DLV_NOT_NOW;
  if ((oo || []).length) return 'the member asked not to be contacted (opt-out list)';
  const tok = (String(r.text || '').match(/m\.html#([A-Za-z0-9_-]{32,64})/) || [])[1]; if (!tok) return 'no link in the message';
  const { data: L } = await db.from('dlv_link').select('revoked_at,expires_at').eq('token_hash', await sha256(tok)).maybeSingle();
  if (!L || (L as any).revoked_at || Date.parse((L as any).expires_at) < Date.now()) return 'a newer link was made / the link ended';
  return '';
}
async function dlvOfferStatus(r: any, status: string) {
  const id = dlvCaseOfRef(r && r.ref) || (typeof r === 'number' ? r : 0); if (!id || /:offer@/.test(String((r && r.ref) || ''))) return;
  await db.rpc('dlv_offer_status', { p_case: id, p_status: str(status, 200) }).then(() => {}, () => {});
}
// 18 Dec 2026: how long a member link works – until the member's own cycle ends (the day before the same day next month,
// from the Starting Day) + the Admin's link days; without a cycle start: until the delivery month ends + link days, as before (pure; tested)
export function dlvLinkUntil(cycle: string, cycleStart: string, linkDays: unknown) {
  const n = Math.max(1, Math.min(10, Number.isFinite(+(linkDays as number)) && linkDays !== null && linkDays !== '' ? Math.round(+(linkDays as number)) : 3));
  const m = String(cycle).slice(0, 7), ok = /^\d{4}-\d{2}-\d{2}$/.test(cycleStart) && cycleStart.slice(0, 7) === m;
  const y = +m.slice(0, 4), mo = +m.slice(5, 7), d = ok ? +cycleStart.slice(8, 10) : 1;
  // the first day after the cycle: the same day next month (cut to that month's last day); for day 1 that is the 1st of next month
  const after = new Date(Date.UTC(y, mo, Math.min(d, new Date(Date.UTC(y, mo + 1, 0)).getUTCDate())));
  after.setUTCDate(after.getUTCDate() + n); return after;
}
// (21n) "Send now": a waiting offer goes outside the offer hours – a test number at any time, a real member 8:00–22:00 Cairo ('' = yes) (pure; tested)
export function dlvNowWhy(test: boolean, hour: number) { return test || (hour >= 8 && hour < 22) ? '' : 'a real member gets no message between 22:00 and 8:00 – it goes at the next offer time'; }
// (32a) one sending of offers at a time: a second manager, a second tab or a press after a lost answer waits for the first one
const dlvOfferOnce = (who: any, body: any): Promise<any> => body && body.mode === 'link' ? dlvOffer(who, body) : dlvOfferLock(() => dlvOffer(who, body));   // a link by hand sends no message
async function dlvOfferLock(run: () => Promise<any>): Promise<any> {
  const { data: go, error } = await db.rpc('portal_try_lock', { p_key: 'lock:dlvoffer', p_secs: 300 });
  if (error || go === false) return { error: error ? 'It could not be checked whether offers are being sent right now – try again' : 'Offers are being sent right now (another window or another manager) – wait a minute, then open the list again', status: 409 };
  try { return await run(); }
  finally { await db.from('portal_state').update({ updated_at: new Date(Date.now() - DAY).toISOString() }).eq('key', 'lock:dlvoffer').then(() => {}, () => {}); }
}
const dlvPriorWhy = (p: any, id: number) => { const o = p.on_case && +p.on_case !== id ? ' (case #' + p.on_case + ')' : '', d = new Date(Date.parse(p.at) + cairoOffsetMs(Date.parse(p.at))).toISOString(), at = dlvDmy(d) + ' ' + d.slice(11, 16);
  return p.state === 'waiting' ? 'an offer is already waiting to be sent' + o : p.state === 'maybe' ? 'may have been sent on ' + at + o + ' – look at the chat on the team phone' : 'already sent on ' + at + o; };
async function dlvOffer(who: any, body: any) {
  if (!who || who.kind !== 'user') return { error: 'Sign in first', status: 403 };
  if (!(isSupervisor(who) || who.role === 'senior')) return { error: 'Only a Supervisor, Senior or Admin sends offers', status: 403 };
  const mode = body.mode === 'link' ? 'link' : 'whatsapp';
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter((x: number) => Number.isInteger(x) && x > 0))].slice(0, 200) as number[];
  if (!ids.length) return { error: 'No case chosen', status: 400 };
  const sendNow = body.now === true && mode === 'whatsapp';
  if (sendNow && ids.length > 5) return { error: '“Send now” is for at most 5 cases – the others go at the safe pace', status: 400 };
  if (mode === 'link' && ids.length !== 1) return { error: 'A link is made for one case at a time', status: 400 };
  const cfg = await dlvOfferCfg(), wcfg = await waCfg(), cards = wiCfgOf(await getState('wa_in_config')).testCards;
  if (mode === 'whatsapp') {
    if (cfg.on !== true) return { error: 'Delivery offers are switched off (Admin › Pharmacy portal › Member offers)', status: 400 };
    if (wcfg.on !== true) return { error: 'WhatsApp sending is switched off (Admin › WhatsApp & SMS)', status: 400 };
  }
  const { data: cases } = await db.from('dlv_case').select('*').in('id', ids);
  const sent: number[] = [], skipped: { id: number; why: string; prior?: { id: number; at: string; state: string; on_case: number } }[] = []; let url = '', wait = '', nowN = 0;
  // (32a) one offer per member and month: what went out already, on whichever case of the month
  const { data: pr, error: eP } = mode === 'whatsapp' ? await db.rpc('dlv_offer_prior', { p_ids: ids }) : { data: [], error: null };
  const PR = new Map<number, any>(((Array.isArray(pr) ? pr : []) as any[]).map((x) => [+x.case_id, x])), gave = new Set<string>();
  const hourNow = new Date(Date.now() + cairoOffsetMs(Date.now())).getUTCHours();
  const mems = [...new Set(((cases || []) as any[]).map((c) => String(c.member || '')).filter(Boolean))];
  const { data: oo, error: eo } = mems.length ? await db.from('dlv_optout').select('member').in('member', mems).is('removed_at', null) : { data: [], error: null };
  const optOut = new Set(((oo || []) as any[]).map((r) => r.member));
  for (const c of (cases || []) as any[]) {
    const to = waLocal(c.mobile);
    if (!['prepared', 'offered', 'no_reply', 'call_list'].includes(c.stage) && !(mode === 'link' && ['agreed', 'not_needed', 'details_confirmed'].includes(c.stage))) { skipped.push({ id: c.id, why: 'stage ' + c.stage }); continue; }
    // (28k) a case whose medicines were all left out is checked again below: a renewed one comes back
    const recheck = c.source === 'globemed' && ((c.checks || {}).left || []).some((i: any) => ['renewal', 'ended', 'stopped', 'not_due'].includes(i.state));
    if (!(c.items || []).length && !recheck) { skipped.push({ id: c.id, why: 'no items' }); continue; }
    if (eo) { skipped.push({ id: c.id, why: 'the opt-out list could not be read' }); continue; }
    if (optOut.has(String(c.member || ''))) { skipped.push({ id: c.id, why: 'asked not to be contacted (opt-out list)' }); continue; }
    if (mode === 'whatsapp') {
      if (!/^01[0125]\d{8}$/.test(to)) { skipped.push({ id: c.id, why: 'no valid mobile' }); continue; }
      if (dlvIsTrial(c) && !(wcfg.testNumbers || []).includes(to)) { skipped.push({ id: c.id, why: 'a trial goes only to a WhatsApp test number' }); continue; }
      if (cfg.testOnly !== false && !(wcfg.testNumbers || []).includes(to)) { skipped.push({ id: c.id, why: 'not a WhatsApp test number – add it in Admin › WhatsApp & SMS › Test numbers (while “test numbers only” is on in Admin › Pharmacy portal › Member offers)' }); continue; }
      const { count } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('ref', 'dlv:' + c.id + ':offer').in('status', ['queued', 'sending']);
      if (count && sendNow) {   // the same queued offer, only sooner – never a second one
        const why = dlvNowWhy((wcfg.testNumbers || []).includes(to), hourNow); if (why) { skipped.push({ id: c.id, why }); continue; }
        const { data: up, error: eN } = await db.from('wa_outbox').update({ send_now: true }).eq('ref', 'dlv:' + c.id + ':offer').in('status', ['queued', 'sending']).select('id');
        if (eN || !(up || []).length) { skipped.push({ id: c.id, why: eN ? str(eN.message, 100) : 'the offer has just been sent' }); continue; }
        await dlvOfferStatus(c.id, 'queued (sending now)'); sent.push(c.id); nowN++; continue;
      }
      if (count) { skipped.push({ id: c.id, why: 'an offer is already waiting to be sent' }); continue; }
      if (eP) { skipped.push({ id: c.id, why: 'it could not be checked whether an offer was sent before' }); continue; }
      // again only for ONE case, and only when the person saw exactly this last offer (its number comes back with the yes)
      const p = PR.get(+c.id), mk = dlvIsTrial(c) ? 'case' + c.id : String(c.member || 'case' + c.id) + '|' + String(c.cycle).slice(0, 7);
      if (p && (p.state === 'waiting' || !(ids.length === 1 && +body.again === +p.id))) { skipped.push({ id: c.id, why: dlvPriorWhy(p, +c.id), prior: { id: +p.id, at: p.at, state: p.state, on_case: +p.on_case } }); continue; }
      if (gave.has(mk)) { skipped.push({ id: c.id, why: 'the member gets one offer – sent for another case in this list' }); continue; }
    }
    // (28 Dec 2026, 28k) only medicines whose approval is still valid on the dispense day: checked again with the newest file, right before the offer
    const { data: fr, error: eF } = await db.rpc('dlv_items_now', { p_case: c.id, p_actor: who.name }); const fresh: any = fr || {};
    if (eF) { skipped.push({ id: c.id, why: 'the medicines could not be checked: ' + str(eF.message, 100) }); continue; }
    if (fresh.checked) {
      if (!fresh.items) { skipped.push({ id: c.id, why: 'no medicine has a valid approval on the dispense day – renewal needed, no offer sent' }); continue; }
      const { data: c2, error: eC } = await db.from('dlv_case').select('*').in('id', [c.id]);
      if (eC || !c2 || !(c2 as any[]).length) { skipped.push({ id: c.id, why: 'the case could not be read again' }); continue; }
      Object.assign(c, (c2 as any[])[0]);
    }
    if (!(c.items || []).length) { skipped.push({ id: c.id, why: 'no items' }); continue; }
    if (mode === 'whatsapp') {
      // (19 Dec 2026) an offer sent before keeps its row, under its own name (dlv:<case>:offer@<time>), so this one can be queued –
      // before, the second offer hit the unique ref, failed, and had already replaced the member's link (the old link stopped working)
      const { error: eArc } = await db.from('wa_outbox').update({ ref: 'dlv:' + c.id + ':offer@' + Date.now() }).eq('ref', 'dlv:' + c.id + ':offer').not('status', 'in', '(queued,sending)');
      if (eArc) { skipped.push({ id: c.id, why: 'the earlier offer could not be put aside: ' + str(eArc.message, 100) }); continue; }
    }
    const nw = sendNow ? dlvNowWhy((wcfg.testNumbers || []).includes(to), hourNow) : 'no'; if (sendNow && nw) wait = nw;
    c.next_day = fresh.day || '';
    if (mode === 'whatsapp' && !dlvIsTrial(c) && (wcfg.testNumbers || []).includes(to)) {   // (30c) a real offer to this number: the open trial ends first, so “1” can only mean the real one
      const { data: tr, error: eT } = await db.from('dlv_case').select('id,stage').eq('source', 'trial').eq('mobile', to).is('removed_at', null); let bad = eT;
      for (const t of (tr || []) as any[]) if (t.stage !== 'cancelled' && !bad) bad = (await db.rpc('dlv_trial_close', { p_case: t.id, p_actor: who.name })).error;
      if (bad) { skipped.push({ id: c.id, why: 'the open trial could not be ended: ' + str(bad.message, 100) }); continue; }
    }
    const token = dlvToken(), link = DLV_PAGE + '#' + token;
    const until = dlvLinkUntil(String(c.cycle), c.cycle_start ? String(c.cycle_start) : '', cfg.linkDays);
    const { error: e1 } = await db.rpc('dlv_offer_open', { p_case: c.id, p_hash: await sha256(token), p_until: until.toISOString(), p_actor: who.name, p_status: mode === 'link' ? 'link only' : !nw ? 'queued (sending now)' : 'queued' });
    if (e1) { skipped.push({ id: c.id, why: str(e1.message, 120) }); continue; }
    if (mode === 'link') { url = link; sent.push(c.id); continue; }
    const lang = dlvReplyOn(cfg, c.member, cards) ? (body.lang === 'en' ? 'en' : 'ar') : '';   // (30b) with the three choices
    const trial = dlvIsTrial(c); if (trial && !lang) { await dlvOfferStatus(c.id, 'failed: the answers on WhatsApp are off'); skipped.push({ id: c.id, why: 'the answers on WhatsApp are off for the test card' }); continue; }
    const doc = { ...(lang ? { flow: lang } : {}), ...(trial ? { trial: true } : {}), ...(PR.has(+c.id) ? { again: true } : {}), name: c.member_name || '', card: String(c.member || '').length > 4 ? '•••' + String(c.member).slice(-4) : String(c.member || ''), monthAr: dlvPeriodAr(c).replace(/^لشهر |^للفترة /, ''), link,
      items: (c.items || []).map((i: any) => ({ medicine: str(i.medicine, 160), qty: i.qty ?? null, qty_type: str(i.qty_type, 30), cov_end: i.cov_end || null, ends_soon: !!i.ends_soon })) };
    const { data: cl } = await db.rpc('dlv_contact_line_for', { p_case: c.id }); const contact = typeof cl === 'string' && /^للاستفسار: واتساب فريق الأدوية المزمنة 01[0125]\d{8} /.test(cl) ? cl : '';   // (21h) the agent's number, no name
    const { error: e2 } = await db.from('wa_outbox').insert({ kind: 'member', purpose: 'dlv_offer', ref: 'dlv:' + c.id + ':offer', chat_id: waChatOfPhone(to), chat_name: 'member …' + to.slice(-3),
      text: lang ? (trial ? DLV_TRIAL_MARK : '') + dlvAskText(c, link, lang, cfg.free === true, contact) : dlvOfferText(c, link, cfg.free === true, contact), doc, media_name: 'Sarwa-Life-' + String(c.cycle).slice(0, 7) + '.pdf', created_by: who.id, created_by_name: who.name, auto: false, send_now: !nw });
    if (!e2 && !nw) nowN++;
    if (e2) { await dlvOfferStatus(c.id, 'failed: not queued'); skipped.push({ id: c.id, why: 'not queued: ' + str(e2.message, 100) }); continue; }
    gave.add(trial ? 'case' + c.id : String(c.member || 'case' + c.id) + '|' + String(c.cycle).slice(0, 7)); sent.push(c.id);
  }
  for (const id of ids) if (!sent.includes(id) && !skipped.some((s) => s.id === id)) skipped.push({ id, why: 'case not found' });
  await log({ direction: 'out', action: 'dlv_offer', ok: true, actor: who.name, detail: { mode, sent: sent.length, ...(sendNow ? { now: nowN } : {}), skipped: skipped.length, test: cfg.testOnly !== false, why: [...new Set(skipped.map((x) => x.why))].slice(0, 5) } });
  return { ok: true, mode, sent: sent.length, skipped, ...(sendNow ? { now: nowN, wait } : {}), ...(mode === 'link' ? { url } : {}) };
}
// (30 Dec 2026, 30c) the trial offer of the test card: status | open | close – an Admin only; the card comes from the server's settings, never from the request
async function dlvTrial(who: any, body: any) {
  if (!who || who.kind !== 'user' || !isAdmin(who)) return { error: 'Only an Admin runs a trial', status: 403 };
  const cards = (wiCfgOf(await getState('wa_in_config')).testCards || []).map(String), card = cards.find((x: string) => /^\d{4,12}$/.test(x)) || '';
  const newest = async () => { const { data, error } = await db.from('dlv_case').select('id,member,stage,destination,address,map_link,slot_date,slot_window,not_needed_reason,not_needed_note,answer_at,answer_via,decision,offer_status,offer_sent_at,reminders,reminded_at,created_at,checks').eq('source', 'trial').is('removed_at', null).order('id', { ascending: false }).limit(1); if (error) throw new Error('dlv_case: ' + error.message); return ((data || []) as any[])[0] || null; };
  const status = async () => {
    const c = await newest(); if (!c) return { ok: true, card: card ? '…' + card.slice(-4) : '', trial: null };
    const { data: w } = await db.from('dlv_offer_wa').select('sent_at,delivered_at,read_at,replied_at,asked_at,step,ack,last_out').eq('case_id', c.id).maybeSingle();
    const { data: o } = await db.from('wa_outbox').select('id,purpose,status,error,created_at,sent_at').like('ref', 'dlv:' + c.id + ':%').in('kind', ['member', 'ticket']).order('id').limit(60);
    return { ok: true, card: card ? '…' + card.slice(-4) : '', trial: { ...Object.fromEntries(['id', 'stage', 'destination', 'address', 'map_link', 'slot_date', 'slot_window', 'not_needed_reason', 'not_needed_note', 'answer_at', 'answer_via', 'decision', 'offer_status', 'offer_sent_at', 'reminders', 'created_at'].map((k) => [k, c[k] ?? null])), every: Math.round(dlvEveryH(c) * 60), wa: w ? { ...(w as any), last_out: undefined, last: str((w as any).last_out?.kind, 20) } : null, messages: ((o || []) as any[]).map((m) => ({ purpose: m.purpose, status: m.status, error: str(m.error, 200), at: m.sent_at || m.created_at })) } };
  };
  if (body.do === 'close') {
    const c = await newest(); if (!c) return { error: 'No trial is open', status: 400 };
    const { error } = await db.rpc('dlv_trial_close', { p_case: c.id, p_actor: who.name }); if (error) return { error: str(error.message, 200), status: 400 };
    await log({ direction: 'out', action: 'dlv_trial', ok: true, actor: who.name, detail: { do: 'close', case: c.id } }); return await status();
  }
  if (body.do === 'agree') {   // (34b) as an agent does after a call: the system then asks for what is missing (needs “The system asks …” for the test card)
    const c = await newest(); if (!c) return { error: 'No trial is open', status: 400 }; const oc = await dlvOfferCfg();
    if (!dlvAutoOn(oc.talk, c.member) || !dlvAutoOn(oc.ask, c.member) || !['test', 'on'].includes(String(oc.reply))) return { error: 'Switch on “The bot asks for everything” and “The system asks” for the test card first', status: 400 };
    const { error } = await db.rpc('dlv_trial_agree', { p_case: c.id, p_actor: who.name }); if (error) return { error: str(error.message, 200), status: 400 };
    await log({ direction: 'out', action: 'dlv_trial', ok: true, actor: who.name, detail: { do: 'agree', case: c.id } }); return await status();
  }
  if (body.do !== 'open') return await status();
  const cfg = await dlvOfferCfg(), wcfg = await waCfg();
  if (!card) return { error: 'No test card is set (Admin › WhatsApp & SMS › Member messages)', status: 400 };
  if (cfg.on !== true) return { error: 'Member offers are switched off', status: 400 };
  if (wcfg.on !== true) return { error: 'WhatsApp sending is switched off (Admin › WhatsApp & SMS)', status: 400 };
  if (!dlvReplyOn(cfg, card, cards)) return { error: '“Answer on WhatsApp” is off – set it to “Test cards only” first', status: 400 };
  // (32a) the lock first: when offers are being sent right now, the trial that is open stays as it is
  const bad = await dlvOfferLock(async () => {
  const { data: id, error } = await db.rpc('dlv_trial_open', { p_card: card, p_actor: who.name, p_every: Math.max(10, Math.min(480, Math.round(+body.every) || 480)) });
  if (error || !id) return { error: str(error?.message, 250) || 'the trial was not made', status: 400 };
  const r: any = await dlvOffer(who, { mode: 'whatsapp', ids: [+id], now: true, lang: body.lang === 'en' ? 'en' : 'ar' }).catch((e) => ({ error: errMsg(e) }));
  if (!r.sent) { await db.rpc('dlv_trial_close', { p_case: +id, p_actor: who.name }); return { error: 'The trial was not sent: ' + str(r.error || (r.skipped || [])[0]?.why || 'unknown', 250), status: 400 }; }
  await log({ direction: 'out', action: 'dlv_trial', ok: true, actor: who.name, detail: { do: 'open', case: +id } });
  return null; });
  return bad || await status();
}
// 15 Dec 2026 – member offers: on / off, test numbers only, offers in 24 h (sent / waiting / failed), links opened, answers
// (delivery / self) and cases offered more than 2 days ago with no answer. Counts only.
// 14 Dec 2026 (P1 speed): how fast the helpdesk was in the team's browsers in the last 24 hours (app_speed – numbers only)
export function speedSummary(rows: any[]) {
  const med = (a: number[]) => { const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return v.length ? v[Math.floor((v.length - 1) / 2)] : null; };
  const max = (a: number[]) => { const v = a.filter((x) => Number.isFinite(x)); return v.length ? Math.max(...v) : null; };
  const starts = rows.filter((r) => r.up_min === 0 || r.up_min === null), last = new Map<string, any>();
  for (const r of rows) { const k = (r.who || '') + '|' + (r.pc || ''); const p = last.get(k); if (!p || r.at > p.at) last.set(k, r); }
  const L = [...last.values()], s = (ms: number | null) => ms === null ? '–' : (ms / 1000).toFixed(1) + ' s';
  return { browsers: L.length, starts: starts.length, startMed: med(starts.map((r) => +r.start_ms)), startMax: max(starts.map((r) => +r.start_ms)),
    cacheMed: med(starts.map((r) => +r.cache_ms)), foldMed: med(L.map((r) => +r.fold_ms)), late: L.reduce((a, r) => a + (+r.full_late || 0), 0),
    inc: L.reduce((a, r) => a + (+r.inc || 0), 0), events: max(L.map((r) => +r.events)), old: L.filter((r) => r.version && r.version !== L.map((x) => x.version).sort().pop()).length, s };
}
// 15 Dec 2026 (Chronic delivery A-1): the members table, where the mobiles come from, the opt-out list, and how many full numbers were opened
export function chronicSummary(st: any, optouts: number, views: any[], now: number) {
  const L = (st && st.last) || {}, M = L.mobile || {};
  const at = st && st.last_at ? Date.parse(st.last_at) : NaN, old = !(now - at <= 26 * 3600e3);
  const one = (views || []).filter((x) => x && x.member).length, bulk = (views || []).filter((x) => x && !x.member).reduce((a, x) => a + (+x.n || 0), 0);
  return { members: L.members ?? null, month: L.month || '', icare: +M.icare || 0, psp: +M.psp || 0, file: +M.file || 0, none: M.none ?? null, noCarrier: +L.carrier_missing || 0, at: isNaN(at) ? null : at, old, optouts: +optouts || 0, one, bulk };
}
// (20 Dec 2026) the GlobeMed file freshness line of the daily report (pure; tested)
export function globemedFresh(f: any, now: number) {
  if (!f || !f.name) return 'no report from the Chronic PC yet';
  const t = (s: string) => new Date(s).toLocaleString('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = [`file ${f.name}${f.saved_at ? ' saved ' + t(f.saved_at) : ''}`];
  if (f.waiting > 0) p.push(`<b>${f.waiting} changed lines wait for the night upload</b>`); else if (f.at) p.push(`in the helpdesk ${t(f.at)} (${f.kind === 'day' ? 'day refresh' : 'full check'}, ${f.uploaded ?? 0} lines sent)`);
  if (f.check_n > 0) p.push(f.check_bad > 0 ? `<b>sample check: ${f.check_bad} of ${f.check_n} lines differ</b>` : `sample check ${f.check_n}/${f.check_n} ✓`);
  if (f.at && now - Date.parse(f.at) > 36 * 3600000) p.push('<b>no upload for more than 36 h</b>');
  return p.join(' · ');
}
// (21e) the team's corrections of members' areas and mobiles in the last 24 h
export function memberFixLine(rows: { field: string, cases?: number }[]) {
  const a = rows.filter(r => r.field === 'area').length, m = rows.filter(r => r.field === 'mobile').length, c = rows.reduce((s, r) => s + (r.field === 'mobile' ? +(r.cases || 0) : 0), 0);
  return `Member corrections in 24 h: ${a} area, ${m} mobile${c ? ` (${c} open delivery case(s) got the new number)` : ''}`;
}
// (21h) the member's agent: changes in 24 h (pure; tested)
export function memberOwnerLine(rows: { now_agent?: string | null, cases?: number }[]) {
  const c = rows.reduce((s, r) => s + +(r.cases || 0), 0);
  return `Member agents set in 24 h: ${rows.filter(r => r.now_agent).length} member(s), ${rows.filter(r => !r.now_agent).length} cleared${c ? ` (${c} open case(s) moved)` : ''}`;
}
async function chronicHealth(now: number) {
  const { data: st, error } = await db.from('chronic_member_state').select('last_at,last,file').eq('id', 1).maybeSingle();
  if (error) throw new Error(error.message);
  const gf = globemedFresh((st as any)?.file || {}, now);
  const { count: oo } = await db.from('dlv_optout').select('id', { count: 'exact', head: true }).is('removed_at', null);
  const { data: v } = await db.from('member_contact_view').select('member,n').gte('at', new Date(now - DAY).toISOString()).limit(5000);
  const x = chronicSummary(st, oo || 0, (v || []) as any[], now);
  return `<p>Chronic members: ${x.members ?? '–'} in the ${x.month || '–'} GlobeMed file · mobile from i-CARE ${x.icare}, PSP ${x.psp}, file ${x.file} · <b>no mobile ${x.none ?? '–'}</b>`
    + `${x.noCarrier ? ` · ${x.noCarrier} without a Risk Carrier` : ''} · rebuilt ${x.at ? cairo(new Date(x.at)) : 'never'}${x.old ? ' (<b>more than a day ago</b>)' : ''}`
    + ` · asked not to be contacted: ${x.optouts} · full numbers opened in 24 h: ${x.one} one by one, ${x.bulk} in cycle checks</p>`
    + `<p>GlobeMed data: ${gf}</p>`
    + await (async () => { const { data: fx } = await db.from('member_fix_log').select('field,cases').gte('at', new Date(now - DAY).toISOString()).limit(5000); return `<p>${memberFixLine((fx || []) as any[])}</p>`; })().catch(() => '')
    + await (async () => { const { data: ow } = await db.from('member_owner_log').select('now_agent,cases').gte('at', new Date(now - DAY).toISOString()).limit(5000); return `<p>${memberOwnerLine((ow || []) as any[])}</p>`; })().catch(() => '')
    + await (async () => { const { data: cr } = await db.rpc('dlv_carriers'); const L = Array.isArray(cr) ? cr as string[] : []; return `<p>Delivery carriers (Admin › Pharmacy portal): ${L.length ? L.join(', ') : 'every carrier'}</p>`; })().catch(() => '');
}
async function appSpeedHealth(now: number) {
  const { data, error } = await db.from('app_speed').select('at,who,pc,version,start_ms,cache_ms,events,fold_ms,full_late,inc,up_min').gte('at', new Date(now - DAY).toISOString()).limit(5000);
  if (error) throw new Error(error.message);
  const x = speedSummary((data || []) as any[]); if (!x.browsers) return '<p>App speed: no app reported in 24 h</p>';
  return `<p>App speed (24 h): ${x.browsers} browser(s) · ${x.starts} start(s): median ${x.s(x.startMed)}${x.startMax !== null && x.startMax > 5000 ? ` · <b>slowest ${x.s(x.startMax)}</b>` : ` · slowest ${x.s(x.startMax)}`}`
    + ` · cache read ${x.cacheMed === null ? '–' : x.cacheMed + ' ms'} · full rebuild ${x.foldMed === null ? '–' : x.foldMed + ' ms'} (${x.events || 0} events) · ${x.inc} live update(s) one by one, ${x.late} full rebuild(s) for late events`
    + `${x.old ? ` · <b>${x.old} browser(s) on an older app version</b>` : ''}</p>`;
}
// (20 Dec 2026) agents' WhatsApp: the switch (Admin › Pharmacy portal) and the check before a job goes to the PC – only to an active team member's number
async function dlvAgentCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvAgentWa').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean };
}
// (28l) a notice of the test card goes to the test number, whose owner is the “member” too: its first lines say it is the agent's copy (pure; tested)
export const dlvTestCopy = (r: any, text: string) => r && r.kind === 'team' && ((r.doc || {}).test === true || / · test card → /.test(String(r.chat_name || '')))
  ? '🧪 تجربة – دي نسخة الـ agent، مش رسالة للعميل\n(وصلتك لأن الحالة على كارت التجربة. العميل الحقيقي مش بتوصله)\n———\n' + text : text;
// the one case a team notice is about: from its reference, else its only case; 0 for summaries and lists (they are about many cases) (pure; tested)
export const dlvNoticeCase = (r: any) => { const m = /^dlv:(\d+):/.exec(String((r && r.ref) || '')), l = ((r && r.doc) || {}).cases;
  return m ? +m[1] : !['dlv_digest', 'dlv_summary'].includes(r && r.purpose) && Array.isArray(l) && l.length === 1 ? +l[0] : 0; };
// the last 10 digits of a mobile, however it was typed: 010…, 2010…, 0020…, Arabic digits (pure; tested)
export const phone10 = (v: unknown) => String(v ?? '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632)).replace(/\D/g, '').slice(-10);
async function dlvAgentCheck(r: any) {
  if ((await dlvAgentCfg()).on === false) return 'agents’ updates are switched off (Admin › Pharmacy portal)';
  const to = waLocal(String(r.chat_id).replace(/@c\.us$/, ''));
  if ((r.doc || {}).test === true && ((await waCfg()).testNumbers || []).includes(to)) return '';   // (28a) the test card's notices go to a test number, which is no agent's
  const { data: a } = await db.from('dlv_agent_phone').select('profile_id,on_wa').eq('mobile', to).eq('on_wa', true).limit(1).maybeSingle();
  if (!a) return 'not an agent’s number any more';
  const own = dlvNoticeCase(r);   // (28l) a notice about one case never goes to the mobile of that case's own member, even when it is saved as an agent's number
  if (own) {
    const { data: c, error } = await db.from('dlv_case').select('mobile').eq('id', own).maybeSingle();
    if (error) return 'the case could not be checked';
    if (c && phone10((c as any).mobile) && phone10((c as any).mobile) === phone10(to)) return 'this is the mobile of the member of the case';
  }
  const { data: p } = await db.from('profiles').select('active').eq('id', (a as any).profile_id).maybeSingle();
  return p && (p as any).active ? '' : 'the agent is no longer active';
}
// ---- (20 Dec 2026, 21a) the i-CARE approval pull – PILOT. The Chronic PC asks for the next pull, sends a picture of every
// screen, waits on the medicines screen for the agent's ✓ in Sarwa Chronic (never its own, until the pilot is done and the
// Admin turned "automatic" on), then reports the approval. DRY RUN (the default): it presses ✗ on the medicines screen.
async function pullCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'icarePull').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean; dry?: boolean; auto?: boolean; autoAll?: boolean; autoCards?: string[]; cap?: number };
}
// (22a) every rule lives in the database (20261231130000): what may start now, the retries, the last check before ✓, the end and who is told.
async function pullNext(body: any) {
  const { data, error } = await db.rpc('icare_pull_take', { p_pc: str(body.pc, 40), p_v: Math.floor(+body.v || 0) });
  return error ? { error: error.message } : data;
}
const pullItems = (x: any) => (Array.isArray(x) ? x : []) as any[];
// the case's other medicines: not agreed (others), and those of the case that are not in this withdrawal (withdrawn, or set to 0 by the agent, before)
async function pullOthers(r: any) {
  // (28 Dec 2026) “none of the agreed items”, said by a person on an earlier screen of this case: that code is not asked again in the system's own night
  // try for the same items (it would wait for nobody). A withdrawal asked by a person asks again, so a wrong answer can be put right; so does an item added later
  const { data: P } = r.rest !== true ? { data: [] } : await db.from('icare_pull').select('id,rows,items').eq('case_id', +r.case_id); const codes = [...new Set(pullItems(P).filter((p) => +p.id !== +r.id && pullItems(r.items).every((i) => pullItems(p.items).some((y) => +y.n === +i.n && y.medicine === i.medicine))).flatMap((p) => pullItems(p.rows)).filter((x) => x.pick === 'none' && str(x.code, 20)).map((x) => str(x.code, 20)))];
  const none = codes.map((med_code, k) => ({ n: -1000 - k, medicine: '', med_code, taken: 'none of the agreed items – said before' }));
  const { data: c } = await db.from('dlv_case').select('items').eq('id', +r.case_id).maybeSingle(); const known = new Set([...pullItems(r.items), ...pullItems(r.others)].map((i) => +i.n));
  return [...pullItems(r.others), ...pullItems((c as any)?.items).map((i, n) => ({ n, medicine: i.medicine, med_code: i.med_code, taken: 'not in this withdrawal – withdrawn, or set to 0, before' })).filter((i) => !known.has(i.n) && i.med_code), ...none];
}
// the Snapshot before a pull: which of the agreed items are approved already (elsewhere = stop, here = attach it, some = pull the rest)
const PULL_ALIKE = '0 alike approval in the Snapshot';
async function pullCheck(body: any) {
  const { data: r } = await db.from('icare_pull').select('id,case_id,status,items,others,steps,pharmacy_id,rest').eq('id', +body.id).maybeSingle();
  if (!r || (r as any).status !== 'preparing') return { error: 'not running' };
  const all = pullItems((r as any).items), have = pullHave(all, pullItems(body.meds).slice(0, 400), pullItems(body.here).slice(0, 400), await pullOthers(r));
  const full = have.filter((h) => !h.part), left = all.filter((i) => !full.some((h) => h.n === i.n));
  // what is approved on our own pharmacy already is kept however the pull ends (27 Dec 2026: such an item is not reminded). A problem here never stops the pull
  const { error: hErr } = await db.from('icare_pull').update({ have_here: full.filter((h) => h.here).map((h) => ({ n: h.n, medicine: all.find((i) => i.n === h.n)?.medicine ?? null, ph: (r as any).pharmacy_id ?? null })) }).eq('id', (r as any).id); if (hErr) console.warn('have_here not kept: ' + hErr.message);
  // an approval of something alike is kept with the pull: if it ends before the medicines screen, a person is told all the same (pullResult)
  // (28 Dec 2026) a medicine i-CARE refused before is kept too, but apart: it is no approval, so it is still asked again on the next days
  const alike = have.map((h) => h.alike).filter(Boolean), refused = have.map((h) => h.refused).filter(Boolean), steps = pullItems((r as any).steps);
  if ((alike.length || refused.length) && steps.length < 12) { const { error } = await db.from('icare_pull').update({ steps: [...steps, { step: PULL_ALIKE, at: nowIso(), pic: '', page: { alike, refused, n: have.filter((h) => h.alike).map((h) => h.n) } }] }).eq('id', (r as any).id); if (error) return { error: error.message }; }
  return { ok: true, have: full, part: have.filter((h) => h.part), left: left.length, here: full.length > 0 && full.some((h) => h.here) };
}
async function pullStep(body: any) {
  const id = +body.id; const { data: r } = await db.from('icare_pull').select('id,case_id,status,steps,dry,mode,items,others,rest,pharmacy_id').eq('id', id).maybeSingle();
  if (!r || !['preparing', 'approved', 'cancel'].includes((r as any).status)) return { error: 'not running' };
  const steps = Array.isArray((r as any).steps) ? (r as any).steps : []; if (steps.length >= 12) return { error: 'too many steps' };
  let pic = '';
  if (typeof body.pic === 'string' && body.pic.length > 100 && body.pic.length < 4_000_000) {
    const bytes = Uint8Array.from(atob(body.pic), (ch) => ch.charCodeAt(0));
    if (bytes[0] === 0x89 && bytes[1] === 0x50) { pic = `icare-pull/${id}/${steps.length + 1}-${str(body.step, 20).replace(/[^a-z0-9]+/gi, '-')}.png`;
      const { error } = await db.storage.from(BUCKET).upload(pic, bytes, { contentType: 'image/png', upsert: true }); if (error) pic = ''; }
  }
  steps.push({ step: str(body.step, 40), at: nowIso(), pic, page: (() => { try { const s = JSON.stringify(body.page ?? null); return s.length <= 20000 ? JSON.parse(s) : { cut: true, text: s.slice(0, 20000) }; } catch { return null; } })() });
  const upd: Record<string, unknown> = { steps };
  let plan: any = null;
  if (Array.isArray(body.rows)) {   // the medicines screen: each row is agreed / other / check (22a); the agent checks, or the PC goes on by the plan (auto)
    const done = pullItems(body.have).map((h: any) => +h.n), its = pullItems((r as any).items);
    plan = pullMatch(its.filter((i) => !done.includes(+i.n)), [...(await pullOthers(r)), ...its.filter((i) => done.includes(+i.n)).map((i) => ({ ...i, taken: 'already approved in this period' }))],
      body.rows.slice(0, 40).map((x: any) => ({ name: str(x.name, 120), code: str(x.code, 20), signa: str(x.signa, 60), presc: +x.presc || 0, unit: str(x.unit, 20), claimed: +x.claimed || 0, qty: +x.qty || 0, max: +x.max || 0 })),
      pullItems(body.part));   // approved before with a smaller quantity, or something alike under another code: a person looks
    upd.rows = plan.rows; upd.fp = str(body.fp, 80);
    // (28 Dec 2026) the name i-CARE shows for the pharmacy's code: only the name a person confirmed goes on by itself
    upd.prov_name = str(body.prov, 120).replace(/\s+/g, ' ').trim() || null;
    const key = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().toUpperCase(); let named = false;
    if ((r as any).mode === 'auto' && upd.prov_name) { const { data: pv } = await db.from('dlv_provider').select('icare_name').eq('id', (r as any).pharmacy_id).maybeSingle(); named = !!key((pv as any)?.icare_name) && key((pv as any).icare_name) === key(upd.prov_name); }
    const st = (r as any).status, auto = (r as any).mode === 'auto' && !plan.check && named;
    if ((r as any).mode === 'auto' && !auto) { upd.mode = 'assisted'; upd.auto_no = [plan.check ? 'a medicine on the screen needs a person' : '', named ? '' : upd.prov_name ? 'i-CARE shows another pharmacy name' : 'i-CARE showed no pharmacy name'].filter(Boolean).join(' · '); }   // never automatic on a row nobody is sure about
    if (st === 'preparing' && !(r as any).dry && !auto && !plan.none) { upd.status = 'waiting'; upd.waiting_at = nowIso(); }
    plan = { want: plan.want, check: plan.check, none: plan.none, auto };
  }
  const { error } = await db.from('icare_pull').update(upd).eq('id', id); if (error) return { error: error.message };
  return { ok: true, pic: !!pic, ...(plan ? { plan } : {}) };
}
async function pullPoll(body: any) {
  const { data: r } = await db.from('icare_pull').select('status,qty,fp,decided_by').eq('id', +body.id).maybeSingle();
  return r ? { ok: true, status: (r as any).status, qty: (r as any).qty, fp: (r as any).fp, by: (r as any).decided_by } : { error: 'no pull' };
}
// the last question before ✓ (also where an automatic pull gets its ✓)
async function pullGate(body: any) {
  const { data, error } = await db.rpc('icare_pull_gate', { p_id: +body.id, p_fp: str(body.fp, 80), p_qty: Array.isArray(body.qty) ? body.qty.slice(0, 40).map((v: any) => +v || 0) : null });
  return error ? { error: error.message } : data;
}
// ---- (21g, 20 Dec 2026) the pharmacy's WhatsApp group: "new cases" and the pulled approval – both queued by the database ----
// before sending: the group is still this pharmacy's (any active pharmacy for a send message; the case's pharmacy for an approval) and the case is not removed
// (28a) a step message that waited for the morning: is it still true? (pure; tested) A later step is no reason to stop it.
export function dlvStepWhy(ref: string, c: any): string {
  const m = /^dlv:\d+:(sent|ready)(?::(\d+))?$/.exec(ref || ''); if (!m) return '';
  const early = ['prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'details_confirmed', 'cancelled', 'not_needed'];
  if (!c || c.removed_at || (m[1] === 'sent' ? early : [...early, 'at_provider', 'received', 'preparing', 'item_missing']).includes(c.stage)) return 'the case changed before the message left (' + (c && !c.removed_at ? c.stage : 'removed') + ')';
  return m[1] === 'sent' && m[2] && String(c.batch_id || 0) !== m[2] ? 'the case went to another pharmacy meanwhile' : '';
}
async function dlvStepCheck(r: any): Promise<string> {
  const on = (await dlvDigestCfg()).mode === 'on', late = r.purpose === 'dlv_sent' && ((await dlvOfferCfg()) as any).autoSend === 'on'; if (!on && !late) return '';   // off: as before
  const { data: c, error } = await db.from('dlv_case').select('stage,removed_at,batch_id').eq('id', +(/^dlv:(\d+):/.exec(String(r.ref || '')) || [])[1] || 0).maybeSingle();
  if (!error && late && ['ready', 'dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed'].includes((c as any)?.stage)) return 'the case is further already';   // (34b) held over Friday and overtaken
  return error || !on ? '' : dlvStepWhy(String(r.ref || ''), c);
}
const DLV_NOW_PURPOSES = ['dlv_group_early', 'dlv_group_update', 'dlv_group_halt'];
// (35f) a list the PC took and never answered: only an early notice, a change or a stop after it counts – another list does not, as before (pure; tested)
export function dlvGroupCount(r: any, rows: any[]): any[] { return r.resent || DLV_NOW_PURPOSES.includes(r.purpose) ? rows : rows.filter((n) => DLV_NOW_PURPOSES.includes(n.purpose)); }
// (35f) did a newer message about one of these cases go to the group? An old text never comes after it (pure; tested). For a stop only "go on" (line 0), a list or a newer stop counts: a change of the time does not take the stop back
export function dlvGroupLater(cases: number[], rows: any[], halt = false): boolean { return rows.some((n) => (!halt || n.purpose !== 'dlv_group_update' || ((n.doc || {}).lines || {})['0'] !== undefined) && ((n.doc || {}).cases || []).some((id: any) => cases.map(Number).includes(+id))); }
// (35f) '' = the message may go. ids = the pharmacies of this group, early = the open early notices of its cases (pure; tested)
export function dlvGroupNowWhy(r: any, ids: number[], cases: any[], early: any[]): string {
  const L = ((r.doc || {}).cases || []).map(Number) as number[], go = r.purpose === 'dlv_group_update' && ((r.doc || {}).lines || {})['0'] !== undefined;   // "it is back" goes also when the medicines had left
  const at = (c: any) => !c.removed_at && ids.includes(+c.pharmacy_id) && ['at_provider', 'received', 'preparing', 'item_missing', 'ready', ...(go ? ['dispensed', 'out_for_delivery', 'delivery_failed', 'details_confirmed'] : [])].includes(c.stage);
  const has = L.filter((id) => cases.some((c) => +c.id === id && at(c)) || early.some((e) => +e.case_id === id && ids.includes(+e.pharmacy_id))).length;
  // "stop" always goes; only a late second try is left out when the case is with this pharmacy again (not after the member's own "no": the case stays there)
  if (r.purpose === 'dlv_group_halt') return r.resent && has && !/^dlvg:halt:f/.test(String(r.ref || '')) ? 'the case is with this pharmacy again' : '';
  if (!has) return 'no case of it is with this pharmacy any more';
  return r.purpose === 'dlv_group_early' && r.resent && has < L.length ? 'the list changed – the pharmacy has the present one on the portal' : '';
}
async function dlvGroupCheck(r: any): Promise<string> {
  const { data: pv } = await db.from('dlv_provider').select('id').eq('wa_group', String(r.chat_id)).eq('active', true);   // two branches may share one group
  if (!pv || !pv.length) return 'the group is no longer linked to an active pharmacy';
  const m = /^dlv:(\d+):group:/.exec(String(r.ref || ''));
  if (m) { const { data: c } = await db.from('dlv_case').select('pharmacy_id,removed_at,stage').eq('id', +m[1]).maybeSingle();
    if (!c || (c as any).removed_at || ['cancelled', 'not_needed', ...(r.purpose === 'dlv_group_approval' ? [] : ['closed'])].includes((c as any).stage)) return 'the case was removed / cancelled';
    if (!(pv as any[]).some((x) => x.id === (c as any).pharmacy_id)) return 'the case is no longer at this pharmacy'; }
  // (28a) a list that is sent again: every case must still be there
  const L = ((r.doc || {}).cases || []) as number[];
  // (35f) the early notice, a change, a stop – and the first try of a list whose cases all left meanwhile
  if (/^dlvg:/.test(String(r.ref || '')) && L.length && (!r.resent || DLV_NOW_PURPOSES.includes(r.purpose))) {
    const ids = (pv as any[]).map((x) => +x.id), { data: cs, error: ce } = await db.from('dlv_case').select('id,pharmacy_id,removed_at,stage').in('id', L); if (ce) throw new Error('the cases could not be read: ' + ce.message);
    const { data: ea, error: ee } = DLV_NOW_PURPOSES.includes(r.purpose) ? await db.from('dlv_early').select('case_id,pharmacy_id').eq('state', 'open').in('case_id', L) : { data: [], error: null }; if (ee) throw new Error('the early notices could not be read: ' + ee.message);
    let later = false; if (r.resent || (r.tries || 0) > 0) { const { data: nx, error: ne } = await db.from('wa_outbox').select('purpose,doc').gt('id', r.id).eq('chat_id', String(r.chat_id)).like('ref', 'dlvg:%').in('status', ['sending', 'sent']).limit(500); if (ne) throw new Error('the later messages could not be read: ' + ne.message); later = dlvGroupLater(L, dlvGroupCount(r, (nx || []) as any[]), r.purpose === 'dlv_group_halt'); }
    if (later) return r.purpose === 'dlv_group_halt' ? ids.length > 1 ? 'the list changed – two pharmacies share this group' : 'the case is with this pharmacy again' : 'the list changed – a newer message went to the group';
    return dlvGroupNowWhy(r, ids, (cs || []) as any[], (ea || []) as any[]);
  }
  if (r.resent && /^dlvg:/.test(String(r.ref || '')) && L.length) { const { data: cs, error: ce } = await db.from('dlv_case').select('id,pharmacy_id,removed_at,stage').in('id', L); if (ce) throw new Error('the cases could not be read: ' + ce.message);   // it stays queued for the next try
    if (((cs || []) as any[]).filter((c) => !c.removed_at && (pv as any[]).some((x) => x.id === c.pharmacy_id) && ['at_provider', 'received', 'preparing', 'item_missing', 'ready'].includes(c.stage)).length !== L.length) return 'the list changed – the pharmacy has the present one on the portal'; }
  return '';
}
async function pullResult(body: any) {
  const id = +body.id; const { data: r } = await db.from('icare_pull').select('id,case_id,status,dry,steps,rows,qty').eq('id', id).maybeSingle(); if (!r) return { error: 'no pull' };
  const p: any = r; let path: string | null = null;
  if (!['done', 'failed', 'skipped', 'cancelled', 'queued'].includes(p.status) && !p.dry && typeof body.eob === 'string' && body.eob.length > 100 && body.eob.length < 9_000_000) {
    const bytes = Uint8Array.from(atob(body.eob), (ch) => ch.charCodeAt(0));
    if (bytes[0] === 0x25 && bytes[1] === 0x50) {   // %PDF
      const to = `dlv-approval/${p.case_id}/${Date.now()}-icare.pdf`;
      const { error } = await db.storage.from(BUCKET).upload(to, bytes, { contentType: 'application/pdf', upsert: false }); if (!error) path = to;
    }
  }
  // nothing to withdraw on the screen, but the Snapshot had an approval of something alike: not "not posted yet" again and again – a person now ('alike' has no next try)
  // any other failure keeps its own code and reason; the approval is added to it
  const none = body.code === 'not_posted', alike = body.status === 'failed' ? pullItems(p.steps).filter((s: any) => s.step === PULL_ALIKE).flatMap((s: any) => pullItems(s.page?.alike)) : [];
  const refused = body.status === 'failed' ? pullItems(p.steps).filter((s: any) => s.step === PULL_ALIKE).flatMap((s: any) => pullItems(s.page?.refused)) : [];
  // (27 Dec 2026) ✓ was given: what i-CARE's Snapshot has now against what was asked. A difference is a question for a person (alert items_differ), never corrected here
  const cmp = body.status === 'done' && str(body.ssnbr, 40) && Array.isArray(body.seen) && Array.isArray(p.rows) ? pullSeen(p.rows, pullItems(body.qty).length ? body.qty : pullItems(p.qty), pullItems(body.seen).slice(0, 80)) : null;
  const differ = !!cmp && cmp.diff.length > 0 && !str(body.code, 30); if (cmp && differ) { body.qty = cmp.qty; body.error = ['asked and approved are not the same: ' + cmp.diff.join(' · ').slice(0, 900), body.error].filter(Boolean).join(' · '); }
  const { data, error } = await db.rpc('icare_pull_finish', { p_id: id, p_status: str(body.status, 20), p_code: differ ? 'items_differ' : alike.length && none ? 'alike' : str(body.code, 30) || null, p_error: str((none ? [...new Set(alike), body.error] : [body.error, ...new Set(alike)]).concat([...new Set(refused)]).filter(Boolean).join(' · '), 1200) || null, p_ssnbr: str(body.ssnbr, 40) || null, p_path: path,
    p_qty: Array.isArray(body.qty) ? body.qty.slice(0, 40).map((v: any) => +v || 0) : null, p_have: Array.isArray(body.have) ? body.have.slice(0, 40) : null });
  if (error) return { error: error.message };
  await log({ direction: 'system', action: 'icare_pull', ok: (data as any)?.status !== 'failed' && !(data as any)?.error, actor: 'i-CARE pull', detail: { id, case: p.case_id, asked: str(body.status, 20), dry: p.dry, compared: cmp ? (cmp.diff.length ? 'different' : 'the same') : undefined, ...(data as any), got: undefined, missing: undefined } });
  return data;
}
// ---- (22e, 21 Dec 2026) the approval PDF a person downloaded from i-CARE: the Chronic PC asks which cases wait for one, and sends it ----
async function pdfWaits() {
  if ((await pullCfg()).pdfAuto === false) return [];
  const { data, error } = await db.from('icare_pull').select('id,case_id,ssnbr,status,alert,code').eq('dry', false).is('eob_path', null).not('ssnbr', 'is', null).in('status', ['done', 'skipped'])
    .gte('done_at', new Date(Date.now() - 14 * DAY).toISOString()).order('id', { ascending: false }).limit(200); if (error) throw new Error(error.message);
  const L = ((data || []) as any[]).filter((x) => x.ssnbr && (x.status === 'done' ? !x.alert : x.code === 'here')); if (!L.length) return [];
  const { data: cs, error: e2 } = await db.from('dlv_case').select('id,member').in('id', [...new Set(L.map((x) => x.case_id))]).is('removed_at', null); if (e2) throw new Error(e2.message);
  const card = new Map(((cs || []) as any[]).map((c) => [c.id, String(c.member || '')]));
  return L.filter((x) => card.get(x.case_id)).map((x) => ({ pull: x.id, case: x.case_id, ssnbr: x.ssnbr, card: card.get(x.case_id) }));
}
async function pdfAttach(body: any) {
  const w = (await pdfWaits()).find((x) => x.pull === +body.pull), no = str(body.ssnbr, 14);
  if (!w || !String(w.ssnbr).split(' ').includes(no) || w.card !== str(body.card, 20)) return { error: 'no case waits for this approval' };
  if (typeof body.pdf !== 'string' || body.pdf.length < 100 || body.pdf.length > 8_400_000) return { error: 'the file is empty or bigger than 6 MB' };
  const bytes = Uint8Array.from(atob(body.pdf), (ch) => ch.charCodeAt(0));
  if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') return { error: 'not a PDF' };
  const path = `dlv-approval/${w.case}/${Date.now()}-pc.pdf`;
  const up = await db.storage.from(BUCKET).upload(path, bytes, { contentType: 'application/pdf', upsert: false }); if (up.error) return { error: up.error.message };
  const { data, error } = await db.rpc('dlv_approval_put', { p_case: w.case, p_path: path, p_ssnbr: no, p_group: (await pullCfg()).pdfGroup === true, p_by: 'the Chronic PC (downloaded from i-CARE)' });
  if (error) { await db.storage.from(BUCKET).remove([path]); return { error: error.message }; }   // only the copy uploaded a moment ago
  await log({ direction: 'system', action: 'icare_pdf_attach', ok: true, actor: 'i-CARE pull', detail: { pull: w.pull, case: w.case, group: (data as any)?.group || '' } });
  return { ok: true, group: (data as any)?.group || '' };
}
async function slaModeHealth() {   // (27 Dec 2026) the daily report's line: the SLA clock (Admin › Business hours & SLA, hours.calendar_mode)
  const { data, error } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'hours').order('seq', { ascending: false }).limit(1); if (error) throw new Error(error.message);
  const h: any = ((data || [])[0] as any)?.d?.value || {};
  if (!h.calendar_mode) {   // saved by an old open tab: the last chosen clock counts, as in the app
    const { data: md, error: e2 } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'hours').not('d->value->>calendar_mode', 'is', null).order('seq', { ascending: false }).limit(1); if (e2) throw new Error(e2.message);
    h.calendar_mode = ((md || [])[0] as any)?.d?.value?.calendar_mode; }
  const m = h.calendar_mode === '24_7' ? '24/7' : h.calendar_mode === 'every_day' ? 'every day ' + (h.start ?? 9) + ':00–' + (h.end ?? 17) + ':00, weekends and holidays included' : 'business hours (weekends and holidays do not count)';
  return `<p>SLA clock: <b>${m}</b>${(h.holidays || []).length ? ' · ' + h.holidays.length + ' holiday(s) saved' + (m.startsWith('business') ? '' : ', not applied to the SLA of new tickets') : ''}</p>`;
}
async function portalAccountHealth() {   // (27 Dec 2026) the daily report's line
  const c: any = await config(), h: any = await getState('health'); if (c.mode !== 'browser') return '';
  const b = c.account === 'backup';
  return `<p>Portal sign-in: <b>${b ? 'the BACKUP account' : 'the main account'}</b>${b && c.accountAt ? ' since ' + cairo(new Date(c.accountAt)) + ' (' + String(c.accountBy || '?').replace(/</g, '&lt;') + ')' : ''} · backup account ${h.backup === true ? 'saved on the PC' : 'not saved'}${h.ok === false && h.loggedIn === false && (h.account || 'main') === (b ? 'backup' : 'main') ? ' · <b>the Portal refuses the sign-in</b>' : ''}</p>`;
}
// (Part B) the paper run and the copy of the month: is it on, did it run, what did it answer. It acts on nothing
async function refillHealth(now: number) {
  const { data: r, error } = await db.rpc('refill_health'); if (error) throw error;
  const late = !r.copy_at || now - Date.parse(r.copy_at) > 14 * 3600000, quiet = r.on && now - Math.max(Date.parse(r.last_at || 0) || 0, Date.parse(r.set_at || 0) || 0) > 30 * 3600000;   // from the last run, or from the day it was switched on
  return `<p>Automatic cycle (paper run, acts on nothing): <b>${r.on ? 'on' : 'off'}</b>${r.on ? ` · last 24 h: ${r.asked} asked, ${r.pass} would go, ${r.stop} would stop${r.errors ? ` · <b>${r.errors} error(s)</b>` : ''}${quiet ? ' · <b>it did not run in the last 30 hours</b>' : r.last_at ? '' : ' · it has not run yet'}` : ''}`
    + ` · monthly copy: ${late ? '<b>not made in the last 14 hours</b>' : 'made'} (${r.lines} lines)</p>`;
}
async function dlvPullHealth(now: number) {   // (22a) the daily report's line
  const cfg = await pullCfg(), since = new Date(now - DAY).toISOString();
  const { data, error } = await db.from('icare_pull').select('status,code,alert,dry,due_at,done_at,missing').or('done_at.gte.' + since + ',status.in.(queued,preparing,waiting,approved,cancel)').limit(3000); if (error) throw new Error(error.message);
  const L = ((data || []) as any[]).filter((x) => !x.dry), dn = L.filter((x) => x.done_at), open = L.filter((x) => !x.done_at);
  const late = open.filter((x) => x.status === 'queued' && Date.parse(x.due_at) < now - 30 * 60000).length, bad = dn.filter((x) => x.status === 'failed' || ['unconfirmed', 'wrong_pharmacy', 'items_differ'].includes(x.alert)).length;
  const { count: un } = await db.from('dlv_notice').select('id', { count: 'exact', head: true }).eq('audience', 'team').eq('level', 'bad').is('seen_at', null);
  const noPdf = cfg.pdfAuto === false ? -1 : (await pdfWaits()).length;
  const { data: wt, error: wErr } = await db.rpc('icare_pull_waiting'), W = ((wt || []) as any[]).filter((x) => (x.items !== null || x.question) && !(+x.days < 0)), oldest = Math.max(0, ...W.map((x) => +x.days || 0));   // (27 Dec 2026)
  const left = ` · cases with agreed items and no approval yet: ${wErr ? '<b>could not be counted</b>' : W.length ? `<b>${W.length}</b>, the oldest ${oldest} day(s)` : 'none'} (daily reminder: ${(cfg as any).remind === false ? '<b>off</b>' : 'on'})`;
  return `<p>Approval withdrawals (i-CARE): <b>${cfg.on !== true ? 'off' : cfg.dry !== false ? 'dry run' : cfg.auto === true ? 'on, automatic after the pilot for ' + (cfg.autoAll === true ? 'every member' : (cfg.autoCards || []).length + ' card(s) on the start list') : 'on, the agent checks'}</b> · in 24 h: ${dn.filter((x) => x.status === 'done' && !x.alert).length} withdrawn`
    + `${bad ? ` · <b>${bad} need a person</b>` : ''} · ${open.length} planned / running${late ? ` · <b>${late} late</b>` : ''} · ${un || 0} red notice(s) not read · PDF by itself: ${noPdf < 0 ? 'off' : 'on' + (noPdf ? `, <b>${noPdf} wait for Print in i-CARE</b>` : '')}${left}</p>`;
}
async function dlvOfferHealth(now: number) {
  const cfg = await dlvOfferCfg(); const since = new Date(now - DAY).toISOString();
  const { data: j } = await db.from('wa_outbox').select('status').eq('purpose', 'dlv_offer').is('doc->>trial', null).gte('created_at', since);
  const J = (j || []) as any[], cnt = (L: string[]) => J.filter((x) => L.includes(x.status)).length;
  const { count: opened } = await db.from('dlv_link').select('id', { count: 'exact', head: true }).gte('first_open_at', since);
  const { data: ans } = await db.from('dlv_case').select('decision').eq('answer_via', 'page').neq('source', 'trial').gte('answer_at', since);
  const A = (ans || []) as any[];
  const { count: quiet } = await db.from('dlv_case').select('id', { count: 'exact', head: true }).eq('stage', 'offered').neq('source', 'trial').lt('offer_at', new Date(now - 2 * DAY).toISOString());
  return `<p>Member offers: <b>${cfg.on === true ? 'on' : 'off'}</b>${cfg.testOnly !== false ? ' (test numbers only)' : ' (<b>real members</b>)'} · member areas: ${Array.isArray((cfg as any).areas) && (cfg as any).areas.length ? (cfg as any).areas.length + ' (Admin list)' : 'the default list'} · in 24 h: ${cnt(['sent'])} sent · ${cnt(['queued', 'sending'])} waiting`
    + `${cnt(['failed', 'cancelled']) ? ` · <b>${cnt(['failed', 'cancelled'])} not sent</b>` : ''} · ${opened || 0} link(s) opened · ${A.filter((a) => a.decision === 'agreed').length} chose delivery · `
    + `${A.filter((a) => a.decision === 'not_needed').length} collect it themselves${quiet ? ` · <b>${quiet} offered more than 2 days ago with no answer</b>` : ''}</p>`
    + await (async () => { const { data: u } = await db.from('wa_outbox').select('purpose,status,error').in('purpose', ['dlv_dispensed', 'dlv_delivered']).gte('created_at', since);
        const U = (u || []) as any[], n = (p: string, s: string[]) => U.filter((x) => x.purpose === p && s.includes(x.status)).length, bad = U.filter((x) => ['failed', 'cancelled'].includes(x.status) && !/delivered right after it/.test(String(x.error || ''))).length;   // (32a) joined with “delivered”: nothing is missing
        return `<p>Member delivery updates in 24 h (pharmacy portal): ${n('dlv_dispensed', ['sent'])} “dispensed + approval” · ${n('dlv_delivered', ['sent'])} “delivered” sent${bad ? ` · <b>${bad} not sent</b>` : ''}</p>`; })()
    + await (async () => { const h = await getState('pc_health'); if (!h.at) return '';   // (22u) the Chronic PC's memory and the frozen-bridge restarts
        const cf = pchCfgOf(await getState('pc_health_config')), d = h.day || {}, gb = (mb: any) => mb == null ? '?' : (Math.round(+mb / 102.4) / 10) + ' GB';
        return `<p>Chronic PC health: watchdog <b>${cf.watchdog ? 'on' : 'off'}</b> · last check ${cairo(new Date(h.at))} · memory free now ${gb(h.commitFreeMb)}${d.date ? ` · today: lowest ${gb(d.minCommitMb)}, ${d.lowEpisodes || 0} time(s) out of memory${d.hog ? ' (' + String(d.hog).replace(/</g, '&lt;') + ')' : ''}, ${d.restarts || 0} frozen bridge(s) restarted` : ''}</p>`; })()
    + await (async () => { const { data: g } = await db.from('wa_outbox').select('status,error').in('purpose', ['dlv_agent', 'dlv_agent_now']).neq('status', 'digest').gte('created_at', since);   // (20 Dec 2026)
        const G = (g || []) as any[], { count: phN } = await db.from('dlv_agent_phone').select('profile_id', { count: 'exact', head: true }).eq('on_wa', true), sw = (await dlvAgentCfg()).on !== false;
        const joined = G.filter((x) => x.status === 'cancelled' && /^joined into message #/.test(String(x.error || ''))).length;   // (22o) one message per agent
        const bad = G.filter((x) => ['failed', 'cancelled'].includes(x.status)).length - joined;
        const dg = await dlvDigestCfg(), { data: ds } = await db.from('wa_outbox').select('purpose,status').in('purpose', ['dlv_digest', 'dlv_summary']).gte('created_at', since), S = (ds || []) as any[];   // (28a)
        const { count: wait } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('status', 'digest'), sBad = S.filter((x) => x.status === 'failed').length;
        const sum = `<p>Agents’ summary: <b>${['on', 'test'].includes(dg.mode) ? dg.mode === 'test' ? 'test card only' : 'on' : 'off'}</b> · in 24 h: ${S.filter((x) => x.status === 'sent' && x.purpose === 'dlv_digest').length} summary message(s), ${S.filter((x) => x.status === 'sent' && x.purpose === 'dlv_summary').length} morning summary message(s) sent · ${wait || 0} update(s) waiting for the next one${sBad ? ` · <b>${sBad} failed</b>` : ''}</p>`;
        return sum + `<p>Agents’ WhatsApp (case updates): <b>${sw ? 'on' : 'off'}</b> · ${phN || 0} agent number(s) · in 24 h: ${G.filter((x) => x.status === 'sent').length} sent${joined ? ` · ${joined} joined into one message` : ''}${bad ? ` · <b>${bad} not sent</b>` : ''}</p>`; })()
    + await (async () => { const fresh = new Date(now - 30 * DAY).toISOString();   // (20 Dec 2026) i-CARE reads of every chronic member
        const { count: rd } = await db.from('member_icare').select('member', { count: 'exact', head: true }).gte('read_at', fresh);
        const { count: wt } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('ticket', '').in('status', ['queued', 'taken']);
        const { count: d24 } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('ticket', '').in('status', ['done', 'notfound']).gte('done_at', since);
        const { count: e24 } = await db.from('icare_queue').select('id', { count: 'exact', head: true }).eq('ticket', '').eq('status', 'error').gte('done_at', since);
        return `<p>i-CARE reads (all chronic members, read-only): <b>${rd || 0}</b> read in the last 30 days · ${wt || 0} waiting · in 24 h: ${d24 || 0} read${e24 ? ` · <b>${e24} failed</b>` : ''} · read in the day: <b>${(await otpCfg()).dayReads !== false ? 'on' : 'off'}</b></p>`
          + await (async () => { const L = await liveCfg(), st = await liveStats();   // (22t)
            return `<p>i-CARE live state: <b>${L.on ? 'on' : 'off'}</b> · open cases read every ${L.caseHours} h · in 24 h: ${st.cases24} case read(s), ${st.day24} dispense-day read(s), ${st.card24} from the member card · now: ${st.cancelled ? `<b>${st.cancelled} approval(s) cancelled in i-CARE</b>` : '0 cancelled'}, ${st.approved} new in i-CARE${st.told24 ? ` · ${st.told24} agent notice(s)` : ''}</p>`; })(); })()
    + await (async () => { const p = dlvPaceCfg(cfg), off = cairoOffsetMs(now), today = await dlvSentToday(now, off);
        const { count: waitN } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('purpose', DLV_MEMBER_PURPOSES).is('doc->>trial', null).eq('status', 'queued');
        const { count: remN } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('purpose', 'dlv_remind').is('doc->>trial', null).eq('status', 'sent').gte('sent_at', since);
        const { count: rfN } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('purpose', 'dlv_remind').is('doc->>trial', null).eq('status', 'failed').gte('created_at', since);
        const { count: nrN } = await db.from('dlv_case').select('id', { count: 'exact', head: true }).eq('stage', 'no_reply').neq('source', 'trial').eq('offer_status', 'no answer after 2 reminders').gte('stage_at', since);
        return `<p>Offer pace: ${today} of ${p.dailyCap} member message(s) today · ${p.sendFrom}:00–${p.sendTo}:00 Cairo${p.noFriday ? ', not on Fridays' : ''} · pause ${p.gapMin}–${p.gapMax} s · ${waitN || 0} waiting${waitN ? ` (about ${dlvPaceDays(waitN, today, p.dailyCap)} day(s))` : ''}`
          + ` · reminders ${p.remind ? dlvOneRemind(cfg) ? 'on (every 8 h only)' : 'on' : '<b>off</b>'}: ${remN || 0} sent in 24 h${rfN ? ` · <b>${rfN} failed</b>` : ''} · ${nrN || 0} moved to No reply</p>`
          + await (async () => { const md = String(cfg.reply || 'off'); if (!['test', 'on'].includes(md)) return '<p>Answers on WhatsApp (1 / 2 / 3) and reminders every 8 hours: <b>off</b></p>';   // (30b)
            const { data: wr, error: we } = await db.from('dlv_offer_wa').select('ack,delivered_at,read_at,replied_at,dlv_case!inner(source)').neq('dlv_case.source', 'trial').not('lang', 'is', null).gte('sent_at', new Date(now - 7 * DAY).toISOString()).limit(1000); if (we) return '<p>Answers on WhatsApp: <b>could not be counted</b></p>';
            const { data: an } = await db.from('dlv_case').select('decision').eq('answer_via', 'whatsapp').neq('source', 'trial').gte('answer_at', since).limit(1000), R = (wr || []) as any[], N = (an || []) as any[], blind = R.length > 0 && R.every((x) => x.ack == null);
            return `<p>Answers on WhatsApp (1 / 2 / 3) and reminders every ${DLV_FAST.every} hours: <b>${md === 'test' ? 'test cards only' : 'on'}</b> · offers of 7 days: ${R.length} sent, ${R.filter((x) => x.delivered_at).length} delivered, ${R.filter((x) => x.read_at).length} read, ${R.filter((x) => x.replied_at).length} answered${blind ? ' · <b>the Chronic PC reports no ticks – update the WhatsApp program</b>' : ''}`
              + ` · in 24 h: ${N.filter((a) => a.decision === 'agreed').length} yes, ${N.filter((a) => a.decision === 'not_needed').length} no</p>`; })()
          + await (async () => { const md = ['off', 'on'].includes(String((cfg as any).stopCall)) ? String((cfg as any).stopCall) : 'test';   // (32b)
            const { data: fu, error: fe } = await db.from('dlv_follow').select('kind,state,created_at,done_at,result,dlv_case!inner(source)').neq('dlv_case.source', 'trial').or(`state.neq.done,done_at.gte.${since}`).limit(2000); if (fe) return '<p>Follow-up calls: <b>could not be counted</b></p>';
            const F = (fu || []) as any[], op = F.filter((f) => f.state !== 'done'), old = op.filter((f) => now - Date.parse(f.created_at) > DAY).length, dn = F.filter((f) => f.state === 'done');
            return `<p>Follow-up calls instead of tickets (“stop” / “no, thanks”): <b>${md === 'test' ? 'test card only' : md}</b> · ${op.length} to call${op.length ? ` (${op.filter((f) => f.kind === 'stop').length} asked for no messages)` : ''}${old ? ` · <b>${old} waiting for more than a day</b>` : ''} · ${dn.length} closed in 24 h, ${dn.filter((f) => f.result === 'agreed').length} agreed</p>`; })()
          + await dlvAutoHealth(cfg, since); })();
}
// ---- Chronic Delivery v3, A-4 (17 Dec 2026): pharmacy batches (📤 Send to pharmacy, the 40 / 48 h rule) ----
// (34b) the three switches, and what they did in 24 hours
async function dlvAutoHealth(cfg: any, since: string) {
  const nm = (v: unknown, t: string) => v === 'on' ? 'on' : v === 'test' ? t : 'off';
  const head = `<p>The bot asks for the address, the day and the time: <b>${nm(cfg.talk, 'test card only')}</b> · the system asks when a case was agreed by hand: <b>${nm(cfg.ask, 'test card only')}</b> · automatic send to the pharmacy: <b>${nm(cfg.autoSend, 'on paper only')}</b>`;
  if (![cfg.talk, cfg.ask, cfg.autoSend].some((v) => v === 'on' || v === 'test')) return head + '</p>';
  const [a, l] = [await db.from('dlv_ask').select('state,created_at,dlv_case!inner(source)').neq('dlv_case.source', 'trial').or(`state.in.(queued,asked,reminded,answered,call),updated_at.gte.${since}`).limit(2000), await db.from('dlv_auto_log').select('mode,cases,held,error').gte('at', since).limit(500)];
  if (a.error || l.error) return head + ' · <b>could not be counted</b></p>'; const A = (a.data || []) as any[], L = (l.data || []) as any[], n = (st: string[]) => A.filter((x) => st.includes(x.state)).length, u = (f: (x: any) => any[]) => new Set(L.flatMap(f)).size, bad = L.filter((x) => x.error).length;
  return head + ` · waiting for the member: ${n(['queued', 'asked', 'reminded', 'answered'])}, to call: ${n(['call'])} · in 24 h: ${u((x) => x.cases || [])} case(s) ${cfg.autoSend === 'on' ? 'sent' : 'would go'}, ${u((x) => (x.held || []).map((h: any) => h.case))} held${bad ? ` · <b>${bad} group(s) failed</b>` : ''}</p>`;
}
async function dlvBatchHealth(now: number) {
  const since = new Date(now - DAY).toISOString(), off = cairoOffsetMs(now);
  const today = new Date(now + off).toISOString().slice(0, 10), tomorrow = new Date(now + off + DAY).toISOString().slice(0, 10);
  const { data: lg, error } = await db.from('dlv_batch_log').select('kind,cases,batch_id').gte('at', since); if (error) throw new Error(error.message);
  const L = (lg || []) as any[], sent = L.filter((x) => x.kind === 'send'), back = L.filter((x) => x.kind === 'back');
  const casesN = (A: any[]) => A.reduce((t, x) => t + ((x.cases || []) as any[]).length, 0);
  const { data: w } = await db.from('dlv_case').select('slot_date').eq('stage', 'details_confirmed').neq('source', 'trial').limit(5000);
  const W = (w || []) as any[], late = W.filter((c) => c.slot_date && String(c.slot_date) <= tomorrow).length, past = W.filter((c) => c.slot_date && String(c.slot_date) < today).length;
  return `<p>Pharmacy batches: in 24 h ${casesN(sent)} case(s) sent in ${new Set(sent.map((x) => x.batch_id)).size} batch(es)${back.length ? ` · ${casesN(back)} taken back` : ''}`
    + ` · ${W.length} confirmed, not sent yet${late ? ` · <b>${late} for today / tomorrow${past ? ` (${past} day already passed)` : ''} – send them or choose another day</b>` : ''}</p>`;
}
async function dlvHealthLine(now: number) {
  const month = cairo(new Date(now)).slice(0, 10).split('/').reverse().join('-').slice(0, 7) + '-01';
  const { data: cs, error } = await db.from('dlv_case').select('stage,stage_at').eq('cycle', month).neq('source', 'trial'); if (error) throw new Error(error.message);
  const C = (cs || []) as any[]; const n = (L: string[]) => C.filter((c) => L.includes(c.stage)).length;
  const stuck = C.filter((c) => ['at_provider', 'received', 'preparing'].includes(c.stage) && now - Date.parse(c.stage_at) > 48 * 36e5).length;
  const { data: setEv } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvPortal').order('seq', { ascending: false }).limit(1);
  const on = !!(((setEv && setEv[0] && (setEv[0] as any).d && (setEv[0] as any).d.value) || {}) as any).on;
  const since = new Date(now - DAY).toISOString();
  const { count: act } = await db.from('dlv_provider').select('id', { count: 'exact', head: true }).eq('active', true);
  const { count: ins } = await db.from('dlv_admin_log').select('id', { count: 'exact', head: true }).eq('what', 'portal sign-in').gte('at', since);
  const { count: waiting } = await db.from('dlv_portal_code').select('id', { count: 'exact', head: true }).is('code_hash', null).eq('closed', false).gte('requested_at', new Date(now - 3 * DAY).toISOString());
  const { count: made } = await db.from('dlv_admin_log').select('id', { count: 'exact', head: true }).in('what', ['password set', 'password reset']).gte('at', since);
  const { count: wrong } = await db.from('dlv_admin_log').select('id', { count: 'exact', head: true }).eq('what', 'sign-in refused').gte('at', since);
  const { count: locked } = await db.from('dlv_portal_login').select('id', { count: 'exact', head: true }).gt('locked_until', new Date(now).toISOString());
  const { data: pj } = await db.from('wa_outbox').select('status').eq('kind', 'pharmacy').gte('created_at', since);
  const PJ = (pj || []) as any[], pjSent = PJ.filter((j) => j.status === 'sent').length, pjBad = PJ.filter((j) => j.status === 'failed' || j.status === 'cancelled').length;
  const { data: gj } = await db.from('wa_outbox').select('status,purpose').eq('kind', 'pgroup').gte('created_at', since);
  const { data: nowEv } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvSendNow').order('seq', { ascending: false }).limit(1);
  const bookL = (nowEv && (nowEv[0] as any)?.d?.value?.book) || [];   // (35g) the pharmacies that record the address and the day
  const { data: bj } = Array.isArray(bookL) && bookL.length ? await db.from('dlv_notice').select('kind').in('kind', ['book_done', 'book_held', 'book_no_answer', 'book_not_needed']).gte('at', since).limit(1000) : { data: null };
  const bn = (k: string) => ((bj || []) as any[]).filter((x) => x.kind === k).length, book = bj ? ` · ${bookL.length} pharmacy(ies) call the member: ${bn('book_done')} address(es) and day(s), ${bn('book_held')} to check, ${bn('book_no_answer')} no answer, ${bn('book_not_needed')} not needed` : '';
  const { count: grp } = await db.from('dlv_provider').select('id', { count: 'exact', head: true }).eq('active', true).not('wa_group', 'is', null);
  return `<p>Chronic delivery (${month.slice(0, 7)}): ${C.length} case(s) · ${n(['prepared', 'offered', 'no_reply', 'call_list'])} to contact · ${n(['agreed'])} need details · `
    + `${n(['details_confirmed', 'at_provider', 'received', 'preparing', 'ready'])} on the way to / at the pharmacy · <b>${n(['item_missing'])} item missing</b> · <b>${n(['delivery_failed'])} delivery failed</b> · `
    + `${n(['delivered', 'rated', 'closed'])} delivered · ${n(['not_needed'])} not needed${stuck ? ` · <b>${stuck} waiting at the pharmacy for more than 48 h</b>` : ''}</p>`
    + `<p>Pharmacy portal: <b>${on ? 'on' : 'off'}</b> · ${act || 0} active pharmacy(ies) · ${ins || 0} sign-in(s) in 24 h · ${made || 0} password(s) set by the team · `
    + `${waiting ? `<b>${waiting} password request(s) waiting</b>` : 'no password request waiting'}${wrong ? ` · <b>${wrong} refused sign-in(s)</b>` : ''}${locked ? ` · <b>${locked} number(s) locked for wrong passwords</b>` : ''} · WhatsApp passwords (${on && setEv && (setEv[0] as any)?.d?.value?.waSend ? 'automatic' : 'off'}): ${pjSent} sent${pjBad ? ` · <b>${pjBad} not sent</b>` : ''}</p>`
    + `<p>${dlvGroupLine(grp || 0, (gj || []) as any[], { on: 'on', test: 'chosen pharmacies' }[String((nowEv && (nowEv[0] as any)?.d?.value?.mode) || '')] || 'off', book)}</p>`;
}
// 13 Dec 2026 – pharmacy portal passwords by WhatsApp (kind 'pharmacy', queued by the 'provider' function). The queued text holds
// •••••••••• instead of the password; it is made here, only when the Chronic PC takes the job, kept as a hash (temp_*, 60 min)
// next to the pharmacy's current password, and handed to the PC once. Checked again first: portal on, "send by WhatsApp" on,
// the pharmacy active and the number still one of its numbers – otherwise the job is cancelled.
const DLV_PW_MASK = '••••••••••';
async function dlvPwHash(pw: string, saltHex: string, iter: number) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array((saltHex.match(/../g) || []).map((x) => parseInt(x, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return [...new Uint8Array(bits)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function dlvTempPassword(): string {
  const A = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'; const r = crypto.getRandomValues(new Uint32Array(10));
  let p = ''; for (const x of r) p += A[x % A.length];
  return /\d/.test(p) && /[a-z]/i.test(p) ? p : dlvTempPassword();
}
export function dlvGroupLine(groups: number, rows: { status: string, purpose: string }[], now = '', book = '') {
  const s = (p: string) => rows.filter((r) => r.purpose === p && r.status === 'sent').length, bad = rows.filter((r) => r.status === 'failed' || r.status === 'cancelled').length;
  return `Pharmacy WhatsApp groups: ${groups} pharmacy(ies) linked · in 24 h ${s('dlv_group_new')} new-cases message(s), ${s('dlv_group_approval')} approval(s) sent${now ? ` · send now (${now}): ${s('dlv_group_early')} early, ${s('dlv_group_update')} change(s), ${s('dlv_group_halt')} stop(s)${book}` : ''}${bad ? ` · <b>${bad} not sent</b>` : ''}`;
}
async function dlvPwCheck(r: any): Promise<string> {   // '' = may be sent; otherwise why not
  const { data: ev } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvPortal').order('seq', { ascending: false }).limit(1);
  const pc = ((ev && ev[0] && (ev[0] as any).d && (ev[0] as any).d.value) || {}) as any;
  if (pc.on !== true || pc.waSend !== true) return 'the pharmacy portal or "send passwords by WhatsApp" was switched off';
  if (!waTicketChatOk(r.chat_id)) return 'not a mobile number';
  if (!String(r.text || '').includes(DLV_PW_MASK)) return 'the message has no password place';
  const phone = '0' + String(r.chat_id).replace(/@c\.us$/, '').slice(2);
  const { data: acc } = await db.from('dlv_portal_login').select('id,provider_id').eq('phone', phone).maybeSingle();
  const { data: p } = acc ? await db.from('dlv_provider').select('active,phones').eq('id', (acc as any).provider_id).maybeSingle() : { data: null };
  if (!acc || !p || !(p as any).active || !(((p as any).phones || []) as string[]).includes(phone)) return 'the pharmacy is off or the number is no longer one of its numbers';
  return '';
}
async function dlvPwForJob(r: any): Promise<string> {   // the text to send, with a new temporary password in it
  const phone = '0' + String(r.chat_id).replace(/@c\.us$/, '').slice(2), pw = dlvTempPassword();
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const { error } = await db.from('dlv_portal_login').update({ temp_hash: await dlvPwHash(pw, salt, 100000), temp_salt: salt, temp_iter: 100000, temp_until: new Date(Date.now() + 60 * 60000).toISOString(), temp_by: (r.created_by_name || 'WhatsApp') + ' · WhatsApp' }).eq('phone', phone);
  if (error) throw new Error(error.message);
  return String(r.text).replace(DLV_PW_MASK, pw);
}
// ---- WhatsApp – the team number as a LINKED DEVICE on the Chronic PC (wa-bridge.mjs, 5–6 Dec 2026) ----
// The team scanned a QR once (Admin › WhatsApp & SMS). An agent presses "Send to the group" on a PSP approval; the server checks it
// and queues it (wa_outbox): the approval message with the approval PDF, then a poll with the provider's choices (تم التواصل /
// تم التوصيل / لم نتمكن من الوصول …). The PC sends them from the team number and reports WhatsApp's answer.
// The provider's vote (or a typed reply naming the code) sets the approval's status in the register at once. When the provider
// answers "contacted" / "delivered", the member is told (the approval itself is sent to the member with the provider message) –
// only when an admin switched member messages on, and only to the test numbers while "test numbers only" is on. A delivery ends
// with a short rating poll for the member. No answer from the provider for 24 h (Admin) → one automatic follow-up poll in the
// same group, up to 3, between 09:00 and 21:00 Cairo time only.
// Only the server writes the queue. Checks: kill switch (on/off), only groups an admin linked to a provider (or test numbers an
// admin listed), member rules above, an hourly and a daily limit, one open message per approval and purpose, the approval's code and
// number in the provider text. "Sent to the group" is written on the approval only after WhatsApp accepted the message.
// the note under every message to a member: the team number is for notices only – how to reach us (Admin can change the text)
const WA_FOOTER = ['━━━━━━━━━━━━', 'ℹ️ هذا الرقم مخصص لإرسال الإشعارات فقط ولا يتم الرد على الرسائل الواردة عليه.', 'للاستفسار يسعدنا تواصلكم مع خدمة العملاء:', '📞 15185', '📞 \u200E+20 10 29111672', '📧 Chronic@sarwa.life'].join('\n');
const WA_DEFAULT = { on: false, perHour: 20, perDay: 150, memberDay: 5, testNumbers: [] as string[], groupMap: {} as Record<string, { id: string; name: string }>,
  followOn: true, followHours: 24, followMax: 3, memberOn: false, memberTestOnly: true, fromHour: 9, toHour: 21, logoOn: true, footer: WA_FOOTER, memberOff: [] as string[] };
// one provider however it is written ("Wasfy Pharmacy" = "wasfy  pharmacy") – the same rule as the register's pspProvKey – pure; tested
const waProvKey = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim();
// may this provider's approvals message the member by themselves? (PSP › Providers & groups › Message the member) – pure; tested
const waMemberProvOk = (cfg: any, prov: unknown) => !(cfg.memberOff || []).includes(waProvKey(prov));
// a WhatsApp group invite link → its code – pure; tested
const waInviteCode = (s: unknown) => { const m = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,40})/.exec(String(s ?? '')); return m ? m[1] : ''; };
// the message + the contact note (once) – pure; tested
const waWithFooter = (text: string, footer: unknown) => { const f = String(footer ?? '').trim(); return !f || String(text).includes(f) ? String(text) : String(text).trimEnd() + '\n\n' + f; };
// which Sarwa Life picture card goes on top of a message to a member (none on polls / provider groups) – pure; tested
const waCardOf = (cfg: any, r: any) => cfg.logoOn === false || r.poll || r.purpose === 'wa_bot' || /^dlv_reply/.test(r.purpose) || !['member', 'ticket', 'test'].includes(r.kind) ? null
  : ({ member_approval: 'approval', member_contacted: 'contacted', member_delivered: 'delivered' } as Record<string, string>)[r.purpose] || 'general';
const waCfg = async () => ({ ...WA_DEFAULT, ...(await getState('wa_config')) }) as typeof WA_DEFAULT & Record<string, any>;
const waLocal = (s: unknown) => { const d = String(s ?? '').replace(/\D/g, ''); return /^201[0125]\d{8}$/.test(d) ? '0' + d.slice(2) : /^1[0125]\d{8}$/.test(d) ? '0' + d : d; };
const waChatOfPhone = (local: string) => '20' + local.slice(1) + '@c.us';
const CO_AR_SRV = 'ثروة لايف للتأمين';
function waCodes(text: string) {   // PSP-000123 and approval numbers (7–12 digits) in a provider's message (pure; tested)
  const T = String(text || ''); const ids = [...T.matchAll(/PSP-?\s?(\d{1,7})/gi)].map((m) => +m[1]); const nos = [...T.matchAll(/\b(\d{7,12})\b/g)].map((m) => m[1]);
  return { ids: [...new Set(ids)], nos: [...new Set(nos)] };
}
// the provider's choices – a WhatsApp poll in its group (the same words typed as a reply are understood too)
const WA_PSTATUS: [string, string][] = [['contacted', '✅ تم التواصل مع العميل'], ['delivered', '📦 تم توصيل الدواء للعميل'], ['no_answer', '📵 لم نتمكن من الوصول للعميل'],
  ['postponed', '⏳ العميل طلب التأجيل'], ['unavailable', '⚠️ الدواء غير متوفر حالياً'], ['refused', '❌ العميل لا يحتاج الدواء']];
const WA_RATING: [number, string][] = [[5, '⭐⭐⭐⭐⭐ ممتازة'], [4, '⭐⭐⭐⭐ جيدة جداً'], [3, '⭐⭐⭐ جيدة'], [2, '⭐⭐ مقبولة'], [1, '⭐ غير راضٍ']];
const WA_RATING_Q = 'ما تقييمكم لخدمة صرف وتوصيل الدواء؟';
// a provider's typed answer → its status (pure; tested); '' = no status in it. A negated phrase ("لم يتم التوصيل") never counts.
function waStatusOfText(text: string) {
  let t = String(text || '').replace(/[ً-ْـ]/g, '').replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase();
  if (/لم\s*(نتمكن|نستطع|يتم\s*الوصول)|مش\s*(بيرد|عارفين\s*نوصل)|لا\s*يرد|لم\s*يرد|ما\s*بيردش|مبيردش|مقفول|مغلق|خارج\s*التغطيه|no\s*answer|unreachable|not\s*reachable/.test(t)) return 'no_answer';
  if (/غير\s*متوفر|مش\s*متوفر|ناقص|نواقص|not\s*available|out\s*of\s*stock/.test(t)) return 'unavailable';
  if (/رفض|لا\s*يحتاج|مش\s*محتاج|مش\s*عايز|refus/.test(t)) return 'refused';
  if (/تاجيل|اتاجل|يتاجل|postpon/.test(t)) return 'postponed';
  t = t.replace(/(لم\s*يتم|ما\s*تمش|متمش|not\s*yet|not)\s*(ال)?\S+/g, ' ');
  if (/تم\s*(ال)?توصيل|اتسلم|استلم|delivered/.test(t)) return 'delivered';
  if (/تم\s*(ال)?تواصل|اتواصلنا|تواصلنا|contacted/.test(t)) return 'contacted';
  if (/^\s*(تم|تمام|done|ok|✅|✔)/.test(t)) return 'contacted';
  return '';
}
const waOptStatus = (name: string) => (WA_PSTATUS.find(([, l]) => l === String(name || '').trim()) || [])[0] || waStatusOfText(name);
function waPollProvider(i: any, p: any, follow = 0) {
  const who = String(p.member_name || '').trim(), med = String(p.medicine || '').trim().slice(0, 40);
  const q = follow ? `🔔 متابعة (${follow}) – ${i.wa_code} · ${who} · ${med} – برجاء الإفادة بآخر تحديث:` : `${i.wa_code} · ${who} – برجاء اختيار حالة الطلب:`;
  return { q: q.slice(0, 250), options: WA_PSTATUS.map((x) => x[1]) };
}
// the messages to the member (Arabic, the company name always ثروة لايف للتأمين) – pure; tested
function waMemberText(kind: string, i: any, p: any, footer: unknown = '', rate = true) {   // rate (32a): the rating poll comes after it
  const name = String(p.member_name || '').trim() || 'العميل', prov = String(i.provider || p.provider || '').trim() || 'مقدم الخدمة', med = String(p.medicine || '').trim();
  const hi = [`السيد/ة ${name} المحترم/ة،`, `تحية طيبة من ${CO_AR_SRV} 🌿`, ''], end = ['', `فريق الأدوية المزمنة – ${CO_AR_SRV}`];
  const L = kind === 'approval' ? [...hi, 'يسعدنا إبلاغكم بأنه تم إصدار موافقة علاجكم الشهري ضمن برنامج رعاية المرضى (PSP) ✅', `• الدواء: ${med}`, `• الكمية: ${i.qty ?? p.qty ?? ''} ${i.qty_type || p.qty_type || ''}`.trim(), `• رقم الموافقة: ${i.approval_no}`, `• مقدم الخدمة: ${prov}`, '',
      `سيتواصل معكم ${prov} قريباً لترتيب صرف وتوصيل الدواء.`, i.eob_path ? 'مرفق لسيادتكم صورة الموافقة.' : null, '', 'مع تمنياتنا لكم بدوام الصحة والعافية،', `فريق الأدوية المزمنة – ${CO_AR_SRV}`]
    : kind === 'contacted' ? [...hi, `نود إحاطتكم علماً بأنه تم التواصل مع سيادتكم من قبل مقدم الخدمة (${prov}) لترتيب صرف وتوصيل دوائكم:`, `• ${med}`, `• رقم الموافقة: ${i.approval_no}`, '', 'في حال وجود أي استفسار، يسعدنا تواصلكم معنا في أي وقت.', ...end]
    : [...hi, 'تم توصيل دوائكم بنجاح ✅', `• ${med}`, `• من: ${prov}`, `• رقم الموافقة: ${i.approval_no}`, ...(rate ? ['', 'رأيكم يهمنا – برجاء تقييم الخدمة من الاستطلاع التالي 👇'] : []), ...end];
  return waWithFooter(L.filter((x) => x != null).join('\n'), footer);
}
// (31d) offers and reminders that still wait in the queue have taken nothing of the hour: they never refuse an agent's message
async function waSentLastHours(h: number) { const { count } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending', 'sent']).or('status.neq.queued,purpose.not.in.(' + DLV_MEMBER_PURPOSES.join(',') + ')').gte('created_at', new Date(Date.now() - h * 3600000).toISOString()); return count || 0; }
async function waPut(row: Record<string, unknown>) {   // 0 = one is already waiting for this approval and purpose
  const { data, error } = await db.from('wa_outbox').insert(row).select('id').single();
  if (error) { if (/wa_outbox_issue_open|duplicate key/.test(error.message)) return 0; throw new Error(error.message); }
  return data.id as number;
}
// '' | 'yes' | 'maybe' (32a: “no answer from the PC” – it may be on the member's phone, so nothing goes out again by itself)
const WA_MAYBE = /no answer from the PC|may have been sent/i;
async function waHas(issueId: number, purpose: string) { const { data } = await db.from('wa_outbox').select('status,error').eq('issue_id', issueId).eq('purpose', purpose).in('status', ['queued', 'sending', 'sent', 'failed']).limit(20); const L = (data || []) as any[];
  return L.some((r) => r.status !== 'failed') ? 'yes' : L.some((r) => WA_MAYBE.test(String(r.error || ''))) ? 'maybe' : ''; }
// may this plan's mobile get a member message now? (admin switch, test numbers only, a valid Egyptian mobile) – pure; tested
function waMemberOk(cfg: any, mobile: unknown) {
  const to = waLocal(mobile);
  if (cfg.on !== true) return { ok: false, why: 'WhatsApp sending is switched off' };
  if (cfg.memberOn !== true) return { ok: false, why: 'member messages are switched off (Admin › WhatsApp & SMS)' };
  if (!/^01[0125]\d{8}$/.test(to)) return { ok: false, why: 'no valid mobile on the plan' };
  if (cfg.memberTestOnly !== false && !(cfg.testNumbers || []).includes(to)) return { ok: false, why: 'member messages go to the test numbers only for now (Admin › WhatsApp & SMS)' };
  return { ok: true, to, why: '' };
}
async function waMember(cfg: any, i: any, p: any, kind: string, by: { id?: string | null; name: string }, auto: boolean, force = false, again = false) {   // again (32a): a person looked at the chat and it is not there
  if (i.tracked === false) return 'history (imported) – no message';
  if (!force && !waMemberProvOk(cfg, i.provider || p.provider)) return 'member messages are off for this provider (PSP › Providers & groups)';
  const m = waMemberOk(cfg, p.mobile); if (!m.ok) return m.why;
  const purpose = 'member_' + kind, had = await waHas(i.id, purpose); if (had === 'yes') return 'already sent';
  if (had === 'maybe' && !again) return 'it may have been sent already – look at the chat on the team phone';
  const base = { kind: 'member', issue_id: i.id, chat_id: waChatOfPhone(m.to!), chat_name: 'member …' + m.to!.slice(-3), created_by: by.id || null, created_by_name: by.name, auto };
  const pdf = kind === 'approval' && i.eob_path;
  // (32a) one rating poll a day for the same member and provider: the second “delivered” of the day does not announce one
  const rated = kind === 'delivered' && (await db.rpc('psp_rate_given', { p_issue: i.id, p_chat: base.chat_id })).data === 'given';
  const id = await waPut({ ...base, purpose, ...(had === 'maybe' ? { doc: { again: true } } : {}), text: waMemberText(kind, i, p, cfg.footer ?? WA_FOOTER, !rated), media_path: pdf ? i.eob_path : null, media_name: pdf ? 'PSP-approval-' + i.approval_no + '.pdf' : null });
  if (id && kind === 'delivered' && !rated) await waPut({ ...base, purpose: 'member_rating', text: WA_RATING_Q, poll: { q: WA_RATING_Q, options: WA_RATING.map((x) => x[1]) } });
  return id ? 'queued' : 'already on its way';
}
// the provider's answer (poll vote, typed reply, or set by hand in the register) → the approval's status; contacted / delivered tell the member
// ---- 7 Dec 2026: is the team WhatsApp really connected, and since when not ----
// (that day the link was "starting" for hours: approvals were queued without anyone knowing, one was sent by hand AND by the queue)
const WA_SILENT_MS = 3 * 60000, WA_ALERT_MS = 5 * 60000, WA_LATE_MS = 3 * 3600000, WA_CATCHUP_DAYS = 7;
function waLinkView(link: any, now: number) {
  const at = link && link.at ? Date.parse(link.at) : NaN; const silent = !isNaN(at) && now - at > WA_SILENT_MS;
  const state = isNaN(at) ? 'never' : silent ? 'offline' : String(link.state || 'never'); const ready = state === 'ready';
  // not connected since: the first report that was not "ready"; a PC that went silent while "ready" – its last report
  const since = ready || state === 'never' ? null : silent && link.state === 'ready' ? link.at : link.downSince || link.at;
  return { state, ready, since, downMin: since ? Math.max(0, Math.floor((now - Date.parse(since)) / 60000)) : 0 };
}
function waDownSince(prev: any, st: string, now: number) {
  if (st === 'ready') return null; if (prev && prev.downSince) return prev.downSince;
  const at = prev && prev.at ? Date.parse(prev.at) : NaN;
  return prev && prev.state === 'ready' && !isNaN(at) && now - at > WA_SILENT_MS ? prev.at : new Date(now).toISOString();
}
// (22q, 23 Dec 2026) the Chronic PC's charger / battery as the WhatsApp link reports it every minute (that night the battery ran out
// at 02:59 and WhatsApp logged the device out when it woke up): kept with the link, shown to everyone while on battery, emailed once
export function waPower(p: any, at: string) {
  if (!p || typeof p !== 'object') return null; const n = p.pct === null || p.pct === '' ? NaN : +p.pct;
  return { ac: p.ac !== false, pct: Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null, at };
}
export const waPowerNow = (link: any, now: number) => { const p = link && link.power; return p && p.at && now - Date.parse(p.at) < WA_SILENT_MS ? p : null; };
// '' | 'battery' (unplugged) | 'low' (25 % or less) – one email per level while the PC stays on battery
export function waPowerAlertDue(p: any, sent: any) {
  if (!p || p.ac) return ''; const lvl = p.pct != null && p.pct <= 25 ? 'low' : 'battery'; const had = (sent && sent.level) || '';
  return had === 'low' || had === lvl ? '' : lvl;
}
export const waPairPhone = (s: unknown) => { const d = String(s ?? '').replace(/\D/g, ''); const l = d.startsWith('20') && d.length === 12 ? '0' + d.slice(2) : d; return /^01[0125]\d{8}$/.test(l) ? '2' + l : ''; };
// ---------- 22u (23 Dec 2026): the Chronic PC's memory (Pc-Health.ps1 every 2 min) ----------
// That afternoon Power BI Desktop's refresh took all the memory; the four bridges froze for an hour and the banner said "probably went
// to sleep". Now the real cause is named, the admins get one email, and a frozen bridge is restarted on the PC itself. (pure; tested)
const PCH_DEF = { watchdog: true, minFreeGb: 3, frozenMin: 10 };
function pchCfgOf(v: any) { return { watchdog: v.watchdog !== false, minFreeGb: Math.max(1, Math.min(16, +v.minFreeGb || PCH_DEF.minFreeGb)), frozenMin: Math.max(5, Math.min(60, Math.round(+v.frozenMin || PCH_DEF.frozenMin))), setBy: v.setBy || '', setAt: v.setAt || '' }; }
function pchClean(b: any, at: string) {
  const n = (x: unknown) => { const v = Math.round(+(x as number)); return Number.isFinite(v) && v >= 0 ? Math.min(v, 10_000_000) : null; };
  const nm = (x: unknown) => String(x ?? '').replace(/[^\w ./()&+-]/g, '').slice(0, 40);
  return { at, pc: nm(b.pc), ramFreeMb: n(b.ramFreeMb), ramTotalMb: n(b.ramTotalMb), commitFreeMb: n(b.commitFreeMb), pagesSec: n(b.pagesSec), low: b.low === true,
    top: (Array.isArray(b.top) ? b.top : []).slice(0, 4).map((t: any) => ({ name: nm(t && t.name), mb: n(t && t.mb) })).filter((t: any) => t.name),
    bridges: (Array.isArray(b.bridges) ? b.bridges : []).slice(0, 8).map((x: any) => ({ name: nm(x && x.name), frozenMin: n(x && x.frozenMin), restarted: !!(x && x.restarted) })).filter((x: any) => x.name),
    restarted: (Array.isArray(b.restarted) ? b.restarted : []).slice(0, 8).map(nm).filter(Boolean) };
}
// the biggest program other than our own bridges, in words: "Power BI Desktop is using 4.3 GB"
function pchHog(h: any) {
  const t = ((h && h.top) || []).find((x: any) => x.name && x.name !== 'Sarwa Chronic bridges' && +x.mb >= 1024);
  return t ? t.name + ' is using ' + (Math.round(t.mb / 102.4) / 10) + ' GB' : '';
}
// memory low now (reported in the last 10 min), or low during the last 30 min of a silent PC (it may be too slow to report)
function pchLowNote(h: any, now: number) {
  if (!h || !h.at) return '';
  const fresh = now - Date.parse(h.at) <= 10 * 60000, recent = h.lowAt && now - Date.parse(h.lowAt) <= 30 * 60000;
  if (!((fresh && h.low) || (!fresh && recent))) return '';
  const hog = pchHog(h.low ? h : (h.lowTop ? { top: h.lowTop } : h));
  return 'the Chronic PC is out of memory' + (hog ? ' – ' + hog : '') + ' – close it (the bridges stop while memory is full)';
}
function waDownWhy(v: any, link: any, pch: any) {
  const d = String((link && link.detail) || '').trim(); const pw = link && link.power;
  const mem = v.state !== 'ready' && pch ? pchLowNote(pch, Date.now()) : ''; if (mem) return mem;
  return v.state === 'ready' ? '' : v.state === 'offline' ? (pw && pw.ac === false ? 'the Chronic PC is not reporting – it was on battery' + (pw.pct != null ? ' (' + pw.pct + ' %)' : '') + ', it probably went to sleep or ran out – plug the charger in and wake it' : 'the Chronic PC is not reporting – off, asleep or no network') : v.state === 'qr' ? 'waiting for the QR to be scanned with the team phone'
    : v.state === 'starting' ? 'starting' + (d ? ' – ' + d : '') : v.state === 'stopped' ? 'unlinked' + (d ? ' – ' + d : '') : v.state === 'never' ? 'not linked yet' : d || 'a problem on the Chronic PC';
}
// an answer read again after a restart: already in the register (the same vote, or a newer answer – also one a person set)?
function waVoteKnown(purpose: string, issue: any, at: string) {
  const have = issue ? (purpose === 'member_rating' ? issue.feedback_at : issue.provider_status_at) : null;
  return !!have && Date.parse(have) >= Date.parse(at);
}
const waPollOpen = (row: any, issue: any) => !!issue && issue.status === 'issued' && (row.purpose === 'member_rating' ? !issue.feedback_at : !issue.delivered_at);
// one email per outage: sending on, inside the sending hours, not connected for more than 5 minutes, not alerted for this outage yet
function waAlertDue(v: any, cfg: any, alerted: any, hourCairo: number) {
  if (!cfg || cfg.on !== true || v.ready || v.state === 'never' || !v.since) return false;
  if (hourCairo < (+cfg.fromHour || 9) || hourCairo >= (+cfg.toHour || 21)) return false;
  return v.downMin * 60000 >= WA_ALERT_MS && !(alerted && alerted.since === v.since);
}
async function waApplyStatus(cfg: any, issueId: number, status: string, by: string, note: string, at: string, user?: { id: string; name: string }, quiet = '') {
  const { data: i } = await db.from('psp_issue').select('*').eq('id', issueId).maybeSingle(); if (!i || i.status !== 'issued') return { ok: false, member: '' };
  const ch: Record<string, unknown> = { provider_status: status, provider_status_at: at, provider_status_by: by.slice(0, 120) };
  if ((status === 'contacted' || status === 'delivered') && !i.communicated_at) Object.assign(ch, { communicated_at: at, communicated_by: by.slice(0, 120), communicated_note: note.slice(0, 500) });
  if (status === 'delivered' && !i.delivered_at) ch.delivered_at = at;
  const { error } = await db.from('psp_issue').update(ch).eq('id', i.id); if (error) throw new Error(error.message);
  let member = '';
  if (status === 'contacted' || status === 'delivered') {
    const { data: p } = await db.from('psp_plan').select('*').eq('id', i.plan_id).maybeSingle();
    if (quiet) member = quiet;   // an old answer read after a restart: the register is updated, the member is not messaged hours later
    else if (p && p.status !== 'removed') member = await waMember(cfg, { ...i, ...ch }, p, status, user ? { id: user.id, name: user.name } : { name: 'Automatic – the provider answered' }, !user);
  }
  await log({ direction: 'in', action: 'wa_track', ok: true, actor: user ? user.name : 'whatsapp', detail: { issue: i.id, status, was: i.provider_status || '', by: by.slice(0, 80), member } });
  return { ok: true, member };
}
async function waFollowUps(cfg: any, allowedGroups: Map<string, string>) {
  if (cfg.on !== true || cfg.followOn === false || !(+cfg.followMax > 0)) return 0;
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hour12: false }).format(new Date()) % 24;
  if (h < (+cfg.fromHour || 9) || h >= (+cfg.toHour || 21)) return 0;
  if (await waSentLastHours(1) >= cfg.perHour || await waSentLastHours(24) >= cfg.perDay) return 0;
  const since = new Date(Date.now() - 45 * DAY).toISOString().slice(0, 10), waitMs = Math.max(1, +cfg.followHours || 24) * 3600000;
  const { data } = await db.from('psp_issue').select('id,plan_id,wa_code,approval_no,provider,wa_sent_at,provider_status,provider_status_at,followups,last_followup_at')
    .eq('status', 'issued').eq('tracked', true).not('wa_sent_at', 'is', null).lt('followups', Math.min(10, +cfg.followMax)).gte('issue_date', since).limit(300);
  let n = 0;
  for (const i of (data || []) as any[]) {
    if (['delivered', 'refused'].includes(i.provider_status)) continue;
    const last = Math.max(...[i.wa_sent_at, i.provider_status_at, i.last_followup_at].filter(Boolean).map((x: string) => Date.parse(x)));
    if (Date.now() - last < waitMs) continue;
    const { data: a } = await db.from('wa_outbox').select('chat_id').eq('issue_id', i.id).eq('purpose', 'approval').eq('status', 'sent').order('id', { ascending: false }).limit(1);
    const chat = a && a[0] ? String(a[0].chat_id) : ''; if (!chat || !allowedGroups.has(chat)) continue;
    const { data: p } = await db.from('psp_plan').select('member_name,medicine,status').eq('id', i.plan_id).maybeSingle(); if (!p || p.status === 'removed') continue;
    const k = (i.followups || 0) + 1; const poll = waPollProvider(i, p, k);
    const id = await waPut({ kind: 'psp', purpose: 'followup', issue_id: i.id, chat_id: chat, chat_name: allowedGroups.get(chat), text: poll.q, poll, auto: true, created_by_name: 'Automatic follow-up (' + (+cfg.followHours || 24) + ' h without an answer)' });
    if (id) { await db.from('psp_issue').update({ followups: k, last_followup_at: nowIso() }).eq('id', i.id); n++; }
  }
  if (n) await log({ direction: 'out', action: 'wa_followup', ok: true, detail: { queued: n, after_hours: +cfg.followHours || 24 } });
  return n;
}
// a WhatsApp message of a ticket (kind 'ticket') may go to this chat? – a member's own mobile only (pure; tested)
const waTicketChatOk = (chat: unknown, purpose: unknown = '') => /^201[0125]\d{8}@c\.us$/.test(String(chat || ''))
  || (/^wa_bot/.test(String(purpose || '')) && /^\d{6,20}@lid$/.test(String(chat || '')));   // (22y) the bot answers the chat that wrote, even when WhatsApp hides its number
// ---- import of the old PSP working sheet (Admin, or the Chronic PC's portal token) – the same rules as the app's import dialog:
// nothing is overwritten (a plan already open for the card + medicine is kept, an approval number already in the register is skipped),
// every imported approval is history (tracked = false → no WhatsApp, no follow-up, no member message). dry = count only.
const pspKeySrv = (s: unknown) => String(s || '').toLowerCase().replace(/["“”'`]/g, '').replace(/\s+/g, ' ').trim();
async function pspImport(who: any, body: any) {
  if (!isAdmin(who)) return { error: 'Admin only', status: 403 };
  const dry = body.dry !== false; const actor = who.kind === 'user' ? who.name : 'Chronic PC (token)';
  const D = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
  const N = (v: unknown) => v == null || v === '' || !isFinite(+v!) ? null : +v!;
  const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
  const old = addDays(new Date().toISOString().slice(0, 10), -31);
  const plans = (Array.isArray(body.plans) ? body.plans : []).slice(0, 3000).map((p: any) => {
    const member = str(p.member, 12).replace(/\D/g, ''), medicine = str(p.medicine, 300).replace(/\s+/g, ' ').trim(); const mob = str(p.mobile, 11);
    const r = { member, member_name: str(p.member_name, 200).trim() || null, holder: str(p.holder, 200).trim() || null, mobile: /^01[0125]\d{8}$/.test(mob) ? mob : null, disease: str(p.disease, 12).trim().toUpperCase() || null,
      medicine, qty: N(p.qty) && N(p.qty)! > 0 && N(p.qty)! < 100 ? N(p.qty) : 1, qty_type: str(p.qty_type, 20) || 'Box', days_per_issue: 30, approval_mode: 'monthly', months_per_approval: 1,
      start_date: D(p.start_date), end_date: D(p.end_date), provider: str(p.provider, 200).trim() || null, status: 'active', note: str(p.note, 300).trim() || null };
    if (r.end_date && r.end_date < old) r.status = 'ended';
    return r;
  }).filter((p: any) => /^\d{6,12}$/.test(p.member) && p.medicine);
  const issues = (Array.isArray(body.issues) ? body.issues : []).slice(0, 10000).map((i: any) => ({ key: str(i.key, 400), approval_no: str(i.approval_no, 12).replace(/\D/g, ''), issue_date: D(i.issue_date), qty: N(i.qty), qty_type: str(i.qty_type, 20) || null,
    provider: str(i.provider, 200).trim() || null, money: i.money && typeof i.money === 'object' ? { original_price: N(i.money.original_price), total_claimed: N(i.money.total_claimed), net: N(i.money.net) } : null }))
    .filter((i: any) => /^\d{7,12}$/.test(i.approval_no) && i.issue_date && i.key);
  // what is already in the register
  const members = [...new Set(plans.map((p: any) => p.member))]; const have = new Map<string, any>();
  for (let k = 0; k < members.length; k += 200) { const { data, error } = await db.from('psp_plan').select('id,member,medicine,status,days_per_issue,qty,provider').in('member', members.slice(k, k + 200)); if (error) return { error: error.message, status: 500 };
    for (const p of (data || []) as any[]) { const key = p.member + '|' + pspKeySrv(p.medicine); const o = have.get(key); if (['active', 'paused', 'ended'].includes(p.status) && (!o || ['active', 'paused'].includes(p.status))) have.set(key, p); } }
  const open = (key: string) => have.has(key);   // a plan already in the register (active, paused or ended) is never added again
  const nos = [...new Set(issues.map((i: any) => i.approval_no))]; const haveNo = new Set<string>();
  for (let k = 0; k < nos.length; k += 300) { const { data } = await db.from('psp_issue').select('approval_no').in('approval_no', nos.slice(k, k + 300)); for (const x of (data || []) as any[]) haveNo.add(String(x.approval_no)); }
  const seen = new Set<string>(); const newPlans = plans.filter((p: any) => { const key = p.member + '|' + pspKeySrv(p.medicine); if (open(key) || seen.has(key)) return false; seen.add(key); return true; });
  const seenNo = new Set<string>(); const newIssues = issues.filter((i: any) => { if (haveNo.has(i.approval_no) || seenNo.has(i.approval_no)) return false; seenNo.add(i.approval_no); return true; });
  const res: Record<string, unknown> = { ok: true, dry, plans: plans.length, newPlans: newPlans.length, issues: issues.length, newIssues: newIssues.length, ended: newPlans.filter((p: any) => p.status === 'ended').length };
  if (dry) return res;
  let np = 0, ni = 0, nm = 0; const errs: string[] = [];
  for (const p of newPlans) { const { data, error } = await db.from('psp_plan').insert(p).select('id,member,medicine,status,days_per_issue,qty,provider').single();
    if (error) { if (!/psp_plan_open/.test(error.message)) errs.push('plan ' + (np + errs.length + 1) + ': ' + error.message.slice(0, 120)); continue; } np++; have.set(p.member + '|' + pspKeySrv(p.medicine), data); }
  for (const i of newIssues.sort((a: any, b: any) => a.issue_date.localeCompare(b.issue_date))) {
    const p = have.get(i.key); if (!p) { errs.push('approval ' + i.approval_no + ': plan not found'); continue; }
    const { data, error } = await db.from('psp_issue').insert({ plan_id: p.id, approval_no: i.approval_no, issue_date: i.issue_date, qty: i.qty && i.qty > 0 && i.qty < 100 ? i.qty : p.qty, qty_type: i.qty_type, months: 1,
      next_due: addDays(i.issue_date, +p.days_per_issue || 30), provider: i.provider || p.provider, communicated_note: 'imported from the PSP working sheet', tracked: false }).select('id').single();
    if (error) { errs.push('approval ' + i.approval_no + ': ' + error.message.slice(0, 120)); continue; } ni++;
    if (i.money && (i.money.original_price != null || i.money.net != null)) { const { error: e2 } = await db.from('psp_issue_money').insert({ issue_id: data.id, ...i.money, offer: null }); if (!e2) nm++; else errs.push('amounts of ' + i.approval_no + ': ' + e2.message.slice(0, 120)); }
  }
  await log({ direction: 'system', action: 'psp_import', ok: !errs.length, actor, detail: { plans: np, approvals: ni, amounts: nm, problems: errs.length, sheet: str(body.source, 120) } });
  return { ...res, insertedPlans: np, insertedIssues: ni, withAmounts: nm, problems: errs.slice(0, 200) };
}
/* ---- files sent as Google Drive links (14 Dec 2026, after CHR-002508) ----
   Gmail sends large pictures as Google Drive links, not as attachments: the email holds only a small file icon (a broken
   picture in Outlook and in the ticket) and the files were not in the ticket. The links of an email (msg.in › links) are read
   HERE from the saved email itself (never a link sent by the browser): each Google Drive file that anyone with the link can open
   is downloaded and saved in the ticket as a normal attachment (att.add, source 'drive'). One that needs permission is listed
   (att.cloud) so the ticket says so. Only Google's own servers (https), at most 15 files of up to 25 MB each, pictures / PDF /
   Office files only, and a picture or PDF must really be one. Switch: Admin › General › "Fetch files sent as Google Drive links"
   (settings section cloudFiles, on unless switched off). Nothing is ever sent anywhere. */
const GD_FILE = /^https:\/\/(?:drive|docs)\.google\.com\/(?:file\/d\/([A-Za-z0-9_-]{20,90})(?:[/?#][^\s]*)?|(?:open|uc)\?(?:[^\s#]*&)?id=([A-Za-z0-9_-]{20,90})(?:[&#][^\s]*)?)$/;
export function gdFileId(u: unknown) { const m = String(u || '').replace(/&amp;/g, '&').trim().match(GD_FILE); return m ? (m[1] || m[2]) : ''; }
const GD_HOST = /^(?:drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com|[a-z0-9-]+\.googleusercontent\.com)$/;
const CLOUD_MAX = 25 * 1048576;
const CLOUD_OK = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|application\/vnd\.ms-excel)$/;
// the file really is what it says (a web page or a program renamed .jpg is refused) – pure; tested
export function cloudMagicOk(mime: string, b: Uint8Array) {
  const h = (n: number) => [...b.subarray(0, n)].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (mime === 'image/jpeg') return h(3) === 'ffd8ff'; if (mime === 'image/png') return h(4) === '89504e47'; if (mime === 'image/gif') return h(3) === '474946';
  if (mime === 'application/pdf') return h(4) === '25504446'; if (mime === 'image/webp') return h(4) === '52494646';
  if (/heic|heif/.test(mime)) return new TextDecoder().decode(b.subarray(4, 8)) === 'ftyp';
  if (/openxmlformats/.test(mime)) return h(2) === '504b'; if (/msword|ms-excel/.test(mime)) return h(4) === 'd0cf11e0';
  return false;
}
export function cdName(cd: string | null) {
  const v = String(cd || ''); const a = v.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/); if (a) { try { return decodeURIComponent(a[1].trim()); } catch { /* plain */ } }
  const b = v.match(/filename\s*=\s*"([^"]+)"/) || v.match(/filename\s*=\s*([^;]+)/); return b ? b[1].trim() : '';
}
async function gdFetch(id: string): Promise<{ ok: true; bytes: Uint8Array; mime: string; name: string } | { ok: false; why: string; access?: boolean }> {
  let url = 'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(id) + '&export=download&confirm=t';
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(25000), headers: { 'User-Agent': 'Mozilla/5.0 (Sarwa Chronic helpdesk)' } });
    if (r.status >= 300 && r.status < 400) {
      const to = new URL(r.headers.get('location') || '', url); await r.body?.cancel();
      if (to.hostname === 'accounts.google.com') return { ok: false, why: 'needs permission (Google sign-in)', access: true };
      if (to.protocol !== 'https:' || !GD_HOST.test(to.hostname)) return { ok: false, why: 'sent to a server outside Google – not opened' };
      url = to.toString(); continue;
    }
    if (r.status === 401 || r.status === 403) { await r.body?.cancel(); return { ok: false, why: 'needs permission', access: true }; }
    if (r.status === 404) { await r.body?.cancel(); return { ok: false, why: 'not found (deleted or the link is wrong)' }; }
    if (!r.ok) { await r.body?.cancel(); return { ok: false, why: 'Google answered ' + r.status }; }
    const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct === 'text/html') { await r.body?.cancel(); return { ok: false, why: 'needs permission (Google shows a page, not the file)', access: true }; }
    if (+(r.headers.get('content-length') || 0) > CLOUD_MAX) { await r.body?.cancel(); return { ok: false, why: 'larger than 25 MB' }; }
    const name = cdName(r.headers.get('content-disposition')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'drive-file';
    const mime = mimeOf(name, ct);
    if (!CLOUD_OK.test(mime)) { await r.body?.cancel(); return { ok: false, why: 'file type not accepted (' + str(mime, 60) + ')' }; }
    const rd = r.body!.getReader(); const parts: Uint8Array[] = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > CLOUD_MAX) { await rd.cancel(); return { ok: false, why: 'larger than 25 MB' }; } parts.push(value); }
    const bytes = new Uint8Array(n); let o = 0; for (const x of parts) { bytes.set(x, o); o += x.length; }
    if (!n) return { ok: false, why: 'empty file' };
    if (!cloudMagicOk(mime, bytes)) return { ok: false, why: 'the file is not really a ' + mime.split('/').pop() };
    return { ok: true, bytes, mime, name };
  }
  return { ok: false, why: 'too many redirects' };
}
async function cloudCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'cloudFiles').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean };
}
async function cloudFetch(who: any, body: any) {
  if (!who || who.kind !== 'user') return { error: 'Sign in first', status: 403 };
  if ((await cloudCfg()).on === false) return { ok: true, off: true };
  const no = str(body.no, 30).trim(), msg = str(body.msg, 60).trim();
  if (!/^[A-Z]{2,8}-\d{1,9}$/.test(no) || !/^[0-9]{6,20}_[a-z0-9]{3,12}$/i.test(msg)) return { error: 'Ticket or email missing', status: 400 };
  const { data: ev } = await db.from('events').select('id,type,d').eq('id', msg).maybeSingle();
  if (!ev || (ev as any).type !== 'msg.in') return { error: 'Email not found', status: 404 };
  const ids = [...new Set((((ev as any).d || {}).links || []).map(gdFileId).filter(Boolean))].slice(0, 15) as string[];
  if (!ids.length) return { ok: true, saved: [], access: [], none: true };
  const saved: any[] = [], access: any[] = [], failed: any[] = [];
  for (const id of ids) {
    const tag = (await sha256('gd:' + id)).slice(0, 10);
    try {
      const f = await gdFetch(id);
      if (!f.ok) { (f.access ? access : failed).push({ tag, why: f.why, link: 'https://drive.google.com/file/d/' + id + '/view' }); continue; }
      const path = 'hd/files/' + no + '/gd_' + tag + '_' + (f.name.replace(/[^A-Za-z0-9._()-]+/g, '_').replace(/^_+|_+$/g, '') || 'file').slice(-80);
      const { error } = await db.storage.from(BUCKET).upload(path, new Blob([f.bytes], { type: f.mime }), { upsert: true, contentType: f.mime });
      if (error) { failed.push({ tag, why: 'could not be saved: ' + str(error.message, 120), link: 'https://drive.google.com/file/d/' + id + '/view' }); continue; }
      saved.push({ name: f.name, mime: f.mime, size: f.bytes.length, path, cls: readable(f.mime) ? 'readable' : 'other', inline: false, via: 'Google Drive link', src: tag });
    } catch (e) { failed.push({ tag, why: 'could not be downloaded: ' + str(errMsg(e), 120), link: 'https://drive.google.com/file/d/' + id + '/view' }); }
  }
  if (saved.length) await insertEv('Google Drive', 'att.add', no, { msg, atts: saved, source: 'drive' });
  await insertEv('Google Drive', 'att.cloud', no, { msg, links: ids.length, saved: saved.length, access, failed, by: who.name });
  await log({ direction: 'in', action: 'cloud_fetch', ok: !failed.length, actor: who.name, ticket: no, detail: { links: ids.length, saved: saved.length, access: access.length, failed: failed.length } });
  return { ok: true, saved: saved.map((x) => x.name), access: access.length, failed: failed.length };
}
// ---------- (22x, 24 Dec 2026) a member's WhatsApp message to the team number becomes a ticket ----------
// Until now the PC read only provider answers in the linked groups; a member writing to the team number was never seen.
// Now every private message (text, picture, voice, file) comes here once (msg id = idempotency): a known member mobile → the ticket
// of the member's thread (new one after reuseDays), with the open delivery case and its agent; an unknown number → Supervisors.
// The team's own numbers never make tickets. A reply typed in the ticket goes back on the team number – to the test cards only
// until an admin turns replies on for all members (Admin › WhatsApp & SMS). Nothing is ever sent by itself.
const WI_DEF = { on: true, replyAll: false, testCards: ['53911657'] as string[], reuseDays: 14, botOn: true, botAll: false };
function wiCfgOf(v: any) {
  const o = v || {}; const cards = o.testCards == null ? WI_DEF.testCards : Array.isArray(o.testCards) ? o.testCards : String(o.testCards).split(/[\s,;]+/);   // never saved → the test card
  return { on: o.on !== false, replyAll: o.replyAll === true, testCards: [...new Set(cards.map((x: unknown) => String(x).trim()).filter((x: string) => /^\d{4,12}$/.test(x)))].slice(0, 20) as string[],
    reuseDays: Math.max(1, Math.min(60, Math.round(+o.reuseDays || WI_DEF.reuseDays))), botOn: o.botOn !== false, botAll: o.botAll === true, setBy: String(o.setBy || ''), setAt: String(o.setAt || '') };
}
const WI_PROBLEM = /مشكل|مشكلة|ناقص|نقص|غلط|خطأ|خطا|متأخر|متاخر|اتأخر|تأخير|تاخير|لم يصل|ما وصل|موصلش|ماوصلش|موصلتش|مجاش|ماجاش|لسه موصل|محدش|ما حدش|مش موجود|مش لاقي|ملغي|اتلغى|رفض|شكوى|شكوي|استرجاع|بايظ|تالف|منتهي|غالي|problem|issue|missing|wrong|late|delay|not (yet )?(arrived|received|delivered)|complain|cancel|refund|damaged|expired/i;
const wiProblem = (text: unknown) => WI_PROBLEM.test(String(text ?? ''));
// (31c) "Needs attention" on a member's message: WI_PROBLEM without its known false alarms, plus the ways people say a medicine was not
// dispensed / not available / did not arrive. Only for the ticket mark and the team's notice – the thank-you rule and the offer answers keep WI_PROBLEM. Pure; tested
// Both lists are read on a plain copy: أإآ → ا, ى → ي, ة → ه. A* = the rest of an Arabic word; every Arabic entry starts at a word (و / ف / ب may be in front) and ends at one.
const WI_AR = '[\\u0621-\\u064A]*';
const wiWords = (L: string[]) => '(?<![\\u0621-\\u064A])[وفب]?(?:' + L.join('|').replace(/A\*/g, WI_AR) + ')(?![\\u0621-\\u064A])';
const WI_THERE = '(?!A|\\s+(?:عند|اسم|(?:ال)?(?:دوا|علاج|ادوي|صنف|اصناف)|في\\s+(?:ال)?(?:سيستم|كشف|صيدلي)))'.replace('A', '[\\u0621-\\u064A]');   // "I am not at home", not "the medicine / my name is not there"
const WI_FINE = new RegExp(wiWords([
  '(?:مفيش|مافيش|ما فيش|لا يوجد|لا توجد|ولا|بدون|من غير)\\s+(?:(?:اي|ادني|عندي|لدي|عندنا|فيه)\\s+){0,2}(?:مشكلA*|مشاكل)', 'لا[ \\t]+(?:اي[ \\t]+)?مشكله(?=\\s*(?:[.!،,]|شكرا|خالص|تمام|$))', 'مش\\s+(?:اي\\s+)?مشكله', '(?:ال)?مشكلA*\\s+اتحلت(?!\\s*[?؟]|\\s+(?:ولا|و?رجع|بس|نص))', '(?:مفيش|مافيش)\\s+(?:حاجه\\s+ناقصA*|نواقص)', '(?:من غير|بدون)\\s+تاخير',
  '(?:بطرس|احمد|محمد|محمود|شارع|دكتور|يا|مش)\\s+غالي', 'خطابA*', 'مت?اخرش', 'نقصد', '(?:علاج|عندي|عنده|عندها|بسبب)\\s+نقص\\s+(?:ال)?(?:حديد|فيتامين|مناعه|غده|كالسيوم|بوتاسيوم)', 'منتهي\\s+(?:ال)?(?:ذوق|احترام|ادب)',
  '(?:انا|هكون)\\s+مش\\s+(?:هكون\\s+)?(?:موجود|متواجد|متاح)A*' + WI_THERE, 'لو\\s+(?:انا\\s+)?مش\\s+(?:موجود|متواجد|متاح)A*' + WI_THERE, 'ما?حدش\\s+هيكون\\s+موجود',
]) + "|\\b(?:no|not an?|without)[ \\t]+(?:any\\s+|big\\s+|real\\s+)?(?:problem|issue)s?\\b|\\b(?!late\\b)[a-z]*late[a-z]*\\b|\\b(?:tissues?|reissu\\w*)\\b|\\bi(?: am|['’]?m) not available\\b", 'gi');
const WI_MISS = new RegExp(wiWords([
  // not dispensed
  'ما?\\s?(?:ب[يت])?(?:ات|ت|ا)?صرفA*ش', '(?:مش|غير)\\s+[\\u0621-\\u064A]{0,4}صرو?فA*', 'مش\\s+راضيA*\\s+[يت]صرفA*', 'لم\\s+(?:يتم\\s+)?(?:ال)?[اينت]?صرفA*', 'لا\\s+[يت]صرف', '(?:مش\\s+(?:عارف|قادر)A*|ما?\\s?(?:عرف|رضي)A*ش|رافضA*)\\s+[اينت]صرفA*', 'رافضA*', 'مرفوضA*', 'اتلغA*',
  // not available
  '(?:مش|غير)\\s+(?:متوفر|متوافر|متواجد|متاح|موجود)A*', 'مش\\s+(?:عندهم|لاقيA*)', '(?:مفيش|مافيش|ما فيش)\\s+عندهم', '(?:مفيش|مافيش|ما فيش|لا يوجد|لا توجد)\\s+(?:اي\\s+)?(?:ال)?(?:دوا|علاج|صنف|ادوي)A*', 'ما?\\s?(?:لقي?ت|عنده)A*ش', 'نواقص', 'خلصانA*', '(?:ال)?(?:علاج|دوا|موافقه|صنف)A*\\s+(?:لسه\\s+)?ما?\\s?نزلA*ش',
  // did not arrive / late
  'ما?\\s?(?:وصل|جا|جت|ا?ستلم|ا?تسلم)A*ش', 'مش\\s+وصلA*', 'لم\\s+(?:[اينت]?ستلم|[اينت]?تسلم|[يت]صل|يتم\\s+(?:ال)?(?:توصيل|تسليم|استلام))A*', 'ا?تاخرA*',
  // nobody answers, a complaint, the card
  'ماحدش', '(?:مفيش|مافيش)\\s+(?:حد\\s+)?(?:بيرد|رد)', 'مش\\s+ب[يت]ردA*', 'ما?\\s?ب[يت]ردA*ش', 'حد\\s+يرد', 'بقالي\\s+[\\u0621-\\u064A\\d]+(?:\\s+[\\u0621-\\u064A]+)?\\s+مستنيA*', 'مشاكل', '(?:عايز|عاوز)A*\\s+[اه]?شتكي', 'هشتكي', '(?:ال)?كارت\\s+(?:مش\\s+شغال|موقوف|واقف)',
]) + "|\\b(?:(?:never|not|(?:did|does|has|have|had|was|is|are|were) ?n['’]?t)\\s+(?:yet\\s+)?(?:been\\s+)?(?:received?|arrived?|delivered|dispensed?|available|in stock|get|got)|unavailable|out of stock|no (?:response|reply|answer)|refused|rejected|declined|(?:can|could)(?:not| not|n?['’]?t) find)\\b", 'i');
function wiAttn(text: unknown) {
  const x = String(text ?? '').replace(/[\u200e\u200f\u0640\u064B-\u0652]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(WI_FINE, ' ');
  return WI_PROBLEM.test(x) || WI_MISS.test(x);
}
// (31c) the first WhatsApp reply of a ticket tells the member the request number (once; in the language of the reply). Pure; tested
const wiReqNo = (text: string, no: string, first: boolean) => !first || text.includes(no) ? text : text + '\n\n' + (/[\u0621-\u064A]/.test(text) ? 'رقم طلب حضرتك: ' : 'Your request no. ') + no;
const WI_KIND: Record<string, string> = { chat: 'text', image: 'picture', ptt: 'voice note', audio: 'voice note', document: 'file', video: 'video', sticker: 'sticker', location: 'location', vcard: 'contact card', multi_vcard: 'contact card' };
const wiKindOf = (t: unknown) => WI_KIND[String(t ?? '')] || 'message';
// may a reply typed in this WhatsApp ticket go to the member now? – pure; tested
const wiReplyOk = (c: any, member: unknown, phone: unknown = '', waTest: string[] = []) => c.replyAll === true || (!!member && (c.testCards || []).includes(String(member))) || (!!phone && (waTest || []).includes(String(phone)))
  ? { ok: true, why: '' } : { ok: false, why: member ? 'WhatsApp replies from tickets go to the test card(s) and WhatsApp test numbers only for now – turn on "Replies to every member" in Admin › WhatsApp & SMS › Member messages' : 'replies to an unknown number stay off until replies are on for all members (Admin › WhatsApp & SMS › Member messages)' };
const wiSubject = (name: unknown, member: unknown, phoneMasked: string) => 'WhatsApp – ' + (String(name || '').trim() || (member ? 'member ' + member : 'unknown number ' + phoneMasked)) + (member ? ' (' + member + ')' : '');
const wiMask = (p: string) => p && p.length >= 7 ? p.slice(0, 3) + '•••••' + p.slice(-3) : '';
async function wiMember(phone: string, strict = false) {   // the member of a mobile: the newest delivery case first, then the team's fix, then the GlobeMed file
  const R = <T extends { error: any }>(r: T) => { if (strict && r.error) throw new Error('the member of a mobile: ' + r.error.message); return r; };   // (32b) strict: a read that failed never makes a family's number look like one person's
  const { data: cs } = R(await db.from('dlv_case').select('id,member,member_name,agent,stage,cycle,mobile,alt_phone,receiver_phone').or(`mobile.eq.${phone},alt_phone.eq.${phone},receiver_phone.eq.${phone}`).neq('source', 'trial').is('removed_at', null).order('id', { ascending: false }).limit(200));
  const { data: fx } = R(await db.from('member_mobile_fix').select('member').eq('mobile', phone).limit(200));
  const { data: k } = R(await db.from('member_contact').select('member').eq('mobile', phone).limit(200));
  const rows = (cs || []) as any[], where = new Map<string, string>();
  for (const x of rows) if (!where.has(String(x.member))) where.set(String(x.member), 'delivery case #' + x.id + (x.mobile === phone ? '' : x.alt_phone === phone ? ', second number' : ', receiver'));
  for (const x of (fx || []) as any[]) if (!where.has(String(x.member))) where.set(String(x.member), 'mobile corrected by the team');
  for (const x of (k || []) as any[]) if (!where.has(String(x.member))) where.set(String(x.member), 'GlobeMed file');
  let ids = [...where.keys()];
  if (ids.length > 1) {   // a card whose mobile the team corrected to another number no longer has this one
    const { data: fixed } = R(await db.from('member_mobile_fix').select('member,mobile').in('member', ids)); const moved = new Set(((fixed || []) as any[]).filter((x) => x.mobile !== phone).map((x) => String(x.member)));
    const left = ids.filter((m) => !moved.has(m) || rows.some((x) => String(x.member) === m && (x.alt_phone === phone || x.receiver_phone === phone))); if (left.length) ids = left;
  }
  if (ids.length > 1) {   // (23b) one mobile, more than one card (a family): never choose – the sender is not verified and the ticket says who it can be
    const { data: nm } = await db.from('chronic_member').select('member,member_name').in('member', ids.slice(0, 8));
    return { member: '', name: '', c: null as any, shared: ids.map((m) => ({ member: m, name: String((rows.find((x) => String(x.member) === m && x.member_name) || ((nm || []) as any[]).find((x) => String(x.member) === m) || {}).member_name || ''), why: where.get(m) || '' })) };
  }
  const member = ids[0] || ''; let c: any = rows.find((x) => String(x.member) === member) || null;
  if (member && !c) { const { data: c2 } = R(await db.from('dlv_case').select('id,member,member_name,agent,stage,cycle').eq('member', member).is('removed_at', null).order('id', { ascending: false }).limit(1)); c = c2 && c2[0] ? c2[0] : null; }
  let name = c ? String(c.member_name || '') : '';
  if (member && !name) { const { data: cm } = await db.from('chronic_member').select('member_name').eq('member', member).maybeSingle(); name = cm ? String(cm.member_name || '') : ''; }
  return { member, name, c, shared: [] as { member: string; name: string; why: string }[] };
}
// (23b) the newest value of a field on the ticket, as people and the server set it
async function ticketVal(no: string, key: string): Promise<string> {
  const skip = await splitSkip([no]), { data } = await db.from('events').select('id,d').eq('t', no).in('type', ['ticket.create', 'update']).not('d->>' + key, 'is', null).order('ts', { ascending: false }).limit(1 + skip.size); const e = ((data || []) as any[]).find((x) => !skip.has(x.id)); return String((e && e.d[key]) || '');
}
// (23b) the WhatsApp numbers a reply from this ticket may go to, last writer first: the ticket's OWN conversations; those of the tickets merged
// into it only when it has none. More than one = the agent chooses (key: opaque, never the number). A conversation without a card takes
// the card set on the ticket, only when this number is really on file for that card.
async function waReplyTo(ticket: string) {
  const get = async (nos: string[]) => { const { data, error } = await db.from('wa_thread').select('phone,member,ticket').in('ticket', nos).order('last_at', { ascending: false }).limit(20); if (error) throw new Error('WhatsApp conversation: ' + error.message); return (data || []) as any[]; };
  let L = await get([ticket]); if (!L.length) { const from = await mergedFromAll(ticket); if (from.length) L = await get(from); }
  L = L.filter((x) => /^01[0125]\d{8}$/.test(String(x.phone)));
  for (const x of L) {
    if (!x.member) { const w = await wiMember(String(x.phone)), on = [w.member, ...w.shared.map((s) => s.member)].filter(Boolean); if (on.length) x.member = [await ticketVal(ticket, 'member'), await ticketVal(x.ticket, 'member')].find((c) => on.includes(c)) || null; }
    x.key = (await sha256([Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), ticket, x.phone].join('|'))).slice(0, 16);
    x.name = L.length > 1 && x.member ? (await wiMemberByCard(String(x.member))).name : '';
  }
  return L;
}
// (23b) the note on the ticket when the number is on file for several cards: cards and names only, never a full number
async function wiSharedNote(no: string, shared: { member: string; name: string; why: string }[], masked: string) {
  const { data: was } = await db.from('events').select('id').eq('t', no).eq('type', 'note').eq('d->>waShared', 'true').limit(1); if (was && was.length) return;
  await insertEv('Sarwa Chronic bot', 'note', no, { auto: true, waShared: true, html: '<p><b>👥 This WhatsApp number is on file for more than one card</b> (' + esc5(masked) + ') – the sender is not verified. It can be:</p><ul>' + shared.slice(0, 8).map((s) => '<li>' + esc5(s.member) + (s.name ? ' – ' + esc5(s.name) : '') + ' <span style="color:#667">(' + esc5(s.why) + ')</span></li>').join('') + (shared.length > 8 ? '<li>and ' + (shared.length - 8) + ' more</li>' : '') + '</ul><p>Ask for the card number and check the card on this ticket before you give any member details.</p>' });
}
// (23b) the member's picture / voice note / file → the ticket's files (tried twice); an error = it could not be saved
async function wiSaveMedia(no: string, mid: string, kind: string, media: any) {
  const f = [{ id: 'wa_' + mid.replace(/[^\w]/g, '').slice(-24), file_name: str(media.name, 120) || kind, mime_type: str(media.mime, 80), size: 0, content_base64: String(media.data) } as any];
  const l = await saveInlineAtts(no, f).catch(async () => { await new Promise((r) => setTimeout(r, 1000)); return await saveInlineAtts(no, f); });
  return l.map((a) => ({ ...a, via: 'whatsapp' }));
}
// the ticket line of this WhatsApp message when its file is still missing (null = nothing is missing)
async function wiMediaMissing(mid: string, no: string) {
  const { data: ev } = await db.from('events').select('id,d').eq('t', no).eq('type', 'msg.in').eq('d->>key', 'wa:' + mid).limit(1); const e: any = ev && ev[0];
  const a = e && ((e.d.atts || []) as any[]).find((x) => x.failed); if (!a) return null;
  const { data: fx } = await db.from('events').select('id').eq('t', no).eq('type', 'att.fix').eq('d->>msg', e.id).limit(1);
  return fx && fx.length ? null : { id: String(e.id), name: String(a.name) };
}
// ---------- (22y, 24 Dec 2026) the WhatsApp bot: a short Arabic menu, the member's answers on the ticket, the member's details ----------
// It answers only: the test cards (or the WhatsApp test numbers) until an admin turns it on for every member; never after an agent
// answered in the last 12 h; one menu per 12 h. Order status only to the mobile on file for that card (verified). A number not on
// file is asked for the card number – the ticket is linked for the team, the number is told nothing about the member.
const WI_DIG = (t: unknown) => String(t ?? '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
function wiChoice(t: unknown) {   // 1 delivery · 2 missing / wrong item · 3 approval / renewal · 4 the agent · 0 = free text – pure; tested
  const x = WI_DIG(t).trim(); const d = /^([1-4])(?:\s|$|[.)\-️⃣])/.exec(x); if (d) return +d[1];
  if (x.length > 30) return 0;
  return /موعد|توصيل|امتى|إمتى|delivery/i.test(x) ? 1 : /ناقص|غلط|خطأ|missing|wrong/i.test(x) ? 2 : /موافق|تجديد|renew|approval/i.test(x) ? 3 : /مسؤول|مسئول|موظف|حد يكلمني|اكلم|agent/i.test(x) ? 4 : 0;
}
const wiCardIn = (t: unknown) => { const m = /(?:^|\D)(\d{6,12})(?:\D|$)/.exec(WI_DIG(t)); return m ? m[1] : ''; };
const WI_STAGE: Record<string, string> = { prepared: 'جاري تجهيز طلبك', offered: 'تم إرسال عرض التوصيل لحضرتك', agreed: 'تم تأكيد طلبك وجاري استكمال البيانات', details_confirmed: 'جاري إرسال طلبك للصيدلية',
  at_provider: 'طلبك عند الصيدلية', received: 'الصيدلية استلمت طلبك', ready: 'العلاج جاهز للتوصيل', dispensed: 'تم صرف العلاج', out: 'العلاج في الطريق إليك', out_for_delivery: 'العلاج في الطريق إليك', delivered: 'تم توصيل العلاج', rated: 'تم توصيل العلاج' };
const WI_DAY = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
function wiStatusText(c: any, ph: unknown) {   // the member's own order, in Arabic – pure; tested
  if (!c || !WI_STAGE[c.stage]) return '';
  const L = ['• الحالة: ' + WI_STAGE[c.stage]]; if (String(ph || '').trim()) L.push('• الصيدلية: ' + String(ph).trim());
  if (c.slot_date && !['delivered', 'rated'].includes(c.stage)) { const d = new Date(c.slot_date + 'T12:00:00Z'); L.push('• موعد التوصيل: ' + WI_DAY[d.getUTCDay()] + ' ' + c.slot_date.slice(8, 10) + '/' + c.slot_date.slice(5, 7) + (c.slot_window ? ' (' + c.slot_window + ')' : '')); }
  return L.join('\n');
}
const WI_HI = 'معك فريق الأدوية المزمنة – ' + 'ثروة لايف للتأمين' + ' 🌿';
const WI_TXT = {
  menu: (name: string, no: string) => `أهلاً بحضرتك${name ? ' ' + name : ''}،\n${WI_HI}\nوصلتنا رسالتك وتم تسجيلها على التذكرة رقم ${no}.\n\nلخدمتك بشكل أسرع برجاء الرد برقم الاختيار:\n1️⃣ موعد / حالة توصيل العلاج\n2️⃣ صنف ناقص أو غير صحيح\n3️⃣ الموافقة أو تجديدها\n4️⃣ التحدث مع المسؤول عن حالتك\n\nأو اكتب استفسارك وسيتم الرد عليك في أقرب وقت.`,
  askCard: (no: string) => `أهلاً بحضرتك،\n${WI_HI}\nوصلتنا رسالتك على التذكرة رقم ${no}.\nبرجاء كتابة رقم الكارت (رقم العضوية) الخاص بالمريض بالأرقام حتى نتمكن من خدمتك.`,
  cardOk: (no: string) => `شكراً لحضرتك ✅ تم تسجيل رقم الكارت على التذكرة ${no}، وسيتواصل معك المسؤول قريباً.`,
  cardAgain: () => 'عذراً، لم نتمكن من قراءة رقم الكارت. برجاء كتابته بالأرقام فقط (مثال: 53900000).',
  handoff: (no: string) => `تم تحويل رسالتك على التذكرة ${no} للمسؤول عن حالتك، وسيتواصل معك في أقرب وقت 🙏`,
  status: (st: string) => `حالة طلبك:\n${st}\n\nلأي استفسار آخر اكتب رسالتك هنا.`,
  noStatus: (no: string) => `تم تسجيل طلبك لمعرفة موعد التوصيل على التذكرة ${no}، وسيرد عليك المسؤول عن حالتك قريباً.`,
  askItem: () => 'برجاء كتابة اسم الصنف الناقص أو غير الصحيح (ويمكن إرسال صورة له).',
  itemOk: (no: string) => `شكراً لحضرتك ✅ تم تسجيل الملاحظة على التذكرة ${no} وجاري المتابعة مع الصيدلية، وسيتواصل معك المسؤول.`,
  approval: (no: string) => `تم تسجيل طلبك بخصوص الموافقة / التجديد على التذكرة ${no}، وسيتواصل معك المسؤول قريباً.`,
};
// (22y.2) a plain thank-you / ok / emoji answering one of OUR automatic messages (approval, offer, reminder…) is not a request:
// logged, no ticket, no bot reply. Anything longer, a problem word, a question or a number is a real message. Pure; tested.
const WI_ACK = /^(?:شكرا+|شكراً|متشكر(?:ين|ة)?|الف شكر|ألف شكر|تسلم(?:وا|ي)?|تمام|تم|اوك|أوك|اوكي|ماشي|حاضر|طيب|جزاك الله خير[اًا]?|جزاكم الله خير[اًا]?|ربنا يخليك(?:م)?|الله يخليك(?:م)?|مشكور(?:ين)?|thanks?|thank you|thx|ok(?:ay)?|done|noted)$/i;
function wiIsAck(t: unknown) {
  const x = String(t ?? '').replace(/[\u200f\u200e\u064B-\u0652]/g, '').replace(/[!.،,؛;\s]+/g, ' ').trim();
  if (!x) return false;
  if (/^[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200d\ufe0f\s]+$/u.test(x)) return true;   // only emoji (👍 🙏 ❤️)
  if (x.length > 40 || /\d|[?؟]/.test(x) || WI_PROBLEM.test(x)) return false;
  const words = x.replace(/[\p{Extended_Pictographic}\ufe0f\u200d]/gu, ' ').split(/\s+/).filter(Boolean);
  // every part is a thank-you word (e.g. "تمام شكرا", "شكرا جزيلا")
  return words.length > 0 && words.length <= 5 && (WI_ACK.test(words.join(' ')) || words.every((w) => WI_ACK.test(w) || /^(?:جزيلا|جدا|ليك|لك|لكم|يا|فندم|حضرتك|الف|ألف|شكر|so|much|very)$/i.test(w)));
}
const WI_AGENT_QUIET_H = 2;   // (22y.1) the bot is silent this long after an agent's own reply
const WI_USER_TYPES = ['chat', 'image', 'video', 'ptt', 'audio', 'document', 'sticker', 'location', 'vcard', 'multi_vcard'];
const wiUserType = (t: unknown) => WI_USER_TYPES.includes(String(t || 'chat'));
const WI_CHOICE_NAME = ['', 'delivery date / status', 'missing or wrong item', 'approval / renewal', 'talk to the agent'];
// one step of the conversation – pure; tested. s: { step, menuAt, cardTries, known, verified, status, agentRecent, text, no, name, now }
function wiBotStep(s: any) {
  const now = s.now || Date.now(); if (s.agentRecent) return { reply: '', next: s.step || '', why: 'an agent answered in the last ' + WI_AGENT_QUIET_H + ' h' };
  if (s.step === 'ask_card') {
    const card = wiCardIn(s.text); if (card) return { reply: WI_TXT.cardOk(s.no), next: 'done', link: card };
    return (s.cardTries || 0) >= 1 ? { reply: WI_TXT.handoff(s.no), next: 'done', handoff: true } : { reply: WI_TXT.cardAgain(), next: 'ask_card', cardTry: true };
  }
  if (s.step === 'ask_item') return { reply: WI_TXT.itemOk(s.no), next: 'done', item: String(s.text || '').slice(0, 300), problem: true };
  if (s.step === 'menu') {
    const c = wiChoice(s.text);
    if (c === 1) return s.verified && s.status ? { reply: WI_TXT.status(s.status), next: 'done', choice: 1 } : { reply: WI_TXT.noStatus(s.no), next: 'done', choice: 1, handoff: true };
    if (c === 2) return { reply: WI_TXT.askItem(), next: 'ask_item', choice: 2, problem: true };
    if (c === 3) return { reply: WI_TXT.approval(s.no), next: 'done', choice: 3, handoff: true };
    if (c === 4) return { reply: WI_TXT.handoff(s.no), next: 'done', choice: 4, handoff: true };
    return { reply: '', next: 'done', handoff: true, why: 'free text – the agent answers' };
  }
  if (s.menuAt && now - Date.parse(s.menuAt) < 12 * 3600000) return { reply: '', next: s.step || 'done', why: 'a menu went in the last 12 h' };
  return s.known ? { reply: WI_TXT.menu(s.name || '', s.no), next: 'menu', menu: true } : { reply: WI_TXT.askCard(s.no), next: 'ask_card', menu: true };
}
const wiBotOk = (wi: any, waTest: string[], member: unknown, phone: string) => wi.botOn !== false && (wi.botAll === true || (!!member && (wi.testCards || []).includes(String(member))) || (!!phone && (waTest || []).includes(phone)));
const esc5 = (x: unknown) => String(x ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[ch]);
async function wiMemberByCard(card: string) {
  const { data: cm } = await db.from('chronic_member').select('member,member_name').eq('member', card).maybeSingle();
  const { data: c2 } = await db.from('dlv_case').select('id,member,member_name,agent,stage,cycle').eq('member', card).is('removed_at', null).order('id', { ascending: false }).limit(1);
  const c = c2 && c2[0] ? c2[0] : null; if (!cm && !c) return { member: '', name: '', c: null as any };
  return { member: card, name: String((c && c.member_name) || (cm && cm.member_name) || ''), c };
}
// the member's details on the ticket (a private note for the team; nothing of it goes to WhatsApp)
async function wiMemberNote(no: string, member: string, verified: boolean, masked: string, how: string) {
  const { data: cm } = await db.from('chronic_member').select('*').eq('member', member).maybeSingle();
  const { data: cs } = await db.from('dlv_case').select('id,cycle,stage,items,pharmacy_id,slot_date,slot_window,agent,decision,destination,area,rating').eq('member', member).is('removed_at', null).order('id', { ascending: false }).limit(1);
  const c: any = cs && cs[0]; let ph = ''; if (c && c.pharmacy_id) { const { data: p } = await db.from('dlv_provider').select('name').eq('id', c.pharmacy_id).maybeSingle(); ph = p ? String(p.name || '') : ''; }
  const { data: ic } = await db.from('member_icare').select('read_at').eq('member', member).maybeSingle();
  const { data: open } = await db.from('events').select('t').eq('type', 'ticket.create').eq('d->>member', member).neq('t', no).order('ts', { ascending: false }).limit(5);
  const row = (k: string, v: unknown) => String(v ?? '').trim() ? `<tr><td style="color:#667;padding:1px 10px 1px 0">${k}</td><td>${esc5(v)}</td></tr>` : '';
  const x: any = cm || {};
  const html = `<p><b>🪪 Member details – WhatsApp</b> (${esc5(how)})</p><table style="font-size:12.5px">`
    + row('Card', member) + row('Name', x.member_name || (c && '')) + row('Relation / age', [x.relation, x.age ? x.age + ' y' : ''].filter(Boolean).join(' · ')) + row('Policy holder', x.policy_holder) + row('Contract', x.contract)
    + row('Risk carrier', x.risk_carrier_name || x.risk_carrier) + row('Provider (GlobeMed)', x.provider) + row('WhatsApp number', masked + (verified ? ' – the mobile on file for this card ✓' : /more than one card/.test(how) ? ' – on file for more than one card (the bot gives no member data)' : ' – NOT the mobile on file (the bot gives no member data)'))
    + (c ? row('Delivery case', '#' + c.id + ' · ' + String(c.cycle || '').slice(0, 7) + ' · ' + (WI_STAGE[c.stage] ? c.stage : c.stage)) + row('Items', ((c.items || []) as any[]).map((i) => (i.medicine || i.name || i.item || '') + (i.qty ? ' × ' + i.qty : '')).join(' · ')) + row('Pharmacy', ph)
      + row('Delivery', [c.slot_date, c.slot_window, c.destination, c.area].filter(Boolean).join(' · ')) + row('Case agent', c.agent) + row('Member answer', c.decision) + row('Rating', c.rating ? c.rating + ' ★' : '') : row('Delivery case', 'none this month'))
    + row('i-CARE last read', ic && ic.read_at ? new Date(ic.read_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never')
    + row('Other tickets', ((open || []) as any[]).map((o) => o.t).join(' · ')) + '</table>';
  await insertEv('Sarwa Chronic bot', 'note', no, { html, auto: true, waMember: true });
}
async function wiSay(no: string, chat: string, toMasked: string, toName: string, text: string, purpose: string) {   // a bot message: on the ticket first, then queued
  const ts = nowIso(), id = evId(ts);
  const { error } = await db.from('events').insert({ id, ts, actor: 'Sarwa Chronic bot', pc: 'portal-sync', type: 'msg.sms', t: no, d: { channel: 'whatsapp', to: toMasked, toName, text, via: 'team', state: 'Queued', bot: true } });
  if (error) throw new Error('bot message: ' + error.message);
  await waPut({ kind: 'ticket', purpose, ticket: no, ref: id, chat_id: chat, chat_name: 'member ' + toMasked, text, created_by: null, created_by_name: 'Sarwa Chronic bot' });
}
async function wiLink(no: string, m: any, name: string, masked: string) {   // an unknown ticket becomes the member's (tag, title, group, number shown)
  // the newest tag list of the ticket (an agent's own tags stay) without "wa_unknown"
  const { data: tv } = await db.from('events').select('d').eq('t', no).in('type', ['ticket.create', 'update']).not('d->tags', 'is', null).order('ts', { ascending: false }).limit(1);
  const tags = (((tv && tv[0] && (tv[0] as any).d && (tv[0] as any).d.tags) || []) as string[]).filter((x) => x !== 'wa_unknown');
  await insertEv('Team WhatsApp', 'update', no, { member: m.member, memberName: m.name || '', ...(m.keep ? {} : { group: 'Chronic review' }), subject: wiSubject(m.name || name, m.member, masked), tags, waPhone: masked, ...(m.c && m.c.agent && !m.keep ? { agent: String(m.c.agent) } : {}), ...(m.c ? { dlvCase: m.c.id } : {}) });
}
async function wiBot(x: any) {
  const { wi, no, m, verified, okPhone, phone, chat, key, th, text, masked, name } = x;
  if (!wiBotOk(wi, x.cfg.testNumbers || [], m.member, okPhone ? phone : '') || x.cfg.on !== true) return { said: '' };
  const { data: st } = await db.from('wa_thread').select('bot_step,menu_at,card_tries').eq('phone', key).maybeSingle();
  const { count: ag } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('ticket', no).eq('purpose', 'wa_reply').gte('created_at', new Date(Date.now() - WI_AGENT_QUIET_H * 3600000).toISOString());
  let status = ''; if (verified && m.c) { const { data: c } = await db.from('dlv_case').select('stage,slot_date,slot_window,pharmacy_id').eq('id', m.c.id).maybeSingle(); let ph = ''; if (c && c.pharmacy_id) { const { data: p } = await db.from('dlv_provider').select('name').eq('id', c.pharmacy_id).maybeSingle(); ph = p ? String(p.name || '') : ''; } status = wiStatusText(c, ph); }
  const r: any = wiBotStep({ step: (st && st.bot_step) || '', menuAt: st && st.menu_at, cardTries: (st && st.card_tries) || 0, known: !!m.member, verified, status, agentRecent: (ag || 0) > 0, text, no, name: String(m.name || '').split(/\s+/)[0] || '' });
  const upd: Record<string, unknown> = { bot_step: r.next || null, bot_at: nowIso() }; if (r.menu) upd.menu_at = nowIso(); if (r.cardTry) upd.card_tries = ((st && st.card_tries) || 0) + 1;
  if (r.link) {   // the card number the unknown number typed: linked for the team only
    const lm = await wiMemberByCard(r.link);
    if (lm.member) { upd.member = lm.member; await wiLink(no, lm, name, masked); await wiMemberNote(no, lm.member, false, masked, 'linked by the card number the sender typed – ' + (x.shared ? 'the number is on file for more than one card' : 'not the mobile on file')).catch(() => {}); }
    else r.reply = WI_TXT.handoff(no) + '\n(لم نجد رقم الكارت ' + r.link + ' – سيتأكد منه المسؤول)';
  }
  await db.from('wa_thread').update(upd).eq('phone', key);
  if (r.choice || r.item) await insertEv('Sarwa Chronic bot', 'note', no, { auto: true, html: '<p>🤖 <b>WhatsApp bot</b>: ' + (r.choice ? 'the member chose ' + r.choice + ' – ' + esc5(WI_CHOICE_NAME[r.choice]) : '') + (r.item ? 'missing / wrong item named by the member: <b dir="auto">' + esc5(r.item) + '</b>' : '') + (r.handoff ? ' – handed to the agent' : '') + '</p>' });
  if (r.problem) { await insertEv('Sarwa Chronic bot', 'update', no, { priority: 'Urgent' }).catch(() => {}); if (m.c) await db.from('dlv_case_wa').update({ problem: true }).eq('case_id', m.c.id); }
  if (r.reply) await wiSay(no, chat, masked, m.name || name, r.reply, r.menu && m.member ? 'wa_bot_menu' : 'wa_bot');
  await log({ direction: 'out', action: 'wa_bot', ok: true, ticket: no, detail: { step: r.next, said: r.reply ? (r.menu ? 'menu' : 'answer') : '', why: r.why || '', choice: r.choice || null, linked: !!r.link, verified } });
  return { said: r.reply ? r.next : '' };
}
// (30b) is this message the answer to an offer with the three choices? null = no, the usual way (ticket, bot).
// Which case: the message it quotes, else the one open offer sent to this number. More than one (a family) = never guessed: a person reads it.
async function dlvTalk(x: { wi: any; phone: string; text: string; media: boolean; mid: string; quoted: string; late: boolean; at: number }): Promise<null | { done: boolean; case_id: number | null; why?: string; stop?: boolean }> {
  const cfg = await dlvOfferCfg(); if (cfg.on !== true || !['test', 'on'].includes(String(cfg.reply || ''))) return null;
  const chat = waChatOfPhone(x.phone), since = new Date(Date.now() - 45 * DAY).toISOString();
  const { data: ob, error } = await db.from('wa_outbox').select('id,ref,purpose,text,wa_msg_id,created_at,sent_at,status,taken_at,doc').eq('chat_id', chat).in('purpose', [...DLV_MEMBER_PURPOSES, 'dlv_reply', 'dlv_reply_am']).in('status', ['sent', 'sending', 'queued']).gte('created_at', since).order('id', { ascending: false }).limit(60);
  if (error) throw new Error('wa_outbox: ' + error.message);
  // an offer with the choices is with WhatsApp, its "sent" is not reported yet: this message may be its answer – the PC passes it on again
  if (((ob || []) as any[]).some((o) => o.status === 'sending' && o.purpose !== 'dlv_reply' && o.doc && o.doc.flow && Date.parse(o.taken_at) < x.at + 60000 && Date.now() - Date.parse(o.taken_at) < 30 * 60000)) throw new Error('an offer to this member is being sent – again in a moment');
  const O = ((ob || []) as any[]).filter((o) => o.status === 'sent'), ids = [...new Set(O.map((o) => dlvCaseOfRef(o.ref)).filter(Boolean))]; if (!ids.length) return null;
  const { data: ws, error: e1 } = await db.from('dlv_offer_wa').select('*').in('case_id', ids).not('lang', 'is', null); if (e1) throw new Error('dlv_offer_wa: ' + e1.message);
  const { data: cs, error: e2 } = await db.from('dlv_case').select('id,member,stage,answer_at,answer_via,removed_at,destination,slot_window,address,area,map_link').in('id', ids); if (e2) throw new Error('dlv_case: ' + e2.message);
  // (34b) the system asked this member for what was missing: the question is open although nobody answered an offer. Off = not even read
  const autoOn = (c: any) => !!c && dlvAutoOn(cfg.talk, c.member) && dlvReplyOn(cfg, c.member, x.wi.testCards); let asking = new Set<number>();
  if (((cs || []) as any[]).some(autoOn)) { const { data: ak, error: e7 } = await db.from('dlv_ask').select('case_id,state,asked_at').in('case_id', ids); if (e7) throw new Error('dlv_ask: ' + e7.message); asking = new Set(((ak || []) as any[]).filter((a) => a.state !== 'done' && a.asked_at && autoOn((cs as any[]).find((c) => +c.id === +a.case_id))).map((a) => +a.case_id)); }
  const C = new Map(((cs || []) as any[]).map((c) => [+c.id, c])), windows = (Array.isArray((cfg as any).windows) && (cfg as any).windows.length ? (cfg as any).windows : ['09:00–13:00', '13:00–17:00', '17:00–21:00']).map((s: unknown) => str(s, 20).trim()).filter(Boolean).slice(0, 6) as string[];
  const linkIn = (id: number) => (O.filter((o) => dlvCaseOfRef(o.ref) === id).map((o) => (String(o.text || '').match(/https:\/\/\S+?m\.html#[A-Za-z0-9_-]{32,64}/) || [])[0]).filter(Boolean) as string[])[0] || '';
  const { data: ls, error: e4 } = await db.from('dlv_link').select('case_id,token_hash,expires_at').in('case_id', ids).is('revoked_at', null); if (e4) throw new Error('dlv_link: ' + e4.message);
  const live = ((ls || []) as any[]).filter((l) => Date.parse(l.expires_at) > Date.now());   // the link ends with the member's cycle: an offer without a live one is over
  const linkOf = async (id: number) => { const u = linkIn(id), h = u ? await sha256(u.split('#')[1]) : ''; return h && live.some((l) => +l.case_id === id && l.token_hash === h) ? u : ''; };
  // the same message again after a stop half-way (it is on the case, the answer to the member may be missing): only that answer is made up for, never a second step
  const dup = ((ws || []) as any[]).find((w) => w.last_msg && w.last_msg === x.mid && w.last_out && w.last_out.kind);
  const isT = (w: any) => dlvIsTrial(C.get(+w.case_id)), refId = (o: any) => +(/^dlv:(\d+):/.exec(String(o?.ref || '')) || [])[1]!;
  const tail = (s: unknown) => (String(s || '').match(/_([0-9A-Za-z]{12,})(?:_|$)/) || [])[1] || '', q = tail(x.quoted), qo = q ? O.find((o) => tail(o.wa_msg_id) === q) : null;
  const isOpen = (w: any) => { const c = C.get(+w.case_id); if (!c || c.removed_at || !dlvReplyOn(cfg, c.member, x.wi.testCards) || ((w.step === 'day' || (w.step === 'window' && Array.isArray(w.days))) && !autoOn(c))) return false;   // (34b) the list of days is read only while the bot asks for the day
    return w.step ? (c.answer_via === 'whatsapp' || (asking.has(+w.case_id) && !c.answer_via && w.step !== 'reason')) && Date.now() - Date.parse(w.step_at || w.sent_at) < 2 * DAY && c.stage === (w.step === 'reason' ? 'not_needed' : 'agreed') : ['offered', 'no_reply', 'call_list'].includes(c.stage) && !c.answer_at && live.some((l) => +l.case_id === +w.case_id); };
  // (33a) an agent wrote "agreed" by hand and the member's own answer comes now (case 200: "1" got no answer). Only a clear 1 / 2 / 3 – or "ok" while the place is still missing; anything else goes the way it went before
  const pick = x.media ? '' : dlvChoice(x.text), clear = x.media ? 0 : pick ? +pick : dlvAnswerOf(x.text, true);
  const byHand = (w: any) => { const c = C.get(+w.case_id); return !!c && !c.removed_at && !w.step && ['agreed', 'details_confirmed'].includes(c.stage) && !c.answer_at && !c.answer_via && dlvReplyOn(cfg, c.member, x.wi.testCards) && (live.some((l) => +l.case_id === +w.case_id) || asking.has(+w.case_id))
    && ([1, 2, 3, 'self'].includes(clear) || (clear === 'ok' && !c.destination && w.last_out?.kind !== 'no' && !(w.last_out?.kind === 'help' && w.last_out?.stage === 'agreed') && (!w.asked_at || w.last_out?.stage === 'agreed'))) && x.at >= Date.parse(w.sent_at) - 60000; };
  if (dup) { const k = String(dup.last_out.kind), fo = ['stop', 'reason'].includes(k) && await dlvFollowOn(C.get(+dup.case_id)?.member);
    // (32b) "stop" was written on this case, then the database stopped answering: the other offers of the number get it now, before the member is told
    // – only those the first try meant: not when one offer was quoted, never a real offer after a trial (or the other way), nothing sent after the message
    if (k === 'stop' && fo && !qo) for (const w of ((ws || []) as any[])) if (w !== dup && isOpen(w) && isT(w) === isT(dup) && x.at >= Date.parse(w.step ? w.step_at || w.sent_at : w.sent_at) - (w.step ? 5 : 1) * 60000 && C.get(+w.case_id)?.member !== C.get(+dup.case_id)?.member && await dlvFollowOn(C.get(+w.case_id)?.member)) { const { error: e } = await db.rpc('dlv_wa_answer', { p_case: +w.case_id, p_kind: 'stop', p: { msg: x.mid, text: x.text.slice(0, 500), why: 'this number has more than one open offer' } }); if (e && !/locked/.test(e.message)) throw new Error(e.message); }
    const known = k !== 'reason' || /^\d$/.test(dlvChoice(x.text, 'reason') || dlvPlain(x.text)) || (fo && (dlvPlainWhy(x.text) || dlvAnswerOf(x.text, true) === 'self') && (await dlvFollowWaits([+dup.case_id])).has(+dup.case_id));
    const say = dlvTalkText(k, k === 'window' ? { ...dup.last_out, window: C.get(+dup.case_id)?.slot_window || '' } : dup.last_out, dup.lang, await linkOf(+dup.case_id), windows); if (say) await dlvSayReply(+dup.case_id, chat, x, (dlvIsTrial(C.get(+dup.case_id)) ? DLV_TRIAL_MARK : '') + say); return { done: k !== 'help' && !dup.last_out.person && known, case_id: +dup.case_id, ...(k === 'stop' && fo ? { stop: true } : {}) }; }
  let open = ((ws || []) as any[]).filter(isOpen);
  // written before the offer (or the question) went out: not its answer. A minute for the clocks; five for two messages in a row
  const when = (w: any) => Date.parse(w.step ? w.step_at || w.sent_at : w.sent_at);
  open = open.filter((w) => x.at >= when(w) - (w.step ? 5 : 1) * 60000);
  // one member, several months: only the newest offer (an unanswered one of last month is over)
  const mem = (w: any) => String(C.get(+w.case_id)?.member || ''); open = open.filter((w) => !open.some((v) => v !== w && mem(v) === mem(w) && (when(v) > when(w) || (when(v) === when(w) && +v.case_id > +w.case_id))));
  // (33a) a case agreed by hand: the newest offer of the member decides, not an older one that nobody answered; a quoted offer is the one that is meant; other members' open offers keep their turn,
  // and after an offer or an answer of another person (or a trial) on this number a word without a quote is never put on this case
  let hand = false; { let H = ((ws || []) as any[]).filter(byHand); H = H.filter((w) => !((ws || []) as any[]).some((v) => v !== w && mem(v) === mem(w) && Date.parse(v.sent_at) > Date.parse(w.sent_at)));
    if (H.length) { if (!qo) open = open.filter((w) => !H.some((v) => mem(v) === mem(w) && Date.parse(v.sent_at) > when(w))); const hq = qo ? H.filter((w) => +w.case_id === refId(qo)) : []; if (hq.length || (!open.length && !q && !H.some((w) => ((ws || []) as any[]).some((v) => !H.includes(v) && mem(v) !== mem(w) && Math.max(Date.parse(v.sent_at), Date.parse(v.replied_at) || 0) > Date.parse(w.sent_at))))) { open = hq.length ? hq : H; hand = true; } } }
  // (30c) what the member writes after a trial was answered or ended (its message is quoted, or is our newest one of the last day) belongs to the trial, not to the card's real case
  const over = () => { const o = qo || (q ? null : O[0]); return o && dlvIsTrial(C.get(refId(o))) && (qo || Date.now() - Date.parse(o.sent_at) < DAY) ? { done: false, case_id: refId(o), why: 'the trial is over' } : null; };
  // (31d) the place on the map after the address: only beside an address the member wrote in this talk (`typed`; one copied from an earlier month may be the old home),
  // in the last 2 days, on a case that is still being prepared and has no place yet. A number with another offer or answer on it (a family): only by quoting our message
  const fresh = (t: unknown) => Date.now() - Date.parse(String(t || '')) < 2 * DAY, rival = (v: any) => { const c = C.get(+v.case_id); return !!c && !c.removed_at && (c.answer_at ? fresh(c.answer_at) || fresh(v.replied_at) : ['offered', 'no_reply', 'call_list'].includes(c.stage) && live.some((l) => +l.case_id === +v.case_id)); };
  const pin = dlvMapIn(x.text); let others = false;
  if (pin && !qo) {   // another person with a running case on this number, whoever answered it and however (by phone, on the page)
    const mine = new Set(((ws || []) as any[]).filter((w) => w.last_out?.typed).map((w) => String(C.get(+w.case_id)?.member || '')));
    if (mine.size) { const { data: ot, error: e6 } = await db.from('dlv_case').select('id,member,stage').or(`mobile.eq.${x.phone},alt_phone.eq.${x.phone},receiver_phone.eq.${x.phone}`).is('removed_at', null).gte('cycle', new Date(Date.now() - 45 * DAY).toISOString().slice(0, 10)).limit(200); if (e6) throw new Error('dlv_case: ' + e6.message); others = mine.size > 1 || ((ot || []) as any[]).some((k) => !mine.has(String(k.member)) && !dlvIsTrial(k) && !['delivered', 'rated', 'closed', 'not_needed', 'cancelled'].includes(k.stage)); }
  }
  const needsPin = (w: any) => { const c = C.get(+w.case_id), a = String(c?.address || '').trim(); return !!pin && !x.media && !!c && !c.removed_at && (c.stage === 'agreed' || (c.stage === 'details_confirmed' && autoOn(c))) && c.answer_via === 'whatsapp' && !!a && a !== String(c.area || '').trim() && !String(c.map_link || '').trim() && w.last_out?.typed === c.address && !others && (w.step === 'window' || w.step === 'day' ? fresh(w.step_at) : !w.step && fresh(w.replied_at)) && x.at >= Date.parse(c.answer_at) - 5 * 60000 && (qo ? refId(qo) === +w.case_id : !((ws || []) as any[]).some((v) => v !== w && rival(v))) && dlvReplyOn(cfg, c.member, x.wi.testCards); };
  let pinned = false; if (pin && !(q && !qo) && !open.some((w) => w.step)) {   // nothing is being asked any more. More than one such case: never guessed
    const P = ((ws || []) as any[]).filter(needsPin); const ov = over(); if (P.length === 1 && (!ov || ov.case_id === +P[0].case_id)) { open = P; pinned = true; }   // after a trial it belongs to the trial, never to the card's real case
  }
  if (!open.length) return over();
  if (qo) { const qc = refId(qo); open = open.filter((w) => +w.case_id === qc); }   // an offer, a reminder, or a question of ours
  else if (open.some(isT) && open.some((w) => !isT(w))) { const lt = O.find((o) => open.some((w) => +w.case_id === refId(o))), t = !!lt && dlvIsTrial(C.get(refId(lt))); open = open.filter((w) => isT(w) === t); }   // (30c) a trial and a real offer: the newest message decides
  if (!open.length) return over();
  const foreign = !!q && !qo;   // the member answers another message (an agent's, a notice): not the offer
  // an agent is writing with this member since our last offer message: "1" answers the agent, not the offer
  const last = Math.max(...open.map((w) => Date.parse(w.step_at || O.find((o) => dlvCaseOfRef(o.ref) === +w.case_id)?.sent_at || w.sent_at)));
  // … or asked something (an agent, or the bot's menu) in the day before the offer, and the member had not answered yet
  const { data: ag, error: e3 } = await db.from('wa_outbox').select('id,created_at').eq('chat_id', chat).in('purpose', ['wa_reply', 'ticket', 'wa_bot', 'wa_bot_menu']).in('status', ['queued', 'sending', 'sent']).gt('created_at', new Date(last - DAY).toISOString()).order('id', { ascending: false }).limit(1); if (e3) throw new Error('wa_outbox: ' + e3.message);
  const asked = ((ag || []) as any[])[0], askAt = asked ? Date.parse(asked.created_at) : 0; let busy = askAt > last;
  // (33a) a number answers the choices when our offer or reminder is the newest message – also when an older question of an agent had no answer
  if (asked && !busy && !open.some((w) => w.step) && !(pick && /\d/.test(dlvPlain(x.text)))) { const { data: inb, error: e5 } = await db.from('wa_inbox').select('msg_id').eq('phone', x.phone).gt('at', asked.created_at).neq('msg_id', x.mid).limit(1); if (e5) throw new Error('wa_inbox: ' + e5.message); busy = !(inb || []).length; }
  // (32b) the follow-up calls are on for this member: "stop" counts at once, also while an agent writes; "no" may be said in more words
  const fa = open.some((w) => w.step) && !x.media ? dlvAnswerOf(x.text, true) : clear; let calls = !x.media && (fa === 'stop' || fa === 'self' || fa === 3 || open.some((w) => w.step === 'reason')); for (const w of calls ? open : []) if (calls) calls = await dlvFollowOn(C.get(+w.case_id)?.member);
  // a reason in words is kept on the follow-up call: when none is waiting (closed already, or the "no" is older than the switch) a person reads it, as before
  if (calls && fa !== 'stop' && open.some((w) => w.step === 'reason')) { const fw = await dlvFollowWaits(open.map((w) => +w.case_id)); calls = open.every((w) => w.step !== 'reason' || fw.has(+w.case_id)); }
  const stop = calls && fa === 'stop';
  const person = !stop && (foreign || (!qo && busy)), problem = wiAttn(x.text);   // (31c) the same test as the inbox row: exactly one of the two notices is made
  const write = async (w: any, kind: string, p: Record<string, unknown>) => { const { data, error: e } = await db.rpc('dlv_wa_answer', { p_case: +w.case_id, p_kind: kind, p: { msg: x.mid, text: x.text.slice(0, 500), ...p } }); if (e) throw new Error(e.message); return data as any; };
  if (!person && open.length > 1 && !x.media && (stop || dlvAnswerOf(x.text) === 'stop')) {   // "no more messages" is about this number: every offer on it
    for (const w of open) await write(w, 'stop', { why: 'this number has ' + open.length + ' open offers' });
    await dlvSayReply(+open[0].case_id, chat, x, dlvTalkText('stop', {}, open[0].lang, '', windows)); return { done: true, case_id: +open[0].case_id, ...(stop ? { stop } : {}) };
  }
  if (!person && open.length > 1) {   // one of them waits for an address, and this is one
    const S = open.filter((w) => w.step === 'address'); if (S.length === 1 && dlvTalkStep({ step: 'address', text: x.text, media: x.media }).kind === 'address') open = S;
  }
  if (person && hand) return over();   // (33a) an agent wrote after the offer, or another message was answered: the agent reads it, as before
  if (person && pinned) return over();   // (31d) an agent is writing with the member: the talk was over, the agent reads it as before
  if (person || open.length > 1) {   // every open offer stops reminding; nothing is chosen for the member
    const known = open.length > 1 && !person && (pick || dlvAnswerOf(x.text) || open.some((w) => w.step)); for (const w of open) await write(w, 'help', { problem: problem || person, why: foreign ? 'the member answered another message of ours' : open.length > 1 ? 'this number has ' + open.length + ' open offers – ask which one' : 'an agent is writing with the member' });
    if (known) await dlvSayReply(+open[0].case_id, chat, x, open[0].lang === 'en' ? 'This number has more than one open delivery offer. Please open the link inside the message of each person, or answer that message itself (swipe it, then send the number).' : 'الرقم ده عليه أكتر من عرض توصيل. من فضلك افتح الرابط اللي في رسالة كل شخص، أو رد على الرسالة نفسها (اسحبها وابعت الرقم).');
    return { done: false, case_id: open.length === 1 ? +open[0].case_id : null, why: person ? 'an agent is writing with the member' : 'more than one open offer' };
  }
  const w = open[0], id = +w.case_id;
  // (30e) the same "1" / "2" twice before our question went out: once is enough
  const lo = w.last_out || {}, stepAt = Date.parse(w.step_at || ''), askedAt = Date.parse(w.asked_at || ''), ans = pick ? +pick : dlvAnswerOf(x.text);
  const inStep = ['address', 'day', 'window'].includes(w.step), askedHere = w.step ? askedAt >= stepAt : !!w.asked_at, promised = inStep && 'told' in lo;
  // our question of this step: written before it was on the phone = no answer to it (3 s: WhatsApp's times are whole seconds). A question asked twice shows the
  // same choices: a number answers the first one too. One that is just being sent: its "sent" is not reported yet – the PC passes this message on again.
  const askT = (o: any) => Date.parse(o.purpose === 'dlv_talk' ? o.sent_at || o.created_at : o.created_at);   // (34b) the step of a question of the system starts when it was sent
  const Q = inStep ? ((ob || []) as any[]).filter((o) => (o.purpose === 'dlv_talk' ? dlvCaseOfRef(o.ref) : /^dlv_reply/.test(o.purpose) ? dlvReplyCase(o.ref) : 0) === id && askT(o) >= stepAt) : [], asksFrom = (from: number) => Q.filter((o) => askT(o) >= from);
  if (Q.some((o) => o.status === 'sending' && Date.parse(o.taken_at) < x.at + 1000 && Date.now() - Date.parse(o.taken_at) < 30 * 60000)) throw new Error('a question to this member is being sent – again in a moment');
  const before = (from: number) => { const q = asksFrom(from).filter((o) => o.status === 'sent').pop(); return q ? x.at < Date.parse(q.sent_at) - 3000 : null; };   // null = not sent (waiting, or it failed)
  const unread = inStep && before(stepAt) !== false, early = askedHere && !promised && (before(askedAt) ?? asksFrom(askedAt).length > 0);
  if (unread && !askedHere && !x.media && ((lo.kind === 'yes' && ans === 1) || (lo.kind === 'work' && ans === 2))) return { done: true, case_id: id };
  // asked again at this very question (an "ok" to the offer itself, asked again before, does not count for the address)
  // (34b) the member answers an OLDER list of days (quoted): the number means the day of that list, and only if it is still free; else the list once more
  let said = x.text; if (w.step === 'day' && qo && /^\d$/.test(dlvPlain(x.text))) { const was = qo.doc?.days, now2 = (w.days || []) as string[]; if (Array.isArray(was)) said = String(now2.indexOf(was[+dlvPlain(x.text) - 1]) + 1 || 9); else if (/^dlv_reply/.test(qo.purpose) && Date.parse(qo.created_at) < Date.parse(w.step_at || w.sent_at) - 5000) said = '9'; }
  let st = dlvTalkStep({ calls, step: w.step || '', text: said, media: x.media, windows, days: w.days || [], asked: askedHere || promised, unread, early: inStep && early, heard: askedHere && lo.kind === 'ask' ? lo.heard : '', dest: lo.dest, pin: needsPin(w) }), r: any;
  if (st.kind === 'no' && hand && !calls) st.person = true;   // (33a) no follow-up calls for this member: a person reads it on the ticket
  const told = st.kind === 'help' && ((inStep && !promised) || hand);   // never silence in the middle of the questions; said once
  try { r = await write(w, st.kind, { ...(st.p || {}), ...(told ? { told: true } : {}), problem, why: st.person ? 'read it on the member’s ticket' : '' }); }
  catch (e) {   // the case moved on, a medicine ended …: a person reads it, nothing is promised to the member
    const why = str(errMsg(e), 150); if (st.kind === 'help' || !/locked|medicines changed|no address|no window|no day/.test(why)) throw e;
    st = { kind: 'help', person: true }; r = await write(w, 'help', { problem, ...(hand ? { told: true } : {}), why: /medicines changed/.test(why) ? 'the medicines of the offer changed – check them, then answer' : 'the case moved on meanwhile' });
  }
  if (hand && st.kind === 'help') r = { ...(r || {}), told: true };   // (33a) never silence on a clear answer
  const say = dlvTalkText(st.kind, st.kind === 'window' ? { ...r, window: st.p.window } : r || {}, w.lang, await linkOf(id), windows);
  if (say) await dlvSayReply(id, chat, x, (isT(w) ? DLV_TRIAL_MARK : '') + say);
  await log({ direction: 'in', action: 'dlv_wa_answer', ok: true, detail: { case: id, kind: st.kind, step: w.step || '', next: (r && r.next) || '', again: !!(r && r.again) } });
  return { done: !st.person, case_id: id, ...(stop && st.kind === 'stop' ? { stop } : {}) };
}
const dlvFollowOn = async (member: unknown) => { const { data, error } = await db.rpc('dlv_follow_on', { p_member: String(member || '') }); if (error) throw new Error('dlv_follow_on: ' + error.message); return data === true; };
const dlvFollowWaits = async (ids: number[]) => { const { data, error } = await db.from('dlv_follow').select('case_id').in('case_id', ids).neq('state', 'done'); if (error) throw new Error('dlv_follow: ' + error.message); return new Set(((data || []) as any[]).map((r) => +r.case_id)); };
// (32b) the conversation of this number that is still open with the team ('' = none)
async function wiOpenTicket(phone: string, days: number) {
  const { data, error } = await db.from('wa_thread').select('ticket,last_at').eq('phone', phone).maybeSingle(); if (error) throw new Error('wa_thread: ' + error.message);
  if (!data || Date.now() - Date.parse((data as any).last_at) >= days * DAY) return ''; const no = await finalTicket((data as any).ticket); return no && !['Resolved', 'Closed'].includes(await ticketVal(no, 'status')) ? no : '';
}
// (32b) "stop" or "no, thanks" outside the answer to an open offer (the case was closed by an agent, the offer ended …): a follow-up call, no ticket.
// Null = the usual way (a ticket): more than such a word, a number of nobody or of several members, no case of the last two months, or the calls are off.
async function dlvFollowWord(x: { wi: any; phone: string; text: string; mid: string; late: boolean; at: number; trial: number }): Promise<null | { done: boolean; case_id: number; stop?: boolean; why?: string }> {
  const a = dlvAnswerOf(x.text, true); if ((a !== 'stop' && a !== 3 && a !== 'self') || wiAttn(x.text)) return null;
  const chat = waChatOfPhone(x.phone); let id = x.trial;
  if (!id) { const m = await wiMember(x.phone, true); if (!m.member || m.shared.length || !m.c || !(Date.parse(String(m.c.cycle)) > Date.now() - 62 * DAY) || !await dlvFollowOn(m.member)) return null; id = +m.c.id; }
  const tk = await wiOpenTicket(x.phone, x.wi.reuseDays);
  if (a !== 'stop') {   // "no" answers what it was written after: only our own offer message, and nobody of the team is talking with the member
    if (tk) return null;
    const { data: lm, error } = await db.from('wa_outbox').select('ref,purpose,sent_at').eq('chat_id', chat).eq('status', 'sent').order('sent_at', { ascending: false }).limit(1); if (error) throw new Error('wa_outbox: ' + error.message);
    const l = ((lm || []) as any[])[0]; if (!l || !([...DLV_MEMBER_PURPOSES, 'dlv_reply', 'dlv_reply_am'].includes(l.purpose)) || (dlvCaseOfRef(l.ref) || dlvReplyCase(l.ref)) !== id || x.at < Date.parse(l.sent_at) - 60000 || x.at - Date.parse(l.sent_at) > 7 * DAY) return null;
  }
  const { data: r, error: e2 } = await db.rpc('dlv_follow_word', { p_case: id, p_kind: a === 'stop' ? 'stop' : 'no', p: { text: x.text.slice(0, 500), msg: x.mid, ...(tk ? { ticket: tk } : {}) } }); if (e2) throw new Error('dlv_follow_word: ' + e2.message);
  if (!r) return null;
  if (a === 'stop' && ((r as any).first || (r as any).again)) await dlvSayReply(id, chat, x, (x.trial ? DLV_TRIAL_MARK : '') + dlvTalkText('stop', {}, /[a-z]/i.test(x.text) ? 'en' : 'ar', '', []));
  await log({ direction: 'in', action: 'dlv_follow', ok: true, detail: { case: id, kind: a, moved: !!(r as any).moved, running: !!(r as any).running, again: !!(r as any).again } });
  return { done: true, case_id: id, ...(a === 'stop' ? { stop: true } : {}) };
}
async function dlvSayReply(id: number, chat: string, x: { phone: string; mid: string; late?: boolean }, text: string) {   // once per message of the member
  const ref = 'dlv:' + id + ':reply:' + ((x.mid.match(/_([0-9A-Za-z]{12,})(?:_|$)/) || [])[1] || x.mid).slice(-40);
  const { data: had } = await db.from('wa_outbox').select('id').eq('ref', ref).limit(1); if ((had || []).length) return;
  // read hours later (the PC was off) and it is night: the answer waits for 09:00
  const night = x.late && dlvQuiet(Date.now(), cairoOffsetMs(Date.now()));
  await waPut({ kind: 'member', purpose: night ? 'dlv_reply_am' : 'dlv_reply', ref, chat_id: chat, chat_name: 'member …' + x.phone.slice(-3), text, created_by_name: 'Offer answers', auto: true });
}
async function wiTeamPhone(phone: string) { const { data } = await db.from('dlv_agent_phone').select('profile_id').eq('mobile', phone).limit(1); return !!(data && data.length); }

// (23b) the ticket's own WhatsApp line gets its end state too (else it says "Waiting for the Chronic PC" for ever)
async function waTicketState(r: any, state: string, error: string) {
  if (r.kind === 'ticket' && r.ticket && r.ref) await insertEv('Team WhatsApp', 'msg.sms.state', r.ticket, { ref: r.ref, state, error }).catch((e) => log({ direction: 'out', action: 'wa_state_line', ok: false, ticket: r.ticket, error: str(errMsg(e), 200), detail: { id: r.id, state } }));
}
async function waAction(who: any, body: any, isTok: boolean) {
  const cfg = await waCfg(); const actor = who.kind === 'user' ? who.name : 'token';
  const allowedGroups = new Map(Object.values(cfg.groupMap || {}).filter((g: any) => g && g.id).map((g: any) => [String(g.id), String(g.name || '')]));
  switch (body.action) {
    // ---------------- the app ----------------
    case 'wa_status': {
      const link = await getState('wa_link'); const lv = waLinkView(link, Date.now());
      const mine = +body.issue_id ? ((await db.from('wa_outbox').select('id,purpose,status,created_at,created_by_name,sent_at,error,auto').eq('issue_id', +body.issue_id).order('id', { ascending: false }).limit(12)).data || []) : [];
      const qr = await getState('wa_qr'); const showQr = isAdmin(who) && link.state === 'qr' && qr.at && Date.now() - Date.parse(qr.at) < 90000;
      const wc = await getState('wa_code'); const showCode = isAdmin(who) && link.state === 'qr' && wc.code && Date.now() - Date.parse(wc.at) < 200000; const pq = await getState('wa_pair_req');
      const { data: q } = await db.from('wa_outbox').select('id,kind,purpose,issue_id,ticket,chat_name,status,created_at,created_by_name,sent_at,error,auto').order('id', { ascending: false }).limit(isAdmin(who) || isSupervisor(who) ? 60 : 20);
      return { ok: true, link: { state: lv.state, since: lv.since, downMin: lv.downMin, why: waDownWhy(lv, link, await getState('pc_health')), phone: link.phone || '', name: link.name || '', at: link.at || null, detail: link.detail || '', pc: link.pc || '', groups: (link.groups || []).length, groupsAt: link.groupsAt || null, groupsAsked: (await getState('wa_groups_req')).at || null,
          power: waPowerNow(link, Date.now()), lastPower: link.power || null, mem: await (async () => { const h = await getState('pc_health'); return h.at ? { at: h.at, low: !!h.low && Date.now() - Date.parse(h.at) <= 10 * 60000, note: pchLowNote(h, Date.now()), ramFreeMb: h.ramFreeMb, ramTotalMb: h.ramTotalMb, commitFreeMb: h.commitFreeMb, top: h.top || [], bridges: h.bridges || [], lastRestart: h.lastRestart || null, cfg: isAdmin(who) ? pchCfgOf(await getState('pc_health_config')) : null } : null; })(), code: showCode ? wc.code : '', codeAt: showCode ? wc.at : null, pairAsked: isAdmin(who) && pq.at && Date.now() - Date.parse(pq.at) < 12 * 60000 ? pq.at : null },
        groups: (link.groups || []).map((g: any) => ({ id: g.id, name: g.name, allowed: allowedGroups.has(String(g.id)) })),
        config: { on: cfg.on === true, perHour: cfg.perHour, perDay: cfg.perDay, memberDay: cfg.memberDay, groupMap: cfg.groupMap || {}, testNumbers: isSupervisor(who) ? cfg.testNumbers || [] : [], setBy: cfg.setBy || '', setAt: cfg.setAt || '',
          followOn: cfg.followOn !== false, followHours: +cfg.followHours || 24, followMax: +cfg.followMax, memberOn: cfg.memberOn === true, memberTestOnly: cfg.memberTestOnly !== false, fromHour: +cfg.fromHour || 9, toHour: +cfg.toHour || 21,
          logoOn: cfg.logoOn !== false, footer: String(cfg.footer ?? WA_FOOTER), footerDefault: WA_FOOTER, memberOff: cfg.memberOff || [] },
        joins: isAdmin(who) ? (((await getState('wa_joins')).list || []) as any[]).slice(-20).map((x) => ({ provider: x.provider, state: x.state, at: x.at, by: x.by, group: x.group || '', error: x.error || '' })) : [],
        inbox: wiCfgOf(await getState('wa_in_config')), options: WA_PSTATUS, qr: showQr ? qr.qr : '', recent: q || [], mine, sentHour: await waSentLastHours(1) };
    }
    // (19 Dec 2026) "Add as test number" from a delivery case (Admin): the case's own mobile joins the WhatsApp test numbers
    // (at most 5), so a test offer can be sent without typing the number. The number is never sent to the page; logged.
    // (21k) 🗑 Delete forever: a removed (test) case and everything of it – admin only, typed DELETE + a reason; the files go too
    case 'dlv_purge': {
      if (!isAdmin(who) || who.kind !== 'user') return { error: 'Admin only', status: 403 };
      const id = Number(body.case_id), why = String(body.reason || '').trim();
      if (!Number.isInteger(id) || id <= 0) return { error: 'No case chosen', status: 400 };
      if (body.confirm !== 'DELETE') return { error: 'Type DELETE to confirm', status: 400 };
      const { data: r, error } = await db.rpc('dlv_case_purge', { p_case: id, p_reason: why, p_actor: who.id });
      if (error) return { error: error.message, status: 400 };
      const paths = (((r as any) || {}).paths || []).filter((p: unknown) => typeof p === 'string' && /^dlv-approval\//.test(p as string)) as string[];
      let files = 0; if (paths.length) { const { data: gone } = await db.storage.from('chronic').remove(paths); files = (gone || []).length; }
      await log({ direction: 'system', action: 'dlv_purge', ok: true, actor, detail: { case: id, files, history: (r as any).history, whatsapp: (r as any).whatsapp } });
      return { ok: true, ...(r as any), paths: undefined, files };
    }
    case 'dlv_notice': {   // (22f) the approval notice of a case, as the member gets it – for the team's button
      if (who.kind !== 'user') return { error: 'Team members only', status: 403 };
      const id = Number(body.case_id); if (!Number.isInteger(id) || id <= 0) return { error: 'No case chosen', status: 400 };
      const { data: d, error } = await db.rpc('dlv_notice_doc', { p_case: id }); if (error) return { error: error.message, status: 400 };
      return d ? { ok: true, html: dlvNoticeHtml(d), no: (d as any).no } : { error: 'No confirmed approval number on this case (or the notice is switched off)', status: 400 };
    }
    case 'wa_test_add': {
      if (!isAdmin(who)) return { error: 'Admin only', status: 403 };
      const ids = [...new Set((Array.isArray(body.case_ids) ? body.case_ids : []).map(Number).filter((x: number) => Number.isInteger(x) && x > 0))].slice(0, 5) as number[];
      if (!ids.length) return { error: 'No case chosen', status: 400 };
      const { data: cs } = await db.from('dlv_case').select('id,mobile').in('id', ids);
      const add = [...new Set(((cs || []) as any[]).map((c) => waLocal(c.mobile)).filter((x: string) => /^01[0125]\d{8}$/.test(x)))] as string[];
      if (!add.length) return { error: 'These cases have no valid mobile', status: 400 };
      const have = ((cfg.testNumbers || []) as string[]).map(String), next = [...new Set([...have, ...add])];
      if (next.length > 5) return { error: 'Only 5 test numbers are allowed (' + have.length + ' set now) – remove one in Admin › WhatsApp & SMS first', status: 400 };
      await setState('wa_config', { ...cfg, testNumbers: next, setBy: actor, setAt: nowIso() });
      await log({ direction: 'system', action: 'wa_config', ok: true, actor, detail: { testAdded: next.length - have.length, testNumbers: next.length, fromCases: ids } });
      return { ok: true, added: next.length - have.length, total: next.length };
    }
    case 'wa_config': {
      if (!isAdmin(who)) return { error: 'Admin only', status: 403 };
      const map: Record<string, { id: string; name: string }> = {};
      for (const [prov, g] of Object.entries((body.groupMap && typeof body.groupMap === 'object') ? body.groupMap : cfg.groupMap || {}).slice(0, 300)) { const id = str((g as any)?.id, 80); if (prov.trim() && /@g\.us$/.test(id)) map[str(prov, 120).trim()] = { id, name: str((g as any)?.name, 120) }; }
      const tests = (Array.isArray(body.testNumbers) ? body.testNumbers : cfg.testNumbers || []).map(waLocal).filter((x: string) => /^01[0125]\d{8}$/.test(x)).slice(0, 5);
      const b = (k: string, d: boolean) => typeof body[k] === 'boolean' ? body[k] : (typeof cfg[k] === 'boolean' ? cfg[k] : d);
      const n = (k: string, lo: number, hi: number, d: number) => { const v = body[k] != null && body[k] !== '' ? Math.round(+body[k]) : +cfg[k]; return Math.max(lo, Math.min(hi, isFinite(v) ? v : d)); };
      const nx = { on: b('on', false), perHour: n('perHour', 1, 60, 20), perDay: n('perDay', 1, 500, 150), memberDay: n('memberDay', 1, 20, 5), testNumbers: [...new Set(tests)], groupMap: map,
        followOn: b('followOn', true), followHours: n('followHours', 1, 168, 24), followMax: n('followMax', 0, 10, 3), memberOn: b('memberOn', false), memberTestOnly: b('memberTestOnly', true), fromHour: n('fromHour', 0, 23, 9), toHour: n('toHour', 1, 24, 21),
        memberOff: [...new Set((Array.isArray(body.memberOff) ? body.memberOff : cfg.memberOff || []).map(waProvKey).filter(Boolean))].slice(0, 300) as string[],
        logoOn: b('logoOn', true), footer: typeof body.footer === 'string' ? str(body.footer, 700).trim() : String(cfg.footer ?? WA_FOOTER), setBy: actor, setAt: nowIso() };
      await setState('wa_config', nx);
      await log({ direction: 'system', action: 'wa_config', ok: true, actor, detail: { on: nx.on, was: cfg.on === true, perHour: nx.perHour, perDay: nx.perDay, memberDay: nx.memberDay, groups: Object.keys(map).length, testNumbers: nx.testNumbers.length,
        followOn: nx.followOn, followHours: nx.followHours, followMax: nx.followMax, memberOn: nx.memberOn, memberWas: cfg.memberOn === true, memberTestOnly: nx.memberTestOnly, hours: nx.fromHour + '-' + nx.toHour,
        memberOff: nx.memberOff.length, logoOn: nx.logoOn, logoWas: cfg.logoOn !== false, footerChanged: nx.footer !== String(cfg.footer ?? WA_FOOTER), footerLen: nx.footer.length } });
      return { ok: true };
    }
    case 'wa_send': {
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      if (cfg.on !== true) return { error: 'WhatsApp sending is switched off (Admin › WhatsApp & SMS)', status: 400 };
      const text = str(body.text, 4000).trim(); if (!text) return { error: 'Empty message', status: 400 };
      if (await waSentLastHours(1) >= cfg.perHour) return { error: `Hourly limit reached (${cfg.perHour} messages) – try again later`, status: 429 };
      if (await waSentLastHours(24) >= cfg.perDay) return { error: `Daily limit reached (${cfg.perDay} messages)`, status: 429 };
      const lv = waLinkView(await getState('wa_link'), Date.now());
      if (!lv.ready && body.queue !== true) return { error: 'The team WhatsApp is not connected (' + waDownWhy(lv, await getState('wa_link'), await getState('pc_health')) + (lv.since ? ', since ' + cairo(new Date(lv.since)) : '') + ') – nothing was queued. Send it from the team phone, or choose "Queue it" to let it go out by itself when the link is back.', status: 409, down: true };
      const by = { created_by: who.id, created_by_name: who.name };
      if (body.kind === 'test') {
        if (!isSupervisor(who)) return { error: 'Supervisor or Admin only', status: 403 };
        const to = waLocal(body.to); if (!(cfg.testNumbers || []).includes(to)) return { error: 'Not a test number (Admin › WhatsApp & SMS › test numbers)', status: 400 };
        const id = await waPut({ kind: 'test', purpose: 'test', chat_id: waChatOfPhone(to), chat_name: 'test ' + to, text: waWithFooter(text, cfg.footer ?? WA_FOOTER), ...by });
        await log({ direction: 'out', action: 'wa_queue', ok: true, actor, detail: { id, kind: 'test' } });
        const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
        return { ok: true, id, ready, note: ready ? 'Sending from the team number…' : 'Queued – the Chronic PC WhatsApp is ' + (link.state || 'not linked') + '; it is sent when it is back' };
      }
      const { data: iss } = await db.from('psp_issue').select('*').eq('id', +body.issue_id || 0).maybeSingle();
      if (!iss || iss.status !== 'issued') return { error: 'Approval not found (or cancelled)', status: 404 };
      if (!text.includes(String(iss.wa_code)) || !text.includes(String(iss.approval_no))) return { error: 'The message must keep the tracking code ' + iss.wa_code + ' and the approval number', status: 400 };
      const chat = str(body.chat_id, 80); if (!allowedGroups.has(chat)) return { error: 'This WhatsApp group is not linked to a provider yet (Admin › WhatsApp & SMS)', status: 400 };
      const { data: p } = await db.from('psp_plan').select('*').eq('id', iss.plan_id).maybeSingle(); if (!p || p.status === 'removed') return { error: 'The plan of this approval was removed from the register', status: 400 };
      const { data: prev } = await db.from('wa_outbox').select('id,status,created_at,created_by_name').eq('issue_id', iss.id).eq('purpose', 'approval').in('status', ['queued', 'sending', 'sent']).order('id', { ascending: false }).limit(1);
      const waitingMsg = (x: any) => 'Already waiting to be sent' + (x && x.created_at ? ' (queued ' + cairo(new Date(x.created_at)) + (x.created_by_name ? ' by ' + x.created_by_name : '') + ')' : '') + ' – it goes out by itself when the team WhatsApp is connected. Cancel it in this window if you sent it by hand.';
      if (prev && prev.length && prev[0].status !== 'sent') return { error: waitingMsg(prev[0]), status: 409 };   // also with "Send again": one waiting copy is enough
      if (prev && prev.length && body.again !== true) return { error: 'Already sent to the group – use "Send again" to send it once more', status: 409 };
      const pdf = body.pdf !== false && !!iss.eob_path; const gname = allowedGroups.get(chat) || '';
      const id = await waPut({ kind: 'psp', purpose: 'approval', issue_id: iss.id, chat_id: chat, chat_name: gname, text, media_path: pdf ? iss.eob_path : null, media_name: pdf ? 'PSP-approval-' + iss.approval_no + '.pdf' : null, ...by });
      if (!id) return { error: waitingMsg(null), status: 409 };
      const poll = body.poll === false ? null : waPollProvider(iss, p); const pollId = poll ? await waPut({ kind: 'psp', purpose: 'poll', issue_id: iss.id, chat_id: chat, chat_name: gname, text: poll.q, poll, ...by }) : 0;
      const member = body.member === false ? 'not asked' : await waMember(cfg, iss, p, 'approval', { id: who.id, name: who.name }, false, body.member === true);
      await log({ direction: 'out', action: 'wa_queue', ok: true, actor, detail: { id, kind: 'psp', issue: iss.id, group: gname, pdf, poll: !!pollId, member } });
      const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
      return { ok: true, id, poll_id: pollId || null, member, ready, note: ready ? 'Sending from the team number…' : 'Queued – the Chronic PC WhatsApp is ' + (link.state || 'not linked') + '; it is sent when it is back' };
    }
    case 'wa_track': {   // a person sets the provider's answer in the register (e.g. the provider phoned) – same effects as a poll vote
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      const st = str(body.status, 20); if (!WA_PSTATUS.some(([k]) => k === st)) return { error: 'Unknown status', status: 400 };
      const r = await waApplyStatus(cfg, +body.issue_id || 0, st, who.name + ' (set in the register)', str(body.note, 300) || (WA_PSTATUS.find(([k]) => k === st) || [])[1] || st, nowIso(), { id: who.id, name: who.name });
      return r.ok ? { ok: true, member: r.member } : { error: 'Approval not found (or cancelled)', status: 404 };
    }
    case 'wa_member': {   // a person sends the member message of an approval now (approval / contacted / delivered)
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      const kind = ['approval', 'contacted', 'delivered'].includes(body.kind) ? body.kind : '';
      const { data: iss } = await db.from('psp_issue').select('*').eq('id', +body.issue_id || 0).maybeSingle(); if (!kind || !iss || iss.status !== 'issued') return { error: 'Approval not found (or cancelled)', status: 404 };
      const { data: p } = await db.from('psp_plan').select('*').eq('id', iss.plan_id).maybeSingle(); if (!p) return { error: 'Plan not found', status: 404 };
      const r = await waMember(cfg, iss, p, kind, { id: who.id, name: who.name }, false, true, body.again === true);
      await log({ direction: 'out', action: 'wa_member', ok: r === 'queued', actor, detail: { issue: iss.id, kind, result: r, again: body.again === true || undefined } });
      return r === 'queued' ? { ok: true } : { error: r, status: 400 };
    }
    case 'wa_pair': {   // (22q) link the team number with an 8-character code typed on the phone, instead of scanning the QR (admin)
      if (!isAdmin(who) || who.kind !== 'user') return { error: 'Admin only', status: 403 };
      const phone = waPairPhone(body.phone); if (!phone) return { error: 'The team number must be an Egyptian mobile: 01xxxxxxxxx (Admin › WhatsApp & SMS › Team sender number)', status: 400 };
      const link = await getState('wa_link'); if (waLinkView(link, Date.now()).ready) return { error: 'The team number is connected – no code is needed', status: 400 };
      await setState('wa_pair_req', { phone, at: nowIso(), by: who.name });
      await log({ direction: 'system', action: 'wa_pair', ok: true, actor, detail: { number: '…' + phone.slice(-3) } });
      return { ok: true, note: 'Asked – the Chronic PC starts the link again in code mode (about a minute); the code then shows here' };
    }
    case 'wa_groups_refresh': {   // ↻ Refresh in PSP › Providers & groups: ask the Chronic PC to read its WhatsApp group list now (a group just added shows)
      const gq = await getState('wa_groups_req'); if (gq.at && !gq.servedAt && Date.now() - Date.parse(gq.at) < 60000) return { ok: true, asked: gq.at };
      const at = nowIso(); await setState('wa_groups_req', { at, by: actor });
      const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
      return { ok: true, asked: at, ready };
    }
    case 'wa_join': {   // an admin pastes a provider group's invite link: the Chronic PC joins the group with the team number and links it to the provider
      if (!isAdmin(who)) return { error: 'Admin only', status: 403 };
      const code = waInviteCode(body.link); if (!code) return { error: 'Paste the group invite link (https://chat.whatsapp.com/…)', status: 400 };
      const provider = str(body.provider, 120).trim(); if (!provider) return { error: 'Provider missing', status: 400 };
      const list = (((await getState('wa_joins')).list || []) as any[]).filter((x) => x.code !== code).slice(-30);
      list.push({ code, provider, by: who.name, at: nowIso(), state: 'waiting', tries: 0 }); await setState('wa_joins', { list });
      await log({ direction: 'system', action: 'wa_join', ok: true, actor, detail: { provider } });   // the link itself is not logged
      const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
      return { ok: true, note: ready ? 'The team number joins the group within a minute – it is then linked to ' + provider : 'Saved – the Chronic PC WhatsApp is not connected now (' + (link.state === 'ready' ? 'not reporting' : link.state || 'not linked') + '); it joins the group when it is back' };
    }
    case 'wa_direct': {   // an agent sends a WhatsApp message to the member of a ticket – from the same team number (the linked device)
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      if (cfg.on !== true) return { error: 'WhatsApp sending is switched off (Admin › WhatsApp & SMS)', status: 400 };
      const to = waLocal(body.to); if (!/^01[0125]\d{8}$/.test(to)) return { error: 'Enter an Egyptian mobile number: 01xxxxxxxxx', status: 400 };
      const text = str(body.text, 4000).trim(); if (!text) return { error: 'Empty message', status: 400 };
      const ticket = str(body.ticket, 30).trim(); if (!/^[A-Z]{2,8}-\d{1,9}$/.test(ticket)) return { error: 'Ticket number missing', status: 400 };
      const ref = str(body.ref, 80).trim(); if (!ref) return { error: 'Message reference missing', status: 400 };
      const { data: dup } = await db.from('wa_outbox').select('id,status').eq('ref', ref).maybeSingle(); if (dup) return { ok: true, id: dup.id, already: true };
      if (await waSentLastHours(1) >= cfg.perHour) return { error: `Hourly limit reached (${cfg.perHour} messages) – try again later`, status: 429 };
      if (await waSentLastHours(24) >= cfg.perDay) return { error: `Daily limit reached (${cfg.perDay} messages)`, status: 429 };
      const id = await waPut({ kind: 'ticket', purpose: 'ticket', ticket, ref, chat_id: waChatOfPhone(to), chat_name: 'member …' + to.slice(-3), text: waWithFooter(text, cfg.footer ?? WA_FOOTER), created_by: who.id, created_by_name: who.name });
      if (!id) { const { data: d2 } = await db.from('wa_outbox').select('id').eq('ref', ref).maybeSingle(); return { ok: true, id: d2 ? d2.id : null, already: true }; }
      await log({ direction: 'out', action: 'wa_queue', ok: true, actor, ticket, detail: { id, kind: 'ticket' } });
      const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
      return { ok: true, id, ready, from: link.phone || '', note: ready ? 'Sending from the team number ' + (link.phone || '') + '…' : 'Queued – the Chronic PC WhatsApp is ' + (link.state || 'not linked') + '; it is sent when it is back' };
    }
    case 'pc_health_config': {   // (22u) Admin › WhatsApp & SMS › Chronic PC
      if (!isAdmin(who)) return { error: 'Only an admin changes the Chronic PC check', status: 403 };
      const prev = pchCfgOf(await getState('pc_health_config')); const v = { ...pchCfgOf(body), setBy: who.name, setAt: nowIso() };
      await setState('pc_health_config', v);
      const changed = (['watchdog', 'minFreeGb', 'frozenMin'] as const).filter((k) => String((prev as any)[k]) !== String((v as any)[k])).map((k) => k + ': ' + String((prev as any)[k]) + ' → ' + String((v as any)[k]));
      await log({ direction: 'system', action: 'pc_health_config', ok: true, actor, detail: { changed } });
      return { ok: true, cfg: v };
    }
    case 'wa_member_in': {   // (22x) a private message to the team number, from the Chronic PC
      if (!isTok) return { error: 'Bridge token required', status: 403 };
      const wi = wiCfgOf(await getState('wa_in_config')); if (!wi.on) return { ok: true, off: true };
      const mid = str(body.msg_id, 200).trim(); if (!mid) return { error: 'message id missing', status: 400 };
      const phone = waLocal(body.phone); const at = body.at && !isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : nowIso();
      const text = str(body.text, 4000).trim(), kind = wiKindOf(body.type);
      if (/^01[0125]\d{8}$/.test(phone) && await wiTeamPhone(phone)) return { ok: true, ignored: 'a team number' };
      if (!wiUserType(body.type) || (!text && !body.media)) return { ok: true, ignored: 'not a member message (a WhatsApp notice)' };   // (22y.1) live: two empty tickets from WhatsApp's own notices
      // claim the message first: the primary key stops a second delivery (catch-up after a restart, a retry) – no double ticket line
      const { error: ce } = await db.from('wa_inbox').insert({ msg_id: mid, at, phone: phone || null, kind, chars: text.length, media: body.media && body.media.name ? str(body.media.name, 120) : null });
      if (ce) { if (/duplicate|unique/i.test(ce.message)) { const { data: was } = await db.from('wa_inbox').select('ticket,case_id,received_at').eq('msg_id', mid).maybeSingle(); if (was && !was.ticket && was.case_id) return { ok: true, already: true, offer: true }; if (was && was.ticket) return { ok: true, already: true, ticket: was.ticket, ...(body.media && body.media.data && await wiMediaMissing(mid, was.ticket) ? { media: 'again' } : {}) };
        // (32a) the first call may still be working on it: the PC asks again in a moment. After 3 minutes it broke off: it is done now, but never a second line on the ticket
        if (was && Date.now() - Date.parse(was.received_at) < 3 * 60000) return { error: 'this message is being worked on – again in a moment', status: 503 };
        const { data: line } = await db.from('events').select('t').eq('type', 'msg.in').eq('d->>key', 'wa:' + mid).limit(1); if ((line || []).length) { await db.from('wa_inbox').update({ ticket: (line as any[])[0].t }).eq('msg_id', mid); return { ok: true, already: true, ticket: (line as any[])[0].t }; }
      } else throw new Error(ce.message); }
      // (30b) an answer to an offer with the three choices: it goes on the case, before the thank-you rule, the ticket and the bot
      let talk: null | { done: boolean; case_id: number | null; why?: string; stop?: boolean } = null;
      if (/^01[0125]\d{8}$/.test(phone)) {
        try { talk = await dlvTalk({ wi, phone, text, media: !!body.media, mid, quoted: str(body.quoted, 200), late: body.late === true && Date.now() - Date.parse(at) > WA_LATE_MS, at: Date.parse(at) });
          if (!body.media && (!talk || talk.why === 'the trial is over')) talk = await dlvFollowWord({ wi, phone, text, mid, late: body.late === true && Date.now() - Date.parse(at) > WA_LATE_MS, at: Date.parse(at), trial: talk ? +talk.case_id! : 0 }) || talk; }   // (32b)
        catch (e) { await db.from('wa_inbox').delete().eq('msg_id', mid).is('ticket', null); await log({ direction: 'in', action: 'dlv_wa_answer', ok: false, error: str(errMsg(e), 300) }); throw e; }   // the PC passes it on again
        if (talk && talk.done && !(talk.stop && await wiOpenTicket(phone, wi.reuseDays))) { const { data: k } = await db.from('dlv_case').select('member').eq('id', talk.case_id).maybeSingle(); await db.from('wa_inbox').update({ member: dlvCardOf((k as any)?.member) || null, case_id: talk.case_id, problem: false }).eq('msg_id', mid); return { ok: true, offer: true }; }
      }
      // (22y.2) a thank-you to one of our automatic messages (last 24 h, no person sent it) stays out of the tickets
      const tOver = !!talk && talk.why === 'the trial is over', talk0 = talk; if (tOver && wiIsAck(text)) talk = null;
      if (!talk && /^01[0125]\d{8}$/.test(phone) && !body.media && wiIsAck(text)) {
        const { count: auto } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('chat_id', waChatOfPhone(phone)).is('created_by', null).in('status', ['sent', 'sending', 'queued']).gte('created_at', new Date(Date.now() - DAY).toISOString());
        const { data: open } = await db.from('wa_thread').select('ticket,last_at').eq('phone', phone).maybeSingle();
        const live = open && Date.now() - Date.parse(open.last_at) < wi.reuseDays * DAY;   // inside a conversation with the team it still goes on that ticket
        if (((auto || 0) > 0 || tOver) && !live) { await db.from('wa_inbox').update({ ticket: null, problem: false }).eq('msg_id', mid); await log({ direction: 'in', action: 'wa_member_in', ok: true, detail: { ignored: 'thank-you to an automatic message', kind } }); return { ok: true, ignored: 'a thank-you to an automatic message' }; }
      }
      talk = talk0;
      try {
        const okPhone = /^01[0125]\d{8}$/.test(phone); let m: { member: string; name: string; c: any; keep?: boolean } = { member: '', name: '', c: null }, shared: { member: string; name: string; why: string }[] = [];
        if (okPhone) { const w = await wiMember(phone); m = w; shared = w.shared; }
        // (30c) an answer to a trial that a person must read: the ticket is the card's, but the mark “wrote on WhatsApp” goes on the trial, never on the card's real case
        let tr: any = null; if (talk && talk.case_id) { const { data: k } = await db.from('dlv_case').select('id,member,member_name,agent,stage,cycle').eq('id', talk.case_id).maybeSingle(); if (dlvIsTrial(k)) { tr = k; m = { ...m, c: tr }; } }
        const verified = !!m.member;   // (22y) found by the mobile itself – only then the bot may tell the order status
        const problem = wiAttn(text), masked = okPhone ? wiMask(phone) : 'hidden number', from = str(body.from, 80).trim();
        const name = m.name || from;
        // the member's thread: the same ticket while it is younger than reuseDays (a merged ticket → the one it went into)
        const key = okPhone ? phone : 'chat:' + str(body.chat_id, 80), lidKey = 'chat:' + str(body.chat_id, 80);
        // the same chat seen first without its number (WhatsApp's private id) and now with it: one conversation, one ticket
        const { data: ths } = await db.from('wa_thread').select('phone,ticket,last_at,member').in('phone', [...new Set([key, lidKey])]).order('last_at', { ascending: false }).limit(2);
        const th = (ths || [])[0] as any;
        if (!m.member && th && th.member) m = await wiMemberByCard(String(th.member));   // (22y) linked earlier by the card number the member typed
        let no = th && Date.now() - Date.parse(th.last_at) < wi.reuseDays * DAY ? await finalTicket(th.ticket) : '', created = false;
        if (no) { const { data: ok } = await db.from('events').select('id').eq('type', 'ticket.create').eq('t', no).maybeSingle(); if (!ok) no = ''; }
        if (no && shared.length) {   // (23b) a shared number, and a person set one of its cards on the ticket: that card (the sender stays not verified; an agent who has the ticket keeps it)
          const card = await ticketVal(no, 'member'), s = shared.find((x) => x.member === card);
          if (s) { m = await wiMemberByCard(card); if (!m.member) m = { member: s.member, name: s.name, c: null }; m.keep = !!(await ticketVal(no, 'agent')); }
        }
        if (!no) {
          if (tr) m = { ...m, c: tr };
          if (shared.length) m = { member: '', name: '', c: tr };   // (23b) a new conversation from a shared number: the card is asked again, not taken from the last one
          const { data: nt, error: e1 } = await db.rpc('portal_next_ticket'); if (e1 || !nt) throw new Error('ticket number: ' + (e1?.message || 'none'));
          no = (nt as any).no as string; created = true;
          const prev = th ? await finalTicket(th.ticket).catch(() => '') : '';   // (31c) the earlier conversation of the same number: shown on both tickets, nothing is written on the old one
          await insertEv('Team WhatsApp', 'ticket.create', no, {
            no, seq: (nt as any).seq, source: 'whatsapp', subject: wiSubject(name, m.member, masked), requester: { name, email: '', phone: masked }, member: m.member, memberName: m.name,
            lang: 'AR', status: 'Open', priority: problem ? 'Urgent' : 'Medium', type: 'WhatsApp message', group: m.member ? 'Chronic review' : 'Supervisors', agent: m.member && m.c && m.c.agent ? String(m.c.agent) : '',
            tags: ['whatsapp', 'wa_member', ...(m.member ? [] : ['wa_unknown']), ...(problem ? ['wa_problem'] : [])], ruleNames: [], createdAt: at, requestId: '', waThread: true, waPhone: masked, ...(prev ? { waPrev: prev } : {}), ...(m.c ? { dlvCase: m.c.id } : {}),
          });
        }
        if (tr) m = { ...m, c: tr };   // whatever was read again above
        await db.from('wa_thread').upsert({ phone: key, ticket: no, member: m.member || null, last_at: at });
        if (!created && m.member && th && !th.member) await wiLink(no, m, name, masked);   // now known: the member's ticket
        else if (!created && m.member) { const { data: tv } = await db.from('events').select('d').eq('t', no).in('type', ['ticket.create', 'update']).not('d->tags', 'is', null).order('ts', { ascending: false }).limit(1);
          if (tv && tv[0] && ((tv[0] as any).d.tags || []).includes('wa_unknown')) await wiLink(no, m, name, masked); }
        if (m.member && (created || (th && !th.member))) await wiMemberNote(no, m.member, verified, masked, verified ? 'found by the mobile' : shared.length ? 'the card set on this ticket – the number is on file for more than one card' : 'linked by the card number').catch((e) => log({ direction: 'in', action: 'wa_member_note', ok: false, ticket: no, error: str(errMsg(e), 200) }));
        if (shared.length) await wiSharedNote(no, shared, masked).catch((e) => log({ direction: 'in', action: 'wa_member_note', ok: false, ticket: no, error: str(errMsg(e), 200) }));
        // (23b) a file that cannot be saved stays on the message as missing (the ticket shows it) and the PC sends it again – never dropped silently
        let again = false; const atts: any[] = body.media && body.media.data ? await wiSaveMedia(no, mid, kind, body.media).catch(async (e) => { again = true; await log({ direction: 'in', action: 'wa_member_media', ok: false, ticket: no, error: str(errMsg(e), 300) });
          const name = str(body.media.name, 120) || kind; return [{ name, mime: mimeOf(name, str(body.media.mime, 80)), size: 0, path: '', cls: 'unreadable', via: 'whatsapp', failed: true, why: 'could not be saved – open WhatsApp on the team phone to see it' }]; }) : [];
        const shown = text || (body.media && !body.media.data ? '[' + kind + ' – ' + str(body.media.why || 'not downloaded', 80) + ' – open WhatsApp on the team phone to see it]' : '[' + kind + ']');
        await insertEv('Team WhatsApp', 'msg.in', no, { key: 'wa:' + mid, channel: 'whatsapp', wa: true, fromName: name || masked, fromEmail: '', to: 'team WhatsApp', cc: '', date: at, subject: wiSubject(name, m.member, masked), text: shown, atts, ...(problem ? { waProblem: true } : {}) });
        if (problem && !created) await insertEv('Team WhatsApp', 'update', no, { priority: 'Urgent' }).catch(() => {});
        await db.from('wa_inbox').update({ ticket: no, member: m.member || null, case_id: m.c ? m.c.id : null, problem }).eq('msg_id', mid);
        if (m.c) { const { data: cw } = await db.from('dlv_case_wa').select('n,problem').eq('case_id', m.c.id).maybeSingle();
          await db.from('dlv_case_wa').upsert({ case_id: m.c.id, ticket: no, last_in_at: at, n: ((cw && cw.n) || 0) + 1, problem: problem || !!(cw && cw.problem) }); }
        await log({ direction: 'in', action: 'wa_member_in', ok: true, ticket: no, detail: { created, known: !!m.member, case: m.c ? m.c.id : null, kind, problem, files: atts.filter((a) => a.path).length, ...(shared.length ? { shared: shared.length } : {}) } });
        // (22y) the bot – a failure here never loses the message (it is on the ticket already)
        // (23b) a message the PC could only pass on hours later (body.late) is for a person: the bot does not answer it out of the blue
        const bot = await wiBot({ cfg, wi: body.late === true && Date.now() - Date.parse(at) > WA_LATE_MS || talk ? { ...wi, botOn: false } : wi, no, m, verified, shared: shared.length > 0, okPhone, phone, chat: okPhone ? waChatOfPhone(phone) : str(body.chat_id, 80), key, th, text, masked, name }).catch(async (e) => { await log({ direction: 'out', action: 'wa_bot', ok: false, ticket: no, error: str(errMsg(e), 300) }); return null; });
        return { ok: true, ticket: no, created, problem, bot: bot ? bot.said : '', ...(again ? { media: 'again' } : {}) };
      } catch (e) { await db.from('wa_inbox').delete().eq('msg_id', mid).is('ticket', null); await log({ direction: 'in', action: 'wa_member_in', ok: false, error: str(errMsg(e), 300) }); throw e; }
    }
    case 'wa_member_media': {   // (23b) the PC sends the file of a message again: it fills the missing file, the message is never made twice
      if (!isTok) return { error: 'Bridge token required', status: 403 };
      const mid = str(body.msg_id, 200).trim(); if (!mid || !body.media || !body.media.data) return { error: 'message id and file needed', status: 400 };
      const { data: ib } = await db.from('wa_inbox').select('ticket,kind').eq('msg_id', mid).maybeSingle(); if (!ib || !ib.ticket) return { ok: true, saved: true, ignored: 'unknown message' };
      const miss = await wiMediaMissing(mid, ib.ticket); if (!miss) return { ok: true, saved: true, already: true };
      let atts: any[] = []; try { atts = await wiSaveMedia(ib.ticket, mid, ib.kind || 'file', body.media); } catch (e) { await log({ direction: 'in', action: 'wa_member_media', ok: false, ticket: ib.ticket, error: str(errMsg(e), 300) }); return { ok: true, saved: false }; }
      await insertEv('Team WhatsApp', 'att.fix', ib.ticket, { msg: miss.id, atts: atts.map((a) => ({ ...a, name: miss.name })) });
      await log({ direction: 'in', action: 'wa_member_media', ok: true, ticket: ib.ticket, detail: { files: atts.length } });
      return { ok: true, saved: true, ticket: ib.ticket };
    }
    case 'wa_thread_reply': {   // (22x) an agent's reply typed in a WhatsApp ticket → the member, on the team number (never by itself)
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      if (cfg.on !== true) return { error: 'WhatsApp sending is switched off (Admin › WhatsApp & SMS)', status: 400 };
      const ticket = str(body.ticket, 30).trim(), ref = str(body.ref, 80).trim(), text = str(body.text, 4000).trim();
      if (!/^[A-Z]{2,8}-\d{1,9}$/.test(ticket) || (body.check !== true && (!ref || !text))) return { error: 'Ticket, reference and text are needed', status: 400 };
      if (ref) { const { data: dup } = await db.from('wa_outbox').select('id').eq('ref', ref).maybeSingle(); if (dup) return { ok: true, id: dup.id, already: true }; }
      // (23b) from('wa_thread'): one number = that one; more than one = the agent chose (pick), never the server by itself
      const L = await waReplyTo(ticket), pick = str(body.pick, 40).trim(); if (!L.length) return { error: 'This ticket has no member WhatsApp number to answer', status: 400 };
      const wi = wiCfgOf(await getState('wa_in_config')), may = (th: any) => wiReplyOk(wi, th.member, th.phone, cfg.testNumbers || []);
      const th = pick ? L.find((x) => x.key === pick) : L.length === 1 ? L[0] : null, okR = th ? may(th) : L.map(may).find((x) => x.ok) || may(L[0]);
      if (pick && !th) return { error: 'The chosen WhatsApp number is not on this ticket any more – open the reply again and choose', status: 400 };
      if (!okR.ok) return { error: okR.why, status: 400 };
      // the reply box asks first: no ticket line for a reply that cannot go, and the agent sees the number it really goes to ('' = choose one)
      if (body.check === true) return { ok: true, check: true, to: th ? wiMask(String(th.phone)) : '', ...(L.length > 1 ? { choices: L.map((x) => ({ key: x.key, masked: wiMask(String(x.phone)), ...(x.name ? { name: x.name } : {}) })) } : {}) };
      if (!th) return { error: 'This ticket has more than one WhatsApp number (' + L.map((x) => wiMask(String(x.phone))).join(', ') + ') – choose who gets this reply. Nothing was sent', status: 400 };
      if (await waSentLastHours(1) >= cfg.perHour) return { error: `Hourly limit reached (${cfg.perHour} messages) – try again later`, status: 429 };
      const { count: told } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('ticket', ticket).eq('chat_id', waChatOfPhone(String(th.phone))).eq('purpose', 'wa_reply').in('status', ['queued', 'sending', 'sent']);
      const id = await waPut({ kind: 'ticket', purpose: 'wa_reply', ticket, ref, chat_id: waChatOfPhone(String(th.phone)), chat_name: 'member …' + String(th.phone).slice(-3), text: waWithFooter(wiReqNo(text, ticket, told === 0), cfg.footer ?? WA_FOOTER), created_by: who.id, created_by_name: who.name });
      if (!id) return { ok: true, already: true };
      await log({ direction: 'out', action: 'wa_reply', ok: true, actor, ticket, detail: { id, member: th.member || null } });
      const link = await getState('wa_link'); const ready = link.state === 'ready' && link.at && Date.now() - Date.parse(link.at) < 3 * 60000;
      return { ok: true, id, to: wiMask(String(th.phone)), from: link.phone || '', ready, note: ready ? 'Sending on the team WhatsApp…' : 'Queued – the Chronic PC WhatsApp is ' + (link.state || 'not linked') + '; it goes out when it is back' };
    }
    case 'wa_find': {   // (31c) search by a full mobile: ticket numbers only – the page never gets a number it did not type
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      const phone = waLocal(body.phone); if (!/^01[0125]\d{8}$/.test(phone)) return { error: 'Write the full mobile number (01…)', status: 400 };
      const { data: a, error: e1 } = await db.from('wa_thread').select('ticket').eq('phone', phone), { data: b, error: e2 } = await db.from('wa_inbox').select('ticket').eq('phone', phone).not('ticket', 'is', null).order('at', { ascending: false }).limit(500);
      if (e1 || e2) throw new Error('WhatsApp search: ' + (e1 || e2)!.message);
      const tickets = [...new Set([...(a || []), ...(b || [])].map((x: any) => String(x.ticket)))].slice(0, 100);
      await log({ direction: 'system', action: 'wa_find', ok: true, actor, detail: { phone: wiMask(phone), found: tickets.length } });
      return { ok: true, tickets };
    }
    case 'wa_in_config': {   // (22x) Admin › WhatsApp & SMS › Member messages
      if (!isAdmin(who)) return { error: 'Only an admin changes member messages', status: 403 };
      const prev = wiCfgOf(await getState('wa_in_config')); const v = { ...wiCfgOf(body), setBy: who.name, setAt: nowIso() };
      await setState('wa_in_config', v);
      const changed = (['on', 'replyAll', 'testCards', 'reuseDays', 'botOn', 'botAll'] as const).filter((k) => String((prev as any)[k]) !== String((v as any)[k])).map((k) => k + ': ' + String((prev as any)[k]) + ' → ' + String((v as any)[k]));
      await log({ direction: 'system', action: 'wa_in_config', ok: true, actor, detail: { changed } });
      return { ok: true, cfg: v };
    }
    case 'wa_cancel': {
      if (who.kind !== 'user') return { error: 'Sign in', status: 403 };
      const { data } = await db.from('wa_outbox').update({ status: 'cancelled', error: 'cancelled by ' + who.name }).eq('id', +body.id || 0).eq('status', 'queued').select('id,kind,ticket,ref').maybeSingle();
      if (!data) return { error: 'Only a message still waiting can be cancelled', status: 400 };
      await waTicketState(data, 'Cancelled', 'cancelled by ' + who.name);
      await log({ direction: 'out', action: 'wa_cancel', ok: true, actor, detail: { id: data.id } }); return { ok: true };
    }
  }
  // ---------------- the Chronic PC (portal token only) ----------------
  if (!isTok) return { error: 'Bridge token required', status: 403 };
  switch (body.action) {
    case 'pc_health': {   // (22u) Pc-Health.ps1 every 2 minutes
      const prev = await getState('pc_health'); const h: any = pchClean(body, nowIso());
      h.lowAt = h.low ? h.at : prev.lowAt || null; h.lowSince = h.low ? prev.lowSince && prev.low ? prev.lowSince : h.at : null; h.lowTop = h.low ? h.top : prev.lowTop || [];
      h.lastRestart = h.restarted.length ? { at: h.at, bridges: h.restarted } : prev.lastRestart || null;
      // the day's numbers for the daily report (Cairo day)
      const day = new Date(Date.now() + cairoOffsetMs(Date.now())).toISOString().slice(0, 10); const pd = prev.day && prev.day.date === day ? prev.day : { date: day, minCommitMb: null, lowEpisodes: 0, restarts: 0 };
      h.day = { date: day, minCommitMb: h.commitFreeMb == null ? pd.minCommitMb : pd.minCommitMb == null ? h.commitFreeMb : Math.min(pd.minCommitMb, h.commitFreeMb), lowEpisodes: pd.lowEpisodes + (h.low && !prev.low ? 1 : 0), restarts: pd.restarts + h.restarted.length, hog: h.low ? pchHog(h) || pd.hog || '' : pd.hog || '' };
      await setState('pc_health', h);
      if (h.low !== !!prev.low) await log({ direction: 'system', action: 'pc_memory', ok: !h.low, detail: { commitFreeMb: h.commitFreeMb, ramFreeMb: h.ramFreeMb, hog: pchHog(h) } });
      if (h.restarted.length) await log({ direction: 'system', action: 'pc_bridge_restart', ok: false, error: 'frozen (no CPU) – restarted on the PC: ' + h.restarted.join(', '), detail: { bridges: h.restarted } });
      return { ok: true, cfg: pchCfgOf(await getState('pc_health_config')) };
    }
    case 'wa_state': {
      const groups = (Array.isArray(body.groups) ? body.groups : []).slice(0, 500).map((g: any) => ({ id: str(g.id, 80), name: str(g.name, 120) })).filter((g: any) => /@g\.us$/.test(g.id));
      const prev = await getState('wa_link'); const st = ['starting', 'qr', 'ready', 'error', 'stopped'].includes(body.state) ? body.state : 'error';
      // a start or a problem does not unlink the number: its number stays known (a new QR or "unlinked" clears it)
      const keepNo = st === 'starting' || st === 'error'; const downSince = waDownSince(prev, st, Date.now());
      const wasDown = st === 'ready' && prev.state !== 'ready' ? prev.downSince || prev.at || null : null;
      const power = waPower(body.power, nowIso()) || prev.power || null;
      if (body.power && prev.power && (prev.power.ac !== false) !== power!.ac) await log({ direction: 'system', action: 'pc_power', ok: power!.ac, detail: { ac: power!.ac, pct: power!.pct } });
      await setState('wa_link', { power, state: st, phone: str(body.phone, 20) || (keepNo ? prev.phone || '' : ''), name: str(body.name, 80) || (keepNo ? prev.name || '' : ''), detail: str(body.detail, 300), pc: str(body.pc, 60), at: nowIso(), downSince, groups: groups.length ? groups : prev.groups || [], groupsAt: /^\d{4}-\d\d-\d\dT/.test(String(body.groupsAt || '')) ? str(body.groupsAt, 30) : prev.groupsAt || null, readyAt: st === 'ready' ? (prev.state === 'ready' ? prev.readyAt : nowIso()) : prev.readyAt || null });
      if (st === 'qr' && body.qr) await setState('wa_qr', { qr: str(body.qr, 2000), at: nowIso() }); else if (st !== 'qr') await setState('wa_qr', {});
      const code = /^[A-Z0-9-]{8,9}$/i.test(String(body.code || '')) ? String(body.code).toUpperCase() : '';
      if (st === 'qr' && code) { const was = await getState('wa_code'); if (was.code !== code) await setState('wa_code', { code, at: nowIso() }); } else if (st !== 'qr' || body.qr) await setState('wa_code', {});
      const pq = await getState('wa_pair_req'); let pair = '';
      if (pq.at && !pq.servedAt && Date.now() - Date.parse(pq.at) < 10 * 60000 && st !== 'ready') { pair = pq.phone; await setState('wa_pair_req', { ...pq, servedAt: nowIso() }); }
      if (st !== prev.state) await log({ direction: 'system', action: 'wa_state', ok: st === 'ready', detail: { from: prev.state || '', to: st, detail: str(body.detail, 200), ...(wasDown ? { downMin: Math.max(0, Math.round((Date.now() - Date.parse(wasDown)) / 60000)) } : {}) } });
      return { ok: true, on: cfg.on === true, ...(pair ? { pair } : {}) };
    }
    case 'wa_next': {
      const gq = await getState('wa_groups_req'); const refreshGroups = !!(gq.at && !gq.servedAt);
      if (refreshGroups) await setState('wa_groups_req', { ...gq, servedAt: nowIso() });
      if (cfg.on !== true) return { ok: true, off: true, jobs: [], refreshGroups };
      const behind = body.caught === false;   // (30b) the PC has just started and still reads what the members wrote meanwhile: no reminder before that (10 minutes at most)
      const fu = behind ? { at: nowIso() } : await getState('wa_follow'); if ((!fu.at || Date.now() - Date.parse(fu.at) > 10 * 60000) && (await db.rpc('portal_try_lock', { p_key: 'lock:wafollow', p_secs: 300 })).data !== false) {   // (32a) never two runs of the follow-ups and reminders at the same time
        await setState('wa_follow', { at: nowIso() }); await waFollowUps(cfg, allowedGroups).catch((e) => log({ direction: 'out', action: 'wa_followup', ok: false, error: str(errMsg(e), 300) }));
        await dlvReminders(Date.now()).catch((e) => log({ direction: 'out', action: 'dlv_remind', ok: false, error: str(errMsg(e), 300) })); }
      const stale = new Date(Date.now() - 10 * 60000).toISOString();
      const { data: gaveUp } = await db.from('wa_outbox').update({ status: 'failed', error: 'no answer from the PC after 3 tries – it may have been sent: check the chat' }).eq('status', 'sending').lt('taken_at', stale).gte('tries', 3).select('id,kind,purpose,ticket,ref');
      for (const g of (gaveUp || []) as any[]) if (g.purpose === 'dlv_offer') await dlvOfferStatus(g, DLV_MAYBE);
      for (const g of (gaveUp || []) as any[]) await waTicketState(g, 'Failed', 'No answer from the Chronic PC after 3 tries – it may have reached the member: look in WhatsApp on the team phone before you send it again');
      const { count: sentH } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('status', 'sent').gte('sent_at', new Date(Date.now() - 3600000).toISOString());
      // group invite links an admin pasted (PSP › Providers & groups): at most 2 at a time, again after 10 min, 3 tries
      const jl = (((await getState('wa_joins')).list || []) as any[]); const jOld = Date.now() - 10 * 60000;
      const joins = jl.filter((x) => x.code && (x.state === 'waiting' || (x.state === 'taken' && Date.parse(x.takenAt) < jOld && (x.tries || 0) < 3))).slice(0, 2);
      if (joins.length) { for (const x of joins) Object.assign(x, { state: 'taken', takenAt: nowIso(), tries: (x.tries || 0) + 1 }); await setState('wa_joins', { list: jl }); }
      const jOut = joins.map((x) => ({ code: x.code }));
      if ((sentH || 0) >= cfg.perHour) return { ok: true, jobs: [], joins: jOut, refreshGroups, wait: 'hourly limit' };
      const WCOLS = 'id,kind,purpose,issue_id,chat_id,chat_name,text,tries,status,taken_at,taken_pc,auto,media_path,media_name,poll,created_by_name,ref,doc,resent', open = `status.eq.queued,and(status.eq.sending,taken_at.lt.${stale})`;
      // A-3: every other message first; member offers / reminders only at the safe pace (reminders before new offers)
      const quiet = dlvQuiet(Date.now(), cairoOffsetMs(Date.now())), held = [...dlvHeld(quiet, quiet ? await dlvDigestCfg() : null), ...(quiet ? ['dlv_reply_am'] : []), ...(await dlvFridaySent())];
      let { data } = await db.from('wa_outbox').select(WCOLS).or(open)
        .or('purpose.neq.dlv_dispensed,created_at.lt.' + new Date(Date.now() - DLV_JOIN_MS).toISOString())   // (32a) “dispensed” waits 2 minutes: when “delivered” comes right after it, one message goes
        .or('purpose.not.in.(' + [...DLV_MEMBER_PURPOSES, ...WA_LOW_PURPOSES, ...held].join(',') + '),send_now.is.true').order('id').limit(1); let paced = '';
      // (22o) the agents' notices: after 2 minutes (later ones join the same message), and only while the hour has room beyond the reserve
      if (!(data || []).length && waLowOk(sentH || 0, cfg.perHour)) {
        const { data: lo } = await db.from('wa_outbox').select(WCOLS).or(open).in('purpose', WA_LOW_PURPOSES).lt('created_at', new Date(Date.now() - 2 * 60000).toISOString()).or('doc->>until.is.null,doc->>until.gt.' + nowIso()).order('id').limit(1);
        if ((lo || []).length) data = lo;   // (28a) a summary past its hours stays; the database writes it again at the agent's next time
      }
      // the PC asks every 5 s: while the pace says "not now" the offer queries are skipped (5 min; between two offers: the pause)
      if (!(data || []).length) {
        const now = Date.now(), pace = await getState('dlv_pace'), hold = Date.parse(pace.holdUntil || '') || 0;
        if (hold > now) paced = pace.why || 'member offers paused';
        else if ((sentH || 0) >= Math.max(1, cfg.perHour - waReserve(cfg.perHour))) paced = 'the rest of this hour is kept for replies';   // (31d) they go on by themselves as the hour moves; with a very low limit one an hour still goes
        else {
          const { data: m } = await db.from('wa_outbox').select(WCOLS).or(open).in('purpose', DLV_MEMBER_PURPOSES).neq('purpose', behind || dlvFastWhy(dlvPaceCfg(await dlvOfferCfg()), now, cairoOffsetMs(now)) ? 'dlv_remind' : '').order('purpose', { ascending: false }).order('id').limit(1);   // never a reminder at night, whatever the sending hours are
          if ((m || []).length) {
            const off = cairoOffsetMs(now), pc = dlvPaceCfg(await dlvOfferCfg());
            paced = dlvPaceWhy(pc, now, off, await dlvSentToday(now, off), Date.parse(pace.nextAt || '') || 0);
            if (!paced) { data = m; const nx = new Date(now + (pc.gapMin + Math.random() * (pc.gapMax - pc.gapMin)) * 1000).toISOString(); await setState('dlv_pace', { nextAt: nx, holdUntil: nx, why: 'pause between two member messages', at: nowIso() }); }
            else if (/^outside/.test(paced) && !behind && !dlvFastWhy(pc, now, off)) {   // (30b) the 8-hour reminders go 09:00–22:00, with the same daily limit and pause
              const { data: f } = await db.from('wa_outbox').select(WCOLS).or(open).eq('purpose', 'dlv_remind').not('doc->>flow', 'is', null).order('id').limit(1);
              const why = (f || []).length ? dlvPaceWhy({ ...pc, sendFrom: DLV_FAST.from, sendTo: DLV_FAST.to }, now, off, await dlvSentToday(now, off), Date.parse(pace.nextAt || '') || 0) : paced;
              if (!why) { data = f; paced = ''; const nx = new Date(now + (pc.gapMin + Math.random() * (pc.gapMax - pc.gapMin)) * 1000).toISOString(); await setState('dlv_pace', { nextAt: nx, holdUntil: nx, why: 'pause between two member messages', at: nowIso() }); }
              else if (!/^pause/.test(why)) await setState('dlv_pace', { ...pace, holdUntil: new Date(now + 5 * 60000).toISOString(), why: paced, at: nowIso() });
            }
            else if (!/^pause/.test(paced)) await setState('dlv_pace', { ...pace, holdUntil: new Date(now + 5 * 60000).toISOString(), why: paced, at: nowIso() });
          }
        }
      }
      const out: unknown[] = [];
      for (const r of (data || []) as any[]) {
        const fail = async (why: string) => { await db.from('wa_outbox').update({ status: 'failed', error: why }).eq('id', r.id); };
        // (32a) another PC took it and never answered: only that PC knows whether it went – this one does not send it again
        if (r.status === 'sending' && r.taken_pc && str(body.pc, 60) && r.taken_pc !== str(body.pc, 60)) { await fail('no answer from the PC ' + r.taken_pc + ' – it may have been sent: check the chat'); await waTicketState(r, 'Failed', 'No answer from the PC that took it – it may have reached the member: look in WhatsApp on the team phone before you send it again'); if (r.purpose === 'dlv_offer') await dlvOfferStatus(r, DLV_MAYBE); continue; }
        if (r.kind === 'psp' && !allowedGroups.has(String(r.chat_id))) { await fail('group no longer linked to a provider'); continue; }
        if (r.kind === 'member') { const m = waMemberOk(cfg, String(r.chat_id).replace(/@c\.us$/, '')); if (!m.ok) { await fail('not sent: ' + m.why); continue; } }
        if (r.kind === 'ticket' && !waTicketChatOk(r.chat_id, r.purpose)) { await fail('not a member mobile'); continue; }
        if (r.kind === 'team') { const why = await dlvAgentCheck(r); if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why }).eq('id', r.id); continue; } }
        if (r.kind === 'pgroup') { const why = await dlvGroupCheck(r); if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why }).eq('id', r.id); continue; } }
        if (r.kind === 'pharmacy') { const why = await dlvPwCheck(r); if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why }).eq('id', r.id); continue; } }
        if (r.issue_id) { const { data: i } = await db.from('psp_issue').select('status').eq('id', r.issue_id).maybeSingle(); if (!i || i.status !== 'issued') { await db.from('wa_outbox').update({ status: 'cancelled', error: 'the approval was cancelled / removed in the register' }).eq('id', r.id); continue; } }
        let media = null;
        if (r.purpose === 'dlv_talk' && behind) continue;   // the PC still reads what the members wrote meanwhile
        if (r.purpose === 'dlv_talk') {   // (34b) checked and written once more by the database: the case, the lists, who wrote meanwhile. Its trigger follows what becomes of it
          const oc = await dlvOfferCfg(), to = waLocal(String(r.chat_id).replace(/@c\.us$/, '')), tn = ((cfg.testNumbers || []) as string[]).includes(to);
          let why = oc.on !== true ? 'delivery offers are switched off' : !tn && (oc.testOnly !== false || (r.doc && r.doc.trial)) ? 'not a WhatsApp test number' : '';
          if (!why) { const { data: ck, error: ec } = await db.rpc('dlv_ask_check', { p_id: r.id }); if (ec || !ck) { await log({ direction: 'out', action: 'dlv_ask_check', ok: false, error: str(ec?.message, 200) || 'no answer', detail: { id: r.id } }); continue; } why = str((ck as any).why, 250); if (!why) r.text = String((ck as any).text || r.text); }
          if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why }).eq('id', r.id); continue; }
        } else if (r.kind === 'member' && DLV_MEMBER_PURPOSES.includes(r.purpose)) { const why = await dlvOfferCheck(r); if (why === DLV_NOT_NOW) continue;   // stays in the queue
          if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why, ...(DLV_REF_FREE.includes(why) ? { ref: r.ref + ':x' + r.id } : {}) }).eq('id', r.id); if (DLV_REF_FREE.includes(why)) continue;   // its number is free again: not counted as given
          if (r.purpose === 'dlv_offer') await dlvOfferStatus(r, 'failed: ' + why); else if (!/answered|moved on/.test(why)) await dlvOfferStatus(r, 'reminder ' + dlvRemindN(r.ref) + ' not sent: ' + why); continue; } }
        if (r.purpose === 'dlv_sent' || r.purpose === 'dlv_ready') { const why = await dlvStepCheck(r); if (why) { await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: ' + why, ref: r.ref + ':x' + r.id }).eq('id', r.id); continue; } }   // the ref is freed: the same step later is told again
        if (r.doc && r.purpose === 'dlv_offer') media = { html: dlvPdfHtml(r.doc), name: r.media_name || 'Sarwa-Life.pdf', mime: 'application/pdf' };
        if (r.doc && r.purpose === 'dlv_pulled') media = { html: dlvNoticeHtml(r.doc), name: r.media_name || 'Sarwa-Life-approval.pdf', mime: 'application/pdf' };
        if (r.media_path) { const { data: s, error: se } = await db.storage.from(BUCKET).createSignedUrl(r.media_path, 600); if ((se || !s?.signedUrl) && r.purpose === 'dlv_delivered') { r.text = String(r.text || '').replace('مرفق صورة الموافقة.\n', ''); await log({ direction: 'out', action: 'wa_delivered_file', ok: false, error: str(se?.message, 200) || 'no link', detail: { id: r.id } }); }   // (32a) “delivered” goes also without the picture, as before
          else if (se || !s?.signedUrl) { await fail('the approval PDF could not be read: ' + str(se?.message, 120)); continue; } else media = { url: s.signedUrl, name: r.media_name || 'approval.pdf', mime: 'application/pdf' }; }
        // (23b) a password message the PC already took: a new password would make the one in the pharmacy's chat useless – a person looks
        if (r.kind === 'pharmacy' && r.status === 'sending') { await fail('no answer from the PC – the password message may have been sent: check the chat, or send a new password'); continue; }
        if (r.kind === 'member' && r.status === 'queued') {   // (32a) at most so many automatic messages a day to one member; the next one is stopped and the agent is told
          const { data: over, error: eg } = await db.rpc('wa_day_guard', { p_id: r.id, p_limit: cfg.memberDay }); if (eg) await log({ direction: 'out', action: 'wa_day_guard', ok: false, error: str(eg.message, 300), detail: { id: r.id } });
          if (typeof over === 'string' && over) { await log({ direction: 'out', action: 'wa_limit', ok: true, detail: { id: r.id, purpose: r.purpose, issue: r.issue_id, why: over } }); if (r.purpose === 'dlv_offer') await dlvOfferStatus(r, 'failed: ' + over); if (r.purpose === 'dlv_remind') await dlvOfferStatus(r, 'reminder ' + dlvRemindN(r.ref) + ' not sent: ' + over); continue; }
        }
        const q = db.from('wa_outbox').update({ status: 'sending', taken_at: nowIso(), taken_pc: str(body.pc, 60) || null, tries: (r.tries || 0) + 1 }).eq('id', r.id).eq('status', r.status);
        const { data: u } = await (r.taken_at ? q.eq('taken_at', r.taken_at) : q).select('id,text').maybeSingle();
        if (r.purpose === 'dlv_group_update' && u) r.text = (u as any).text;   // (35f) a change joined to it since it was read goes too
        let text = dlvTestCopy(r, r.text);
        if (u && r.kind === 'pharmacy') { try { text = await dlvPwForJob(r); } catch (e) { await fail('the password could not be made: ' + str(errMsg(e), 150)); continue; } }
        if (u) out.push({ id: r.id, chat_id: r.chat_id, text, media, card: waCardOf(cfg, r), poll: r.poll && Array.isArray(r.poll.options) ? { q: str(r.poll.q, 250), options: r.poll.options.slice(0, 12).map((x: unknown) => str(x, 100)) } : null });
      }
      return { ok: true, jobs: out, joins: jOut, refreshGroups, ...(paced && !out.length ? { wait: 'member offers: ' + paced } : {}) };
    }
    case 'wa_joined': {   // the PC joined (or could not join) a provider group from an invite link
      const jl = (((await getState('wa_joins')).list || []) as any[]); const x = jl.find((y) => y.code && y.code === str(body.code, 60) && y.state === 'taken'); if (!x) return { ok: true, ignored: true };
      const id = str(body.id, 80), name = str(body.name, 120), at = nowIso();
      if (body.ok === true && /@g\.us$/.test(id)) {
        const c2 = await waCfg(); const map: Record<string, { id: string; name: string }> = { ...(c2.groupMap || {}) };
        for (const k of Object.keys(map)) if (waProvKey(k) === waProvKey(x.provider)) delete map[k];
        map[x.provider] = { id, name: name || x.provider }; await setState('wa_config', { ...c2, groupMap: map, setBy: 'invite link · ' + x.by, setAt: at });
        Object.assign(x, { state: 'joined', group: name, doneAt: at, code: '' });
      } else Object.assign(x, body.retry === true && (x.tries || 0) < 3 ? { state: 'waiting', error: str(body.error, 200) } : { state: 'failed', error: str(body.error, 200) || 'could not join', doneAt: at, code: '' });
      await setState('wa_joins', { list: jl });
      await log({ direction: 'system', action: 'wa_joined', ok: x.state === 'joined', actor: 'whatsapp', error: x.state === 'failed' ? x.error : null, detail: { provider: x.provider, group: name, by: x.by } });
      return { ok: true };
    }
    case 'wa_result': {
      const { data: r } = await db.from('wa_outbox').select('*').eq('id', +body.id || 0).maybeSingle(); if (!r) return { error: 'Unknown job', status: 404 };
      if (r.status !== 'sending') return { ok: true, ignored: r.status };
      if (body.ok === true) {
        const at = nowIso(), took = Date.parse(body.at || ''), real = (DLV_MEMBER_PURPOSES.includes(r.purpose) || /^dlv_reply/.test(r.purpose)) && took > Date.parse(r.taken_at || at) - 60000 && took <= Date.now() ? new Date(took).toISOString() : at;   // (30b) when WhatsApp took it, not when the report came
        await db.from('wa_outbox').update({ status: 'sent', sent_at: real, wa_msg_id: str(body.msg_id, 200), error: body.warn ? 'sent – ' + str(body.warn, 250) : null }).eq('id', r.id);
        if (r.issue_id && r.purpose === 'approval') await db.from('psp_issue').update({ wa_sent_at: at, wa_sent_by: (r.created_by_name || '') + ' · WhatsApp (team number)' }).eq('id', r.issue_id);
        if (r.issue_id && /^member_(approval|contacted|delivered)$/.test(r.purpose)) { const { data: i } = await db.from('psp_issue').select('member_msgs').eq('id', r.issue_id).maybeSingle(); await db.from('psp_issue').update({ member_msgs: { ...((i && i.member_msgs) || {}), [r.purpose.slice(7)]: at } }).eq('id', r.issue_id); }
        if (r.kind === 'ticket' && r.ticket && r.ref) { const link = await getState('wa_link'); await insertEv('Team WhatsApp', 'msg.sms.state', r.ticket, { ref: r.ref, state: 'Sent', from: link.phone || '', at }).catch(() => {}); }
        if (r.purpose === 'dlv_offer') await dlvOfferMark(r, 'offer', 'sent');
        if (r.purpose === 'dlv_remind') await dlvOfferMark(r, 'remind', 'reminder ' + dlvRemindN(r.ref) + ' sent');
        if (r.kind === 'pharmacy') await db.from('dlv_admin_log').insert({ what: 'password sent by WhatsApp', actor_name: 'WhatsApp (team number)', changes: { to: r.chat_name, job: r.id, asked_by: r.created_by_name } }).then(() => {}, () => {});
        await log({ direction: 'out', action: 'wa_sent', ok: true, ticket: r.ticket || null, detail: { id: r.id, kind: r.kind, purpose: r.purpose, issue: r.issue_id, group: r.kind === 'member' || r.kind === 'ticket' ? 'member' : r.chat_name, auto: r.auto, warn: body.warn ? str(body.warn, 250) : undefined } });
      } else {
        const again = body.retry === true && (r.tries || 0) < 3;
        await db.from('wa_outbox').update({ status: again ? 'queued' : 'failed', error: str(body.error, 300) }).eq('id', r.id);
        if (!again && r.kind === 'ticket' && r.ticket && r.ref) await insertEv('Team WhatsApp', 'msg.sms.state', r.ticket, { ref: r.ref, state: 'Failed', error: str(body.error, 300) }).catch(() => {});
        if (r.purpose === 'dlv_offer') await dlvOfferStatus(r, again ? 'queued (trying again)' : WA_MAYBE.test(String(body.error || '')) ? DLV_MAYBE : 'failed: ' + str(body.error, 150));
        if (r.purpose === 'dlv_remind') await dlvOfferStatus(r, 'reminder ' + dlvRemindN(r.ref) + (again ? ' queued (trying again)' : ' failed: ' + str(body.error, 150)));
        if (!again && r.kind === 'pharmacy') await db.from('dlv_admin_log').insert({ what: 'password WhatsApp failed', actor_name: 'WhatsApp (team number)', changes: { to: r.chat_name, job: r.id, error: str(body.error, 200) } }).then(() => {}, () => {});
        await log({ direction: 'out', action: 'wa_failed', ok: false, error: str(body.error, 300), detail: { id: r.id, kind: r.kind, purpose: r.purpose, issue: r.issue_id, retry: again } });
      }
      return { ok: true };
    }
    case 'wa_ack': {   // (30b) the ticks of our own messages from the Chronic PC (delivered / read): kept for offers and reminders, and (31e) for the replies of a ticket
      if (!isTok) return { error: 'Bridge token required', status: 403 };
      const list = (Array.isArray(body.list) ? body.list : []).slice(0, 200).map((x: any) => ({ id: str(x && x.id, 200), ack: Math.round(+(x && x.ack)) || 0, seen: !!(x && x.seen === true), at: x && x.at && !isNaN(Date.parse(x.at)) ? new Date(x.at).toISOString() : nowIso() })).filter((x: any) => x.id && x.ack >= 1 && x.ack <= 4);
      let unknown: unknown = []; if (list.length) { const { data, error } = await db.rpc('dlv_offer_receipt', { p_list: list }); if (error) throw new Error('dlv_offer_receipt: ' + error.message); unknown = data || []; }
      // (31e) the ticks of a ticket's own WhatsApp lines (the database keeps the tick and writes the ticket's line together). Never in the way of the offers: any failure here leaves everything as it was
      if (Array.isArray(unknown) && unknown.length) try {
        const un = unknown as string[], { data, error } = await db.rpc('wa_ticket_receipt', { p_list: list.filter((x: any) => un.includes(x.id)) }); if (error) throw new Error(error.message);
        const got = (data || {}) as any; if (Array.isArray(got.known)) unknown = un.filter((id) => !got.known.includes(id));
      } catch (e) { await log({ direction: 'in', action: 'wa_ticket_ack', ok: false, error: str(errMsg(e), 200) }); }
      let read: unknown = undefined; if (body.want === true) { const { data, error } = await db.rpc('dlv_offer_unread'); if (error) throw new Error('dlv_offer_unread: ' + error.message); read = data || [];
        try { const t = await db.rpc('wa_ticket_unread'); if (!t.error && Array.isArray(t.data)) read = [...(read as unknown[]), ...t.data]; } catch { /* the offers alone, as before */ } }
      return { ok: true, unknown, ...(read ? { read } : {}) };
    }
    case 'wa_polls': {   // after a (re)start the PC reads the votes on our recent, still open polls again – answers given while it was down
      const { data } = await db.from('wa_outbox').select('wa_msg_id,purpose,issue_id,ref').eq('status', 'sent').in('purpose', ['poll', 'followup', 'member_rating', 'dlv_rating']).not('wa_msg_id', 'is', null).gte('sent_at', new Date(Date.now() - WA_CATCHUP_DAYS * DAY).toISOString()).order('id', { ascending: false }).limit(150);
      const ids = [...new Set(((data || []) as any[]).map((r) => r.issue_id).filter(Boolean))];
      const is = ids.length ? ((await db.from('psp_issue').select('id,status,delivered_at,feedback_at').in('id', ids)).data || []) as any[] : [];
      const byId = new Map(is.map((i) => [i.id, i]));
      const dIds = [...new Set(((data || []) as any[]).filter((r) => r.purpose === 'dlv_rating').map((r) => dlvCaseOfRef(r.ref)).filter(Boolean))];
      const unrated = new Set(dIds.length ? (((await db.from('dlv_case').select('id').in('id', dIds).is('rating', null).eq('stage', 'delivered')).data || []) as any[]).map((c) => c.id) : []);
      return { ok: true, polls: ((data || []) as any[]).filter((r) => r.purpose === 'dlv_rating' ? unrated.has(dlvCaseOfRef(r.ref)) : waPollOpen(r, byId.get(r.issue_id))).map((r) => String(r.wa_msg_id)).slice(0, 60) };
    }
    case 'wa_vote': {   // a vote on one of our polls: the provider's answer (its group) or the member's rating
      const pid = str(body.poll_id, 200); if (!pid) return { ok: true, matched: 0 };
      const { data: r } = await db.from('wa_outbox').select('id,kind,purpose,issue_id,chat_id,ref').eq('wa_msg_id', pid).eq('status', 'sent').maybeSingle();
      const opt = str(body.option, 200).trim();
      if (r && r.purpose === 'dlv_rating') {   // (19 Dec 2026) the member rates a delivery case: delivered → rated, once
        if (!opt) return { ok: true, matched: 0, ignored: 'vote removed' };
        const sc = (WA_RATING.find(([, l]) => l === opt) || [])[0]; if (!sc) return { ok: true, matched: 0, ignored: 'unknown option' };
        const { data: res, error: er } = await db.rpc('dlv_member_rate', { p_case: dlvCaseOfRef(r.ref), p_score: sc, p_note: 'WhatsApp: ' + opt });
        await log({ direction: 'in', action: 'dlv_rating', ok: !er && res === 'rated', error: er ? str(er.message, 200) : null, detail: { case: dlvCaseOfRef(r.ref), score: sc, result: res } });
        return { ok: true, matched: !er && res === 'rated' ? 1 : 0 };
      }
      if (!r || !r.issue_id) return { ok: true, matched: 0, ignored: 'not one of our polls' };
      if (!opt) return { ok: true, matched: 0, ignored: 'vote removed' };
      const at = body.at && !isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : nowIso();
      const late = body.catchup === true;   // read again after a restart: only what the register does not have yet
      if (late && waVoteKnown(r.purpose, (await db.from('psp_issue').select('provider_status_at,feedback_at').eq('id', r.issue_id).maybeSingle()).data, at)) return { ok: true, matched: 0, ignored: 'already recorded' };
      if (r.purpose === 'member_rating') {
        const sc = (WA_RATING.find(([, l]) => l === opt) || [])[0]; if (!sc) return { ok: true, matched: 0, ignored: 'unknown option' };
        await db.from('psp_issue').update({ feedback: opt, feedback_score: sc, feedback_at: at }).eq('id', r.issue_id);
        await log({ direction: 'in', action: 'wa_feedback', ok: true, detail: { issue: r.issue_id, score: sc } }); return { ok: true, matched: 1 };
      }
      if (r.kind !== 'psp' || !['poll', 'followup'].includes(r.purpose) || !allowedGroups.has(String(r.chat_id))) return { ok: true, matched: 0, ignored: 'not a provider poll' };
      const st = waOptStatus(opt); if (!st) return { ok: true, matched: 0, ignored: 'unknown option' };
      const hoursLate = late ? (Date.now() - Date.parse(at)) / 3600000 : 0;
      const x = await waApplyStatus(cfg, r.issue_id, st, 'WhatsApp – ' + (str(body.from, 60) || 'provider') + ' (group "' + allowedGroups.get(String(r.chat_id)) + '")' + (late ? ' – read after a restart' : ''), opt, at, undefined,
        late && hoursLate * 3600000 > WA_LATE_MS ? 'not messaged – the answer was read ' + Math.round(hoursLate) + ' h late' : '');
      if (late && x.ok) await log({ direction: 'in', action: 'wa_catchup', ok: true, detail: { issue: r.issue_id, status: st, hoursLate: Math.round(hoursLate * 10) / 10, member: x.member } });
      return { ok: true, matched: x.ok ? 1 : 0, status: st, member: x.member, late };
    }
    case 'wa_inbound': {   // a typed reply in a linked provider group that names a PSP code / approval number (directly or in the quoted message)
      const chat = str(body.chat_id, 80); if (!allowedGroups.has(chat)) return { ok: true, matched: 0, ignored: 'not a linked group' };
      const text = str(body.text, 1000), quoted = str(body.quoted, 2000); const st = waStatusOfText(text); if (!st) return { ok: true, matched: 0 };
      const c1 = waCodes(text), c2 = waCodes(quoted); const ids = [...new Set([...c1.ids, ...c2.ids])], nos = [...new Set([...c1.nos, ...c2.nos])];
      if (!ids.length && !nos.length) return { ok: true, matched: 0 };
      let q = db.from('psp_issue').select('id,provider_status,provider_status_at').eq('status', 'issued');
      q = ids.length && nos.length ? q.or(`id.in.(${ids.join(',')}),approval_no.in.(${nos.join(',')})`) : ids.length ? q.in('id', ids) : q.in('approval_no', nos);
      const { data: hit } = await q.limit(20); let n = 0; const late = body.catchup === true;   // (23b) passed on later: never over a newer answer, no member message after 3 h (as for votes)
      const at = body.at && !isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : nowIso();
      for (const i of (hit || []) as any[]) { if (i.provider_status === st || (late && waVoteKnown('poll', i, at))) continue; const x = await waApplyStatus(cfg, i.id, st, 'WhatsApp – ' + (str(body.from, 60) || 'provider') + ' (group "' + allowedGroups.get(chat) + '")', 'in the group: ' + text, at, undefined, late && Date.now() - Date.parse(at) > WA_LATE_MS ? 'not messaged – the answer was read hours late' : ''); if (x.ok) n++; }
      if (n) await log({ direction: 'in', action: 'wa_confirmed', ok: true, detail: { group: allowedGroups.get(chat), approvals: n, status: st } });
      return { ok: true, matched: n, status: st };
    }
  }
  return { error: 'Unknown WhatsApp action', status: 400 };
}
async function waHealthLine(now: number) {
  const cfg = await waCfg(); const link = await getState('wa_link'); const since = new Date(now - DAY).toISOString();
  const cnt = async (s: string) => (await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('status', s).gte('created_at', since)).count || 0;
  const cntP = async (p: string) => (await db.from('wa_outbox').select('id', { count: 'exact', head: true }).eq('status', 'sent').like('purpose', p).gte('sent_at', since)).count || 0;
  const { count: conf } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'wa_track').gte('at', since);
  const { count: waiting } = await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending']);
  const { count: open } = await db.from('psp_issue').select('id', { count: 'exact', head: true }).eq('status', 'issued').eq('tracked', true).not('wa_sent_at', 'is', null).is('delivered_at', null).gte('issue_date', new Date(now - 45 * DAY).toISOString().slice(0, 10));
  const age = link.at ? now - Date.parse(link.at) : null; const st = !link.at ? 'never linked' : age! > 3 * 60000 ? 'not reporting since ' + cairo(new Date(link.at)) : link.state;
  const lv = waLinkView(link, now); const { data: ups } = await db.from('portal_sync_log').select('detail').eq('action', 'wa_state').gte('at', since).limit(500);
  const outs = ((ups || []) as any[]).filter((r) => r.detail && r.detail.to === 'ready' && r.detail.downMin != null); const downMin = outs.reduce((a, r) => a + (+r.detail.downMin || 0), 0) + (lv.ready ? 0 : Math.min(lv.downMin, 1440));
  const { count: caught } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'wa_catchup').gte('at', since);
  const { count: alerts } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'wa_alert').eq('ok', false).not('detail', 'is', null).gte('at', since);
  const { count: unplug } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'pc_power').eq('ok', false).gte('at', since);
  const pwNow = waPowerNow(link, now);
  // (22x) members writing to the team number
  const wi = wiCfgOf(await getState('wa_in_config')); const { data: ins } = await db.from('wa_inbox').select('ticket,member,problem').gte('received_at', since).limit(2000);
  const IN = (ins || []) as any[]; const { count: newT } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'wa_member_in').eq('ok', true).eq('detail->>created', 'true').gte('at', since);
  const { count: inErr } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'wa_member_in').eq('ok', false).gte('at', since);
  const repN = await cntP('wa_reply');
  const { data: BOT } = await db.from('portal_sync_log').select('ok,detail').eq('action', 'wa_bot').gte('at', new Date(Date.now() - DAY).toISOString()).limit(2000);
  const botLine = `<p>🤖 WhatsApp bot: ${wi.botOn === false ? '<b>off</b>' : wi.botAll ? 'answers every member' : 'test card(s) only'} · ${(BOT || []).filter((r: any) => r.ok && r.detail && r.detail.said).length} answer(s) in 24 h (${(BOT || []).filter((r: any) => r.ok && r.detail && r.detail.said === 'menu').length} menu(s), ${(BOT || []).filter((r: any) => r.ok && r.detail && r.detail.linked).length} linked by card number)${(BOT || []).some((r: any) => !r.ok) ? ' · <b>' + (BOT || []).filter((r: any) => !r.ok).length + ' failed</b>' : ''}</p>`;
  const inLine = botLine + `<p>Member WhatsApp → tickets: ${wi.on ? 'on' : '<b>off</b>'} · ${IN.length} message(s) in 24 h from ${new Set(IN.map((r) => r.ticket)).size} ticket(s) (${newT || 0} new, ${IN.filter((r) => !r.member).length} from unknown numbers, ${IN.filter((r) => r.problem).length} with a problem word)${inErr ? ' · <b>' + inErr + ' not saved – check the log</b>' : ''} · ${repN} WhatsApp repl${repN === 1 ? 'y' : 'ies'} from tickets (${wi.replyAll ? 'every member' : 'test cards only'})</p>`;
  const powerLine = `<p>Chronic PC power: ${pwNow ? (pwNow.ac ? 'on the charger' : '<b>on battery' + (pwNow.pct != null ? ' (' + pwNow.pct + ' %)' : '') + ' – plug it in</b>') + (pwNow.pct != null && pwNow.ac ? ' · battery ' + pwNow.pct + ' %' : '') : 'not reported now'} · unplugged ${unplug || 0} time(s) in 24 h</p>`;
  return inLine + powerLine + `<p>WhatsApp (team number, linked device on ${String(link.pc || 'the Chronic PC').replace(/</g, '&lt;')}): <b>${String(st).replace(/</g, '&lt;')}</b> · sending ${cfg.on === true ? 'on' : '<b>off</b>'} (max ${cfg.perHour}/hour, ${cfg.perDay}/day, ${cfg.memberDay} automatic a day to one member, ${Object.keys(cfg.groupMap || {}).length} provider group(s) linked) · last 24 h: ${await cnt('sent')} sent, ${await cnt('failed')} failed, ${waiting || 0} waiting now, ${conf || 0} provider answer(s) recorded (${caught || 0} read again after a restart) · not connected ${outs.length + (lv.ready ? 0 : 1)} time(s), ${downMin} min in total${lv.ready ? '' : ' – <b>not connected now, since ' + cairo(new Date(lv.since || link.at)) + '</b>'} · ${alerts || 0} outage alert(s)</p>`
    + `<p>PSP WhatsApp tracking: follow-up ${cfg.followOn !== false && +cfg.followMax > 0 ? 'after ' + (+cfg.followHours || 24) + ' h, up to ' + cfg.followMax + ' (' + (+cfg.fromHour || 9) + ':00–' + (+cfg.toHour || 21) + ':00 Cairo)' : '<b>off</b>'} · Sarwa Life picture card ${cfg.logoOn !== false ? 'on' : '<b>off</b>'}${(cfg.memberOff || []).length ? ' · member messages off for ' + cfg.memberOff.length + ' provider(s)' : ''} · contact note ${String(cfg.footer ?? WA_FOOTER).trim() ? 'on' : '<b>off</b>'} · member messages ${cfg.memberOn === true ? (cfg.memberTestOnly !== false ? 'on – <b>test numbers only</b>' : '<b>on – every member</b>') : 'off'} · last 24 h: ${await cntP('followup')} follow-up(s), ${await cntP('member_%')} member message(s) · ${open || 0} approval(s) sent to a provider and not delivered yet (45 days)</p>`;
}
async function otpHealthLine(now: number) {
  const esc3 = (s: unknown) => String(s ?? '').replace(/</g, '&lt;');
  const rows = (((await getState('icare_otp_log')).rows || []) as any[]).filter((r) => now - Date.parse(r.openedAt) < DAY);
  const s = await otpRead(); const h = await getState('icare_health'); const cfg = await otpCfg();
  const ok = rows.filter((r) => r.status === 'accepted'), mins = ok.map((r) => (Date.parse(r.closedAt) - Date.parse(r.openedAt)) / 60000);
  const why = new Map<string, number>(); for (const r of rows) why.set(r.reason || 'unknown', (why.get(r.reason || 'unknown') || 0) + 1);
  const open = s.id && OTP_OPEN.includes(s.status) ? ' · <b>waiting for a code now</b> (until ' + cairo(new Date(s.expiresAt)).slice(-5) + ')' : (s.status === 'expired' || s.status === 'failed') ? ' · <b>stopped: the last code ' + (s.status === 'failed' ? 'was refused' : 'expired') + ' – press "Send a new code"</b>' : '';
  return `<p>i-CARE verification codes (OTP): ${rows.length} asked in 24 h · ${ok.length} entered and accepted${mins.length ? ' (median ' + Math.round(mins.sort((a, b) => a - b)[Math.floor(mins.length / 2)]) + ' min)' : ''} · ${rows.filter((r) => r.status === 'expired').length} expired · ${rows.filter((r) => r.status === 'failed').length} refused${rows.reduce((a, r) => a + (r.tries || 0), 0) ? ' · ' + rows.reduce((a, r) => a + (r.tries || 0), 0) + ' wrong code(s)' : ''}${why.size ? ' · why sessions ended: ' + [...why].map(([k, n]) => esc3(OTP_REASON[k] || k) + ' ×' + n).join(', ') : ''}${open} · notify: ${cfg.notify ? esc3(cfg.notify.split(';').length) + ' named person(s)' : 'all admins (no names set – Admin › i-CARE reader)'} · keep-alive every ${+cfg.keepAliveMin || 4} min${h.session && h.session.since ? ' · signed in since ' + cairo(new Date(h.session.since)) : ''}</p>`;
}

// ---------- limits: the chronic & pre-existing limit (same rules as the app: limitKind / chronicLimit in index.html) ----------
function limitKind(l: any) {
  const lv = String((l && l.level) || ''), ds = String((l && l.desc) || '');
  if (/^AML/i.test(lv) || /annual maximum/i.test(ds)) return 'aml';
  if (/disease/i.test(lv)) {
    const chronic = /chronic|مزمن/i.test(ds), pre = /pre-?\s*existing|سابق/i.test(ds);
    if (chronic && pre) return 'chronic';
    if (chronic) return 'chronic_only';
    if (/dental|أسنان|اسنان/i.test(ds)) return 'dental_drc';
    if (/sight|optic|vision|\beye|بصر|عيون/i.test(ds)) return 'optical_drc';
    if (/deliver|pregnan|natal|partum|abortion|miscarr|matern|ولادة|حمل/i.test(ds)) return 'maternity_drc';
    if (/exception/i.test(ds)) return 'exception_drc';
    if (/congenital|خلق/i.test(ds)) return 'congenital_drc';
    return 'other_drc';
  }
  if (/dental/i.test(ds)) return 'dental';
  if (/optic|sight/i.test(ds)) return 'optical';
  if (/doctor|visit/i.test(ds)) return 'visit';
  return 'other';
}
function chronicLimit(limits: any) {
  const L = limits || []; const aml = L.find((l: any) => limitKind(l) === 'aml') || null;
  const ch = L.find((l: any) => limitKind(l) === 'chronic') || L.find((l: any) => limitKind(l) === 'chronic_only') || null;
  const amlBal = aml && aml.balance != null ? +aml.balance : null;
  if (ch) { const bal = ch.balance != null ? +ch.balance : null; return { kind: 'combined', limit: ch.limit, used: ch.used, balance: bal, effective: bal == null ? amlBal : amlBal == null ? bal : Math.min(bal, amlBal), aml }; }
  if (aml) return { kind: 'aml', limit: aml.limit, used: aml.used, balance: amlBal, effective: amlBal, aml };
  return { kind: 'unknown', limit: null, used: null, balance: null, effective: null, aml: null };
}
// the AML report: members whose AML balance is 0 or <= threshold % of the limit (latest i-CARE read of each member)
async function amlReportRows(threshold: number) {
  const rows: any[] = [];
  for (let from = 0; from < 100000; from += 1000) {
    const { data } = await db.from('member_icare').select('member,d,read_at').range(from, from + 999); const L = (data || []) as any[];
    for (const r of L) {
      const CL = chronicLimit(r.d?.limits || []); const a = CL.aml; if (!a || a.limit == null || a.balance == null || !(+a.limit > 0)) continue;
      const pct = +a.balance / +a.limit; if (+a.balance > 0 && pct > threshold / 100) continue;
      rows.push({ member: r.member, d: r.d, read_at: r.read_at, CL, a, pct });
    }
    if (L.length < 1000) break;
  }
  const ids = rows.map((r) => r.member); const cost = new Map(); const tk = new Map();
  for (let i = 0; i < ids.length; i += 300) {
    const part = ids.slice(i, i + 300);
    const { data: mc } = await db.from('member_cost').select('member,monthly_cost').in('member', part); for (const m of (mc || []) as any[]) cost.set(m.member, m.monthly_cost);
    const { data: q } = await db.from('icare_queue').select('member,ticket').in('member', part).like('ticket', 'CHR-%'); for (const x of (q || []) as any[]) { const s = tk.get(x.member) || new Set(); s.add(x.ticket); tk.set(x.member, s); }
  }
  return rows.sort((x, y) => x.pct - y.pct).map((r) => ({
    card: r.member, name: r.d?.admin?.name || '', holder: r.d?.admin?.holder || '', contract: r.d?.admin?.contract || '', start: r.d?.cover?.effective || r.d?.admin?.start || '', expiry: r.d?.cover?.expiry || r.d?.admin?.expiry || '',
    amlLimit: r.a.limit, amlUsed: r.a.used, amlBalance: r.a.balance, amlPct: Math.round(r.pct * 1000) / 10,
    chronic: r.CL.kind === 'combined' ? `${r.CL.limit} / ${r.CL.used} / ${r.CL.balance}` : 'up to AML', monthly: cost.has(r.member) ? 'yes (' + Math.round(+cost.get(r.member)) + ' EGP / month)' : 'no',
    readAt: String(r.read_at).slice(0, 10), tickets: [...(tk.get(r.member) || [])].sort().join(' '),
    action: +r.a.balance <= 0 ? 'AML exhausted - review stopping the ID' : 'Under ' + threshold + '% - monitor',
  }));
}
const AML_COLS: [string, string][] = [['card', 'Member card'], ['name', 'Name'], ['holder', 'Policy holder'], ['contract', 'Contract'], ['start', 'Contract start'], ['expiry', 'Contract expiry'], ['amlLimit', 'AML limit'], ['amlUsed', 'AML used'], ['amlBalance', 'AML balance'], ['amlPct', 'AML balance %'], ['chronic', 'Chronic & Pre-existing limit / used / balance'], ['monthly', 'Monthly chronic treatment'], ['readAt', 'Read from i-CARE'], ['tickets', 'Tickets'], ['action', 'Suggested action']];
// (24b) text from outside (an email subject) that starts like a formula gets an apostrophe, so Excel shows it as text; numbers stay numbers
const csvCell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]./s.test(s) && !/^[+-]?[\d.,]+%?$/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
// monthly jobs (from the 1st): the night reads of the 1,500 members with the highest monthly treatment cost (not read for 25 days),
// and the AML report email once the internal address is set (Settings: aml_report_config). Nothing is sent to members.
async function monthlyLimitJobs(c: Cfg, now: number) {
  const cNow = new Date(now + cairoOffsetMs(now)).toISOString(), month = cNow.slice(0, 7), day = +cNow.slice(8, 10);
  const cfg = await getState('aml_report');
  const night = await getState('aml_night');
  if (night.month !== month && day <= 5 && (await getState('icare_health')).at) {
    const { data: go } = await db.rpc('portal_try_lock', { p_key: 'aml_night_enqueue', p_secs: 3600 });
    if (go) {
      const since = new Date(now - 25 * 86400000).toISOString(); const fresh = await allPages(() => db.from('member_icare').select('member').gte('read_at', since).order('member'));   // (24b) in pages: never cut at 1,000
      const skip = new Set(fresh.map((r) => r.member));
      const top = await allPages(() => db.from('member_cost').select('member').order('monthly_cost', { ascending: false, nullsFirst: false }).order('member'));
      if (top.length) {   // (no member costs yet = the history sync has not sent them – tried again later)
      const done = night.partial === month ? +night.queued || 0 : 0;   // a run that broke off this month
      // a member already waiting is read anyway: a second line is refused by the database, and with it the whole batch
      for (const w of await allPages(() => db.from('icare_queue').select('id,member').eq('ticket', '').in('status', ['queued', 'taken']).order('id'))) skip.add(w.member);
      const pick = top.map((r) => r.member).filter((m) => /^\d{6,10}$/.test(m) && !skip.has(m)).slice(0, Math.max(0, 1500 - done)), line = (m: string) => ({ ticket: '', member: m, requested_by: 'monthly night read' });
      let added = 0, err = '';
      for (let i = 0; i < pick.length; i += 100) { const part = pick.slice(i, i + 100), { error } = await db.from('icare_queue').insert(part.map(line)); if (!error) { added += part.length; continue; }
        for (const m of part) { const { error: e1 } = await db.from('icare_queue').insert(line(m)); if (!e1) added++; else if (!/duplicate key/i.test(e1.message)) err = e1.message; } if (err) break; }
      await setState('aml_night', err ? { ...night, partial: month, queued: done + added } : { month, queued: done + added, at: nowIso() });   // broken off: the next hour goes on with the rest
      await log({ direction: 'system', action: 'aml_night_reads', ok: !err, error: err || null, detail: { month, queued: done + added } });
      }
    }
  }
  if (cfg.to && cfg.lastMonth !== month && day <= 5 && cairoHour(now) >= 7) {
    const { data: go } = await db.rpc('portal_try_lock', { p_key: 'aml_report_send', p_secs: 3600 });
    if (go) {
      const th = +cfg.threshold > 0 ? +cfg.threshold : 10; const rows = await amlReportRows(th);
      const csv = '﻿' + [AML_COLS.map((x) => x[1]).join(','), ...rows.map((r: any) => AML_COLS.map(([k]) => csvCell(r[k])).join(','))].join('\r\n');
      const outId = 'out_portal_' + Date.now().toString(36) + rand(4); const name = `AML-report-${month}.csv`; const path = `hd/outbox/${outId}/${name}`;
      const up = await db.storage.from(BUCKET).upload(path, new TextEncoder().encode(csv), { contentType: 'text/csv', upsert: true });
      const html = `<p>Members whose annual limit (AML) is used up or has ${th}% or less left – ${rows.length} member(s), from the latest i-CARE read of each member (members with tickets and the monthly night reads).</p><p>Exhausted: <b>${rows.filter((r: any) => +r.amlBalance <= 0).length}</b> · ${th}% or less left: <b>${rows.filter((r: any) => +r.amlBalance > 0).length}</b>.</p><p>The file opens in Excel. "Suggested action" is for a person to decide – no ID is stopped by the system. Sensitive member data: internal use only.</p>`;
      if (!up.error) await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to: cfg.to, cc: '', replyAll: false, subject: `[Sarwa Chronic] AML report ${month}: ${rows.length} member(s) exhausted or under ${th}%`, html, replyToMid: '', attachments: [path], attachmentNames: [name], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'AML report', queuedAt: nowIso(), internal: true } });
      await setState('aml_report', { ...cfg, lastMonth: up.error ? cfg.lastMonth : month, lastSentAt: up.error ? cfg.lastSentAt : nowIso(), lastRows: rows.length, lastError: up.error ? up.error.message : '' });
      await log({ direction: 'system', action: 'aml_report', ok: !up.error, error: up.error ? up.error.message : null, detail: { month, rows: rows.length } });
    }
  }
}

// ---------- requests without a card number or medical documents (28 Nov 2026) ----------
// The app marks a new email ticket "empty" when it is clearly a request but has no card number and no real document (intake,
// written with the ticket). After a grace period the server looks for related emails / tickets and then: merges into the
// ticket that has the documents (only when it is certain), shows "Possible duplicate" (anything less certain), or asks the
// client once for the card number and documents – as a suggestion for the team (default) or, when switched on, by itself.
// Email tickets only (never Portal / Info Desk), one request per ticket and sender, every decision in the audit log.
const DOCREQ_TAG = 'Auto-requested documents';
const DOCREQ_DEFAULT = { mode: 'suggest', graceMin: 15, dailyLimit: 10, windowH: 72, mergeMaxH: 24 };
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|yandex|gmx|mail|zoho)\.[a-z.]+$/i;
const docreqName = (s: unknown) => String(s || '').trim().replace(/["']/g, '').replace(/\s+/g, ' ').toLowerCase();
// real documents of an email: not hidden (signature logo, calendar file, empty file) and not a tiny picture (icons)
function realDocs(atts: any) {
  return (Array.isArray(atts) ? atts : []).filter((a: any) => a && !a.hidden && a.cls !== 'ignore' && !(/^image\//.test(String(a.mime || '')) && +a.size > 0 && +a.size < 2500)).length;   // a small pasted screenshot is a document (CHR-001212)
}
// what the check needs to know about one ticket, folded from its events (the same rules as the app, kept small)
function ticketBrief(no: string, evs: any[]) {
  const b: any = { no, created: '', source: 'email', email: '', name: '', subject: '', member: '', status: 'Open', agent: '', tags: [], mergedInto: '', docs: 0, agentOut: 0, lastOutAt: '', ins: [], portal: false, mcc: false, mobile: '', docreq: '', docreqAt: '', intake: null, addrs: [], names: [], historical: false, mid: '', cc: '' };
  const add = (a: string, n: string) => { if (a && !b.addrs.includes(a)) b.addrs.push(a); const k = docreqName(n); if (k && !b.names.includes(k)) b.names.push(k); };
  for (const e of [...evs].sort((x, y) => String(x.ts).localeCompare(String(y.ts)) || String(x.id || '').localeCompare(String(y.id || '')))) {
    const d = e.d || {};
    switch (e.type) {
      case 'ticket.create': b.created = d.createdAt || e.ts; b.source = d.source || 'email'; b.email = String(d.requester?.email || '').toLowerCase(); b.name = d.requester?.name || ''; b.subject = d.subject || '';
        b.member = d.member || ''; b.status = d.status || 'Open'; b.agent = d.agent || ''; b.tags = d.tags || []; b.portal = !!(d.portal && d.portal.requestId) || b.source === 'portal';
        b.mcc = !!d.mcc || b.source === 'callcenter'; b.mobile = d.mobile || ''; b.intake = d.intake || null; b.historical = !!d.historical; add(b.email, b.name); break;
      case 'msg.in': { const at = d.date || e.ts, docs = realDocs(d.atts), from = String(d.fromEmail || '').toLowerCase();
        b.ins.push({ at, initial: !!d.initial, docs, from, automated: !!d.automated }); b.docs += docs; if (!d.senderNew) add(from, d.fromName);   // a new person (joined by headers, not confirmed) is not the sender of this ticket
        if (d.initial) { b.mid = d.mid || ''; b.cc = d.cc || ''; }
        if (!d.initial && !d.automated && !d.historical && at > (b.lastOutAt || '') && ['Pending', 'Waiting on provider', 'Resolved', 'Closed'].includes(b.status)) b.status = 'Open';
        break; }
      case 'msg.out': if (d.outlook || !d.auto || d.docreq) { b.agentOut++; const at = d.date || e.ts; if (at > b.lastOutAt) b.lastOutAt = at; } break;
      case 'portal.queued': b.agentOut++; if (e.ts > b.lastOutAt) b.lastOutAt = e.ts; break;
      case 'update': if ('status' in d) b.status = d.status; if ('agent' in d) b.agent = d.agent || ''; if ('member' in d) b.member = d.member || ''; if ('tags' in d) b.tags = d.tags || []; break;
      case 'merge': b.mergedInto = d.into || ''; b.status = 'Closed'; break;
      case 'portal.link': b.portal = true; break;
      case 'docreq': b.docreq = d.stage || ''; b.docreqAt = e.ts; break;
    }
  }
  return b;
}
// why a ticket can no longer get the automatic request ('' = it still can)
function docreqBlock(b: any) {
  if (b.mergedInto) return 'merged into ' + b.mergedInto;
  if (b.status !== 'Open') return 'the status is ' + b.status;
  if (b.agent) return 'assigned to ' + b.agent;
  if (b.agentOut) return 'the team already replied';
  if (b.portal || b.mcc) return 'Portal / Info Desk request (the Call Center talks to the member)';
  if (b.docs > 0) return 'documents arrived in this ticket';
  if (b.member) return 'a member card number was added';
  if (b.ins.filter((x: any) => !x.automated).length > 1) return 'the client wrote again in this ticket';
  if (!b.intake || !b.intake.empty) return 'not marked as a request without documents';
  return '';
}
// the decision for one empty ticket. cand / others: ticketBrief; nothing is written here (pure – tested in tests/regressions.mjs)
function docreqDecide(cand: any, others: any[], o: any) {
  const now = o.now, grace = +o.graceMin || 15, mergeMs = (+o.mergeMaxH || 24) * 3600000;
  const block = docreqBlock(cand); if (block) return { action: 'skip', why: block, checked: [] as string[] };
  const age = (now - Date.parse(cand.created)) / 60000;
  if (age < grace) return { action: 'wait', why: `grace period: ${Math.ceil(grace - age)} min left`, checked: [] as string[] };
  const addr = cand.email, dom = addr.split('@')[1] || '', free = FREE_MAIL.test(dom), nm = docreqName(cand.name);
  const byNo = new Map(others.map((x: any) => [x.no, x]));
  const fin = (x: any) => { let y = x, g = 0; while (y && y.mergedInto && g++ < 5) y = byNo.get(y.mergedInto); return y || null; };
  const isOpen = (x: any) => !['Closed', 'Resolved'].includes(x.status);
  const gap = (x: any) => Math.abs(Date.parse(x.created) - Date.parse(cand.created));
  const hrs = (ms: number) => ms < 3600000 ? Math.round(ms / 60000) + ' min' : Math.round(ms / 360000) / 10 + ' h';
  const rel = others.filter((x: any) => x.no !== cand.no && !x.historical);
  const same = rel.filter((x: any) => x.addrs.includes(addr));
  const checked = [`${same.length} other ticket(s) with emails from ${addr} (last ${o.windowH || 72} h)`];
  // a Portal / Info Desk request from the same sender or mobile: the team decides (never merged, never asked automatically)
  const pc = rel.filter((x: any) => (x.portal || x.mcc) && (x.addrs.includes(addr) || (cand.mobile && x.mobile === cand.mobile)));
  checked.push(`${pc.length} Portal / Info Desk request(s) from the same sender`);
  if (pc.length) return { action: 'possible', with: pc.map((x: any) => ({ no: x.mergedInto || x.no, why: 'Portal / Info Desk request from the same sender' })), why: 'a Portal / Info Desk request from the same sender exists', checked };
  // the same sender sent the card number or documents in another email
  const withDocs = same.filter((x: any) => x.docs > 0 || x.member);
  const members = new Set(same.map((x: any) => x.member).filter(Boolean));
  const personal = free && members.size <= 1;
  checked.push(`${withDocs.length} of them with documents or a card number`, personal ? 'personal address (one member)' : free ? `this address wrote for ${members.size} members` : 'company address (may write for several members)');
  if (withDocs.length) {
    const targets = [...new Map(withDocs.map((x: any) => { const f = fin(x); return [f ? f.no : x.no + '?', { x, f }]; })).values()];
    if (targets.length === 1) {
      const { x, f } = targets[0];
      const why = `the same sender (${addr}) sent ${x.docs ? x.docs + ' document(s)' : 'the member card number'} in ${x.no}${f && f.no !== x.no ? ' (now ' + f.no + ')' : ''}, ${hrs(gap(x))} ${Date.parse(x.created) < Date.parse(cand.created) ? 'before' : 'after'} this email`;
      const notSure = !f ? 'that ticket could not be read' : !personal ? (free ? 'this address wrote for several members' : 'a company address – it may write for several members') : !isOpen(f) ? 'that ticket is already ' + f.status : gap(x) > mergeMs ? 'more than ' + (o.mergeMaxH || 24) + ' h apart' : (f.portal || f.mcc || f.source !== 'email') ? 'that ticket is a Portal / Info Desk request' : '';
      if (!notSure) return { action: 'merge', into: f.no, why, checked };
      return { action: 'possible', with: [{ no: f ? f.no : x.no, why: why + ' – not merged: ' + notSure }], why: 'not certain: ' + notSure, checked };
    }
    return { action: 'possible', with: targets.map(({ x, f }) => ({ no: f ? f.no : x.no, why: `same sender, ${x.docs ? 'documents' : 'card number'} in ${x.no}` })), why: 'more than one other request from this sender – the team chooses', checked };
  }
  // one request per sender: already asked (or suggested) in another ticket, or an earlier email without documents is still open
  const asked = same.filter((x: any) => ['sent', 'suggest'].includes(x.docreq));
  if (asked.length) return { action: 'possible', with: asked.map((x: any) => ({ no: x.no, why: 'documents already ' + (x.docreq === 'sent' ? 'requested' : 'suggested') + ' there' })), why: 'documents were already requested from this sender', checked };
  const earlier = same.filter((x: any) => isOpen(x) && !x.mergedInto && Date.parse(x.created) < Date.parse(cand.created));
  if (earlier.length) return { action: 'possible', with: earlier.map((x: any) => ({ no: x.no, why: 'the same sender wrote earlier without documents' })), why: 'an earlier email from this sender is still open – one request covers both', checked };
  // similar sender (same name or same company domain) with another address: never merged, shown for the team
  const similar = rel.filter((x: any) => !x.addrs.includes(addr) && ((nm.length >= 4 && x.names.includes(nm)) || (!free && dom && x.addrs.some((a: string) => a.endsWith('@' + dom)))));
  checked.push(`${similar.length} ticket(s) from a similar sender (same name or company domain, other address)`);
  if (similar.length) return { action: 'possible', with: similar.slice(0, 5).map((x: any) => ({ no: x.mergedInto || x.no, why: x.names.includes(nm) ? 'same sender name, different address' : 'same company domain, different address' })), why: 'a similar sender with a different address – the team checks', checked };
  return { action: 'request', why: 'no related email, Portal or Info Desk request found after ' + grace + ' min', checked };
}
async function docreqCfg() {
  const v = await getState('docreq'); const c = { ...DOCREQ_DEFAULT, ...v };
  if (!v.since) { c.since = new Date().toISOString(); await setState('docreq', c); }   // only tickets created from now on
  return c as any;
}
async function ticketEvents(nos: string[]) {
  if (!nos.length) return new Map<string, any[]>();
  const { data } = await db.from('events').select('id,ts,type,t,d').in('t', nos).in('type', ['ticket.create', 'msg.in', 'msg.out', 'portal.queued', 'update', 'merge', 'portal.link', 'docreq']).order('ts').limit(3000);
  const skip = await splitSkip(nos), m = new Map<string, any[]>(); for (const e of (data || []) as any[]) { if (skip.has(e.id)) continue; if (!m.has(e.t)) m.set(e.t, []); m.get(e.t)!.push(e); } return m;
}
async function docreqBriefs(cand: any, cfg: any) {
  const from = new Date(Date.parse(cand.created) - (+cfg.windowH || 72) * 3600000).toISOString();
  const addr = cand.email, dom = addr.split('@')[1] || '';
  const { data: rel } = await db.rpc('docreq_related', { p_addr: addr, p_dom: FREE_MAIL.test(dom) ? '' : dom, p_name: docreqName(cand.name).length >= 4 ? docreqName(cand.name) : '', p_from: from, p_mobile: cand.mobile || '' });
  let nos = [...new Set(((rel || []) as any[]).map((r) => r.t).filter((t) => t && t !== cand.no))].slice(0, 25);
  let ev = await ticketEvents(nos); let briefs = nos.map((n) => ticketBrief(n, ev.get(n) || []));
  const more = [...new Set(briefs.map((b) => b.mergedInto).filter((n) => n && !nos.includes(n) && n !== cand.no))];   // merge targets
  if (more.length) { ev = await ticketEvents(more); briefs = briefs.concat(more.map((n) => ticketBrief(n, ev.get(n) || []))); }
  return briefs;
}
function docreqHtml(cfg: any, b: any) {
  const esc = (s: string) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fill = (h: string) => String(h || '').replace(/\{\{\s*ticket\.no\s*\}\}/g, b.no).replace(/\{\{\s*ticket\.subject\s*\}\}/g, esc(b.subject));
  return fill(cfg.html) + fill(cfg.sig || '');
}
async function docreqEv(no: string, stage: string, r: any, extra: Record<string, unknown> = {}) {
  await insertEv('Automation', 'docreq', no, { stage, why: r.why || '', checked: r.checked || [], ...(r.with ? { with: r.with } : {}), ...extra });
  await log({ direction: 'system', action: 'docreq_' + stage, ticket: no, ok: true, detail: { why: r.why || '', checked: r.checked || [], ...(r.with ? { with: r.with } : {}), ...extra } });
}
// the request itself: Reply All to the email in the same thread (Outlook PC, confirmed from Sent Items). The outbox id is fixed
// per ticket, so a second try (restart, two sweeps) can never queue it twice.
async function docreqSend(c: Cfg, cfg: any, b: any, by: string) {
  const outId = 'out_docreq_' + b.no.replace(/\W/g, '');
  const subject = (/^(re|رد)\s*:/i.test(b.subject) ? b.subject : 'RE: ' + b.subject) + (b.subject.includes(b.no) ? '' : ` [${b.no}]`);
  const html = docreqHtml(cfg, b);
  const { error } = await db.from('outbox').insert({ id: outId, ticket: b.no, status: 'queued', job: { outId, ticket: b.no, to: b.email, cc: '', replyAll: true, proposed: { to: b.email, cc: '' }, removed: [], subject, html, replyToMid: b.mid || '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: by, queuedAt: nowIso(), docreq: true } });
  if (error && !/duplicate key|already exists/i.test(error.message)) throw new Error('outbox: ' + error.message);
  // queued earlier but the ticket was not updated (connection lost / restart in between): only the ticket is completed now
  const { count: shown } = await db.from('events').select('id', { count: 'exact', head: true }).eq('t', b.no).eq('type', 'msg.out').eq('d->>outId', outId);
  if (shown) return { outId, already: true };
  await insertEv(by, 'msg.out', b.no, { outId, to: b.email, cc: '', subject, html, atts: [], auto: true, docreq: true });
  await insertEv(by, 'update', b.no, { status: 'Pending', pendingReason: 'Missing documents', tags: [...new Set([...(b.tags || []), DOCREQ_TAG])] });
  await insertEv(by, 'note', b.no, { auto: true, html: `<b>Documents requested automatically</b> (${nowIso().slice(0, 16).replace('T', ' ')} UTC): the member card number and the medical attachments (prescription / medical report with the member name). Reply All to ${b.email.replace(/</g, '&lt;')}, in Arabic and English. The ticket waits as Pending – Missing documents; the client's answer joins this ticket and nothing more is sent automatically.` });
  return { outId, already: !!error };
}
async function docRequestJobs(c: Cfg, now: number) {
  const cfg = await docreqCfg(); if (cfg.mode === 'off') return 0;
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'lock:docreq', p_secs: 50 }); if (!go) return 0;
  const since = new Date(Math.max(Date.parse(cfg.since), now - 3 * DAY)).toISOString();
  // (24b) 40 tickets a run, but never spent on tickets already decided or on a suggestion older than 24 h; tickets not looked at yet come first
  const all = await allPages(() => db.from('events').select('id,t,ts').eq('type', 'ticket.create').eq('d->intake->>empty', 'true').gte('ts', since).order('ts').order('id'));
  const stage = new Map<string, string>(); for (const e of await allPages(() => db.from('events').select('id,t,ts,d').eq('type', 'docreq').gte('ts', since).order('ts').order('id'))) stage.set(e.t, e.d?.stage || '');
  const cands = [...all.filter((x) => !stage.get(x.t)), ...all.filter((x) => stage.get(x.t) === 'suggest' && now - Date.parse(x.ts) <= DAY)].slice(0, 40);
  let done = 0;
  for (const row of cands) {
    const no = row.t; const evs = (await ticketEvents([no])).get(no) || []; const cand = ticketBrief(no, evs);
    if (['merged', 'possible', 'skipped', 'sent', 'dismissed'].includes(cand.docreq)) continue;   // decided
    const out0 = evs.find((e) => e.type === 'msg.out' && e.d?.docreq);   // sent, but the run stopped before it was recorded
    if (out0) { await docreqEv(no, 'sent', { why: 'request already queued – recorded after a restart', checked: [] }, { outId: out0.d.outId || '', mode: 'auto' }); done++; continue; }
    if (!cand.created || Date.parse(cand.created) < Date.parse(cfg.since) - 3600000) continue;    // an email from before the switch-on (late import)
    if (cand.docreq === 'suggest' && now - Date.parse(cand.created) > DAY) continue;              // a suggestion is re-checked for 24 h
    const r: any = docreqDecide(cand, await docreqBriefs(cand, cfg), { ...cfg, now });
    if (r.action === 'wait') continue;
    if (r.action === 'skip') { if (cand.docreq === 'suggest' || now - Date.parse(cand.created) < 2 * DAY) await docreqEv(no, 'skipped', r); done++; continue; }
    if (r.action === 'merge') {
      await insertEv('Automation', 'merge', no, { into: r.into, auto: true, why: r.why });
      await insertEv('Automation', 'note', r.into, { auto: true, html: `<b>${no} was merged into this ticket automatically</b>: ${String(r.why).replace(/</g, '&lt;')}. Its email shows here with its original date; nothing was deleted and no "missing documents" email was sent.` });
      await docreqEv(no, 'merged', r, { into: r.into }); done++; continue;
    }
    if (r.action === 'possible') { await docreqEv(no, 'possible', r); done++; continue; }
    // request
    if (cand.docreq === 'suggest') continue;   // already suggested – the team sends it (or it is re-checked above)
    let hold = '';
    if (cfg.mode !== 'auto') hold = 'suggest-only mode';
    else if (!cfg.html) hold = 'the texts are not saved yet (Admin › Missing-documents request › Save)';
    else if (!cand.email || /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster)@/i.test(cand.email) || /@sarwa\.(life|insurance)$/i.test(cand.email)) hold = 'no client address to answer';
    else {
      const { count } = await db.from('outbox').select('id', { count: 'exact', head: true }).like('id', 'out_docreq_%').gte('created_at', new Date(now - DAY).toISOString());
      if ((count || 0) >= (+cfg.dailyLimit || 10)) hold = `the daily limit of ${cfg.dailyLimit} automatic requests was reached`;
    }
    if (!hold) {
      const { data: ty } = await db.from('ticket_typing').select('who,at').eq('ticket', no).gte('at', new Date(now - 5 * 60000).toISOString()).maybeSingle();
      if (ty) continue;   // someone is writing in this ticket: wait (their reply ends it)
      // last look right before sending (another device may have acted since the decision)
      const again = ticketBrief(no, (await ticketEvents([no])).get(no) || []); const b2 = docreqBlock(again);
      if (b2) { await docreqEv(no, 'skipped', { why: b2, checked: r.checked }); done++; continue; }
      const s = await docreqSend(c, cfg, again, 'Automation');   // fixed outbox id: never queued twice, even after a restart
      await docreqEv(no, 'sent', r, { outId: s.outId, mode: 'auto' }); done++; continue;
    }
    await docreqEv(no, 'suggest', r, { hold }); done++;
  }
  return done;
}

// ---------- closing (29 Nov 2026): Answered tickets close by themselves after 3 working days without a client reply ----------
// Only tickets answered after the switch-on (state close_rules.since) – older tickets are never touched.
const AUTO_CLOSE_DAYS = 3;
async function autoCloseAnswered(now: number) {
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'auto_close_answered', p_secs: 1800 }); if (!go) return 0;
  let cr = await getState('close_rules'); if (!cr.since) { cr = { since: new Date(now).toISOString(), days: AUTO_CLOSE_DAYS }; await setState('close_rules', cr); return 0; }
  const { data: due, error } = await db.rpc('answered_due', { p_since: cr.since, p_days: +cr.days || AUTO_CLOSE_DAYS }); if (error) throw new Error('answered_due: ' + error.message);
  let n = 0;
  for (const r of (due || []) as any[]) {
    if ((await ticketStatusOf(r.ticket)) !== 'Resolved') continue;   // last look
    // 18 Dec 2026 (CHR-002215): a ticket whose SMO case is still open is not closed – SMO's answer still has to come back to it
    { const { data: oc } = await db.from('smo_cases').select('id').is('joined_into', null).neq('status', 'Closed').or(`ticket.eq.${r.ticket},linked_tickets.cs.{${r.ticket}}`).limit(1); if (oc && oc.length) continue; }
    await insertEv('Auto-close', 'update', r.ticket, { status: 'Closed', _autoClosed: nowIso(), _closeReason: `Answered – no client reply for ${+cr.days || AUTO_CLOSE_DAYS} working days`, _closedBy: 'Auto-close' });
    n++;
  }
  if (n) await log({ direction: 'system', action: 'auto_close_answered', ok: true, detail: { closed: n } });
  return n;
}

// ---------- SMO (HealPath) cases – the register, filled from the emails (30 Nov 2026) ----------
// Each SMO case is REBUILT from its ticket's events (and the tickets merged into it) every time something new arrives, so a
// restart or a second run gives the same result (no duplicates, nothing lost). Only the automatic fields are written; what a
// person entered (diagnosis, reason, outcome, amounts, notes, confirmations) is never overwritten.
//   Sent to SMO → Waiting for SMO (appointment / not reachable / needs info) → SMO replied (report) → Decision recorded (our
//   Approved / Partial / Pending / Rejected after the report) → Closed (the reply to the client was sent). A closed case comes
//   back only for real new content: a new SMO email, or a client email. Our own sent copies and automatic mail never reopen it.
const SMO_DOMAIN = 'healpath.care';
const SMO_REMIND_DAYS = 7;   // no SMO email for 7 days (or 3 days after the appointment without a report) → "reminder needed"
const isSmo = (s: unknown) => String(s || '').toLowerCase().includes('@' + SMO_DOMAIN);
// HealPath's own sentences (pure – tested): report > needs info > not reachable > appointment > other update
function smoParse(text: string, emailDate?: string) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const own = t.split(/\b(From|De|Von|من)\s*:|-----Original Message|_{10,}|On .{4,120} wrote:/i)[0] || t;
  let kind = 'update';
  // HealPath's automatic "we received your request" reply lists its SLA ("Final Report: Within 72 working hours") – it is
  // NOT the report and NOT news about the case (1 Dec 2026)
  if (/automated response confirming|this is an automat(ed|ic) (response|reply)|successfully received your request/i.test(own)) return { kind: 'ack', appointment: '' };
  if (/\battended\b|final report|medical report is attached|report (is )?attached|attached (the )?(final )?report|التقرير/i.test(own)) kind = 'report';
  else if (/further clarification|provide (us with )?(more|further|additional) (information|details|clarification)|kindly (provide|send) .{0,40}(report|investigation|lab)/i.test(own)) kind = 'needs_info';
  else if (/contacted multiple times|no response|did not (respond|answer|attend|show)|not (reachable|responding|available)|unreachable|could not be reached|refused/i.test(own)) kind = 'not_reachable';
  else if (/appointment (has been |was )?(successfully )?(scheduled|booked|arranged)|scheduled (for|on)\b|appointment .{0,30}\b(on|for)\b/i.test(own)) kind = 'appointment';
  let appointment = '';
  const M: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const y0 = (Date.parse(emailDate || '') ? new Date(emailDate as string) : new Date()).getUTCFullYear();
  const m1 = own.match(/\b(?:on|for)\s+(?:\w+day,?\s+)?(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i);
  const m2 = own.match(/\b(?:on|for)\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (m1) {   // no year written: the next such date after the email (an email of late November about "January 3" = next year)
    let y = +(m1[3] || y0); const mm = String(M[m1[1].slice(0, 3).toLowerCase()]).padStart(2, '0'), dd = m1[2].padStart(2, '0');
    if (!m1[3] && Date.parse(emailDate || '') && Date.parse(`${y}-${mm}-${dd}T00:00:00Z`) < Date.parse(emailDate as string) - 60 * 864e5) y++;
    appointment = `${y}-${mm}-${dd}`;
  }
  else if (m2) appointment = `${m2[3]}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
  return { kind, appointment: kind === 'report' ? '' : appointment };
}
// HealPath names its report "<card>_<Name>_SMO_report.jpeg" (Aug–Nov 2026) – the surest sign of the report
const smoReportFile = (a: any) => /smo[ _-]*report|medical[ _-]*report|final[ _-]*report/i.test(String((a && a.name) || ''));
// an attachment that is SMO's signature banner / a logo (never a document)
function smoBanner(a: any, banners: Set<number>) {
  if (!a || a.hidden || a.cls === 'ignore') return true;
  if (smoReportFile(a)) return false;   // "<card>_<Name>_SMO_report" is never a banner, whatever its size
  const img = /^image\//.test(String(a.mime || '')) || /\.(png|jpe?g|gif)$/i.test(String(a.name || ''));
  return img && (banners.has(+a.size) || (/^(\d{1,2}|image\d{3})\.png$/i.test(String(a.name || '')) && +a.size < 300000) || +a.size < 15000);
}
// the case built from the events (pure – tested). evs: every event of the ticket (+ merged ones), any order.
function smoCaseFromEvents(evs: any[], banners: Set<number>) {
  const E = [...evs].sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.id || '').localeCompare(String(b.id || '')));
  const sentOk = new Set(E.filter((e) => e.type === 'out.status' && e.d?.status === 'sent').map((e) => e.d.outId));
  const c: any = { status: 'Draft', sub_status: '', sent_at: null, replied_at: null, last_smo_at: null, appointment_at: null, booking_confirmed_at: null, seen_at: null, acked_at: null, subject: null, handler: null, attachments: [], our_decision: '', our_decision_at: null, our_decision_by: null, client_replied_at: null, reopened_at: null, reopen_why: null, smo_emails: 0 };
  const att = (e: any, dir: string) => { for (const a of (e.d?.atts || [])) { if (dir === 'from SMO' && smoBanner(a, banners)) continue; if (dir !== 'from SMO' && (a.hidden || a.cls === 'ignore' || +a.size < 15000)) continue;
    const kind = dir === 'from SMO' ? (/invoice/i.test(a.name) ? 'invoice' : 'report') : 'sent'; if (!c.attachments.some((x: any) => x.path && x.path === a.path)) c.attachments.push({ name: a.name, size: +a.size || 0, at: e.d?.date || e.ts, dir, kind, path: a.path || '' }); } };
  const reopen = (at: string, why: string, to: string) => { if (c.status === 'Closed') { c.reopened_at = at; c.reopen_why = why; c.status = to; } };
  for (const e of E) {
    const d = e.d || {}; const at = d.date || e.ts;
    const toSmo = (e.type === 'msg.out' && isSmo([d.to, d.cc].join(' '))) || (e.type === 'msg.in' && !isSmo(d.fromEmail) && isSmo([d.to, d.cc].join(' ')));
    const fromSmo = e.type === 'msg.in' && isSmo(d.fromEmail) && !d.automated;
    if (toSmo) {   // we (helpdesk, Outlook, or a colleague with SMO in To / Cc) wrote to SMO
      if (!c.sent_at) { c.sent_at = at; c.subject = d.subject || null; c.handler = e.type === 'msg.in' ? (d.fromName || d.fromEmail || null) : (d.outlook ? d.sender || null : e.actor || null); }
      if (c.status === 'Draft') c.status = 'Sent to SMO';
      att(e, 'to SMO');
    } else if (fromSmo && smoParse(d.text || '', at).kind === 'ack' && !(d.atts || []).some((a: any) => smoReportFile(a))) {
      if (!c.subject) c.subject = d.subject || null; c.acked_at = c.acked_at || at;   // their automatic "received" reply: nothing changes
    } else if (fromSmo) {
      c.smo_emails++; c.last_smo_at = at; if (!c.subject) c.subject = d.subject || null;
      const p = smoParse(d.text || '', at); const files = (d.atts || []).filter((a: any) => !smoBanner(a, banners));
      const report = p.kind === 'report' || files.some((a: any) => smoReportFile(a) || (!/invoice/i.test(a.name) && +a.size > 100000 && /pdf|image/.test(String(a.mime || a.name))));
      att(e, 'from SMO');
      if (p.kind === 'appointment' && !c.booking_confirmed_at) c.booking_confirmed_at = String(at).slice(0, 10);   // the booking is confirmed
      if (report && !c.seen_at) c.seen_at = c.appointment_at && c.appointment_at <= String(at).slice(0, 10) ? c.appointment_at : String(at).slice(0, 10);   // a report = the member was seen
      if (report) { reopen(at, 'new SMO report', 'SMO replied'); if (!c.replied_at || ['Sent to SMO', 'Waiting for SMO', 'Draft'].includes(c.status)) c.replied_at = at; if (['Draft', 'Sent to SMO', 'Waiting for SMO'].includes(c.status)) c.status = 'SMO replied'; c.sub_status = 'report'; }
      else { reopen(at, 'new SMO email', 'Waiting for SMO'); if (['Draft', 'Sent to SMO', 'Waiting for SMO'].includes(c.status)) { c.status = 'Waiting for SMO'; c.sub_status = p.kind; if (p.appointment) c.appointment_at = p.appointment; } }
    } else if (e.type === 'update' && d.decision && c.replied_at && e.ts >= c.replied_at) {   // OUR decision after the SMO report
      c.our_decision = d.decision; c.our_decision_at = e.ts; c.our_decision_by = d._decisionBy || e.actor || null;
      if (['SMO replied', 'Decision recorded'].includes(c.status)) c.status = 'Decision recorded';
    } else if (c.status === 'Decision recorded' && c.our_decision_at && e.ts >= c.our_decision_at && (
      (e.type === 'msg.out' && !d.auto && !isSmo([d.to, d.cc].join(' ')) && (d.outlook || sentOk.has(d.outId))) || (e.type === 'portal.status' && d.status === 'sent'))) {
      c.client_replied_at = d.sentAt || at; c.status = 'Closed';   // the client has our answer
    } else if (e.type === 'msg.in' && c.status === 'Closed' && !isSmo(d.fromEmail) && !d.automated && !d.noReopen && !d.mcc && !/@sarwa\.(life|insurance)$/i.test(String(d.fromEmail || ''))) {
      reopen(at, 'client replied', 'Decision recorded');   // the client wrote again after our answer: it needs an answer again
    }
  }
  return c;
}
// due a reminder to SMO? (pure – tested) – a suggestion only, the team sends it
function smoReminderDue(c: any, now: number) {
  if (!c || !['Sent to SMO', 'Waiting for SMO'].includes(c.status)) return '';
  const last = Date.parse(c.last_smo_at || c.sent_at || '') || 0; if (!last) return '';
  if (c.appointment_at && now - Date.parse(c.appointment_at + 'T23:59:59Z') > 3 * DAY && !c.replied_at) return 'appointment ' + c.appointment_at + ' passed 3+ days ago – no report';
  if (now - last > SMO_REMIND_DAYS * DAY) return 'no SMO email for ' + Math.floor((now - last) / DAY) + ' days';
  return '';
}
async function ticketMember(no: string) {
  const { data } = await db.from('events').select('id,type,pc,d').eq('t', no).in('type', ['ticket.create', 'update', 'validation']).order('ts'), skip = await splitSkip([no]);
  const m: any = { member: '', member_name: '', mobile: '', holder: '', contract: '', condition: '', request: '' };
  for (const e of (data || []) as any[]) { if (skip.has(e.id)) continue; const d = e.d || {};
    if (e.type === 'update' && e.pc === 'split' && 'memberName' in d) { m.member = ''; m.member_name = ''; m.mobile = ''; continue; }   // a split emptied the card of the other person
    if ('member' in d && e.type !== 'validation') m.member = d.member || ''; if (d.memberName) m.member_name = d.memberName; if (d.mobile) m.mobile = d.mobile; if (e.type === 'validation') { if (d.holder) m.holder = d.holder; if (d.contract) m.contract = d.contract; if (d.diagnosis) m.condition = d.diagnosis; const it = (d.result || []).map((x: any) => x.name).filter(Boolean); if (it.length) m.request = it.slice(0, 12).join(', '); } }
  return m;
}
// a ticket made by the history import (Outlook "Done" / handled before the helpdesk)
async function ticketHistorical(no: string) {
  const { data } = await db.from('events').select('d').eq('t', no).eq('type', 'ticket.create').limit(1);
  return !!(data && (data as any[])[0] && (data as any[])[0].d && (data as any[])[0].d.historical);
}
// rebuild the case of one ticket (final ticket after merges) – idempotent
// 1 Dec 2026: a separate email about the same case (another ticket, same card number, within 60 days) joins that case
// (linked_tickets) instead of opening a second one; the case is rebuilt from all its tickets.
const SMO_SAME_CASE_DAYS = 60;
async function smoRebuild(no0: string, banners: Set<number>, opts: { dryRun?: boolean; depth?: number } = {}): Promise<any> {
  const no = await finalTicket(no0);
  if ((opts.depth || 0) < 2) {   // this ticket is a linked one: rebuild the case it belongs to
    const { data: host } = await db.from('smo_cases').select('ticket').is('joined_into', null).contains('linked_tickets', [no]).limit(1);
    // 18 Dec 2026 (CHR-002215): a case whose own ticket was merged INTO this one is this ticket's case – no hop back (that hop made a 2nd case)
    const h = host && (host as any[])[0]; if (h && h.ticket && h.ticket !== no && (await finalTicket(h.ticket)) !== no) return smoRebuild(h.ticket, banners, { ...opts, depth: (opts.depth || 0) + 1 });
  }
  const { data: cur0 } = await db.from('smo_cases').select('linked_tickets').is('joined_into', null).eq('ticket', no).maybeSingle();
  const linked = ((cur0 && (cur0 as any).linked_tickets) || []) as string[];
  const { data: mg } = await db.from('events').select('t').eq('type', 'merge').in('d->>into', [no, ...linked]).limit(40);
  const nos = [...new Set([no, ...linked, ...((mg || []) as any[]).map((r) => r.t)])];
  const { data: evs } = await db.from('events').select('id,ts,type,t,actor,d').in('t', nos).in('type', ['msg.in', 'msg.out', 'out.status', 'update', 'portal.status']).order('ts').limit(4000);
  const skip = await splitSkip(nos), c = smoCaseFromEvents(((evs || []) as any[]).filter((e) => !skip.has(e.id)), banners);
  // a ticket holding only HealPath's automatic "received" reply may JOIN the member's case (below) – it never opens one
  if (!c.sent_at && !c.smo_emails && !c.acked_at) return { no, skip: 'no SMO email' };
  let { data: cur } = await db.from('smo_cases').select('*').is('joined_into', null).eq('ticket', no).maybeSingle();
  // 18 Dec 2026 (CHR-002215): no case on this ticket, but one on a ticket merged into it → that case moves here (one case, never two)
  let movedFrom = '';
  if (!cur && nos.length > 1) {
    const { data: kids } = await db.from('smo_cases').select('*').is('joined_into', null).in('ticket', nos.filter((x) => x !== no)).order('created_at').limit(1);
    if (kids && (kids as any[])[0]) { cur = (kids as any[])[0]; movedFrom = String(cur.ticket); }
  }
  const m = await ticketMember(no);
  if (!cur && (opts.depth || 0) < 2) {   // no case on this ticket yet: the same member's case on another ticket?
    const card = /^\d{6,10}$/.test(String(m.member || '')) ? String(m.member) : (String(c.subject || '').match(/(?<!\d)\d{8}(?!\d)/) || [''])[0];
    if (card) {
      const since = new Date((Date.parse(c.sent_at || c.last_smo_at || '') || Date.now()) - SMO_SAME_CASE_DAYS * DAY).toISOString();
      const { data: same } = await db.from('smo_cases').select('id,ticket,linked_tickets').is('joined_into', null).eq('member', card).not('ticket', 'is', null).neq('ticket', no).gte('created_at', since).order('created_at', { ascending: false }).limit(1);
      const s = same && (same as any[])[0];
      if (s) {
        if (opts.dryRun) return { no, linkTo: s.ticket, status: c.status, isNew: false, sent: c.sent_at, replied: c.replied_at, files: c.attachments.length, decision: c.our_decision };
        const { error } = await db.from('smo_cases').update({ linked_tickets: [...new Set([...(s.linked_tickets || []), no])], updated_by: 'SMO sync' }).eq('id', s.id);
        if (error) throw new Error('smo link ' + no + ': ' + error.message);
        await insertEv('SMO sync', 'note', no, { auto: true, html: `<b>SMO:</b> this email belongs to the SMO case of <b>${s.ticket}</b> (same card number) – the case there now includes it.` });
        await insertEv('SMO sync', 'note', s.ticket, { auto: true, html: `<b>SMO:</b> a separate email about this case arrived in <b>${no}</b> – added to this case.` });
        return smoRebuild(s.ticket, banners, { ...opts, depth: (opts.depth || 0) + 1 });
      }
    }
  }
  if (!c.sent_at && !c.smo_emails) return { no, skip: 'only the automatic reply of SMO' };
  // 1 Dec 2026: the same case from the old register (imported row, no ticket, same card, within 60 days) becomes THIS case –
  // one row with the register's own values (doctor, SMO decision, member status, notes…) and the facts from the emails
  let adopt = false;
  if (!cur) {
    const card = /^\d{6,10}$/.test(String(m.member || '')) ? String(m.member) : (String(c.subject || '').match(/(?<!\d)\d{8}(?!\d)/) || [''])[0];
    if (card) {
      const base = Date.parse(c.sent_at || c.last_smo_at || '') || Date.now();
      const { data: regs } = await db.from('smo_cases').select('*').is('joined_into', null).is('ticket', null).eq('member', card).limit(20);
      const near = ((regs || []) as any[]).map((r) => [r, Math.abs((Date.parse(r.sent_at || r.created_at) || 0) - base)] as [any, number]).filter(([, d]) => d <= SMO_SAME_CASE_DAYS * DAY).sort((a, b) => a[1] - b[1]);
      if (near.length) { cur = near[0][0]; adopt = true; }
    }
  }
  // a case handled in Outlook before the helpdesk (history import): never "needs attention" – the register's status, else Closed
  if (await ticketHistorical(no) && c.status !== 'Closed') { c.status = adopt && cur.status ? cur.status : 'Closed'; c.reopened_at = null; c.reopen_why = null; }
  // a case an Admin closed by hand stays closed until real new content after that moment
  if (cur?.manual_close_at && !(c.reopened_at && c.reopened_at > cur.manual_close_at) && !((c.last_smo_at || '') > cur.manual_close_at)) c.status = 'Closed';
  const auto: Record<string, unknown> = { status: c.status, sub_status: c.sub_status, sent_at: c.sent_at, replied_at: c.replied_at, last_smo_at: c.last_smo_at, appointment_at: c.appointment_at, attachments: c.attachments,
    our_decision: c.our_decision, our_decision_at: c.our_decision_at, our_decision_by: c.our_decision_by, client_replied_at: c.client_replied_at, reopened_at: c.reopened_at, reopen_why: c.reopen_why, updated_by: 'SMO sync' };
  const keepIfSet = (k: string, v: unknown) => { if (v != null && v !== '' && (!cur || cur[k] == null || cur[k] === '')) auto[k] = v; };
  keepIfSet('subject', c.subject); keepIfSet('handler', c.handler); keepIfSet('provider', 'HealPath');
  for (const k of ['member', 'member_name', 'mobile', 'holder', 'contract', 'condition', 'request']) keepIfSet(k, (m as any)[k]);
  if (!(m as any).member) keepIfSet('member', (String(c.subject || '').match(/(?<!\d)\d{8}(?!\d)/) || [''])[0]);   // the card in the subject: "( 11223344)"
  keepIfSet('booking_confirmed_at', c.booking_confirmed_at); keepIfSet('seen_at', c.seen_at);   // a date typed by a person is kept
  if (movedFrom) { auto.ticket = no; auto.linked_tickets = [...new Set([...((cur.linked_tickets || []) as string[]), movedFrom])].filter((x) => x && x !== no); }
  if (adopt) {   // the register's reception / report dates stay; the row now belongs to this ticket
    for (const k of ['sent_at', 'replied_at']) if (cur[k]) delete auto[k];
    auto.ticket = no; auto.channel = 'Email';
  }
  const conf = { ...((cur && cur.field_conf) || {}) } as Record<string, string>;
  for (const k of ['sent_at', 'replied_at', 'subject', 'member', 'member_name', 'holder', 'contract', 'appointment_at']) if (auto[k] != null && !conf[k]) conf[k] = 'high';
  for (const k of ['condition', 'request', 'handler']) if (auto[k] != null && !conf[k]) conf[k] = 'review';
  auto.field_conf = conf;
  if (opts.dryRun) return { no, status: c.status, isNew: !cur, joinsRegisterRow: adopt, sent: c.sent_at, replied: c.replied_at, files: c.attachments.length, decision: c.our_decision };
  // the same content (JSON key order and date formats do not count) = nothing to write
  const norm = (v: any): any => v == null || v === '' ? null : Array.isArray(v) ? v.map(norm) : typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v) ? new Date(v.replace(' ', 'T').replace(/\+00$/, 'Z')).toISOString() : v;
  const same = cur && Object.entries(auto).every(([k, v]) => k === 'updated_by' || JSON.stringify(norm(cur[k])) === JSON.stringify(norm(v)));
  if (same) return { no, same: true };
  if (cur) { const { error } = await db.from('smo_cases').update(auto).eq('id', cur.id); if (error) throw new Error('smo update ' + no + ': ' + error.message);
    if (movedFrom) await insertEv('SMO sync', 'note', no, { auto: true, html: `<b>SMO case moved here</b> from <b>${movedFrom}</b> (merged into this ticket) – one case for the request.` }); }
  else { const { error } = await db.from('smo_cases').insert({ ticket: no, source: 'email', channel: /\bWGA-|nasco/i.test(String(c.subject || '')) ? 'Client (NASCO)' : 'Email', ...auto }); if (error && !/duplicate key/i.test(error.message)) throw new Error('smo insert ' + no + ': ' + error.message);
    if (!error) await insertEv('SMO sync', 'note', no, { auto: true, html: `<b>SMO case opened</b> from the SMO emails in this ticket (${String(c.status).replace(/</g, '&lt;')}). The SMO panel on the right shows the case.` }); }
  if (cur && cur.status !== c.status) await insertEv('SMO sync', 'note', no, { auto: true, html: `<b>SMO case: ${String(cur.status)} → ${String(c.status)}</b>${c.reopened_at && c.reopened_at !== cur.reopened_at ? ' (reopened: ' + String(c.reopen_why || '') + ')' : ''}` });
  return { no, status: c.status, isNew: !cur };
}
async function smoBanners() { const { data } = await db.rpc('smo_banner_sizes'); return new Set<number>(((data || []) as any[]).map((r) => +r.size)); }
// every 2 minutes: the tickets touched since the last run (SMO emails, or anything on a ticket that has an open SMO case)
async function smoSync() {
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'smo_sync', p_secs: 110 }); if (!go) return 0;
  const st = await getState('smo_sync');
  const { data: mx } = await db.from('events').select('seq').order('seq', { ascending: false }).limit(1); const top = (mx && mx[0]?.seq) || 0;
  if (!st.seq) { await setState('smo_sync', { seq: top, since: nowIso() }); return 0; }
  const { data: evs } = await db.from('events').select('seq,t,type,d').gt('seq', st.seq).lte('seq', top).in('type', ['msg.in', 'msg.out', 'out.status', 'update', 'portal.status', 'merge']).order('seq').limit(1000);
  const list = (evs || []) as any[]; if (!list.length) { await setState('smo_sync', { ...st, seq: top, at: nowIso() }); return 0; }
  const { data: open } = await db.from('smo_cases').select('ticket,linked_tickets').is('joined_into', null).neq('status', 'Closed').not('ticket', 'is', null).limit(2000);
  const openSet = new Set(((open || []) as any[]).flatMap((r) => [r.ticket, ...(r.linked_tickets || [])]));
  const { data: closed } = await db.from('smo_cases').select('ticket').is('joined_into', null).eq('status', 'Closed').not('ticket', 'is', null).limit(5000);
  const closedSet = new Set(((closed || []) as any[]).map((r) => r.ticket));
  const touched = new Set<string>();
  for (const e of list) { if (!e.t) continue; const d = e.d || {};
    if (['msg.in', 'msg.out'].includes(e.type) && (isSmo(d.fromEmail) || isSmo([d.to, d.cc].join(' ')))) touched.add(e.t);
    else if (openSet.has(e.t) || (closedSet.has(e.t) && e.type === 'msg.in')) touched.add(e.t); }
  const banners = touched.size ? await smoBanners() : new Set<number>(); let n = 0;
  for (const t of touched) { const r: any = await smoRebuild(t, banners); if (!r.skip && !r.same) n++; }
  const last = list.length === 1000 ? list[999].seq : top;
  await setState('smo_sync', { ...st, seq: last, at: nowIso(), updated: n });
  if (n) await log({ direction: 'system', action: 'smo_sync', ok: true, detail: { updated: n } });
  return n;
}
// SMO + cost avoided: the dashboard and the monthly report use the same numbers
// the register in the SAME shape as the old "SMO Work Sheet" (its 15 columns first), then what the system adds
const SMO_COLS: [string, string][] = [['sent_at', 'Reception Date'], ['subject', 'Subject mail'], ['member', 'ID Number'], ['mobile', 'Tel'], ['condition', 'Condition'], ['reason', 'Reason of SMO'], ['provider', 'Provider referral'], ['doctor', 'Doctor Name'], ['specialty', 'Doctor specialty'], ['stage', 'Request Status'], ['member_status', 'Member status'], ['replied_at', 'Report Date'], ['outcome', 'SMO decision'], ['handler', 'Assessor'], ['notes', 'Notes'],
  ['ticket', 'Ticket'], ['linked', 'Linked tickets'], ['channel', 'Channel'], ['status', 'System status'], ['urgent', 'Urgent'], ['member_name', 'Member name'], ['holder', 'Policy holder'], ['request', 'Requested medicines / service'], ['booking_confirmed_at', 'Booking confirmed'], ['appointment_at', 'Appointment'], ['seen_at', 'Seen by doctor'], ['our_decision', 'Our decision'], ['our_decision_at', 'Our decision date'], ['client_replied_at', 'Client answered'], ['days', 'Days to report'], ['within_sla', 'Report within 7 days'], ['mismatch', 'SMO vs our decision'], ['reminder', 'Reminder due'], ['estimate_amount', 'Case estimate (EGP)'], ['approved_part', 'Approved part (EGP)'], ['avoided', 'Saving (EGP)'], ['fee_amount', 'SMO fee'], ['net', 'Net saving (after SMO fee)'], ['amount_requested', 'Monthly amount requested'], ['amount_approved', 'Monthly amount approved'], ['months', 'Months'], ['files_client', 'Client files'], ['files_smo', 'SMO files / report'], ['source', 'Source']];
// SMO says one thing, we decided the other (pure – tested): shown for a Supervisor / Admin to review
function smoMismatch(c: any) {
  const rec = String((c && c.smo_rec && c.smo_rec.recommendation) || ''), our = String((c && c.our_decision) || '');
  const smoNo = c.outcome === 'Rejected after SMO' || rec === 'not_justified', smoYes = c.outcome === 'Accepted after SMO' || rec === 'justified';
  if (smoNo && our === 'Approved') return 'SMO: not justified – we approved';
  if (smoYes && our === 'Rejected') return 'SMO: justified – we rejected';
  return '';
}
// the register's reasons written the same way (1 Dec 2026): "Unjustified Protocol" = "Unjustified protocol" (pure – tested)
const SMO_REASON_LIST = ['Unjustified protocol', 'Unjustified procedure', 'Suspected abuser', 'Uncovered procedure', 'Reimbursement (advanced protocol)', 'General consultation', 'Other'];
function smoCanonReason(r: any) { if (!r) return r; const t = r.trim().replace(/\s+/g, ' '); return SMO_REASON_LIST.find((x) => x.toLowerCase() === t.toLowerCase()) || t; }
// the 7 stages the team sees (pure – the same in the app): worked out from the status and the dates, nothing stored
function smoStage(c: any) {
  if (!c) return '';
  if (c.status === 'Closed') return 'Closed';
  if (c.status === 'Decision recorded') return 'Decision recorded';
  if (c.status === 'SMO replied' || c.replied_at) return 'Report received';
  if (c.seen_at) return 'Seen by doctor';
  if (c.booking_confirmed_at || c.sub_status === 'appointment' || c.appointment_at) return 'Booking confirmed';
  if (c.sent_at || ['Sent to SMO', 'Waiting for SMO'].includes(c.status)) return 'Sent to second party';
  return 'New';
}
// saving (1 Dec 2026, pure – the same in the app and in SQL smo_saving): with an estimate of the case –
//   our decision Rejected → the estimate · Partially approved → estimate − the approved part · else 0
//   (an imported row without our decision: the SMO outcome stands for it). Without an estimate: the older monthly rule below.
function smoAvoided(c: any) {
  const est = +c.estimate_amount || 0;
  if (est > 0) {
    const dec = c.our_decision || (c.outcome === 'Rejected after SMO' ? 'Rejected' : c.outcome === 'Accepted after SMO' ? 'Approved' : '');
    if (dec === 'Rejected') return est;
    if (dec === 'Partially approved' && c.approved_part != null && c.approved_part !== '') return Math.max(0, est - (+c.approved_part || 0));
    return 0;
  }
  // rejected after SMO: requested × months; accepted for less: the difference × months; else 0
  const req = +c.amount_requested || 0, ok = +c.amount_approved || 0, mo = Math.max(1, Math.min(12, +c.months || 1));
  if (c.outcome === 'Rejected after SMO') return req * mo;
  if (c.outcome === 'Accepted after SMO' && req > ok && ok > 0) return (req - ok) * mo;
  return 0;
}
async function smoReport(from: string, to: string) {
  const cases = await allPages(() => db.from('smo_cases').select('*').is('joined_into', null).gte('created_at', '2000-01-01').order('id'));   // (24b) read in pages: never cut at 1,000 rows
  const rows = cases.filter((c) => { const at = c.sent_at || c.created_at; return at >= from && at < to; }).map((c) => { const days = c.sent_at && c.replied_at ? Math.max(0, Math.round((Date.parse(c.replied_at) - Date.parse(c.sent_at)) / 864e5)) : ''; const av = Math.round(smoAvoided(c));
    const att = (c.attachments || []) as any[];
    return { ...c, history: undefined, days, within_sla: days === '' ? '' : days <= SMO_REMIND_DAYS ? 'yes' : 'no', mismatch: smoMismatch(c), reminder: smoReminderDue(c, Date.now()), avoided: av, net: av ? av - (+c.fee_amount || 0) : 0,
      stage: smoStage(c), linked: (c.linked_tickets || []).join(' '), urgent: c.urgent ? 'yes' : '', files_client: att.filter((a) => a.dir !== 'from SMO').map((a) => a.name).join(' | '), files_smo: att.filter((a) => a.dir === 'from SMO').map((a) => a.name).join(' | ') }; });
  const ca = await allPages(() => db.rpc('cost_avoided', { p_from: from, p_to: to }).order('ticket').order('code').order('item')).catch((e) => { throw new Error('cost_avoided: ' + errMsg(e)); });
  const decs = await allPages(() => db.from('events').select('id,t,ts,d').eq('type', 'update').not('d->>decision', 'is', null).gte('ts', from).lt('ts', to).order('ts').order('id'));
  const skip = await splitSkip(), last = new Map<string, any>(); for (const e of decs) { if (skip.has(e.id)) continue; const p = last.get(e.t); if (!p || e.ts > p.ts) last.set(e.t, e); }
  const decisions: Record<string, Record<string, number>> = {};
  for (const e of last.values()) { const at = Date.parse(e.ts), m = new Date(at + cairoOffsetMs(at)).toISOString().slice(0, 7), dd = String(e.d.decision); (decisions[m] = decisions[m] || {})[dd] = (decisions[m][dd] || 0) + 1; }
  return { smo: rows, costAvoided: ca, decisions };
}
async function monthlySmoReport(c: Cfg, now: number) {
  const cfg = await getState('smo_report'); if (!cfg.to) return;
  const cairoNow = new Date(now + cairoOffsetMs(now)), month = cairoNow.toISOString().slice(0, 7), day = +cairoNow.toISOString().slice(8, 10);
  if (cfg.lastMonth === month || day > 5 || cairoHour(now) < 7) return;
  const { data: go } = await db.rpc('portal_try_lock', { p_key: 'smo_report_send', p_secs: 3600 }); if (!go) return;
  const cy = cairoNow.getUTCFullYear(), cm = cairoNow.getUTCMonth(), from = cairoMonthStart(cy, cm - 1), to = cairoMonthStart(cy, cm), pm = new Date(Date.UTC(cy, cm - 1, 1)).toISOString().slice(0, 7);   // (24b) the month in Cairo time
  const R = await smoReport(from, to);
  const csv1 = '﻿' + [SMO_COLS.map((x) => x[1]).join(','), ...R.smo.map((r: any) => SMO_COLS.map(([k]) => csvCell(r[k])).join(','))].join('\r\n');
  const CA: [string, string][] = [['ticket', 'Ticket'], ['decided_at', 'Answered'], ['decision', 'Decision'], ['member', 'Member card'], ['holder', 'Policy holder'], ['item', 'Item'], ['code', 'Code'], ['final', 'Our validation'], ['months', 'Months'], ['monthly_cost', 'Usual monthly cost'], ['amount', 'Estimated cost avoided']];
  const csv2 = '﻿' + [CA.map((x) => x[1]).join(','), ...R.costAvoided.map((r: any) => CA.map(([k]) => csvCell(r[k])).join(','))].join('\r\n');
  const outId = 'out_portal_' + Date.now().toString(36) + rand(4); const paths: string[] = [], names = [`SMO-cases-${pm}.csv`, `Cost-avoided-${pm}.csv`];
  for (const [i, body] of [csv1, csv2].entries()) { const p = `hd/outbox/${outId}/${names[i]}`; const up = await db.storage.from(BUCKET).upload(p, new TextEncoder().encode(body), { contentType: 'text/csv', upsert: true }); if (up.error) throw new Error(up.error.message); paths.push(p); }
  const sum = (a: any[], k: string) => Math.round(a.reduce((s, x) => s + (+x[k] || 0), 0));
  const out = R.smo.filter((x: any) => x.outcome); const acc = out.filter((x: any) => x.outcome === 'Accepted after SMO').length, rej = out.filter((x: any) => x.outcome === 'Rejected after SMO').length;
  const dec = Object.values(R.decisions).reduce((a: Record<string, number>, m) => { for (const [k, v] of Object.entries(m)) a[k] = (a[k] || 0) + v; return a; }, {});
  const html = `<p>SMO and cost avoided for <b>${pm}</b> (internal – sensitive member data).</p><ul><li>Cases sent to SMO: <b>${R.smo.length}</b> · answered: ${R.smo.filter((x: any) => x.replied_at).length} (${R.smo.filter((x: any) => x.within_sla === 'yes').length} within 7 days) · accepted ${acc} / rejected ${rej} · SMO and our decision differ: <b>${R.smo.filter((x: any) => x.mismatch).length}</b> · reminders due now: ${R.smo.filter((x: any) => x.reminder).length}</li><li>Estimated cost avoided by SMO: <b>${sum(R.smo, 'avoided').toLocaleString('en')} EGP</b> (needs the amounts on each case)</li><li>Estimated cost avoided by our validation: <b>${sum(R.costAvoided, 'amount').toLocaleString('en')} EGP</b> – ${R.costAvoided.length} item(s) not approved (not covered / not justified), priced at the usual monthly cost × months</li><li>Decisions: ${Object.entries(dec).map(([k, v]) => k + ' ' + v).join(' · ') || 'none'}</li></ul><p>"Cost avoided" is an estimate, not cash: what the refused items would have cost at the usual GlobeMed price. Both files open in Excel.</p>`;
  await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to: cfg.to, cc: '', replyAll: false, subject: `[Sarwa Chronic] SMO & cost avoided ${pm}`, html, replyToMid: '', attachments: paths, attachmentNames: names, attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'SMO report', queuedAt: nowIso(), internal: true } });
  await setState('smo_report', { ...cfg, lastMonth: month, lastSentAt: nowIso() });
  await log({ direction: 'system', action: 'smo_report', ok: true, detail: { month: pm, cases: R.smo.length, items: R.costAvoided.length } });
}

// (24b) every event of one type since a time, read in pages (one request returns at most 1,000 rows)
// a row copied by a split is the same email: it counts once
const evSince = async (type: string, since: string) => (await allPages(() => db.from('events').select('id,t,ts,actor,d').eq('type', type).gte('ts', since).order('ts').order('id'))).filter((e: any) => !(e.d && e.d.splitOf));
// pictures of the last 24 h: shown, hidden as a known signature, tiny; and any picture still hidden by the OLD size rule
// Reply All post-send check of the last 24 h + banners / counters that did not match their list (1 Dec 2026): a reply whose Sent
// copy had no address at all is NOT a miss (read too early) – counted apart; a mismatch is recorded by the app when a banner said
// N and the list it opened showed another number
async function replyAllHealth(now: number) {
  const since = new Date(now - DAY).toISOString(), e3 = (s: unknown) => String(s ?? '').replace(/</g, '&lt;');
  const data = await evSince('out.status', since);
  let checked = 0, unreadable = 0; const missed = new Set<string>();
  for (const e of (data || []) as any[]) { const r = e.d?.recips; if (!Array.isArray(r)) continue; checked++;
    if (!r.some((x: any) => x && x.email)) { unreadable++; continue; }
    if (Array.isArray(e.d.missing) && e.d.missing.length) missed.add(e.t); }
  const { data: cm } = await db.from('events').select('d').eq('type', 'audit').eq('d->>what', 'Counter mismatch').gte('ts', since).limit(50);
  const mm = ((cm || []) as any[]).map((x) => e3(x.d?.view) + ' (banner ' + (+x.d?.banner || 0) + ', list ' + (+x.d?.list || 0) + ')');
  return `<p>Reply All check (last 24 h): ${checked} sent repl${checked === 1 ? 'y' : 'ies'} checked · ${missed.size ? '<b>' + missed.size + ' ticket(s) with someone not reached: ' + e3([...missed].slice(0, 8).join(', ')) + '</b>' : 'nobody missed'}${unreadable ? ' · ' + unreadable + ' copy(ies) read too early (not counted as missed)' : ''}</p>`
    + (mm.length ? `<p><b>Banner / counter did not match its list</b>: ${mm.join('; ')}</p>` : '<p>Banners and counters: all matched their lists.</p>');
}
// roles, queue auto-assign, policy tasks, card confirmations (2 Dec 2026) – last 24 h
async function teamHealth(now: number) {
  const since = new Date(now - DAY).toISOString(), e3 = (s: unknown) => String(s ?? '').replace(/</g, '&lt;');
  const created = await evSince('ticket.create', since), qa = created.filter((x) => x.d?.qAssign?.agent).length, task = created.filter((x) => (x.d?.ruleNames || []).some((r: string) => /^Chronic Task/.test(r))).length;
  const U = await evSince('update', since), qaAll = U.filter((x) => x.d?._qAssign?.agent), qaGiven = qaAll.filter((x) => String(x.id).startsWith('aa_')).length, qaMove = qaAll.length - qaGiven, conf = U.filter((x) => x.d?._memberConfirm?.auto).length, taskNo = U.filter((x) => x.d?._taskDismissed).length;
  const A = await evSince('audit', since), refused = A.filter((x) => /^Refused for role/.test(String(x.d?.what || ''))).length, qset = A.filter((x) => /^Queue settings changed/.test(String(x.d?.what || ''))).map((x) => e3(String(x.d.what).replace('Queue settings changed: ', '')));
  return `<p>Team queues: ${qa + qaMove} ticket(s) auto-assigned by a queue (${qa} new, ${qaMove} moved in)${qaGiven ? ' · ' + qaGiven + ' waiting or Portal / Info Desk / WhatsApp ticket(s) given out automatically' : ''}${qset.length ? ' · settings changed: ' + qset.join(', ') : ''} · policy tasks moved to Chronic Task automatically: ${task}, marked "not a task": ${taskNo} · member cards confirmed automatically (GlobeMed + i-CARE): ${conf} · pages refused for a role: ${refused}</p>`
    + await presenceHealth(since);
}
// Availability & returns (12 Dec 2026): the setting and the status changes of the last 24 h (agent.presence events)
async function presenceHealth(since: string) {
  const { data: cfg } = await db.from('presence_config').select('v').eq('id', 1).maybeSingle();
  if (!cfg) return '<p>Availability & returns: not set up on the database yet.</p>';
  const v = (cfg.v || {}) as any;
  const P = await evSince('agent.presence', since), c = (st: string, auto: boolean) => P.filter((x) => x.d?.state === st && !!x.d?.auto === auto).length;
  const people = new Set(P.map((x) => String(x.d?.id || ''))).size;
  return `<p>Availability & returns: ${v.on ? 'on' : '<b>off</b>'} (Away after ${+v.idleMin || 45} min without activity, Offline ${+v.offlineMin || 10} min after the app closes; Away ${v.awayUnassigns === false ? 'does not count' : 'counts'} as not there; new tickets ${v.assignOnlineOnly === false ? 'to anyone with Auto-assign On' : 'only to people who are Online'}) · status changes in 24 h for ${people} person(s): ${c('offline', true)} Offline and ${c('away', true)} Away by themselves, ${c('online', false)} back Online, ${c('away', false) + c('offline', false)} chosen by the person or at sign-out</p>`;
}
async function picHealth(now: number) {
  const data = await evSince('msg.in', new Date(now - DAY).toISOString());
  let shown = 0, sig = 0, tiny = 0, old = 0;
  for (const e of (data || []) as any[]) for (const a of (e.d?.atts || [])) { if (!String(a.mime || '').startsWith('image/')) continue;
    if (a.cls !== 'ignore') shown++; else if (String(a.why || '').startsWith('signature / logo')) sig++; else if (a.why === 'tiny icon') tiny++; else if (/small inline picture/.test(String(a.why || ''))) old++; }
  const { count: lib } = await db.from('img_lib').select('etag', { count: 'exact', head: true });
  const snapN = async (st: string) => (await db.from('msg_snap').select('msg', { count: 'exact', head: true }).eq('state', st)).count || 0;
  const snaps = `<p>Email snapshots: ${await snapN('done')} made · ${await snapN('making')} in progress · ${await snapN('failed') ? '<b>' + (await snapN('failed')) + ' failed</b> (retried automatically, 3 tries)' : '0 failed'}</p>`;
  return `<p>Pictures (last 24 h): ${shown} shown · ${sig} hidden as a known signature / logo · ${tiny} tiny icons${old ? ' · <b>' + old + ' hidden by the old size rule – check</b>' : ''} · signature library: ${lib || 0} picture(s)</p>` + snaps;
}
// ---------- "Send now" of the AML / SMO reports (30 Nov 2026) ----------
// Sends the current report to the SAVED internal recipients, now. Changes nothing: not the recipients, the threshold, the
// monthly schedule (aml_report.lastMonth / smo_report.lastMonth stay as they are), no member, ticket or ID.
// One outbox id per confirmation (out_<kind>now_<requestId>) – a double click, a retry or a restart cannot send twice.
const MANUAL_SENDS_PER_HOUR = 3;
const INTERNAL_RE = /^[^@\s]+@sarwa\.(life|insurance)$/i;
function manualSendCheck(to: string, sentLastHour: number) {   // pure – tested
  const list = String(to || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  if (!list.length) return { error: 'No recipients saved yet – set them under "Monthly email" first (nothing was sent).' };
  const bad = list.filter((x) => !INTERNAL_RE.test(x));
  if (bad.length) return { error: 'Not sent: only internal addresses (@sarwa.life / @sarwa.insurance) are allowed – fix the saved list: ' + bad.join(', ') };
  if (sentLastHour >= MANUAL_SENDS_PER_HOUR) return { error: `Not sent: the limit of ${MANUAL_SENDS_PER_HOUR} manual sends per hour was reached – try again later (the monthly email is not affected).` };
  return { list };
}
async function manualSend(c: Cfg, kind: 'aml' | 'smo', who: Who, body: any) {
  const by = who.kind === 'user' ? who.name : 'token', at = nowIso(), day = cairo(new Date());
  const cfg = await getState(kind === 'aml' ? 'aml_report' : 'smo_report');
  const { count: lastHour } = await db.from('outbox').select('id', { count: 'exact', head: true }).like('id', `out_${kind}now_%`).gte('created_at', new Date(Date.now() - 3600000).toISOString());
  // the report as it is now
  let rows: any[] = [], cols: [string, string][] = [], name = '', subject = '', html = '', count = 0, th = 0, extra: any = {};
  if (kind === 'aml') {
    th = +cfg.threshold > 0 ? +cfg.threshold : 10; rows = await amlReportRows(th); cols = AML_COLS; count = rows.length;
    name = `AML-report-manual-${at.slice(0, 10)}.csv`; subject = `[Sarwa Chronic] AML report (manual send) – ${day}: ${count} member(s) exhausted or under ${th}%`;
    html = `<p><b>Manual send</b> by ${String(by).replace(/</g, '&lt;')} on ${day} (Cairo) – the monthly email on the 1st is not affected.</p><p>Members whose annual limit (AML) is used up or has ${th}% or less left – ${count} member(s), from the latest i-CARE read of each member (members with tickets and the monthly night reads).</p><p>Exhausted: <b>${rows.filter((r: any) => +r.amlBalance <= 0).length}</b> · ${th}% or less left: <b>${rows.filter((r: any) => +r.amlBalance > 0).length}</b>.</p><p>The file opens in Excel. "Suggested action" is for a person to decide – no ID is stopped by the system. Sensitive member data: internal use only.</p>`;
    extra = { exhausted: rows.filter((r: any) => +r.amlBalance <= 0).length };
  } else {
    const from = /^\d{4}-\d{2}-\d{2}/.test(String(body.from || '')) ? String(body.from) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const to2 = /^\d{4}-\d{2}-\d{2}/.test(String(body.to || '')) ? String(body.to) : new Date(Date.now() + DAY).toISOString();
    const R = await smoReport(from, to2); rows = R.smo; cols = SMO_COLS; count = R.smo.length;
    name = `SMO-register-manual-${at.slice(0, 10)}.csv`; subject = `[Sarwa Chronic] SMO & cost avoided (manual send) – ${day}: ${count} SMO case(s)`;
    const av = Math.round(R.costAvoided.reduce((s: number, x: any) => s + (+x.amount || 0), 0));
    html = `<p><b>Manual send</b> by ${String(by).replace(/</g, '&lt;')} on ${day} (Cairo) – the monthly email is not affected.</p><p>Period ${from.slice(0, 10)} – ${to2.slice(0, 10)}: <b>${count}</b> SMO case(s), ${R.smo.filter((x: any) => x.replied_at).length} answered (${R.smo.filter((x: any) => x.within_sla === 'yes').length} within 7 days), ${R.smo.filter((x: any) => x.mismatch).length} where SMO and our decision differ. Estimated cost avoided by our validation: <b>${av.toLocaleString('en')} EGP</b> (an estimate, not cash).</p><p>The register file opens in Excel (same columns as the old SMO Work Sheet first). Sensitive member data: internal use only.</p>`;
    extra = { periodFrom: from, periodTo: to2 };
  }
  const chk = manualSendCheck(cfg.to, lastHour || 0);
  if (body.preview) return { ok: true, preview: true, to: cfg.to || '', threshold: th || null, count, at, error: chk.error || '', sentLastHour: lastHour || 0, limit: MANUAL_SENDS_PER_HOUR, ...extra };
  if (chk.error) return { error: chk.error };
  if (!count && !body.allowEmpty) return { error: 'The report is empty – confirm "Send an empty report anyway?" to send it.', empty: true };
  const rid = String(body.requestId || ''); if (!/^[a-z0-9]{8,40}$/.test(rid)) return { error: 'Missing request id' };
  const outId = `out_${kind}now_${rid}`;
  const { data: had } = await db.from('outbox').select('id,status').eq('id', outId).maybeSingle();
  if (had) return { ok: true, already: true, outId, status: had.status };   // the same confirmation again (double click / retry)
  const csv = '﻿' + [cols.map((x) => x[1]).join(','), ...rows.map((r: any) => cols.map(([k]) => csvCell(r[k])).join(','))].join('\r\n');
  const path = `hd/outbox/${outId}/${name}`;
  const up = await db.storage.from(BUCKET).upload(path, new TextEncoder().encode(csv), { contentType: 'text/csv', upsert: true });
  if (up.error) return { error: 'The file could not be saved: ' + up.error.message };
  const { error } = await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to: cfg.to, cc: '', replyAll: false, subject, html, replyToMid: '', attachments: [path], attachmentNames: [name], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: (kind === 'aml' ? 'AML' : 'SMO') + ' report – manual (' + by + ')', queuedAt: at, internal: true, manual: true } });
  if (error) { if (/duplicate key/i.test(error.message)) return { ok: true, already: true, outId }; return { error: 'Not queued: ' + error.message }; }
  await log({ direction: 'system', action: kind + '_report_manual', ok: true, actor: by, detail: { outId, recipients: String(cfg.to).split(/[;,]/).filter((x) => x.trim()).length, rows: count, ...(th ? { threshold: th } : {}) } });
  return { ok: true, outId, status: 'queued', count, to: cfg.to };
}
async function manualSendStatus(kind: string) {   // the last manual sends with their Outlook status (Sent / Failed / Waiting)
  const { data } = await db.from('outbox').select('id,status,created_at,sent_at,error,job').like('id', `out_${kind}now_%`).order('created_at', { ascending: false }).limit(5);
  return ((data || []) as any[]).map((r) => ({ id: r.id, status: r.status, at: r.created_at, sentAt: r.sent_at, error: r.error, by: String(r.job?.queuedBy || '').replace(/^.*\(|\)$/g, ''), to: r.job?.to || '' }));
}

// ---------- who is calling ----------
type Who = { kind: 'token'; admin?: boolean } | { kind: 'user'; id: string; name: string; email: string; role: string };
async function caller(req: Request): Promise<Who | null> {
  const pt = req.headers.get('x-portal-token') || '';
  if (pt.startsWith('chp_')) { const s = await readSecret('portal_token'); if (s && s.hash && s.hash === await sha256(pt)) return { kind: 'token', admin: s.admin === true }; return null; }
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const { data } = await db.auth.getUser(jwt); if (!data?.user) return null;
  const { data: p } = await db.from('profiles').select('id,name,email,role,active').eq('id', data.user.id).maybeSingle();
  return p && p.active ? { kind: 'user', id: p.id, name: p.name || p.email, email: p.email, role: p.role } : null;
}
// 12 Dec 2026: the bridge token is the PCs' key, not an Admin. Only a token with the admin mark counts as one: the mark is set
// by hand in the database of the TEST project for the end-to-end test scripts; "New token" never sets it.
const isAdmin = (w: Who | null) => !!w && (w.kind === 'token' ? w.admin === true : w.role === 'admin');
const isSupervisor = (w: Who | null) => !!w && (w.kind === 'token' ? w.admin === true : w.role === 'admin' || w.role === 'supervisor');
// what the bridge programs on the PCs call with the token (bridge.mjs / portal-agent.js, icare-bridge.mjs, wa-bridge.mjs);
// everything else (settings, reports, the app's sending, a new token) needs a signed-in person
const WA_APP_ONLY = new Set(['wa_status', 'wa_config', 'wa_test_add', 'wa_send', 'wa_track', 'wa_member', 'wa_groups_refresh', 'wa_join', 'wa_direct', 'wa_cancel', 'wa_thread_reply', 'wa_find', 'wa_in_config']);
const tokenMay = (a: string) => a.startsWith('bridge_') || a.startsWith('icare_') || (a.startsWith('wa_') && !WA_APP_ONLY.has(a)) || a === 'pc_health';   // (22u) the PC health check

async function statusOf(c: Cfg) {
  const cur = await getState('cursor');
  const counts: Record<string, number> = {};
  for (const s of ['queued', 'sending', 'conflict', 'error', 'dead']) { const { count } = await db.from('portal_outbox').select('id', { count: 'exact', head: true }).eq('status', s); counts[s] = count || 0; }
  const { count: links } = await db.from('portal_links').select('request_id', { count: 'exact', head: true });
  const health = c.mode === 'browser' ? await getState('health') : null;
  return { mailLink: await mailHealth(), mode: c.mode, dryRun: c.dryRun !== false, liveAll: (c as any).liveAll === true, liveRequests: (c as any).liveRequests || [], ...papersMode(c), mccFiles: mccFilesOn(c), levels: { ...DEFAULT_LEVELS, ...((c as any).levels || {}) }, configured: c.mode === 'mock' || c.mode === 'browser' || !!(c.baseUrl && c.clientId && c.clientSecret), baseUrl: c.mode === 'live' ? c.baseUrl : c.mode === 'mock' ? 'mock (test requests only)' : c.mode === 'browser' ? 'portal UI via the Outlook bridge PC (no IT)' : '', tokenUrl: c.mode === 'live' ? c.tokenUrl : '',
    account: (c as any).account === 'backup' ? 'backup' : 'main', accountAt: (c as any).accountAt || null, accountBy: (c as any).accountBy || '', signinAt: (c as any).signinAt || null,
    clientId: c.mode === 'live' ? c.clientId : '', hasSecret: !!c.clientSecret, intervalMin: c.intervalMin, group: c.group, alertTo: c.alertTo, since: c.since,
    cursor: cur.since || null, lastRun: cur.lastRun || null, lastOk: cur.lastOk || null, lastError: cur.lastError || null, last: cur.last || null, queue: counts, linked: links || 0, health,
    bridgeProblem: health ? bridgeProblem(c, health, Date.now()) : '', sweep: await getState('sweep'), timeoutMin: TIMEOUT_MIN, maxAttempts: MAX_ATTEMPTS,
    reconcile: c.mode === 'browser' ? await getState('reconcile') : null, mccReconcile: c.mode === 'browser' ? await getState('mcc_reconcile') : null };
}

// ---------- mock helpers (only while the connection is in mock mode: TEST requests) ----------
async function mockSetup() {
  const m = (await readSecret('portal_mock')) || {};
  if (!m.clientId) await writeSecret('portal_mock', { clientId: 'mock-' + rand(8), clientSecret: rand(32) });
  return { ok: true };
}

// ---------- browser bridge: the local worker on the in-network PC (Outlook bridge PC) drives the real portal UI ----------
// Supabase never reaches the portal in this mode. The worker pulls decisions, carries them out in a signed-in browser,
// confirms from the Request Timeline, and pushes new/changed requests in. It authenticates with the chp_ portal token.
// claim: one specific job (id) - the bridge only claims what it is allowed to write - or, without id, whatever is due
// live gate: with dry run off, only requests on the admin's live list (or all, once approved) are handed out for writing
const liveOk = (c: any, requestId: string) => c.liveAll === true || ((c.liveRequests || []) as string[]).map(String).includes(String(requestId));
async function bridgeJobs(limit: number, id?: string) {
  const c: any = await config();
  if (c.dryRun !== false) return [];   // dry run: nothing is handed to the bridge for writing
  let jobs: any[] = [];
  if (id) {
    const { data: j0 } = await db.from('portal_outbox').select('request_id').eq('id', id).maybeSingle();
    if (!j0 || !liveOk(c, j0.request_id)) return [];
    const { data, error } = await db.rpc('portal_claim_one', { p_id: id }); if (error) throw new Error(error.message); jobs = data || [];
  } else if (c.liveAll === true) {
    const { data, error } = await db.rpc('portal_claim_outbox', { n: Math.max(1, Math.min(10, limit)) }); if (error) throw new Error(error.message); jobs = data || [];
  } else {
    const { data: due } = await db.from('portal_outbox').select('id').eq('status', 'queued').in('request_id', ((c.liveRequests || []) as string[]).map(String)).lte('next_try_at', new Date(Date.now() + 2000).toISOString()).order('created_at').limit(Math.max(1, Math.min(10, limit)));
    for (const d of due || []) { const { data } = await db.rpc('portal_claim_one', { p_id: d.id }); jobs.push(...(data || [])); }
  }
  return await jobViews(jobs);
}
// look without claiming (dry-run previews; jobs stay queued and the ticket keeps "Waiting for the portal")
async function bridgePeek(limit: number) {
  const { data, error } = await db.from('portal_outbox').select('*').eq('status', 'queued').lte('next_try_at', new Date(Date.now() + 2000).toISOString()).order('created_at').limit(Math.max(1, Math.min(25, limit)));
  if (error) throw new Error(error.message);
  return await jobViews((data || []) as any[]);
}
const NOT_ON_TIMELINE = /but the Request Timeline d(id|oes) not show/;   // the bridge's words for "saved, not seen"
async function jobViews(jobs: any[]) {
  const out = [];
  for (const j of jobs) {
    const job = j.job || {}; const paths: string[] = job.attachments || [];
    let files: { name: string; url: string; size: number | null }[] = [], noLinks = false;
    if (paths.length) {   // every file is listed, also when its link could not be made: the bridge then stops before Save instead of posting without it
      const { data: su, error: ue } = await db.storage.from(BUCKET).createSignedUrls(paths, 1800); if (ue) { noLinks = true; console.warn('signed links', j.id, ue.message); }
      files = paths.map((p, i) => ({ name: (job.attachmentNames || [])[i] || p.split('/').pop()!, url: (su || [])[i]?.signedUrl || '', size: (job.attachmentSizes || [])[i] ?? null }));
    }
    const { data: link } = await db.from('portal_links').select('portal_updated_at,status_name').eq('request_id', j.request_id).maybeSingle();
    let unseen = false;   // an earlier try saved it and did not see it (also tries of the program before 27 Dec 2026, which kept no note)
    if ((+j.attempts || 0) + (+job.triedBefore || 0) > 1) {
      const { data: past, error: pe } = await db.from('portal_sync_log').select('id').eq('request_id', j.request_id).eq('detail->>job', j.id).like('error', '%but the Request Timeline d%').limit(1);
      if (pe) throw new Error(pe.message); unseen = !!(past && past.length);
    }
    out.push({ id: j.id, ticket: j.ticket, request_id: j.request_id, attempt: (+j.attempts || 0) + (+job.triedBefore || 0), decision: job.decision, status_code: jobStatus(job),
      message: job.text || '', reason: job.reason || '', missing: job.missing || [], lang: job.lang || 'AR', agent: job.agent || '', base_last_update: link?.portal_updated_at || null, portal_status_now: link?.status_name || null, files, files_error: noLinks,
      kind: job.kind === 'mcc' ? 'mcc' : 'portal', teamStatus: job.teamStatus || '', mccKind: job.mccKind || '', queued_at: j.waiting_since || j.created_at, created_at: j.created_at, saved_unseen: unseen, asked_at: job.askedAt || '' });
  }
  return out;
}
async function bridgeJobResult(b: any) {
  const { data: j } = await db.from('portal_outbox').select('*').eq('id', String(b.id || '')).maybeSingle();
  if (!j) throw new HttpErr(404, 'unknown job');
  const result = String(b.result || 'error');
  // a confirmation from the portal Timeline is the truth even when it arrives late (result kept on the bridge PC while the
  // connection was down, or the job was taken back / timed out meanwhile): record it once, never send again
  const late = result === 'sent' && (j.status === 'queued' || ((j.status === 'dead' || j.status === 'error') && [TIMEOUT_CODE, UNSEEN_CODE].includes(j.http_code)));
  if (j.status !== 'sending' && !late) return { ok: true, already: j.status };   // idempotent: the result already came in
  const { data: link } = await db.from('portal_links').select('*').eq('request_id', j.request_id).maybeSingle();
  const c = await config();
  if (late) {
    const { data: upd } = await db.from('portal_outbox').update({ status: 'sending' }).eq('id', j.id).eq('status', j.status).select('id');   // one writer only
    if (!upd || !upd.length) return { ok: true, already: 'changed meanwhile' };
    await insertEv('Portal sync', 'note', j.ticket, { auto: true, html: `<b>Portal confirmed this reply after a delay</b> (found in the Request Timeline${b.late_check ? ' by the automatic check' : ''}). It was sent once; nothing is sent again.` });
  }
  // Info Desk: the Call Center already closed the request - the reply stays on the ticket only (a clear end state, not
  // Waiting / Failed); the team sees it and can reopen with the Call Center if needed
  if (result === 'closed' && j.job?.kind === 'mcc') {
    const note = `Request closed by the Call Center – this reply was saved on the ticket only (it could not be posted on the portal). If it must reach the member, ask the Call Center to reopen ${j.request_id}.`;
    await db.from('portal_outbox').update({ status: 'resolved', result: { resolved: note, by: 'automatic', at: new Date().toISOString(), was: 'sending' } }).eq('id', j.id);
    await insertEv('Info Desk sync', 'portal.status', j.ticket, { jobId: j.id, status: 'resolved', auto: true, note });
    await log({ direction: 'out', action: 'mcc_closed_reply_kept', request_id: j.request_id, ticket: j.ticket, ok: true, detail: { job: j.id } });
    return { ok: true, status: 'resolved' };
  }
  if (result === 'sent') {
    await recordSent(j, link, { ...(b.portal || {}), via: 'browser' }, 200);
    if (j.job?.kind === 'mcc') {   // our own line: known, so the next read does not report it as someone else's decision
      const { data: ml } = await db.from('mcc_links').select('line_ids').eq('request_no', j.request_id).maybeSingle();
      await db.from('mcc_links').update({ team_status: j.job.teamStatus || null, line_ids: [...new Set([...(ml?.line_ids || []), ...(b.portal?.line_id ? [String(b.portal.line_id)] : [])])] }).eq('request_no', j.request_id);
    }
    return { ok: true, status: 'sent' };
  }
  if (result === 'conflict') {
    const why = await conflictWhy(j, String(b.error || 'the request changed on the portal'));
    if (why.resolve) {   // already in the very status we asked for and no text to deliver: nothing to change (CHR-000644, 24 Nov)
      await db.from('portal_outbox').update({ status: 'resolved', http_code: 409, error: why.text, result: { resolved: why.text, by: 'automatic', at: new Date().toISOString(), was: 'sending' } }).eq('id', j.id);
      await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'resolved', auto: true, note: why.text });
      await log({ direction: 'out', action: 'decision_already_done', request_id: j.request_id, ticket: j.ticket, ok: true, detail: { job: j.id } });
      return { ok: true, status: 'resolved' };
    }
    await fail(j, 'conflict', 409, str(why.text, 600)); return { ok: true, status: 'conflict' };
  }
  // the real reason in words (26 Nov 2026): the portal's database message (ORA-12899 "value too large") said nothing to the team
  if (/ORA-12899/.test(String(b.error || ''))) { const m = String(b.error).match(/actual:\s*(\d+),\s*maximum:\s*(\d+)/); b.error = `Too long for the portal: ${m ? m[1] + ' of ' + m[2] : 'over the limit of'} bytes in the ${/TEAM_COMMENT/.test(String(b.error)) ? 'Team Comment' : 'comment'} (an Arabic letter counts as 2, a new line as 2). Nothing was saved on the portal – shorten the text and send again.`; }
  if (result === 'retry' && j.attempts < MAX_ATTEMPTS) { await recordRetry(c, j, b.http || null, str(b.error || 'the bridge could not complete the submit', 400)); return { ok: true, status: 'retrying' }; }
  // (27 Dec 2026) nothing was saved and the reply is not the reason (the sign-in has to wait, the portal did not answer): back in line, the try is given back.
  // Not forever: the 15-minute rule of the safety sweep still applies
  if (result === 'hold') {
    const why = str(b.error || 'the portal did not answer', 400);
    await db.from('portal_outbox').update({ status: 'queued', attempts: Math.max(0, (+j.attempts || 0) - 1), next_try_at: new Date(Date.now() + 60000).toISOString(), error: why }).eq('id', j.id).eq('status', 'sending');
    if (j.error !== why) await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'retrying', held: true, error: str(why, 300) });
    await log({ direction: 'out', action: 'decision_held', request_id: j.request_id, ticket: j.ticket, ok: false, error: why, detail: { job: j.id } });
    return { ok: true, status: 'held' };
  }
  // 3 technical tries used up = Sync failed (with the reason), not 'Refused by the portal' - the portal did not refuse anything
  await fail(j, result === 'retry' ? 'dead' : 'error', result === 'retry' && NOT_ON_TIMELINE.test(String(b.error || '')) ? UNSEEN_CODE : b.http || null, str(b.error || 'the bridge reported a failure', 400));
  return { ok: true, status: 'error' };
}
// replies failed by the 15-min timeout in the last 48 h: the bridge looks in each request's Timeline (read only) and
// confirms the ones that did reach the portal (e.g. saved, then the connection dropped before the answer came back)
async function bridgeUnconfirmed(limit: number) {
  const { data } = await db.from('portal_outbox').select('*').in('status', ['dead', 'error']).in('http_code', [TIMEOUT_CODE, UNSEEN_CODE]).or('job->>kind.is.null,job->>kind.neq.mcc')   // Info Desk replies are not in this list: the bridge cannot look for them here
   
    .gte('waiting_since', new Date(Date.now() - 48 * 3600000).toISOString()).order('waiting_since').limit(Math.max(1, Math.min(10, limit)));
  return (await jobViews((data || []) as any[])).map((v: any, i: number) => ({ ...v, queued_at: (data as any[])[i].waiting_since }));
}

// ---------- safety sweep: nothing waits forever, nothing is hidden ----------
// Runs at most once a minute from the bridge's polls (every 8 s) and from every open app's tick (about every 2 min), so it
// also works while the bridge is down. 1) a claim the bridge never answered -> back to the queue (attempt counted),
// 2) a reply not confirmed within 15 min -> "Sync failed" with the reason + one alert email to the admins,
// 3) the app's view of each job (events) is compared with the queue and corrected, 4) bridge silent for 6+ min -> alert,
// 5) once a day: the list of every reply still not confirmed goes to the admins.
const mins = (ms: number) => Math.round(ms / 60000);
async function adminsTo(c: Cfg) { return c.alertTo || ((await db.from('profiles').select('email').eq('role', 'admin').eq('active', true)).data || []).map((p: any) => p.email).filter(Boolean).join('; '); }
async function internalMail(c: Cfg, ticket: string, subject: string, html: string) {
  const to = await adminsTo(c); if (!to) return;
  const outId = 'out_portal_' + Date.now().toString(36) + rand(4);
  await db.from('outbox').insert({ id: outId, ticket, status: 'queued', job: { outId, ticket, to, cc: '', replyAll: false, subject, html, replyToMid: '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'Portal sync', queuedAt: new Date().toISOString(), internal: true } });
}
function bridgeProblem(c: Cfg, h: Record<string, any>, now: number) {
  if (c.mode !== 'browser') return '';
  if (!h.at || now - Date.parse(h.at) > 6 * 60000) return `the portal bridge (Outlook PC) has not reported since ${h.at ? new Date(h.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'it was set up'} - PC off, task stopped or no network`;
  if (h.ok === false) return (h.loggedIn === false ? 'the portal sign-in expired or is blocked: ' : 'the portal bridge reports a problem: ') + String(h.error || 'unknown');
  return '';
}
// (27 Dec 2026) a reply that nobody took yet while the bridge is busy with the others is IN LINE, not failed: after an outage the line is longer than 15
// minutes (one reply takes about a minute) and the last ones were marked Failed although they were next. At most 12 hours after it was written (pure; tested)
export const inLine = (j: any, moving: boolean, now: number) => moving && j.status === 'queued' && !j.attempts && !j.error && now - Date.parse(j.created_at) < 12 * 3600000;
async function sweep(c: Cfg, force = false) {
  if (c.mode === 'off') return null;
  if (!force) { const { data: go } = await db.rpc('portal_try_lock', { p_key: 'sweep', p_secs: 55 }); if (!go) return null; }
  const now = Date.now(); const out = { retaken: 0, timedOut: 0, resynced: 0, bridgeAlert: false, daily: 0 };
  const health = await getState('health'); const problem = bridgeProblem(c, health, now);
  // 1) lost claims
  const { data: stale } = await db.from('portal_outbox').select('*').eq('status', 'sending').lt('next_try_at', new Date(now - LEASE_MIN * 60000).toISOString());
  for (const j of (stale || []) as any[]) {
    if (j.attempts >= MAX_ATTEMPTS || now - Date.parse(j.waiting_since) > TIMEOUT_MIN * 60000) continue;   // step 2 decides
    const err = `no answer from the bridge for ${LEASE_MIN} minutes after it took this reply (connection lost?) - trying again; the portal Timeline is checked first, so it cannot go twice`;
    const { data: upd } = await db.from('portal_outbox').update({ status: 'queued', next_try_at: new Date().toISOString(), error: err }).eq('id', j.id).eq('status', 'sending').eq('next_try_at', j.next_try_at).select('id');
    if (upd && upd.length) { out.retaken++; await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'retrying', attempt: j.attempts, error: err }); await log({ direction: 'out', action: 'lease_expired', request_id: j.request_id, ticket: j.ticket, ok: false, error: err, detail: { job: j.id, attempts: j.attempts } }); }
  }
  // 2) the 15-minute timeout
  const { data: old } = await db.from('portal_outbox').select('*').in('status', ['queued', 'sending']).lt('waiting_since', new Date(now - TIMEOUT_MIN * 60000).toISOString());
  const failedNow: any[] = [];
  // the line moves: a reply was confirmed in the last 5 minutes
  const { data: lately } = (old || []).length ? await db.from('portal_outbox').select('id').eq('status', 'sent').gte('sent_at', new Date(now - 5 * 60000).toISOString()).limit(1) : { data: [] }, moving = !problem && !!(lately || []).length;
  for (const j of (old || []) as any[]) {
    if (j.status === 'sending' && now - Date.parse(j.next_try_at) < LEASE_MIN * 60000) continue;   // the bridge is on it right now
    // the bridge is offline (PC off / asleep / no network / frozen): the reply is HELD, not failed - it goes out by itself, in
    // order and once, when the bridge is back (24 Nov 2026: replies were marked Failed only because the bridge was down)
    // its 15 minutes start again from now, so it is not failed the moment the bridge returns
    if ((problem && j.status === 'queued') || inLine(j, moving, now)) { await db.from('portal_outbox').update({ waiting_since: new Date(now - (TIMEOUT_MIN - 5) * 60000).toISOString() }).eq('id', j.id).eq('status', 'queued'); continue; }
    const cause = problem || (j.error ? String(j.error).replace(/^requeued once: /, '') : j.attempts ? `${j.attempts} attempt(s) without a confirmation` : 'the bridge did not pick it up');
    const err = `Not confirmed by the portal within ${TIMEOUT_MIN} minutes (waited ${mins(now - Date.parse(j.waiting_since))} min, ${j.attempts} attempt(s)). Cause: ${cause}. ` +
      'If it did reach the portal, the bridge finds it in the Request Timeline and marks it sent by itself. Otherwise press Try again once the portal is reachable.';
    const { data: upd } = await db.from('portal_outbox').update({ status: 'dead', http_code: TIMEOUT_CODE, error: str(err, 900) }).eq('id', j.id).eq('status', j.status).eq('next_try_at', j.next_try_at).select('id');
    if (!upd || !upd.length) continue;
    out.timedOut++; failedNow.push({ ...j, err });
    await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'dead', timeout: true, http: TIMEOUT_CODE, error: str(err, 900), attempts: j.attempts });
    await log({ direction: 'out', action: 'timeout', request_id: j.request_id, ticket: j.ticket, ok: false, http_code: TIMEOUT_CODE, error: err, detail: { job: j.id, attempts: j.attempts, waited_min: mins(now - Date.parse(j.waiting_since)) } });
  }
  // 2a) "Sync failed" shows only what still needs a person: a failed reply that is settled anyway becomes "resolved" (the
  //     history stays): a later reply for the ticket was confirmed, the portal already shows the intended status, or the
  //     portal had already decided and the ticket was closed AFTER the refusal was shown (25 Nov 2026: CHR-000361 / 38219
  //     stayed in Sync failed although the member had our Rejected and the ticket was resolved)
  const { data: fails } = await db.from('portal_outbox').select('id,ticket,request_id,status,job,created_at').in('status', ['conflict', 'error', 'dead']).gte('created_at', new Date(now - 30 * DAY).toISOString()).limit(200);
  for (const j of (fails || []) as any[]) {
    let why = '';
    const { data: later } = await db.from('portal_outbox').select('id,job,sent_at').eq('ticket', j.ticket).eq('status', 'sent').gt('created_at', j.created_at).order('created_at', { ascending: false }).limit(1);
    if (later && later.length) why = `a later reply to the portal (${String(later[0].job?.decision || 'message')}) was confirmed ${String(later[0].sent_at || '').slice(0, 16).replace('T', ' ')} UTC`;
    const { data: link } = await db.from('portal_links').select('status_code,status_name').eq('request_id', j.request_id).maybeSingle();
    const target = j.job?.close === true ? null : DECISION_MAP[j.job?.decision]?.portalStatus;   // a rejection by somebody else is not our "send us the papers": the client has no list
    if (!why && link && target != null && FINAL.has(target) && +link.status_code === target && !(target === CLOSED_FOR_PAPERS && await closedForPapers({ requests: [String(j.request_id)] }).then((x) => x.length > 0, () => true))) why = `the portal already shows ${link.status_name} - the intended outcome`;
    if (!why && j.status === 'conflict' && link && FINAL.has(+link.status_code)) {
      const { data: ref } = await db.from('events').select('ts').eq('type', 'portal.status').eq('d->>jobId', j.id).eq('d->>status', 'conflict').order('ts', { ascending: false }).limit(1);
      const refusedAt = ref && ref[0] ? ref[0].ts : j.created_at;
      const { data: cl } = await db.from('events').select('ts,actor,d').eq('t', j.ticket).eq('type', 'update').in('d->>status', ['Closed', 'Resolved']).gt('ts', refusedAt).order('ts').limit(1);
      if (cl && cl.length) why = `the portal had already decided (${link.status_name}) and the ticket was ${cl[0].d?.status} by ${cl[0].actor} after the refusal`;
    }
    if (!why) continue;
    const { data: upd } = await db.from('portal_outbox').update({ status: 'resolved', result: { resolved: why, by: 'automatic', at: new Date().toISOString(), was: j.status } }).eq('id', j.id).eq('status', j.status).select('id');
    if (!upd || !upd.length) continue;
    (out as any).cleared = ((out as any).cleared || 0) + 1;
    await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'resolved', auto: true, note: 'Sync failure cleared automatically: ' + why + '.' });
    await log({ direction: 'system', action: 'sync_failure_cleared', request_id: j.request_id, ticket: j.ticket, ok: true, detail: { job: j.id, was: j.status, why } });
  }
  // 2b) the bridge is back: replies that were marked Failed ONLY because the bridge was offline go out by themselves (last
  //     24 h). Same reply, same id; the bridge checks the Request Timeline first, so one that did arrive is never sent twice.
  if (!problem && health.at && now - Date.parse(health.at) < 3 * 60000) {
    const { data: held } = await db.from('portal_outbox').select('*').in('status', ['dead']).eq('http_code', TIMEOUT_CODE).gte('waiting_since', new Date(now - DAY).toISOString()).order('created_at');
    for (const j of (held || []) as any[]) {
      if (!/Cause: (the portal bridge|the portal sign-in)/.test(String(j.error || ''))) continue;   // a real refusal stays failed
      const { data: open } = await db.from('portal_outbox').select('id').eq('ticket', j.ticket).in('status', ['queued', 'sending']).limit(1);
      if (open && open.length) continue;   // a newer reply for this ticket is already on its way
      const { data: upd } = await db.from('portal_outbox').update({ status: 'queued', attempts: Math.min(j.attempts || 0, 1), next_try_at: new Date().toISOString(), waiting_since: new Date().toISOString(), http_code: null, error: 'sent again automatically: the bridge is back online' }).eq('id', j.id).eq('status', 'dead').select('id');
      if (!upd || !upd.length) continue;
      (out as any).resumed = ((out as any).resumed || 0) + 1;
      await insertEv('Portal sync', 'portal.status', j.ticket, { jobId: j.id, status: 'requeued', auto: true, error: 'The portal bridge is back online - sent again automatically (the portal Timeline is checked first, so it cannot go twice).' });
      await log({ direction: 'out', action: 'auto_resume', request_id: j.request_id, ticket: j.ticket, ok: true, detail: { job: j.id } });
    }
  }
  if (failedNow.length) {
    const rows = failedNow.map((j) => `<li><b>${j.ticket}</b> / portal request ${j.request_id} - ${String(j.job?.decision || '')} by ${String(j.job?.agent || '').replace(/</g, '&lt;')}: ${String(j.err).replace(/</g, '&lt;')}</li>`).join('');
    await internalMail(c, failedNow[0].ticket, `[Portal] ${failedNow.length} repl${failedNow.length > 1 ? 'ies' : 'y'} not confirmed within ${TIMEOUT_MIN} min`, `<p>These replies were not confirmed by the portal and are now in the <b>Sync failed</b> queue:</p><ul>${rows}</ul><p>Nothing is lost: open the ticket and press <b>Try again</b> when the portal is reachable.</p>`).catch(() => {});
  }
  // 3) the app's view (latest portal.status event per job) must match the queue
  // 9 Dec 2026: this read every portal.status event ever written (filtered one by one by job) once a minute – on the slow
  // disk ~40 s each time. Only the last 3 days can belong to these jobs, and once every 5 minutes is enough.
  const { data: go3 } = force ? { data: true } : await db.rpc('portal_try_lock', { p_key: 'sweep_resync', p_secs: 290 });
  const since3 = new Date(now - 3 * 86400000).toISOString();
  const { data: recent } = go3 ? await db.from('portal_outbox').select('id,ticket,status,error,http_code,attempts,sent_at,result,job').gte('created_at', since3) : { data: [] };
  const ids = ((recent || []) as any[]).map((r) => r.id);
  if (ids.length) {
    const { data: evs } = await db.from('events').select('d,ts').eq('type', 'portal.status').gte('ts', since3).in('d->>jobId', ids).order('ts');
    const lastEv: Record<string, string> = {}; for (const e of (evs || []) as any[]) lastEv[e.d.jobId] = e.d.status;
    const same = (o: string, e?: string) => o === 'queued' || o === 'sending' ? !e || ['retrying', 'requeued'].includes(e) : e === o;
    for (const r of (recent || []) as any[]) {
      if (same(r.status, lastEv[r.id])) continue;
      if (r.status === 'queued' || r.status === 'sending') continue;   // in flight: the bridge's answer will update it
      const d: Record<string, unknown> = { jobId: r.id, status: r.status, resync: true };
      if (r.status === 'sent') Object.assign(d, { statusCode: r.result?.status_code ?? null, statusName: r.result?.status_name || '', delivered: r.result?.delivered || null, sentAt: r.sent_at, ...papersOf(r.job, r.sent_at), ...(r.result?.files ? { files: r.result.files } : {}) });
      else Object.assign(d, { error: str(r.error, 900), http: r.http_code, attempts: r.attempts, timeout: r.http_code === TIMEOUT_CODE });
      await insertEv('Portal sync', 'portal.status', r.ticket, d); out.resynced++;
      await log({ direction: 'system', action: 'resync', ticket: r.ticket, ok: true, detail: { job: r.id, queue: r.status, app: lastEv[r.id] || 'queued' } });
    }
  }
  // 4) bridge silent / signed out: one alert per hour (the bridge's own health reports alert too)
  if (problem && c.mode === 'browser') {
    const { data: go } = await db.rpc('portal_try_lock', { p_key: 'alert_bridge', p_secs: 3600 });
    const waiting = ((await db.from('portal_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending'])).count) || 0;
    if (go && (waiting || !health.at || now - Date.parse(health.at) > 6 * 60000)) {
      out.bridgeAlert = true;
      await log({ direction: 'system', action: 'health', ok: false, error: problem, detail: { waiting } });
      await internalMail(c, '', '[Portal bridge] not working - replies are held', `<p><b>${problem.replace(/</g, '&lt;')}</b>.</p><p>${waiting} repl${waiting === 1 ? 'y is' : 'ies are'} waiting. They stay in the queue (nothing is lost or sent twice); after ${TIMEOUT_MIN} minutes they move to the Sync failed queue with this reason.</p><p>Check the Outlook PC: task ChronicPortalBridge running, network, portal sign-in.</p>`).catch(() => {});
    }
  }
  // 5) daily list (from 07:00 Cairo): every reply not confirmed and not cancelled in the last 7 days
  if (cairoHour(now) >= 7) {
    const { data: go } = await db.rpc('portal_try_lock', { p_key: 'daily_check:' + new Date(now).toISOString().slice(0, 10), p_secs: 20 * 3600 });   // once per date (new key each day)
    if (go) {
      const { data: open } = await db.from('portal_outbox').select('id,ticket,request_id,status,error,waiting_since,job').in('status', ['queued', 'sending', 'dead', 'error', 'conflict']).gte('created_at', new Date(now - 7 * 86400000).toISOString()).order('waiting_since');
      const list = (open || []) as any[]; out.daily = list.length;
      // duplicate sends of the last 24 h: the same email (same text) to the same people within 30 minutes
      let outsErr = ''; const outs = await evSince('msg.out', new Date(now - DAY).toISOString()).catch((e) => { outsErr = errMsg(e); return [] as any[]; });
      const sig = (d: any) => String(d?.to || '').toLowerCase().replace(/\s+/g, '') + '|' + String(d?.html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
      const real = outs.filter((o) => !o.d?.auto && !o.d?.forward);
      const dups: any[] = [];
      for (let i = 0; i < real.length; i++) for (let j = i + 1; j < real.length; j++) {
        const a = real[i], b = real[j];
        if (a.t === b.t && Math.abs(Date.parse(a.ts) - Date.parse(b.ts)) < 1800000 && sig(a.d) === sig(b.d)) dups.push({ t: a.t, to: a.d?.to, t1: a.ts, t2: b.ts, by: b.actor });
      }
      await log({ direction: 'system', action: 'daily_check', ok: list.length === 0 && dups.length === 0, detail: { open: list.map((x) => [x.ticket, x.request_id, x.status]), duplicate_sends: dups.map((x) => [x.t, x.t1, x.t2]) } });
      const dupHtml = dups.length ? `<p><b>The same email went twice</b> (last 24 h; nothing was sent to anyone about it):</p><ul>${dups.map((x) => `<li><b>${x.t}</b> to ${String(x.to || '').replace(/</g, '&lt;')} - ${String(x.t1).slice(11, 16)} and ${String(x.t2).slice(11, 16)} UTC (${String(x.by || '').replace(/</g, '&lt;')})</li>`).join('')}</ul>` : outsErr ? '<p><b>Duplicate sends could not be checked</b> (' + outsErr.replace(/</g, '&lt;') + ')</p>' : '';
      const hh = await healthHtml(now);   // error kinds of the last 24 h (new ones marked), portal double sends, failed / stuck emails
      const rcd = await getState('reconcile');
      const rcHtml = hh.html + (c.mode === 'browser' ? `<p><b>Portal vs Sarwa Chronic</b> (last check ${String(rcd.at || 'never').slice(0, 16).replace('T', ' ')} UTC): portal list ${rcd.portal_shown ?? '?'} Pending, read ${rcd.rows_read ?? '?'}, with a ticket ${rcd.with_ticket ?? '?'}, missing ${(rcd.missing || []).length}${(rcd.missing || []).length ? ' (' + rcd.missing.join(', ') + ')' : ''}${rcd.cards && Object.keys(rcd.cards).length ? '. Portal counters: ' + Object.entries(rcd.cards).map(([k, v]) => k + ' ' + v).join(', ') : ''}.</p>` : '');
      await internalMail(c, '', `[Portal] daily check: ${list.length} not confirmed, ${dups.length} duplicate send(s), ${(rcd.missing || []).length} missing, ${hh.kErr ? 'error list not read' : hh.kinds + ' error kind(s)' + (hh.fresh ? ' (' + hh.fresh + ' new)' : '')}`, rcHtml + (list.length ? `<p>Replies to the portal that are not confirmed (last 7 days):</p><ul>${list.map((x) => `<li><b>${x.ticket}</b> / request ${x.request_id} - <b>${x.status}</b> since ${String(x.waiting_since).slice(0, 16).replace('T', ' ')} UTC - ${String(x.job?.decision || '')} by ${String(x.job?.agent || '').replace(/</g, '&lt;')}${x.error ? ': ' + String(x.error).slice(0, 300).replace(/</g, '&lt;') : ''}</li>`).join('')}</ul><p>Open each ticket: Try again, or Cancel if it is no longer needed. Refused (conflict) means the request was decided on the portal first.</p>` : '') + dupHtml).catch(() => {});
    }
  }
  // 7) limits, monthly: night reads of the top-cost members, and the AML report email (once the internal address is set)
  await monthlyLimitJobs(c, now).catch((e) => log({ direction: 'system', action: 'aml_monthly', ok: false, error: errMsg(e) }));
  // 7b) the i-CARE reader: no good report for 20+ minutes while members wait -> one email per reason every 6 hours
  await icareWatch(c, now).catch((e) => log({ direction: 'system', action: 'icare_watch', ok: false, error: errMsg(e) }));
  // 8) email requests without a card number or documents: related emails first, then merge / possible duplicate / request
  (out as any).docreq = await docRequestJobs(c, now).catch((e) => { log({ direction: 'system', action: 'docreq', ok: false, error: errMsg(e) }); return 0; });
  // 9) Answered tickets close by themselves; SMO cases follow the SMO emails; the monthly SMO & cost-avoided report
  (out as any).autoClosed = await autoCloseAnswered(now).catch((e) => { log({ direction: 'system', action: 'auto_close_answered', ok: false, error: errMsg(e) }); return 0; });
  (out as any).smo = await smoSync().catch((e) => { log({ direction: 'system', action: 'smo_sync', ok: false, error: errMsg(e) }); return 0; });
  await monthlySmoReport(c, now).catch((e) => log({ direction: 'system', action: 'smo_report', ok: false, error: errMsg(e) }));
  // 6) a NEW kind of error (not seen in the 7 days before): one alert at once, per kind, at most once a week (checked every 10 min)
  { const { data: go } = await db.rpc('portal_try_lock', { p_key: 'new_error_scan', p_secs: 600 });
    if (go) for (const k of await errorKinds(now, 15 * 60000).catch(async (e) => { await log({ direction: 'system', action: 'error_scan', ok: false, error: errMsg(e) }); return []; })) if (k.fresh) {
      // 23 h, not 7 days: portal_try_lock starts a new key "1 day old", so a longer wait would never fire; a kind seen once is
      // no longer "fresh" for the next 7 days anyway
      const { data: once } = await db.rpc('portal_try_lock', { p_key: 'new_error:' + (await sha256(k.kind)).slice(0, 24), p_secs: 23 * 3600 });
      if (once) { await log({ direction: 'system', action: 'new_error_kind', ok: false, error: str(k.kind, 300), detail: { n: k.n, tickets: k.tickets } });
        await internalMail(c, '', '[Sarwa Chronic] new kind of error: ' + str(k.kind, 90), `<p>A kind of error that did not happen in the last 7 days just appeared (${k.n} time${k.n === 1 ? '' : 's'} in 15 minutes${k.tickets.length ? ', ' + k.tickets.slice(0, 8).join(', ') : ''}):</p><p><b>${String(k.sample).slice(0, 600).replace(/</g, '&lt;')}</b></p><p>Nothing was sent to any member about it. It is also listed in tomorrow's daily check.</p>`).catch(() => {}); }
    } }
  // 4b) Portal vs Sarwa Chronic: a portal request without a ticket (or a portal total that does not match the rows read)
  //     for more than 10 minutes -> one alert per hour; a comparison older than 15 min counts as "not checked"
  const rc = await getState('reconcile');
  if (rc.problem_since && now - Date.parse(rc.problem_since) > 10 * 60000 && c.mode === 'browser') {
    const { data: go } = await db.rpc('portal_try_lock', { p_key: 'alert_reconcile', p_secs: 3600 });
    if (go) {
      const what = [(rc.missing || []).length ? `${rc.missing.length} Pending portal request(s) have no ticket: ${rc.missing.slice(0, 20).join(', ')}` : '', rc.portal_shown != null && rc.portal_shown !== rc.rows_read ? `the portal list shows ${rc.portal_shown} but ${rc.rows_read} were read` : '', (rc.ingest_errors || []).length ? 'read errors: ' + rc.ingest_errors.slice(0, 5).join(' | ') : ''].filter(Boolean).join('; ');
      await log({ direction: 'system', action: 'reconcile_alert', ok: false, error: str(what, 900) });
      await internalMail(c, '', '[Portal] Portal vs Sarwa Chronic does not match', `<p>${what.replace(/</g, '&lt;')}.</p><p>Since ${String(rc.problem_since).slice(0, 16).replace('T', ' ')} UTC. The bridge reads them again every cycle; if this stays, check Settings &gt; Portal &gt; Portal health.</p>`).catch(() => {});
    }
  }
  // 4c) the team WhatsApp not connected for more than 5 min (sending on, inside the sending hours): one email per outage
  try {
    const wcfg = await waCfg(); const wlink = await getState('wa_link'); const wv = waLinkView(wlink, now);
    const hr = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hour12: false }).format(new Date(now)) % 24;
    if (waAlertDue(wv, wcfg, await getState('wa_alert'), hr)) {
      await setState('wa_alert', { since: wv.since, at: new Date(now).toISOString() });
      const waiting = ((await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending'])).count) || 0; const why = waDownWhy(wv, wlink, await getState('pc_health'));
      await log({ direction: 'system', action: 'wa_alert', ok: false, error: str(why, 300), detail: { since: wv.since, downMin: wv.downMin, waiting } });
      await internalMail(c, '', '[WhatsApp] the team number is not connected', `<p><b>The team WhatsApp is not connected since ${cairo(new Date(wv.since))} (Cairo time)</b> – ${why.replace(/</g, '&lt;')}.</p><p>${waiting} message(s) are waiting; they go out by themselves when it is back. Until then no approval reaches a provider group and no provider answer is read.</p><p>Check the Chronic PC${wlink.pc ? ' (' + String(wlink.pc).replace(/</g, '&lt;') + ')' : ''}: switched on and awake, network, task ChronicWhatsApp running. One email per outage.</p>`).catch(() => {});
    }
  } catch (e) { await log({ direction: 'system', action: 'wa_alert', ok: false, error: str(errMsg(e), 300) }).catch(() => {}); }
  // 4d) (22q) the Chronic PC on battery: one email when it is unplugged and one more at 25 % (any hour – a laptop does not wait)
  try {
    const wlink = await getState('wa_link'); const pw = waPowerNow(wlink, now); const sent = await getState('pc_power_alert');
    if (pw && pw.ac && sent.level) await setState('pc_power_alert', {});
    const lvl = waPowerAlertDue(pw, sent);
    if (lvl) {
      await setState('pc_power_alert', { level: lvl, at: new Date(now).toISOString() });
      await log({ direction: 'system', action: 'pc_power_alert', ok: false, error: 'on battery ' + (pw.pct ?? '?') + ' %', detail: { level: lvl, pct: pw.pct } });
      await internalMail(c, '', `[Chronic PC] running on battery (${pw.pct ?? '?'} %) – plug the charger in`, `<p><b>The Chronic PC${wlink.pc ? ' (' + String(wlink.pc).replace(/</g, '&lt;') + ')' : ''} is running on its battery – ${pw.pct ?? '?'} % left.</b></p><p>Plug the charger in now. When the battery runs out the PC goes to sleep: the team WhatsApp, the i-CARE reader and the portal bridge stop, and WhatsApp may ask for a new QR (23 Dec 2026). At 10 % the WhatsApp link closes itself safely and starts again when the charger is back.</p><p>${lvl === 'low' ? 'Second and last email for this time on battery.' : 'One more email comes at 25 %.'}</p>`).catch(() => {});
    }
  } catch (e) { await log({ direction: 'system', action: 'pc_power_alert', ok: false, error: str(errMsg(e), 300) }).catch(() => {}); }
  // 4e) (22u) the Chronic PC out of memory for 4+ minutes: one email per episode, naming the program that holds it
  try {
    const h = await getState('pc_health'); const sent = await getState('pc_mem_alert');
    if (h.lowSince && h.low && now - Date.parse(h.at) <= 10 * 60000 && now - Date.parse(h.lowSince) >= 4 * 60000 && sent.since !== h.lowSince) {
      await setState('pc_mem_alert', { since: h.lowSince, at: new Date(now).toISOString() });
      const hog = pchHog(h);
      await log({ direction: 'system', action: 'pc_mem_alert', ok: false, error: 'out of memory' + (hog ? ' – ' + hog : ''), detail: { commitFreeMb: h.commitFreeMb } });
      await internalMail(c, '', '[Chronic PC] out of memory' + (hog ? ' – ' + hog : '') + ' – close it', `<p><b>The Chronic PC${h.pc ? ' (' + String(h.pc).replace(/</g, '&lt;') + ')' : ''} is out of memory</b> – ${h.commitFreeMb ?? '?'} MB free${hog ? ', <b>' + hog.replace(/</g, '&lt;') + '</b>' : ''}.</p><p>While the memory is full the team WhatsApp, the i-CARE reader, the portal bridge and the mail bridge stop working (on 23 Dec a Power BI refresh froze them for an hour). Close that program on the Chronic PC – heavy reports belong on another PC. The bridges are restarted by themselves once memory is free again.</p>`);
    }
  } catch (e) { await log({ direction: 'system', action: 'pc_mem_alert', ok: false, error: str(errMsg(e), 300) }).catch(() => {}); }
  // 6) one request = one ticket: certain duplicates among new tickets are merged (every 5 min)
  (out as any).merged = await dedupe(now).catch((e) => { console.warn('dedupe', errMsg(e)); return 0; });
  if (out.retaken || out.timedOut || out.resynced || out.bridgeAlert || (out as any).merged || (out as any).resumed || (out as any).cleared) await setState('sweep', { at: new Date().toISOString(), ...out });
  return out;
}
// ---------- arrival checks (rules engine) ----------
// Each rule gives ok / warn / fail / info with a reason; every rule run is logged (portal_sync_log action rule:<id>).
// The result is a Suggested Decision with confidence and the automation level that applies to it (Settings > Portal).
// Item-level checks (item codes vs past decisions, Sarwa rules) run in the app once the AI reader has read the files.
// Level 1 (fully automatic) is never executed here: it needs the admin's approval per rule and is OFF by default.
export const DEFAULT_LEVELS: Record<string, number> = { missing_docs: 2, approve: 2, reject: 2, partial: 3, duplicate: 3, medical_team: 3, review: 3 };
const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
function cycleOf(startDay: number, at: Date) {   // the member's monthly cycle that contains the request date
  const dim = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const on = (base: Date) => new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), Math.min(startDay, dim(base.getUTCFullYear(), base.getUTCMonth()))));
  let start = on(at); if (start > at) start = on(addMonths(at, -1));
  return { start: start.toISOString().slice(0, 10), next: on(addMonths(start, 1)).toISOString().slice(0, 10) };
}
async function runRules(no: string, requestId: string) {
  const { data: ev } = await db.from('events').select('d').eq('type', 'ticket.create').eq('t', no).maybeSingle();
  const d: any = ev?.d || {}; const p: any = d.portal || {};
  const { data: msgs } = await db.from('events').select('d').eq('t', no).eq('type', 'msg.in');
  const allAtts = (msgs || []).flatMap((m: any) => (m.d?.atts || [])), files = allAtts.filter((a: any) => a.path && a.source !== 'Sarwa');
  const lost = allAtts.filter((a: any) => a.failed && !a.path && a.source !== 'Sarwa' && !files.some((f: any) => f.portalId && f.portalId === a.portalId));   // it is on the portal, only not here: never "missing documents"
  const readableFiles = files.filter((a: any) => a.cls === 'readable');
  const { data: ctx } = await db.rpc('portal_member_context', { p_member: d.member || '', p_ticket: no, p_request: requestId });
  const cx: any = ctx || {}; const c: any = await config(); const levels = { ...DEFAULT_LEVELS, ...(c.levels || {}) };
  const checks: { id: string; name: string; result: 'ok' | 'warn' | 'fail' | 'info'; detail: string }[] = [];
  // R1 documents
  checks.push(files.length ? { id: 'R1', name: 'Documents present', result: readableFiles.length ? 'ok' : 'warn', detail: files.length + ' file(s) from the portal' + (readableFiles.length < files.length ? ', ' + (files.length - readableFiles.length) + ' not readable by the AI reader (Word / HEIC / other)' : '') }
    : lost.length ? { id: 'R1', name: 'Documents present', result: 'warn', detail: lost.length + ' file(s) are on the portal but could not be loaded here - open them on the portal' }
    : { id: 'R1', name: 'Documents present', result: 'fail', detail: 'No prescription or document on the portal for this request' });
  // R2 duplicate request: another open ticket or another open portal request for the same member
  const openT = (cx.open_tickets || []) as any[]; const openP = ((cx.portal_requests || []) as any[]).filter((r) => [1, 2, 3, 6, 9].includes(+r.status_code));
  checks.push(openT.length || openP.length ? { id: 'R2', name: 'Duplicate request', result: 'warn', detail: [openT.length ? 'open ticket(s) for this member: ' + openT.map((x) => x.no + ' (' + x.source + ', ' + x.status + ')').join(', ') : '', openP.length ? 'other open portal request(s): ' + openP.map((x) => '#' + x.request_id + ' ' + x.status).join(', ') : ''].filter(Boolean).join(' - ') }
    : { id: 'R2', name: 'Duplicate request', result: 'ok', detail: 'No other open request for this member' });
  // R3 recent decisions on the portal for the same member (possible repeat request)
  const done30 = ((cx.portal_requests || []) as any[]).filter((r) => [4, 5, 7, 8].includes(+r.status_code) && Date.parse(r.created) > Date.now() - 30 * 86400000);
  const forPapers = done30.length ? new Set((await closedForPapers({ requests: done30.map((r) => String(r.request_id)) }).catch(() => [])).map((x) => String(x.request_id))) : new Set<string>();   // closed until the papers came: no decision
  const recent = done30.filter((r) => !forPapers.has(String(r.request_id)));
  checks.push(recent.length ? { id: 'R3', name: 'Recent portal decision', result: 'warn', detail: recent.slice(0, 3).map((r) => '#' + r.request_id + ' ' + r.status + ' ' + String(r.created).slice(0, 10)).join(', ') + ' (last 30 days)' }
    : { id: 'R3', name: 'Recent portal decision', result: 'ok', detail: 'No decided request in the last 30 days' });
  // R4 Starting Day alignment for the member's policy holder
  if (p.startDay != null) {
    const at = new Date(p.createdAt || d.createdAt || Date.now()); const cy = cycleOf(+p.startDay, at);
    checks.push({ id: 'R4', name: 'Starting Day alignment', result: 'info', detail: `Starting Day ${p.startDay} (${p.startDaySrc || 'holder data'}): request ${at.toISOString().slice(0, 10)} falls in the cycle that starts ${cy.start}; the next cycle starts ${cy.next}. Treatment start = ${cy.start}.` });
  } else checks.push({ id: 'R4', name: 'Starting Day alignment', result: 'warn', detail: 'Starting Day not found for this policy holder - add it in Policy holders' });
  // R5 contract / eligibility: needs i-CARE (checked by the agent / the i-CARE helper)
  checks.push({ id: 'R5', name: 'Contract active / member eligible', result: 'info', detail: 'Check in i-CARE (button on the ticket); not available to the server' });
  // suggestion
  let s: { decision: string; reason: string; kind: string; confidence: number };
  if (!files.length && lost.length) s = { decision: 'Review', reason: lost.length + ' file(s) of this request could not be loaded here - open them on the portal', kind: 'review', confidence: 0 };
  else if (!files.length) s = { decision: 'Pending', reason: 'Missing documents', kind: 'missing_docs', confidence: 0.9 };
  else if (openT.length || openP.length) s = { decision: 'Review', reason: 'Possible duplicate - check ' + [...openT.map((x) => x.no), ...openP.map((x) => '#' + x.request_id)].join(', '), kind: 'duplicate', confidence: 0.6 };
  else s = { decision: 'Review', reason: 'Items are checked when the AI reader has read the prescription (item codes vs past decisions)', kind: 'review', confidence: 0 };
  const out = { at: new Date().toISOString(), requestId, checks, suggestion: { ...s, level: levels[s.kind] ?? 3 } };
  await insertEv('Portal rules', 'portal.rules', no, out);
  for (const ch of checks) await log({ direction: 'system', action: 'rule:' + ch.id, request_id: requestId, ticket: no, ok: ch.result !== 'fail', detail: { name: ch.name, result: ch.result, detail: ch.detail } });
  await log({ direction: 'system', action: 'suggestion', request_id: requestId, ticket: no, detail: out.suggestion });
  return { suggestion: out.suggestion, checks: checks.map((x) => x.id + ':' + x.result) };
}
// Backfill: files that were on the portal BEFORE the ticket was made (first import without files) are added as part of the
// original request - no "customer response", no reopen, no status change. Already stored file ids are skipped.
const addLateFiles = (q: Req & { attachments?: InlineAtt[] }, link: any) => backfillFiles({ ...q, attachments: lateFiles(link.att_ids, q.attachments || []) }, link);
async function backfillFiles(q: Req & { attachments?: InlineAtt[] }, link: any) {
  const id = String(q.request_id), no = link.ticket as string;
  const known = new Set<string>(link.att_ids || []);
  const fresh = (q.attachments || []).filter((a) => !known.has(String(a.id)));
  if (!fresh.length) return { added: 0, files: 0 };
  const atts = await saveInlineAtts(no, fresh);
  await insertEv('Portal sync', 'msg.in', no, { key: `portal:${id}:files:${fresh.map((a) => String(a.id)).sort().join(',').slice(0, 120)}`, initial: true, portal: true, backfill: true,
    channel: q.channel || '', fromName: q.individual_name || q.broker || '', fromEmail: q.broker_mail || '', to: '', cc: '', date: q.creation_date || new Date().toISOString(),
    subject: `Chronic Attach #${id} - documents on the portal`, text: `Documents of portal request #${id} (Broker attachments: ${fresh.filter((a) => a.source !== 'Sarwa').length}, Sarwa attachments: ${fresh.filter((a) => a.source === 'Sarwa').length}).`, atts });
  const stored = atts.filter((a: any) => a.path).length;
  await db.from('portal_links').update({ att_ids: attMarks([...known], fresh.filter((a) => a.content_base64 || a.staged)), synced_at: new Date().toISOString() }).eq('request_id', id);
  await log({ direction: 'in', action: 'backfill_files', request_id: id, ticket: no, ok: stored === fresh.length, detail: { files: fresh.length, stored }, error: stored === fresh.length ? null : (fresh.length - stored) + ' file(s) not stored' });
  return { added: stored, files: fresh.length };
}
// files of this request that are still not stored: the bridge downloads them again on its next full pass
async function wantAgain(id: string, q: Req) {
  if (!(q.attachments || []).some((a: any) => a.lost)) return [];
  const { data } = await db.from('portal_links').select('att_ids').eq('request_id', id).maybeSingle();
  return ((data?.att_ids || []) as string[]).filter((x) => x.startsWith('!')).map((x) => x.slice(1));
}
async function bridgeIngest(requests: (Req & { attachments?: InlineAtt[] })[], backfill = false) {
  const res = { created: 0, updated: 0, same: 0, skipped: 0, files: 0, errors: [] as string[], need: [] as string[] };
  const c = await config(); const attFn: AttFn = (no, list) => saveInlineAtts(no, list as InlineAtt[]);
  for (const q of requests || []) {
    try {
      const id = String(q.request_id); for (const a of q.attachments || []) if (isLost(a)) a.lost = true;
      let { data: link } = await db.from('portal_links').select('*').eq('request_id', id).maybeSingle();
      if (link && backfill) { const b = await backfillFiles(q, link); res.files += b.added; if (b.files) await runRules(link.ticket, id); ({ data: link } = await db.from('portal_links').select('*').eq('request_id', id).maybeSingle()); }
      const hash = await reqHash(q);
      if (link && link.last_hash === hash) {
        if (lateFiles(link.att_ids, q.attachments || []).length) { const b = await addLateFiles(q, { ...link, ticket: await finalTicket(link.ticket) }); res.files += b.added; await runRules(link.ticket, id); }   // a file that failed before
        await db.from('portal_links').update({ synced_at: new Date().toISOString() }).eq('request_id', id); res.same++; res.need.push(...await wantAgain(id, q)); continue;
      }
      const r = link ? await updateTicket(c, q, link, hash, attFn) : await createTicket(c, q, hash, attFn);
      (res as any)[r]++; res.need.push(...await wantAgain(id, q));
      if (r === 'created' || r === 'updated') { const { data: l2 } = await db.from('portal_links').select('ticket').eq('request_id', id).maybeSingle(); if (l2) await runRules(l2.ticket, id); }   // checks again on arrival and after an answer
    } catch (e) { res.errors.push(String(q.request_id) + ': ' + errMsg(e)); await log({ direction: 'in', action: 'bridge_ingest', request_id: String(q.request_id), ok: false, error: errMsg(e) }); }
  }
  const cur = await getState('cursor');
  await setState('cursor', { ...cur, lastRun: new Date().toISOString(), lastOk: res.errors.length ? cur.lastOk || null : new Date().toISOString(), lastError: res.errors[0] || null, last: res, via: 'browser' });
  if (res.created || res.updated || res.errors.length) await log({ direction: 'in', action: 'bridge_ingest', ok: !res.errors.length, detail: res, error: res.errors[0] || null });
  return res;
}
// Portal history: one row per portal request (any status), upserted by request id - re-running the import is safe
// ---------- Info Desk: Call Center requests (MCC-YYYY-NNNNN), 25 Nov 2026 ----------
// The Call Center creates and closes them; our team only sets Team Status (decision + comment) on the portal. One request =
// one ticket (mcc_links). Closed by the Call Center = the request left its list: a note, and the ticket closes when our team
// had already decided. Reopened / follow-up / new file from the Call Center = the ticket reopens with a note.
const MCC_REASON = 'Awaiting Call Center';
const mccS = (o: any, k: string, n = 300) => str(o?.[k], n).trim();
const mccLineId = async (no: string, l: any) => 'ml-' + (await sha256([no, l['From Status'], l['To Status'], l['Reason'], l['Team Action Status'], l['Team Comment'], l['Update by'], l['Update Date'], l._fileId || ''].join('|'))).slice(0, 20);
function mccInfo(q: any) {
  const r = q.row || {};
  return { requestNo: String(q.request_no), kind: q.kind === 'approval' ? 'approval' : 'chronic', memberId: mccS(r, 'Member Id'), memberName: mccS(r, 'Member Name'), mobile: phoneLocal(mccS(r, 'Mobile')),
    callType: mccS(r, 'Call Type'), currentStatus: mccS(r, 'Current Status'), teamStatus: mccS(r, 'Team Action Status'), teamComment: mccS(r, 'Team Comment', 1000), requestType: mccS(r, 'Request Type'),
    annex: mccS(r, 'Request Annex'), notes: mccS(r, 'Request Notes', 2000), priority: mccS(r, 'Request Priority'), plan: mccS(r, 'Plan Type'), policyHolder: mccS(r, 'Policy Holder'),
    policyNumber: mccS(r, 'Policy Number'), assignedTo: mccS(r, 'Assigned To'), effective: mccS(r, 'Effective Date'), expiry: mccS(r, 'Expiry Date'), memberSource: mccS(r, 'Member Source') };
}
// a Call Center line that is real new content (pure – tested): it has text, and it is not the Call Center closing its request
function mccRealLine(l: any) {
  const txt = ['Reason', 'Team Comment', 'Reply Mail'].map((k) => String((l && l[k]) || '').trim()).join('');
  return !!txt && !/^\s*closed\s*$/i.test(String((l && l['To Status']) || ''));
}
const mccLineText = (l: any) => `${l['Update Date'] || ''} – ${l['From Status'] || '-'} → ${l['To Status'] || '-'}${l['Reason'] ? ': ' + l['Reason'] : ''}${l['Team Action Status'] ? ' · team decision: ' + l['Team Action Status'] : ''}${l['Team Comment'] ? ' · ' + l['Team Comment'] : ''}${l['Reply Mail'] ? ' · reply mail: ' + l['Reply Mail'] : ''}${l['Update by'] ? ' (' + l['Update by'] + ')' : ''}`;
const cairo = (d = new Date()) => d.toLocaleString('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
async function ticketStatusOf(no: string) {
  const skip = await splitSkip([no]);   // a status set for the other person of a split ticket is not this ticket's status
  const { data: ups } = await db.from('events').select('id,d,ts').eq('t', no).eq('type', 'update').not('d->>status', 'is', null).order('ts', { ascending: false }).limit(1 + skip.size);
  const data = ((ups || []) as any[]).filter((e) => !skip.has(e.id));
  // (23b) a merge that opened this ticket again counts like a status change (else the auto-close would close it)
  const { data: mg } = await db.from('events').select('ts').eq('type', 'merge').eq('d->>into', no).eq('d->>reopen', 'true').order('ts', { ascending: false }).limit(1);
  if (mg && mg[0] && !(data && data[0] && Date.parse(data[0].ts) > Date.parse(mg[0].ts))) return 'Open';
  if (data && data[0]) return String(data[0].d.status);
  const { data: c } = await db.from('events').select('d').eq('t', no).eq('type', 'ticket.create').maybeSingle(); return String(c?.d?.status || 'Open');
}
async function bridgeMccIngest(list: any[]) {
  const c = await config(); const res = { created: 0, updated: 0, same: 0, watched: 0, errors: [] as string[] };
  for (const q of list || []) {
    const no = String(q.request_no || ''); if (!/^MCC-\d{4}-\d+$/.test(no)) { res.errors.push('bad request number'); continue; }
    try {
      const info = mccInfo(q); const lines = (q.timeline || []) as any[];
      for (const l of lines) l._id = await mccLineId(no, l);
      const files = ((q.files || []) as any[]).map((f) => ({ ...f, id: 'mcc-' + safe(String(f.id)), ...(isLost(f) ? { lost: true } : {}) }));
      const { data: link } = await db.from('mcc_links').select('*').eq('request_no', no).maybeSingle();
      // the bridge reads a Timeline only when the list row changed (fingerprint) or on the 10-minute full pass
      const tlRead = Array.isArray(q.timeline);
      // the same team decision twice on the Timeline (same status, comment, person, day = same line id) is a double post
      // (26 Nov 2026: CHR-000917's confirm did not recognise its own line) - counted and flagged, once a day per request
      const teamIds = lines.filter((l) => l['Team Action Status']).map((l) => l._id as string);
      if (tlRead && teamIds.length) {
        const doubles = teamIds.length - new Set(teamIds).size;
        await setState('mcc_tl:' + no, { at: new Date().toISOString(), rows: lines.length, team_lines: teamIds.length, identical_team_lines: doubles });
        if (doubles) { const { data: go } = await db.rpc('portal_try_lock', { p_key: 'mcc_double:' + no, p_secs: 20 * 3600 });
          if (go) await log({ direction: 'in', action: 'mcc_double_team_line', request_id: no, ticket: link?.ticket || null, ok: false, error: `${doubles + 1} identical team decisions on the portal Timeline of ${no} (same status, comment, person and day)` }); }
      }
      const hash = await sha256(JSON.stringify([info, (tlRead ? lines.map((l) => l._id) : [...(link?.line_ids || [])]).sort()]));   // files are part of their Timeline line
      // the Call Center is still working on it (Current Status Open): watched only, NOT a ticket (approved 25 Nov 2026)
      const isOpen = /^open$/i.test(info.currentStatus || '');
      if (!link && isOpen) {
        const { error: we } = await db.from('mcc_watch').upsert({ request_no: no, kind: info.kind, member_id: info.memberId || null, member_name: info.memberName || null, call_type: info.callType || null, request_type: [info.requestType, info.annex].filter(Boolean).join(' – ') || null, current_status: info.currentStatus, fp: q.fp || null, last_seen: new Date().toISOString() });
        if (we) throw new Error('watch list: ' + we.message);
        res.watched++; continue;
      }
      if (!link && !tlRead) { res.errors.push(no + ': timeline needed for a new ticket'); continue; }
      const { data: watched } = !link ? await db.from('mcc_watch').select('first_seen').eq('request_no', no).maybeSingle() : ({ data: null } as any);
      if (!link) {
        const { data: nt, error: e1 } = await db.rpc('portal_next_ticket'); if (e1 || !nt) throw new Error('ticket number: ' + (e1?.message || 'none'));
        const tno = (nt as any).no as string, seq = (nt as any).seq as number;
        const { error: e2 } = await db.from('mcc_links').insert({ request_no: no, ticket: tno, kind: info.kind, member_id: info.memberId || null, current_status: info.currentStatus, team_status: info.teamStatus || null, last_hash: '' });
        if (e2) { if (/duplicate|unique/i.test(e2.message)) { res.same++; continue; } throw new Error(e2.message); }
        const atts = await saveInlineAtts(tno, files as any);
        const created = new Date().toISOString();
        const tags = ['info_desk', 'mcc', info.kind, ...(info.callType ? [info.callType.toLowerCase()] : [])];
        await insertEv('Info Desk sync', 'ticket.create', tno, { no: tno, seq, source: 'callcenter', subject: `Info Desk ${no} – ${info.requestType || 'Call Center'}${info.annex ? ' – ' + info.annex : ''} – ${info.memberName}`.trim(),
          requester: { name: info.memberName, email: '', phone: info.mobile }, member: info.memberId, memberName: info.memberName, lang: 'AR', status: 'Open', priority: /urgent|high/i.test(info.priority) ? 'High' : 'Medium',
          type: info.kind === 'approval' ? 'Prior approval (Call Center)' : 'Call Center – chronic', group: c.group || 'Chronic review', agent: '', tags, ruleNames: [], createdAt: created, mcc: info, mobile: info.mobile });
        const text = [`Call Center request ${no} (${info.kind === 'approval' ? 'Approval – ' : 'Chronic – '}${info.callType === 'WP' ? 'WhatsApp to the Call Center' : info.callType === 'INCOMING' ? 'phone call to the Call Center' : info.callType})`,
          `Member: ${info.memberName} (${info.memberId})${info.mobile ? ' – mobile ' + info.mobile : ''}`, `Policy holder: ${info.policyHolder}${info.policyNumber ? ' – policy ' + info.policyNumber : ''}${info.plan ? ' – plan ' + info.plan : ''}`,
          `Request: ${info.requestType}${info.annex ? ' – ' + info.annex : ''} · priority ${info.priority || '-'} · assigned to ${info.assignedTo || '-'}`, info.notes ? 'Request notes: ' + info.notes : '',
          '', 'Request Timeline (portal):', ...lines.slice().reverse().map(mccLineText)].filter((x) => x !== '').join('\n');
        await insertEv('Info Desk sync', 'msg.in', tno, { key: `mcc:${no}:init`, initial: true, mcc: true, channel: info.callType, fromName: info.memberName, fromEmail: '', to: '', cc: '', date: created, subject: `Call Center request ${no}`, text, atts });
        if (info.teamStatus) {
          await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>Our team already answered on the portal:</b> ${info.teamStatus.replace(/</g, '&lt;')}${info.teamComment ? ' – ' + info.teamComment.replace(/</g, '&lt;') : ''}. Waiting for the Call Center to close the request.` });
          await insertEv('Info Desk sync', 'update', tno, { status: 'Pending', pendingReason: MCC_REASON });
        }
        if (watched) {   // it was with the Call Center (Open) and is now handed to us
          await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>Handed to the Chronic team (${String(info.currentStatus).replace(/</g, '&lt;')}) on ${cairo()}</b> – the Call Center had it since ${cairo(new Date(watched.first_seen))}.` });
          await db.from('mcc_watch').delete().eq('request_no', no);
        }
        if (!info.teamStatus && /pending/i.test(info.currentStatus || '')) {
          await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>The Call Center set it to ${String(info.currentStatus).replace(/</g, '&lt;')}</b> – waiting for the Call Center.` });
          await insertEv('Info Desk sync', 'update', tno, { status: 'Pending', pendingReason: MCC_REASON });
        }
        await db.from('mcc_links').update({ last_hash: hash, fp: q.fp || null, tl_read_at: new Date().toISOString(), line_ids: lines.map((l) => l._id), file_ids: attMarks([], files), synced_at: new Date().toISOString() }).eq('request_no', no);
        await log({ direction: 'in', action: 'mcc_create', request_id: no, ticket: tno, detail: { kind: info.kind, callType: info.callType, files: atts.length, teamStatus: info.teamStatus || null } });
        res.created++; continue;
      }
      // a file that failed before and is here now: added to the ticket quietly (its line was already shown)
      const lateF = lateFiles(link.file_ids, files);
      if (lateF.length) {
        const t2 = await finalTicket(link.ticket), at2 = await saveInlineAtts(t2, lateF as any);
        await insertEv('Info Desk sync', 'msg.in', t2, { key: `mcc:${no}:late:${lateF.map((f) => f.id).sort().join(',').slice(0, 120)}`, initial: true, mcc: true, backfill: true, channel: info.callType, fromName: 'Call Center', fromEmail: '', to: '', cc: '', date: new Date().toISOString(), subject: `File(s) of Call Center request ${no}`, text: 'File(s) that could not be loaded at first, loaded now.', atts: at2 });
        link.file_ids = attMarks(link.file_ids, lateF); await db.from('mcc_links').update({ file_ids: link.file_ids }).eq('request_no', no);
      }
      if (link.last_hash === hash && link.in_list) { await db.from('mcc_links').update({ fp: q.fp || link.fp || null, tl_read_at: (q.timeline || []).length ? new Date().toISOString() : link.tl_read_at, synced_at: new Date().toISOString() }).eq('request_no', no); res.same++; continue; }
      const tno = await finalTicket(link.ticket);
      const known = new Set<string>(link.line_ids || []), knownF = new Set<string>(link.file_ids || []);
      const newLines = lines.filter((l) => !known.has(l._id)); const newFiles = files.filter((f) => !knownF.has(f.id) && !knownF.has('!' + f.id));
      const ccLines = newLines.filter((l) => !l['Team Action Status']), teamLines = newLines.filter((l) => l['Team Action Status']);
      const st0 = await ticketStatusOf(tno); const closedHere = ['Closed', 'Resolved'].includes(st0);
      let reopen = '';
      if (!link.in_list) reopen = `Reopened by the Call Center on ${cairo()}`;
      // the Call Center status moved (list Current Status): handed to us / returned to the Call Center / Pending Info
      const prevSt = String(link.current_status || ''), nowSt = String(info.currentStatus || ''); let toCallCenter = '';
      if (nowSt && prevSt && nowSt.toLowerCase() !== prevSt.toLowerCase()) {
        if (isOpen) toCallCenter = `Returned to the Call Center (Open) on ${cairo()} – it comes back here when the Call Center hands it over again`;
        else if (/pending/i.test(nowSt)) toCallCenter = `The Call Center set it to ${nowSt.replace(/</g, '&lt;')} on ${cairo()} – waiting for the Call Center`;
        else if (!reopen) reopen = (/^open$/i.test(prevSt) ? 'Handed to the Chronic team' : 'Back from the Call Center') + ` (${nowSt.replace(/</g, '&lt;')}) on ${cairo()}`;
      }
      if (toCallCenter) {
        await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>${toCallCenter}</b>` });
        if (!closedHere) await insertEv('Info Desk sync', 'update', tno, { status: 'Pending', pendingReason: MCC_REASON });
        await log({ direction: 'in', action: 'mcc_to_callcenter', request_id: no, ticket: tno, detail: { from: prevSt, to: nowSt } });
      }
      if (ccLines.length || newFiles.length) {
        const atts = await saveInlineAtts(tno, newFiles as any);
        const real = newFiles.length > 0 || ccLines.some(mccRealLine);   // noReopen: the app never reopens a ticket for a status-only line
        await insertEv('Info Desk sync', 'msg.in', tno, { key: `mcc:${no}:${hash.slice(0, 16)}`, mcc: true, ...(real ? {} : { noReopen: true }),channel: info.callType, fromName: 'Call Center', fromEmail: '', to: '', cc: '', date: new Date().toISOString(), subject: `Follow-up from the Call Center – ${no}`, text: ['Follow-up from the Call Center:', ...ccLines.slice().reverse().map(mccLineText), newFiles.length ? `New file(s): ${newFiles.map((f) => f.file_name || f.id).join(', ')}` : ''].filter(Boolean).join('\n'), atts });
        // only REAL new content reopens a ticket: a line with text (reason / comment / reply mail) that is not the Call Center closing
        // its own request, or a new file. 28 Nov 2026: 27 of 34 reopens were status-only lines such as 'In Progress → Closed (…)'.
        if (real && !reopen && !isOpen && !toCallCenter) reopen = `Follow-up from the Call Center on ${cairo()}`;   // while Open it is still the Call Center's work
        if (!real && closedHere) await log({ direction: 'in', action: 'mcc_status_only', request_id: no, ticket: tno, detail: { lines: ccLines.length } });   // recorded, not reopened
      }
      for (const l of teamLines) {   // a team decision on the portal that did not come from this ticket's reply box
        const { data: ours } = await db.from('portal_outbox').select('id').eq('request_id', no).eq('status', 'sent').ilike('job->>text', `%${String(l['Team Comment'] || '').slice(0, 40).replace(/[%_]/g, '')}%`).limit(1);
        if (!ours || !ours.length) await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>Team decision recorded on the portal</b>${l['Update by'] ? ' by ' + String(l['Update by']).replace(/</g, '&lt;') : ''}: ${String(l['Team Action Status']).replace(/</g, '&lt;')}${l['Team Comment'] ? ' – ' + String(l['Team Comment']).replace(/</g, '&lt;') : ''}` });
      }
      if (reopen) {
        await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>${reopen}</b> – the ticket is open again in Info Desk.` });
        if (closedHere || st0 === 'Pending') await insertEv('Info Desk sync', 'update', tno, { status: 'Open' });
        await log({ direction: 'in', action: link.in_list ? 'mcc_followup' : 'mcc_reopened', request_id: no, ticket: tno, detail: { lines: ccLines.length, files: newFiles.length } });
      }
      await insertEv('Info Desk sync', 'mcc.update', tno, { mcc: info });
      await db.from('mcc_links').update({ last_hash: hash, fp: q.fp || null, tl_read_at: (q.timeline || []).length ? new Date().toISOString() : link.tl_read_at, in_list: true, closed_at: null, current_status: info.currentStatus, team_status: info.teamStatus || null, line_ids: [...new Set([...known, ...lines.map((l) => l._id)])], file_ids: attMarks([...knownF], files), synced_at: new Date().toISOString() }).eq('request_no', no);
      res.updated++;
    } catch (e) { res.errors.push(no + ': ' + errMsg(e)); await log({ direction: 'in', action: 'mcc_ingest', request_id: no, ok: false, error: errMsg(e) }); }
  }
  return res;
}
// the Call Center lists as read now (complete): a request that left them was closed by the Call Center
async function bridgeMccReconcile(openNos: string[], b: any = {}) {
  const set = new Set((openNos || []).map(String));
  const keepWaiting = papersMode(await config()).pendingClose === 'on';
  const links = await allPages(() => db.from('mcc_links').select('request_no,ticket,in_list,team_status').order('request_no')); const linked = new Set(links.map((l) => l.request_no));
  const wd = await allPages(() => db.from('mcc_watch').select('request_no').order('request_no')); const watchedNos = new Set((wd as any[]).map((w) => w.request_no));
  const gone = [...watchedNos].filter((x) => !set.has(x)); if (gone.length) await db.from('mcc_watch').delete().in('request_no', gone);   // closed by the Call Center while Open
  const missing = [...set].filter((x) => !linked.has(x) && !watchedNos.has(x)); let closed = 0;
  for (const l of links.filter((x) => x.in_list && !set.has(x.request_no))) {
    const tno = await finalTicket(l.ticket); const st0 = await ticketStatusOf(tno);
    await db.from('mcc_links').update({ in_list: false, closed_at: new Date().toISOString() }).eq('request_no', l.request_no);
    const waits = keepWaiting && /^pending/i.test(String(l.team_status || '')) && st0 === 'Pending';   // (27 Dec 2026) we asked for something: our ticket goes on waiting, it was closed here before
    const close = !!l.team_status && !waits && !['Closed', 'Resolved'].includes(st0);
    await insertEv('Info Desk sync', 'note', tno, { auto: true, html: `<b>Closed by the Call Center on ${cairo()}</b>${close ? ' – our team had answered (' + String(l.team_status).replace(/</g, '&lt;') + '), so the ticket is closed here too.' : waits ? ' – we had answered Pending, so this ticket stays Pending here. It opens again when the Call Center reopens the request; close it by hand if nothing more is expected.' : ['Closed', 'Resolved'].includes(st0) ? '.' : ' – our team has not answered it on the portal; the ticket stays open here for the team.'}` });
    if (close) await insertEv('Info Desk sync', 'update', tno, { status: 'Closed' });
    await log({ direction: 'in', action: 'mcc_closed', request_id: l.request_no, ticket: tno, detail: { closedTicket: close } }); closed++;
  }
  const watching = [...watchedNos].filter((x) => set.has(x)).length;
  await setState('mcc_reconcile', { at: new Date().toISOString(), portal_open: set.size, with_ticket: set.size - missing.length - watching, watching, missing, closed_now: closed, closed_while_open: gone.length, shown: b.shown || null, pages: b.pages ?? null, timelines: b.timelines ?? null, secs: b.secs ?? null });
  return { portal_open: set.size, missing, closed, watching };
}

async function bridgeHistory(rows: any[]) {
  const clean = (rows || []).filter((r) => r && /^\d{1,12}$/.test(String(r.request_id || ''))).slice(0, 2000).map((r) => ({
    request_id: String(r.request_id), individual_number: str(r.individual_number, 20) || null, individual_name: str(r.individual_name, 200) || null,
    policy_holder: str(r.policy_holder, 200) || null, contract_no: str(r.contract_no, 40) || null, channel: str(r.channel, 40) || null,
    creation_user: str(r.creation_user, 120) || null, broker: str(r.broker, 200) || null, broker_mail: str(r.broker_mail, 200) || null,
    status_code: Number.isFinite(+r.status_code) ? +r.status_code : null, status_name: str(r.status_name, 60) || null,
    chronic_date: /^\d{4}-\d{2}-\d{2}$/.test(String(r.chronic_date || '')) ? r.chronic_date : null, creation_date: r.creation_date || null,
    assign_to: str(r.assign_to, 120) || null, source: str(r.source || 'chronic-attach', 40), updated_at: new Date().toISOString(),
  }));
  if (!clean.length) return { upserted: 0 };
  const { error } = await db.from('portal_history').upsert(clean, { onConflict: 'request_id' });
  if (error) throw new Error(error.message);
  return { upserted: clean.length };
}
// (23a) the database returns at most 1,000 rows per request, whatever the limit says: ask for the ids we need, 200 at a time, or
// page through. A failed read throws – it must never look like "no rows" (that would report every request as missing)
async function inChunks(table: string, cols: string, key: string, ids: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 200) { const { data, error } = await db.from(table).select(cols).in(key, ids.slice(i, i + 200)); if (error) throw new Error(error.message); out.push(...(data || [])); }
  return out;
}
async function allPages(q: () => any): Promise<any[]> {   // q() must be ordered by a unique column
  const out: any[] = [];
  for (let a = 0; a < 200000; a += 1000) { const { data, error } = await q().range(a, a + 999); if (error) throw new Error(error.message); out.push(...(data || [])); if ((data || []).length < 1000) break; }
  return out;
}
// closed for papers and the ticket still waits: the bridge looks at them now and then, in case the client answers on the closed request itself
// Worked out every 30 minutes (each request is looked at every 6 hours); every waiting ticket counts, the ones already answered do not take a place
async function papersWatch(): Promise<string[]> {
  const kept = await getState('papers_watch'), now = Date.now(); if (kept.at && now - Date.parse(kept.at) < 30 * 60000) return kept.list || [];
  const rows = await allPages(() => db.from('portal_outbox').select('id,ticket,request_id').eq('status', 'sent').eq('job->>close', 'true').gte('sent_at', new Date(now - 30 * DAY).toISOString()).order('id'));
  const M = new Map<string, string>(); for (const r of rows) M.set(String(r.request_id), r.ticket);
  const all = [...M], out: string[] = []; let i = 0;
  for (; i < all.length && Date.now() - now < 10000; i += 10) for (const id of await Promise.all(all.slice(i, i + 10).map(async ([id, t]) => (await waitsForClient(await finalTicket(t)) ? id : '')))) if (id) out.push(id);
  if (i < all.length) { const left = new Set(all.slice(i).map(([id]) => id)); out.push(...((kept.list || []) as string[]).filter((x) => left.has(x))); await log({ direction: 'system', action: 'papers_watch', ok: false, error: 'only ' + i + ' of ' + all.length + ' closed requests were looked at in time' }); }
  await setState('papers_watch', { at: new Date(now).toISOString(), list: out }); return out;
}
// (30h, 30 Dec 2026) files on a Call Center reply: the portal's Team Status form has no place for a file, so the comment carries one protected
// link. The app uploads the files first (hd/mccfile/<reply id>/…), this makes the link, and only then the reply is queued: no link = no reply.
export const mccFilesOn = (c: any) => c.mccFiles !== false;
export const MCC_LINK_DAYS = 14;
async function mccLinkMake(b: any, actor: string) {
  const id = String(b.id || ''), ticket = String(b.ticket || ''), no = String(b.request || ''), said = Array.isArray(b.files) ? b.files.slice(0, 51) : [];
  if (!/^pd_[a-z0-9]{6,40}$/.test(id) || !said.length || said.length > 50) return { error: 'bad file list' };
  const { data: l } = await db.from('mcc_links').select('request_no,ticket,member_id').eq('request_no', no).maybeSingle();
  if (!l) return { error: 'Not a Call Center request' };
  let at = ticket; if (l.ticket !== at) { const root = async (x: string) => (await mergedInto(x)) || x; if ((await root(l.ticket)) !== (await root(at))) return { error: 'This request belongs to another ticket' }; }
  const card = String(l.member_id || '').replace(/\D/g, ''); if (card.length < 8) return { error: 'This request has no card number, so the link cannot be protected. Send the text without the file.' };
  const { data: sent, error: qe } = await db.from('portal_outbox').select('id').eq('id', id).maybeSingle(); if (qe) return { error: qe.message };
  if (sent) return { error: 'This reply is already queued' };   // its link is in its text: never changed afterwards
  const dir = `${HD}/mccfile/${id}`, { data: have, error } = await db.storage.from(BUCKET).list(dir, { limit: 200 }); if (error) return { error: 'the files could not be checked: ' + error.message };
  const files = [];
  for (const f of said) {
    const path = String(f?.path || ''), name = path.slice(dir.length + 1), o = (have || []).find((x: any) => x.name === name) as any;
    if (!path.startsWith(dir + '/') || !name || name.includes('/') || !o) return { error: 'the file ' + str(f?.name, 80) + ' was not uploaded' };
    const size = +(o.metadata?.size ?? 0); if (!size || (+f.size && size !== +f.size)) return { error: 'the file ' + str(f?.name, 80) + ' was not uploaded completely' };
    files.push({ name: str(f.name, 160) || name, size, mime: str(o.metadata?.mimetype, 100), path });
  }
  const token = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const { error: e2 } = await db.from('mcc_file_link').upsert({ job_id: id, ticket, request_no: no, member: card, token_hash: await sha256(token), files, created_by_name: actor, expires_at: new Date(Date.now() + MCC_LINK_DAYS * DAY).toISOString() }, { onConflict: 'job_id' });
  if (e2) return { error: 'the link was not made: ' + e2.message };
  await log({ direction: 'system', action: 'mcc_file_link', ok: true, actor, request_id: no, ticket, detail: { job: id, files: files.length } });
  return { ok: true, url: DLV_PAGE + '#f.' + token, days: MCC_LINK_DAYS };
}
async function mccFilesHealth(c: Cfg, now: number) {
  const since = new Date(now - DAY).toISOString();
  const { data: made, error } = await db.from('mcc_file_link').select('id').gte('created_at', since).limit(1000); if (error) throw new Error(error.message);
  const { data: op, error: e2 } = await db.from('mcc_file_open').select('what,link_id').gte('at', since).limit(5000); if (e2) throw new Error(e2.message);
  const n = (w: string) => ((op || []) as any[]).filter((x) => x.what === w), shut = new Set([...n('locked'), ...n('stopped')].map((x) => x.link_id)).size;
  return `<p>Files on Call Center replies (protected link): <b>${mccFilesOn(c) ? 'on' : 'off'}</b> · last 24 h: ${(made || []).length} link(s) made, ${n('opened').length} opening(s), ${n('wrong').length + n('locked').length} wrong tries${shut ? ` · <b>${shut} locked or stopped</b>` : ''}</p>`;
}
const papersMode = (c: any) => ({ pendingClose: ['test', 'on'].includes(c.pendingClose) ? c.pendingClose : 'off', pendingCloseCards: ((c.pendingCloseCards || []) as unknown[]).map(String) });
async function papersHealth(c: Cfg, now: number) {
  const m = papersMode(c), L = await closedForPapers({ days: 30 }), day = L.filter((r) => Date.parse(r.sent_at) > now - DAY).length;
  const { count } = await db.from('portal_sync_log').select('id', { count: 'exact', head: true }).eq('action', 'papers_joined').eq('ok', true).gte('at', new Date(now - DAY).toISOString());
  return `<p>Pending closes the portal request: <b>${m.pendingClose === 'on' ? 'on' : m.pendingClose === 'test' ? 'test cards only' : 'off'}</b> · last 24 h: ${day} closed until the papers come, ${count || 0} new request(s) joined their ticket</p>`;
}
async function bridgeReconcile(openIds: string[], b: any = {}) {
  const set = new Set((openIds || []).map(String));
  const linked = new Set((await inChunks('portal_links', 'request_id', 'request_id', [...set])).map((l: any) => String(l.request_id)));
  const { count: linksN } = await db.from('portal_links').select('request_id', { count: 'exact', head: true });
  const missing = [...set].filter((id) => !linked.has(id));
  const openLinks = await allPages(() => db.from('portal_links').select('request_id').in('status_code', [1, 2, 3, 6, 9]).order('request_id'));
  const extra = openLinks.map((l: any) => String(l.request_id)).filter((id: string) => !set.has(id));
  // "Portal vs Sarwa Chronic" counter (Settings > Portal): what the portal shows, what was read, what has a ticket here
  const prev = await getState('reconcile'); const now = new Date().toISOString();
  const shown = Number.isFinite(+b.portal_shown) && b.portal_shown !== null ? +b.portal_shown : null, read = Number.isFinite(+b.rows_read) ? +b.rows_read : set.size;
  const problem = missing.length > 0 || (shown != null && shown !== read);
  await setState('reconcile', { at: now, portal_shown: shown, rows_read: read, portal_open: set.size, with_ticket: set.size - missing.length, missing, ingest_errors: (b.ingest_errors || []).slice(0, 20),
    cards: b.cards && typeof b.cards === 'object' ? b.cards : {}, closed_elsewhere: extra.slice(0, 50), problem_since: problem ? (prev.problem_since || now) : null });
  await log({ direction: 'system', action: 'reconcile', ok: !problem, detail: { portal_shown: shown, rows_read: read, portal_open: set.size, linked: linksN ?? linked.size, missing: missing.length, missing_ids: missing.slice(0, 20), closed_elsewhere: extra.length } });
  return { portal_open: set.size, linked: linksN ?? linked.size, missing_tickets: missing, closed_on_portal_still_open_here: extra, waiting_for_papers: await papersWatch().catch((e) => { console.warn('papers watch', errMsg(e)); return []; }) };
}
async function bridgeHealth(b: any) {
  const ok = !!b.ok, now = new Date().toISOString(); const prev = await getState('health');
  const acc = { account: b.account === 'backup' ? 'backup' : 'main', backup: b.backup === true };   // (27 Dec 2026) the account in use on the PC, and whether a second one is saved there
  await setState('health', { ok, loggedIn: !!b.loggedIn, pageOk: !!b.pageOk, at: now, error: b.error || null, pc: str(b.pc, 120), ...acc, alerted: (prev as any).alerted || null });
  if (!ok) {
    await log({ direction: 'system', action: 'health', ok: false, error: str(b.error, 400), detail: { loggedIn: !!b.loggedIn, pageOk: !!b.pageOk } });
    const c = await config();
    const to = c.alertTo || ((await db.from('profiles').select('email').eq('role', 'admin').eq('active', true)).data || []).map((p: any) => p.email).filter(Boolean).join('; ');
    if (to && (!(prev as any).alerted || Date.now() - Date.parse((prev as any).alerted) > 3600000)) {
      await setState('health', { ok, loggedIn: !!b.loggedIn, pageOk: !!b.pageOk, at: now, error: b.error || null, pc: str(b.pc, 120), ...acc, alerted: now });
      const outId = 'out_portal_' + Date.now().toString(36) + rand(4);
      await db.from('outbox').insert({ id: outId, ticket: '', status: 'queued', job: { outId, ticket: '', to, cc: '', replyAll: false, subject: '[Portal bridge] health check failed', html: `<p>The portal bridge on the Outlook PC reported a problem: <b>${String(b.error || 'unknown').replace(/</g, '&lt;')}</b>.</p>${b.loggedIn ? '' : `<p>Portal account in use: <b>${acc.account}</b>. ${acc.account === 'backup' || acc.backup ? `The other account is ready: Admin › Portal › “Use the ${acc.account === 'backup' ? 'main' : 'backup'} account”. Find out first why this one was refused.` : 'No backup account is saved on the PC.'}</p>`}<p>Signed in: ${!!b.loggedIn}. Page structure OK: ${!!b.pageOk}. Check the bridge PC: Chrome signed in to the portal, the page layout unchanged, and the portal account valid.</p>`, replyToMid: '', attachments: [], attachmentNames: [], attachmentCids: [], mailbox: c.mailbox || 'Chronic@sarwa.life', queuedBy: 'Portal bridge', queuedAt: now, internal: true } });
    }
  }
  return { ok: true };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  let usr = '', act = '';
  try {
    const u = new URL(req.url); if (u.searchParams.get('stage')) return await stageUpload(req, u);   // one large file, raw bytes
    const body = await req.json().catch(() => ({}));
    const who = await caller(req);
    if (!who) return json({ error: 'Please sign in again.' }, 401);
    act = str(body.action, 40); if (who.kind === 'user') usr = who.name || 'user';
    if (who.kind === 'token' && !who.admin && !tokenMay(String(body.action || ''))) {
      await log({ direction: 'system', action: 'token_refused', ok: false, error: 'bridge token used for ' + String(body.action || 'nothing').slice(0, 40) }).catch(() => null);
      return json({ error: 'The bridge token cannot do this – sign in as an Admin.' }, 403);
    }
    const c = await config();
    switch (body.action) {
      case 'status': await sweep(c).catch(() => null); return json({ ok: true, ...(await statusOf(c)) });
      case 'sweep': { if (!isAdmin(who)) return json({ error: 'Admin only' }, 403); return json({ ok: true, sweep: await sweep(c, true) }); }
      case 'smo_report': {   // SMO & cost avoided (dashboard): Supervisor / Admin only; every view / export is in the audit log
        if (!isSupervisor(who)) return json({ error: 'Supervisor or Admin only' }, 403);
        const from = /^\d{4}-\d{2}-\d{2}/.test(String(body.from || '')) ? String(body.from) : new Date(Date.now() - 365 * DAY).toISOString();
        const to = /^\d{4}-\d{2}-\d{2}/.test(String(body.to || '')) ? String(body.to) : new Date(Date.now() + DAY).toISOString();
        await log({ direction: 'system', action: body.export ? 'smo_report_export' : 'smo_report_view', ok: true, actor: who.kind === 'user' ? who.name : 'token', detail: { from, to } });
        const R = await smoReport(from, to); const cfg = await getState('smo_report');
        return json({ ok: true, from, to, ...R, config: { to: cfg.to || '', lastMonth: cfg.lastMonth || '' }, smoAddress: (await getState('smo_settings')).address || 'smo@' + SMO_DOMAIN });
      }
      case 'smo_import': {   // the old SMO register, once (admin / token): no ticket link, duplicates refused by import_key
        if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 500);
        const S = (v: unknown, n = 300) => (v == null || v === '' ? null : String(v).slice(0, n));
        const ST = ['Draft', 'Sent to SMO', 'Waiting for SMO', 'SMO replied', 'Closed'], OC = ['', 'Accepted after SMO', 'Rejected after SMO', 'Member refused SMO', 'Issued without SMO'];
        const clean = rows.filter((r: any) => /^register:/.test(String(r.import_key || ''))).map((r: any) => ({ ticket: null, member: S(r.member, 12), mobile: S(r.mobile, 15), condition: S(r.condition, 200), reason: smoCanonReason(S(r.reason, 120)), provider: S(r.provider, 60), channel: 'Register', doctor: S(r.doctor, 120), specialty: S(r.specialty, 120),
          status: ST.includes(r.status) ? r.status : 'Sent to SMO', outcome: OC.includes(r.outcome) ? r.outcome : '', member_status: S(r.member_status, 80) || '', sent_at: S(r.sent_at, 30), replied_at: S(r.replied_at, 30), handler: S(r.handler, 60), notes: S(r.notes, 1000), source: 'register', import_key: S(r.import_key, 120), created_by: 'Register import', updated_by: 'Register import' }));
        // 1 Dec 2026: the same case already on a ticket (same card, within 60 days, not imported yet) gets the register's values in its
        // EMPTY fields (nothing typed or read from the emails is overwritten) – one row per case
        const { data: onTk } = await db.from('smo_cases').select('*').is('joined_into', null).not('ticket', 'is', null).is('import_key', null).in('member', clean.map((r: any) => r.member).filter(Boolean)).limit(500);
        const used = new Set<number>(); const fresh: any[] = []; let merged = 0;
        for (const r of clean) {
          const t0 = Date.parse(r.sent_at || '') || 0;
          const hit = ((onTk || []) as any[]).filter((x) => x.member === r.member && !used.has(x.id) && Math.abs((Date.parse(x.sent_at || x.created_at) || 0) - t0) <= SMO_SAME_CASE_DAYS * DAY)
            .sort((a, b) => Math.abs((Date.parse(a.sent_at || a.created_at) || 0) - t0) - Math.abs((Date.parse(b.sent_at || b.created_at) || 0) - t0))[0];
          if (!hit) { fresh.push(r); continue; }
          used.add(hit.id); merged++;
          if (body.dryRun) continue;
          const ch: Record<string, unknown> = { import_key: r.import_key, updated_by: 'Register import' };
          for (const k of ['mobile', 'condition', 'reason', 'provider', 'doctor', 'specialty', 'member_status', 'handler', 'notes', 'replied_at']) if (r[k] != null && r[k] !== '' && (hit[k] == null || hit[k] === '')) ch[k] = r[k];
          if (r.outcome && !hit.outcome) ch.outcome = r.outcome;
          const { error: e2 } = await db.from('smo_cases').update(ch).eq('id', hit.id); if (e2) return json({ error: e2.message }, 400);
        }
        if (body.dryRun) { const { data: have } = await db.from('smo_cases').select('import_key').in('import_key', fresh.map((c: any) => c.import_key)); return json({ ok: true, dryRun: true, rows: clean.length, already: (have || []).length, joinsTicketCase: merged }); }
        const { data, error } = await db.from('smo_cases').upsert(fresh, { onConflict: 'import_key', ignoreDuplicates: true }).select('id');
        if (error) return json({ error: error.message }, 400);
        await log({ direction: 'system', action: 'smo_import', ok: true, actor: who.kind === 'user' ? who.name : 'token', detail: { sent: clean.length, inserted: (data || []).length, merged } });
        return json({ ok: true, rows: clean.length, inserted: (data || []).length, merged });
      }
      case 'report_send_now': {   // "Send now" (AML / SMO): Supervisor / Admin; the saved internal recipients; nothing else changes
        if (!isSupervisor(who)) return json({ error: 'Supervisor or Admin only' }, 403);
        const kind = body.kind === 'smo' ? 'smo' : 'aml';
        if (body.status) return json({ ok: true, sends: await manualSendStatus(kind) });
        const r = await manualSend(c, kind, who, body);
        return json(r, r.error ? 400 : 200);
      }
      case 'smo_backfill': {   // the SMO cases of the tickets that already had SMO emails (admin): dryRun shows what would be written
        if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
        const { data: tk } = await db.from('events').select('t').in('type', ['msg.in', 'msg.out']).not('t', 'is', null).or(`d->>fromEmail.ilike.%@${SMO_DOMAIN}%,d->>to.ilike.%@${SMO_DOMAIN}%,d->>cc.ilike.%@${SMO_DOMAIN}%`).limit(5000);
        const finals = [...new Set(await Promise.all([...new Set(((tk || []) as any[]).map((r) => r.t))].map((t) => finalTicket(t))))];
        const banners = await smoBanners(); const out: any[] = [];
        for (const t of finals) out.push(await smoRebuild(t, banners, { dryRun: !!body.dryRun }));
        if (!body.dryRun) await log({ direction: 'system', action: 'smo_backfill', ok: true, actor: who.kind === 'user' ? who.name : 'token', detail: { tickets: finals.length } });
        return json({ ok: true, dryRun: !!body.dryRun, tickets: finals.length, cases: out });
      }
      case 'smo_case_close': {   // an Admin closes an SMO case by hand (it reopens only for real new content after this)
        if (!isSupervisor(who)) return json({ error: 'Supervisor or Admin only' }, 403);
        const t = String(body.ticket || ''); const at = nowIso();
        const { data: u, error } = await db.from('smo_cases').update({ status: 'Closed', manual_close_at: at, updated_by: who.kind === 'user' ? who.name : 'token', notes: body.reason ? String(body.reason).slice(0, 300) : undefined }).eq('ticket', t).select('id').maybeSingle();
        if (error || !u) return json({ error: error ? error.message : 'No SMO case on ' + t }, 400);
        await insertEv(who.kind === 'user' ? who.name : 'Admin', 'note', t, { auto: true, html: '<b>SMO case closed by hand</b>' + (body.reason ? ': ' + String(body.reason).replace(/</g, '&lt;').slice(0, 300) : '') });
        return json({ ok: true });
      }
      case 'smo_report_config': {   // the monthly report's internal address (admin)
        if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
        const to = String(body.to || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
        if (to.some((x) => !/^[^@\s]+@sarwa\.(life|insurance)$/i.test(x))) return json({ error: 'Internal addresses only (@sarwa.life / @sarwa.insurance)' }, 400);
        const cur = await getState('smo_report'); await setState('smo_report', { ...cur, to: to.join('; '), setBy: who.kind === 'user' ? who.name : 'token', setAt: nowIso() });
        await log({ direction: 'system', action: 'smo_report_config', ok: true, detail: { recipients: to.length } });
        return json({ ok: true, to: to.join('; ') });
      }
      case 'docreq_config': {   // requests without documents: mode off | suggest | auto, wait, daily limit, texts (admin changes)
        const cur = { ...DOCREQ_DEFAULT, ...(await getState('docreq')) } as any;
        if (body.set) {
          if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
          const mode = ['off', 'suggest', 'auto'].includes(body.mode) ? body.mode : cur.mode;
          const nx = { ...cur, mode, graceMin: Math.max(5, Math.min(120, Math.round(+body.graceMin || cur.graceMin))), dailyLimit: Math.max(1, Math.min(50, Math.round(+body.dailyLimit || cur.dailyLimit))),
            ...(typeof body.html === 'string' && body.html.length < 20000 ? { html: body.html } : {}), ...(typeof body.sig === 'string' && body.sig.length < 20000 ? { sig: body.sig } : {}),
            since: cur.since || nowIso(), setBy: who.kind === 'user' ? who.name : 'token', setAt: nowIso() };
          if (mode === 'auto' && !nx.html) return json({ error: 'Save the texts first' }, 400);
          await setState('docreq', nx);
          await log({ direction: 'system', action: 'docreq_config', ok: true, detail: { mode, graceMin: nx.graceMin, dailyLimit: nx.dailyLimit, from: cur.mode } });
        }
        const v = { ...DOCREQ_DEFAULT, ...(await getState('docreq')) } as any;
        const { count } = await db.from('outbox').select('id', { count: 'exact', head: true }).like('id', 'out_docreq_%').gte('created_at', new Date(Date.now() - DAY).toISOString());
        return json({ ok: true, mode: v.mode, graceMin: v.graceMin, dailyLimit: v.dailyLimit, since: v.since || '', textsSaved: !!v.html, setBy: v.setBy || '', setAt: v.setAt || '', sentToday: count || 0 });
      }
      case 'aml_report_config': {   // the AML report: internal address + threshold (anyone signed in reads, an admin changes)
        const cur = await getState('aml_report');
        if (body.set) {
          if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
          const to = String(body.to || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
          if (to.some((x) => !/^[^@\s]+@sarwa\.(life|insurance)$/i.test(x))) return json({ error: 'Internal addresses only (@sarwa.life / @sarwa.insurance)' }, 400);
          const th = Math.max(1, Math.min(50, Math.round(+body.threshold || 10)));
          await setState('aml_report', { ...cur, to: to.join('; '), threshold: th, setBy: who.kind === 'user' ? who.name : 'token', setAt: nowIso() });
          await log({ direction: 'system', action: 'aml_report_config', ok: true, detail: { recipients: to.length, threshold: th } });
        }
        const v = await getState('aml_report');
        if (body.preview) {   // admin: what the monthly email would contain now (the rows, as the CSV has them) – nothing is sent
          if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
          const rows = await amlReportRows(+v.threshold > 0 ? +v.threshold : 10); return json({ ok: true, columns: AML_COLS.map((x) => x[1]), rows });
        }
        return json({ ok: true, to: v.to || '', threshold: +v.threshold || 10, lastMonth: v.lastMonth || '', lastSentAt: v.lastSentAt || '', lastRows: v.lastRows ?? null, night: await getState('aml_night') });
      }
      case 'health_report': {   // read only: what the daily check would list now (error kinds of 24 h, new ones marked)
        if (!isAdmin(who)) return json({ error: 'Admin only' }, 403);
        const now = Date.now(); const h = await healthHtml(now);
        return json({ ok: true, ...h, list: h.list.map((k) => ({ kind: k.kind, n: k.n, fresh: k.fresh, tickets: k.tickets.slice(0, 10) })) });
      }

      // every signed-in app (about every 2 minutes) and the scheduler: send what is queued, take in new requests when due.
      // In browser mode Supabase cannot reach the portal, so the bridge PC does all of it; the server only waits.
      case 'tick': {
        if (c.mode === 'off') return json({ ok: true, off: true, dryRun: c.dryRun !== false });
        await sweep(c).catch(() => null);   // stuck / timed-out replies are handled even while the bridge PC is down
        if (!serverReaches(c)) {
          // the sync light every open app shows: last bridge report, replies waiting, portal requests without a ticket
          const h = await getState('health'); const rc = await getState('reconcile');
          const { count: waiting } = await db.from('portal_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending']);
          const mr = await getState('mcc_reconcile');
          const sync = { at: h.at || null, problem: bridgeProblem(c, h, Date.now()), waiting: waiting || 0, missing: (rc.missing || []).length + (mr.missing || []).length, checkedAt: rc.at || null, infoDesk: mr.at ? { open: mr.portal_open, missing: (mr.missing || []).length, watching: mr.watching || 0, at: mr.at } : null, mail: await mailHealth(), icare: { ...(await getState('icare_health')), auto: await getState('icare_auto'), problem: icareProblem(await getState('icare_health'), Date.now()), otp: otpPublic(await otpRead()) } };
          return json({ ok: true, browser: true, dryRun: c.dryRun !== false, liveAll: (c as any).liveAll === true, liveRequests: (c as any).liveRequests || [], ...papersMode(c), mccFiles: mccFilesOn(c), sync });
        }
        const out = c.dryRun !== false ? { dryRun: true } : await pushOut(c);   // dry run pauses OUT only; requests still come IN
        let inn: unknown = null; try { inn = await syncIn(c, false); } catch (e) { inn = { error: errMsg(e) }; }
        return json({ ok: true, out, in: inn, dryRun: c.dryRun !== false });
      }
      case 'push': { if (c.mode === 'off') return json({ error: 'The portal connection is off' }, 400); if (!serverReaches(c)) return json({ ok: true, browser: true }); if (c.dryRun !== false) return json({ ok: true, dryRun: true }); return json({ ok: true, out: await pushOut(c) }); }

      case 'retry': case 'cancel': case 'resolve': {
        const { data: row } = await db.from('portal_outbox').select('*').eq('id', String(body.id || '')).maybeSingle();
        if (!row) return json({ error: 'Unknown job' }, 404);
        if (!['error', 'dead', 'conflict'].includes(row.status)) return json({ error: 'This job is ' + row.status }, 400);
        const actor = who.kind === 'user' ? who.name : 'Portal token';
        if (body.action === 'resolve') {   // a person checked it (portal / Outlook / phone) - leaves Sync failed, the note is kept
          const note = str(body.note, 500).trim(); if (note.length < 3) return json({ error: 'Write what you checked (required)' }, 400);
          if (row.job?.close === true && body.closed === true) {   // a person saw our text on the closed request: counted as sent, so the ticket waits and the papers find it
            const { data: link } = await db.from('portal_links').select('*').eq('request_id', row.request_id).maybeSingle();
            await recordSent(row, link, { status_code: CLOSED_FOR_PAPERS, status_name: PORTAL_STATUS[CLOSED_FOR_PAPERS], via: 'person', by: actor }, null);
            await insertEv(actor, 'note', row.ticket, { auto: true, html: 'Checked on the portal by ' + actor.replace(/</g, '&lt;') + ': our request for papers is there and the request is closed. ' + note.replace(/</g, '&lt;') });
            await log({ direction: 'out', action: 'resolve', request_id: row.request_id, ticket: row.ticket, actor, detail: { job: row.id, was: row.status, note, closed_for_papers: true } });
            return json({ ok: true, closed: true });
          }
          const { error: e1 } = await db.from('portal_outbox').update({ status: 'resolved', result: { resolved: note, by: actor, at: new Date().toISOString(), was: row.status } }).eq('id', row.id);
          if (e1) return json({ error: 'Not saved: ' + e1.message }, 500);
          await insertEv(actor, 'portal.status', row.ticket, { jobId: row.id, status: 'resolved', note: 'Marked as resolved by ' + actor + ': ' + note });
          await log({ direction: 'out', action: 'resolve', request_id: row.request_id, ticket: row.ticket, actor, detail: { job: row.id, was: row.status, note } });
          return json({ ok: true });
        }
        if (body.action === 'cancel') {
          await db.from('portal_outbox').update({ status: 'cancelled' }).eq('id', row.id);
          await insertEv(actor, 'portal.status', row.ticket, { jobId: row.id, status: 'cancelled' });
          await log({ direction: 'out', action: 'cancel', request_id: row.request_id, ticket: row.ticket, actor, detail: { job: row.id } });
          return json({ ok: true });
        }
        // 12 Dec 2026: the tries before this Retry are kept in the job (triedBefore): the bridge re-reads the Request Timeline before it
        // saves again only from the 2nd try on (job.attempt > 1). With the count back at 0 a reply that an earlier try HAD saved
        // ("saved, but the Timeline did not show it yet") was posted to the requester a second time.
        const triedBefore = (+(row.job || {}).triedBefore || 0) + (+row.attempts || 0);
        const { error } = await db.from('portal_outbox').update({ status: 'queued', attempts: 0, next_try_at: new Date().toISOString(), waiting_since: new Date().toISOString(), http_code: null, error: null, job: { ...(row.job || {}), triedBefore, askedAt: new Date().toISOString() } }).eq('id', row.id);   // askedAt: only a person's press lets the bridge save a reply again that it saved and did not see
        if (error) return json({ error: /portal_outbox_one_open/.test(error.message) ? 'Another decision for this ticket is already on its way' : error.message }, 400);
        await insertEv(actor, 'portal.status', row.ticket, { jobId: row.id, status: 'requeued' });
        await log({ direction: 'out', action: 'retry', request_id: row.request_id, ticket: row.ticket, actor, detail: { job: row.id, was: row.status } });
        const out = serverReaches(c) && c.dryRun === false ? await pushOut(c) : null;   // browser mode: the bridge PC picks it up
        return json({ ok: true, out });
      }

      case 'mcc_link': {   // (30h) the protected link for the files of one Call Center reply; nothing is sent from here
        if (who.kind !== 'user') return json({ error: 'Team members only' }, 403);
        if (!mccFilesOn(c)) return json({ error: 'Files on Call Center replies are switched off (Admin › Portal)' }, 400);
        const r = await mccLinkMake(body, who.name) as any; return json(r, r.error ? 400 : 200);
      }
      case 'mcc_watch': {   // Info Desk > Call Center working: requests still Open at the Call Center (no ticket), oldest first
        const { data: w } = await db.from('mcc_watch').select('*').order('first_seen');
        const { data: lo } = await db.from('mcc_links').select('request_no,ticket,kind,member_id,current_status').eq('in_list', true).ilike('current_status', 'open');
        return json({ ok: true, watch: w || [], ticketsStillOpen: lo || [] });
      }
      case 'log': {
        const q = db.from('portal_sync_log').select('*').order('at', { ascending: false }).limit(Math.max(1, Math.min(500, +body.limit || 100)));
        const { data, error } = body.request_id ? await q.eq('request_id', String(body.request_id)) : body.failed ? await q.eq('ok', false) : await q;
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, rows: data });
      }
    }

    // ---- WhatsApp linked device (team number): the app (status / settings / send) and the Chronic PC (portal token) ----
    if (body.action === 'psp_icare_check' || body.action === 'psp_icare_status') { const r: any = body.action === 'psp_icare_check' ? await pspIcareCheck(who, body) : await pspIcareStatus(who); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    if (body.action === 'psp_import') { const r: any = await pspImport(who, body); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    if (body.action === 'dlv_offer') { const r: any = await dlvOfferOnce(who, body); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    if (body.action === 'dlv_trial') { const r: any = await dlvTrial(who, body); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    if (body.action === 'cloud_fetch') { const r: any = await cloudFetch(who, body); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    // (21l) dlv_purge lives in the same handler (it reached "Unknown action" before)
    if (typeof body.action === 'string' && (body.action.startsWith('wa_') || ['dlv_purge', 'dlv_notice', 'pc_health', 'pc_health_config'].includes(body.action))) { const r: any = await waAction(who, body, who.kind === 'token'); const st = r.status; delete r.status; return json(r, r.error ? st || 400 : 200); }
    // ---- i-CARE verification code from the app (Supervisor / Admin); the code arrives encrypted for the reader only ----
    if (body.action === 'otp_status') return json(await otpStatus());
    if (body.action === 'otp_submit') return json(await otpSubmit(who, body));
    if (body.action === 'otp_renew') return json(await otpRenew(who));
    if (body.action === 'otp_config') return json(await otpConfigSet(who, body));
    if (body.action === 'live_config') return json(await liveConfigSet(who, body));   // (22t)
    // ---- i-CARE reader (icare-bridge.mjs on the Chronic PC, read-only on i-CARE); portal token only ----
    if (typeof body.action === 'string' && body.action.startsWith('icare_')) {
      if (who.kind !== 'token') return json({ error: 'Bridge token required' }, 403);
      switch (body.action) {
        case 'icare_next': {   // one job at a time; a job taken 10+ minutes ago without a result is given out again (3 tries)
          if ((await getState('icare_config')).off === true) return json({ ok: true, off: true, jobs: [] });   // kill switch
          await icareAutoEnqueue().catch((e) => log({ direction: 'system', action: 'icare_auto', ok: false, error: errMsg(e) }));   // every 10 min, no app needed
          const stale = new Date(Date.now() - 10 * 60000).toISOString();
          await db.from('icare_queue').update({ status: 'error', done_at: nowIso(), error: 'no result after 3 tries' }).eq('status', 'taken').lt('taken_at', stale).gte('tries', 3);
          // ticket jobs first, then the PSP plans check; the monthly night reads (no ticket) only 20:00–07:00 Cairo, so the account is free in the day
          const night = (() => { const h = cairoHour(Date.now()); return h >= 20 || h < 7; })();
          const pick = (q: any) => q.or(`status.eq.queued,and(status.eq.taken,taken_at.lt.${stale})`).order('requested_at').limit(Math.max(1, Math.min(5, +body.limit || 1)));
          let { data } = await pick(db.from('icare_queue').select('id,ticket,member,tries,status,taken_at').neq('ticket', '').neq('ticket', PSP_ICARE));
          if (!data || !data.length) ({ data } = await pick(db.from('icare_queue').select('id,ticket,member,tries,status,taken_at').eq('ticket', PSP_ICARE)));   // PSP › Plans › i-CARE check
          // (20 Dec 2026) the chronic members' reads (no ticket): also in the day when Admin › i-CARE reader › "Read in the day" is on;
          // the highest priority first (3 = an agreed delivery case, 2 = items ready this month, 1 = the other chronic members)
          if ((!data || !data.length) && (night || (await otpCfg()).dayReads !== false))
            ({ data } = await db.from('icare_queue').select('id,ticket,member,tries,status,taken_at').eq('ticket', '').or(`status.eq.queued,and(status.eq.taken,taken_at.lt.${stale})`)
              .order('prio', { ascending: false }).order('requested_at').limit(Math.max(1, Math.min(5, +body.limit || 1))));
          const out: unknown[] = [];
          for (const r of (data || []) as any[]) {
            const q = db.from('icare_queue').update({ status: 'taken', taken_at: nowIso(), tries: (r.tries || 0) + 1 }).eq('id', r.id).eq('status', r.status);
            const { data: u } = await (r.taken_at ? q.eq('taken_at', r.taken_at) : q).select('id').maybeSingle();
            if (u) out.push({ id: r.id, ticket: r.ticket, member: r.member });
          }
          return json({ ok: true, jobs: out });
        }
        case 'icare_result': return json(await icareResult(body));
        case 'icare_health': return json(await icareHealth(body));
        case 'icare_otp_open': return json(await otpOpen(body));
        case 'icare_otp_take': return json(await otpTake(body));
        case 'icare_otp_result': return json(await otpResult(body));
        case 'icare_otp_gate': return json(await otpGate());
        case 'icare_pull_next': return json(await pullNext(body));
        case 'icare_pull_step': return json(await pullStep(body));
        case 'icare_pull_poll': return json(await pullPoll(body));
        case 'icare_pull_result': return json(await pullResult(body));
        case 'icare_pull_check': return json(await pullCheck(body));
        case 'icare_pull_gate': return json(await pullGate(body));
        case 'icare_pdf_wait': return json({ ok: true, waits: await pdfWaits() });
        case 'icare_pdf_attach': return json(await pdfAttach(body));
      }
      return json({ error: 'Unknown i-CARE action' }, 400);
    }

    // ---- browser bridge (local worker on the Outlook bridge PC); portal token only ----
    if (typeof body.action === 'string' && body.action.startsWith('bridge_')) {
      if (who.kind !== 'token') return json({ error: 'Bridge token required' }, 403);
      switch (body.action) {
        case 'bridge_config': {
          // a backup account saved while the bridge waits after a refusal (no health report then) is known at once; nothing else of the report changes
          if (typeof body.backup === 'boolean') { const h = await getState('health'); if (h.at && (h.backup === true) !== body.backup) await setState('health', { ...h, backup: body.backup }); }
          return json({ ok: true, mode: c.mode, active: c.mode === 'browser', dryRun: c.dryRun !== false, liveAll: (c as any).liveAll === true, liveRequests: (c as any).liveRequests || [], intervalMin: c.intervalMin, group: c.group, since: c.since, account: (c as any).account === 'backup' ? 'backup' : 'main', signinAt: (c as any).signinAt || null, portalUrl: 'https://sl-portal.sarwa.insurance' });
        }
        case 'bridge_jobs': {
          // only the current bridge may take replies: an old copy (or the old in-page agent) must not claim and drop them
          if (!(+body.bv >= BRIDGE_MIN_VERSION)) { await log({ direction: 'system', action: 'old_bridge_refused', ok: false, error: 'bridge version ' + (body.bv || 'none'), detail: { pc: str(body.pc, 80) } }); return json({ error: `This bridge copy is too old (version ${body.bv || 'none'}, needs ${BRIDGE_MIN_VERSION}). Update it with Install-PortalBridgeTask.ps1.` }, 426); }
          return json({ ok: true, jobs: c.mode === 'browser' ? await bridgeJobs(+body.limit || 5, body.id ? String(body.id) : undefined) : [] });
        }
        case 'bridge_peek': await sweep(c).catch(() => null); return json({ ok: true, jobs: c.mode === 'browser' ? await bridgePeek(+body.limit || 5) : [] });
        case 'bridge_unconfirmed': return json({ ok: true, jobs: c.mode === 'browser' ? await bridgeUnconfirmed(+body.limit || 2) : [] });
        case 'bridge_job_result': return json(await bridgeJobResult(body));
        case 'bridge_ingest': return json({ ok: true, ...(await bridgeIngest(body.requests || [], body.backfill === true)) });
        case 'bridge_rules': { const out = []; for (const id of (body.request_ids || []).slice(0, 50)) { const { data: l } = await db.from('portal_links').select('ticket').eq('request_id', String(id)).maybeSingle(); if (l) out.push({ request_id: String(id), ticket: l.ticket, ...(await runRules(l.ticket, String(id))) }); } return json({ ok: true, results: out }); }
        case 'bridge_reconcile': return json({ ok: true, ...(await bridgeReconcile(body.open_request_ids || [], body)) });
        case 'bridge_history': return json({ ok: true, ...(await bridgeHistory(body.rows || [])) });
        case 'bridge_mcc_ingest': return json({ ok: true, ...(await bridgeMccIngest(body.requests || [])) });
        case 'bridge_mcc_reconcile': return json({ ok: true, ...(await bridgeMccReconcile(body.open_request_nos || [], body)) });
        case 'bridge_mcc_known': {   // what the bridge compares the lists with: ticketed requests + watched (Open) ones
          const known = await allPages(() => db.from('mcc_links').select('request_no,fp,file_ids,in_list,current_status,tl_read_at').order('request_no')), watch = await allPages(() => db.from('mcc_watch').select('request_no,fp,current_status').order('request_no'));
          return json({ ok: true, known, watch });
        }
        case 'bridge_health': return json(await bridgeHealth(body));
      }
      return json({ error: 'Unknown bridge action' }, 400);
    }

    // ---- admin only ----
    if (!isAdmin(who)) return json({ error: 'Only an admin can change the portal connection.' }, 403);
    const actor = who.kind === 'user' ? who.name : 'Portal token';
    switch (body.action) {
      // (27 Dec 2026) which of the two Portal accounts saved on the PC is used, and "try the sign-in now". A person's choice only; the PC never changes by itself
      case 'portal_account': {
        if (who.kind !== 'user') return json({ error: 'An admin chooses the account in the app' }, 403);
        if (c.mode !== 'browser') return json({ error: 'The bridge PC is not in use' }, 400);
        const old = (await readSecret('portal')) || {}, was = old.account === 'backup' ? 'backup' : 'main', to = body.account === undefined ? was : body.account;
        if (to !== 'main' && to !== 'backup') return json({ error: 'main or backup' }, 400);
        if (to === 'backup' && was !== 'backup' && (await getState('health')).backup !== true) return json({ error: 'No backup account is saved on the bridge PC yet (Set-PortalCredential.ps1 -Backup)' }, 400);
        await writeSecret('portal', { ...old, account: to, signinAt: nowIso(), ...(to !== was ? { accountAt: nowIso(), accountBy: actor } : {}) }, who.id);
        await log({ direction: 'system', action: 'portal_account', ok: true, actor, detail: { was, now: to, tryNow: to === was } });
        return json({ ok: true, ...(await statusOf(await config())) });
      }
      case 'set_config': {
        const old = (await readSecret('portal')) || {};
        const mode = ['off', 'mock', 'live', 'browser'].includes(body.mode) ? body.mode : old.mode || 'off';
        // automation level per decision type: 1 automatic (only after the admin approved that rule), 2 prepared + one click, 3 manual
        const lv = (body.levels && typeof body.levels === 'object') ? Object.fromEntries(Object.keys(DEFAULT_LEVELS).map((k) => [k, [1, 2, 3].includes(+body.levels[k]) ? +body.levels[k] : (old.levels || {})[k] ?? DEFAULT_LEVELS[k]])) : old.levels;
        if (lv && lv.medical_team !== 3) lv.medical_team = 3;   // Refer to medical team is always manual
        const liveRequests = Array.isArray(body.liveRequests) ? body.liveRequests : typeof body.liveRequests === 'string' ? body.liveRequests.split(/[\s,;]+/) : old.liveRequests || [];
        const next = { ...old, mode, levels: lv, dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : old.dryRun !== false,
          liveRequests: [...new Set(liveRequests.map((x: unknown) => String(x).trim()).filter((x: string) => /^\d{1,12}$/.test(x)))].slice(0, 200),
          liveAll: typeof body.liveAll === 'boolean' ? body.liveAll : old.liveAll === true,
          mccFiles: typeof body.mccFiles === 'boolean' ? body.mccFiles : mccFilesOn(old),
          pendingClose: ['off', 'test', 'on'].includes(body.pendingClose) ? body.pendingClose : papersMode(old).pendingClose,
          pendingCloseCards: typeof body.pendingCloseCards === 'string' ? [...new Set(body.pendingCloseCards.split(/[\s,;]+/).filter((x: string) => /^\d{5,12}$/.test(x)))].slice(0, 20) : papersMode(old).pendingCloseCards,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl.trim() : old.baseUrl || '', tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl.trim() : old.tokenUrl || '',
          clientId: typeof body.clientId === 'string' ? body.clientId.trim() : old.clientId || '', clientSecret: body.clientSecret ? String(body.clientSecret) : old.clientSecret || '',
          intervalMin: Math.max(1, Math.min(60, +body.intervalMin || old.intervalMin || 5)), since: typeof body.since === 'string' ? body.since : old.since || '',
          fastRetry: (mode === 'mock' || mode === 'browser') ? !!body.fastRetry : false,
          group: typeof body.group === 'string' ? body.group : old.group || '', alertTo: typeof body.alertTo === 'string' ? body.alertTo : old.alertTo || '', mailbox: typeof body.mailbox === 'string' && body.mailbox ? body.mailbox : old.mailbox || 'Chronic@sarwa.life' };
        if (mode === 'live' && !/^https:\/\//.test(next.baseUrl)) return json({ error: 'The portal address must start with https://' }, 400);
        if (mode === 'mock') await mockSetup();
        await writeSecret('portal', next, who.kind === 'user' ? who.id : undefined);
        TOK.v = '';
        await log({ direction: 'system', action: 'set_config', actor, detail: { mode, baseUrl: next.baseUrl, intervalMin: next.intervalMin, dryRun: next.dryRun, levels: next.levels, liveRequests: next.liveRequests, liveAll: next.liveAll, pendingClose: next.pendingClose, pendingCloseTestCards: next.pendingCloseCards.length, mccFiles: next.mccFiles } });
        return json({ ok: true, ...(await statusOf(await config())) });
      }
      case 'rules_run': { const { data: l } = await db.from('portal_links').select('ticket,request_id').eq('ticket', String(body.ticket || '')).order('created_at', { ascending: false }).limit(1).maybeSingle(); if (!l) return json({ error: 'Not a portal ticket' }, 400); return json({ ok: true, ...(await runRules(l.ticket, l.request_id)) }); }
      case 'test_connection': {
        if (c.mode === 'off') return json({ error: 'The connection is off' }, 400);
        if (c.mode === 'browser') { const h = await getState('health'); return json({ ok: true, browser: true, health: h, note: 'In browser mode the Outlook bridge PC reaches the portal, not Supabase. Its last health check is shown here.' }); }
        TOK.v = ''; await token(c);
        const j = await apiJson(c, `/requests?changed_since=${encodeURIComponent(new Date(Date.now() - 86400000).toISOString())}&limit=1&offset=0`);
        await log({ direction: 'system', action: 'test_connection', actor, detail: { items: (j.items || []).length } });
        return json({ ok: true, signedIn: true, sample: (j.items || []).length });
      }
      case 'sync_now': { if (c.mode === 'off') return json({ error: 'The connection is off' }, 400); if (!serverReaches(c)) return json({ ok: true, browser: true, note: 'The Outlook bridge PC runs the sync in browser mode.' }); const out = await pushOut(c); const inn = await syncIn(c, true); return json({ ok: true, out, in: inn }); }
      // Settings > Portal > Mail link (8 Dec 2026): how the mail PC reads and sends – through Outlook, or directly through the mail
      // server (no Outlook, so no Outlook security question). The PC picks the choice up within a minute.
      case 'mail_mode': {
        const old = mailMode(await getState('mail_mode'));
        const next = { intake: body.intake === 'web' ? 'web' : body.intake === 'outlook' ? 'outlook' : old.intake, send: body.send === 'web' ? 'web' : body.send === 'outlook' ? 'outlook' : old.send, by: actor, at: nowIso() };
        if (next.send === 'web' && next.intake !== 'web') return json({ error: 'Replies can go through the mail server only when emails come in through it too.' }, 400);
        await setState('mail_mode', next);
        await log({ direction: 'system', action: 'mail_mode', actor, detail: { from: { intake: old.intake, send: old.send }, to: { intake: next.intake, send: next.send } } });
        return json({ ok: true, ...(await statusOf(await config())) });
      }
      case 'reset_cursor': { await setState('cursor', { since: typeof body.since === 'string' && body.since ? body.since : null }); await log({ direction: 'system', action: 'reset_cursor', actor, detail: { since: body.since || null } }); return json({ ok: true }); }
      case 'new_token': {   // for a scheduler (or the test script): shown once, only the SHA-256 is kept
        const tok = 'chp_' + [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, '0')).join('');
        await writeSecret('portal_token', { hash: await sha256(tok), created: new Date().toISOString() });
        return json({ ok: true, token: tok });
      }
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    let said = errMsg(e);
    if (usr && DB_RAW.test(said)) {   // a person gets a plain message; the full text is in the log under the reference (the PCs still get the full text)
      const ref = 'E-' + rand(6); await log({ direction: 'system', action: 'user_error', ok: false, actor: usr, error: said, detail: { ref, action: act } });
      said = 'The server could not finish this. Try again in a minute – if it stays, give an Admin this reference: ' + ref;
    }
    return json({ error: said }, e instanceof HttpErr && e.status >= 400 && e.status < 600 ? 502 : 500);
  }
});
