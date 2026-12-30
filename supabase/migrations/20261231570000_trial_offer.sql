-- 30 Dec 2026 (30c): a TRIAL OFFER for the test card. The card's real approvals can end before its next cycle, so the real offer is (rightly) refused;
-- an Admin can still try the whole path: the offer, 1 / 2 / 3, address, time, reason, reminders, "No reply".
-- A trial is a real dlv_case row (the same code runs), but its member is 'TRIAL-<card>', never the card itself: nothing that works by member – the real
-- case, the next real cycle, the do-not-contact list, a saved address, i-CARE reads, the automatic cycle – can meet it.
-- 1. dlv_case.source may be 'trial'; only dlv_trial_open (service role, after the server checked the Admin) makes one; the browser cannot change it.
-- 2. LOCK: a trial never gets a pharmacy, a batch or an approval, never goes past the member's answer (dlv_case_guard), and is never "alive" for a pull
--    (dlv_pull_alive); a second lock on icare_pull itself refuses a row for it.
-- 3. Its agent copy goes only to the test card's own mobile (dlv_test_card) and never into the hourly summary (wa_agent_route).
-- 4. Not counted: dlv_need_rows, dlv_summary_text, dlv_sla_watch; not in the search (dlv_case_search). Its notices in the bell start with 🧪 (dlv_notify).
-- No data is changed. Undo: end the trial, delete its rows (source = 'trial'), re-run the functions from the files named below, put the old check back.
begin;

alter table public.dlv_case drop constraint if exists dlv_case_source;
alter table public.dlv_case add constraint dlv_case_source check (source in ('psp', 'globemed', 'trial'));

-- the test card and its trial
create or replace function public.dlv_test_card(p_member text) returns boolean language sql immutable set search_path = public as $$
  select coalesce(p_member, '') = any (array['53911657', 'TRIAL-53911657'])
$$;

-- from 20261227090000 + the trial rules
create or replace function public.dlv_case_guard() returns trigger language plpgsql set search_path = public as $$
declare via_batch boolean := coalesce(current_setting('dlv.batch', true), '') = '1';
        via_remove boolean := coalesce(current_setting('dlv.remove', true), '') = '1';
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'prepared' then raise exception 'A new case starts as prepared'; end if;
    if new.pharmacy_id is not null or new.batch_id is not null then raise exception 'A new case has no pharmacy batch yet'; end if;
    if new.removed_at is not null then raise exception 'A new case is not removed'; end if;
    if new.source = 'trial' or new.member like 'TRIAL-%' then   -- (30c)
      if new.source is distinct from 'trial' or new.member not like 'TRIAL-%' or coalesce(current_setting('dlv.trial', true), '') <> '1' or current_user = 'authenticated' then raise exception 'A trial is made only in Admin › Pharmacy portal › Member offers'; end if;
      if not dlv_test_card(new.member) then raise exception 'A trial is only for the test card'; end if;
      if new.pref_pharmacy is not null or new.approval_path is not null then raise exception 'A trial has no pharmacy'; end if;
    end if;
    new.stage_at := now(); new.attempts := 0;
    return new;
  end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  new.created_at := old.created_at; new.created_by := old.created_by; new.cycle := old.cycle; new.member := old.member;
  if old.source = 'trial' or new.source = 'trial' then   -- (30c) before everything else, also before “Remove case”
    if old.source is distinct from new.source then raise exception 'A trial stays a trial, a case stays a case'; end if;
    if current_user = 'authenticated' then raise exception 'Case #% is a trial – it is worked only from Admin › Pharmacy portal › Member offers', old.id; end if;
    if new.pref_pharmacy is not null or new.pharmacy_id is not null or new.batch_id is not null or new.approval_path is not null
       or new.stage not in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed', 'cancelled') then
      raise exception 'Case #% is a trial – it never goes to a pharmacy', old.id;
    end if;
  end if;
  if via_remove then
    if new.stage is distinct from old.stage then new.stage_at := now(); end if;
    return new;
  end if;
  if new.removed_at is distinct from old.removed_at or new.removed_stage is distinct from old.removed_stage
     or new.removed_by is distinct from old.removed_by or new.removed_reason is distinct from old.removed_reason then
    raise exception 'Use “🗑 Remove case” / “Restore” (managers and admins)';
  end if;
  if old.stage in ('closed', 'cancelled') and (new.stage is distinct from old.stage or new.provider is distinct from old.provider) then
    raise exception 'This case is % – it cannot change any more', old.stage;
  end if;
  if not via_batch and (new.pharmacy_id is distinct from old.pharmacy_id or new.batch_id is distinct from old.batch_id) then
    raise exception 'The pharmacy batch changes only with “📤 Send to pharmacy” / “↩ Take back”';
  end if;
  if not via_batch and old.stage = 'at_provider' and old.batch_id is not null and new.slot_date is distinct from old.slot_date then
    raise exception 'The case is in the pharmacy’s batch for %: “↩ Take back” first, then send it for the new day', to_char(old.slot_date, 'DD/MM');
  end if;
  if new.stage is distinct from old.stage then
    if not exists (select 1 from dlv_moves where from_stage = old.stage and to_stage = new.stage) then
      raise exception 'Not allowed: % → %', old.stage, new.stage;
    end if;
    if old.stage = 'at_provider' and new.stage = 'details_confirmed' and not via_batch then
      raise exception 'Use “↩ Take back” (it needs the reason)';
    end if;
    if new.stage = 'at_provider' and not via_batch and exists (select 1 from dlv_provider p where p.active and dlv_prov_key(new.provider) = any (p.match_keys)) then
      raise exception 'This pharmacy is on the portal – use “📤 Send to pharmacy” (it checks the day, the capacity and the 40 / 48 h rule)';
    end if;
    new.stage_at := now();
    if new.stage = 'agreed' then new.decision := 'agreed'; end if;
    if new.stage = 'not_needed' then
      new.decision := 'not_needed';
      if coalesce(trim(new.not_needed_reason), '') = '' then raise exception 'Choose the reason the member does not need it'; end if;
    end if;
    if new.stage = 'details_confirmed' and (new.destination is null or coalesce(trim(new.address), '') || coalesce(trim(new.map_link), '') = ''
        or new.slot_date is null or coalesce(trim(new.slot_window), '') = '') then
      raise exception 'Delivery details missing: home or work, the address or map link, the day and the time window';
    end if;
    if new.stage = 'delivery_failed' and coalesce(trim(new.fail_reason), '') = '' then raise exception 'Write why the delivery failed'; end if;
    if new.stage = 'cancelled' and coalesce(trim(new.cancel_reason), '') = '' then raise exception 'Write why the case is cancelled'; end if;
    if new.stage = 'rated' and new.rating is null then raise exception 'The rating (1–5) is missing'; end if;
    if new.stage = 'no_reply' then new.attempts := old.attempts + 1; new.last_attempt_at := now(); end if;
  end if;
  return new;
end $$;

-- from 20261231130000: every road to a pull asks this
create or replace function public.dlv_pull_alive(c public.dlv_case) returns boolean language sql immutable set search_path = public as $$
  select c.id is not null and c.source is distinct from 'trial' and c.removed_at is null and c.decision is not distinct from 'agreed' and c.stage not in ('cancelled', 'not_needed', 'prepared', 'offered', 'no_reply', 'call_list')
$$;

-- the second lock, on the table of the pulls itself
create or replace function public.icare_pull_no_trial() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from dlv_case where id = new.case_id and source = 'trial') then raise exception 'A trial never asks for an approval'; end if;
  return new;
end $$;
revoke all on function public.icare_pull_no_trial() from public, anon, authenticated;
drop trigger if exists icare_pull_no_trial on public.icare_pull;
create trigger icare_pull_no_trial before insert or update of case_id on public.icare_pull for each row execute function public.icare_pull_no_trial();

-- from 20261224090000: a trial's "yes" reads nothing in i-CARE
create or replace function public.dlv_case_icare_read() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.source = 'trial' then return null; end if;   -- (30c)
  if new.stage is not distinct from old.stage or new.stage not in ('agreed', 'details_confirmed') then return null; end if;
  if exists (select 1 from member_icare i where i.member = new.member and i.read_at > now() - interval '3 days') then return null; end if;
  update icare_queue set prio = 3 where member = new.member and ticket = '' and status = 'queued' and prio < 3;
  if not found then
    insert into icare_queue (ticket, member, requested_by, prio) values ('', new.member, 'delivery case #' || new.id || ' agreed – fresh limits', 3)
    on conflict do nothing;
  end if;
  return null;
exception when others then
  raise warning 'i-CARE read not asked for case %: %', new.id, sqlerrm;
  return null;
end $$;

-- from 20261231440000: the trial's agent copy goes at once, alone, marked as a test – never into a summary
create or replace function public.wa_agent_route() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; k text; ag text;
begin
  if new.purpose is distinct from 'dlv_agent' or new.kind is distinct from 'team' or coalesce(new.status, 'queued') <> 'queued' or coalesce(new.send_now, false) or new.ref is null then return new; end if;
  if new.ref ~ '^dlv:\d+:' then
    select * into c from dlv_case where id = substring(new.ref from '^dlv:(\d+)')::bigint;
    if c.source = 'trial' then   -- (30c)
      new.purpose := 'dlv_agent_now'; new.doc := coalesce(new.doc, '{}'::jsonb) || jsonb_build_object('what', 'trial', 'test', true, 'trial', true, 'cases', jsonb_build_array(c.id)); return new;
    end if;
    if c.id is null or not dlv_digest_on(c.member) then return new; end if;
    ag := c.agent;
  elsif new.ref like 'dlva:%' then
    if dlv_digest_cfg()->>'mode' <> 'on' then return new; end if;
    ag := regexp_replace(new.chat_name, '^agent ', '');
  else return new; end if;
  k := dlv_note_class(new.ref, new.text, c.urgent);
  if k = 'app' then return null; end if;   -- the notice in the app is made by dlv_case_notice
  new.doc := coalesce(new.doc, '{}'::jsonb) || jsonb_build_object('agent', ag, 'what', dlv_note_what(new.ref), 'test', c.id is not null and dlv_test_card(c.member)) || case when c.id is not null then jsonb_build_object('cases', jsonb_build_array(c.id)) else '{}'::jsonb end;
  if k = 'now' then new.purpose := 'dlv_agent_now'; else new.status := 'digest'; end if;
  return new;
exception when others then
  raise warning 'agent notice not sorted: %', sqlerrm;   -- it goes out the old way
  return new;
end $$;

-- from 20261231560000
create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.source <> 'trial' and k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
  s as (select e.d->'value'->>'reply' as reply from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1),   -- (30b) switched off: nothing new here
  n as (select c.id, c.agent, c.member, case
      when c.stage = 'item_missing' then 1 when c.stage = 'delivery_failed' then 2 when c.appr then 3 when c.slot_date < d.today then 4
      when c.stage in ('at_provider', 'received', 'preparing') and c.stage_at < p_now - interval '48 hours' then 5
      when c.stage in ('prepared', 'offered', 'no_reply', 'call_list') and c.offer_status ~ '^failed' then 6
      when c.stage = 'details_confirmed' then 7 when c.stage = 'agreed' then 8
      when c.stage in ('offered', 'no_reply', 'call_list') and c.answer_at is null and (select s.reply from s) = any (case when t.lang is null then array['on'] else array['on', 'test'] end) and greatest(w.last_in_at, case when t.replied_at is distinct from t.asked_at then t.replied_at end) > greatest(c.stage_at, c.offer_sent_at)
        then case when exists (select 1 from dlv_optout x where x.member = c.member and x.removed_at is null) then 11 else 10 end   -- (30b) the member wrote after the offer: the reminders stopped, a person reads it
      when c.stage in ('no_reply', 'call_list') then 9 end as rk, c.slot_date, d.today from c cross join d left join dlv_case_wa w on w.case_id = c.id left join dlv_offer_wa t on t.case_id = c.id)
  select n.id, n.agent, n.member, case when n.rk >= 10 then 8 else n.rk end, (array['missing', 'failed', 'approval', 'late', 'pharmacy48', 'message', 'send', 'details', 'call', 'replied', 'replied'])[n.rk],
    case n.rk when 1 then 'صنف ناقص في الصيدلية، كلّم العميل' when 2 then 'التوصيل فشل، كلّم العميل' when 3 then 'الموافقة محتاجة مراجعتك' when 4 then 'ميعادها عدّى (' || to_char(n.slot_date, 'DD/MM') || ')، تابعها'
      when 5 then 'عند الصيدلية من أكتر من يومين، تابعها' when 6 then 'رسالة العرض ما وصلتش، راجع الموبايل' when 7 then 'ابعتها للصيدلية' || case when n.slot_date = n.today then ' النهارده' else coalesce('، ميعادها ' || to_char(n.slot_date, 'DD/MM'), '') end
      when 8 then 'محتاجة عنوان وميعاد' when 9 then 'العميل ما ردش، اتصل بيه' when 10 then 'العميل كتب رد، اقراه وكلّمه' when 11 then 'العميل طلب ما نبعتلوش رسايل، قفّل الحالة' end,
    case n.rk when 1 then 'Item missing – call the member' when 2 then 'Delivery failed – call the member' when 3 then 'The approval needs your check' when 4 then 'Past its day (' || to_char(n.slot_date, 'DD/MM') || ')'
      when 5 then 'Over 48 h at the pharmacy' when 6 then 'Offer message failed – check the mobile' when 7 then 'Send to the pharmacy' || coalesce(' – day ' || to_char(n.slot_date, 'DD/MM'), '')
      when 8 then 'Address and day needed' when 9 then 'No answer – call' when 10 then 'The member wrote – read it' when 11 then 'Asked for no messages – close the case' end
  from n where n.rk is not null
$$;

-- from 20261231550000
create or replace function public.dlv_summary_text(p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with t as (select (p_now at time zone 'Africa/Cairo')::date as today),
  o as (select * from dlv_case where source <> 'trial' and removed_at is null and stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and created_at > p_now - interval '90 days'),
  ev as (select e.to_stage as st, count(distinct e.case_id) as n from dlv_event e, t where e.to_stage in ('delivered', 'agreed') and e.from_stage is distinct from e.to_stage and (e.at at time zone 'Africa/Cairo')::date = t.today - 1 and not exists (select 1 from dlv_case k where k.id = e.case_id and k.source = 'trial') group by 1),
  nd as (select * from dlv_need_rows(null, p_now)),
  c as (select (select count(*) from o) as open, (select count(*) from o where agent is null) as nobody, (select coalesce(sum(n), 0) from ev where st = 'delivered') as deliv, (select coalesce(sum(n), 0) from ev where st = 'agreed') as agreed,
          (select count(*) from wa_outbox w where w.status = 'failed' and w.ref like 'dlv%' and w.created_at > p_now - interval '24 hours' and not exists (select 1 from dlv_case k where k.source = 'trial' and k.id = substring(w.ref from '^dlv:(\d+):')::bigint)) as failed)
  select '📋 ملخص الصبح ' || to_char(t.today, 'DD/MM') || ' – Chronic delivery' || E'\nمفتوح: ' || c.open || ' · وافق امبارح: ' || c.agreed || ' · اتسلم امبارح: ' || c.deliv
    || coalesce(E'\n\nمحتاج متابعة:' || nullif(concat(
         (select E'\n• صنف ناقص أو توصيل فشل: ' || count(*) from nd where rank in (1, 2) having count(*) > 0), (select E'\n• موافقات محتاجة مراجعة: ' || count(*) from nd where rank = 3 having count(*) > 0),
         (select E'\n• عدّى ميعادها: ' || count(*) from nd where rank = 4 having count(*) > 0), (select E'\n• عند الصيدلية أكتر من يومين: ' || count(*) from nd where rank = 5 having count(*) > 0),
         case when c.failed > 0 then E'\n• رسايل ما وصلتش (24 ساعة): ' || c.failed end, case when c.nobody > 0 then E'\n• حالات من غير موظف: ' || c.nobody end), ''), E'\n\nمفيش مشاكل مفتوحة.')
    || coalesce(E'\n\nالموظفين:' || (select string_agg(E'\n• ' || a.agent || ' – مفتوح ' || a.n || '، محتاج خطوة ' || a.k, '' order by a.k desc, a.agent) from (select o.agent, count(*) as n, (select count(*) from nd where nd.agent = o.agent) as k from o where o.agent is not null group by o.agent order by 3 desc, 1 limit 15) a), '')
    || coalesce(incident_day_line(p_now), '')   -- (30a) yesterday's system problems
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need'
  from t, c
$$;

-- from 20261231440000
create or replace function public.dlv_sla_watch(p_now timestamptz default now()) returns int language plpgsql security definer set search_path = public as $$
declare cfg jsonb := dlv_digest_cfg(); cai timestamp := p_now at time zone 'Africa/Cairo'; x record; c dlv_case; n int := 0; late jsonb := '{}'::jsonb; ag text; ids bigint[]; mob text; sw jsonb; wa jsonb;
begin
  if cfg->>'mode' = 'off' or not (cfg->>'sla')::boolean or extract(hour from cai)::int not between (cfg->>'from')::int and (cfg->>'to')::int then return 0; end if;
  for x in select q.* from (select r.case_id, r.agent, r.member, r.code, k.slot_date, k.stage_at, 'sla:' || r.code || ':' || r.case_id || ':' || case r.code when 'day' then to_char(k.slot_date, 'YYYYMMDD') else extract(epoch from k.stage_at)::bigint::text end as once from (
             select d.id as case_id, d.agent, d.member, 'day' as code from dlv_case d where d.source <> 'trial' and d.removed_at is null and d.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and d.slot_date < cai::date and d.slot_date >= cai::date - 14
             union all select d.id, d.agent, d.member, 'ph' from dlv_case d where d.removed_at is null and d.stage in ('at_provider', 'received', 'preparing') and d.stage_at < p_now - interval '48 hours' and d.stage_at > p_now - interval '14 days') r
           join dlv_case k on k.id = r.case_id where cfg->>'mode' = 'on' or dlv_test_card(r.member)) q
           where not exists (select 1 from dlv_notice d where d.once_key = q.once) order by q.case_id limit 300 loop   -- only those not told yet
    if dlv_notify('team', x.case_id, null, 'sla_' || x.code, 'bad', case x.code when 'day' then '⏰ Past its delivery day (' || to_char(x.slot_date, 'DD/MM') || ')' else '⏰ More than 48 hours at the pharmacy' end, 'Follow it with the pharmacy and the member', x.once) then
      n := n + 1;
      if x.agent is null then continue; end if;
      if dlv_test_card(x.member) then select * into c from dlv_case where id = x.case_id;
        perform dlv_agent_send(c, case x.code when 'day' then '⏰ Past its delivery day' else '⏰ More than 48 hours at the pharmacy' end || ' – follow it with the pharmacy and the member', 'dlv:' || c.id || ':late_' || x.code || ':' || to_char(cai, 'YYYYMMDD'), null);
      else late := jsonb_set(late, array[x.agent], coalesce(late->x.agent, '[]'::jsonb) || to_jsonb(x.case_id)); end if;
    end if;
  end loop;
  -- one message for each agent, however many cases
  select e.d->'value' into sw from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1;
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((sw->>'on')::boolean, true) and coalesce((wa->>'on')::boolean, false) then
    for ag in select jsonb_object_keys(late) loop
      select array_agg(distinct v::bigint) into ids from jsonb_array_elements_text(late->ag) v;
      select a.mobile into mob from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = ag and p.active and a.on_wa limit 1;
      if mob is null then continue; end if;
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
      select 'team', 'dlv_agent_now', 'dlvl:' || md5(ag) || ':' || to_char(cai, 'YYYYMMDDHH24MI'), '20' || substr(mob, 2) || '@c.us', 'agent ' || ag,
        '⏰ حالات متأخرة – Chronic delivery' || E'\n' || (select string_agg('• #' || k.id || coalesce(' ' || nullif(split_part(btrim(coalesce(k.member_name, '')), ' ', 1), ''), '') || ' – ' || case when k.slot_date < cai::date then 'ميعادها عدّى (' || to_char(k.slot_date, 'DD/MM') || ')' else 'عند الصيدلية من أكتر من يومين' end, E'\n' order by k.slot_date nulls last, k.id)
             from (select * from dlv_case where id = any (ids) order by slot_date nulls last, id limit 15) k) || case when cardinality(ids) > 15 then E'\n+ ' || (cardinality(ids) - 15) || ' كمان' else '' end
        || E'\n\nتابعها مع الصيدلية والعميل: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need&mine=1', jsonb_build_object('agent', ag, 'what', 'late', 'cases', to_jsonb(ids)), 'delivery (late cases)', true
      on conflict do nothing;
    end loop;
  end if;
  return n;
end $$;

-- from 20261231130000: the bell says it is a trial
create or replace function public.dlv_notify(p_audience text, p_case bigint, p_pull bigint, p_kind text, p_level text, p_title text, p_body text, p_once text) returns boolean
language plpgsql security definer set search_path = public as $$
declare c dlv_case; got_n int;
begin
  if p_case is not null then select * into c from dlv_case where id = p_case; end if;
  if p_audience = 'pharmacy' and c.pharmacy_id is null then return false; end if;
  insert into dlv_notice (audience, agent, pharmacy_id, case_id, pull_id, kind, level, title, body, once_key)
  values (p_audience, case when p_audience = 'team' then c.agent end, case when p_audience = 'pharmacy' then c.pharmacy_id end, p_case, p_pull, p_kind, p_level, left(case when c.source = 'trial' then '🧪 Trial · ' else '' end || p_title, 200), left(p_body, 1000), p_once)
  on conflict (once_key) do nothing;
  get diagnostics got_n = row_count; return got_n > 0;
end $$;

-- from 20261231450000
create or replace function public.dlv_case_search(p_q text) returns table (
  id bigint, cycle date, stage text, member text, member_name text, agent text, slot_date date, offer_status text, offer_sent_at timestamptz, offer_at timestamptz, reminders int, answer_at timestamptz, decision text, rating int
) language sql stable security invoker set search_path = public as $$
  with q as (select btrim(coalesce(p_q, '')) t)
  select c.id, c.cycle, c.stage, c.member, c.member_name, c.agent, c.slot_date, c.offer_status, c.offer_sent_at, c.offer_at, c.reminders::int, c.answer_at, c.decision, c.rating
  from dlv_case c, q
  where public.is_member() and c.source <> 'trial' and c.removed_at is null
    and (c.id = case when q.t ~ '^#?[0-9]{1,15}$' then ltrim(q.t, '#')::bigint end
      or (char_length(q.t) >= 3 and (c.member ilike '%' || public.like_esc(q.t) || '%' or c.member_name ilike '%' || public.like_esc(q.t) || '%' or c.mobile ilike '%' || public.like_esc(q.t) || '%')))
  order by (c.id = case when q.t ~ '^#?[0-9]{1,15}$' then ltrim(q.t, '#')::bigint end) desc nulls last, c.cycle desc, c.id desc limit 30
$$;

-- from 20261231190000: a trial's agent copy never goes to another test number
create or replace function public.wa_outbox_test_card() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; d text; wa jsonb;
begin
  if new.purpose is distinct from 'dlv_agent' or coalesce(new.ref, '') !~ '^dlv:[0-9]+:' then return new; end if;
  select * into c from dlv_case where id = substring(new.ref from '^dlv:([0-9]+):')::bigint;
  if c.id is null or not dlv_test_card(c.member) then return new; end if;
  if c.source = 'trial' then   -- (30c) only the card's own mobile, and only while it is a test number
    select value into wa from portal_state where key = 'wa_config';
    d := (select t from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t = c.mobile limit 1);
  else d := dlv_member_to(c); end if;
  if c.source <> 'trial' and (d is null or d like '!%') then
    select value into wa from portal_state where key = 'wa_config';
    d := (select t from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t ~ '^01[0125][0-9]{8}$' limit 1);
  end if;
  if d is null then return null; end if;   -- no test number: not sent at all
  new.chat_id := '20' || substr(d, 2) || '@c.us';
  new.chat_name := left(new.chat_name || ' · test card → …' || right(d, 3), 80);
  return new;
end $$;

-- from 20261231560000: “no more messages” in a trial is not put on the do-not-contact list, and the notice says so
create or replace function public.dlv_wa_answer(p_case bigint, p_kind text, p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; t dlv_offer_wa; prev record; dest text; nxt text := ''; r jsonb; msg text := nullif(p->>'msg', ''); known boolean := false; has boolean; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); today date := (now() at time zone 'Africa/Cairo')::date;
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null then raise exception 'case not found'; end if;
  select * into t from dlv_offer_wa where case_id = p_case for update; if t.case_id is null or t.lang is null then raise exception 'this offer takes no answer on WhatsApp'; end if;
  if msg is not null and t.last_msg = msg then return t.last_out || '{"again": true}'::jsonb; end if;   -- the same message handed over twice
  if c.removed_at is not null then raise exception 'locked'; end if;
  perform set_config('dlv.actor', 'Member (WhatsApp)', true);

  if p_kind in ('yes', 'work') then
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
    update dlv_case set stage = 'not_needed', not_needed_reason = 'not_this_month', not_needed_note = null, chosen = '[]'::jsonb, answer_via = 'whatsapp', answer_at = now() where id = p_case;
    nxt := 'reason';
  elsif p_kind in ('address', 'window') then
    if t.step <> p_kind or c.stage <> 'agreed' or c.answer_via is distinct from 'whatsapp' then raise exception 'locked'; end if;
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
  elsif p_kind = 'reason' then
    if t.step <> 'reason' or c.stage <> 'not_needed' or c.answer_via is distinct from 'whatsapp' then raise exception 'locked'; end if;
    if coalesce(p->>'reason', '') not in ('self', 'stopped', 'other') then raise exception 'unknown reason'; end if;
    update dlv_case set not_needed_reason = p->>'reason', not_needed_note = nullif(left(btrim(coalesce(p->>'note', '')), 300), '') where id = p_case;
  elsif p_kind = 'stop' then
    if c.member ~ '^\d{4,12}$' then insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'whatsapp', 'wrote it as an answer to the offer', 'Member (WhatsApp)') on conflict do nothing; end if;
  elsif p_kind in ('ask', 'help') then nxt := t.step;
  elsif p_kind = 'skip' then nxt := '';
  else raise exception 'unknown answer %', p_kind;
  end if;

  select jsonb_build_object('kind', p_kind, 'stage', k.stage, 'next', nxt, 'dest', k.destination, 'address', coalesce(k.address, ''), 'map', coalesce(k.map_link, ''), 'known', known, 'code', k.delivery_code) into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step then step_at else now() end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' when 'address' then 'the member sent the address' when 'window' then 'the member chose the time ' || left(p->>'window', 20)
    when 'reason' then 'the member gave the reason' when 'skip' then 'the member gave no reason' when 'stop' then 'the member asked for no more messages' when 'ask' then 'an unclear yes – asked to send 1, 2 or 3' else 'the member wrote something else – a person reads it' end)));
  if p_kind = 'stop' or (p_kind = 'help' and coalesce((p->>'problem')::boolean, false) is not true) then   -- a problem word has its own notice (wa_inbox_problem)
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', case p_kind when 'stop' then '🔕 The member asked for no more messages' else '💬 The member answered the offer in words – read it' end, left(coalesce(p->>'why', ''), 200), 'offerhelp:' || c.id || ':' || p_kind || ':' || d) then
        perform dlv_agent_send(c, case p_kind when 'stop' then '🔕 The member asked for no more messages – ' || case when c.source = 'trial' then 'a trial: not put on the do-not-contact list' else 'on the do-not-contact list now' end else '💬 The member answered the offer in words – read it and answer' end, 'dlv:' || c.id || ':offerhelp:' || p_kind || ':' || d, null);
      end if;
    exception when others then raise warning 'offer help notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  perform set_config('dlv.actor', '', true);
  return r;
end $$;

-- end a trial: nothing waits any more, its link is closed. p_remove: put away when the next one starts (its address is then not taken over)
create or replace function public.dlv_trial_close(p_case bigint, p_actor text, p_remove boolean default false) returns boolean language plpgsql security definer set search_path = public as $$
declare c dlv_case; who text := left(coalesce(nullif(btrim(p_actor), ''), 'Admin'), 120);
begin
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.source <> 'trial' then raise exception 'This is not a trial'; end if;
  if c.removed_at is not null then return false; end if;
  perform set_config('dlv.remove', '1', true); perform set_config('dlv.actor', who, true);
  update dlv_case set stage = 'cancelled', cancel_reason = coalesce(cancel_reason, 'Trial ended'), urgent = false,
    removed_stage = case when p_remove then c.stage end, removed_at = case when p_remove then now() end, removed_by = case when p_remove then who end, removed_reason = case when p_remove then 'trial put away' end where id = c.id;
  perform set_config('dlv.remove', '', true); perform set_config('dlv.actor', '', true);
  update wa_outbox set status = 'cancelled', error = 'the trial ended' where ref like 'dlv:' || c.id || ':%' and status in ('queued', 'digest');
  update dlv_link set revoked_at = now() where case_id = c.id and revoked_at is null;
  update dlv_offer_wa set step = '', step_at = null where case_id = c.id;
  if c.stage <> 'cancelled' then insert into dlv_admin_log (actor_name, what, ref, changes) values (who, 'trial offer ended', c.id, jsonb_build_object('stage', c.stage)); end if;
  return true;
end $$;
revoke all on function public.dlv_trial_close(bigint, text, boolean) from public, anon, authenticated;
grant execute on function public.dlv_trial_close(bigint, text, boolean) to service_role;

-- start a trial for a test card: puts the last one away, makes the case. The server sends the offer. p_every = minutes between the steps of the reminders
create or replace function public.dlv_trial_open(p_card text, p_actor text, p_every int default 480) returns bigint language plpgsql security definer set search_path = public as $$
declare r dlv_case; x bigint; nid bigint; mob text; its jsonb; wa jsonb; who text := left(coalesce(nullif(btrim(p_actor), ''), 'Admin'), 120); mem text := 'TRIAL-' || coalesce(p_card, '');
begin
  if coalesce(p_card, '') !~ '^\d{4,12}$' or not dlv_test_card(p_card) or not dlv_test_card(mem) then raise exception 'A trial is only for the test card'; end if;
  perform pg_advisory_xact_lock(hashtext('dlv_trial:' || p_card));
  select value into wa from portal_state where key = 'wa_config';
  select * into r from dlv_case where member = p_card and source <> 'trial' and removed_at is null order by id desc limit 1;
  mob := coalesce((select f.mobile from member_mobile_fix f where f.member = p_card), r.mobile, (select k.mobile from member_contact k where k.member = p_card limit 1));
  if coalesce(mob, '') !~ '^01[0125][0-9]{8}$' then raise exception 'The test card has no valid mobile'; end if;
  if not exists (select 1 from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t = mob) then raise exception 'The mobile of the test card is not one of the WhatsApp test numbers'; end if;
  if exists (select 1 from dlv_agent_phone a where a.mobile = mob) then raise exception 'The mobile of the test card is saved as a team number: its answers are not read. Remove it there first'; end if;
  if exists (select 1 from dlv_case k where (k.member = p_card or mob in (k.mobile, k.alt_phone, k.receiver_phone)) and k.source <> 'trial' and k.removed_at is null and k.stage in ('offered', 'no_reply', 'call_list') and k.answer_at is null and k.offer_at > now() - interval '45 days') then raise exception 'The card (or this mobile) has a real offer waiting for its answer – finish it first'; end if;
  if exists (select 1 from dlv_offer_wa t join dlv_case k on k.id = t.case_id where (k.member = p_card or mob in (k.mobile, k.alt_phone, k.receiver_phone)) and k.source <> 'trial' and k.removed_at is null and coalesce(t.step, '') <> '' and t.step_at > now() - interval '2 days') then raise exception 'The card is still answering a real offer – finish it first'; end if;
  for x in select id from dlv_case where source = 'trial' and member = mem and removed_at is null loop perform dlv_trial_close(x, who, true); end loop;
  -- the medicines only as names and quantities: no code, no end date (nothing real can be matched or withdrawn by them)
  select jsonb_agg(jsonb_build_object('medicine', left(i->>'medicine', 160), 'qty', i->'qty', 'qty_type', i->>'qty_type', 'state', 'available', 'ends_soon', false)) into its from jsonb_array_elements(coalesce(r.items, '[]'::jsonb)) i where coalesce(i->>'medicine', '') <> '';
  perform set_config('dlv.trial', '1', true); perform set_config('dlv.actor', who, true);
  insert into dlv_case (cycle, member, member_name, mobile, provider, items, source, agent, checks, note)
  values ((date_trunc('month', now() at time zone 'Africa/Cairo') + interval '1 month')::date, mem, coalesce(r.member_name, (select m.member_name from chronic_member m where m.member = p_card limit 1)), mob, 'Trial',
    coalesce(its, '[{"medicine": "Trial medicine", "qty": 1, "qty_type": "Box", "state": "available", "ends_soon": false}]'::jsonb), 'trial', who,
    jsonb_build_object('trial', jsonb_build_object('by', who, 'at', now(), 'every', greatest(10, least(480, coalesce(p_every, 480))))), 'Trial offer') returning id into nid;
  perform set_config('dlv.trial', '', true); perform set_config('dlv.actor', '', true);
  insert into dlv_admin_log (actor_name, what, ref, changes) values (who, 'trial offer started', nid, jsonb_build_object('every_minutes', greatest(10, least(480, coalesce(p_every, 480)))));
  return nid;
end $$;
revoke all on function public.dlv_trial_open(text, text, int) from public, anon, authenticated;
grant execute on function public.dlv_trial_open(text, text, int) to service_role;

commit;
