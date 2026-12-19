-- 20 Dec 2026 (release 20a)
-- 1. "Could not load the members: statement timeout": the Net ≥ and VIP filters added up the 320 000 GlobeMed lines on every search
--    (over the app's 8 s limit when the database is busy). Each member's net and Staff Code are now kept on chronic_member
--    (counted when the table is rebuilt after the sync), with an index – the filters read one number.
-- 2. The agent of a case gets the case's updates on their own WhatsApp (assigned, member answered, sent to / received by the pharmacy,
--    item missing, ready, dispensed + the approval, delivered, delivery failed, rated) – only when an Admin / Supervisor entered the
--    agent's mobile (Admin › Pharmacy portal › Agents' WhatsApp), never for a change the agent made, once per case + step.
--    Only the member's first name and the last 4 digits of the card go in the message; the rest is in the app (link).
-- 3. A chosen pharmacy on the case (pref_pharmacy): set on the case or for many ticked cases; “📤 Send to pharmacy” starts with it.
-- Nothing is deleted. Undo: drop trigger dlv_case_agent_wa / dlv_case_agent_rule on dlv_case, drop table dlv_agent_phone,
--   alter table dlv_case drop column pref_pharmacy, alter table chronic_member drop column net, drop column staff.

alter table public.chronic_member add column if not exists net numeric, add column if not exists staff text;
create index if not exists chronic_member_net on public.chronic_member (net) where net is not null;
create index if not exists chronic_member_staff on public.chronic_member (upper(btrim(staff))) where staff is not null;

-- net = Total Price − Copayment of the member's lines of the last two months of the newest file; staff = the newest Staff Code
create or replace function public.chronic_member_extras() returns int
language plpgsql security definer set search_path = public as $$
declare E date; n int;
begin
  select (max(export_month) || '-01')::date into E from chronic_member; if E is null then return 0; end if;
  with x as (select l.member, round(sum(coalesce(l.net, 0)) filter (where l.last_dist >= E - interval '1 month')) net,
                    (array_agg(nullif(btrim(l.staff_code), '') order by l.last_dist desc nulls last) filter (where coalesce(btrim(l.staff_code), '') <> ''))[1] staff,
                    count(l.net) filter (where l.last_dist >= E - interval '1 month') nnet
             from member_meds l where l.member in (select member from chronic_member) group by l.member)
  update chronic_member m set net = case when x.nnet > 0 then x.net end, staff = x.staff
  from x where x.member = m.member and (m.net, m.staff) is distinct from (case when x.nnet > 0 then x.net end, x.staff);
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.chronic_member_extras() from public, anon, authenticated;

create or replace function public.chronic_member_refresh_if_due() returns jsonb
language plpgsql security definer set search_path = public as $$
declare s record; r jsonb;
begin
  select * into s from chronic_member_state where id = 1;
  if (s.due_at is not null and s.due_at < now() - interval '10 minutes') or s.last_at is null or s.last_at < now() - interval '23 hours' then
    r := public.chronic_member_refresh();
    r := r || jsonb_build_object('extras', public.chronic_member_extras());
    update chronic_member_state set last = r where id = 1;
    return r;
  end if;
  return jsonb_build_object('ok', true, 'skipped', true);
end $$;
revoke all on function public.chronic_member_refresh_if_due() from public, anon, authenticated;
select public.chronic_member_extras();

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
    and (coalesce(f->>'items', '') = '' or (f->>'items' = 'ready' and m.ready + m.partial > 0) or (f->>'items' = 'dispensed' and m.ready + m.partial = 0))
    and (coalesce(btrim(f->>'medicine'), '') = '' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date and l.med_desc ilike '%' || public.like_esc(btrim(f->>'medicine')) || '%'))
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select i.member from member_icare i
         cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
         where x->>'prov' ilike '%' || public.like_esc(btrim(f->>'area')) || '%'))
    -- (19 Dec 2026) the member's monthly risk net (Total Price − Copayment of each medicine's newest line, lines of the last two months)
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or m.net >= (f->>'netMin')::numeric)   -- (20 Dec) kept on the row: no adding up per search
    -- (19 Dec 2026) VIP: one or more Staff Codes (comma, space or new line between them)
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;

create or replace function public.chronic_browse(f jsonb, p_cycle date, p_offset int, p_limit int) returns jsonb
language sql stable security invoker set search_path = public as $$
  with x as (select * from public.chronic_match(f, p_cycle)),
  pg as (select * from x order by member_name nulls last, member offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 200)),
  cd as (select * from public.chronic_cycle_days() d where d.contract in (select contract from pg))
  select jsonb_build_object('total', (select count(*) from x),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('member', pg.member, 'name', pg.member_name, 'relation', pg.relation, 'gender', pg.gender, 'age', pg.age,
        'carrier', pg.risk_carrier_name, 'holder', pg.policy_holder, 'contract', pg.contract, 'provider', pg.provider, 'lines', pg.lines, 'ready', pg.ready,
        'dispensed', pg.dispensed, 'partial', pg.partial, 'cost', pg.monthly_cost, 'cov_end', pg.cov_end_max, 'contract_expiry', pg.contract_expiry,
        'day', coalesce((select d.day from cd d where d.contract = pg.contract), 1),
        'cycle_start', public.cycle_start_of(p_cycle, (select d.day from cd d where d.contract = pg.contract)),
        'has_mobile', pg.has_mobile, 'mobile', pg.mobile_masked, 'mobile_src', pg.mobile_src, 'icare_at', pg.icare_read_at,
        'stage', (select c.stage from dlv_case c where c.cycle = p_cycle and c.member = pg.member order by c.id limit 1),
        'net', pg.net, 'staff', pg.staff,
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'wait', exists (select 1 from icare_queue q where q.member = pg.member and q.status in ('queued', 'taken')),
        'pharm', (select x->>'prov' from member_icare i cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
                  where i.member = pg.member and coalesce(x->>'prov', '') <> '' order by x->>'date' desc limit 1),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

-- ---- 3. the chosen pharmacy of a case (before it is sent; “📤 Send to pharmacy” starts with it) ----
alter table public.dlv_case add column if not exists pref_pharmacy bigint references public.dlv_provider (id);

-- ---- 2. agents' WhatsApp ----
create table if not exists public.dlv_agent_phone (
  profile_id  uuid primary key references public.profiles (id),
  mobile      text not null check (mobile ~ '^01[0125][0-9]{8}$'),
  on_wa       boolean not null default true,
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);
alter table public.dlv_agent_phone enable row level security;
revoke all on public.dlv_agent_phone from public, anon;
grant select, insert, update on public.dlv_agent_phone to authenticated;
drop policy if exists "members read dlv_agent_phone" on public.dlv_agent_phone;
drop policy if exists "managers add dlv_agent_phone" on public.dlv_agent_phone;
drop policy if exists "managers change dlv_agent_phone" on public.dlv_agent_phone;
create policy "members read dlv_agent_phone"    on public.dlv_agent_phone for select using (public.is_member());
create policy "managers add dlv_agent_phone"    on public.dlv_agent_phone for insert with check (public.is_psp_mgr());
create policy "managers change dlv_agent_phone" on public.dlv_agent_phone for update using (public.is_psp_mgr()) with check (public.is_psp_mgr());
-- no delete: switch it off instead

create or replace function public.dlv_agent_phone_audit() returns trigger language plpgsql security definer set search_path = public as $$
declare who text;
begin
  new.updated_at := now(); new.updated_by := auth.uid();
  if tg_op = 'UPDATE' and new.mobile = old.mobile and new.on_wa = old.on_wa then return new; end if;
  select name into who from profiles where id = auth.uid();
  insert into dlv_admin_log (actor, actor_name, what, ref, changes)
  values (auth.uid(), coalesce(who, 'server'), 'agent WhatsApp: ' || coalesce((select name from profiles where id = new.profile_id), '?'), null,
          jsonb_build_object('mobile', jsonb_build_array(case when tg_op = 'UPDATE' then '…' || right(old.mobile, 3) end, '…' || right(new.mobile, 3)),
                             'on', jsonb_build_array(case when tg_op = 'UPDATE' then old.on_wa end, new.on_wa)));
  return new;
end $$;
drop trigger if exists dlv_agent_phone_audit on public.dlv_agent_phone;
create trigger dlv_agent_phone_audit before insert or update on public.dlv_agent_phone for each row execute function public.dlv_agent_phone_audit();

-- who may set the agent: anybody takes a case for themself; a Supervisor / Senior / Admin assigns anyone (an active team member)
create or replace function public.dlv_case_agent_rule() returns trigger language plpgsql set search_path = public as $$
declare me text;
begin
  if new.agent is not distinct from old.agent or auth.uid() is null then return new; end if;
  select name into me from profiles where id = auth.uid();
  if new.agent is not null and not exists (select 1 from profiles where name = new.agent and active) then raise exception 'Choose an active team member as the agent'; end if;
  if not public.is_psp_mgr() and new.agent is distinct from me then raise exception 'Only a Supervisor / Senior / Admin assigns a case to someone else – you can take it yourself'; end if;
  return new;
end $$;
drop trigger if exists dlv_case_agent_rule on public.dlv_case;
create trigger dlv_case_agent_rule before update of agent on public.dlv_case for each row execute function public.dlv_case_agent_rule();

-- the text the agent gets (pure: tested)
create or replace function public.dlv_agent_text(c public.dlv_case, p_what text, p_by text) returns text language sql stable set search_path = public as $$
  select '🚚 Sarwa Life · Chronic delivery' || chr(10)
    || 'Case #' || c.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'member') || ' (card …' || right(c.member, 4) || ')' || chr(10)
    || p_what || chr(10)
    || case when c.slot_date is not null then 'Day: ' || to_char(c.slot_date, 'DD/MM') || coalesce(' · ' || c.slot_window, '') || coalesce(' · ' || split_part(c.area, ' | ', 2), '') || chr(10) else '' end
    || 'By: ' || coalesce(nullif(p_by, ''), 'the system') || ' · ' || to_char(now() at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || chr(10)
    || 'Open: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?case=' || c.id
$$;

create or replace function public.dlv_case_agent_wa() returns trigger language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; ag record; by_name text; what text; key text; ph text; media text;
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
  if new.agent is distinct from old.agent then
    what := '👤 Assigned to you'; key := 'assigned:' || extract(epoch from now())::bigint;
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
    key := new.stage || ':' || extract(epoch from new.stage_at)::bigint;
    if new.stage = 'dispensed' then media := new.approval_path; end if;
  end if;
  ph := '20' || substr(ag.mobile, 2) || '@c.us';
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
  values ('team', 'dlv_agent', 'dlv:' || new.id || ':agent:' || key, ph, 'agent ' || ag.name, dlv_agent_text(new, what, by_name),
          media, case when media is not null then 'Sarwa-Life-approval.' || coalesce(substring(media from '\.([a-z]+)$'), 'pdf') end, 'delivery (agent copy)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'agent WhatsApp not queued for case %: %', new.id, sqlerrm;   -- never blocks the case change
  return null;
end $$;
drop trigger if exists dlv_case_agent_wa on public.dlv_case;
create trigger dlv_case_agent_wa after update of stage, agent on public.dlv_case for each row execute function public.dlv_case_agent_wa();

alter table public.wa_outbox drop constraint if exists wa_outbox_kind_check;
alter table public.wa_outbox add constraint wa_outbox_kind_check check (kind in ('psp', 'test', 'member', 'ticket', 'pharmacy', 'team'));
