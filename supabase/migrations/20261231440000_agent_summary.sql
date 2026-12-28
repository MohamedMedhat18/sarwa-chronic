-- 28 Dec 2026 (28a, delivery redesign – release 3 "Messages"): one summary instead of many WhatsApps to the agent.
--   * every agent notice is sorted when it is made: NOW (urgent), SUMMARY (waits for the agent's next summary) or APP (only in the app);
--   * the summary is written when it is sent, from the cases as they are at that moment (a removed case drops out by itself);
--   * new urgent notices: past its delivery day / over 48 h at the pharmacy, and a member who wrote about a problem;
--   * a morning summary to the supervisors; the agent chooses how often and the quiet hours (urgent always goes);
--   * a failed pharmacy-group / joined message is sent once more, then the team is told (nobody saw it before).
-- Switch: Admin › Pharmacy portal › Agents' WhatsApp › Summary (events 'settings', section 'dlvDigest'): off (default) | test (test card only) | on.
-- OFF = exactly as before. An unknown notice is always NOW, and a fault here sends the notice the old way: nothing gets lost.
-- No data is changed or deleted. Undo: set the switch to off, wait for the waiting lines to go out, then
--   select cron.unschedule('dlv_digest'); drop trigger wa_outbox_y_agent_route on wa_outbox; drop trigger wa_inbox_problem on wa_inbox; drop trigger dlv_notice_urgent on dlv_notice;
--   re-run dlv_agent_tell (20261231120000), dlv_case_notice (20261231130000), dlv_batch_log_group (20261230090000). The columns and dlv_note_pref can stay.

-- ---- 1. columns, settings, the agent's own choice ----
alter table public.wa_outbox add column if not exists digest_id bigint;                   -- the summary message that carried this line
alter table public.wa_outbox drop constraint if exists wa_outbox_status_check;
alter table public.wa_outbox add constraint wa_outbox_status_check check (status in ('queued', 'sending', 'sent', 'failed', 'cancelled', 'digest'));   -- digest = waits for the summary, never sent by itself
create index if not exists wa_outbox_digest_wait on public.wa_outbox (chat_id, id) where status = 'digest';
create index if not exists wa_outbox_digest_of on public.wa_outbox (digest_id) where digest_id is not null;
create index if not exists wa_outbox_doc_cases on public.wa_outbox using gin ((doc->'cases'));
alter table public.dlv_notice add column if not exists urgent boolean;

create table if not exists public.dlv_note_pref (
  profile_id uuid primary key references public.profiles (id) on delete cascade,
  every      text not null default 'hour' check (every in ('hour', '2hours', 'day')),
  quiet_from smallint check (quiet_from between 0 and 23),
  quiet_to   smallint check (quiet_to between 0 and 23),
  summary    boolean not null default true,                                              -- supervisors: the morning summary on WhatsApp
  updated_at timestamptz not null default now(),
  updated_by text,
  check ((quiet_from is null) = (quiet_to is null))
);
alter table public.dlv_note_pref enable row level security;
revoke all on public.dlv_note_pref from public, anon, authenticated;
grant select on public.dlv_note_pref to authenticated;
drop policy if exists "members read dlv_note_pref" on public.dlv_note_pref;
create policy "members read dlv_note_pref" on public.dlv_note_pref for select using (public.is_member());

create or replace function public.dlv_digest_cfg() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb; f int; t int; s int;
begin
  select e.d->'value' into v from events e where e.type = 'settings' and e.d->>'section' = 'dlvDigest' order by e.seq desc limit 1;
  v := coalesce(v, '{}'::jsonb);
  f := case when v->>'from' ~ '^\d{1,2}$' then least((v->>'from')::int, 23) else 9 end;
  t := case when v->>'to' ~ '^\d{1,2}$' then least((v->>'to')::int, 23) else 20 end;
  if t <= f then f := 9; t := 20; end if;
  s := case when v->>'summaryAt' ~ '^\d{1,2}$' then least((v->>'summaryAt')::int, 21) else 9 end;
  return jsonb_build_object('mode', case when v->>'mode' in ('test', 'on') then v->>'mode' else 'off' end, 'from', f, 'to', t, 'summaryAt', s,
    'summary', coalesce((v->>'summary')::boolean, true), 'sla', coalesce((v->>'sla')::boolean, true), 'memberQuiet', coalesce((v->>'memberQuiet')::boolean, true));
end $$;

-- is this case handled the new way? (off: never · test: the test card only · on: every case)
create or replace function public.dlv_digest_on(p_member text) returns boolean language sql stable security definer set search_path = public as $$
  select case dlv_digest_cfg()->>'mode' when 'on' then true when 'test' then dlv_test_card(p_member) else false end
$$;

create or replace function public.dlv_quiet_at(p_h int, p_from int, p_to int) returns boolean language sql immutable as $$
  select case when p_from is null or p_to is null or p_from = p_to then false when p_from < p_to then p_h >= p_from and p_h < p_to else p_h >= p_from or p_h < p_to end
$$;
-- the hours an agent's summary may go out
create or replace function public.dlv_digest_slots(p_every text, p_from int, p_to int, p_qf int, p_qt int) returns int[] language sql immutable set search_path = public as $$
  with h as (select x from generate_series(p_from, p_to) x where not dlv_quiet_at(x, p_qf, p_qt))
  select case when p_every = 'day' then (select array[min(x)] from h having min(x) is not null)
              when p_every = '2hours' then (select array_agg(x order by x) from h where (x - p_from) % 2 = 0) else (select array_agg(x order by x) from h) end
$$;
-- the start of the newest summary time that has come; null = nothing goes out now (outside the hours, or the agent's quiet hours)
create or replace function public.dlv_digest_due(p_now timestamptz, p_every text, p_from int, p_to int, p_qf int, p_qt int) returns timestamptz language plpgsql stable set search_path = public as $$
declare c timestamp := p_now at time zone 'Africa/Cairo'; h int := extract(hour from c)::int; s int;
begin
  if h < p_from or h > p_to or dlv_quiet_at(h, p_qf, p_qt) then return null; end if;
  select max(x) into s from unnest(dlv_digest_slots(p_every, p_from, p_to, p_qf, p_qt)) x where x <= h;
  return case when s is null then null else (date_trunc('day', c) + make_interval(hours => s)) at time zone 'Africa/Cairo' end;
end $$;

-- until when a summary made now may still leave (the first hour that is not allowed); later it is written again at the next time
create or replace function public.dlv_digest_until(p_now timestamptz, p_from int, p_to int, p_qf int, p_qt int) returns text language sql stable set search_path = public as $$
  select to_char(((date_trunc('day', c) + make_interval(hours => (select min(x) from generate_series(extract(hour from c)::int + 1, 24) x where x > p_to or x < p_from or dlv_quiet_at(x, p_qf, p_qt)))) at time zone 'Africa/Cairo') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') from (select p_now at time zone 'Africa/Cairo' as c) z
$$;

create or replace function public.dlv_note_pref_save(p_profile uuid, p_every text, p_from int, p_to int, p_summary boolean) returns public.dlv_note_pref
language plpgsql security definer set search_path = public as $$
declare me profiles; pr profiles; old dlv_note_pref; r dlv_note_pref; cfg jsonb := dlv_digest_cfg();
begin
  select * into me from profiles where id = auth.uid() and active;
  if me.id is null then raise exception 'Team members only'; end if;
  if coalesce(p_profile, me.id) <> me.id and not is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin changes this for someone else'; end if;
  select * into pr from profiles where id = coalesce(p_profile, me.id);
  if pr.id is null then raise exception 'Team member not found'; end if;
  if p_every is null or p_every not in ('hour', '2hours', 'day') then raise exception 'Choose: every hour, every 2 hours or once a day'; end if;
  if (p_from is null) <> (p_to is null) then raise exception 'Fill both quiet hours, or none'; end if;
  if p_from is not null and (p_from not between 0 and 23 or p_to not between 0 and 23) then raise exception 'The quiet hours are 0 to 23'; end if;
  if p_from = p_to then p_from := null; p_to := null; end if;
  if dlv_digest_slots(p_every, (cfg->>'from')::int, (cfg->>'to')::int, p_from, p_to) is null then
    raise exception 'These quiet hours leave no time for the summary (it goes between %:00 and %:00)', cfg->>'from', cfg->>'to'; end if;
  select * into old from dlv_note_pref where profile_id = pr.id;
  insert into dlv_note_pref as n (profile_id, every, quiet_from, quiet_to, summary, updated_at, updated_by) values (pr.id, p_every, p_from, p_to, coalesce(p_summary, true), now(), me.name)
  on conflict (profile_id) do update set every = excluded.every, quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to, summary = coalesce(p_summary, n.summary), updated_at = now(), updated_by = me.name returning * into r;
  if old.profile_id is null or (old.every, old.quiet_from, old.quiet_to, old.summary) is distinct from (r.every, r.quiet_from, r.quiet_to, r.summary) then
    insert into dlv_admin_log (actor, actor_name, what, ref, changes) values (me.id, me.name, 'summary choice: ' || pr.name, null,
      jsonb_build_object('every', jsonb_build_array(old.every, r.every), 'quiet', jsonb_build_array(old.quiet_from || '–' || old.quiet_to, r.quiet_from || '–' || r.quiet_to), 'morning', jsonb_build_array(old.summary, r.summary)));
  end if;
  return r;
end $$;

-- ---- 2. what waits for a person now – one list for the summary and for the app ----
create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
  n as (select c.id, c.agent, c.member, case
      when c.stage = 'item_missing' then 1 when c.stage = 'delivery_failed' then 2 when c.appr then 3 when c.slot_date < d.today then 4
      when c.stage in ('at_provider', 'received', 'preparing') and c.stage_at < p_now - interval '48 hours' then 5
      when c.stage in ('prepared', 'offered', 'no_reply', 'call_list') and c.offer_status ~ '^failed' then 6
      when c.stage = 'details_confirmed' then 7 when c.stage = 'agreed' then 8 when c.stage in ('no_reply', 'call_list') then 9 end as rk, c.slot_date, d.today from c, d)
  select n.id, n.agent, n.member, n.rk, (array['missing', 'failed', 'approval', 'late', 'pharmacy48', 'message', 'send', 'details', 'call'])[n.rk],
    case n.rk when 1 then 'صنف ناقص في الصيدلية، كلّم العميل' when 2 then 'التوصيل فشل، كلّم العميل' when 3 then 'الموافقة محتاجة مراجعتك' when 4 then 'ميعادها عدّى (' || to_char(n.slot_date, 'DD/MM') || ')، تابعها'
      when 5 then 'عند الصيدلية من أكتر من يومين، تابعها' when 6 then 'رسالة العرض ما وصلتش، راجع الموبايل' when 7 then 'ابعتها للصيدلية' || case when n.slot_date = n.today then ' النهارده' else coalesce('، ميعادها ' || to_char(n.slot_date, 'DD/MM'), '') end
      when 8 then 'محتاجة عنوان وميعاد' when 9 then 'العميل ما ردش، اتصل بيه' end,
    case n.rk when 1 then 'Item missing – call the member' when 2 then 'Delivery failed – call the member' when 3 then 'The approval needs your check' when 4 then 'Past its day (' || to_char(n.slot_date, 'DD/MM') || ')'
      when 5 then 'Over 48 h at the pharmacy' when 6 then 'Offer message failed – check the mobile' when 7 then 'Send to the pharmacy' || coalesce(' – day ' || to_char(n.slot_date, 'DD/MM'), '')
      when 8 then 'Address and day needed' when 9 then 'No answer – call' end
  from n where n.rk is not null
$$;
create or replace function public.dlv_needs() returns table (case_id bigint, agent text, rank int, code text, en text) language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  return query select r.case_id, r.agent, r.rank, r.code, r.en from dlv_need_rows(null) r order by r.rank, r.case_id;
end $$;

-- ---- 3. sort every agent notice when it is made ----
-- p_ref: how the notice was made. now = urgent · digest = the summary · app = only in the app. Anything unknown is NOW.
create or replace function public.dlv_note_class(p_ref text, p_text text, p_urgent boolean) returns text language plpgsql immutable as $$
declare st text;
begin
  if p_ref like 'dlva:%' then return 'digest'; end if;
  st := substring(p_ref from '^dlv:\d+:agent:([a-z_]+)');
  if st is not null then
    if st in ('at_provider', 'received') then return 'app'; end if;
    if coalesce(p_urgent, false) and st in ('agreed', 'assigned') then return 'now'; end if;
    if st in ('agreed', 'assigned', 'not_needed', 'ready', 'dispensed', 'delivered') then return 'digest'; end if;
    if st = 'rated' then return case when p_text ~ 'rated it [45] / 5' then 'digest' else 'now' end; end if;
    return 'now';   -- item missing, delivery failed
  end if;
  -- an approval that came out as asked; every other answer of a withdrawal needs a person
  if p_ref ~ '^dlv:\d+:pull:' and p_text ~ '✅' and p_text !~ '⚠|⛔|NOT withdrawn' then return 'digest'; end if;
  return 'now';
end $$;
create or replace function public.dlv_note_what(p_ref text) returns text language sql immutable as $$
  select case when p_ref like 'dlva:%' then 'assigned' when p_ref ~ '^dlv:\d+:agent:' then substring(p_ref from '^dlv:\d+:agent:([a-z_]+)') when p_ref ~ '^dlv:\d+:pull:' then 'pulled' else coalesce(substring(p_ref from '^dlv:\d+:([a-z_]+)'), 'other') end
$$;

create or replace function public.wa_agent_route() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; k text; ag text;
begin
  if new.purpose is distinct from 'dlv_agent' or new.kind is distinct from 'team' or coalesce(new.status, 'queued') <> 'queued' or coalesce(new.send_now, false) or new.ref is null then return new; end if;
  if new.ref ~ '^dlv:\d+:' then
    select * into c from dlv_case where id = substring(new.ref from '^dlv:(\d+)')::bigint;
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
drop trigger if exists wa_outbox_y_agent_route on public.wa_outbox;   -- "y": after wa_outbox_test_card (the test card's chat), before wa_outbox_zz_agent_digest (joining)
create trigger wa_outbox_y_agent_route before insert on public.wa_outbox for each row execute function public.wa_agent_route();

-- in the app: which notices are urgent (they pop up at once; the rest is told together)
create or replace function public.dlv_notice_urgent() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.urgent is null then
    new.urgent := (new.level = 'bad' and new.kind not in ('pull_left', 'twin_item', 'summary')) or (new.level = 'warn' and new.kind in ('pull_waiting', 'pull_items_changed', 'pull_skipped', 'pull_done'))
      or (new.kind = 'stage_agreed' and coalesce((select c.urgent from dlv_case c where c.id = new.case_id), false));
  end if;
  return new;
exception when others then return new;
end $$;
drop trigger if exists dlv_notice_urgent on public.dlv_notice;
create trigger dlv_notice_urgent before insert on public.dlv_notice for each row execute function public.dlv_notice_urgent();

-- the steps in the app (20261231130000 + with the summary on: also sent / received / ready / dispensed, quietly – the agent has no WhatsApp for them any more)
create or replace function public.dlv_case_notice() returns trigger language plpgsql security definer set search_path = public as $$
declare t text; lv text; who text;
begin
  if new.stage is not distinct from old.stage or new.removed_at is not null or coalesce(current_setting('dlv.remove', true), '') = '1' then return null; end if;
  select name into who from profiles where id = auth.uid();
  if who is not null and who = new.agent then return null; end if;
  select x.t, x.lv into t, lv from (values ('agreed', '✅ The member agreed', 'ok'), ('not_needed', '✖ The member does not need it this month', 'info'), ('item_missing', '⚠ Item missing at the pharmacy – call the member', 'bad'),
    ('delivery_failed', '⛔ Delivery failed – call the member', 'bad'), ('delivered', '🎉 Delivered', 'ok')) x(st, t, lv) where x.st = new.stage;
  if new.stage = 'rated' and new.rating <= 3 then t := '⭐ Rated ' || new.rating || ' / 5 – please call'; lv := 'bad'; end if;
  if t is null and dlv_digest_on(new.member) then
    select x.t, 'info' into t, lv from (values ('at_provider', '📤 Sent to the pharmacy'), ('received', '📥 The pharmacy received it'), ('ready', '📦 Ready at the pharmacy'), ('dispensed', '💊 Dispensed')) x(st, t) where x.st = new.stage;
  end if;
  if t is null then return null; end if;
  perform dlv_notify('team', new.id, null, 'stage_' || new.stage, lv, t, coalesce(who, nullif(current_setting('dlv.actor', true), '')), 'stage:' || new.id || ':' || new.stage || ':' || extract(epoch from new.stage_at)::bigint);
  return null;
exception when others then raise warning 'notice not made for case %: %', new.id, sqlerrm; return null;
end $$;

-- assigned to you (20261231120000 + the cases on the message, and with the summary on also in the app – for an agent without a number too)
create or replace function public.dlv_agent_tell(p_agent text, p_ids bigint[], p_members int, p_by text) returns boolean
language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; mob text; n int := coalesce(array_length(p_ids, 1), 0); c dlv_case; t text; r text; got int; appn boolean;
begin
  if p_agent is null or (n = 0 and coalesce(p_members, 0) = 0) or p_by is not distinct from p_agent then return false; end if;   -- the agent's own change
  if n = 1 then select * into c from dlv_case where id = p_ids[1]; end if;
  begin
    appn := case when n = 1 then dlv_digest_on(c.member) else dlv_digest_cfg()->>'mode' = 'on' end;
    if appn then
      insert into dlv_notice (audience, agent, case_id, kind, level, title, body) values ('team', p_agent, c.id, 'assigned', 'info',
        '👤 Assigned to you' || case when n > 1 then ': ' || n || ' cases' when n = 0 then ': ' || p_members || ' member(s)' else '' end,
        left(concat_ws(' · ', case when n > 1 then (select string_agg('#' || x, ' ') from (select x from unnest(p_ids) x order by x limit 30) y) || case when n > 30 then ' + ' || (n - 30) || ' more' else '' end end, 'by ' || coalesce(nullif(p_by, ''), 'the system')), 1000));
    end if;
  exception when others then raise warning 'assigned notice not made: %', sqlerrm;
  end;
  select d->'value' into cfg from events where type = 'settings' and d->>'section' = 'dlvAgentWa' order by seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return false; end if;
  select value into wa from portal_state where key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return false; end if;
  select x.mobile into mob from profiles p join dlv_agent_phone x on x.profile_id = p.id where p.name = p_agent and p.active and x.on_wa limit 1;
  if mob is null then return false; end if;
  if n = 1 and coalesce(p_members, 0) <= 1 then
    t := dlv_agent_text(c, '👤 Assigned to you', p_by); r := 'dlv:' || c.id || ':agent:assigned:' || extract(epoch from clock_timestamp())::bigint;
  else
    t := '🚚 Sarwa Life · Chronic delivery' || chr(10) || '👤 Assigned to you: '
      || case when coalesce(p_members, 0) > 0 then p_members || ' member(s)' || case when n > 0 then ', ' else '' end else '' end
      || case when n > 0 then n || ' case(s)' else '' end || chr(10)
      || case when n > 0 then coalesce((select string_agg('#' || x.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(x.member_name, '')), ' ', 1), ''), 'member') || ' (…' || right(x.member, 4) || ')', chr(10) order by x.id)
                 from (select id, member, member_name from dlv_case where id = any (p_ids) order by id limit 10) x), '') || case when n > 10 then chr(10) || '+ ' || (n - 10) || ' more' else '' end
              else 'No open case yet – their next cases start with you.' end || chr(10)
      || 'By: ' || coalesce(nullif(p_by, ''), 'the system') || ' · ' || to_char(now() at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || chr(10)
      || 'Open: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=agents';
    r := 'dlva:' || gen_random_uuid();
  end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
  values ('team', 'dlv_agent', r, '20' || substr(mob, 2) || '@c.us', 'agent ' || p_agent, t, jsonb_build_object('agent', p_agent, 'cases', to_jsonb(coalesce(p_ids, '{}'::bigint[])), 'members', coalesce(p_members, 0)), 'delivery (agent copy)', true) on conflict do nothing;
  get diagnostics got = row_count; return got > 0;
exception when others then
  raise warning 'agent WhatsApp not queued: %', sqlerrm; return false;
end $$;
revoke all on function public.dlv_agent_tell(text, bigint[], int, text) from public, anon, authenticated;

-- the pharmacy group's "new cases" message knows its cases (20261230090000 + doc): the case shows it, and a failed one is seen
create or replace function public.dlv_batch_log_group() returns trigger language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; t text;
begin
  if new.kind <> 'send' then return null; end if;
  select p.* into pv from dlv_batch b join dlv_provider p on p.id = b.provider_id where b.id = new.batch_id;
  if pv.id is null or not pv.active or pv.wa_group is null then return null; end if;
  t := left(public.dlv_group_text(new.id), 3900);
  if t is null then return null; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
  values ('pgroup', 'dlv_group_new', 'dlvg:send:' || new.id, pv.wa_group, coalesce(pv.wa_group_name, pv.name), t, jsonb_build_object('cases', to_jsonb(new.cases)), coalesce(new.by_name, 'team') || ' (send to pharmacy)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'pharmacy group message not queued for send %: %', new.id, sqlerrm;   -- never stops the send
  return null;
end $$;

-- ---- 4. the summary itself ----
create or replace function public.dlv_ar_count(n bigint) returns text language sql immutable as $$
  select case when n = 0 then 'مفيش حالة محتاجة منك خطوة دلوقتي' when n = 1 then 'حالة واحدة محتاجة منك خطوة' when n = 2 then 'حالتين محتاجين منك خطوة' when n <= 10 then n || ' حالات محتاجة منك خطوة' else n || ' حالة محتاجة منك خطوة' end
$$;
-- p_counts: {"agreed": 5, …} · p_test: only the test card's cases (they go to the test number); false = all the others
create or replace function public.dlv_digest_text(p_agent text, p_counts jsonb, p_label text, p_test boolean, p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with k(o, key, ar) as (values (1, 'agreed', 'وافق'), (2, 'not_needed', 'مش محتاج'), (3, 'pulled', 'موافقة اتسحبت'), (4, 'ready', 'جاهز'), (5, 'dispensed', 'اتصرف'), (6, 'delivered', 'اتسلم'), (7, 'rated', 'قيّم الخدمة'), (8, 'assigned', 'حالة جديدة ليك'), (9, 'members', 'عميل جديد ليك'), (10, 'problem', 'مشكلة')),
  nd as (select r.*, nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), '') as first, row_number() over (order by c.urgent desc, r.rank, r.case_id) as i from dlv_need_rows(p_agent, p_now) r join dlv_case c on c.id = r.case_id where dlv_test_card(r.member) = p_test)
  select '🚚 ملخص ' || p_label || ' – Chronic delivery'
    || coalesce(E'\n' || (select string_agg(k.ar || ': ' || (p_counts->>k.key), ' · ' order by k.o) from k where coalesce((p_counts->>k.key)::int, 0) > 0), '')
    || E'\n\n' || dlv_ar_count((select count(*) from nd)) || case when exists (select 1 from nd) then ':' else '.' end
    || coalesce((select string_agg(E'\n• #' || nd.case_id || coalesce(' ' || nd.first, '') || ' – ' || nd.ar, '' order by nd.i) from nd where nd.i <= 12), '')
    || case when (select count(*) from nd) > 12 then E'\n+ ' || ((select count(*) from nd) - 12) || ' كمان في القايمة' else '' end
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need&mine=1'
$$;

create or replace function public.dlv_digest_run(p_now timestamptz default now()) returns int language plpgsql security definer set search_path = public as $$
declare cfg jsonb := dlv_digest_cfg(); wa jsonb; g record; pf dlv_note_pref; pid uuid; due timestamptz; ids bigint[]; old bigint[]; cnt jsonb; r text; did bigint; n int := 0; cs jsonb; mob text; wa_on boolean; chat text; again int; f int := (cfg->>'from')::int; t int := (cfg->>'to')::int;
begin
  if not pg_try_advisory_xact_lock(hashtext('dlv_digest_run')) then return 0; end if;
  -- the case was stopped meanwhile: its line drops out
  update wa_outbox w set status = 'cancelled', error = 'the case was removed or cancelled' where w.status = 'digest' and w.ref ~ '^dlv:\d+:' and not exists (select 1 from dlv_case c where c.id = substring(w.ref from '^dlv:(\d+)')::bigint and c.removed_at is null and c.stage <> 'cancelled');
  -- given to another agent meanwhile: not "a new case for you" any more
  update wa_outbox w set status = 'cancelled', error = 'the case moved to another agent' where w.status = 'digest' and w.doc->>'what' = 'assigned' and coalesce(jsonb_array_length(w.doc->'cases'), 0) > 0
     and not exists (select 1 from dlv_case c where w.doc->'cases' @> to_jsonb(c.id) and c.removed_at is null and c.agent = w.doc->>'agent');
  -- a morning summary that did not leave in its time (the PC was off): it is in the app
  update wa_outbox set status = 'cancelled', error = 'its time passed – it is in the app' where purpose = 'dlv_summary' and status = 'queued' and doc->>'until' <= to_char(p_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return 0; end if;   -- WhatsApp is off: the lines wait
  -- the waiting lines, and a summary of an earlier time that did not leave yet (it is written again as things are now)
  for g in select w.doc->>'agent' as agent, coalesce((w.doc->>'test')::boolean, false) as test, min(w.chat_name) as chat_name, max(w.chat_id) as chat_id, min(w.created_at) as first
             from wa_outbox w where w.status = 'digest' or (w.purpose = 'dlv_digest' and w.status = 'queued') group by 1, 2 loop
    begin
      pid := null; mob := null; wa_on := null;
      select p.id into pid from profiles p where p.name = g.agent and p.active limit 1;
      pf := null; select * into pf from dlv_note_pref where profile_id = pid;
      if dlv_digest_slots(coalesce(pf.every, 'hour'), f, t, pf.quiet_from, pf.quiet_to) is null then pf.quiet_from := null; pf.quiet_to := null; end if;   -- the hours changed and leave no time: the lines still go
      due := dlv_digest_due(p_now, coalesce(pf.every, 'hour'), f, t, pf.quiet_from, pf.quiet_to);
      if due is null or g.first >= due then continue; end if;
      -- the agent's number as it is now, not when the line was made; the test card's lines stay on the test number
      chat := g.chat_id;
      if not g.test then
        select a.mobile, a.on_wa into mob, wa_on from dlv_agent_phone a where a.profile_id = pid;
        if mob is null or wa_on is not true then
          update wa_outbox set status = 'cancelled', error = case when mob is null then 'not sent: the agent has no WhatsApp number now' else 'not sent: updates are switched off for this agent' end
           where doc->>'agent' is not distinct from g.agent and not coalesce((doc->>'test')::boolean, false) and (status = 'digest' or (purpose = 'dlv_digest' and status = 'queued'));
          if mob is null then insert into dlv_notice (audience, agent, kind, level, title, body, once_key) values ('team', case when pid is not null then g.agent end, 'msg_failed', 'warn', '✉ A summary was not sent – no WhatsApp number',
            coalesce(g.agent, '?') || ': look at the cases in the app; a Supervisor adds the number in Admin › Pharmacy portal', 'dlvd:nonum:' || md5(coalesce(g.agent, '')) || ':' || to_char(p_now at time zone 'Africa/Cairo', 'YYYYMMDD')) on conflict (once_key) do nothing; end if;
          continue;
        end if;
        chat := '20' || substr(mob, 2) || '@c.us';
      end if;
      r := 'dlvd:' || coalesce(pid::text, md5(coalesce(g.agent, ''))) || case when g.test then ':test:' else ':' end || to_char(due at time zone 'Africa/Cairo', 'YYYYMMDDHH24');
      if exists (select 1 from wa_outbox where ref = r) then continue; end if;
      -- an earlier summary that did not leave yet (the PC was off): this one takes its place
      with o as (update wa_outbox set status = 'cancelled', error = 'replaced by a newer summary' where purpose = 'dlv_digest' and status = 'queued' and doc->>'agent' is not distinct from g.agent and coalesce((doc->>'test')::boolean, false) = g.test returning id, resent) select array_agg(id), max(resent) into old, again from o;
      select array_agg(id) into ids from (select id from wa_outbox where doc->>'agent' is not distinct from g.agent and coalesce((doc->>'test')::boolean, false) = g.test and (status = 'digest' or digest_id = any (old)) for update) x;
      select coalesce(jsonb_object_agg(what, k), '{}'::jsonb) into cnt from (select w.doc->>'what' as what, count(distinct c) as k from wa_outbox w, jsonb_array_elements(coalesce(w.doc->'cases', '[]'::jsonb)) c where w.id = any (ids)
        and not (w.doc->>'what' = 'assigned' and exists (select 1 from dlv_case d where to_jsonb(d.id) = c and d.agent is distinct from g.agent)) group by 1) x;
      cnt := cnt || (select jsonb_build_object('members', coalesce(sum((w.doc->>'members')::int), 0)) from wa_outbox w where w.id = any (ids) and w.doc->>'what' = 'assigned' and coalesce(jsonb_array_length(w.doc->'cases'), 0) = 0);
      cnt := cnt || (select jsonb_build_object('problem', count(distinct w.doc->'cases')) from wa_outbox w where w.purpose = 'dlv_agent_now' and w.doc->>'agent' is not distinct from g.agent and coalesce((w.doc->>'test')::boolean, false) = g.test
                      and w.doc->>'what' in ('item_missing', 'delivery_failed', 'rated', 'complaint') and w.created_at >= g.first and w.created_at > p_now - interval '24 hours');
      select coalesce(jsonb_agg(distinct c), '[]'::jsonb) into cs from wa_outbox w, jsonb_array_elements(coalesce(w.doc->'cases', '[]'::jsonb)) c where w.id = any (ids);
      did := null;
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, resent, text, doc, created_by_name, auto)
      values ('team', 'dlv_digest', r, chat, g.chat_name, coalesce(again, 0), left(dlv_digest_text(g.agent, cnt, to_char(due at time zone 'Africa/Cairo', 'HH24:MI'), g.test, p_now), 3900),
              jsonb_build_object('agent', g.agent, 'test', g.test, 'lines', array_length(ids, 1), 'cases', cs, 'until', dlv_digest_until(p_now, f, t, pf.quiet_from, pf.quiet_to)), 'delivery (summary)', true) on conflict do nothing returning id into did;
      if did is null then raise exception 'summary not made'; end if;
      update wa_outbox set status = 'cancelled', error = 'joined into message #' || did || ' (summary)', digest_id = did where id = any (ids);
      n := n + 1;
    exception when others then raise warning 'summary for % not made: %', g.agent, sqlerrm;   -- its lines wait for the next time; the others go on
      begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ An agent’s summary could not be made', sqlerrm, 'err:digest:' || md5(coalesce(g.agent, '')) || ':' || to_char(p_now, 'YYYYMMDD')); exception when others then null; end;
    end;
  end loop;
  return n;
end $$;

-- ---- 5. new urgent notices: late cases, a member with a problem ----
create or replace function public.dlv_sla_watch(p_now timestamptz default now()) returns int language plpgsql security definer set search_path = public as $$
declare cfg jsonb := dlv_digest_cfg(); cai timestamp := p_now at time zone 'Africa/Cairo'; x record; c dlv_case; n int := 0; late jsonb := '{}'::jsonb; ag text; ids bigint[]; mob text; sw jsonb; wa jsonb;
begin
  if cfg->>'mode' = 'off' or not (cfg->>'sla')::boolean or extract(hour from cai)::int not between (cfg->>'from')::int and (cfg->>'to')::int then return 0; end if;
  for x in select q.* from (select r.case_id, r.agent, r.member, r.code, k.slot_date, k.stage_at, 'sla:' || r.code || ':' || r.case_id || ':' || case r.code when 'day' then to_char(k.slot_date, 'YYYYMMDD') else extract(epoch from k.stage_at)::bigint::text end as once from (
             select d.id as case_id, d.agent, d.member, 'day' as code from dlv_case d where d.removed_at is null and d.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and d.slot_date < cai::date and d.slot_date >= cai::date - 14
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

-- the member wrote on WhatsApp about a problem (22x finds the words; the text itself stays on the ticket)
create or replace function public.wa_inbox_problem() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD');
begin
  if not coalesce(new.problem, false) or new.case_id is null then return null; end if;
  select * into c from dlv_case where id = new.case_id;
  if c.id is null or c.removed_at is not null or not dlv_digest_on(c.member) then return null; end if;
  if dlv_notify('team', c.id, null, 'complaint', 'bad', '💬 The member wrote about a problem', 'Answer on ticket ' || coalesce(new.ticket, '?'), 'complaint:' || c.id || ':' || d) then
    perform dlv_agent_send(c, '💬 The member wrote about a problem – answer on ticket ' || coalesce(new.ticket, '?'), 'dlv:' || c.id || ':complaint:' || d, null);
  end if;
  return null;
exception when others then raise warning 'problem notice not made: %', sqlerrm; return null;   -- never blocks the member's message
end $$;
drop trigger if exists wa_inbox_problem on public.wa_inbox;
create trigger wa_inbox_problem after insert or update of problem, case_id on public.wa_inbox for each row execute function public.wa_inbox_problem();

-- ---- 6. the morning summary for the supervisors ----
create or replace function public.dlv_summary_text(p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with t as (select (p_now at time zone 'Africa/Cairo')::date as today),
  o as (select * from dlv_case where removed_at is null and stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and created_at > p_now - interval '90 days'),
  ev as (select e.to_stage as st, count(distinct e.case_id) as n from dlv_event e, t where e.to_stage in ('delivered', 'agreed') and e.from_stage is distinct from e.to_stage and (e.at at time zone 'Africa/Cairo')::date = t.today - 1 group by 1),
  nd as (select * from dlv_need_rows(null, p_now)),
  c as (select (select count(*) from o) as open, (select count(*) from o where agent is null) as nobody, (select coalesce(sum(n), 0) from ev where st = 'delivered') as deliv, (select coalesce(sum(n), 0) from ev where st = 'agreed') as agreed,
          (select count(*) from wa_outbox w where w.status = 'failed' and w.ref like 'dlv%' and w.created_at > p_now - interval '24 hours') as failed)
  select '📋 ملخص الصبح ' || to_char(t.today, 'DD/MM') || ' – Chronic delivery' || E'\nمفتوح: ' || c.open || ' · وافق امبارح: ' || c.agreed || ' · اتسلم امبارح: ' || c.deliv
    || coalesce(E'\n\nمحتاج متابعة:' || nullif(concat(
         (select E'\n• صنف ناقص أو توصيل فشل: ' || count(*) from nd where rank in (1, 2) having count(*) > 0), (select E'\n• موافقات محتاجة مراجعة: ' || count(*) from nd where rank = 3 having count(*) > 0),
         (select E'\n• عدّى ميعادها: ' || count(*) from nd where rank = 4 having count(*) > 0), (select E'\n• عند الصيدلية أكتر من يومين: ' || count(*) from nd where rank = 5 having count(*) > 0),
         case when c.failed > 0 then E'\n• رسايل ما وصلتش (24 ساعة): ' || c.failed end, case when c.nobody > 0 then E'\n• حالات من غير موظف: ' || c.nobody end), ''), E'\n\nمفيش مشاكل مفتوحة.')
    || coalesce(E'\n\nالموظفين:' || (select string_agg(E'\n• ' || a.agent || ' – مفتوح ' || a.n || '، محتاج خطوة ' || a.k, '' order by a.k desc, a.agent) from (select o.agent, count(*) as n, (select count(*) from nd where nd.agent = o.agent) as k from o where o.agent is not null group by o.agent order by 3 desc, 1 limit 15) a), '')
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need'
  from t, c
$$;
create or replace function public.dlv_summary_run(p_now timestamptz default now()) returns int language plpgsql security definer set search_path = public as $$
declare cfg jsonb := dlv_digest_cfg(); cai timestamp := p_now at time zone 'Africa/Cairo'; h int := extract(hour from cai)::int; x record; t text; n int := 0; k text; sw jsonb; wa jsonb; ok_wa boolean; got_n int;
begin
  if cfg->>'mode' <> 'on' or not (cfg->>'summary')::boolean or h < (cfg->>'summaryAt')::int or h > (cfg->>'summaryAt')::int + 2 then return 0; end if;
  if not exists (select 1 from dlv_case where removed_at is null and stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and created_at > p_now - interval '90 days') then return 0; end if;
  select e.d->'value' into sw from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1;
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  ok_wa := coalesce((sw->>'on')::boolean, true) and coalesce((wa->>'on')::boolean, false);
  for x in select p.id, p.name, a.mobile, coalesce(f.summary, true) as wants from profiles p left join dlv_agent_phone a on a.profile_id = p.id and a.on_wa left join dlv_note_pref f on f.profile_id = p.id where p.active and p.role in ('admin', 'supervisor') and p.name is not null
             and not exists (select 1 from dlv_notice d where d.once_key = 'summary:' || to_char(cai, 'YYYYMMDD') || ':' || p.id) loop   -- once a day; nobody left = nothing is counted again
    t := coalesce(t, left(dlv_summary_text(p_now), 3900)); k := 'summary:' || to_char(cai, 'YYYYMMDD') || ':' || x.id;
    insert into dlv_notice (audience, agent, kind, level, title, body, once_key) values ('team', x.name, 'summary', 'ok', '📋 Morning summary', left(t, 2000), k) on conflict (once_key) do nothing;
    if ok_wa and x.wants and x.mobile is not null then
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto) values ('team', 'dlv_summary', 'dlvm:' || x.id || ':' || to_char(cai, 'YYYYMMDD'), '20' || substr(x.mobile, 2) || '@c.us', 'agent ' || x.name, t, jsonb_build_object('agent', x.name, 'what', 'summary', 'until', dlv_digest_until(p_now, (cfg->>'summaryAt')::int, (cfg->>'summaryAt')::int + 2, null, null)), 'delivery (morning summary)', true) on conflict do nothing;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---- 7. a failed message that belongs to several cases: once more, then the team is told ----
-- Off: nothing new for the pharmacy groups and the "assigned" messages (only what the summary itself made). Test: a list with the test card's cases only.
-- A pharmacy's list is sent again only when every case on it is still at that pharmacy; the server looks once more before it leaves.
create or replace function public.dlv_watch_shared() returns int language plpgsql security definer set search_path = public as $$
declare x record; n int := 0; md text := dlv_digest_cfg()->>'mode'; tot int; here int; ok boolean;
begin
  -- the PC took a summary and never answered, and its hours are over: nobody takes it again – it may have been sent, so it is told and not repeated
  update wa_outbox set status = 'failed', error = 'no answer from the PC – it may have been sent: check the chat' where purpose in ('dlv_digest', 'dlv_summary') and status = 'sending'
     and taken_at < now() - interval '10 minutes' and doc->>'until' <= to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  for x in select w.* from wa_outbox w where (w.status = 'failed' or (w.status = 'cancelled' and w.ref ~ '^dlv[dl]:' and w.error like 'not sent:%' and w.error !~ 'switched off')
               or (w.status = 'cancelled' and w.ref like 'dlvg:%' and w.resent = 1 and w.error like 'not sent: the list changed%')) and w.ref ~ '^dlv[gadlm]:' and w.created_at > now() - interval '24 hours' and coalesce(w.taken_at, w.created_at) < now() - interval '10 minutes'
             and not exists (select 1 from dlv_notice d where d.once_key = 'wa:' || w.id)
             and (w.ref ~ '^dlv[dlm]:' or md = 'on' or (md = 'test' and w.ref like 'dlvg:%' and jsonb_array_length(coalesce(w.doc->'cases', '[]'::jsonb)) > 0
                  and not exists (select 1 from jsonb_array_elements_text(w.doc->'cases') v left join dlv_case c on c.id = v::bigint where not coalesce(dlv_test_card(c.member), false)))) order by w.id limit 50 loop
    ok := x.status = 'failed';
    if x.ref like 'dlvg:%' then
      tot := jsonb_array_length(coalesce(x.doc->'cases', '[]'::jsonb));   -- 0 = made before this release: never again by itself, only told
      select count(*) into here from dlv_case c join dlv_provider p on p.id = c.pharmacy_id and p.active and p.wa_group = x.chat_id
       where x.doc->'cases' @> to_jsonb(c.id) and c.removed_at is null and c.stage in ('at_provider', 'received', 'preparing', 'item_missing', 'ready');
      if tot > 0 and here = 0 then continue; end if;   -- none of them is there any more: nothing to tell
      ok := ok and tot > 0 and here = tot;
    end if;
    if ok and x.resent = 0 and coalesce(x.error, '') !~* '^(not sent|no answer from the PC|not a|group no longer)' then
      update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by itself: ' || left(coalesce(x.error, ''), 150) where id = x.id and status = 'failed'; n := n + 1;
    else
      insert into dlv_notice (audience, agent, kind, level, title, body, once_key) values ('team', case when x.ref not like 'dlvg:%' then x.doc->>'agent' end, 'msg_failed', 'warn',
        case when x.ref like 'dlvg:%' then '✉ The pharmacy group did not get its new cases' else '✉ A WhatsApp to you was not delivered' end,
        left(coalesce(x.chat_name, '') || ': ' || left(coalesce(x.error, '?'), 200) || case when x.ref like 'dlvg:%' then ' – the pharmacy sees them on the portal; please tell them' else ' – look at your cases in the app' end, 1000), 'wa:' || x.id) on conflict (once_key) do nothing;
    end if;
  end loop;
  return n;
end $$;

-- ---- 8. every 2 minutes; one part that fails never stops the others ----
create or replace function public.dlv_digest_tick() returns jsonb language plpgsql security definer set search_path = public as $$
declare a int := 0; b int := 0; c int := 0; d int := 0; k text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD');
begin
  begin a := dlv_watch_shared(); exception when others then raise warning 'shared messages: %', sqlerrm; begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The check of failed WhatsApps did not run', sqlerrm, 'err:shared:' || k); exception when others then null; end; end;
  begin b := dlv_sla_watch(); exception when others then raise warning 'late cases: %', sqlerrm; begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The check of late cases did not run', sqlerrm, 'err:sla:' || k); exception when others then null; end; end;
  begin c := dlv_digest_run(); exception when others then raise warning 'summaries: %', sqlerrm; begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The agents’ summaries did not run', sqlerrm, 'err:digest:' || k); exception when others then null; end; end;
  begin d := dlv_summary_run(); exception when others then raise warning 'morning summary: %', sqlerrm; begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The morning summary did not run', sqlerrm, 'err:summary:' || k); exception when others then null; end; end;
  return jsonb_build_object('resent', a, 'late', b, 'summaries', c, 'morning', d);
end $$;

-- what my summary (and, for a manager, the morning summary) would say now – nothing is sent
create or replace function public.dlv_digest_preview() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare me profiles; cnt jsonb;
begin
  select * into me from profiles where id = auth.uid() and active;
  if me.id is null then raise exception 'Team members only'; end if;
  select coalesce(jsonb_object_agg(what, k), '{}'::jsonb) into cnt from (select w.doc->>'what' as what, count(distinct c) as k from wa_outbox w, jsonb_array_elements(coalesce(w.doc->'cases', '[]'::jsonb)) c where w.status = 'digest' and w.doc->>'agent' = me.name group by 1) x;
  return jsonb_build_object('mine', dlv_digest_text(me.name, cnt, to_char(now() at time zone 'Africa/Cairo', 'HH24:MI'), false), 'morning', case when dlv_is_manager() then dlv_summary_text() end, 'cfg', dlv_digest_cfg());
end $$;

revoke all on function public.dlv_digest_cfg(), public.dlv_digest_on(text), public.dlv_need_rows(text, timestamptz), public.dlv_digest_text(text, jsonb, text, boolean, timestamptz), public.dlv_digest_run(timestamptz), public.dlv_sla_watch(timestamptz),
  public.dlv_summary_text(timestamptz), public.dlv_summary_run(timestamptz), public.dlv_watch_shared(), public.dlv_digest_tick(), public.wa_agent_route(), public.wa_inbox_problem(), public.dlv_notice_urgent() from public, anon, authenticated;
grant execute on function public.dlv_digest_cfg(), public.dlv_digest_tick() to service_role;
revoke all on function public.dlv_needs(), public.dlv_digest_preview(), public.dlv_note_pref_save(uuid, text, int, int, boolean) from public, anon;
grant execute on function public.dlv_needs(), public.dlv_digest_preview(), public.dlv_note_pref_save(uuid, text, int, int, boolean) to authenticated;

do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('dlv_digest') where exists (select 1 from cron.job where jobname = 'dlv_digest');
    perform cron.schedule('dlv_digest', '1-59/2 * * * *', 'select public.dlv_digest_tick();');
  end if;
end $do$;
notify pgrst, 'reload schema';
