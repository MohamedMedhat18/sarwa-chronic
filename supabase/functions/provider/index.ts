// The pharmacy portal server (Chronic Delivery, phase 2 – 12 Dec 2026; mobile number + password since 13 Dec 2026).
// provider.html talks only to this function. A pharmacy signs in with its mobile number (the user name) and its password and then
// sees and moves ONLY its own cases. It never gets a database login: every read and write happens here with the service role,
// after the session check.
// Nothing is sent automatically: a Supervisor / Senior / Admin sets a temporary password in Sarwa Chronic (team_password) and
// sends it by hand; the pharmacy must choose its own password at the first sign-in. "Forgot password" only records a request.
// Passwords: PBKDF2-SHA-256, salted, 100 000 rounds; session tokens: SHA-256. 5 wrong passwords lock the number for 15 minutes.
// Kill switch: Admin › Pharmacy portal (settings section dlvPortal, { on }) – off = no sign-in and every open session stops.
// WhatsApp (13 Dec 2026, approved by the user): with dlvPortal.waSend on (and Admin › WhatsApp & SMS on), a temporary password
// goes to the pharmacy's own WhatsApp from the team number – when the team presses "Send by WhatsApp", or when the pharmacy
// presses "forgot password" on the portal with a number of an active pharmacy. The queued text (wa_outbox) never holds the
// password: the portal function makes it when the Chronic PC takes the job (dlvPwForJob). It is kept as temp_* next to the
// current password for 60 minutes, so nobody can lock a pharmacy out by asking for passwords.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false, autoRefreshToken: false } });

const SESSION_DAYS = 30, MAX_FAILS = 5, LOCK_MIN = 15, PBKDF2_ITER = 100000;
// what a pharmacy sees: from "sent to the provider" on (a case before that is not its business yet)
const VISIBLE = ['at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivery_failed', 'delivered', 'rated', 'closed', 'cancelled'];
const PHONE_OVER = ['delivered', 'rated', 'closed', 'cancelled'];
const ADDRESS_FROM = ['ready', 'dispensed', 'out_for_delivery', 'delivery_failed'];
// (19 Dec 2026) "dispensed" is no longer a bulk step: each case needs its own uploaded i-CARE approval
const BULK_TO = ['received', 'preparing', 'ready'];

export const provKey = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim();   // = pspProvKey in the app
export function normPhone(s: unknown) {
  let d = String(s || '').replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length === 12) d = d.slice(2);
  if (d.length === 10 && d.startsWith('1')) d = '0' + d;
  return /^01[0125]\d{8}$/.test(d) ? d : '';
}
export const maskPhone = (p: string) => p ? p.slice(0, 3) + '•••••' + p.slice(-3) : '';
export const firstName = (n: unknown) => String(n || '').trim().split(/\s+/)[0] || '';
// (21h) only the items the member chose on the page (all of them when nothing was chosen) – what the pharmacy prepares and dispenses (pure; tested)
export function chosenItems(c: any) { const all = Array.isArray(c?.items) ? c.items : []; const ch: number[] = Array.isArray(c?.chosen) ? c.chosen.map(Number) : [];
  return ch.length ? all.filter((_: any, k: number) => ch.includes(k)) : all; }
async function sha256(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const hexBytes = (h: string) => new Uint8Array((h.match(/../g) || []).map((x) => parseInt(x, 16)));
export async function passHash(pw: string, saltHex: string, iter: number) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: hexBytes(saltHex), iterations: iter }, key, 256);
  return [...new Uint8Array(bits)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const sameHex = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
// a temporary password the team reads out or sends: 10 characters, no look-alikes (0/O, 1/l/I)
export function tempPassword() {
  const A = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'; const r = crypto.getRandomValues(new Uint32Array(10));
  let p = ''; for (const x of r) p += A[x % A.length];
  return /\d/.test(p) && /[a-z]/i.test(p) ? p : tempPassword();
}
// the pharmacy's own password: at least 8 characters, not the mobile number, not the temporary one
export function passwordProblem(pw: string, phone: string, old: string) {
  if (pw.length < 8) return 'كلمة السر ٨ أحرف على الأقل';
  if (pw.length > 72) return 'كلمة السر طويلة جداً';
  if (pw.replace(/\D/g, '').includes(phone) || pw === phone) return 'لا تستخدم رقم الموبايل ككلمة سر';
  if (pw === old) return 'اختر كلمة سر جديدة غير الحالية';
  if (/^(.)\1+$/.test(pw) || /^(0123456789|12345678|123456789|87654321|password|qwertyui)/i.test(pw)) return 'كلمة السر سهلة جداً – اختر غيرها';
  return '';
}
const randHex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, '0')).join('');
const nowIso = () => new Date().toISOString();
const fail = (msg: string, s = 400) => { const e = new Error(msg) as Error & { status?: number }; e.status = s; throw e; };

async function portalCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvPortal').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean; waSend?: boolean };
}
async function portalOn() { return (await portalCfg()).on === true; }
// ---- WhatsApp: the same team number and queue as the rest of the app (portal function › wa_next / wa_result) ----
export const PW_MASK = '••••••••••';
const PORTAL_URL = 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html';
export function pwWhatsAppText(phone: string, url = PORTAL_URL) {   // the password itself is put in place of PW_MASK when it is sent
  return ['مرحباً، هذه بيانات الدخول لبوابة صيدليات ثروة لايف للتأمين:', `الرابط: ${url}`, `اسم المستخدم: ${phone}`, `كلمة السر المؤقتة: ${PW_MASK}`,
    'صالحة لمدة ساعة. عند الدخول ستختار كلمة سر جديدة خاصة بك.', 'إذا لم تطلب ذلك تجاهل هذه الرسالة – كلمة السر الحالية لم تتغير.'].join('\n');
}
async function waState() {
  const { data } = await db.from('portal_state').select('key,value').in('key', ['wa_config', 'wa_link']);
  const g = (k: string) => (((data || []) as any[]).find((x) => x.key === k) || {}).value || {};
  const c = g('wa_config'), l = g('wa_link');
  return { on: c.on === true, perHour: +c.perHour || 20, perDay: +c.perDay || 150, linked: l.state === 'ready' && !!l.at && Date.now() - Date.parse(l.at) < 3 * 60e3, state: String(l.state || 'not linked') };
}
const chatOf = (phone: string) => '20' + phone.slice(1) + '@c.us';
// queue a temporary password for one number of a pharmacy (never twice at the same time; inside the WhatsApp limits)
async function queuePassword(p: any, phone: string, byName: string, byId: string | null, auto: boolean) {
  if (!p.active) fail('Switch the pharmacy on first.');
  if (!(p.phones || []).includes(phone)) fail('This number is not one of the pharmacy’s numbers.');
  const pc = await portalCfg(); if (pc.on !== true) fail('The pharmacy portal is off.'); if (pc.waSend !== true) fail('Sending passwords by WhatsApp is off (Admin › Pharmacy portal).');
  const wa = await waState(); if (!wa.on) fail('WhatsApp sending is off (Admin › WhatsApp & SMS).');
  const { data: acc } = await db.from('dlv_portal_login').select('id,provider_id').eq('phone', phone).maybeSingle();
  if (!acc) {   // a number without a password yet: an account nobody can use until the WhatsApp password arrives
    const salt = randHex(16);
    const { error } = await db.from('dlv_portal_login').insert({ phone, provider_id: p.id, pass_hash: await passHash(randHex(32), salt, PBKDF2_ITER), salt, iter: PBKDF2_ITER, must_change: true, set_by: byName });
    if (error && !/duplicate|unique/i.test(error.message)) fail(error.message);
  } else if ((acc as any).provider_id !== p.id) await db.from('dlv_portal_login').update({ provider_id: p.id }).eq('id', (acc as any).id);
  const { data: open } = await db.from('wa_outbox').select('id,status').eq('kind', 'pharmacy').eq('chat_id', chatOf(phone)).in('status', ['queued', 'sending']).limit(1);
  if (open && open.length) return { id: (open[0] as any).id, already: true, linked: wa.linked, state: wa.state };
  const cnt = async (h: number) => (await db.from('wa_outbox').select('id', { count: 'exact', head: true }).in('status', ['queued', 'sending', 'sent']).gte('created_at', new Date(Date.now() - h * 36e5).toISOString())).count || 0;
  // (22o) the hour or the day is full: the password is still queued – it is first in the line and goes as soon as there is room
  const full = await cnt(1) >= wa.perHour ? 'hour' : await cnt(24) >= wa.perDay ? 'day' : '';
  const { data: row, error } = await db.from('wa_outbox').insert({ kind: 'pharmacy', purpose: 'portal_password', ref: 'pvpw:' + phone + ':' + Date.now(), chat_id: chatOf(phone), chat_name: 'pharmacy …' + phone.slice(-3) + ' (' + String(p.name).slice(0, 40) + ')',
    text: pwWhatsAppText(phone), created_by: byId, created_by_name: byName, auto }).select('id').single();
  if (error) fail(error.message);
  await adminLog('password queued for WhatsApp', p.id, { phone: maskPhone(phone), job: (row as any).id, auto }, byName, byId);
  return { id: (row as any).id, already: false, linked: wa.linked, state: wa.state, full };
}
// ---- 19 Dec 2026: like the PSP – the approval is uploaded here, and the member hears "dispensed / on the way" and "delivered" ----
export const HELP_LINE = 'للاستفسار: واتساب فريق الأدوية المزمنة 01011990539 أو Chronic@sarwa.life';
export const CO_AR = 'ثروة لايف للتأمين';
// the same options as the PSP rating poll (portal function WA_RATING) – the vote is matched by its text (a test keeps them the same)
export const WA_RATING: [number, string][] = [[5, '⭐⭐⭐⭐⭐ ممتازة'], [4, '⭐⭐⭐⭐ جيدة جداً'], [3, '⭐⭐⭐ جيدة'], [2, '⭐⭐ مقبولة'], [1, '⭐ غير راضٍ']];
export const WA_RATING_Q = 'ما تقييمكم لخدمة صرف وتوصيل الدواء؟';
const DAYS_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
export function slotAr(c: any) {   // "يوم السبت 22/12 من 09:00–13:00" (pure; tested)
  const d = /^\d{4}-\d{2}-\d{2}/.test(String(c.slot_date || '')) ? new Date(String(c.slot_date).slice(0, 10) + 'T00:00:00Z') : null;
  if (!d) return 'في المعاد اللي اخترته';
  return 'يوم ' + DAYS_AR[d.getUTCDay()] + ' ' + d.getUTCDate() + '/' + (d.getUTCMonth() + 1) + (c.slot_window ? ' من ' + c.slot_window : '');
}
export function dispensedText(c: any, pharmacy: string, delivers: boolean, contact = HELP_LINE) {   // pure; tested; contact = the case's agent (21c)
  const first = String(c.member_name || '').trim().split(/\s+/)[0] || ''; const n = chosenItems(c).length;
  return [`أهلاً${first ? ' ' + first : ''} 🌿`, `علاجك الشهري (${n === 1 ? 'صنف واحد' : n === 2 ? 'صنفين' : n + ' أصناف'}) اتصرف من ${pharmacy || 'الصيدلية'} ✅`,
    delivers ? `وهو في الطريق ليك 🚚 – هيوصلك ${slotAr(c)}.` : 'وجاهز تستلمه من الصيدلية.', ...(c.approval_path ? ['مرفق صورة الموافقة.'] : []), '', contact || HELP_LINE, CO_AR].join('\n');
}
export function deliveredText(c: any, pharmacy: string, contact = HELP_LINE, approval = false) {   // pure; tested; contact = the case's agent (21c); approval = the picture comes with this one (32a)
  const first = String(c.member_name || '').trim().split(/\s+/)[0] || '';
  return [`أهلاً${first ? ' ' + first : ''} 🌿`, 'تم توصيل علاجك الشهري بنجاح ✅', `• من: ${pharmacy || 'الصيدلية'}`, ...(approval ? ['مرفق صورة الموافقة.'] : []), '', 'رأيك يهمنا – قيّم الخدمة من الاستطلاع اللي جاي 👇', '', contact || HELP_LINE, CO_AR].join('\n');
}
// may this member get a delivery message now? WhatsApp on, member messages on, a valid mobile; while member offers are
// "test numbers only" (Admin › Pharmacy portal › Member offers) only the WhatsApp test numbers (pure; tested)
export function memberGate(wa: any, offer: any, mobile: unknown) {
  const to = normPhone(mobile);
  if (wa.on !== true) return { ok: false, to, why: 'WhatsApp sending is off' };
  if (wa.memberOn !== true) return { ok: false, to, why: 'member messages are off (Admin › WhatsApp & SMS)' };
  if (!/^01[0125]\d{8}$/.test(to)) return { ok: false, to, why: 'no valid mobile' };
  if (offer.testOnly !== false && !(wa.testNumbers || []).map(String).includes(to)) return { ok: false, to, why: 'not a WhatsApp test number (member offers are “test numbers only”)' };
  return { ok: true, to, why: '' };
}
async function offerCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvOffer').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean; testOnly?: boolean };
}
// queue one member message (once per case and kind: the ref is unique, so a second press never sends twice) – logged either way
async function memberMsg(p: any, c: any, kind: 'dispensed' | 'delivered') {
  const { data: w } = await db.from('portal_state').select('value').eq('key', 'wa_config').maybeSingle();
  const g = memberGate((w && (w as any).value) || {}, await offerCfg(), c.mobile);
  let result = g.why;
  if (g.ok) {
    const base = { kind: 'member', chat_id: chatOf(g.to), chat_name: 'member …' + g.to.slice(-3), created_by_name: p.name + ' (pharmacy portal)', auto: true };
    const ext = String(c.approval_path || '').split('.').pop();
    // (21c) the member's contact is the case's agent (name + WhatsApp); the team line when no agent is set
    const { data: cl } = await db.rpc('dlv_contact_line_for', { p_case: c.id }); const contact = typeof cl === 'string' && cl ? cl : HELP_LINE;
    // (32a) delivered right after dispensed: the “dispensed” message that still waits does not go out any more, its approval comes with this one
    let pic: any = null;
    if (kind === 'delivered') { const { data: d } = await db.from('wa_outbox').update({ status: 'cancelled', error: 'not sent: delivered right after it – the member gets one message' }).eq('ref', 'dlv:' + c.id + ':dispensed').eq('status', 'queued').select('id,media_path,media_name'); pic = ((d || []) as any[])[0] || null; }
    const row = kind === 'dispensed'
      ? { ...base, purpose: 'dlv_dispensed', ref: 'dlv:' + c.id + ':dispensed', text: dispensedText(c, p.name, !!p.delivers, contact), media_path: c.approval_path || null, media_name: c.approval_path ? 'Sarwa-Life-approval.' + ext : null }
      : { ...base, purpose: 'dlv_delivered', ref: 'dlv:' + c.id + ':delivered', text: deliveredText(c, p.name, contact, !!(pic && pic.media_path)), ...(pic && pic.media_path ? { media_path: pic.media_path, media_name: pic.media_name } : {}) };
    const { error } = await db.from('wa_outbox').insert(row);
    result = !error ? 'queued' : /duplicate key/.test(error.message) ? 'already sent' : 'not queued: ' + error.message.slice(0, 120);
    if (error && pic && !/duplicate key/.test(error.message)) await db.from('wa_outbox').update({ status: 'queued', error: null }).eq('id', pic.id).eq('status', 'cancelled');   // (32a) “delivered” could not be written: the one that waited goes after all
    if (!error && kind === 'delivered') await db.from('wa_outbox').insert({ ...base, purpose: 'dlv_rating', ref: 'dlv:' + c.id + ':rating', text: WA_RATING_Q, poll: { q: WA_RATING_Q, options: WA_RATING.map((x) => x[1]) } });
  }
  await adminLog('member WhatsApp: ' + kind, p.id, { case: c.id, result }, p.name);
  return result;
}
// the uploaded approval: a PDF or a picture, checked by its first bytes, at most 6 MB (pure; tested)
export function approvalFile(mime: unknown, bytes: Uint8Array) {
  const ext = ({ 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as Record<string, string>)[String(mime)];
  if (!ext) return { error: 'ارفع ملف PDF أو صورة (JPG / PNG)' };
  if (bytes.length < 200) return { error: 'الملف فاضي أو تالف' };
  if (bytes.length > 6 * 1024 * 1024) return { error: 'الملف أكبر من ٦ ميجا' };
  const h = (n: number) => [...bytes.slice(0, n)].map((x) => x.toString(16).padStart(2, '0')).join('');
  const ok = ext === 'pdf' ? h(4) === '25504446' : ext === 'jpg' ? h(3) === 'ffd8ff' : ext === 'png' ? h(4) === '89504e47' : h(4) === '52494646';
  return ok ? { ext } : { error: 'الملف ليس PDF أو صورة صحيحة' };
}
async function adminLog(what: string, ref: number | null, changes: unknown, actorName: string, actor: string | null = null) {
  await db.from('dlv_admin_log').insert({ what, ref, changes, actor_name: actorName, actor });
}

// ---- (02b, 2 Jan 2027) "View as pharmacy": an Admin sees the pharmacy's page exactly as the pharmacy does, and can change nothing ----
// A view session is a row of dlv_portal_session whose phone is the word "view" (a pharmacy number is digits only). It lasts 20 minutes,
// is never renewed, needs no pharmacy password, and may only READ: every other action is refused here, whatever the page sends.
export const VIEW_PHONE = 'view', VIEW_MIN = 20, VIEW_OK = ['me', 'cases', 'stats', 'logout'];
export const viewRefused = (view: boolean, action: string) => view && !VIEW_OK.includes(action);   // pure; tested
// member mobiles stay restricted (decided 14 Dec 2026): a view shows them masked – everything else is as the pharmacy sees it (pure; tested)
export const viewHide = (row: any) => { const o = { ...row }; for (const k of ['phone', 'full_phone', 'receiver_phone']) if (o[k]) o[k] = maskPhone(normPhone(o[k]) || String(o[k])); return o; };

// ---- the pharmacy session ----
async function session(token: unknown) {
  if (typeof token !== 'string' || !/^pv_[0-9a-f]{64}$/.test(token)) fail('سجل الدخول مرة أخرى', 401);
  const { data: s } = await db.from('dlv_portal_session').select('*').eq('token_hash', await sha256(token as string)).maybeSingle();
  if (!s || s.revoked_at || new Date(s.expires_at).getTime() < Date.now()) fail('سجل الدخول مرة أخرى', 401);
  const { data: p } = await db.from('dlv_provider').select('*').eq('id', s.provider_id).maybeSingle();
  if (s.phone === VIEW_PHONE) { if (!p) fail('سجل الدخول مرة أخرى', 401); return { s, p, acc: { must_change: false } as any, view: true }; }   // (02b) view only: no account, never renewed
  if (!p || !p.active || !(p.phones || []).includes(s.phone)) fail('سجل الدخول مرة أخرى', 401);
  const { data: acc } = await db.from('dlv_portal_login').select('*').eq('phone', s.phone).maybeSingle();
  if (!acc || acc.provider_id !== p.id) fail('سجل الدخول مرة أخرى', 401);
  if (Date.now() - new Date(s.last_at).getTime() > 5 * 60e3) {
    await db.from('dlv_portal_session').update({ last_at: nowIso(), expires_at: new Date(Date.now() + SESSION_DAYS * 864e5).toISOString() }).eq('id', s.id);
  }
  return { s, p, acc, view: false };
}

const CASE_COLS = 'id,member,chosen,cycle,provider,pharmacy_id,stage,stage_at,member_name,mobile,plan_ids,items,destination,address,map_link,area,slot_date,slot_window,receiver,receiver_phone,missing,fail_reason,rating,approval_path,approval_at,approval_by,urgent';
async function myCases(p: any, ids: number[] | null = null) {
  const keys = new Set<string>((p.match_keys || []).map(provKey));
  const since = new Date(); since.setUTCDate(1); since.setUTCMonth(since.getUTCMonth() - 1);
  let q = db.from('dlv_case').select(CASE_COLS).in('stage', VISIBLE).gte('cycle', since.toISOString().slice(0, 10)).order('slot_date', { ascending: true }).limit(2000);
  if (ids) q = q.in('id', ids);
  const { data, error } = await q; if (error) throw new Error(error.message);
  // a case sent with "📤 Send to pharmacy" belongs to that pharmacy only (pharmacy_id); older cases by the PSP provider name
  let rows = ((data || []) as any[]).filter((c) => c.pharmacy_id != null ? Number(c.pharmacy_id) === Number(p.id) : keys.has(provKey(c.provider)));
  // a cancelled case only if it had reached the pharmacy
  const canc = rows.filter((c) => c.stage === 'cancelled').map((c) => c.id);
  if (canc.length) {
    const { data: ev } = await db.from('dlv_event').select('case_id').in('case_id', canc).eq('to_stage', 'at_provider');
    const seen = new Set(((ev || []) as any[]).map((e) => e.case_id)); rows = rows.filter((c) => c.stage !== 'cancelled' || seen.has(c.id));
  }
  return rows;
}
async function approvalsFor(rows: any[]) {
  const ids = [...new Set(rows.flatMap((c) => c.plan_ids || []))]; const out = new Map<number, string[]>();
  if (!ids.length) return out;
  const { data } = await db.from('psp_issue').select('plan_id,approval_no,issue_date').in('plan_id', ids).eq('status', 'issued').order('issue_date', { ascending: false }).limit(5000);
  for (const c of rows) {
    const from = new Date(new Date(c.cycle + 'T00:00:00Z').getTime() - 25 * 864e5).toISOString().slice(0, 10);
    out.set(c.id, [...new Set(((data || []) as any[]).filter((i) => (c.plan_ids || []).includes(i.plan_id) && String(i.issue_date) >= from && i.approval_no).map((i) => String(i.approval_no)))]);
  }
  return out;
}
// (22a) the approval Sarwa Life withdraws itself: what the pharmacy may know about it (pure; tested). null = the pharmacy uploads it as before
export function pullView(r: any) {
  if (!r || r.dry) return null;
  if (['queued', 'preparing', 'waiting', 'approved'].includes(r.status)) return { state: 'planned', at: r.due_at, day: r.plan_day || null, late: r.status === 'queued' && Array.isArray(r.hist) && r.hist.length > 0 };
  if ((r.status === 'done' && !r.alert) || (r.status === 'skipped' && r.code === 'here')) return { state: 'done', no: r.ssnbr || '' };   // (22c) withdrawn; its PDF may be missing
  if (r.status === 'failed') return { state: 'late' };
  if (r.status === 'skipped' && r.code === 'elsewhere') return { state: 'stop' };
  // (27 Dec 2026) ✓ was pressed and our team has a question on the approval: the pharmacy waits – it makes no second approval
  if (r.status === 'done' && ['unconfirmed', 'wrong_pharmacy', 'items_changed', 'items_differ'].includes(r.alert)) return { state: 'check' };
  return null;
}
// one case's pulls, oldest first: the last one counts; an approval that is out stays. got = what all its approvals have (26 Dec 2026):
// also one whose items changed afterwards, and what was already approved on this same pharmacy; a record that does not say where → { n: null } = not sure
export function pullSum(rows: any[]) {
  let v: any = null; const got: any[] = [];
  for (const r of rows) { const x: any = pullView(r); 
    if ((x && x.state === 'done') || (r.status === 'done' && !r.dry && r.alert === 'items_changed')) {
      if (Array.isArray(r.got)) got.push(...r.got);
      for (const m of Array.isArray(r.missing) ? r.missing : []) if (m && /^already approved/.test(String(m.why || ''))) { if (m.here === true) got.push({ n: m.n, medicine: m.medicine, qty: m.here_qty ?? m.qty, unit: m.unit }); else if (m.here !== false) got.push({ n: null }); }
    }
    // an open question stays until a clean approval follows (27 Dec 2026): a later cancelled, failed or planned withdrawal does not answer it
    if (!v || (v.state !== 'done' && (v.state !== 'check' || (x && ['done', 'check'].includes(x.state))))) v = x; }
  // foreign: the PDFs of approvals that are on another pharmacy (a moved case) – never shown, used or sent as this one's
  const foreign = rows.filter((r) => !r.dry && r.status === 'done' && r.alert === 'wrong_pharmacy' && r.eob_path).map((r) => r.eob_path);
  if (v && foreign.length) v = { ...v, foreign };
  return v && v.state === 'done' ? { ...v, got } : v;
}
// (27 Dec 2026) the approval on the case is this pharmacy's: not the file of an approval that is on another pharmacy
const apprOurs = (c: any) => /^i-CARE pull| · No\. \d/.test(String(c.approval_by || ''));
const apprHere = (c: any, pull: any) => !!c.approval_path && !(pull && Array.isArray(pull.foreign) && pull.foreign.includes(c.approval_path));
// why the pharmacy may not dispense or upload now ('' = it may); pure, tested
export function apprHold(c: any, pull: any) {
  if (!pull || apprHere(c, pull)) return '';
  return pull.state === 'check' ? 'فريق ثروة لايف بيراجع الموافقة – ما تصرفش وما ترفعش موافقة تانية لحد ما المراجعة تخلص'
    : pull.state === 'stop' ? 'العميل صرف نفس الأصناف من مكان تاني – ما تصرفش لحد ما فريق ثروة لايف يكلمك' : '';
}
async function pullsFor(ids: number[]) {
  const out = new Map<number, any>(); if (!ids.length) return out;
  const { data } = await db.from('icare_pull').select('id,case_id,status,code,alert,ssnbr,dry,due_at,plan_day,hist,got,missing,eob_path').in('case_id', ids.slice(0, 1000)).eq('dry', false).order('id', { ascending: true }).limit(3000);
  const by = new Map<number, any[]>(); for (const r of (data || []) as any[]) by.set(r.case_id, [...(by.get(r.case_id) || []), r]);
  for (const [id, rows] of by) out.set(id, pullSum(rows));
  return out;
}
export const AREAS = ['مدينة نصر | Nasr City', 'مصر الجديدة | Heliopolis', 'التجمع والقاهرة الجديدة | New Cairo', 'الرحاب | El Rehab', 'مدينتي | Madinaty',
  'الشروق | El Shorouk', 'العبور | El Obour', 'مدينة بدر | Badr City', 'المعادي | Maadi', 'المقطم | Mokattam', 'حلوان | Helwan', 'الزمالك | Zamalek',
  'وسط البلد | Downtown', 'جاردن سيتي والمنيل | Garden City & Manial', 'شبرا | Shubra', 'عين شمس | Ain Shams', 'حدائق القبة | Hadayek El Kobba',
  'الزيتون | El Zeitoun', 'السلام والمرج | El Salam & El Marg', 'الدقي | Dokki', 'المهندسين | Mohandessin', 'العجوزة | Agouza', 'الهرم | Haram', 'فيصل | Faisal',
  'إمبابة | Imbaba', 'حدائق الأهرام | Hadayek El Ahram', '٦ أكتوبر | 6th of October', 'الشيخ زايد | Sheikh Zayed', 'الإسكندرية | Alexandria'];   // the same list as the member's page (tested)
const WINDOWS = ['09:00–13:00', '13:00–17:00', '17:00–21:00'];
const MAP_RE = /^https:\/\/(maps\.google\.com\/|www\.google\.com\/maps|google\.com\/maps|maps\.app\.goo\.gl\/|goo\.gl\/maps\/)[^\s<>"']{0,280}$/;
// (35g) what the pharmacy typed after its call, cleaned and checked (pure; tested). The day is checked by the database, with the rule of the send
export const BOOK_WHY: Record<string, string> = { off: 'الخطوة دي مش متاحة لصيدليتك – كلّم فريق ثروة لايف', gone: 'الطلب ده ما بقاش عندك – حدّث الصفحة', done: 'العنوان واليوم اتسجلوا قبل كده – حدّث الصفحة', call: 'فريق ثروة لايف هيكلّم العميل الأول بخصوص الطلب ده – استنى لحد ما نأكد لك',
  many: 'محاولات كتيرة على الطلب ده – كلّم فريق ثروة لايف', place: 'اختار مكان التوصيل', area: 'اختار المنطقة', address: 'اكتب العنوان بالتفصيل (الشارع ورقم العمارة) أو حط رابط الخريطة', window: 'اختار الموعد', day: 'اليوم ده مش متاح – اختار يوم تاني من القايمة' };
export function bookInput(b: any, windows: string[]) {
  const clean = (s: unknown, n: number) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n), what = String(b && b.what || '');
  if (['no_answer', 'not_needed'].includes(what)) return { p: { what, note: clean(b.note, 300) } };
  if (what !== 'details') return { error: 'Unknown answer' };
  const map_link = clean(b.map_link, 2000), rp = clean(b.receiver_phone, 40), receiver_phone = rp ? normPhone(rp) : '';
  if (map_link.length > 300) return { error: 'رابط الخريطة طويل – اضغط مشاركة في Google Maps وانسخ الرابط القصير' };   // never cut: a cut link opens another place
  if (map_link && !MAP_RE.test(map_link)) return { error: 'رابط الخريطة مش صحيح – انسخه من Google Maps أو اكتب العنوان' };
  if (rp && !receiver_phone) return { error: 'رقم موبايل المستلم مش صحيح' };
  if (!windows.includes(String(b.slot_window))) return { error: BOOK_WHY.window };
  return { p: { what, destination: String(b.destination || ''), address: clean(b.address, 300), map_link, area: clean(b.area, 80), slot_date: String(b.slot_date || ''), slot_window: String(b.slot_window), receiver: clean(b.receiver, 80), receiver_phone } };
}
async function bookLists() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvOffer').order('seq', { ascending: false }).limit(1);
  const o = ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as any, L = (v: unknown, d: string[], n: number, m: number) => { const r = (Array.isArray(v) ? v : []).map((x) => String(x ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n)).filter(Boolean).slice(0, m); return r.length ? r : d; };
  return { windows: L(o.windows, WINDOWS, 20, 6), areas: L(o.areas, AREAS, 80, 80) };
}
// (35f) "prepare, to be confirmed": the cases our team told this pharmacy about before the send. (35g) with “book” on, the pharmacy calls the member and records the address and the day; the address we have is never shown here
async function comingFor(p: any) {
  const since = new Date(); since.setUTCDate(1); since.setUTCMonth(since.getUTCMonth() - 1);   // as myCases: a forgotten case does not stay here for ever
  const { data, error } = await db.from('dlv_early').select('*').eq('pharmacy_id', p.id).eq('state', 'open').order('at').limit(500); if (error) { console.error('coming: ' + error.message); return []; }
  const at = new Map(((data || []) as any[]).map((e) => [e.case_id, e])); if (!at.size) return [];
  const { data: cs, error: ce } = await db.from('dlv_case').select(CASE_COLS).in('id', [...at.keys()]).in('stage', ['agreed', 'details_confirmed']).is('removed_at', null).gte('cycle', since.toISOString().slice(0, 10)); if (ce) { console.error('coming: ' + ce.message); return []; }
  return ((cs || []) as any[]).map((c) => comingView(c, at.get(c.id).at, at.get(c.id).calls)).sort((a: any, b: any) => +b.urgent - +a.urgent || a.id - b.id);
}
export const comingView = (c: any, at: string, calls: unknown = []) => ({ id: c.id, at, saved: c.stage === 'details_confirmed', calls: (Array.isArray(calls) ? calls : []).filter((k: any) => k && ['no_answer', 'not_needed'].includes(k.what)).slice(-5).map((k: any) => ({ at: k.at, what: k.what })), full_name: String(c.member_name || '').trim(), card: String(c.member || ''), phone: normPhone(c.mobile) || String(c.mobile || ''), urgent: c.urgent === true,
  items: chosenItems(c).map((i: any) => ({ medicine: i.medicine, qty: i.qty, qty_type: i.qty_type })), slot_date: c.slot_date || null, slot_window: c.slot_window || '', area: c.area || '' });
export function view(c: any, p: any, appr: string[] = [], pullIn: any = null) {
  // what was approved for each item, when Sarwa Life withdrew the approval: the pharmacy dispenses that, not what was agreed. "No approval" is said
  // only when it is sure: not with a row a person ticked by hand (its item is not known), nor when the pharmacy uploaded an approval itself
  const { got, foreign, ...pv } = pullIn || {}, pull = pullIn ? pv : null, mineAppr = apprHere(c, pullIn), G: any[] = Array.isArray(got) ? got.filter((g: any) => g) : [], all: any[] = Array.isArray(c.items) ? c.items : [];
  const sure = G.length > 0 && G.every((g) => g.n != null) && (!c.approval_path || apprOurs(c));
  const appOf = (i: any) => { const m = G.filter((g) => g.n != null && +g.n === all.indexOf(i) && g.medicine === i.medicine);
    const u = (x: unknown) => String(x || '').toUpperCase().replace(/[^A-Z]/g, '').replace(/XES$/, 'X').replace(/S$/, '').replace(/^TABLET$/, 'TAB').replace(/^CAPSULE$/, 'CAP');   // Boxes = Box
    const one = m.length > 0 && m.every((g) => g.qty != null && u(g.unit) === u(m[0].unit)), sum = m.reduce((a, g) => a + (+g.qty || 0), 0);
    return m.length ? { approved: one ? (sum + ' ' + (m[0].unit || '')).trim() : m.map((g) => ((g.qty ?? '?') + ' ' + (g.unit || '')).trim()).join(' + '), other: !(one && sum === +i.qty && u(m[0].unit) === u(i.qty_type)) } : sure ? { no_approval: true } : {}; };
  const addr = p.delivers && ADDRESS_FROM.includes(c.stage);
  const v: Record<string, unknown> = {
    id: c.id, cycle: c.cycle, stage: c.stage, stage_at: c.stage_at, name: firstName(c.member_name), full_name: String(c.member_name || '').trim(), card: String(c.member || ''),
    // (34a, 1 Jan 2027, asked by the owner) the member's mobile from the start, as in the group message; hidden again when the case is over
    phone: PHONE_OVER.includes(c.stage) ? maskPhone(normPhone(c.mobile) || String(c.mobile || '')) : normPhone(c.mobile) || String(c.mobile || ''), urgent: c.urgent === true,
    items: chosenItems(c).map((i: any) => ({ medicine: i.medicine, qty: i.qty, qty_type: i.qty_type, ...appOf(i) })), slot_date: c.slot_date, slot_window: c.slot_window,
    destination: c.destination, missing: c.missing || [], fail_reason: c.fail_reason || '', approvals: appr, rated: c.rating != null,
    // (19 Dec 2026) the area (district only, no address) from the start, so the pharmacy can plan its trips per area and day
    area: c.area || '',
    // (19 Dec 2026) the i-CARE approval this pharmacy uploaded (yes / when – the file itself is not sent back)
    approval: mineAppr, approval_at: mineAppr ? c.approval_at || null : null, pull,
  };
  if (addr) Object.assign(v, { full_phone: c.mobile || '', address: c.address || '', map_link: c.map_link || '', area: c.area || '', receiver: c.receiver || '', receiver_phone: c.receiver_phone || '' });
  return v;
}
async function step(p: any, s: any, caseId: number, to: string, missing: unknown, failReason: unknown) {
  let miss: unknown = null;
  if (to === 'item_missing') {
    const [c] = await myCases(p, [caseId]); if (!c) fail('الحالة غير موجودة', 404);
    const meds = new Set(chosenItems(c).map((i: any) => String(i.medicine)));
    miss = (Array.isArray(missing) ? missing : []).filter((m: any) => m && meds.has(String(m.medicine))).slice(0, 20).map((m: any) => ({
      medicine: String(m.medicine), alternatives: String(m.alternatives || '').slice(0, 200), available_from: /^\d{4}-\d{2}-\d{2}$/.test(String(m.available_from || '')) ? m.available_from : '', by: 'pharmacy', choice: '' }));
    if (!(miss as unknown[]).length) fail('اختر الصنف الناقص');
  }
  if (to === 'delivery_failed' && !String(failReason || '').trim()) fail('اكتب سبب تعذر التسليم');
  const { data, error } = await db.rpc('dlv_provider_step', { p_case: caseId, p_provider: p.id, p_to: to, p_missing: miss, p_fail: failReason ? String(failReason) : null, p_actor: `${p.name} (${maskPhone(s.phone)})` });
  if (error) fail(/not found/i.test(error.message) ? 'الحالة غير موجودة' : /Not allowed/.test(error.message) ? 'هذه الخطوة غير متاحة الآن – حدّث الصفحة' : /approval first/.test(error.message) ? 'ارفع الموافقة أولاً' : /being checked/.test(error.message) ? 'فريق ثروة لايف بيراجع الموافقة – ما تصرفش وما ترفعش موافقة تانية لحد ما المراجعة تخلص' : error.message);
  return data;
}
export function stats(rows: any[], events: any[], today: string) {
  const ev = new Map<number, any[]>(); for (const e of events) { const L = ev.get(e.case_id) || []; L.push(e); ev.set(e.case_id, L); }
  const first = (id: number, st: string) => (ev.get(id) || []).filter((e) => e.to_stage === st).map((e) => e.at).sort()[0];
  const h = (a?: string, b?: string) => a && b ? (new Date(b).getTime() - new Date(a).getTime()) / 36e5 : null;
  const prep = rows.map((c) => h(first(c.id, 'at_provider'), first(c.id, 'ready'))).filter((x): x is number => x != null && x >= 0);
  const del = rows.filter((c) => first(c.id, 'delivered'));
  const onTime = del.filter((c) => c.slot_date && String(first(c.id, 'delivered')).slice(0, 10) <= String(c.slot_date)).length;
  const missing = rows.filter((c) => first(c.id, 'item_missing')).length;
  const rated = rows.filter((c) => c.rating != null);
  return {
    cases: rows.length, delivered: del.length, cancelled: rows.filter((c) => c.stage === 'cancelled').length,
    prepH: prep.length ? Math.round(prep.reduce((a, b) => a + b, 0) / prep.length * 10) / 10 : null,
    onTimePct: del.length ? Math.round(onTime / del.length * 100) : null,
    missingPct: rows.length ? Math.round(missing / rows.length * 100) : null,
    rating: rated.length ? Math.round(rated.reduce((a, c) => a + c.rating, 0) / rated.length * 10) / 10 : null,
    today,
  };
}

// ---- the team (Supervisor / Senior / Admin, signed in to Sarwa Chronic) ----
async function teamCaller(req: Request) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data } = await db.auth.getUser(token); if (!data?.user) return null;
  const { data: me } = await db.from('profiles').select('id,name,role,active').eq('id', data.user.id).maybeSingle();
  return me && me.active && ['admin', 'supervisor', 'senior'].includes(me.role) ? me : null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const b = await req.json().catch(() => ({}));
    const a = String(b.action || '');

    if (a.startsWith('team_')) {
      const me = await teamCaller(req); if (!me) return json({ error: 'Only a Supervisor, Senior or Admin can do this.' }, 403);
      if (a === 'team_requests') {
        // "forgot password" requests of the last 3 days (rows without a code)
        const { data } = await db.from('dlv_portal_code').select('id,requested_at,phone,provider_id,closed').is('code_hash', null).gte('requested_at', new Date(Date.now() - 3 * 864e5).toISOString()).order('requested_at', { ascending: false }).limit(200);
        return json({ ok: true, on: await portalOn(), rows: ((data || []) as any[]).map((r) => ({ ...r, has_code: false })) });
      }
      if (a === 'team_accounts') {
        const { data } = await db.from('dlv_portal_login').select('id,phone,provider_id,must_change,set_by,set_at,changed_at,fails,locked_until,last_login_at,temp_until,temp_by').order('phone').limit(500);
        const { data: jobs } = await db.from('wa_outbox').select('id,chat_id,status,created_at,sent_at,error,created_by_name,auto').eq('kind', 'pharmacy').gte('created_at', new Date(Date.now() - 7 * 864e5).toISOString()).order('id', { ascending: false }).limit(300);
        const last: Record<string, unknown> = {};
        for (const j of (jobs || []) as any[]) { const ph = '0' + String(j.chat_id).replace(/@c\.us$/, '').slice(2); if (!last[ph]) last[ph] = { ...j, chat_id: undefined }; }
        const pc = await portalCfg(), wa = await waState();
        return json({ ok: true, rows: data || [], wa: last, waSend: pc.waSend === true, whatsapp: { on: wa.on, linked: wa.linked, state: wa.state } });
      }
      if (a === 'team_password') {
        const pid = +b.provider_id, phone = normPhone(b.phone);
        const { data: p } = await db.from('dlv_provider').select('*').eq('id', pid).maybeSingle();
        if (!p) return json({ error: 'Pharmacy not found.' }, 400);
        if (!phone || !(p.phones || []).includes(phone)) return json({ error: 'This number is not one of the pharmacy’s numbers (Edit › Mobile numbers).' }, 400);
        if (b.via === 'whatsapp') { const q = await queuePassword(p, phone, me.name, me.id, false); return json({ ok: true, queued: true, ...q }); }
        const pw = tempPassword(), salt = randHex(16);
        const row = { phone, provider_id: pid, pass_hash: await passHash(pw, salt, PBKDF2_ITER), salt, iter: PBKDF2_ITER, must_change: true, set_by: me.name, set_at: nowIso(), changed_at: null, fails: 0, locked_until: null, temp_hash: null, temp_salt: null, temp_iter: null, temp_until: null, temp_by: null };
        const { data: had } = await db.from('dlv_portal_login').select('id').eq('phone', phone).maybeSingle();
        const { error } = had ? await db.from('dlv_portal_login').update(row).eq('id', (had as any).id) : await db.from('dlv_portal_login').insert(row);
        if (error) return json({ error: error.message }, 400);
        // the old password stops at once: every device of this number is signed out; its open requests are answered
        await db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: me.name + ' (new password)' }).eq('phone', phone).is('revoked_at', null);
        await db.from('dlv_portal_code').update({ closed: true }).eq('phone', phone).eq('closed', false).is('code_hash', null);
        await adminLog(had ? 'password reset' : 'password set', pid, { phone: maskPhone(phone) }, me.name, me.id);
        return json({ ok: true, password: pw, phone, active: !!p.active, on: await portalOn() });
      }
      if (a === 'team_dismiss') {
        await db.from('dlv_portal_code').update({ closed: true }).eq('id', +b.request_id);
        await adminLog('code request dismissed', +b.request_id, null, me.name, me.id);
        return json({ ok: true });
      }
      if (a === 'team_sessions') {
        const { data } = await db.from('dlv_portal_session').select('id,provider_id,phone,created_at,last_at,expires_at,revoked_at,revoked_by,agent').eq('provider_id', +b.provider_id).order('created_at', { ascending: false }).limit(50);
        return json({ ok: true, rows: ((data || []) as any[]).map((r) => ({ ...r, phone: r.phone === VIEW_PHONE ? 'view only' : maskPhone(r.phone) })) });
      }
      if (a === 'team_view') {   // (02b) Admin only: a 20-minute read-only session of this pharmacy's page; logged
        if (me.role !== 'admin') return json({ error: 'Only an Admin can open a pharmacy’s page.' }, 403);
        const pid = +b.provider_id; const { data: p } = await db.from('dlv_provider').select('id,name').eq('id', pid).maybeSingle();
        if (!p) return json({ error: 'Pharmacy not found.' }, 400);
        if (!(await portalOn())) return json({ error: 'The pharmacy portal is switched off – switch it on to see a pharmacy’s page.' }, 400);   // the page would show nothing
        const who = 'VIEW ONLY · ' + String(me.name || '').slice(0, 60);
        // the log line first: no view without it
        const { error: le } = await db.from('dlv_admin_log').insert({ what: 'viewed as pharmacy', ref: pid, changes: { minutes: VIEW_MIN }, actor_name: me.name, actor: me.id });
        if (le) return json({ error: 'The audit line could not be written – nothing was opened. Try again.' }, 500);
        const token = 'pv_' + randHex(32), until = new Date(Date.now() + VIEW_MIN * 60e3).toISOString();
        const { data: row, error } = await db.from('dlv_portal_session').insert({ token_hash: await sha256(token), provider_id: pid, phone: VIEW_PHONE, expires_at: until, agent: who }).select('id').single();
        if (error || !row) { await adminLog('view not opened', pid, { error: String((error && error.message) || 'no row').slice(0, 200) }, me.name, me.id); return json({ error: (error && error.message) || 'The view could not be opened.' }, 500); }   // the log stays truthful
        await db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: me.name + ' (new view)' }).eq('provider_id', pid).eq('phone', VIEW_PHONE).eq('agent', who).is('revoked_at', null).neq('id', (row as any).id);   // one open view per Admin and pharmacy
        return json({ ok: true, token, until, minutes: VIEW_MIN, name: (p as any).name });
      }
      if (a === 'team_signout') {
        let q = db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: me.name }).eq('provider_id', +b.provider_id).is('revoked_at', null);
        if (b.session_id) q = q.eq('id', +b.session_id);
        const { error } = await q; if (error) return json({ error: error.message }, 400);
        await adminLog(b.session_id ? 'device signed out' : 'all devices signed out', +b.provider_id, b.session_id ? { session: +b.session_id } : null, me.name, me.id);
        return json({ ok: true });
      }
      return json({ error: 'Unknown action' }, 400);
    }

    if (!(await portalOn())) return json({ error: 'البوابة متوقفة مؤقتاً – تواصل مع فريق ثروة لايف', off: true }, 503);

    if (a === 'forgot' || a === 'request_code') {
      const phone = normPhone(b.phone); if (!phone) return json({ error: 'اكتب رقم موبايل صحيح (01xxxxxxxxx)' }, 400);
      const since15 = new Date(Date.now() - 15 * 60e3).toISOString(), sinceDay = new Date(Date.now() - 864e5).toISOString(), sinceHour = new Date(Date.now() - 36e5).toISOString();
      const [{ count: c15 }, { count: cDay }, { count: cAll }] = await Promise.all([
        db.from('dlv_portal_code').select('id', { count: 'exact', head: true }).eq('phone', phone).gte('requested_at', since15),
        db.from('dlv_portal_code').select('id', { count: 'exact', head: true }).eq('phone', phone).gte('requested_at', sinceDay),
        db.from('dlv_portal_code').select('id', { count: 'exact', head: true }).gte('requested_at', sinceHour)]);
      if ((c15 || 0) >= 3 || (cDay || 0) >= 10 || (cAll || 0) >= 60) return json({ error: 'طلبات كثيرة – حاول بعد قليل' }, 429);
      const { data: ps } = await db.from('dlv_provider').select('*').contains('phones', [phone]).limit(1);
      const pv = ps && ps[0] ? (ps[0] as any) : null, pc = await portalCfg();
      let sent = false;
      if (pc.waSend === true && pv && pv.active) {
        try { await queuePassword(pv, phone, 'the pharmacy (forgot password)', null, true); sent = true; }
        catch (e) { await adminLog('password WhatsApp not queued', pv.id, { phone: maskPhone(phone), why: (e as Error).message }, 'portal'); }
      }
      await db.from('dlv_portal_code').insert({ phone, provider_id: pv ? pv.id : null, closed: sent });
      // the same answer for every number (nobody can test which numbers are registered)
      return json({ ok: true, msg: pc.waSend === true ? 'تم استلام طلبك. إذا كان الرقم مسجلاً لدى ثروة لايف ستصلك رسالة واتساب بكلمة سر مؤقتة خلال دقائق.' : 'تم تسجيل طلبك. سيتواصل معك فريق ثروة لايف ويرسل لك كلمة سر جديدة.' });
    }

    if (a === 'login') {
      const phone = normPhone(b.phone), pw = String(b.password || '');
      const bad = () => json({ error: 'رقم الموبايل أو كلمة السر غير صحيح' }, 400);
      const sinceHour = new Date(Date.now() - 36e5).toISOString();
      const { count: refused } = await db.from('dlv_admin_log').select('id', { count: 'exact', head: true }).eq('what', 'sign-in refused').gte('at', sinceHour);
      if ((refused || 0) >= 200) return json({ error: 'محاولات كثيرة – حاول بعد قليل' }, 429);
      if (!phone || !pw || pw.length > 200) return bad();
      const { data: acc } = await db.from('dlv_portal_login').select('*').eq('phone', phone).maybeSingle();
      if (!acc) { await passHash(pw, '00'.repeat(16), PBKDF2_ITER); await adminLog('sign-in refused', null, { phone: maskPhone(phone), why: 'no account' }, 'portal'); return bad(); }
      if (acc.locked_until && new Date(acc.locked_until).getTime() > Date.now()) {
        const min = Math.ceil((new Date(acc.locked_until).getTime() - Date.now()) / 60e3);
        return json({ error: `الدخول متوقف لهذا الرقم ${min} دقيقة بسبب محاولات خاطئة – أو اطلب كلمة سر جديدة من فريق ثروة لايف` }, 429);
      }
      let viaTemp = false;
      const mainOk = sameHex(await passHash(pw, acc.salt, acc.iter), acc.pass_hash);
      if (!mainOk && acc.temp_hash && acc.temp_until && new Date(acc.temp_until).getTime() > Date.now()) viaTemp = sameHex(await passHash(pw, acc.temp_salt, acc.temp_iter), acc.temp_hash);
      if (!mainOk && !viaTemp) {
        const fails = (acc.fails || 0) + 1, lock = fails >= MAX_FAILS;
        await db.from('dlv_portal_login').update({ fails: lock ? 0 : fails, locked_until: lock ? new Date(Date.now() + LOCK_MIN * 60e3).toISOString() : acc.locked_until }).eq('id', acc.id);
        await adminLog('sign-in refused', acc.provider_id, { phone: maskPhone(phone), why: lock ? 'wrong password – locked ' + LOCK_MIN + ' min' : 'wrong password' }, 'portal');
        return lock ? json({ error: `كلمة السر غير صحيحة ${MAX_FAILS} مرات – الدخول متوقف لهذا الرقم ${LOCK_MIN} دقيقة` }, 429) : bad();
      }
      const { data: p } = await db.from('dlv_provider').select('*').eq('id', acc.provider_id).maybeSingle();
      // the password is right: from here a clear answer does not reveal anything
      if (!p || !(p.phones || []).includes(phone)) return json({ error: 'هذا الرقم لم يعد مسجلاً للصيدلية – تواصل مع فريق ثروة لايف' }, 403);
      if (!p.active) return json({ error: 'حساب الصيدلية متوقف حالياً – تواصل مع فريق ثروة لايف' }, 403);
      if (viaTemp) {   // the WhatsApp password becomes the password; the pharmacy chooses its own next; other devices sign in again
        await db.from('dlv_portal_login').update({ pass_hash: acc.temp_hash, salt: acc.temp_salt, iter: acc.temp_iter, must_change: true, set_by: acc.temp_by || 'WhatsApp', set_at: nowIso(), changed_at: null, temp_hash: null, temp_salt: null, temp_iter: null, temp_until: null }).eq('id', acc.id);
        await db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: 'WhatsApp password used' }).eq('phone', phone).is('revoked_at', null);
        acc.must_change = true;
      }
      const token = 'pv_' + randHex(32);
      const { error } = await db.from('dlv_portal_session').insert({ token_hash: await sha256(token), provider_id: p.id, phone, expires_at: new Date(Date.now() + SESSION_DAYS * 864e5).toISOString(), agent: String(req.headers.get('user-agent') || '').slice(0, 120) });
      if (error) return json({ error: error.message }, 500);
      await db.from('dlv_portal_login').update({ fails: 0, locked_until: null, last_login_at: nowIso() }).eq('id', acc.id);
      await db.from('dlv_provider').update({ last_login_at: nowIso() }).eq('id', p.id);
      await adminLog('portal sign-in', p.id, { phone: maskPhone(phone), ...(viaTemp ? { with: 'WhatsApp password' } : {}) }, p.name);
      return json({ ok: true, token, provider: { name: p.name, delivers: p.delivers }, must_change: !!acc.must_change });
    }

    const { s, p, acc, view: viewing } = await session(b.token);
    if (viewRefused(viewing, a)) return json({ error: 'عرض فقط – لا يمكن تغيير أي شيء من هنا', view_only: true }, 403);   // (02b) before anything else
    if (a === 'change_password') {
      const old = String(b.old_password || ''), nw = String(b.new_password || '');
      if (!sameHex(await passHash(old, acc.salt, acc.iter), acc.pass_hash)) return json({ error: 'كلمة السر الحالية غير صحيحة' }, 400);
      const why = passwordProblem(nw, s.phone, old); if (why) return json({ error: why }, 400);
      const salt = randHex(16);
      await db.from('dlv_portal_login').update({ pass_hash: await passHash(nw, salt, PBKDF2_ITER), salt, iter: PBKDF2_ITER, must_change: false, changed_at: nowIso() }).eq('id', acc.id);
      // the other devices of this number sign in again with the new password
      await db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: 'pharmacy (password changed)' }).eq('phone', s.phone).is('revoked_at', null).neq('id', s.id);
      await adminLog('password changed by the pharmacy', p.id, { phone: maskPhone(s.phone) }, p.name);
      return json({ ok: true });
    }
    if (a === 'logout') { await db.from('dlv_portal_session').update({ revoked_at: nowIso(), revoked_by: viewing ? 'view closed' : 'pharmacy' }).eq('id', s.id); return json({ ok: true }); }
    if (acc.must_change) return json({ error: 'اختر كلمة سر جديدة أولاً', must_change: true }, 403);

    if (a === 'me') return json({ ok: true, provider: { name: p.name, delivers: p.delivers }, phone: viewing ? '' : maskPhone(s.phone), ...(viewing ? { view: true, until: s.expires_at } : {}) });
    if (a === 'cases') {
      const rows = await myCases(p), soon = await comingFor(p); const appr = await approvalsFor(rows);
      const pulls = await pullsFor(rows.filter((c) => !['closed', 'cancelled'].includes(c.stage)).map((c) => c.id)), mine = new Set(rows.map((c) => c.id));
      const { data: bk } = soon.length ? await db.rpc('dlv_book_on', { p_provider: p.id }) : { data: false };   // no answer = off
      const { data: nt } = await db.from('dlv_notice').select('id,at,case_id,kind,level,title,body,seen_at').eq('audience', 'pharmacy').eq('pharmacy_id', p.id).gte('at', new Date(Date.now() - 14 * 864e5).toISOString()).order('id', { ascending: false }).limit(40);
      return json({ ok: true, provider: { name: p.name, delivers: p.delivers }, cases: rows.map((c) => view(c, p, appr.get(c.id) || [], pulls.get(c.id) || null)).map((c) => viewing ? viewHide(c) : c), coming: viewing ? soon.map(viewHide) : soon, book: bk === true, ...(viewing ? { view: true, until: s.expires_at } : {}),
        notices: ((nt || []) as any[]).filter((n) => mine.has(n.case_id) || n.kind === 'now_halt' || soon.some((c: any) => c.id === n.case_id)) });   // (35f) “stop” is shown although the case left this pharmacy
    }
    if (a === 'notices_seen') {
      const ids = (Array.isArray(b.ids) ? b.ids : []).map((x: unknown) => +x).filter(Boolean).slice(0, 100);
      if (ids.length) await db.from('dlv_notice').update({ seen_at: nowIso(), seen_by: p.name }).in('id', ids).eq('audience', 'pharmacy').eq('pharmacy_id', p.id).is('seen_at', null);
      return json({ ok: true });
    }
    if (a === 'book_form' || a === 'book') {   // (35g) the pharmacy called the member: the address, the day, "no answer" or "not needed"
      const id = +b.case_id, lists = await bookLists(); if (!Number.isInteger(id) || id <= 0) return json({ error: 'الحالة غير موجودة' }, 404);
      let r: any;
      if (a === 'book_form') { const { data, error } = await db.rpc('dlv_book_form', { p_case: id, p_provider: p.id }); if (error) { console.error('book_form: ' + error.message); return json({ error: 'حصلت مشكلة – جرّب تاني' }, 500); } r = { ...data, ...lists }; }
      else {
        const i = bookInput(b, lists.windows); if (i.error) return json({ error: i.error }, 400);
        const { data, error } = await db.rpc('dlv_book', { p_case: id, p_provider: p.id, p: i.p, p_actor: `${p.name} (${maskPhone(s.phone)})` }); if (error) { console.error('book: ' + error.message); return json({ error: 'حصلت مشكلة – جرّب تاني' }, 500); } r = data;
      }
      return r && r.ok ? json(r) : json({ error: BOOK_WHY[r && r.code] || 'حصلت مشكلة – جرّب تاني' }, 400);
    }
    if (a === 'step') {
      // "dispensed" only with the approval: the upload below, or (21a) the approval Sarwa Life pulled in i-CARE is already on the case
      if (String(b.to || '') === 'dispensed') { const [c0] = await myCases(p, [+b.case_id]); if (!c0) return json({ error: 'الحالة غير موجودة' }, 404);
        const p0 = (await pullsFor([c0.id])).get(c0.id) || null, h0 = apprHold(c0, p0); if (h0) return json({ error: h0 }, 400);
        if (!c0.approval_path && !['planned', 'done'].includes((p0 || {}).state)) return json({ error: 'ارفع الموافقة أولاً' }, 400); }   // (22a) or our own withdrawal is planned: the approval comes by itself
      const c = await step(p, s, +b.case_id, String(b.to || ''), b.missing, b.fail_reason);
      const pl = c ? (await pullsFor([c.id])).get(c.id) || null : null, cm = c && c.approval_path && !apprHere(c, pl) ? { ...c, approval_path: null } : c;   // never another pharmacy's approval to the member
      const member = c && c.stage === 'delivered' ? await memberMsg(p, c, 'delivered') : c && c.stage === 'dispensed' ? await memberMsg(p, cm, 'dispensed') : undefined;
      return json({ ok: true, case: view(c, p, [], pl), ...(member ? { member } : {}) });
    }
    if (a === 'upload_approval') {   // (19 Dec 2026) the i-CARE approval → the case is dispensed → the member gets a WhatsApp with it
      const id = +b.case_id; const [c] = await myCases(p, [id]); if (!c) return json({ error: 'الحالة غير موجودة' }, 404);
      if (c.stage !== 'ready') return json({ error: 'هذه الخطوة غير متاحة الآن – حدّث الصفحة' }, 400);   // dispensed comes right after "ready"
      const h1 = apprHold(c, (await pullsFor([id])).get(id) || null); if (h1) return json({ error: h1 }, 400);   // also from a page that was opened before
      const raw = String(b.data || ''); if (!raw || raw.length > 9_000_000) return json({ error: 'الملف أكبر من ٦ ميجا' }, 400);
      let bytes: Uint8Array; try { bytes = Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0)); } catch { return json({ error: 'الملف ليس PDF أو صورة صحيحة' }, 400); }
      const f = approvalFile(b.mime, bytes); if (f.error) return json({ error: f.error }, 400);
      const path = `dlv-approval/${c.id}/${Date.now()}.${f.ext}`;
      const { error: ue } = await db.storage.from('chronic').upload(path, bytes, { contentType: String(b.mime), upsert: false });
      if (ue) return json({ error: 'لم يتم رفع الملف – حاول مرة أخرى' }, 500);
      const { error: e2 } = await db.from('dlv_case').update({ approval_path: path, approval_at: nowIso(), approval_by: `${p.name} (${maskPhone(s.phone)})` }).eq('id', c.id).eq('stage', c.stage);
      if (e2) return json({ error: e2.message }, 500);
      await adminLog('approval uploaded', p.id, { case: c.id, size: bytes.length, type: f.ext }, p.name);
      const c2 = await step(p, s, c.id, 'dispensed', null, null);
      const member = await memberMsg(p, { ...c2, approval_path: path }, 'dispensed');
      return json({ ok: true, case: view(c2, p), member });
    }
    if (a === 'bulk') {
      const to = String(b.to || ''); if (!BULK_TO.includes(to)) return json({ error: 'غير متاح للتحديد المتعدد' }, 400);
      const ids = (Array.isArray(b.case_ids) ? b.case_ids : []).map((x: unknown) => +x).filter(Boolean).slice(0, 50);
      const out: { id: number; ok: boolean; error?: string }[] = [];
      for (const id of ids) { try { await step(p, s, id, to, null, null); out.push({ id, ok: true }); } catch (e) { out.push({ id, ok: false, error: (e as Error).message }); } }
      return json({ ok: true, results: out });
    }
    if (a === 'stats') {
      const rows = await myCases(p); const ids = rows.map((c) => c.id);
      const { data: ev } = ids.length ? await db.from('dlv_event').select('case_id,to_stage,at').in('case_id', ids).not('to_stage', 'is', null) : { data: [] };
      const month = new Date().toISOString().slice(0, 7);
      return json({ ok: true, month: stats(rows.filter((c) => String(c.cycle).slice(0, 7) === month), (ev || []) as any[], nowIso().slice(0, 10)), all: stats(rows, (ev || []) as any[], nowIso().slice(0, 10)) });
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    const st = (e as Error & { status?: number }).status || 500;
    return json({ error: (e as Error).message }, st);
  }
});
