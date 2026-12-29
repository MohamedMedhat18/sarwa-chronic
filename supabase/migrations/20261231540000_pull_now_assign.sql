-- 29b (29 Dec 2026): "Pull now" on the i-CARE approval, "Assign to agent" for many members, the agent filter.
-- 1. icare_pull_now(pull): a waiting withdrawal starts at once. It is the SAME row as the planned one, so there is never a second withdrawal: the planned
--    time is simply moved to now. Refused before the dispense day, while it runs, after it is done, when the Chronic PC or i-CARE is not there.
--    Who: Supervisor / Senior / Admin, and the agents an Admin ticks (setting icarePull.nowAgents). Who and when is in the case history.
--    icare_pull_take: such a row goes first, and is not kept for 09:00 (a person is there). Every other rule and check stays.
-- 2. member_assign_many: members to one or more agents in one go. Only active agents with a WhatsApp number; a member who has another agent is
--    moved only when the person said so; ONE message per agent. member_assign itself is not changed.
-- 3. chronic_match: filter by the member's agent.
-- No data is changed by this file. Undo: re-run icare_pull_take from 20261231500000, chronic_match from 20261231490000, dlv_agent_tell from
--   20261231440000; drop function icare_pull_now(bigint), member_assign_many(jsonb, boolean), icare_pc_problem().
begin;

alter table public.icare_pull add column if not exists now_at timestamptz;
alter table public.icare_pull add column if not exists now_by text;

-- why the Chronic PC cannot withdraw at this moment (null = it can): the same 20 minutes as the health line of the app
create or replace function public.icare_pc_problem() returns text language sql stable security definer set search_path = public as $$
  select case when h.v->>'at' is null then 'the Chronic PC has never reported'
              when (h.v->>'at')::timestamptz < now() - interval '20 minutes' then 'the Chronic PC is offline since ' || to_char((h.v->>'at')::timestamptz at time zone 'Africa/Cairo', 'DD/MM HH24:MI')
              when h.v->>'state' = 'otp_needed' then 'i-CARE asks for a verification code first'
              when h.v->>'state' <> 'ok' then 'i-CARE is not open on the Chronic PC (' || replace(h.v->>'state', '_', ' ') || ')' end
    from (select (select value from portal_state where key = 'icare_health') v) h
$$;
revoke all on function public.icare_pc_problem() from public, anon, authenticated;

create or replace function public.icare_pull_now(p_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; me text; cfg jsonb := icare_pull_cfg(); why text; pday date; today date := (now() at time zone 'Africa/Cairo')::date; done_today int;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  if not public.is_psp_mgr() and not coalesce(jsonb_typeof(cfg->'nowAgents') = 'array' and cfg->'nowAgents' ? me, false) then raise exception 'Only a Supervisor / Senior / Admin, or an agent an Admin allowed, may pull now'; end if;
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;   -- the case first, then the pull (one order everywhere)
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if r.status in ('preparing', 'waiting', 'approved', 'cancel') then raise exception 'It is running already – look at the card'; end if;
  if r.status <> 'queued' then raise exception 'This withdrawal is closed already (%)', r.status; end if;
  if coalesce((cfg->>'on')::boolean, false) is not true then raise exception 'The approval pull is switched off (Admin › Pharmacy portal)'; end if;
  if not r.dry and coalesce((cfg->>'dry')::boolean, true) then raise exception 'Dry run is on – a real withdrawal cannot start'; end if;
  if not dlv_pull_alive(c) then raise exception 'Not at this stage (%)', case when c.removed_at is not null then 'removed' else c.stage end; end if;
  pday := greatest(r.plan_day, dlv_dispense_day(c));   -- the day may have been moved after a first try
  if pday > today then raise exception 'Available from % 00:01', to_char(pday, 'DD/MM'); end if;
  why := icare_pc_problem(); if why is not null then raise exception 'Not now: %', why; end if;
  select count(*) into done_today from icare_pull where status = 'done' and done_at >= today::timestamp at time zone 'Africa/Cairo';
  if done_today >= greatest(1, least(500, coalesce((cfg->>'cap')::int, 150))) then raise exception 'The daily limit of withdrawals is reached'; end if;
  if r.now_at > now() - interval '10 minutes' and r.due_at <= now() then return jsonb_build_object('ok', true, 'already', true); end if;   -- pressed twice
  update icare_pull set due_at = now(), now_at = now(), now_by = me where id = r.id;
  perform dlv_pull_event(r.case_id, 'Pull now – pressed by ' || coalesce(me, '?') || case when r.due_at > now() + interval '1 minute' then ' (it was planned for ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ')' else '' end);
  return jsonb_build_object('ok', true, 'busy', exists (select 1 from icare_pull where status in ('preparing', 'waiting', 'approved', 'cancel')));
end $$;
revoke all on function public.icare_pull_now(bigint) from public, anon;
grant execute on function public.icare_pull_now(bigint) to authenticated;

create or replace function public.icare_pull_take(p_pc text, p_v int) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); is_dry boolean := coalesce((cfg->>'dry')::boolean, true) is not false; x record; r icare_pull; c dlv_case; pv dlv_provider; its jsonb; md text; since date; done_today int; w_no text;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return jsonb_build_object('ok', true, 'off', true, 'job', null); end if;
  perform icare_pull_timeouts();
  select count(*) into done_today from icare_pull where status = 'done' and done_at >= ((now() at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo';
  if done_today >= greatest(1, least(500, coalesce((cfg->>'cap')::int, 150))) then return jsonb_build_object('ok', true, 'capped', true, 'job', null); end if;
  if exists (select 1 from icare_pull where status in ('preparing', 'waiting', 'approved', 'cancel')) then return jsonb_build_object('ok', true, 'busy', true, 'job', null); end if;   -- one at a time
  for x in select id, case_id from icare_pull where status = 'queued' and due_at <= now() and (dry or not is_dry) order by dry, (now_at is not null and now_at > now() - interval '2 hours') desc, due_at, id limit 10 loop   -- (29b) “Pull now” first
    select * into c from dlv_case where id = x.case_id for update;
    select * into r from icare_pull where id = x.id for update;
    if r.status <> 'queued' then continue; end if;
    if not dlv_pull_alive(c) then
      update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end, done_at = now() where id = r.id; continue; end if;
    select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
    if pv.id is null then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case has no pharmacy', done_at = now() where id = r.id; continue; end if;
    if coalesce(pv.icare_code, '') = '' then update icare_pull set status = 'failed', code = 'no_code', error = pv.name || ' has no i-CARE code (Admin › Pharmacy portal)', done_at = now() where id = r.id; continue; end if;
    its := icare_pull_left(c, r.dry);
    if r.rest then select coalesce(jsonb_agg(i), '[]'::jsonb) into its from jsonb_array_elements(its) i where exists (select 1 from jsonb_array_elements(r.items) o where o->>'n' = i->>'n'); end if;
    -- (28k) an agreed medicine whose approval has ended is not withdrawn: the others are, and it is told as not withdrawn at the end.
    -- When nothing else is left, the withdrawal stops for a person: the agent and the pharmacy are told and the daily reminder keeps it
    if not r.dry then
      declare et text := dlv_ended_text(c, its); was jsonb := its;
      begin
        if et is not null then
          select coalesce(jsonb_agg(i order by k), '[]'::jsonb) into its from jsonb_array_elements(its) with ordinality t(i, k) where not exists (select 1 from jsonb_array_elements(dlv_ended_items(c)) ei where ei->>'n' = i->>'n');
          perform dlv_pull_event(r.case_id, 'not withdrawn: ' || et);
          if jsonb_array_length(its) = 0 then
            update icare_pull set status = 'failed', code = 'renewal', items = was, error = left(et || ' – renew the approval, then withdraw it from the case', 1200), done_at = now() where id = r.id; continue;
          end if;
        end if;
      end;
    end if;
    if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = r.id; continue; end if;
    -- (28 Dec 2026) automatic only when nothing about this member or pharmacy needs a person; otherwise the reason is kept and an agent checks (09:00–20:00)
    md := 'assisted'; w_no := null;
    if not r.dry and coalesce((cfg->>'auto')::boolean, false) and icare_pull_pilot_done() >= 20 then
      w_no := case when coalesce(p_v, 0) < 29 then 'the program on the Chronic PC is an old one' else icare_pull_auto_stop(c.member, pv, cfg) end;
      if w_no is null then md := 'auto'; end if;
    end if;
    -- (22p) the agent presses ✓ (pilot / assisted): only from 09:00 to 20:00 Cairo, when someone is there; at night it waits for 09:00
    if md = 'assisted' and not r.dry and not icare_pull_open_hours(now()) and not coalesce(r.now_at > now() - interval '2 hours', false) then   -- (29b) a person pressed “Pull now”: someone is there
      update icare_pull set due_at = icare_pull_next_open(now()), auto_no = w_no where id = r.id;
      perform dlv_pull_event(r.case_id, 'waits for ' || to_char(icare_pull_next_open(now()) at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ' – the agent presses ✓ (09:00–20:00)' || coalesce(' · not automatic: ' || w_no, ''));
      continue;
    end if;
    -- an approval since the day we prepared the case counts (they may dispense by themselves days before their day), at most 15 days back
    since := coalesce(c.cycle_start, c.cycle); since := greatest(since - 15, least(since, (c.created_at at time zone 'Africa/Cairo')::date));
    update icare_pull set status = 'preparing', taken_at = now(), tries = tries + 1, pc = left(p_pc, 40), mode = md, auto_no = w_no, prov_name = null, items = its, others = icare_pull_others(c), pharmacy_id = pv.id, icare_code = pv.icare_code, code = null, error = null where id = r.id returning * into r;
    perform dlv_pull_event(r.case_id, 'the PC started (try ' || (jsonb_array_length(r.hist) + 1) || ')' || case when r.dry then ' – dry run' when md = 'auto' then ' – automatic' else ' – the agent checks' || coalesce(' (not automatic: ' || w_no || ')', '') end);
    return jsonb_build_object('ok', true, 'job', jsonb_build_object('id', r.id, 'member', r.member, 'code', r.icare_code, 'items', r.items, 'others', r.others, 'mtype', r.mtype, 'dry', r.dry, 'auto', md = 'auto', 'since', since, 'waitMin', 10));
  end loop;
  return jsonb_build_object('ok', true, 'job', null);
end $$;
revoke all on function public.icare_pull_take(text, int) from public, anon, authenticated;
grant execute on function public.icare_pull_take(text, int) to service_role;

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
      || 'Open: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=' || case when coalesce(p_members, 0) > 0 then 'all&own=1' else 'agents' end;   -- (29b) their members
    r := 'dlva:' || gen_random_uuid();
  end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
  values ('team', 'dlv_agent', r, '20' || substr(mob, 2) || '@c.us', 'agent ' || p_agent, t, jsonb_build_object('agent', p_agent, 'cases', to_jsonb(coalesce(p_ids, '{}'::bigint[])), 'members', coalesce(p_members, 0)), 'delivery (agent copy)', true) on conflict do nothing;
  get diagnostics got = row_count; return got > 0;
exception when others then
  raise warning 'agent WhatsApp not queued: %', sqlerrm; return false;
end $$;
revoke all on function public.dlv_agent_tell(text, bigint[], int, text) from public, anon, authenticated;

-- p_plan: { "agent name": ["card", …], … }; p_move: also the members who have another agent now
create or replace function public.member_assign_many(p_plan jsonb, p_move boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ag text; ms text[]; ids bigint[]; nm text; r jsonb; k int; kept int := 0; n int; told boolean; out_a jsonb := '{}'; total int;
begin
  if auth.uid() is null or not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin assigns members'; end if;
  if jsonb_typeof(p_plan) is distinct from 'object' then raise exception 'Choose the agents'; end if;
  if exists (select 1 from jsonb_each(p_plan) where jsonb_typeof(value) <> 'array') then raise exception 'Choose the members'; end if;
  select count(*), count(distinct btrim(x)) into total, n from jsonb_each(p_plan) e, jsonb_array_elements_text(e.value) x;
  if total = 0 or total > 3000 then raise exception 'Choose 1 to 3,000 members'; end if;
  if total <> n then raise exception 'A member is there twice'; end if;
  select name into nm from profiles where id = auth.uid();
  for ag in select key from jsonb_each(p_plan) order by key loop
    if not exists (select 1 from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = ag and p.active and a.mobile ~ '^01[0125][0-9]{8}$') then raise exception '% is not an active agent with a mobile number', ag; end if;
  end loop;
  for ag in select key from jsonb_each(p_plan) order by key loop
    select array_agg(btrim(x)) into ms from jsonb_array_elements_text(p_plan->ag) x where btrim(x) <> '';
    if not coalesce(p_move, false) then   -- another agent has the member, or an open case of the member, by now: left as it is
      n := array_length(ms, 1);
      select array_agg(x) into ms from unnest(ms) x where not exists (select 1 from member_owner o where o.member = x and o.agent <> ag)
        and not exists (select 1 from dlv_case d where d.member = x and d.removed_at is null and d.agent <> ag and d.stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed'));
      kept := kept + n - coalesce(array_length(ms, 1), 0);
    end if;
    if ms is null then out_a := out_a || jsonb_build_object(ag, jsonb_build_object('members', 0, 'cases', 0, 'told', false)); continue; end if;
    select array_agg(id order by id) into ids from dlv_case where member = any (ms) and removed_at is null and agent is distinct from ag and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed');
    n := 0; k := 1;
    while k <= array_length(ms, 1) loop r := member_assign(ms[k:k + 499], ag, true); n := n + (r->>'members')::int; k := k + 500; end loop;
    told := case when n > 0 then dlv_agent_tell(ag, ids, n, nm) else false end;   -- one message, not one per member
    out_a := out_a || jsonb_build_object(ag, jsonb_build_object('members', n, 'cases', coalesce(array_length(ids, 1), 0), 'told', told));
  end loop;
  return jsonb_build_object('agents', out_a, 'kept', kept);
end $$;
revoke all on function public.member_assign_many(jsonb, boolean) from public, anon;
grant execute on function public.member_assign_many(jsonb, boolean) to authenticated;

create or replace function public.chronic_match(f jsonb, p_cycle date) returns setof public.chronic_member
language sql stable security invoker set search_path = public as $$
  select m.* from chronic_member m left join public.chronic_cycle_days() cd on cd.contract = m.contract
  where m.risk_carrier = any((select public.dlv_carriers())::text[])
    and (coalesce(f->>'ended', '') = 'show' or m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, cd.day) - 1)
    and (coalesce(f->>'carrier', '') = '' or m.risk_carrier = f->>'carrier')
    and (coalesce(f->>'holder', '') = '' or m.policy_holder = f->>'holder')
    and (coalesce(f->>'contract', '') = '' or m.contract = f->>'contract')
    and (coalesce(btrim(f->>'provider'), '') = '' or m.provider ilike '%' || public.like_esc(btrim(f->>'provider')) || '%')
    and (coalesce(btrim(f->>'q'), '') = ''
         or m.member = regexp_replace(f->>'q', '\D', '', 'g') or m.contract = regexp_replace(f->>'q', '\D', '', 'g') or m.principal_id = btrim(f->>'q')
         or m.member_name ilike '%' || public.like_esc(btrim(f->>'q')) || '%' or m.policy_holder ilike '%' || public.like_esc(btrim(f->>'q')) || '%')
    and (coalesce(f->>'mobile', '') = '' or m.has_mobile = (f->>'mobile' = 'yes'))
    and (coalesce(f->>'items', '') = '' or m.member in (select n.member from public.chronic_next(p_cycle) n where case when f->>'items' = 'ready' then n.offer > 0 when f->>'items' = 'dispensed' then n.seg = 'done' end))
    -- (28j) the group of the next cycle: not dispensed yet, already dispensed, partly, renewal needed, expired
    and (coalesce(f->>'next', '') = '' or m.member in (select n.member from public.chronic_next(p_cycle) n where public.chronic_next_in(f->>'next', n.seg, n.ren, n.exp)))
    and (coalesce(btrim(f->>'medicine'), '') = '' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date and l.med_desc ilike '%' || public.like_esc(btrim(f->>'medicine')) || '%'))
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member and c.removed_at is null))
    -- (29b) the member's agent; '-' = nobody's
    and (coalesce(f->>'agent', '') = '' or case when f->>'agent' = '-' then not exists (select 1 from member_owner o where o.member = m.member) else m.member in (select o.member from member_owner o where o.agent = f->>'agent') end)
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select af.member from member_area_fix af where af.area ilike '%' || public.like_esc(btrim(f->>'area')) || '%') or m.member in (select i.member from member_icare i
         cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
         where x->>'prov' ilike '%' || public.like_esc(btrim(f->>'area')) || '%'))
    -- (28j) the cost of a month of the active medicines only
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or m.member in (select n.member from public.chronic_next(p_cycle) n where n.cost >= (f->>'netMin')::numeric))
    -- (22h) the name is missing (a dot or empty in the GlobeMed file, and no i-CARE name or correction yet)
    and (coalesce(f->>'name', '') <> 'missing' or not public.member_name_ok(m.member_name))
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;
notify pgrst, 'reload schema';
commit;
