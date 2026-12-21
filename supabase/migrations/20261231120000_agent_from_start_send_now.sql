-- 21 Dec 2026 (release 21n): the agent from the start of the cycle + "Send now"
--   * the agent is told on WhatsApp from the moment of the assignment, also when the case is MADE with an agent (member's agent) – before,
--     only a later change of the agent on an existing case was told
--   * one message per agent and action (300 cases = one message with the first ten), never one per case
--   * member_assign also tells the agent about members without a case yet; p_quiet: the New cycle makes their cases right after
--   * wa_outbox.send_now: a manager sends a waiting offer now, outside the offer hours (the portal function decides when it is allowed)
--   * today / tomorrow (offered to the member when the medicine waits on i-CARE, 21h) can really be sent to the pharmacy: the 24 h rule is not
--     asked for posted / partial cases of today and tomorrow (a big batch keeps its rule)
-- No data is changed. Undo: re-run dlv_send_pharmacy from 20261227090000; drop trigger dlv_case_assign_new, dlv_case_assign_told on dlv_case; re-run dlv_case_agent_wa from
--   20261223090000 and member_assign from 20261231090000.

alter table public.wa_outbox add column if not exists send_now boolean not null default false;

-- one WhatsApp message to an agent about what is now theirs (never blocks the change itself)
create or replace function public.dlv_agent_tell(p_agent text, p_ids bigint[], p_members int, p_by text) returns boolean
language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; mob text; n int := coalesce(array_length(p_ids, 1), 0); c dlv_case; t text; r text; got int;
begin
  if p_agent is null or (n = 0 and coalesce(p_members, 0) = 0) or p_by is not distinct from p_agent then return false; end if;   -- the agent's own change
  select d->'value' into cfg from events where type = 'settings' and d->>'section' = 'dlvAgentWa' order by seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return false; end if;
  select value into wa from portal_state where key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return false; end if;
  select x.mobile into mob from profiles p join dlv_agent_phone x on x.profile_id = p.id where p.name = p_agent and p.active and x.on_wa limit 1;
  if mob is null then return false; end if;
  if n = 1 and coalesce(p_members, 0) <= 1 then
    select * into c from dlv_case where id = p_ids[1];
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
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
  values ('team', 'dlv_agent', r, '20' || substr(mob, 2) || '@c.us', 'agent ' || p_agent, t, 'delivery (agent copy)', true) on conflict do nothing;
  get diagnostics got = row_count; return got > 0;
exception when others then
  raise warning 'agent WhatsApp not queued: %', sqlerrm; return false;
end $$;
revoke all on function public.dlv_agent_tell(text, bigint[], int, text) from public, anon, authenticated;

create or replace function public.dlv_case_assign_new() returns trigger language plpgsql security definer set search_path = public as $$
declare r record; by_name text;
begin
  for r in select agent, array_agg(id order by id) ids from added where agent is not null and removed_at is null and stage not in ('closed', 'cancelled') group by agent loop
    if by_name is null then select name into by_name from profiles where id = auth.uid(); by_name := coalesce(by_name, nullif(current_setting('dlv.actor', true), '')); end if;
    perform dlv_agent_tell(r.agent, r.ids, 0, by_name);
  end loop;
  return null;
end $$;
drop trigger if exists dlv_case_assign_new on public.dlv_case;
create trigger dlv_case_assign_new after insert on public.dlv_case referencing new table as added for each statement execute function public.dlv_case_assign_new();

create or replace function public.dlv_case_assign_told() returns trigger language plpgsql security definer set search_path = public as $$
declare r record; by_name text;
begin
  if current_setting('dlv.assign_quiet', true) = '1' then return null; end if;
  for r in select n.agent, array_agg(n.id order by n.id) ids from now_rows n join was_rows o on o.id = n.id
            where n.agent is not null and n.agent is distinct from o.agent and n.removed_at is null and n.stage not in ('closed', 'cancelled') group by n.agent loop
    if by_name is null then select name into by_name from profiles where id = auth.uid(); by_name := coalesce(by_name, nullif(current_setting('dlv.actor', true), '')); end if;
    perform dlv_agent_tell(r.agent, r.ids, 0, by_name);
  end loop;
  return null;
end $$;
drop trigger if exists dlv_case_assign_told on public.dlv_case;
create trigger dlv_case_assign_told after update on public.dlv_case referencing old table as was_rows new table as now_rows for each statement execute function public.dlv_case_assign_told();

-- the case's own steps (as 20261223090000), without the assignment line. FIX: the variable was called "key", the same as portal_state.key –
-- every message failed silently ("column reference key is ambiguous"), so no agent ever got a step
create or replace function public.dlv_case_agent_wa() returns trigger language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; ag record; by_name text; what text; tag text; ph text; media text;
begin
  if new.agent is null then return null; end if;
  if new.agent is not distinct from old.agent and new.stage is not distinct from old.stage then return null; end if;
  select d->'value' into cfg from events where type = 'settings' and d->>'section' = 'dlvAgentWa' order by seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return null; end if;
  select value into wa from portal_state where key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return null; end if;
  select p.id, p.name, a.mobile into ag from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = new.agent and p.active and a.on_wa limit 1;
  if ag.mobile is null then return null; end if;
  select name into by_name from profiles where id = auth.uid();
  if by_name is null then by_name := nullif(current_setting('dlv.actor', true), ''); end if;
  if by_name is not null and by_name = ag.name then return null; end if;   -- the agent's own change
  if new.agent is distinct from old.agent then return null;   -- (21n) told once per action by dlv_case_assign_told
  else
    what := case new.stage
      when 'agreed' then '✅ The member agreed' || case when new.answer_via = 'page' then ' (on the page)' else '' end
      when 'not_needed' then '✖ The member does not need it this month'
      when 'at_provider' then '📤 Sent to the pharmacy' || coalesce(' – ' || (select name from dlv_provider where id = new.pharmacy_id), '')
      when 'received' then '📥 The pharmacy received it'
      when 'item_missing' then '⚠ Item missing at the pharmacy – call the member'
      when 'ready' then '📦 Ready at the pharmacy'
      when 'dispensed' then '💊 Dispensed' || case when new.approval_path is not null then ' – the approval is attached (the member got it too)' else '' end
      when 'delivered' then '🎉 Delivered to the member'
      when 'delivery_failed' then '⛔ Delivery failed' || coalesce(': ' || left(new.fail_reason, 120), '') || ' – call the member'
      when 'rated' then '⭐ The member rated it ' || coalesce(new.rating::text, '?') || ' / 5' || case when new.rating <= 3 then ' – please call' else '' end
      else null end;
    if what is null then return null; end if;
    tag := new.stage || ':' || extract(epoch from new.stage_at)::bigint;
    if new.stage = 'dispensed' then media := new.approval_path; end if;
  end if;
  ph := '20' || substr(ag.mobile, 2) || '@c.us';
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
  values ('team', 'dlv_agent', 'dlv:' || new.id || ':agent:' || tag, ph, 'agent ' || ag.name, dlv_agent_text(new, what, by_name),
          media, case when media is not null then 'Sarwa-Life-approval.' || coalesce(substring(media from '\.([a-z]+)$'), 'pdf') end, 'delivery (agent copy)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'agent WhatsApp not queued for case %: %', new.id, sqlerrm;   -- never blocks the case change
  return null;
end $$;

drop function if exists public.member_assign(text[], text);
create or replace function public.member_assign(p_members text[], p_agent text, p_quiet boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare nm text; m text; was text; ids bigint[]; allc bigint[] := '{}'; members int := 0; told boolean := false; ag text := nullif(btrim(coalesce(p_agent, '')), '');
begin
  if auth.uid() is null or not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin assigns members'; end if;
  if ag is not null and not exists (select 1 from profiles where name = ag and active) then raise exception 'Choose an active team member as the agent'; end if;
  if coalesce(array_length(p_members, 1), 0) = 0 or array_length(p_members, 1) > 500 then raise exception 'Choose 1 to 500 members'; end if;
  select name into nm from profiles where id = auth.uid();
  perform set_config('dlv.assign_quiet', '1', true);   -- one message at the end, not one per member
  for m in select distinct btrim(x) from unnest(p_members) x where btrim(coalesce(x, '')) <> '' loop
    was := null; select agent into was from member_owner where member = m;
    if ag is null then delete from member_owner where member = m;
    elsif was is distinct from ag then insert into member_owner (member, agent, by_name) values (m, ag, nm) on conflict (member) do update set agent = excluded.agent, by_name = excluded.by_name, at = now(); end if;
    ids := null;
    if ag is not null then
      with u as (update dlv_case set agent = ag where member = m and removed_at is null and agent is distinct from ag
         and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed') returning id) select array_agg(id) into ids from u;
    end if;
    if was is distinct from ag or ids is not null then
      insert into member_owner_log (member, was, now_agent, cases, by_name) values (m, was, ag, coalesce(array_length(ids, 1), 0), nm);
      members := members + 1; allc := allc || coalesce(ids, '{}');
    end if;
  end loop;
  perform set_config('dlv.assign_quiet', '', true);
  if ag is not null and members > 0 and not coalesce(p_quiet, false) then told := dlv_agent_tell(ag, allc, members, nm); end if;
  return jsonb_build_object('members', members, 'cases', coalesce(array_length(allc, 1), 0), 'agent', ag, 'told', told);
end $$;
revoke all on function public.member_assign(text[], text, boolean) from public, anon;
grant execute on function public.member_assign(text[], text, boolean) to authenticated;
-- 📤 Send to pharmacy (20261227090000) + the today / tomorrow rule
create or replace function public.dlv_send_pharmacy(p_cases bigint[], p_provider bigint, p_day date, p_new_day boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; b dlv_batch; cfg jsonb := dlv_batch_cfg(); big int; big_h numeric; small_h numeric;
        ids bigint[]; n_add int; n_after int; lead numeric; need numeric; bad text; who text; cid bigint; pulls int := 0; pull_note text;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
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
  select name into who from profiles where id = auth.uid();
  insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, lead_h, need_h, new_day)
    values (b.id, 'send', who, ids, b.n, n_after, lead, need, coalesce(p_new_day, false));

  -- 21c: the approval pull on THIS pharmacy, asked by itself (the same checks as the button; a refusal never stops the send)
  if coalesce((icare_pull_cfg()->>'on')::boolean, false) then
    foreach cid in array ids loop
      begin
        perform icare_pull_request(cid); pulls := pulls + 1;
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
revoke all on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) from public, anon;
grant execute on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) to authenticated;
notify pgrst, 'reload schema';
