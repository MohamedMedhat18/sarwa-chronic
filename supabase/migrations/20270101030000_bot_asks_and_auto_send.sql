-- 34b (1 Jan 2027): the bot asks for the address, the day and the time; the system asks a member whose case was agreed by hand; a complete case goes to the pharmacy by itself.
-- EVERYTHING HERE IS OFF until an Admin switches it on (settings section dlvOffer): talk (A), ask (B), autoSend (C): 'off' | 'test' | 'on'; anything else = off. With all off, every function
-- that is replaced here (dlv_wa_answer, dlv_send_pharmacy, dlv_need_rows, incident_find, incident_jobs) gives the same result as before.
--   A  after the yes: the address → a numbered list of days → the time → "details confirmed". Only empty fields are filled; what an agent wrote stays.
--   B  dlv_ask_tick (every 10 minutes, in the database): "agreed" by hand and something is missing → ONE message that asks only for it, one reminder 8 hours later, then a call for the agent.
--   C  dlv_auto_send (11:05, 15:05, 19:05 Cairo; what would be too late at the next of these goes at the next full hour, 09–21): one message per pharmacy and day. 'test' = only on paper (dlv_auto_log). 'on' = only the pharmacies of the list autoPharm.
-- Additive: two new tables, one new column, one more word allowed in a check. No row is changed or deleted.
-- Undo: switch off, then: select cron.unschedule('dlv_ask_tick'); select cron.unschedule('dlv_auto_send'); re-run dlv_wa_answer and dlv_need_rows from 20270101010000, dlv_send_pharmacy from 20261231190000,
--   incident_find / incident_jobs from 20261231550000; drop trigger wa_outbox_talk on wa_outbox; the tables can stay.
begin;

-- the step 'day' (the check has no name of ours: looked up)
do $do$ declare n text; begin
  for n in select conname from pg_constraint where conrelid = 'public.dlv_offer_wa'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%step%' and pg_get_constraintdef(oid) ilike '%window%' loop execute format('alter table public.dlv_offer_wa drop constraint %I', n); end loop;
  alter table public.dlv_offer_wa add constraint dlv_offer_wa_step_check check (step in ('', 'address', 'day', 'window', 'reason'));
end $do$;
alter table public.dlv_offer_wa add column if not exists days jsonb;   -- the very list of days the member saw: "2" means the second of these

create table if not exists public.dlv_ask (   -- one conversation opened by the system per case, ever
  case_id     bigint primary key references public.dlv_case (id) on delete cascade,
  state       text not null default 'queued' check (state in ('queued', 'asked', 'reminded', 'answered', 'call', 'done')),
  asked_at    timestamptz,
  reminded_at timestamptz,
  why         text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists dlv_ask_state on public.dlv_ask (state) where state in ('queued', 'asked', 'reminded', 'answered');
create table if not exists public.dlv_auto_log (   -- what the automatic send did, or would have done ('paper')
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  mode        text not null check (mode in ('paper', 'on')),
  pharmacy_id bigint,
  day         date,
  cases       bigint[] not null default '{}',
  held        jsonb not null default '[]'::jsonb,   -- [{ case, why }]
  error       text
);
create index if not exists dlv_auto_log_at on public.dlv_auto_log (at desc);
alter table public.dlv_ask enable row level security; alter table public.dlv_auto_log enable row level security;
revoke all on public.dlv_ask, public.dlv_auto_log from public, anon, authenticated;
grant select on public.dlv_ask, public.dlv_auto_log to authenticated, service_role;   -- written only by the functions below
drop policy if exists "members read dlv_ask" on public.dlv_ask;
create policy "members read dlv_ask" on public.dlv_ask for select to authenticated using (public.is_member());
drop policy if exists "members read dlv_auto_log" on public.dlv_auto_log;
create policy "members read dlv_auto_log" on public.dlv_auto_log for select to authenticated using (public.is_member());

-- ---- the switches ----
create or replace function public.dlv_offer_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select e.d->'value' from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1), '{}'::jsonb)
$$;
create or replace function public.dlv_auto_on(p_key text, p_member text) returns boolean language sql stable security definer set search_path = public as $$
  select case o->>p_key when 'on' then true when 'test' then dlv_test_card(p_member) else false end and case o->>'reply' when 'on' then true when 'test' then dlv_test_card(p_member) else false end   -- nobody is asked for a number when answers on WhatsApp are not read
    from (select dlv_offer_cfg() as o) q
$$;
create or replace function public.dlv_auto_since(p_key text) returns timestamptz language plpgsql stable security definer set search_path = public as $$
begin return coalesce((dlv_offer_cfg()->>p_key)::timestamptz, 'infinity'); exception when others then return 'infinity'; end $$;   -- no start date = nothing is old enough

-- ---- the days ----
-- may this case be delivered on that day, when the pharmacy is told at p_at? '' = yes. p_near: tomorrow is allowed for a medicine that waits on i-CARE (as in dlv_send_pharmacy)
create or replace function public.dlv_day_why(c public.dlv_case, d date, p_at timestamptz, p_near boolean) returns text language plpgsql stable security definer set search_path = public as $$
declare o jsonb := dlv_offer_cfg(); b jsonb; pv dlv_provider; today date := (p_at at time zone 'Africa/Cairo')::date; s date := coalesce(c.cycle_start, c.cycle); x date; n int := 0; big int; lead numeric; need numeric;
begin
  if d is null then return 'no day'; end if;
  if d <= today then return 'the day has passed or is today'; end if;
  if d < s or d >= (s + interval '1 month')::date then return 'outside the cycle of the member'; end if;
  x := dlv_dispense_day(c); if x is not null and d < x then return 'before the dispense day (' || to_char(x, 'DD/MM') || ')'; end if;
  select min(left(i.v->>'cov_end', 10)::date) into x from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality i(v, k)
    where (coalesce(jsonb_array_length(c.chosen), 0) = 0 or c.chosen @> to_jsonb(i.k - 1)) and nullif(i.v->>'cov_end', '') is not null;
  if d > x then return 'after the end of an approval (' || to_char(x, 'DD/MM') || ')'; end if;
  if (case when jsonb_typeof(o->'closedDays') = 'array' then o->'closedDays' else '[5]'::jsonb end) @> to_jsonb(extract(dow from d)::int) then return 'no delivery on that weekday'; end if;
  b := dlv_batch_cfg(); big := greatest(1, least(500, coalesce((b->>'big')::int, 40)));
  if c.pref_pharmacy is not null then
    select * into pv from dlv_provider where id = c.pref_pharmacy;
    if pv.id is null or not pv.active then return 'the pharmacy is not active on the portal'; end if;
    if not (extract(dow from d)::smallint = any (pv.work_days)) then return 'the pharmacy does not work that day'; end if;
    if d = any (pv.holidays) then return 'the pharmacy is closed that day'; end if;
    select t.n into n from dlv_batch t where t.provider_id = pv.id and t.day = d; n := coalesce(n, 0);
    if pv.daily_cap is not null and n + 1 > pv.daily_cap then return 'the pharmacy is full that day'; end if;
  end if;
  lead := extract(epoch from ((d::timestamp at time zone 'Africa/Cairo') - p_at)) / 3600;
  need := case when n + 1 > big then greatest(0, least(168, coalesce((b->>'bigLeadH')::numeric, 48))) else greatest(0, least(168, coalesce((b->>'smallLeadH')::numeric, 24))) end;
  if lead < need and not (p_near and n + 1 <= big and d = today + 1 and coalesce(c.mtype, '') in ('posted', 'partial')) then return 'too near: the pharmacy needs ' || need || ' hours'; end if;
  return '';
end $$;
-- the next time the automatic send runs, at least an hour from p_at (11, 15, 19 Cairo + 5 minutes)
create or replace function public.dlv_auto_next(p_at timestamptz) returns timestamptz language sql stable set search_path = public as $$
  select min(x) from (select ((((p_at at time zone 'Africa/Cairo')::date + k)::timestamp + make_interval(hours => h, mins => 5)) at time zone 'Africa/Cairo') as x from generate_series(0, 1) k, unnest(array[11, 15, 19]) h) q where x >= p_at + interval '1 hour'
$$;
-- the next hourly look of the automatic send (09:05 … 21:05 Cairo) at or after p_at
create or replace function public.dlv_auto_run(p_at timestamptz) returns timestamptz language sql stable set search_path = public as $$
  select min(x) from (select ((((p_at at time zone 'Africa/Cairo')::date + k)::timestamp + make_interval(hours => h, mins => 5)) at time zone 'Africa/Cairo') as x from generate_series(0, 1) k, generate_series(9, 21) h) q where x >= p_at
$$;
-- the first six days the member may choose: from the day AFTER the dispense day (the approval is made on that day), in time for the pharmacy
create or replace function public.dlv_day_list(c public.dlv_case) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare at_ timestamptz := dlv_auto_next(now()); d date; s date := coalesce(c.cycle_start, c.cycle); r jsonb := '[]'::jsonb;
begin
  d := greatest((at_ at time zone 'Africa/Cairo')::date + 1, s, coalesce(dlv_dispense_day(c) + 1, s));
  while d < (s + interval '1 month')::date and jsonb_array_length(r) < 6 loop
    if dlv_day_why(c, d, at_, false) = '' then r := r || to_jsonb(to_char(d, 'YYYY-MM-DD')); end if; d := d + 1;
  end loop;
  return r;
end $$;

-- ---- B: what is missing, and the question ----
create or replace function public.dlv_ask_need(c public.dlv_case) returns text language sql immutable set search_path = public as $$
  select case when c.destination is null then 'place'
    when coalesce(btrim(c.map_link), '') = '' and (coalesce(btrim(c.address), '') = '' or c.address is not distinct from c.area) then 'address'
    when c.slot_date is null then 'day' when coalesce(btrim(c.slot_window), '') = '' then 'window' else '' end
$$;
create or replace function public.dlv_talk_hours(p_now timestamptz) returns boolean language sql stable security definer set search_path = public as $$
  select extract(hour from l) >= case when o->>'sendFrom' ~ '^\d+$' then (o->>'sendFrom')::int else 10 end and extract(hour from l) < case when o->>'sendTo' ~ '^\d+$' then (o->>'sendTo')::int else 20 end
     and not (coalesce(o->>'noFriday', 'true') <> 'false' and extract(dow from l) = 5)
    from (select dlv_offer_cfg() as o, p_now at time zone 'Africa/Cairo' as l) q
$$;
-- { step, days, text }: only the first missing thing is asked for
create or replace function public.dlv_ask_text(c public.dlv_case, p_n int, p_lang text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare en boolean := p_lang = 'en'; need text := dlv_ask_need(c); first text := split_part(btrim(coalesce(c.member_name, '')), ' ', 1); q text; lst jsonb; o jsonb := dlv_offer_cfg(); hi text; at_ text;
        dn text[] := case when p_lang = 'en' then array['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] else array['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'] end;
begin
  if need = '' then return null; end if;
  hi := case when c.source = 'trial' then '🧪 تجربة – مش عرض حقيقي' || E'\n' else '' end || case when en then 'Hello' || coalesce(' ' || nullif(first, ''), '') || ' 🌿' else 'أهلاً' || coalesce(' ' || nullif(first, ''), '') || ' 🌿' end || E'\n'
     || case when p_n = 2 then case when en then 'A reminder about the delivery of your monthly medicine.' else 'بنفكّر حضرتك بخصوص توصيل علاجك الشهري.' end
             else case when en then 'About the delivery of your monthly medicine that we agreed on:' else 'بخصوص توصيل علاجك الشهري اللي اتفقنا عليه:' end end || E'\n';
  at_ := case when coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area then case when en then 'Address: ' else 'العنوان: ' end || btrim(c.address) || E'\n' else '' end;
  if need = 'place' then q := case when en then E'Reply with the number:\n1️⃣ Yes, deliver home\n2️⃣ Deliver to work\n3️⃣ No, thanks' else E'ابعت رقم الاختيار:\n1️⃣ أيوه وصّلوه البيت\n2️⃣ وصّلوه الشغل\n3️⃣ لا شكراً' end;
  elsif need = 'address' then q := case when en then 'Please send the full ' || case c.destination when 'work' then 'work' else 'home' end || ' address in one message (area, street, building, floor).' else 'من فضلك ابعت عنوان ' || case c.destination when 'work' then 'الشغل' else 'البيت' end || ' بالتفصيل في رسالة واحدة (المنطقة، الشارع، رقم العمارة، الدور).' end;
  elsif need = 'day' then
    lst := dlv_day_list(c); if jsonb_array_length(lst) = 0 then return null; end if;
    q := at_ || case when en then 'Which day suits you? Reply with the number:' else 'إيه اليوم المناسب للتوصيل؟ ابعت الرقم:' end || (select string_agg(E'\n' || n || '️⃣ ' || dn[extract(dow from x::date)::int + 1] || ' ' || to_char(x::date, 'DD/MM'), '' order by n) from jsonb_array_elements_text(lst) with ordinality t(x, n));
  else
    q := at_ || case when c.slot_date is not null then case when en then 'Day: ' else 'اليوم: ' end || dn[extract(dow from c.slot_date)::int + 1] || ' ' || to_char(c.slot_date, 'DD/MM') || E'\n' else '' end || case when en then 'Which time suits you? Reply with the number:' else 'إيه المعاد المناسب؟ ابعت الرقم:' end
      || (select string_agg(E'\n' || n || '️⃣ ' || left(btrim(x), 20), '' order by n) from jsonb_array_elements_text(case when jsonb_typeof(o->'windows') = 'array' and jsonb_array_length(o->'windows') > 0 then o->'windows' else '["09:00–13:00", "13:00–17:00", "17:00–21:00"]'::jsonb end) with ordinality t(x, n) where n <= 6);
  end if;
  return jsonb_build_object('step', need, 'days', lst, 'text', hi || q || E'\n\n' || case when en then 'Sarwa Life Insurance – Chronic medication team' else 'فريق رعاية الأمراض المزمنة – ثروة لايف للتأمين' end);
end $$;
-- may the system write to this member now? '' = yes, else why not (then a person calls). Asked when the message is made AND when it leaves
create or replace function public.dlv_ask_block(c public.dlv_case, p_n int, p_since timestamptz) returns text language plpgsql stable security definer set search_path = public as $$
declare today date := (now() at time zone 'Africa/Cairo')::date; chat text := '20' || substr(coalesce(c.mobile, ''), 2) || '@c.us'; tr boolean := c.source = 'trial';
begin
  if c.id is null or c.removed_at is not null or c.stage <> 'agreed' then return 'the case moved on'; end if;
  if dlv_ask_need(c) = '' then return 'the case moved on – the details are there'; end if;
  if not (dlv_auto_on('talk', c.member) and dlv_auto_on('ask', c.member)) then return 'the system’s questions were switched off'; end if;
  if (coalesce(c.cycle_start, c.cycle) + interval '1 month')::date <= today then return 'the month of this case is over'; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality i(v, k) where (coalesce(jsonb_array_length(c.chosen), 0) = 0 or c.chosen @> to_jsonb(i.k - 1)) and nullif(i.v->>'cov_end', '') is not null and left(i.v->>'cov_end', 10)::date < today) then return 'the approval of a medicine ended – check it first'; end if;
  if coalesce(c.mobile, '') !~ '^01[0125][0-9]{8}$' then return 'no valid mobile on the case'; end if;
  if exists (select 1 from dlv_agent_phone a where a.mobile = c.mobile) then return 'the mobile is a team number'; end if;
  if exists (select 1 from dlv_optout x where x.member = c.member and x.removed_at is null) then return 'the member is on the do-not-contact list'; end if;
  if exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then return 'a follow-up call is open'; end if;
  if not tr then
    if dlv_wrote_after(chat, p_since) is not null then return 'the member wrote on WhatsApp – read it'; end if;
    if exists (select 1 from wa_outbox w where w.chat_id = chat and w.purpose in ('wa_reply', 'ticket') and w.status in ('queued', 'sending', 'sent') and w.created_at > case when p_n = 1 then now() - interval '24 hours' else p_since end) then return 'an agent is writing with the member'; end if;
    if exists (select 1 from dlv_case k where k.member <> c.member and c.mobile in (k.mobile, k.alt_phone, k.receiver_phone) and k.source <> 'trial' and k.removed_at is null and k.cycle >= today - 45 and k.stage not in ('delivered', 'rated', 'closed', 'not_needed', 'cancelled')) then return 'another member uses the same mobile'; end if;
  end if;
  if p_n = 1 and exists (select 1 from dlv_case k join dlv_ask q on q.case_id = k.id where k.id <> c.id and k.member = c.member and k.removed_at is null and k.stage = 'agreed' and q.state in ('queued', 'asked', 'reminded', 'answered')) then return 'this member is being asked about another case – call once for both'; end if;
  if dlv_ask_need(c) = 'window' and dlv_day_why(c, c.slot_date, now(), true) <> '' then return 'the day on the case (' || to_char(c.slot_date, 'DD/MM') || ') does not fit: ' || dlv_day_why(c, c.slot_date, now(), true); end if;
  if dlv_ask_need(c) = 'day' and jsonb_array_length(dlv_day_list(c)) = 0 then return 'no delivery day is free in this cycle'; end if;
  return '';
end $$;
create or replace function public.dlv_ask_call(p_case bigint, p_why text) returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from dlv_case k where k.id = p_case and k.removed_at is null and k.stage = 'agreed') then update dlv_ask set state = 'done', why = left(p_why, 300), updated_at = now() where case_id = p_case and state <> 'done'; return; end if;   -- removed, stopped, a trial that ended: nobody has to call
  update dlv_ask set state = 'call', why = left(p_why, 300), updated_at = now() where case_id = p_case and state not in ('call', 'done'); if not found then return; end if;
  perform dlv_notify('team', p_case, null, 'ask_call', 'warn', '📞 Agreed, but the address / day / time is missing – call the member', left(p_why, 300), 'askcall:' || p_case);
end $$;
-- puts message 1 or 2 in the queue; false = it was made before
create or replace function public.dlv_ask_put(c public.dlv_case, p_n int) returns boolean language plpgsql security definer set search_path = public as $$
declare lang text := coalesce((select t.lang from dlv_offer_wa t where t.case_id = c.id), 'ar'); m jsonb; k int;
begin
  m := dlv_ask_text(c, p_n, lang); if m is null then return false; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
  values ('member', 'dlv_talk', 'dlv:' || c.id || ':talk:' || p_n, '20' || substr(c.mobile, 2) || '@c.us', 'member …' || right(c.mobile, 3), m->>'text',
          jsonb_strip_nulls(jsonb_build_object('flow', lang, 'step', m->>'step', 'days', m->'days', 'trial', case when c.source = 'trial' then true end)), 'Missing details', true) on conflict do nothing;
  get diagnostics k = row_count; return k > 0;
end $$;
-- asked by the portal when the Chronic PC takes the message: { why, text }. The question is written again (an agent may have filled something in, a day may be gone)
create or replace function public.dlv_ask_check(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare w wa_outbox; c dlv_case; n int; why text; m jsonb; t dlv_offer_wa; a dlv_ask;
begin
  select * into w from wa_outbox where id = p_id; n := substring(coalesce(w.ref, '') from '^dlv:\d+:talk:([12])$')::int; if w.id is null or n is null or w.purpose <> 'dlv_talk' then return '{"why": "no case"}'::jsonb; end if;
  select * into c from dlv_case where id = substring(w.ref from '^dlv:(\d+):')::bigint; select * into t from dlv_offer_wa where case_id = c.id; select * into a from dlv_ask where case_id = c.id;
  if a.case_id is null or a.state in ('done', 'call') then return '{"why": "the case moved on"}'::jsonb; end if;
  if n = 1 and (c.answer_at is not null or c.answer_via is not null) or t.replied_at > w.created_at then return '{"why": "the member answered"}'::jsonb; end if;
  if w.chat_id is distinct from '20' || substr(coalesce(c.mobile, ''), 2) || '@c.us' then return '{"why": "the mobile on the case was changed – call the member"}'::jsonb; end if;   -- the name and the address never go to the old number
  why := dlv_ask_block(c, n, case when n = 1 then c.stage_at else coalesce(greatest(a.asked_at, t.replied_at), c.stage_at) end); if why <> '' then return jsonb_build_object('why', why); end if;
  m := dlv_ask_text(c, n, w.doc->>'flow'); if m is null then return '{"why": "no question could be made"}'::jsonb; end if;
  update wa_outbox set text = m->>'text', doc = (w.doc - 'days') || jsonb_strip_nulls(jsonb_build_object('step', m->>'step', 'days', m->'days')) where id = p_id;
  return jsonb_build_object('why', '', 'text', m->>'text');
end $$;
-- what became of it: on WhatsApp = the question is open from that moment; not sent = a person calls
create or replace function public.wa_outbox_talk() returns trigger language plpgsql security definer set search_path = public as $$
declare cid bigint; n int; at_ timestamptz; st text;
begin
  if tg_op = 'UPDATE' and old.status is not distinct from new.status then return null; end if;
  cid := substring(coalesce(new.ref, '') from '^dlv:(\d+):talk:[12]$')::bigint; n := substring(coalesce(new.ref, '') from ':talk:([12])$')::int; if cid is null then return null; end if;
  if new.status = 'sent' then
    at_ := least(now(), coalesce(new.sent_at, now())); st := case when new.doc->>'step' = 'place' then '' else coalesce(new.doc->>'step', '') end;
    insert into dlv_offer_wa (case_id, lang, sent_at, step, step_at, days) values (cid, coalesce(new.doc->>'flow', 'ar'), at_, st, case when st <> '' then at_ end, new.doc->'days')
    on conflict (case_id) do update set lang = coalesce(dlv_offer_wa.lang, excluded.lang), step = excluded.step, step_at = excluded.step_at, days = coalesce(excluded.days, dlv_offer_wa.days), asked_at = null, last_out = dlv_offer_wa.last_out - 'told';
    update dlv_ask set state = case n when 1 then 'asked' else 'reminded' end, asked_at = case when n = 1 then at_ else coalesce(asked_at, at_) end, reminded_at = case when n = 2 then at_ else reminded_at end, updated_at = now() where case_id = cid and state <> 'done';
  elsif new.status = 'cancelled' then
    if coalesce(new.error, '') ~ 'moved on' or (n = 1 and coalesce(new.error, '') ~ 'switched off') then update dlv_ask set state = 'done', why = left(new.error, 300), updated_at = now() where case_id = cid and state not in ('call', 'done');
    elsif coalesce(new.error, '') ~ 'answered' then update dlv_ask set state = 'answered', updated_at = now() where case_id = cid and state <> 'done';
    else perform dlv_ask_call(cid, coalesce(nullif(regexp_replace(coalesce(new.error, ''), '^not sent: ', ''), ''), 'the message was cancelled')); end if;
  elsif new.status = 'failed' and (coalesce(new.resent, 0) > 0 or coalesce(new.error, '') ~* '^(not sent|no answer from the PC|not a|group no longer)') then perform dlv_ask_call(cid, 'the message was not delivered: ' || left(coalesce(new.error, '?'), 200));   -- else dlv_watch sends it once more
  end if;
  return null;
exception when others then raise warning 'question not followed for %: %', new.ref, sqlerrm; return null;
end $$;
drop trigger if exists wa_outbox_talk on public.wa_outbox;
create trigger wa_outbox_talk after insert or update of status on public.wa_outbox for each row when (new.purpose = 'dlv_talk') execute function public.wa_outbox_talk();

create or replace function public.dlv_ask_tick() returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; a dlv_ask; t dlv_offer_wa; w record; x record; o jsonb := dlv_offer_cfg(); since timestamptz := dlv_auto_since('askSince'); why text; every interval; last_ timestamptz; hours boolean := dlv_talk_hours(now());
        n_new int := 0; n_rem int := 0; n_call int := 0; n_end int := 0;
begin
  if not pg_try_advisory_xact_lock(734002) then return '{"busy": true}'::jsonb; end if;
  if coalesce(o->>'ask', '') in ('test', 'on') and coalesce(o->>'talk', '') in ('test', 'on') and coalesce((o->>'on')::boolean, false) then
    -- 1. agreed by hand in the last three days (and after the switch), nobody touched it for half an hour, something is missing
    if hours then for x in select k.id from dlv_case k where k.stage = 'agreed' and k.removed_at is null and k.answer_at is null and k.answer_via is null and k.stage_at >= since and k.stage_at > now() - interval '72 hours'
         and (k.source = 'trial' or greatest(k.stage_at, k.updated_at) < now() - interval '30 minutes') and not exists (select 1 from dlv_ask q where q.case_id = k.id)
         and dlv_ask_need(k) <> '' and dlv_auto_on('ask', k.member) and dlv_auto_on('talk', k.member) and not exists (select 1 from dlv_follow f where f.case_id = k.id and f.state <> 'done') order by k.stage_at limit 100 loop
      begin
        select * into c from dlv_case where id = x.id;
        if dlv_ask_need(c) = '' or not dlv_auto_on('ask', c.member) or not dlv_auto_on('talk', c.member) or exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then continue; end if;
        insert into dlv_ask (case_id) values (c.id) on conflict do nothing; if not found then continue; end if;
        why := dlv_ask_block(c, 1, c.stage_at);
        if why = '' and dlv_ask_put(c, 1) then n_new := n_new + 1; else perform dlv_ask_call(c.id, coalesce(nullif(why, ''), 'the question could not be made')); n_call := n_call + 1; end if;
      exception when others then raise warning 'question for case %: %', x.id, sqlerrm; perform dlv_notify('team', x.id, null, 'automation_error', 'bad', '⛔ The member could not be asked for the details', left(sqlerrm, 300), 'err:ask:' || x.id); end;
    end loop; end if;
    -- 2. the member agreed on WhatsApp and stopped half-way: the same reminder and call
    insert into dlv_ask (case_id, state, asked_at) select k.id, 'answered', v.step_at from dlv_case k join dlv_offer_wa v on v.case_id = k.id
      where k.stage = 'agreed' and k.removed_at is null and k.answer_via = 'whatsapp' and v.step in ('address', 'day', 'window') and v.step_at >= since and dlv_auto_on('ask', k.member) and dlv_auto_on('talk', k.member) on conflict do nothing;
  end if;
  -- 3. the ones that are running (also after the switch went off: they end)
  for x in select q.case_id from dlv_ask q where q.state in ('queued', 'asked', 'reminded', 'answered') order by q.updated_at limit 300 loop
    begin
      select * into a from dlv_ask where case_id = x.case_id for update; select * into c from dlv_case where id = x.case_id; select * into t from dlv_offer_wa where case_id = x.case_id;
      if c.removed_at is not null or c.stage <> 'agreed' or dlv_ask_need(c) = '' or not dlv_auto_on('talk', c.member) or (a.state = 'queued' and not dlv_auto_on('ask', c.member)) then   -- only “the system asks” went off: a question that was sent can still be answered, without a reminder
        update wa_outbox set status = 'cancelled', error = 'not sent: the case moved on' where status = 'queued' and ref in ('dlv:' || c.id || ':talk:1', 'dlv:' || c.id || ':talk:2');
        update dlv_ask set state = 'done', updated_at = now() where case_id = c.id; n_end := n_end + 1; continue;
      end if;
      select q.id, q.status, q.created_at into w from wa_outbox q where q.ref in ('dlv:' || c.id || ':talk:1', 'dlv:' || c.id || ':talk:2') and q.status in ('queued', 'sending') limit 1;
      if w.id is not null then   -- still waiting: the PC is off, or the day is full. Counted only inside the sending hours
        if w.status = 'queued' and w.created_at < now() - interval '12 hours' and hours and dlv_talk_hours(now() - interval '2 hours') then update wa_outbox set status = 'cancelled', error = 'not sent: it waited too long' where id = w.id and status = 'queued'; n_call := n_call + 1; end if; continue;
      end if;
      if exists (select 1 from wa_outbox q where q.ref in ('dlv:' || c.id || ':talk:1', 'dlv:' || c.id || ':talk:2') and q.status = 'failed' and coalesce(q.resent, 0) = 0 and coalesce(q.error, '') !~* '^(not sent|no answer from the PC|not a|group no longer)' and coalesce(q.taken_at, q.created_at) > now() - interval '40 minutes') then continue; end if;   -- dlv_watch sends it once more
      if a.state = 'queued' then if a.updated_at < now() - interval '3 hours' then perform dlv_ask_call(c.id, 'the message did not go out'); n_call := n_call + 1; end if; continue; end if;
      every := case when c.source = 'trial' and c.checks->'trial'->>'every' ~ '^\d+$' then make_interval(mins => greatest(10, least(480, (c.checks->'trial'->>'every')::int))) else interval '8 hours' end;
      last_ := greatest(a.asked_at, a.reminded_at, t.replied_at, t.step_at); if last_ > now() - every then continue; end if;
      if a.reminded_at is null and not (coalesce(t.last_out->>'kind', '') = 'help' and t.replied_at > coalesce(a.asked_at, '-infinity')) then   -- words written BEFORE the question do not count
        why := dlv_ask_block(c, 2, last_);
        if why = '' then if not hours then continue; end if; if dlv_ask_put(c, 2) then n_rem := n_rem + 1; continue; end if; why := 'the reminder was not sent'; end if;
      else why := case when a.reminded_at is not null then 'no answer after the question and one reminder' else 'the member wrote in words, and the details are still missing' end; end if;
      perform dlv_ask_call(c.id, why); n_call := n_call + 1;
    exception when others then raise warning 'question of case %: %', x.case_id, sqlerrm; end;
  end loop;
  update dlv_ask q set state = 'done', updated_at = now() from dlv_case k where k.id = q.case_id and q.state = 'call' and (k.removed_at is not null or k.stage <> 'agreed' or dlv_ask_need(k) = '');   -- the agent finished it
  return jsonb_build_object('asked', n_new, 'reminded', n_rem, 'call', n_call, 'ended', n_end);
end $$;

-- ---- A: the answers ----
create or replace function public.dlv_wa_answer(p_case bigint, p_kind text, p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; t dlv_offer_wa; prev record; dest text; nxt text := ''; r jsonb; msg text := nullif(p->>'msg', ''); known boolean := false; has boolean; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); today date := (now() at time zone 'Africa/Cairo')::date; hand boolean; kept boolean := false; pl boolean;
        au boolean; sys boolean; gone boolean := false; lst jsonb; nofit text := ''; day date; full_ boolean := false; at_ timestamptz := now();   -- (34b)
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null then raise exception 'case not found'; end if;
  select * into t from dlv_offer_wa where case_id = p_case for update; if t.case_id is null or t.lang is null then raise exception 'this offer takes no answer on WhatsApp'; end if;
  if msg is not null and t.last_msg = msg then return t.last_out || '{"again": true}'::jsonb; end if;   -- the same message handed over twice
  if c.removed_at is not null then raise exception 'locked'; end if;
  perform set_config('dlv.actor', 'Member (WhatsApp)', true);

  -- (33a) an agent wrote "agreed" by hand (a call) and the member answers our offer now: the agent's work stays as it is, only what is missing is filled in
  -- (34b) the switch “the bot asks for everything”: off = every line below works as before. sys = the system itself asked for what was missing on a case agreed by hand
  au := dlv_auto_on('talk', c.member);
  sys := au and c.answer_at is null and c.answer_via is null and exists (select 1 from dlv_ask a where a.case_id = p_case and a.state <> 'done' and a.asked_at is not null);
  hand := c.stage in ('agreed', 'details_confirmed') and c.answer_at is null and c.answer_via is null and coalesce(t.step, '') = '';

  if p_kind in ('yes', 'work') and hand then
    if c.cycle + interval '2 months' <= today then raise exception 'locked'; end if;
    if exists (select 1 from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality i(v, k) where (coalesce(jsonb_array_length(c.chosen), 0) = 0 or c.chosen @> to_jsonb(i.k - 1)) and nullif(i.v->>'cov_end', '') is not null and left(i.v->>'cov_end', 10)::date < today) then raise exception 'medicines changed'; end if;
    dest := case p_kind when 'yes' then 'home' else 'work' end;
    has := c.stage = 'details_confirmed' or coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area);   -- confirmed = complete, nothing to ask
    if (c.destination is not null and c.destination <> dest) or (c.destination is null and has and dest = 'work') then raise exception 'locked'; end if;   -- the agent wrote another place: a person asks
    if not has and coalesce(btrim(c.address), '') = '' and coalesce(btrim(c.area), '') = '' then   -- an area that the agent wrote stays, the full address is asked for
      select k.address, k.map_link, k.area into prev from dlv_case k where k.member = c.member and k.id <> c.id and k.removed_at is null and k.destination = dest
         and (coalesce(btrim(k.map_link), '') <> '' or (coalesce(btrim(k.address), '') <> '' and k.address is distinct from k.area)) order by k.id desc limit 1;
      if found then c.address := prev.address; c.map_link := prev.map_link; c.area := prev.area; has := true; known := true; end if;
    elsif has then known := true; end if;
    nxt := case when not has then 'address' when dest = 'work' and coalesce(btrim(c.slot_window), '') = '' then 'window' else '' end;
    update dlv_case set destination = dest, address = c.address, map_link = c.map_link, area = c.area, delivery_code = coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0')),
      answer_via = 'whatsapp', answer_at = now() where id = p_case;   -- not the stage, the medicines, the day, the pharmacy or a withdrawal
    update dlv_follow set state = 'done', result = 'agreed', reason = 'agreed', note = 'Closed by itself: the member agreed (Member (WhatsApp))', done_at = now(), done_by = 'Member (WhatsApp)', next_call_at = null, updated_at = now() where case_id = p_case and kind = 'no' and state <> 'done';   -- "3" by mistake, then "1"
  elsif p_kind = 'no' and hand then   -- never cancelled by a message: a withdrawal may be on its way. A person calls and decides
    kept := true; pl := exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.status in ('queued', 'preparing', 'waiting', 'approved', 'done') and p.alert is distinct from 'reversed');
    if dlv_follow_on(c.member) then perform dlv_follow_make(c.id, 'no', 'whatsapp', c.stage, null, 'Member (WhatsApp)'); end if;
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', '✋ The member answered “No” – the case is Agreed: call now', case when pl then 'A withdrawal is asked for on this case: stop it if the member does not want the medicine' else 'Nothing was cancelled: decide after the call' end, 'offerhelp:' || c.id || ':no:' || d) then
        perform dlv_agent_send(c, '✋ The member answered “No” to the offer, and the case is Agreed – call now' || case when pl then '. A withdrawal is asked for: stop it if the medicine is not wanted' else '' end, 'dlv:' || c.id || ':offerhelp:no:' || d, null);
      end if;
    exception when others then raise warning 'offer "no" notice not made for case %: %', p_case, sqlerrm; end;
  elsif p_kind in ('yes', 'work') then
    if c.cycle + interval '2 months' <= today then raise exception 'locked'; end if;   -- an offer of a month long gone
    if c.stage not in ('offered', 'no_reply', 'call_list') or c.answer_at is not null then raise exception 'locked'; end if;
    if jsonb_array_length(coalesce(c.items, '[]'::jsonb)) = 0 or exists (select 1 from jsonb_array_elements(c.items) i where nullif(i->>'cov_end', '') is not null and left(i->>'cov_end', 10)::date < today) then raise exception 'medicines changed'; end if;
    dest := case p_kind when 'yes' then 'home' else 'work' end;
    if c.destination is distinct from dest then c.address := null; c.map_link := null; c.area := null; c.slot_window := null; end if;
    -- "the area stands in for the address" (the page) is not an address
    has := coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area);
    if not has then   -- the same place on an earlier case of this member: asked only when there is none
      select k.address, k.map_link, k.area into prev from dlv_case k where k.member = c.member and k.id <> c.id and k.removed_at is null and k.destination = dest
         and (coalesce(btrim(k.map_link), '') <> '' or (coalesce(btrim(k.address), '') <> '' and k.address is distinct from k.area)) order by k.id desc limit 1;
      if found then c.address := prev.address; c.map_link := prev.map_link; c.area := prev.area; has := true; known := true; end if;
    else known := true; end if;
    nxt := case when not has then 'address' when dest = 'work' then 'window' else '' end;
    update dlv_case set stage = 'agreed', destination = dest, address = c.address, map_link = c.map_link, area = c.area, slot_window = c.slot_window,
      chosen = (select jsonb_agg(i) from generate_series(0, jsonb_array_length(c.items) - 1) i), delivery_code = coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0')),
      answer_via = 'whatsapp', answer_at = now() where id = p_case;
  elsif p_kind = 'no' then
    if c.stage not in ('offered', 'no_reply', 'call_list') or c.answer_at is not null then raise exception 'locked'; end if;
    update dlv_case set stage = 'not_needed', not_needed_reason = case when p->>'reason' = 'self' then 'self' else 'not_this_month' end, not_needed_note = null, chosen = '[]'::jsonb, answer_via = 'whatsapp', answer_at = now() where id = p_case;
    nxt := case when p->>'reason' = 'self' then '' else 'reason' end;   -- (32b) "I will collect it myself" says why already
  elsif p_kind in ('address', 'window') then
    if t.step <> p_kind or c.stage <> 'agreed' or (c.answer_via is distinct from 'whatsapp' and not sys) then raise exception 'locked'; end if;
    if p_kind = 'address' then
      if coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area) then raise exception 'locked'; end if;   -- an agent wrote one meanwhile
      if coalesce(btrim(p->>'address'), '') = '' and coalesce(btrim(p->>'map_link'), '') = '' then raise exception 'no address'; end if;
      update dlv_case set address = nullif(left(btrim(coalesce(p->>'address', '')), 300), ''), map_link = nullif(left(btrim(coalesce(p->>'map_link', '')), 300), '') where id = p_case;
      nxt := case when c.destination = 'work' then 'window' else '' end;
    else
      if coalesce(btrim(p->>'window'), '') = '' then raise exception 'no window'; end if;
      if coalesce(btrim(c.slot_window), '') <> '' then raise exception 'locked'; end if;
      update dlv_case set slot_window = left(btrim(p->>'window'), 20) where id = p_case;
    end if;
  elsif p_kind = 'day' and not au then raise exception 'locked';   -- (34b) switched off while the list was open: a person reads the answer
  elsif p_kind = 'day' then   -- (34b) a number of the list the member saw; only an empty day is filled
    if t.step <> 'day' or c.stage <> 'agreed' or (c.answer_via is distinct from 'whatsapp' and not sys) or c.slot_date is not null then raise exception 'locked'; end if;
    if coalesce(p->>'day', '') !~ '^\d{4}-\d{2}-\d{2}$' or not coalesce(t.days, '[]'::jsonb) @> to_jsonb(p->>'day') then raise exception 'no day'; end if;
    day := (p->>'day')::date;
    if dlv_day_why(c, day, dlv_auto_next(now()), false) <> '' then gone := true;   -- not free any more: a new list
    else update dlv_case set slot_date = day where id = p_case; end if;
  elsif p_kind = 'map' then   -- (31d) the place on the map after the address was written: only an empty place is filled, the step stays
    if coalesce(t.step, '') not in ('', 'window', 'day') or t.last_out->>'typed' is distinct from c.address or (c.stage <> 'agreed' and not (au and c.stage = 'details_confirmed' and c.batch_id is null)) or c.answer_via is distinct from 'whatsapp' or coalesce(btrim(c.address), '') = '' or coalesce(btrim(c.map_link), '') <> '' then raise exception 'locked'; end if;
    if coalesce(p->>'map_link', '') !~ '^https://' then raise exception 'no place'; end if;
    update dlv_case set map_link = left(btrim(p->>'map_link'), 300) where id = p_case;
    nxt := coalesce(t.step, '');
  elsif p_kind = 'reason' then
    if t.step <> 'reason' or c.stage <> 'not_needed' or c.answer_via is distinct from 'whatsapp' then raise exception 'locked'; end if;
    if coalesce(p->>'reason', '') not in ('self', 'stopped', 'other') then raise exception 'unknown reason'; end if;
    update dlv_case set not_needed_reason = p->>'reason', not_needed_note = nullif(left(btrim(coalesce(p->>'note', '')), 300), '') where id = p_case;
  elsif p_kind = 'stop' and dlv_follow_on(c.member) then perform dlv_follow_stop_do(c, null);   -- (32b) out of the offers at once, and a person calls
  elsif p_kind = 'stop' then
    if c.member ~ '^\d{4,12}$' then insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'whatsapp', 'wrote it as an answer to the offer', 'Member (WhatsApp)') on conflict do nothing; end if;
  elsif p_kind in ('ask', 'help') then nxt := t.step;
  elsif p_kind = 'skip' then nxt := '';
  else raise exception 'unknown answer %', p_kind;
  end if;

  -- (34b) what is still missing, in one order: the address, the day, the time. Everything there = confirmed
  if au and p_kind in ('yes', 'work', 'address', 'day', 'window', 'map') then
    if sys and p_kind in ('address', 'day', 'window') and not gone then update dlv_case set answer_via = 'whatsapp', answer_at = now() where id = p_case; end if;
    select * into c from dlv_case where id = p_case; nxt := '';
    if c.stage = 'agreed' then
      if dlv_offer_cfg()->>'autoSend' = 'on' and dlv_auto_pharm(c.pref_pharmacy) then at_ := dlv_auto_run(now() + interval '11 minutes'); end if;   -- late in the evening the next look is tomorrow morning: a day that is too near then is not promised
      if coalesce(btrim(c.map_link), '') = '' and (coalesce(btrim(c.address), '') = '' or c.address is not distinct from c.area) then nxt := 'address';
      elsif c.slot_date is null then lst := case when p_kind = 'map' and t.step = 'day' and jsonb_array_length(coalesce(t.days, '[]'::jsonb)) > 0 then t.days else dlv_day_list(c) end;   -- a pin never changes the list the member is looking at
        if jsonb_array_length(lst) > 0 then nxt := 'day'; else nofit := 'no delivery day is free in this cycle'; end if;
      elsif dlv_day_why(c, c.slot_date, at_, true) <> '' then nofit := 'the day on the case (' || to_char(c.slot_date, 'DD/MM') || ') does not fit: ' || dlv_day_why(c, c.slot_date, at_, true);
      elsif coalesce(btrim(c.slot_window), '') = '' then nxt := 'window';
      else
        begin update dlv_case set stage = 'details_confirmed' where id = p_case; full_ := true;
        exception when others then nofit := left(sqlerrm, 200); end;
      end if;
    else full_ := c.stage = 'details_confirmed'; end if;
    begin
      if nofit <> '' then perform dlv_notify('team', p_case, null, 'ask_call', 'warn', '📞 Agree the delivery day with the member', left(nofit, 300), 'askday:' || p_case || ':' || d);
      elsif full_ and p_kind <> 'map' then perform dlv_notify('team', p_case, null, 'details_ok', 'ok', '✅ The member confirmed the address, the day and the time', to_char(c.slot_date, 'DD/MM/YYYY') || ' · ' || coalesce(c.slot_window, ''), 'detok:' || p_case || ':' || to_char(c.slot_date, 'YYYYMMDD')); end if;
    exception when others then raise warning 'details notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  if au then update dlv_ask set state = case when full_ or p_kind in ('no', 'stop') then 'done' when nofit <> '' or p_kind = 'help' or p->>'person' = '1' then 'call' else 'answered' end,
    why = case when nofit <> '' then left(nofit, 300) when p_kind = 'help' or p->>'person' = '1' then 'the member wrote in words – read it' else why end, updated_at = now() where case_id = p_case and state <> 'done'; end if;

  select jsonb_build_object('kind', p_kind, 'stage', k.stage, 'next', nxt, 'dest', k.destination, 'address', coalesce(k.address, ''), 'map', coalesce(k.map_link, ''), 'known', known, 'code', k.delivery_code) || case when nxt in ('address', 'window', 'day') and p_kind not in ('yes', 'work') and (coalesce((p->>'told')::boolean, false) or coalesce(t.last_out ? 'told', false)) then jsonb_build_object('told', coalesce((p->>'told')::boolean, false)) else '{}'::jsonb end
    || case when p_kind = 'ask' and nxt in ('address', 'window', 'day') then jsonb_strip_nulls(jsonb_build_object('heard', nullif(left(p->>'heard', 400), ''), 'person', case when p->>'person' = '1' then true end, 'quiet', case when p->>'quiet' = '1' then true end)) else '{}'::jsonb end
    || case when p_kind in ('yes', 'work', 'no') then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object('typed', case when p_kind = 'address' then k.address else t.last_out->>'typed' end)) end   -- the address the member wrote in this talk (not one of an earlier month)
    || case when p_kind in ('map', 'address') then jsonb_strip_nulls(jsonb_build_object('person', case when p->>'person' = '1' then true end)) else '{}'::jsonb end
    || case when kept then jsonb_strip_nulls(jsonb_build_object('kept', true, 'person', case when not dlv_follow_on(k.member) then true end)) when hand and p_kind = 'help' then jsonb_strip_nulls(jsonb_build_object('told', case when p->>'told' = 'true' then true end)) else '{}'::jsonb end   -- (33a)
    || case when hand and p_kind in ('yes', 'work') then jsonb_strip_nulls(jsonb_build_object('window', nullif(btrim(k.slot_window), ''), 'day', case when nullif(btrim(k.slot_window), '') is not null and k.slot_date >= today then to_char(k.slot_date, 'DD/MM/YYYY') end)) else '{}'::jsonb end
    || case when au then jsonb_strip_nulls(jsonb_build_object('au', true, 'days', case when nxt = 'day' then coalesce(lst, t.days) end, 'date', case when k.slot_date is not null then to_char(k.slot_date, 'YYYY-MM-DD') end, 'slot', nullif(btrim(k.slot_window), ''), 'full', case when full_ then true end, 'gone', case when gone then true end, 'noday', case when nofit <> '' then true end)) else '{}'::jsonb end   -- (34b)
    into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' and coalesce(p->>'quiet', '') <> '1' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step and not gone then step_at else now() end, days = case when nxt = 'day' then coalesce(lst, days) else days end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' || case when kept then ' (the case was Agreed already: nothing cancelled, a person calls)' else '' end when 'address' then 'the member sent the address' || coalesce(' – and wrote about the time: ' || nullif(left(p->>'note', 100), ''), '') when 'window' then 'the member chose the time ' || left(p->>'window', 20) when 'day' then case when gone then 'the day the member chose is not free any more – a new list was sent' else 'the member chose the day ' || to_char(day, 'DD/MM/YYYY') end when 'map' then 'the member sent the place on the map – kept with the address'
    when 'reason' then 'the member gave the reason' when 'skip' then 'the member gave no reason' when 'stop' then 'the member asked for no more messages' when 'ask' then case nxt when 'address' then 'the address is not clear – asked once more' when 'window' then 'the time is not clear – asked once more' when 'day' then 'the day is not clear – asked once more' else 'an unclear yes – asked to send 1, 2 or 3' end || case when nxt <> '' then coalesce('. The member wrote: ' || nullif(left(p->>'heard', 400), ''), '') else '' end else 'the member wrote something else – a person reads it' end)));
  perform dlv_follow_said(p_case, p->>'text', msg);   -- (32b) the member's own words, on the open follow-up call
  if (p_kind = 'stop' and not dlv_follow_on(c.member)) or ((p_kind = 'help' or (p_kind in ('ask', 'map') and p->>'person' = '1')) and coalesce((p->>'problem')::boolean, false) is not true) then   -- a problem word has its own notice (wa_inbox_problem)
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', case p_kind when 'stop' then '🔕 The member asked for no more messages' else '💬 The member answered the offer in words – read it' end, left(coalesce(p->>'why', ''), 200), 'offerhelp:' || c.id || ':' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d) then
        perform dlv_agent_send(c, case p_kind when 'stop' then '🔕 The member asked for no more messages – ' || case when c.source = 'trial' then 'a trial: not put on the do-not-contact list' else 'on the do-not-contact list now' end else '💬 The member answered the offer in words – read it and answer' end, 'dlv:' || c.id || ':offerhelp:' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d, null);
      end if;
    exception when others then raise warning 'offer help notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  perform set_config('dlv.actor', '', true);
  return r;
end $$;

-- ---- C: to the pharmacy ----
-- the body of dlv_send_pharmacy as it was, without the sign-in check; only the two functions below may call it
create or replace function public.dlv_send_pharmacy_do(p_cases bigint[], p_provider bigint, p_day date, p_new_day boolean, p_who text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; b dlv_batch; cfg jsonb := dlv_batch_cfg(); big int; big_h numeric; small_h numeric;
        ids bigint[]; n_add int; n_after int; lead numeric; need numeric; bad text; who text := p_who; cid bigint; pulls int := 0; pull_note text;
begin
  ids := array(select distinct x from unnest(coalesce(p_cases, '{}')) x where x is not null);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if;
  if cardinality(ids) > 500 then raise exception 'At most 500 cases at once'; end if;
  big := greatest(1, least(500, coalesce((cfg->>'big')::int, 40)));
  big_h := greatest(0, least(168, coalesce((cfg->>'bigLeadH')::numeric, 48)));
  small_h := greatest(0, least(168, coalesce((cfg->>'smallLeadH')::numeric, 24)));
  select * into pv from dlv_provider where id = p_provider;
  if pv.id is null or not pv.active then raise exception 'This pharmacy is not active on the portal'; end if;
  if p_day is null or p_day < (now() at time zone 'Africa/Cairo')::date then raise exception 'That day has passed'; end if;
  if not (extract(dow from p_day)::smallint = any (pv.work_days)) then raise exception '% does not work on % %', pv.name, trim(to_char(p_day, 'Day')), to_char(p_day, 'DD/MM'); end if;
  if p_day = any (pv.holidays) then raise exception '% is closed on % (holiday)', pv.name, to_char(p_day, 'DD/MM/YYYY'); end if;

  perform pg_advisory_xact_lock(734001, p_provider::int);
  insert into dlv_batch (provider_id, day) values (p_provider, p_day) on conflict (provider_id, day) do nothing;
  select * into b from dlv_batch where provider_id = p_provider and day = p_day for update;

  perform 1 from dlv_case where id = any (ids) for update;
  select count(*) into n_add from dlv_case where id = any (ids);
  if n_add <> cardinality(ids) then raise exception 'Some cases were not found'; end if;
  select string_agg('#' || id || ' is ' || stage, ', ') into bad from (select id, stage from dlv_case where id = any (ids) and stage <> 'details_confirmed' order by id limit 5) s;
  if bad is not null then raise exception 'Only cases with confirmed details go to the pharmacy: %', bad; end if;
  if not p_new_day then
    select string_agg('#' || id || ' is for ' || coalesce(to_char(slot_date, 'DD/MM'), 'no day'), ', ') into bad
      from (select id, slot_date from dlv_case where id = any (ids) and slot_date is distinct from p_day order by id limit 5) s;
    if bad is not null then raise exception 'Not the member’s day: % – choose that day, or tick that the member agreed to the new day', bad; end if;
  end if;

  n_after := b.n + n_add;
  if pv.daily_cap is not null and n_after > pv.daily_cap then
    raise exception '% is full on %: % of % already – % more do not fit', pv.name, to_char(p_day, 'DD/MM'), b.n, pv.daily_cap, n_add;
  end if;
  lead := round((extract(epoch from ((p_day::timestamp at time zone 'Africa/Cairo') - now())) / 3600)::numeric, 1);
  need := case when n_after > big then big_h else small_h end;
  -- (21n) today / tomorrow: the member chose it because the medicine waits on i-CARE (posted / partial)
  if n_after <= big and p_day <= (now() at time zone 'Africa/Cairo')::date + 1
     and not exists (select 1 from dlv_case where id = any (ids) and coalesce(mtype, '') not in ('posted', 'partial')) then need := 0;
  elsif lead < need then
    raise exception 'Too late for % at %: % case(s) that day must reach the pharmacy % h before the day (only % h left)', to_char(p_day, 'DD/MM'), pv.name, n_after, need, lead;
  end if;

  perform set_config('dlv.batch', '1', true);
  update dlv_case set pharmacy_id = p_provider, batch_id = b.id, slot_date = p_day, back_reason = null, stage = 'at_provider' where id = any (ids);
  perform set_config('dlv.batch', '', true);
  update dlv_batch set n = n_after, first_sent_at = coalesce(first_sent_at, now()), last_sent_at = now() where id = b.id;
  insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, lead_h, need_h, new_day)
    values (b.id, 'send', who, ids, b.n, n_after, lead, need, coalesce(p_new_day, false));

  -- 21c: the approval pull on THIS pharmacy, asked by itself (the same checks as the button; a refusal never stops the send)
  if coalesce((icare_pull_cfg()->>'on')::boolean, false) then
    foreach cid in array ids loop
      begin
        if icare_pull_auto(cid, 'sent to the pharmacy', who) then pulls := pulls + 1; end if;
      exception when others then
        pull_note := sqlerrm;
        insert into dlv_event (case_id, actor, actor_name, changes)
        values (cid, auth.uid(), coalesce(who, '?'), jsonb_build_object('icare_pull', jsonb_build_array(null, 'not asked: ' || left(sqlerrm, 160))));
      end;
    end loop;
  else
    pull_note := 'the approval pull is switched off (Admin › Pharmacy portal)';
  end if;
  return jsonb_build_object('batch', b.id, 'pharmacy', pv.name, 'day', p_day, 'sent', n_add, 'n', n_after, 'lead_h', lead, 'need_h', need,
                            'pulls', pulls, 'pull_note', pull_note);
end $$;
revoke all on function public.dlv_send_pharmacy_do(bigint[], bigint, date, boolean, text) from public, anon, authenticated, service_role;
create or replace function public.dlv_send_pharmacy(p_cases bigint[], p_provider bigint, p_day date, p_new_day boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  return dlv_send_pharmacy_do(p_cases, p_provider, p_day, p_new_day, (select p.name from profiles p where p.id = auth.uid()));
end $$;
create or replace function public.dlv_auto_pharm(p_id bigint) returns boolean language sql stable security definer set search_path = public as $$
  select case when jsonb_typeof(o->'autoPharm') = 'array' then o->'autoPharm' @> to_jsonb(p_id) else false end from (select dlv_offer_cfg() as o) q
$$;
-- why a confirmed case does not go by itself ('' = it goes)
create or replace function public.dlv_auto_hold(c public.dlv_case) returns text language plpgsql stable security definer set search_path = public as $$
declare t text; w record; since timestamptz := c.stage_at;
begin
  if c.stage <> 'details_confirmed' or c.removed_at is not null or c.source = 'trial' then return 'the case moved on'; end if;
  if c.pharmacy_id is not null or c.batch_id is not null or c.back_reason is not null then return 'it was at a pharmacy before – a person sends it again'; end if;
  if c.pref_pharmacy is null then return 'no pharmacy is chosen'; end if;
  if exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then return 'a follow-up call is open'; end if;
  -- confirmed by the bot: everything a person had to read since the talk began counts ("the address changed" between two answers)
  if exists (select 1 from dlv_event e where e.case_id = c.id and e.actor_name = 'Member (WhatsApp)' and e.to_stage = 'details_confirmed' and e.at between c.stage_at - interval '5 seconds' and c.stage_at + interval '5 seconds') then
    since := least(c.stage_at, coalesce(c.answer_at, c.stage_at), coalesce((select a.asked_at from dlv_ask a where a.case_id = c.id), c.stage_at));
  end if;
  if coalesce(c.mobile, '') ~ '^01\d{9}$' and dlv_wrote_after('20' || substr(c.mobile, 2) || '@c.us', since) is not null then return 'the member wrote during or after the confirmation – read it first'; end if;
  if coalesce(btrim(c.map_link), '') = '' and (coalesce(btrim(c.address), '') = '' or c.address is not distinct from c.area) then return 'the address is only an area'; end if;
  if c.mobile is null and c.receiver_phone is null then return 'no mobile for the delivery'; end if;
  t := dlv_twin_text(c); if t is not null then return left(t, 300); end if;
  select q.question, q.items into w from icare_pull_waiting(c.id) q limit 1;
  if found and w.question is not null then return 'the approval needs your check'; elsif found and w.items is not null then return 'a medicine has no approval yet'; end if;
  if c.approval_path is null and not exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.pharmacy_id = c.pref_pharmacy and ((p.status = 'done' and p.alert is distinct from 'reversed') or (p.status in ('queued', 'preparing', 'waiting', 'approved') and (p.due_at at time zone 'Africa/Cairo')::date <= c.slot_date))) then return 'no approval and no withdrawal planned before the delivery day'; end if;
  return dlv_day_why(c, c.slot_date, now(), true);
end $$;
-- will the next run take it? (then nobody has to press Send)
create or replace function public.dlv_auto_will(p_id bigint, p_now timestamptz) returns boolean language plpgsql stable security definer set search_path = public as $$
declare c dlv_case;
begin
  if dlv_offer_cfg()->>'autoSend' is distinct from 'on' then return false; end if;
  select * into c from dlv_case where id = p_id;
  if c.id is null or c.pref_pharmacy is null or not dlv_auto_pharm(c.pref_pharmacy) or c.stage_at < dlv_auto_since('autoSince') or c.stage_at < p_now - interval '20 hours' or c.slot_date <= (p_now at time zone 'Africa/Cairo')::date then return false; end if;
  -- the next hourly look (09:05 … 21:05) that may take it, 10 minutes after the confirmation at the earliest
  return dlv_day_why(c, c.slot_date, dlv_auto_run(greatest(p_now, c.stage_at + interval '11 minutes')), true) = '' and dlv_auto_hold(c) = '';
end $$;
create or replace function public.dlv_auto_send(p_now timestamptz default now()) returns jsonb language plpgsql security definer set search_path = public as $$
declare mode text := dlv_offer_cfg()->>'autoSend'; since timestamptz := dlv_auto_since('autoSince'); hr int := extract(hour from p_now at time zone 'Africa/Cairo'); today date := (p_now at time zone 'Africa/Cairo')::date; paper boolean;
        g record; c dlv_case; ids bigint[]; held jsonb; why text; pv dlv_provider; bc jsonb := dlv_batch_cfg(); big int; n int; room int; n_sent int := 0; n_held int := 0; r jsonb; err text; x record;
begin
  if coalesce(mode, '') not in ('test', 'on') then return '{"off": true}'::jsonb; end if;
  paper := mode = 'test'; if hr < 9 or hr > 21 then return '{"night": true}'::jsonb; end if;
  if not pg_try_advisory_xact_lock(734003) then return '{"busy": true}'::jsonb; end if;
  big := greatest(1, least(500, coalesce((bc->>'big')::int, 40)));
  for g in select k.pref_pharmacy as ph, k.slot_date as day, array_agg(k.id order by k.stage_at, k.id) as all_ids from dlv_case k where k.stage = 'details_confirmed' and k.removed_at is null and k.source <> 'trial' and k.pharmacy_id is null and k.batch_id is null and k.back_reason is null
       and k.stage_at >= since and k.slot_date > today
       -- an hour for corrections; at 11, 15, 19. What would be too late at the next of these times goes at once (10 minutes)
       and ((k.stage_at < p_now - interval '60 minutes' and hr in (11, 15, 19)) or (k.stage_at < p_now - interval '10 minutes' and dlv_day_why(k, k.slot_date, dlv_auto_next(p_now), true) <> '')) and (paper or k.pref_pharmacy is null or dlv_auto_pharm(k.pref_pharmacy)) group by 1, 2 order by 2, 1 limit 200 loop
    ids := '{}'; held := '[]'::jsonb; err := null;
    begin
      if g.ph is not null and not paper then perform pg_advisory_xact_lock(734001, g.ph::int); end if;   -- the same lock, in the same order, as a person's send
      select * into pv from dlv_provider where id = g.ph; select b.n into n from dlv_batch b where b.provider_id = g.ph and b.day = g.day; n := coalesce(n, 0);
      room := least(coalesce(pv.daily_cap, 500) - n, 500); if extract(epoch from ((g.day::timestamp at time zone 'Africa/Cairo') - p_now)) / 3600 < coalesce((bc->>'bigLeadH')::numeric, 48) then room := least(room, big - n); end if;
      for x in select u.id from unnest(g.all_ids) with ordinality u(id, k) order by u.k loop
        if paper then select * into c from dlv_case where id = x.id; else select * into c from dlv_case where id = x.id for update; end if;
        why := case when c.slot_date is distinct from g.day or c.pref_pharmacy is distinct from g.ph then 'the case moved on' else dlv_auto_hold(c) end;
        if why = '' and cardinality(ids) >= room then why := 'the pharmacy is full that day, or has too many cases for the time left'; end if;
        if why = '' then ids := ids || c.id; elsif why <> 'the case moved on' then held := held || jsonb_build_object('case', c.id, 'why', why); end if;
      end loop;
      if cardinality(ids) > 0 and not paper then
        perform set_config('dlv.actor', 'Automatic send', true);
        r := dlv_send_pharmacy_do(ids, g.ph, g.day, false, 'Automatic send');
        perform set_config('dlv.actor', '', true); perform set_config('dlv.batch', '', true);
      end if;
      n_sent := n_sent + cardinality(ids);
    exception when others then
      err := left(sqlerrm, 300); perform set_config('dlv.actor', '', true); perform set_config('dlv.batch', '', true);   -- nothing of this group was sent
      begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The automatic send to the pharmacy did not work', 'Cases #' || array_to_string(ids, ', #') || ' for ' || to_char(g.day, 'DD/MM') || ': ' || err || '. Send them from the board', 'err:autosend:' || coalesce(g.ph, 0) || ':' || g.day || ':' || to_char(p_now at time zone 'Africa/Cairo', 'YYYYMMDD')); exception when others then null; end;
      if not paper then held := held || (select coalesce(jsonb_agg(jsonb_build_object('case', i, 'why', 'the send did not work: ' || err)), '[]'::jsonb) from unnest(ids) i); ids := '{}'; end if;
    end;
    if not paper then for x in select (h->>'case')::bigint as id, h->>'why' as why from jsonb_array_elements(held) h loop
      begin if dlv_notify('team', x.id, null, 'auto_held', 'warn', '✋ Not sent to the pharmacy by itself – your turn', x.why, 'autosend:' || x.id || ':' || g.day || ':' || md5(x.why)) then n_held := n_held + 1; end if; exception when others then raise warning 'held notice %: %', x.id, sqlerrm; end;
    end loop; end if;
    if cardinality(ids) > 0 or jsonb_array_length(held) > 0 or err is not null then insert into dlv_auto_log (at, mode, pharmacy_id, day, cases, held, error) values (p_now, case when paper then 'paper' else 'on' end, g.ph, g.day, ids, held, err); end if;
  end loop;
  return jsonb_build_object('mode', case when paper then 'paper' else 'on' end, 'sent', n_sent, 'held', n_held);
end $$;

-- a trial of B: the open trial case becomes "agreed by hand", as an agent does after a call (the test card only)
create or replace function public.dlv_trial_agree(p_case bigint, p_actor text) returns boolean language plpgsql security definer set search_path = public as $$
declare c dlv_case;
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null or c.source <> 'trial' or c.removed_at is not null then raise exception 'Not an open trial'; end if;
  if c.stage not in ('prepared', 'offered', 'no_reply', 'call_list') then raise exception 'The trial is answered already'; end if;
  perform set_config('dlv.actor', left(coalesce(nullif(btrim(p_actor), ''), 'Admin'), 120), true);
  update dlv_case set stage = 'agreed' where id = p_case; perform set_config('dlv.actor', '', true);
  insert into dlv_admin_log (actor_name, what, ref, changes) values (p_actor, 'trial set to agreed by hand', p_case, '{}'::jsonb);
  return true;
end $$;

-- ---- the agent's list, and the watch ----
create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.source <> 'trial' and k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
  s as (select e.d->'value'->>'reply' as reply from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1),   -- (30b) switched off: nothing new here
  n as (select c.id, c.agent, c.member, case
      when c.stage in ('agreed', 'details_confirmed') and exists (select 1 from dlv_follow f where f.case_id = c.id and f.kind = 'no' and f.state <> 'done' and f.lifted_at is null and (f.state = 'to_call' or f.next_call_at <= p_now)) then null   -- (33a) said "no" after an agent wrote "agreed": the call comes first (its row is below)
      when c.stage = 'item_missing' then 1 when c.stage = 'delivery_failed' then 2 when c.appr then 3 when c.slot_date < d.today then 4
      when c.stage in ('at_provider', 'received', 'preparing') and c.stage_at < p_now - interval '48 hours' then 5
      when c.stage in ('prepared', 'offered', 'no_reply', 'call_list') and c.offer_status ~ '^failed' then 6
     
      when c.stage in ('agreed', 'details_confirmed') and exists (select 1 from dlv_follow f where f.case_id = c.id and f.kind = 'no' and f.state <> 'done' and f.lifted_at is null) then null   -- (33a) called, no answer yet: nobody sends it to the pharmacy meanwhile
      when c.stage = 'details_confirmed' and dlv_auto_will(c.id, p_now) then null   -- (34b) it goes to the pharmacy by itself at the next time
      when c.stage = 'details_confirmed' then 7
      when c.stage = 'agreed' and ((a.state in ('queued', 'asked', 'reminded', 'answered') and a.updated_at > p_now - interval '50 hours') or (a.case_id is null and t.step in ('address', 'day', 'window') and t.step_at > p_now - interval '9 hours' and dlv_auto_on('talk', c.member))) then null   -- (34b) the system is asking the member; no answer = a call
      when c.stage = 'agreed' then 8
      when c.stage in ('offered', 'no_reply', 'call_list') and c.answer_at is null and (select s.reply from s) = any (case when t.lang is null then array['on'] else array['on', 'test'] end) and greatest(w.last_in_at, case when t.replied_at is distinct from t.asked_at then t.replied_at end) > greatest(c.stage_at, c.offer_sent_at)
        then case when exists (select 1 from dlv_optout x where x.member = c.member and x.removed_at is null) then 11 else 10 end   -- (30b) the member wrote after the offer: the reminders stopped, a person reads it
      when c.stage in ('no_reply', 'call_list') then 9 end as rk, c.slot_date, d.today, a.state as ask from c cross join d left join dlv_case_wa w on w.case_id = c.id left join dlv_offer_wa t on t.case_id = c.id left join dlv_ask a on a.case_id = c.id)
  select n.id, n.agent, n.member, case when n.rk >= 10 then 8 else n.rk end, (array['missing', 'failed', 'approval', 'late', 'pharmacy48', 'message', 'send', 'details', 'call', 'replied', 'replied'])[n.rk],
    case n.rk when 1 then 'صنف ناقص في الصيدلية، كلّم العميل' when 2 then 'التوصيل فشل، كلّم العميل' when 3 then 'الموافقة محتاجة مراجعتك' when 4 then 'ميعادها عدّى (' || to_char(n.slot_date, 'DD/MM') || ')، تابعها'
      when 5 then 'عند الصيدلية من أكتر من يومين، تابعها' when 6 then 'رسالة العرض ما وصلتش، راجع الموبايل' when 7 then 'ابعتها للصيدلية' || case when n.slot_date = n.today then ' النهارده' else coalesce('، ميعادها ' || to_char(n.slot_date, 'DD/MM'), '') end
      when 8 then case when n.ask = 'call' then 'العميل ما كمّلش العنوان والميعاد، اتصل بيه' else 'محتاجة عنوان وميعاد' end when 9 then 'العميل ما ردش، اتصل بيه' when 10 then 'العميل كتب رد، اقراه وكلّمه' when 11 then 'العميل طلب ما نبعتلوش رسايل، قفّل الحالة' end,
    case n.rk when 1 then 'Item missing – call the member' when 2 then 'Delivery failed – call the member' when 3 then 'The approval needs your check' when 4 then 'Past its day (' || to_char(n.slot_date, 'DD/MM') || ')'
      when 5 then 'Over 48 h at the pharmacy' when 6 then 'Offer message failed – check the mobile' when 7 then 'Send to the pharmacy' || coalesce(' – day ' || to_char(n.slot_date, 'DD/MM'), '')
      when 8 then case when n.ask = 'call' then 'Address / day not completed – call the member' else 'Address and day needed' end when 9 then 'No answer – call' when 10 then 'The member wrote – read it' when 11 then 'Asked for no messages – close the case' end
  from n where n.rk is not null
  union all   -- (32b) the follow-up calls: "no, thanks" and "stop" (a call without an answer comes back at its time)
  select k.id, k.agent, k.member, 8, 'followcall', case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'وافق بعد الإيقاف، اسأله عن الشهور الجاية' when f.kind = 'stop' then 'طلب إيقاف الرسايل، كلّمه' else 'مش محتاج التوصيل، كلّمه' end || case when f.attempts > 0 then ' (مرة تانية)' else '' end,
    case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'Agreed after “stop” – ask about the coming months' when f.kind = 'stop' then 'Asked for no messages – call' else 'Said not needed – call' end || case when f.attempts > 0 then ' again' else '' end
    from dlv_follow f join dlv_case k on k.id = f.case_id
   where f.state <> 'done' and (f.lifted_at is null or k.stage in ('not_needed', 'closed', 'delivered', 'rated')) and (f.state = 'to_call' or f.next_call_at <= p_now) and k.source <> 'trial' and k.removed_at is null and (p_agent is null or k.agent = p_agent) and not exists (select 1 from n where n.id = k.id and n.rk is not null)
$$;

create or replace function public.incident_find(p_now timestamptz default now()) returns setof public.incident_found language plpgsql stable security definer set search_path = public as $$
declare
  wa jsonb; wc jsonb; wf jsonb; ic jsonb; ph jsonb; ml jsonb; pc jsonb; rc jsonb; mc jsonb; otp jsonb; cfg jsonb; hb timestamptz; at_ timestamptz; since timestamptz; off boolean; busy boolean; due boolean; day boolean; wa_ok boolean; k int; k2 int; t text;
  hr int := extract(hour from p_now at time zone 'Africa/Cairo')::int; f incident_found; x record;
begin
  select value into wa from portal_state where portal_state.key = 'wa_link';       select value into wc from portal_state where portal_state.key = 'wa_config';
  select value into wf from portal_state where portal_state.key = 'wa_follow';     select value into ic from portal_state where portal_state.key = 'icare_health';
  select value into ph from portal_state where portal_state.key = 'health';        select value into ml from portal_state where portal_state.key = 'mail_health';
  select value into pc from portal_state where portal_state.key = 'pc_health';     select value into rc from portal_state where portal_state.key = 'reconcile';
  select value into mc from portal_state where portal_state.key = 'mcc_reconcile'; select value into otp from portal_state where portal_state.key = 'icare_otp';
  cfg := icare_pull_cfg(); day := hr between 9 and 19;
  hb := greatest(incident_ts(wa->>'at'), incident_ts(ic->>'at'), incident_ts(ph->>'at'), incident_ts(ml->>'at'), incident_ts(pc->>'at'));
  off := hb is not null and hb < p_now - interval '10 minutes';
  select exists (select 1 from icare_pull p where p.status in ('preparing', 'waiting', 'approved', 'cancel')) into busy;
  select coalesce((cfg->>'on')::boolean, false) and exists (select 1 from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < p_now + interval '5 hours') into due;

  -- 1. the Chronic PC itself: all its programs are silent. Then their own alarms are not said one by one
  if off then
    f := ('pc_off', 'pc_off', 'pc', 'bad', interval '0', false, hb, 'The Chronic PC is offline',
      'Nothing was heard from any of its programs since ' || incident_t(hb) || case when wa->'power'->>'ac' = 'false' then '. It was on battery (' || coalesce(wa->'power'->>'pct', '?') || ' %) when last seen' else '' end,
      'Turn the PC on, plug in the charger and check its internet. The programs start by themselves', null, null, null, null, 1)::incident_found; return next f;
  else
    -- 2. i-CARE
    begin
      at_ := incident_ts(ic->>'at'); since := coalesce(incident_ts(ic->>'since'), at_); f := null;
      if ic is not null then
        -- a refused sign-in is said first: its program then waits an hour on purpose (a restart would try the refused password again)
        if ic->>'state' in ('login_failed', 'no_account', 'layout_changed') and at_ > p_now - interval '75 minutes' then
          if since < p_now - interval '5 minutes' then
          f := ('icare', 'icare_signin', 'icare', 'bad', interval '3 minutes', false, since, case ic->>'state' when 'layout_changed' then 'The i-CARE screen changed' else 'i-CARE did not accept the sign-in' end,
            left(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 250), case ic->>'state' when 'layout_changed' then 'The program needs an update – call support' else 'Check the i-CARE account; it tries again once an hour. Do not restart the PC for this' end, null, null, null, null, 1)::incident_found;
          end if;
        elsif at_ < p_now - interval '20 minutes' and (not busy or incident_is_open('icare')) then
          f := ('icare', 'icare_silent', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, at_, 'The i-CARE reader stopped answering',
            'Last seen ' || incident_t(at_) || case when coalesce(ic->>'state', 'ok') <> 'ok' then ' – ' || left(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 200) else '' end, 'It starts again by itself. If this stays for an hour, restart the Chronic PC', null, null, null, null, 1)::incident_found;
        elsif ic->>'state' = 'otp_needed' and since < p_now - interval '2 minutes' then
          f := ('icare', 'icare_code', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, since, 'i-CARE asks for the verification code',
            'Signed out since ' || incident_t(since) || case when otp->>'status' in ('expired', 'failed') then ' – the last code was ' || case otp->>'status' when 'expired' then 'too old' else 'not accepted' end else '' end, 'Enter the code in the yellow bar at the top of Sarwa Chronic', null, null, null, null, 1)::incident_found;
        elsif ic->>'state' not in ('ok', 'otp_needed', 'login_failed', 'no_account', 'layout_changed') and since < p_now - interval '15 minutes' then
          f := ('icare', 'icare_down', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, since, 'i-CARE does not open',
            'Since ' || incident_t(since) || ' – ' || left(split_part(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 'Call log', 1), 160), 'It is tried again every few minutes. Open i-CARE by hand to see if the site itself is down', null, null, null, null, 1)::incident_found;
        end if;
        if f.key is not null then return next f; end if;
      end if;
    exception when others then f := ('check:icare', 'check', 'icare', 'bad', interval '5 minutes', false, p_now, 'The i-CARE check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 3. WhatsApp: the link, its drops, the sending
    begin
      wa_ok := true;
      if coalesce((wc->>'on')::boolean, false) and wa->>'at' is not null then
        at_ := incident_ts(wa->>'at'); since := least(coalesce(incident_ts(wa->>'downSince'), at_), at_); wa_ok := wa->>'state' = 'ready' and at_ > p_now - interval '3 minutes';
        if not wa_ok and since < p_now - interval '5 minutes' then
          f := ('wa_link', 'wa_link', 'wa', case when since < p_now - interval '10 minutes' then 'bad' else 'warn' end, interval '0', false, since, 'The team WhatsApp is not connected',
            'Since ' || incident_t(since) || ' – ' || case when at_ < p_now - interval '3 minutes' then 'its program stopped answering' when wa->>'state' = 'qr' then 'WhatsApp asks for the QR code again' when wa->>'state' = 'stopped' then 'it was stopped on the PC' else left(coalesce(nullif(wa->>'detail', ''), wa->>'state'), 160) end,
            case when wa->>'state' = 'qr' then 'Scan the QR in Admin › WhatsApp & SMS with the team phone' else 'It connects again by itself. If it stays, open Admin › WhatsApp & SMS' end, null, null, null, null, 1)::incident_found; return next f;
        end if;
        select count(*) into k from portal_sync_log l where l.action = 'wa_state' and l.ok and l.at > p_now - interval '1 hour';
        if k >= 4 then f := ('wa_flap', 'wa_flap', 'wa', 'warn', interval '0', false, p_now, 'The team WhatsApp keeps dropping', k || ' times in the last hour', 'Check the internet and the memory of the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
        if (wa_ok or incident_is_open('wa_loop')) and incident_ts(wa->>'readyAt') < p_now - interval '25 minutes' and incident_ts(wf->>'at') < p_now - interval '25 minutes' then
          f := ('wa_loop', 'wa_loop', 'wa', 'bad', interval '3 minutes', false, incident_ts(wf->>'at'), 'WhatsApp is connected but nothing is sent', 'It has not asked for the next message since ' || incident_t(incident_ts(wf->>'at')), 'Restart the WhatsApp program on the Chronic PC', null, null, null, null, 1)::incident_found; return next f;
        end if;
        if wa_ok or incident_is_open('wa_queue') then
          -- the offers, the reminders, the summaries and the night messages wait on purpose: not counted
          select count(*) into k from wa_outbox w where w.status = 'queued' and coalesce(w.taken_at, w.created_at) < p_now - interval '20 minutes' and coalesce(w.ref, '') not like 'inc:%'
             and coalesce(w.purpose, '') not in ('dlv_offer', 'dlv_remind', 'dlv_talk', 'dlv_agent', 'dlv_digest', 'dlv_summary', 'dlv_pulled', 'dlv_sent', 'dlv_ready', 'dlv_dispensed', 'dlv_delivered', 'dlv_rating', 'followup');
          select count(*) into k2 from wa_outbox w where w.status = 'sent' and w.sent_at > p_now - interval '1 hour';
          if k > 0 then
            f := ('wa_queue', 'wa_queue', 'wa', case when k2 >= coalesce((wc->>'perHour')::int, 20) then 'warn' else 'bad' end, interval '3 minutes', false, p_now, 'WhatsApp messages are waiting too long',
              k || ' message(s) wait for more than 20 minutes' || case when k2 >= coalesce((wc->>'perHour')::int, 20) then ' – the limit of an hour is reached (' || k2 || ')' else '' end, 'They go by themselves. If the number grows, open Admin › WhatsApp & SMS', null, null, null, null, k)::incident_found; return next f;
          end if;
        end if;
      end if;
    exception when others then f := ('check:wa', 'check', 'wa', 'bad', interval '5 minutes', false, p_now, 'The WhatsApp check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 4. the Portal bridge
    begin
      at_ := incident_ts(ph->>'at');
      if at_ > p_now - interval '30 days' then
        if at_ < p_now - interval '10 minutes' or ph->>'ok' = 'false' then
          f := ('portal', 'portal_down', 'portal', 'bad', interval '6 minutes', false, at_, 'The Portal is not connected',
            case when at_ < p_now - interval '10 minutes' then 'Last seen ' || incident_t(at_) else 'Checked ' || incident_t(at_) end || coalesce(' – ' || left(nullif(ph->>'error', ''), 200), ''), 'It signs in again by itself. Replies wait and are not lost', null, null, null, null, 1)::incident_found; return next f;
        else
          if incident_ts(rc->>'problem_since') < p_now - interval '10 minutes' then
            k := case when jsonb_typeof(rc->'missing') = 'array' then jsonb_array_length(rc->'missing') else 0 end;
            f := ('portal_missing', 'portal_missing', 'portal', 'bad', interval '0', false, incident_ts(rc->>'problem_since'), 'Portal requests did not become tickets', greatest(k, 1) || ' request(s), since ' || incident_t(incident_ts(rc->>'problem_since')), 'They are read again every 10 minutes. If they stay, open them on the Portal', null, null, null, null, greatest(k, 1))::incident_found; return next f;
          end if;
          -- the bridge said a fault itself and then went on (a column or a form of the Portal changed): its last words, not only “not compared”
          select min(l.at) as a, max(l.at) as b, (array_agg(l.error order by l.id desc))[1] as error into x from portal_sync_log l where l.action = 'health' and not l.ok and l.at > p_now - interval '15 minutes';
          if x.b > p_now - interval '10 minutes' and x.b - x.a >= interval '4 minutes' then
            f := ('portal_report', 'portal_report', 'portal', 'bad', interval '0', false, x.a, 'The Portal program reports a fault', left(coalesce(x.error, '?'), 250), 'If it names a column or a form, the Portal changed – call support', null, null, null, null, 1)::incident_found; return next f;
          elsif incident_ts(rc->>'at') < p_now - interval '20 minutes' and incident_ts(rc->>'problem_since') is null then
            f := ('portal_check', 'portal_check', 'portal', 'bad', interval '3 minutes', false, incident_ts(rc->>'at'), 'The Portal is not compared with the tickets', 'The last full reading was ' || incident_t(incident_ts(rc->>'at')), 'Restart the Portal program on the Chronic PC', null, null, null, null, 1)::incident_found; return next f;
          end if;
        end if;
        if jsonb_typeof(mc->'missing') = 'array' and jsonb_array_length(mc->'missing') > 0 then
          f := ('desk_missing', 'desk_missing', 'portal', 'warn', interval '12 minutes', false, p_now, 'Info Desk requests did not become tickets', jsonb_array_length(mc->'missing') || ' request(s)', 'They are read again by themselves. If they stay, open them on the Portal', null, null, null, null, jsonb_array_length(mc->'missing'))::incident_found; return next f;
        end if;
      end if;
    exception when others then f := ('check:portal', 'check', 'portal', 'bad', interval '5 minutes', false, p_now, 'The Portal check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 5. the mail program
    begin
      at_ := incident_ts(ml->>'at'); since := coalesce(incident_ts(ml->>'since'), at_);
      if ml is not null and (at_ < p_now - interval '10 minutes' or coalesce(ml->>'web', '') like 'mailbox_access%' or (ml->>'state' <> 'ok' and since < p_now - interval '5 minutes')) then
        f := ('mail_pc', 'mail_pc', 'mailpc', 'bad', interval '3 minutes', false, least(at_, since), 'Email is not working',
          case when coalesce(ml->>'web', '') like 'mailbox_access%' then 'The account lost its access to the Chronic mailbox' when at_ < p_now - interval '10 minutes' then 'The mail program was last seen ' || incident_t(at_) else 'Since ' || incident_t(since) || ' – ' || left(coalesce(nullif(ml->>'detail', ''), ml->>'state'), 200) end,
          case when coalesce(ml->>'web', '') like 'mailbox_access%' then 'Ask IT to give Full Access and Send As back' else 'It tries again by itself. If it stays, look at the Chronic PC' end, null, null, null, null, 1)::incident_found; return next f;
      end if;
    exception when others then f := ('check:mailpc', 'check', 'mailpc', 'bad', interval '5 minutes', false, p_now, 'The mail check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 6. the PC: battery, memory, its watchdog
    begin
      if wa->'power'->>'ac' = 'false' and incident_ts(wa->'power'->>'at') > p_now - interval '4 minutes' then
        k := coalesce((wa->'power'->>'pct')::numeric::int, 100);
        f := ('pc_power', 'pc_power', 'pc', case when k <= 25 then 'bad' else 'warn' end, interval '3 minutes', false, p_now, 'The Chronic PC is on battery', k || ' % left', 'Plug in the charger', null, null, null, null, 1)::incident_found; return next f;
      end if;
      if incident_ts(pc->>'at') > p_now - interval '10 minutes' and pc->>'low' = 'true' and incident_ts(pc->>'lowSince') < p_now - interval '4 minutes' then
        f := ('pc_memory', 'pc_memory', 'pc', 'bad', interval '0', false, incident_ts(pc->>'lowSince'), 'The memory of the Chronic PC is full', 'Since ' || incident_t(incident_ts(pc->>'lowSince')) || coalesce(' – the biggest is ' || (pc->'top'->0->>'name'), ''), 'Close big programs on that PC', null, null, null, null, 1)::incident_found; return next f;
      elsif incident_ts(pc->>'at') < p_now - interval '1 hour' then
        f := ('pc_guard', 'pc_guard', 'pc', 'warn', interval '10 minutes', false, incident_ts(pc->>'at'), 'The guard of the Chronic PC does not run', 'The program that frees a frozen bridge was last seen ' || incident_t(incident_ts(pc->>'at')), 'Start the task ChronicPcHealth on that PC (IT, if the antivirus stopped it)', null, null, null, null, 1)::incident_found; return next f;
      end if;
    exception when others then f := ('check:pc', 'check', 'pc', 'bad', interval '5 minutes', false, p_now, 'The PC check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;
  end if;

  -- 7. withdrawals. After ✓ nothing here is ever tried again: a person looks at i-CARE
  begin
    for x in select p.id, p.case_id, p.status, p.alert, p.code, p.error, p.due_at, p.done_at, p.taken_at, p.now_at, jsonb_array_length(case when jsonb_typeof(p.hist) = 'array' then p.hist else '[]'::jsonb end) as tries, c.id as cid from icare_pull p join dlv_case c on c.id = p.case_id
              where not p.dry and c.removed_at is null and (
                (p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed'))
                or (p.status = 'failed' and (p.done_at > p_now - interval '7 days' or incident_is_open('pull:' || p.id || ':failed:')) and c.approval_path is null and dlv_pull_alive(c) and c.stage <> 'closed'
                    and not exists (select 1 from icare_pull q where q.case_id = p.case_id and q.id > p.id and not q.dry and q.status not in ('failed', 'cancelled')))
                or (p.status in ('preparing', 'approved', 'cancel') and p.taken_at < p_now - interval '40 minutes')
                or (p.status = 'queued' and coalesce((cfg->>'on')::boolean, false) and p.code in ('icare_down', 'net', 'pc_lost') and jsonb_array_length(case when jsonb_typeof(p.hist) = 'array' then p.hist else '[]'::jsonb end) >= 3))
              order by exists (select 1 from incident i where i.closed_at is null and i.pull_id = p.id) desc, p.id desc limit 400 loop
      f := case
        -- unsaved = ✓ was pressed and i-CARE signed out: never “nothing was approved”
        when x.status = 'done' or x.code = 'unsaved' then ('pull:' || x.id || ':' || x.status || ':' || coalesce(x.alert, ''), 'pull_check', 'pull', 'bad', interval '0', true, x.done_at, case coalesce(x.alert, 'unconfirmed') when 'unconfirmed' then 'Not sure the approval was made' when 'wrong_pharmacy' then 'The approval is on the wrong pharmacy' when 'items_differ' then 'i-CARE approved something else' else 'The items changed after ✓' end,
          left(coalesce(x.error, 'After ✓ was pressed'), 250), 'Open the case and look at the i-CARE Snapshot before anything else – never ask again first', x.case_id, x.id, null, null, 1)::incident_found
        when x.status = 'failed' then ('pull:' || x.id || ':failed:', 'pull_failed', 'pull', 'bad', interval '0', true, x.done_at, 'The i-CARE withdrawal failed', left(coalesce(x.error, x.code, '?'), 250), 'Nothing was approved. Open the case, then press “Try again”', x.case_id, x.id, null, null, 1)::incident_found
        when x.status = 'queued' then ('pull_try:' || x.id, 'pull_tries', 'pull', 'warn', interval '0', false, p_now, 'A withdrawal keeps stopping', x.tries || ' tries – ' || left(coalesce(x.error, x.code), 200), 'Next try ' || incident_t(x.due_at) || ', by itself', x.case_id, x.id, null, null, 1)::incident_found
        else ('pull_stuck:' || x.id, 'pull_stuck', 'pull', 'bad', interval '0', false, x.taken_at, 'A withdrawal is stuck', 'It has not moved since ' || incident_t(x.taken_at), 'Look at the i-CARE Snapshot; do not ask again before that', x.case_id, x.id, null, null, 1)::incident_found end;
      return next f;
    end loop;
    -- the line of withdrawals does not move although i-CARE is open: ONE problem, however many wait (one at a time with 10 minutes for the ✓ is normal)
    select count(*) as n, min(p.due_at) as due, min(p.case_id) as case_id, min(p.id) as pid into x from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < p_now - interval '30 minutes';
    if x.n > 0 and coalesce((cfg->>'on')::boolean, false)
       and (incident_is_open('pull_late') or (not off and ic->>'state' = 'ok' and incident_ts(ic->>'at') > p_now - interval '20 minutes'
         and (select count(*) from icare_pull q where q.status = 'done' and q.done_at >= ((p_now at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo') < greatest(1, least(500, coalesce((cfg->>'cap')::int, 150)))))
       and coalesce((select greatest(max(q.taken_at), max(q.done_at)) from icare_pull q), '-infinity') < p_now - interval '30 minutes' then
      f := ('pull_late', 'pull_late', 'pull', 'bad', interval '5 minutes', false, x.due, 'A withdrawal did not start', x.n || ' waiting, planned since ' || incident_t(x.due) || case when coalesce((cfg->>'dry')::boolean, true) then ' – the withdrawal is on “dry run”' else '' end, 'Restart the i-CARE program on the Chronic PC', case when x.n = 1 then x.case_id end, case when x.n = 1 then x.pid end, null, null, x.n)::incident_found; return next f;
    end if;
  exception when others then f := ('check:pull', 'check', 'pull', 'bad', interval '5 minutes', false, p_now, 'The withdrawals check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 8. WhatsApp messages that did not arrive (the automatic second try is over). A wrong number alone is a warning
  begin
    for x in select w.id, w.purpose, w.error, w.ticket, w.ref, coalesce(w.taken_at, w.created_at) as at, 'wa:' || w.id || ':' || extract(epoch from coalesce(w.taken_at, w.created_at))::bigint as key from wa_outbox w
              where w.status = 'failed' and (w.created_at > p_now - interval '24 hours' or incident_is_open('wa:' || w.id || ':' || extract(epoch from coalesce(w.taken_at, w.created_at))::bigint)) and coalesce(w.taken_at, w.created_at) < p_now - interval '15 minutes' and coalesce(w.ref, '') not like 'inc:%' and coalesce(w.kind, '') <> 'test' and coalesce(w.ref, '') !~ ':offer@'   -- a newer offer took its place
                and (w.resent > 0 or coalesce(w.ref, '') !~ '^dlv[gadlm]?:' or w.error ~* '^(not sent|no answer from the PC|not a|group no longer)' or coalesce(w.taken_at, w.created_at) < p_now - interval '30 minutes') order by exists (select 1 from incident i where i.closed_at is null and i.kind = 'msg_failed' and i.ref = w.id::text) desc, w.id desc limit 400 loop
      f := (x.key, 'msg_failed', 'msg', case when x.error ~* 'not on WhatsApp' then 'warn' else 'bad' end, interval '0', true, x.at, 'A WhatsApp message was not delivered', coalesce(x.purpose, 'message') || ' – ' || left(coalesce(x.error, '?'), 200),
        case when x.error ~* 'not on WhatsApp' then 'Correct the mobile, or call' when x.error ~* 'no answer from the PC' then 'It may have been sent: look at the chat first' else 'Send it again, or call' end, substring(x.ref from '^dlv:(\d+)')::bigint, null, x.ticket, x.id::text, 1)::incident_found; return next f;
    end loop;
    select count(*) into k from wa_outbox w where w.status = 'sending' and w.taken_at < p_now - interval '25 minutes';
    if k > 0 and (not off and coalesce(wa_ok, true) or incident_is_open('wa_sending')) then f := ('wa_sending', 'wa_sending', 'msg', 'bad', interval '3 minutes', false, p_now, 'WhatsApp messages without an answer', k || ' message(s) were taken and nothing came back', 'Look at the chats before sending again', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:msg', 'check', 'msg', 'bad', interval '5 minutes', false, p_now, 'The messages check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 9. replies to the Portal, and their files
  begin
    for x in select o.id, o.ticket, o.status, o.error, o.created_at, o.http_code, 'reply:' || o.id || ':' || extract(epoch from coalesce(o.waiting_since, o.created_at))::bigint as key from portal_outbox o
              where o.status in ('error', 'dead', 'conflict') and (o.created_at > p_now - interval '7 days' or incident_is_open('reply:' || o.id || ':' || extract(epoch from coalesce(o.waiting_since, o.created_at))::bigint)) and o.created_at < p_now - interval '8 minutes' order by exists (select 1 from incident i where i.closed_at is null and i.kind = 'reply_failed' and i.ref = o.id) desc, o.created_at desc limit 400 loop
      f := (x.key, 'reply_failed', 'reply', case when x.status = 'conflict' then 'warn' else 'bad' end, interval '0', true, x.created_at, case when x.status = 'conflict' then 'The request changed on the Portal before our reply' else 'A reply did not reach the Portal' end, left(coalesce(x.error, x.http_code::text, x.status), 250), 'Open the ticket: “Try again”, or “Mark as resolved” after looking on the Portal', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    for x in select o.id, o.ticket, o.sent_at from portal_outbox o
              where o.status = 'sent' and (o.sent_at > p_now - interval '2 days' or incident_is_open('files:' || o.id)) and jsonb_typeof(o.result #> '{files,missing}') = 'array' and jsonb_array_length(o.result #> '{files,missing}') > 0
                -- a later reply that carried the same file(s) and all of them arrived
                and not exists (select 1 from portal_outbox n where n.ticket = o.ticket and n.status = 'sent' and n.sent_at > o.sent_at and n.result #>> '{files,checked}' = 'true' and coalesce(n.result #> '{files,missing}', '[]'::jsonb) = '[]'::jsonb
                  and jsonb_typeof(n.job->'attachmentNames') = 'array' and n.job->'attachmentNames' @> (o.result #> '{files,missing}')) order by incident_is_open('files:' || o.id) desc, o.sent_at desc limit 300 loop
      f := ('files:' || x.id, 'reply_files', 'reply', 'bad', interval '0', true, x.sent_at, 'A Portal reply went without its file', 'The reply was saved and the file was not', 'Open the ticket and press “Send the missing file(s)”', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    select count(*) into k from portal_outbox o where o.status in ('queued', 'sending') and o.created_at < p_now - interval '20 minutes';
    if k > 0 and (incident_is_open('reply_queue') or not off and ph->>'ok' = 'true' and incident_ts(ph->>'at') > p_now - interval '10 minutes') then f := ('reply_queue', 'reply_queue', 'reply', 'bad', interval '3 minutes', false, p_now, 'Portal replies are waiting too long', k || ' reply(ies) wait for more than 20 minutes', 'They go by themselves. If the number grows, look at the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:reply', 'check', 'reply', 'bad', interval '5 minutes', false, p_now, 'The Portal replies check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 10. emails out and in
  begin
    for x in select o.id, o.ticket, o.error, o.created_at from outbox o where o.status = 'error' and (o.created_at > p_now - interval '24 hours' or incident_is_open('mail:' || o.id))
              -- over only when THIS email went: its own “Try again” (<id>_t2), or the same text to the same people. Another mail of the ticket is not that
              and not exists (select 1 from outbox n where n.id <> o.id and n.created_at > o.created_at and (n.status in ('sent', 'error') and regexp_replace(n.id, '_t\d+$', '') = regexp_replace(o.id, '_t\d+$', '')
                or n.status = 'sent' and n.ticket is not distinct from o.ticket and n.job->>'to' = o.job->>'to' and n.job->>'subject' = o.job->>'subject')) order by incident_is_open('mail:' || o.id) desc, o.created_at desc limit 300 loop
      f := ('mail:' || x.id, 'mail_failed', 'mail', 'bad', interval '0', true, x.created_at, 'An email was not sent', left(coalesce(x.error, '?'), 250), 'Open the ticket and press “Try again”', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    if incident_is_open('mail_queue') or not off and ml->>'state' = 'ok' and incident_ts(ml->>'at') > p_now - interval '10 minutes' then
      select count(*) into k from outbox o where o.status = 'queued' and greatest(o.created_at, coalesce(incident_ts(o.job->>'sendAt'), o.created_at)) < p_now - interval '15 minutes';
      if k > 0 then f := ('mail_queue', 'mail_queue', 'mail', 'bad', interval '3 minutes', false, p_now, 'Emails are waiting too long', k || ' email(s) wait for more than 15 minutes', 'They go by themselves. If the number grows, look at the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
    end if;
    -- emails are taken in only by an open app: a night without anybody is normal, so the wait is counted from 09:00
    select count(*), count(*) filter (where m.status = 'error' or greatest(m.created_at, ((p_now at time zone 'Africa/Cairo')::date + time '09:00') at time zone 'Africa/Cairo') < p_now - interval '30 minutes') into k, k2 from mail_inbox m where m.created_at > p_now - interval '7 days' and ((m.status in ('new', 'claimed') and m.created_at < p_now - interval '20 minutes') or (m.status = 'error' and m.created_at < p_now - interval '10 minutes' and not (m.error like 'Not added to %' and m.created_at > p_now - interval '2 hours')));
    if k > 0 then f := ('mail_in', 'mail_in', 'mail', case when day and k2 > 0 then 'bad' else 'warn' end, interval '3 minutes', false, p_now, 'Emails did not become tickets', k || ' email(s). They are taken in only while someone has Sarwa Chronic open', 'Open Sarwa Chronic; if they stay, open the list of failed emails', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:mail', 'check', 'mail', 'bad', interval '5 minutes', false, p_now, 'The emails check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 11. the planned jobs, and a part of a job that said it could not finish
  begin
    for x in select * from incident_jobs(p_now) j where j.state in ('missing', 'off', 'late') loop
      f := ('job:' || x.job, 'job', 'job', 'bad', interval '3 minutes', false, coalesce(x.ok_at, p_now), 'A planned job did not run on time', x.job || case x.state when 'missing' then ' is not planned any more' when 'off' then ' is switched off' else ' – last good run ' || incident_t(x.ok_at) end || coalesce(' – ' || x.error, ''), 'It is tried again at its next time. If it stays, call support', null, null, null, x.job, 1)::incident_found; return next f;
    end loop;
    for x in select d.once_key, max(d.at) as at, max(d.title) as title, max(d.body) as body from dlv_notice d where d.kind = 'automation_error' and d.at > p_now - interval '1 day' group by d.once_key loop
      f := ('auto:' || coalesce(x.once_key, '?'), 'automation', 'job', 'bad', interval '0', true, x.at, coalesce(x.title, 'An automatic job stopped'), left(coalesce(x.body, ''), 250), 'It is tried again by itself. Close this when it works; if it comes back tomorrow, call support', null, null, null, null, 1)::incident_found; return next f;
    end loop;
  exception when others then f := ('check:job', 'check', 'job', 'bad', interval '5 minutes', false, p_now, 'The planned jobs check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 12. the member list and the GlobeMed file: a warning only (a day without a new file looks the same)
  begin
    select s.last_at as last, incident_ts(s.file->>'at') as fat, coalesce(s.file->>'check_bad', '0') as bad into x from chronic_member_state s where s.id = 1;
    if found and x.last < p_now - interval '30 hours' then f := ('members', 'members', 'data', 'warn', interval '0', false, x.last, 'The member list was not refreshed', 'Last time ' || incident_t(x.last), 'Check that the GlobeMed file is saved and the Chronic PC is on', null, null, null, null, 1)::incident_found; return next f; end if;
    if found and x.fat < p_now - interval '36 hours' then f := ('globemed', 'globemed', 'data', 'warn', interval '0', false, x.fat, 'No new GlobeMed file', 'The last one came ' || incident_t(x.fat), 'Save the new export in its folder', null, null, null, null, 1)::incident_found; return next f; end if;
  exception when others then f := ('check:data', 'check', 'data', 'bad', interval '5 minutes', false, p_now, 'The member list check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;
end $$;

create or replace function public.incident_jobs(p_now timestamptz default now()) returns table (job text, ok_at timestamptz, max_age interval, state text, error text)
language plpgsql stable security definer set search_path = public as $$
begin
  if to_regclass('cron.job') is null or to_regclass('cron.job_run_details') is null then return; end if;
  return query execute $q$
    with lim(j, a) as (values ('dlv_watch', interval '12 minutes'), ('dlv_digest', '12 minutes'), ('presence_sweep', '12 minutes'), ('incident_tick', '12 minutes'), ('dlv_ask_tick', '35 minutes'), ('dlv_auto_send', '130 minutes'), ('mail_join_retry', '35 minutes'),
      ('chronic_member_refresh', '50 minutes'), ('refill_copy', '13 hours'), ('refill_tick', '25 hours'), ('member_cost_nightly', '26 hours'), ('med_cost_nightly', '26 hours'), ('img_lib_learn', '26 hours')),
    d as (select x.jobid, x.status, x.start_time, x.return_message from cron.job_run_details x where x.runid > (select coalesce(max(runid), 0) - 12000 from cron.job_run_details)),
    g as (select d.jobid, max(d.start_time) filter (where d.status = 'succeeded') as ok, max(d.start_time) filter (where d.status = 'failed') as bad, min(d.start_time) as first from d group by d.jobid),
    al as (select min(start_time) as first from d)
    select lim.j, g.ok, lim.a, case when c.jobid is null then 'missing' when not c.active then 'off'
        when g.ok is null and coalesce(g.first, $1) > $1 - lim.a and al.first < $1 - lim.a then 'new'    -- just planned: it has not had its first turn yet
        when g.ok is null and (al.first is null or al.first > $1 - lim.a) then 'unknown'
        when coalesce(g.ok, '-infinity') < $1 - lim.a then 'late' else 'ok' end,
      case when g.bad > coalesce(g.ok, '-infinity') then (select left(e.return_message, 200) from d e where e.jobid = g.jobid and e.start_time = g.bad limit 1) end
    from lim cross join al left join cron.job c on c.jobname = lim.j left join g on g.jobid = c.jobid $q$ using p_now;
end $$;

revoke all on function public.dlv_offer_cfg(), public.dlv_auto_on(text, text), public.dlv_auto_since(text), public.dlv_day_why(public.dlv_case, date, timestamptz, boolean), public.dlv_auto_next(timestamptz), public.dlv_auto_run(timestamptz), public.dlv_day_list(public.dlv_case), public.dlv_ask_need(public.dlv_case), public.dlv_talk_hours(timestamptz),
  public.dlv_ask_text(public.dlv_case, int, text), public.dlv_ask_block(public.dlv_case, int, timestamptz), public.dlv_ask_call(bigint, text), public.dlv_ask_put(public.dlv_case, int), public.dlv_ask_check(bigint), public.wa_outbox_talk(), public.dlv_ask_tick(),
  public.dlv_auto_pharm(bigint), public.dlv_auto_hold(public.dlv_case), public.dlv_auto_will(bigint, timestamptz), public.dlv_auto_send(timestamptz), public.dlv_trial_agree(bigint, text) from public, anon, authenticated;
grant execute on function public.dlv_ask_check(bigint), public.dlv_trial_agree(bigint, text) to service_role;

do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(j.jobname) from cron.job j where j.jobname in ('dlv_ask_tick', 'dlv_auto_send');
    perform cron.schedule('dlv_ask_tick', '3-59/10 * * * *', $c$set statement_timeout = '60s'; select public.dlv_ask_tick();$c$);
    perform cron.schedule('dlv_auto_send', '5 * * * *', $c$set statement_timeout = '120s'; select public.dlv_auto_send();$c$);
  end if;
end $do$;
notify pgrst, 'reload schema';
commit;
