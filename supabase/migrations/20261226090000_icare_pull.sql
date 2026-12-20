-- 20 Dec 2026 (release 21a): the i-CARE approval pull – PILOT (the user's choice on 20 Dec: "pilot then automatic").
--   * the member type on every case, from the GlobeMed lines: posted (all ready, nothing dispensed) · partial · dispensed
--   * 🔴 Top urgent: a "posted" member who agreed goes first in every list
--   * icare_pull: one pull per case (never twice). The agent asks for it; the Chronic PC fills Enter Claim and stops at the
--     medicines screen; the AGENT checks the pictures and quantities and presses ✓ in Sarwa Chronic; only then the PC presses
--     ✓ once. Automatic ✓ only after 20 pulls the agents approved AND the Admin switch "automatic" (both checked here).
--   * the switch Admin › i-CARE reader › Approval pull (events 'settings' section 'icarePull'): OFF by default – a kill switch
--   * the agent gets WhatsApp lines: Top urgent, the approval waits for your check, pulled, failed
-- Nothing is deleted; nothing here presses anything in i-CARE (the PC does, only through these rows).
-- Undo: drop trigger dlv_case_mtype, dlv_case_urgent, icare_pull_wa; drop table icare_pull; the new columns can stay.

-- ---- 1. the pharmacy's provider code in i-CARE (Admin › Pharmacy portal) ----
alter table public.dlv_provider add column if not exists icare_code text check (icare_code is null or icare_code ~ '^[A-Za-z0-9._ -]{2,40}$');

-- ---- 2. the member type and Top urgent ----
alter table public.dlv_case add column if not exists mtype  text check (mtype in ('posted', 'partial', 'dispensed'));
alter table public.dlv_case add column if not exists urgent boolean not null default false;

create or replace function public.dlv_member_type(p_member text) returns text language sql stable set search_path = public as $$
  select case when m.member is null then null
              when m.partial > 0 or (m.ready > 0 and m.dispensed > 0) then 'partial'
              when m.ready > 0 then 'posted'
              else 'dispensed' end
  from chronic_member m where m.member = p_member
$$;

create or replace function public.dlv_case_mtype() returns trigger language plpgsql set search_path = public as $$
begin
  if new.mtype is null then new.mtype := dlv_member_type(new.member); end if;
  return new;
end $$;
drop trigger if exists dlv_case_mtype on public.dlv_case;
create trigger dlv_case_mtype before insert on public.dlv_case for each row execute function public.dlv_case_mtype();

-- a "posted" member who agrees: Top urgent (stays until the case is closed; a person can clear it)
create or replace function public.dlv_case_urgent() returns trigger language plpgsql set search_path = public as $$
begin
  if new.stage = 'agreed' and old.stage is distinct from 'agreed' and coalesce(new.mtype, dlv_member_type(new.member)) = 'posted' then new.urgent := true; end if;
  if new.stage in ('closed', 'cancelled', 'not_needed') then new.urgent := false; end if;
  return new;
end $$;
drop trigger if exists dlv_case_urgent on public.dlv_case;
create trigger dlv_case_urgent before update of stage on public.dlv_case for each row execute function public.dlv_case_urgent();

-- the open cases get their type now (the closed ones stay as they were)
update public.dlv_case c set mtype = dlv_member_type(c.member)
 where c.mtype is null and c.stage not in ('closed', 'cancelled') and exists (select 1 from chronic_member m where m.member = c.member);

-- ---- 3. the pulls ----
create table if not exists public.icare_pull (
  id            bigserial primary key,
  created_at    timestamptz not null default now(),
  case_id       bigint not null references public.dlv_case (id),
  member        text not null,
  pharmacy_id   bigint not null references public.dlv_provider (id),
  icare_code    text not null,
  items         jsonb not null default '[]'::jsonb,         -- what the case asks for: [{ medicine, qty }]
  mtype         text,
  mode          text not null default 'assisted' check (mode in ('assisted', 'auto')),
  dry           boolean not null default true,             -- DRY RUN: the PC goes to the medicines screen, takes the pictures, presses ✗
  status        text not null default 'queued' check (status in ('queued', 'preparing', 'waiting', 'approved', 'cancel', 'done', 'cancelled', 'failed', 'skipped')),
  due_at        timestamptz not null default now(),         -- type "dispensed": 00:00 Cairo on the member's day
  requested_by  text,
  taken_at      timestamptz,
  tries         int not null default 0,
  steps         jsonb not null default '[]'::jsonb,         -- [{ step, at, pic, page }] pictures in storage 'chronic' (private) + the screen's layout
  rows          jsonb,                                      -- the medicines screen as read: [{ name, presc, claimed, qty }]
  fp            text,                                       -- fingerprint of those rows (the agent approves THIS screen)
  waiting_at    timestamptz,
  decided_by    text,
  decided_at    timestamptz,
  qty           jsonb,                                      -- the quantities the agent approved, one per row (0 = not given)
  ssnbr         text,                                       -- the approval number on the EOB
  eob_path      text,
  error         text,
  done_at       timestamptz,
  pc            text
);
create unique index if not exists icare_pull_live on public.icare_pull (case_id) where status not in ('cancelled', 'failed', 'skipped') and not dry;
create index if not exists icare_pull_status on public.icare_pull (status, due_at);
alter table public.icare_pull enable row level security;
revoke all on public.icare_pull from public, anon, authenticated;
grant select on public.icare_pull to authenticated;
drop policy if exists "members read icare_pull" on public.icare_pull;
create policy "members read icare_pull" on public.icare_pull for select using (public.is_member());

-- the switch (Admin): { on, dry, auto, cap } – off when never saved; dry run unless dry = false
create or replace function public.icare_pull_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select d->'value' from events where type = 'settings' and d->>'section' = 'icarePull' order by seq desc limit 1), '{}'::jsonb)
$$;
-- pulls the agents approved by hand (the pilot counts these)
create or replace function public.icare_pull_pilot_done() returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from icare_pull where status = 'done' and mode = 'assisted' and decided_by is not null
$$;

-- the agent asks for the pull (any team member, on a case with a pharmacy that has its i-CARE code)
create or replace function public.icare_pull_request(p_case bigint) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; me text; cfg jsonb; due timestamptz; r icare_pull; its jsonb;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  cfg := icare_pull_cfg();
  if coalesce((cfg->>'on')::boolean, false) is not true then raise exception 'The approval pull is switched off (Admin › Pharmacy portal)'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.stage not in ('agreed', 'details_confirmed', 'at_provider', 'received', 'preparing', 'item_missing', 'ready') then raise exception 'Not at this stage (%)', c.stage; end if;
  if c.approval_path is not null then raise exception 'This case already has its approval'; end if;
  select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
  if pv.id is null then raise exception 'Choose the pharmacy first'; end if;
  if coalesce(pv.icare_code, '') = '' then raise exception 'Add the i-CARE provider code of % (Admin › Pharmacy portal)', pv.name; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status not in ('cancelled', 'failed', 'skipped', 'done')) then raise exception 'A pull is already open for this case'; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status = 'done' and not dry) then raise exception 'The approval was already pulled for this case'; end if;
  -- the items the member chose (all of them when nothing was chosen)
  select coalesce(jsonb_agg(jsonb_build_object('medicine', i->>'medicine', 'qty', i->'qty')), '[]'::jsonb) into its
    from jsonb_array_elements(c.items) with ordinality t(i, n)
   where jsonb_array_length(c.chosen) = 0 or c.chosen @> to_jsonb((n - 1)::int);   -- chosen = 0-based item numbers
  -- "dispensed" members: at 00:00 Cairo on their day (never before); the others now
  due := case when coalesce(c.mtype, dlv_member_type(c.member)) = 'dispensed' and c.cycle_start is not null
              then greatest(now(), (c.cycle_start::timestamp at time zone 'Africa/Cairo')) else now() end;
  insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, mtype, due_at, requested_by, dry)
  values (c.id, c.member, pv.id, pv.icare_code, its, coalesce(c.mtype, dlv_member_type(c.member)), due, coalesce(me, '?'), coalesce((cfg->>'dry')::boolean, true) is not false)
  returning * into r;
  insert into dlv_event (case_id, actor, actor_name, changes)
  values (c.id, auth.uid(), coalesce(me, '?'), jsonb_build_object('icare_pull', jsonb_build_array(null, 'asked on ' || pv.name || case when due > now() + interval '1 minute' then ' – at ' || to_char(due at time zone 'Africa/Cairo', 'DD/MM HH24:MI') else '' end)));
  return r;
end $$;
revoke all on function public.icare_pull_request(bigint) from public, anon;
grant execute on function public.icare_pull_request(bigint) to authenticated;

-- the agent's answer on the medicines screen: ✓ (with the quantities, on THIS screen) or cancel
create or replace function public.icare_pull_decide(p_id bigint, p_ok boolean, p_fp text, p_qty jsonb) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if r.status <> 'waiting' then raise exception 'This pull is not waiting for a check (%)', r.status; end if;
  if p_ok then
    if r.dry then raise exception 'Dry run: ✓ is never pressed in a dry run'; end if;
    if p_fp is distinct from r.fp then raise exception 'The i-CARE screen changed – open it again'; end if;
    if jsonb_typeof(p_qty) <> 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then raise exception 'One quantity per medicine'; end if;
    if exists (select 1 from jsonb_array_elements(p_qty) q where jsonb_typeof(q) <> 'number' or (q)::numeric < 0
               or (q)::numeric > 9999) then raise exception 'Quantities must be 0 or more'; end if;
    update icare_pull set status = 'approved', decided_by = coalesce(me, '?'), decided_at = now(), qty = p_qty where id = r.id returning * into r;
  else
    update icare_pull set status = 'cancel', decided_by = coalesce(me, '?'), decided_at = now() where id = r.id returning * into r;
  end if;
  insert into dlv_event (case_id, actor, actor_name, changes)
  values (r.case_id, auth.uid(), coalesce(me, '?'), jsonb_build_object('icare_pull', jsonb_build_array(null, case when p_ok then '✓ approved by the agent' else 'cancelled by the agent' end)));
  return r;
end $$;
revoke all on function public.icare_pull_decide(bigint, boolean, text, jsonb) from public, anon;
grant execute on function public.icare_pull_decide(bigint, boolean, text, jsonb) to authenticated;

-- a queued pull can be cancelled by any team member before the PC takes it
create or replace function public.icare_pull_cancel(p_id bigint) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  update icare_pull set status = 'cancelled', decided_by = coalesce(me, '?'), decided_at = now(), done_at = now(), error = 'cancelled before it started'
   where id = p_id and status = 'queued' returning * into r;
  if r.id is null then raise exception 'Only a pull that has not started can be cancelled here'; end if;
  return r;
end $$;
revoke all on function public.icare_pull_cancel(bigint) from public, anon;
grant execute on function public.icare_pull_cancel(bigint) to authenticated;

-- ---- 4. the agent's WhatsApp lines (same switch and numbers as 20a; never blocks anything) ----
create or replace function public.icare_pull_wa() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; cfg jsonb; wa jsonb; ag record; what text;
begin
  if new.status is not distinct from old.status then return null; end if;
  what := case new.status
    when 'waiting' then '🧾 The i-CARE approval is ready for your check – open the case and press ✓ (it waits 10 minutes)'
    when 'done' then '✅ Approval pulled in i-CARE' || coalesce(' – No. ' || new.ssnbr, '') || ' on ' || coalesce((select name from dlv_provider where id = new.pharmacy_id), 'the pharmacy')
    when 'failed' then '⛔ The approval pull failed: ' || left(coalesce(new.error, '?'), 140) || ' – pull it by hand'
    when 'skipped' then 'ℹ Approval pull skipped: ' || left(coalesce(new.error, '?'), 140)
    else null end;
  if what is null then return null; end if;
  select * into c from dlv_case where id = new.case_id;
  if c.agent is null then return null; end if;
  select d->'value' into cfg from events where type = 'settings' and d->>'section' = 'dlvAgentWa' order by seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return null; end if;
  select value into wa from portal_state where key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return null; end if;
  select p.name, a.mobile into ag from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = c.agent and p.active and a.on_wa limit 1;
  if ag.mobile is null then return null; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
  values ('team', 'dlv_agent', 'dlv:' || c.id || ':pull:' || new.id || ':' || new.status, '20' || substr(ag.mobile, 2) || '@c.us', 'agent ' || ag.name,
          dlv_agent_text(c, what, 'i-CARE pull'), 'delivery (agent copy)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'pull WhatsApp not queued for pull %: %', new.id, sqlerrm;
  return null;
end $$;
drop trigger if exists icare_pull_wa on public.icare_pull;
create trigger icare_pull_wa after update of status on public.icare_pull for each row execute function public.icare_pull_wa();

-- Top urgent in the agent's "agreed" line (the 20a trigger text, with the flag in front)
create or replace function public.dlv_agent_text(c public.dlv_case, p_what text, p_by text) returns text language sql stable set search_path = public as $$
  select '🚚 Sarwa Life · Chronic delivery' || chr(10)
    || case when c.urgent then '🔴 TOP URGENT' || chr(10) else '' end
    || 'Case #' || c.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'member') || ' (card …' || right(c.member, 4) || ')'
    || case c.mtype when 'posted' then ' · posted, not dispensed' when 'partial' then ' · partly dispensed' when 'dispensed' then ' · dispensed this month' else '' end || chr(10)
    || p_what || chr(10)
    || case when c.slot_date is not null then 'Day: ' || to_char(c.slot_date, 'DD/MM') || coalesce(' · ' || c.slot_window, '') || coalesce(' · ' || split_part(c.area, ' | ', 2), '') || chr(10) else '' end
    || 'By: ' || coalesce(nullif(p_by, ''), 'the system') || ' · ' || to_char(now() at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || chr(10)
    || 'Open: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?case=' || c.id
$$;
