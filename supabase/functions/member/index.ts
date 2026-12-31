// The member's delivery page server (Chronic Delivery v2, step 2 – 15 Dec 2026). m.html talks only to this function.
// A member opens the one-time link from the WhatsApp offer (m.html#<token>); only the token's SHA-256 is stored (dlv_link).
// The page shows the member's first name, the masked card, the month and this month's items, and takes ONE answer:
//   delivery – the items, a day (only days that are possible), a time window, the place, the address or a map pin, the receiver
//   "I collect it myself" – with the reason
// The answer goes through dlv_member_answer (the same allowed moves and required details as an agent's change; the history says
// "Member (page)"). The member can change it until the case goes to the pharmacy. The link stops after the month (+3 days), when a
// new link is sent, or after too many opens / answers. Nothing is sent from here and nothing is written to i-CARE.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false, autoRefreshToken: false } });

export const OPEN_STAGES = ['prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed'];
export const MAX_OPENS = 300;
export const MAX_ANSWERS = 20;
export const SELF_REASONS = ['self', 'other_pharmacy', 'travelling', 'not_this_month', 'stopped', 'bad_experience', 'other'];
export const DEFAULT_WINDOWS = ['09:00–13:00', '13:00–17:00', '17:00–21:00'];
// (19 Dec 2026) the member picks the area from a list (Admin › Pharmacy portal › Member offers can change it), so the team and the
// pharmacy can count the orders per area; "Arabic | English" – the page shows the Arabic, the pharmacy portal either. Another area: free text.
export const DEFAULT_AREAS = ['مدينة نصر | Nasr City', 'مصر الجديدة | Heliopolis', 'التجمع والقاهرة الجديدة | New Cairo', 'الرحاب | El Rehab', 'مدينتي | Madinaty',
  'الشروق | El Shorouk', 'العبور | El Obour', 'مدينة بدر | Badr City', 'المعادي | Maadi', 'المقطم | Mokattam', 'حلوان | Helwan', 'الزمالك | Zamalek',
  'وسط البلد | Downtown', 'جاردن سيتي والمنيل | Garden City & Manial', 'شبرا | Shubra', 'عين شمس | Ain Shams', 'حدائق القبة | Hadayek El Kobba',
  'الزيتون | El Zeitoun', 'السلام والمرج | El Salam & El Marg', 'الدقي | Dokki', 'المهندسين | Mohandessin', 'العجوزة | Agouza', 'الهرم | Haram', 'فيصل | Faisal',
  'إمبابة | Imbaba', 'حدائق الأهرام | Hadayek El Ahram', '٦ أكتوبر | 6th of October', 'الشيخ زايد | Sheikh Zayed', 'الإسكندرية | Alexandria'];
export const HELP = { wa: '01011990539', mail: 'Chronic@sarwa.life' };
export const areasOf = (cfg: any) => (Array.isArray(cfg && cfg.areas) && cfg.areas.length ? cfg.areas : DEFAULT_AREAS).map((a: unknown) => String(a ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80)).filter(Boolean).slice(0, 80) as string[];
export const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
export const monthAr = (cycle: string) => MONTHS_AR[+String(cycle).slice(5, 7) - 1] + ' ' + String(cycle).slice(0, 4);
export const firstName = (n: unknown) => String(n || '').trim().split(/\s+/)[0] || '';
export const maskCard = (c: unknown) => { const s = String(c || ''); return s.length > 4 ? '•••' + s.slice(-4) : s; };
export function normPhone(s: unknown) {
  let d = String(s || '').replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length === 12) d = d.slice(2);
  if (d.length === 10 && d.startsWith('1')) d = '0' + d;
  return /^01[0125]\d{8}$/.test(d) ? d : '';
}
export const cairoToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// the same day one month later (31 Jan → 28 Feb): the start of the next cycle
export const nextSameDay = (iso: string) => { const y = +iso.slice(0, 4), m = +iso.slice(5, 7), d = +iso.slice(8, 10); const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10); };
// (21h) the hour in Cairo now (0–23)
export const cairoHour = (now = new Date()) => +new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hourCycle: 'h23' }).format(now);
// (22m) the closed weekdays, safe: a wrong list (all seven days closed, or nothing valid) falls back to Friday – the page never runs out of days
export function closedOf(cfg: { closedDays?: unknown } = {}) {
  const c = Array.isArray(cfg.closedDays) ? [...new Set(cfg.closedDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))] : [5];
  return c.length >= 7 ? [5] : c;
}
// (21h) the medicine still waits on i-CARE (member type posted / partial): today (until 15:00) and tomorrow are offered too (pure; tested)
export function dayChoices(base: string[], today: string, mtype: unknown, hour: number, cfg: { closedDays?: number[] } = {}) {
  if (!['posted', 'partial'].includes(String(mtype || ''))) return base;
  const closed = closedOf(cfg);
  const extra = [today, addDays(today, 1)].filter((d, i) => (i > 0 || hour < 15) && !closed.includes(new Date(d + 'T00:00:00Z').getUTCDay()));
  return [...new Set([...extra, ...base])].sort();
}
// (21h) today only the windows that start at least 2 hours from now (pure; tested)
export const windowsFor = (day: string, today: string, windows: string[], hour: number) => day !== today ? windows : windows.filter((w) => +String(w).slice(0, 2) >= hour + 2);
const monthEnd = (cycle: string) => { const y = +cycle.slice(0, 4), m = +cycle.slice(5, 7); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
// the member's own period: from the contract's Starting Day to the day before the same day next month (old cases: the month)
export function cycleSpan(cycle: string, cycleStart = '') {
  const own = /^\d{4}-\d{2}-\d{2}$/.test(cycleStart) && cycleStart.slice(0, 7) === cycle.slice(0, 7);
  return { start: own ? cycleStart : cycle.slice(0, 7) + '-01', end: own ? addDays(nextSameDay(cycleStart), -1) : monthEnd(cycle) };
}
// (22m) the member's dispense day in this period (pure; tested): the newest GlobeMed dispense date of the case's medicines (else the newest
// i-CARE approval of them); inside the period it is the day itself, otherwise the same day of the month inside the period. '' = not known.
export function dueDay(dates: string[], start: string, end: string) {
  const d = (dates || []).map((x) => String(x || '').slice(0, 10)).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort().pop();
  if (!d) return '';
  if (d >= start && d <= end) return d;
  const dd = +d.slice(8, 10);
  for (let x = start; x <= end; x = addDays(x, 1)) { const last = new Date(Date.UTC(+x.slice(0, 4), +x.slice(5, 7), 0)).getUTCDate(); if (+x.slice(8, 10) === Math.min(dd, last)) return x; }
  return '';
}
// (22m) the days on the page (pure; tested): the dispense day and the day after it first come in (also inside the lead days, never before
// today, today only before 15:00, a closed day moves to the next open one), then the usual days. Never empty: when nothing is left,
// the next three open days from tomorrow.
export function smartDays(base: string[], due: string, today: string, hour: number, cfg: { closedDays?: number[] } = {}, end = '') {
  const closed = closedOf(cfg), open = (d: string) => !closed.includes(new Date(d + 'T00:00:00Z').getUTCDay());
  const nextOpen = (d: string) => { for (let i = 0; i < 8 && !open(d); i++) d = addDays(d, 1); return d; };
  const ok = (d: string) => d > today || (d === today && hour < 15);
  const extra: string[] = [];
  if (due) { const a = nextOpen(due), b = nextOpen(addDays(a, 1)); for (const d of [a, b]) if (ok(d) && (!end || d <= end)) extra.push(d); }
  let out = [...new Set([...extra, ...(base || []).filter(ok)])].sort();
  if (!out.length) { out = []; for (let d = nextOpen(addDays(today, 1)); out.length < 3; d = nextOpen(addDays(d, 1))) out.push(d); }
  return out;
}
// the days a member may choose: from (today + lead days) or the start of the member's cycle, to the cycle's last day, without closed
// weekdays. (18 Dec 2026) The cycle starts on the contract's Starting Day (cycleStart, e.g. 15 Jan → to 14 Feb); old cases: the month.
export function offerDays(cycle: string, today: string, cfg: { leadDays?: number; closedDays?: number[] } = {}, cycleStart = '') {
  const lead = Math.max(1, Math.min(10, Number.isFinite(+(cfg.leadDays as number)) ? +(cfg.leadDays as number) : 2));
  const closed = closedOf(cfg);   // Friday by default; never all seven days (22m)
  const { start, end } = cycleSpan(cycle, cycleStart); const out: string[] = [];
  for (let d = [addDays(today, lead), start].sort()[1]; d <= end; d = addDays(d, 1)) if (!closed.includes(new Date(d + 'T00:00:00Z').getUTCDay())) out.push(d);
  return out;
}
const MAP_RE = /^https:\/\/(maps\.google\.com\/|www\.google\.com\/maps|google\.com\/maps|maps\.app\.goo\.gl\/|goo\.gl\/maps\/)[^\s<>"']{0,280}$/;
const clean = (s: unknown, n: number) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
// the answer, checked against the case (pure; tested) → { ok, value } or { ok: false, why } (the why is shown to the member, Arabic)
export function checkAnswer(b: any, c: any, days: string[], windows: string[], areas: string[] | null = null) {
  const choice = b && b.choice;
  if (choice === 'self') {
    const reason = SELF_REASONS.includes(b.reason) ? b.reason : '';
    if (!reason) return { ok: false, why: 'اختار السبب من فضلك' };
    return { ok: true, value: { choice, reason, note: clean(b.note, 300) } };
  }
  if (choice !== 'delivery') return { ok: false, why: 'اختار التوصيل أو الصرف بنفسك' };
  const n = (c.items || []).length;
  const items = [...new Set((Array.isArray(b.items) ? b.items : []).map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < n).sort((x, y) => x - y);
  if (!items.length) return { ok: false, why: 'اختار صنف واحد على الأقل' };
  if (!days.includes(String(b.slot_date))) return { ok: false, why: 'اختار يوم من الأيام المتاحة' };
  if (!windows.includes(String(b.slot_window))) return { ok: false, why: 'اختار المعاد المناسب' };
  if (!['home', 'work', 'other'].includes(b.destination)) return { ok: false, why: 'اختار مكان التوصيل' };
  let address = clean(b.address, 300); const map = clean(b.map_link, 300);
  if (map && !MAP_RE.test(map)) return { ok: false, why: 'رابط الموقع مش مفهوم – استخدم زر "حدد موقعي" أو اكتب العنوان' };
  const rp = b.receiver_phone ? normPhone(b.receiver_phone) : '', ap = b.alt_phone ? normPhone(b.alt_phone) : '';
  if (b.receiver_phone && !rp) return { ok: false, why: 'رقم موبايل المستلم مش صحيح' };
  if (b.alt_phone && !ap) return { ok: false, why: 'الرقم الإضافي مش صحيح' };
  // (19 Dec 2026) the area: one of the list, or another area the member writes (at least 2 letters)
  const area = clean(b.area, 80);
  if (areas && !areas.includes(area) && area.length < 2) return { ok: false, why: 'اختار المنطقة' };
  // (20 Dec 2026, 21f) the address is optional – the area is enough; the team confirms the details on the call. Empty → the area stands in.
  if (!address && !map) { if (area.length < 2) return { ok: false, why: 'اختار المنطقة أو اكتب العنوان' }; address = area; }
  return { ok: true, value: { choice, items, slot_date: String(b.slot_date), slot_window: String(b.slot_window), destination: b.destination, address, map_link: map, area,
    receiver: clean(b.receiver, 80), receiver_phone: rp, alt_phone: ap } };
}
// what the page shows (pure; tested): never the full card, the mobile, the address of another case or anything of i-CARE
export function viewOf(c: any, days: string[], windows: string[], areas: string[] = DEFAULT_AREAS) {
  const locked = !OPEN_STAGES.includes(c.stage);
  return {
    first: firstName(c.member_name), card: maskCard(c.member), month: monthAr(c.cycle), cycle: String(c.cycle).slice(0, 7), locked,
    items: (c.items || []).map((i: any, k: number) => ({ k, medicine: clean(i.medicine, 160), qty: i.qty ?? null, qty_type: clean(i.qty_type, 30), ends: i.ends_soon && i.cov_end ? i.cov_end : null })),
    days: locked ? [] : days, windows, areas, help: HELP,
    // (30b) "yes" on WhatsApp has no day yet: the page opens on the choices, filled with what is known
    answer: c.answer_via ? { choice: c.stage === 'not_needed' ? 'self' : c.decision === 'agreed' && !(c.answer_via === 'whatsapp' && !c.slot_date) ? 'delivery' : '', items: (c.chosen || []).length ? c.chosen : (c.items || []).map((_: any, k: number) => k), slot_date: c.slot_date, slot_window: c.slot_window,
      destination: c.destination, address: c.address, map_link: c.map_link, area: c.area, receiver: c.receiver, receiver_phone: c.receiver_phone, alt_phone: c.alt_phone,
      reason: c.not_needed_reason, code: c.decision === 'agreed' ? c.delivery_code : null, at: c.answer_at } : null,
  };
}
async function sha256(s: string) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
async function offerCfg() {
  const { data } = await db.from('events').select('d').eq('type', 'settings').eq('d->>section', 'dlvOffer').order('seq', { ascending: false }).limit(1);
  return ((data && data[0] && (data[0] as any).d && (data[0] as any).d.value) || {}) as { on?: boolean; leadDays?: number; closedDays?: number[]; windows?: string[]; areas?: string[] };
}
// (22m) the case's medicines: their newest GlobeMed dispense date, else their newest i-CARE approval → the dispense day in this period
async function dueOf(c: any, start: string, end: string) {
  try {
    // by the codes only when every item has one: with one uncoded item all the member's medicines count, as before (27 Dec 2026)
    const its = c.items || [], coded = its.map((i: any) => String(i.med_code || '')).filter(Boolean), codes = coded.length === its.length ? coded : [];
    const { data: mm } = await db.from('member_meds').select('med_code,last_dist').eq('member', c.member);
    const g = (mm || []).filter((x: any) => !codes.length || codes.includes(String(x.med_code))).map((x: any) => String(x.last_dist || ''));
    let due = dueDay(g, start, end);
    if (!due) {
      const { data: mi } = await db.from('member_icare').select('d').eq('member', c.member).maybeSingle();
      const meds = mi && (mi as any).d && Array.isArray((mi as any).d.meds) ? (mi as any).d.meds : [];
      due = dueDay(meds.filter((x: any) => x && (!codes.length || codes.includes(String(x.code)))).map((x: any) => String(x.date || '')), start, end);
    }
    return due;
  } catch (_e) { return ''; }   // never stops the page
}
async function linkOf(token: unknown) {
  const t = String(token || ''); if (!/^[A-Za-z0-9_-]{32,64}$/.test(t)) return null;
  const { data } = await db.from('dlv_link').select('*').eq('token_hash', await sha256(t)).maybeSingle();
  return data as any;
}
// (30h, 30 Dec 2026) the files of a Call Center reply: m.html#f.<token>. The database counts the tries and keeps the log (mcc_link_open);
// only after the last 4 digits of the card are right are the files named and opened, by addresses that work 5 minutes (a stopped link must not stay open for long).
const FILE_URL_SEC = 300;
async function fileLink(b: any, ua: string) {
  const t = String(b.t || ''); if (!/^[a-f0-9]{32}$/.test(t)) return { state: 'gone' };
  const { data, error } = await db.rpc('mcc_link_open', { p_hash: await sha256(t), p_last4: String(b.code ?? '').slice(0, 20), p_who: clean(ua, 200) });
  if (error || !data) throw new Error('link not read'); const r = data as any; if (r.state !== 'ok') return r;
  const { data: su, error: e2 } = await db.storage.from('chronic').createSignedUrls(r.files.map((f: any) => String(f.path)), FILE_URL_SEC); if (e2) throw new Error(e2.message);
  return { state: 'ok', request: r.request, until: r.until, files: r.files.map((f: any, i: number) => ({ name: clean(f.name, 160), size: +f.size || 0, url: (su || [])[i]?.signedUrl || '' })) };
}
const GONE = 'الرابط ده مبقاش شغال. لو محتاج تعدّل طلبك كلّمنا على واتساب فريق الأدوية المزمنة ' + HELP.wa + '.';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const b = await req.json().catch(() => ({}));
    const a = String(b.action || '');
    if (a === 'files') return json(await fileLink(b, req.headers.get('user-agent') || ''));
    if (a !== 'open' && a !== 'answer') return json({ error: 'unknown action' }, 400);
    const L = await linkOf(b.t);
    if (!L || L.revoked_at || Date.parse(L.expires_at) < Date.now() || L.opens >= MAX_OPENS) return json({ gone: true, why: GONE });
    const { data: c } = await db.from('dlv_case').select('*').eq('id', L.case_id).maybeSingle();
    if (!c || c.stage === 'cancelled') return json({ gone: true, why: GONE });
    const cfg = await offerCfg();
    const windows = Array.isArray(cfg.windows) && cfg.windows.length ? cfg.windows.map((w) => clean(w, 20)).filter(Boolean).slice(0, 6) : DEFAULT_WINDOWS;
    const today = cairoToday(), hour = cairoHour();
    // (22m) the dispense day (GlobeMed, else i-CARE) first; never an empty list
    const span = cycleSpan(String(c.cycle), c.cycle_start ? String(c.cycle_start) : '');
    const due = await dueOf(c, span.start, span.end);
    const days = smartDays(dayChoices(offerDays(String(c.cycle), today, cfg, c.cycle_start ? String(c.cycle_start) : ''), today, c.mtype, hour, cfg), due, today, hour, cfg, span.end), areas = areasOf(cfg);
    // (21h) the page: today's windows, and the case agent's number as the help line (the team number when none)
    const { data: aw } = await db.rpc('dlv_agent_wa', { p_case: c.id });
    const page = (x: any) => Object.assign(viewOf(x, days, windows, areas), { today, due: days.includes(due) ? due : '', todayWindows: windowsFor(today, today, windows, hour), help: { wa: typeof aw === 'string' && /^01[0125]\d{8}$/.test(aw) ? aw : HELP.wa, mail: HELP.mail } });
    if (a === 'open') {
      await db.from('dlv_link').update({ opens: L.opens + 1, last_open_at: new Date().toISOString(), first_open_at: L.first_open_at || new Date().toISOString() }).eq('id', L.id);
      return json({ ok: true, view: page(c) });
    }
    // answer
    if (!OPEN_STAGES.includes(c.stage)) return json({ ok: false, why: 'طلبك اتبعت للصيدلية خلاص. لو محتاج تغيّر حاجة كلّمنا على واتساب فريق الأدوية المزمنة.' });
    if (L.answers >= MAX_ANSWERS) return json({ ok: false, why: 'اتسجّلت تعديلات كتير – كلّمنا على واتساب علشان نساعدك.' });
    const chk = checkAnswer(b, c, days, windowsFor(String(b && b.slot_date || ''), today, windows, hour), areas) as any;
    if (!chk.ok) return json({ ok: false, why: chk.why });
    const { data: r, error } = await db.rpc('dlv_member_answer', { p_case: c.id, p: chk.value });
    if (error) return json({ ok: false, why: /locked/.test(error.message) ? 'طلبك اتبعت للصيدلية خلاص. لو محتاج تغيّر حاجة كلّمنا على واتساب فريق الأدوية المزمنة.' : 'حصلت مشكلة ومقدرناش نسجّل اختيارك – جرّب تاني بعد شوية.' });
    await db.from('dlv_link').update({ answers: L.answers + 1, answered_at: new Date().toISOString() }).eq('id', L.id);
    const { data: c2 } = await db.from('dlv_case').select('*').eq('id', c.id).maybeSingle();
    return json({ ok: true, result: r, view: page(c2 || c) });
  } catch (_e) {
    return json({ error: 'server error' }, 500);
  }
});
