-- 20 Dec 2026 (release 21h): the user's decisions of 20 Dec (evening)
--   1. the member's contact line = the NUMBER of the case's agent, never the agent's name:
--      "للاستفسار: واتساب فريق الأدوية المزمنة <agent mobile> أو Chronic@sarwa.life" (team number when no agent / no number)
--   2. dlv_agent_wa(case): the agent's number for the member page (help line)
--   3. the member's agent (member_owner): a Supervisor / Senior / Admin assigns a MEMBER once; the member's open cases move to that
--      agent and every new month's case is created already assigned. Every change is logged (member_owner_log).
-- Nothing is deleted. Undo: drop trigger dlv_case_owner on dlv_case; drop function member_assign, dlv_agent_wa;
--   drop table member_owner_log, member_owner; re-run dlv_contact_line from 20261227090000.

-- ---- 1. the contact line: the agent's number, no name ----
create or replace function public.dlv_agent_wa(p_case bigint) returns text language sql stable security definer set search_path = public as $$
  select a.mobile from dlv_case c join profiles p on p.name = c.agent and p.active join dlv_agent_phone a on a.profile_id = p.id
   where c.id = p_case and c.agent is not null and a.mobile ~ '^01[0125][0-9]{8}$' limit 1
$$;
revoke all on function public.dlv_agent_wa(bigint) from public, anon, authenticated;
grant execute on function public.dlv_agent_wa(bigint) to service_role;

create or replace function public.dlv_contact_line(c public.dlv_case) returns text language sql stable security definer set search_path = public as $$
  select 'للاستفسار: واتساب فريق الأدوية المزمنة ' || coalesce(
    (select a.mobile from profiles p join dlv_agent_phone a on a.profile_id = p.id
      where c.agent is not null and p.name = c.agent and p.active and a.mobile ~ '^01[0125][0-9]{8}$' limit 1),
    '01011990539') || ' أو Chronic@sarwa.life'
$$;
revoke all on function public.dlv_contact_line(public.dlv_case) from public, anon, authenticated;

-- ---- 3. the member's agent ----
create table if not exists public.member_owner (
  member  text primary key,
  agent   text not null,
  by_name text,
  at      timestamptz not null default now()
);
alter table public.member_owner enable row level security;
revoke all on public.member_owner from public, anon;
grant select on public.member_owner to authenticated;
drop policy if exists "team reads member owner" on public.member_owner;
create policy "team reads member owner" on public.member_owner for select using (public.is_member());

create table if not exists public.member_owner_log (
  id      bigint generated always as identity primary key,
  member  text not null,
  was     text,
  now_agent text,
  cases   int not null default 0,
  by_name text,
  at      timestamptz not null default now()
);
create index if not exists member_owner_log_at on public.member_owner_log (at desc);
alter table public.member_owner_log enable row level security;
revoke all on public.member_owner_log from public, anon;
grant select on public.member_owner_log to authenticated;
drop policy if exists "team reads member owner log" on public.member_owner_log;
create policy "team reads member owner log" on public.member_owner_log for select using (public.is_member());

-- p_agent null / '' = the member has no agent any more (open cases keep their agent)
create or replace function public.member_assign(p_members text[], p_agent text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare nm text; m text; was text; n int; members int := 0; cases int := 0; ag text := nullif(btrim(coalesce(p_agent, '')), '');
begin
  if auth.uid() is null or not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin assigns members'; end if;
  if ag is not null and not exists (select 1 from profiles where name = ag and active) then raise exception 'Choose an active team member as the agent'; end if;
  if coalesce(array_length(p_members, 1), 0) = 0 or array_length(p_members, 1) > 500 then raise exception 'Choose 1 to 500 members'; end if;
  select name into nm from profiles where id = auth.uid();
  for m in select distinct btrim(x) from unnest(p_members) x where btrim(coalesce(x, '')) <> '' loop
    select agent into was from member_owner where member = m;
    if ag is null then delete from member_owner where member = m;
    else insert into member_owner (member, agent, by_name) values (m, ag, nm) on conflict (member) do update set agent = excluded.agent, by_name = excluded.by_name, at = now(); end if;
    n := 0;
    if ag is not null then
      update dlv_case set agent = ag where member = m and removed_at is null and agent is distinct from ag
         and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed');
      get diagnostics n = row_count;
    end if;
    if was is distinct from ag or n > 0 then
      insert into member_owner_log (member, was, now_agent, cases, by_name) values (m, was, ag, n, nm);
      members := members + 1; cases := cases + n;
    end if;
  end loop;
  return jsonb_build_object('members', members, 'cases', cases, 'agent', ag);
end $$;
revoke all on function public.member_assign(text[], text) from public, anon;
grant execute on function public.member_assign(text[], text) to authenticated;

-- a new case of a member with an agent starts assigned to that agent (only an active one)
create or replace function public.dlv_case_owner() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.agent is null then
    select o.agent into new.agent from member_owner o join profiles p on p.name = o.agent and p.active where o.member = new.member limit 1;
  end if;
  return new;
end $$;
drop trigger if exists dlv_case_owner on public.dlv_case;
create trigger dlv_case_owner before insert on public.dlv_case for each row execute function public.dlv_case_owner();
