-- 12 Dec 2026: agent presence (Online / Away / Offline) and "a reply on a ticket whose agent is not there goes to Unassigned".
-- The reply rule itself is in the app (index.html, applyEv "msg.in" + agentAway): it reads the agent.presence events.
--   * each open helpdesk app checks in every minute: presence_ping() (server time; one small row per person, no events)
--   * presence_sweep() (pg_cron, every 2 minutes) writes an agent.presence event only when a status CHANGES:
--       Offline = no check-in for offlineMin minutes (app closed, PC asleep or off)   Away = Online but no activity for idleMin
--     Online is written by the person's own app when they work again (not when they chose Away / Offline themselves).
--   * the settings (Admin › Availability & returns) are copied to presence_config when an admin saves them (audit = the
--     settings event + an "audit" event).
-- Deploy order: the app first (so every open app checks in), then this migration. Nothing existing is changed or deleted.
-- Undo: select cron.unschedule('presence_sweep'); drop trigger events_presence_sync on public.events;
--       drop trigger events_presence_guard on public.events;  (the tables can stay; the app works without them)

create table if not exists public.agent_presence (
  id         uuid primary key references public.profiles(id) on delete cascade,
  seen_at    timestamptz,            -- last check-in of any open app of this person
  active_at  timestamptz,            -- last check-in with a click / key in the helpdesk in the minute before
  state      text not null default 'unknown' check (state in ('unknown', 'online', 'away', 'offline')),
  manual     boolean not null default false,   -- chosen by the person (Away / Offline): not changed back to Online by itself
  state_at   timestamptz
);
alter table public.agent_presence enable row level security;
drop policy if exists agent_presence_read on public.agent_presence;
create policy agent_presence_read on public.agent_presence for select to authenticated using (true);
-- no insert / update / delete policy: only the functions below write it

create table if not exists public.presence_config (
  id         int primary key default 1 check (id = 1),
  v          jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.presence_config enable row level security;
drop policy if exists presence_config_read on public.presence_config;
create policy presence_config_read on public.presence_config for select to authenticated using (true);
-- the same defaults as the app (DEFAULTS.presence)
insert into public.presence_config (id, v) values (1, '{"on": true, "offlineMin": 10, "idleMin": 45, "awayUnassigns": true, "assignOnlineOnly": true}')
  on conflict (id) do nothing;
-- start: everyone counts as just seen, so an app that has not reloaded the new version yet has the grace period first
insert into public.agent_presence (id, seen_at) select id, now() from public.profiles where active on conflict (id) do nothing;

-- check-in of the signed-in person (server time)
create or replace function public.presence_ping(p_active boolean default true) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not exists (select 1 from profiles where id = auth.uid() and active) then return; end if;
  insert into agent_presence (id, seen_at, active_at) values (auth.uid(), now(), case when p_active then now() end)
  on conflict (id) do update set seen_at = now(), active_at = case when p_active then now() else agent_presence.active_at end;
end $$;
revoke all on function public.presence_ping(boolean) from public, anon;
grant execute on function public.presence_ping(boolean) to authenticated;

-- a person changes only their own status (a Supervisor / Admin may change anyone's); the server (no signed-in user) may
create or replace function public.events_presence_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and coalesce(new.d->>'id', '') <> auth.uid()::text
     and not exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor')) then
    raise exception 'Only the person themselves (or a Supervisor / Admin) can change their status';
  end if;
  return new;
end $$;
drop trigger if exists events_presence_guard on public.events;
create trigger events_presence_guard before insert on public.events for each row
  when (new.type = 'agent.presence') execute function public.events_presence_guard();

-- keep agent_presence.state and presence_config in step with the events
create or replace function public.events_presence_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if new.type = 'agent.presence' then
    if coalesce(new.d->>'state', '') not in ('online', 'away', 'offline') then return new; end if;
    begin v_id := (new.d->>'id')::uuid; exception when others then return new; end;
    insert into agent_presence (id, state, manual, state_at)
      select v_id, new.d->>'state', coalesce((new.d->>'manual')::boolean, false), new.ts where exists (select 1 from profiles where id = v_id)
    on conflict (id) do update set state = excluded.state, manual = excluded.manual, state_at = excluded.state_at;
  elsif new.type = 'settings' and new.d->>'section' = 'presence' and jsonb_typeof(new.d->'value') = 'object' then
    insert into presence_config (id, v, updated_at) values (1, new.d->'value', now())
    on conflict (id) do update set v = excluded.v, updated_at = now();
  end if;
  return new;
end $$;
drop trigger if exists events_presence_sync on public.events;
create trigger events_presence_sync after insert on public.events for each row
  when (new.type in ('agent.presence', 'settings')) execute function public.events_presence_sync();

-- every 2 minutes: Offline / Away by itself (only changes are written; a few events a day per person)
create or replace function public.presence_sweep() returns int
language plpgsql security definer set search_path = public as $$
declare c jsonb; v_off int; v_idle int; r record; v_to text; v_why text; n int := 0; v_ts timestamptz;
begin
  select v into c from presence_config where id = 1;
  if c is null or coalesce((c->>'on')::boolean, false) = false then return 0; end if;
  v_off := greatest(3, least(120, coalesce((c->>'offlineMin')::int, 10)));
  v_idle := greatest(10, least(240, coalesce((c->>'idleMin')::int, 45)));
  for r in select p.id, ap.seen_at, ap.active_at, coalesce(ap.state, 'unknown') as state, ap.state_at
           from profiles p left join agent_presence ap on ap.id = p.id where p.active loop
    v_to := null;
    if coalesce(r.seen_at, r.state_at, '-infinity'::timestamptz) < now() - make_interval(mins => v_off) then
      if r.state <> 'offline' then v_to := 'offline'; v_why := 'app closed or PC asleep for ' || v_off || ' min'; end if;
    elsif r.state = 'online' and coalesce(r.active_at, r.state_at, '-infinity'::timestamptz) < now() - make_interval(mins => v_idle) then
      v_to := 'away'; v_why := 'no activity for ' || v_idle || ' min';
    end if;
    if v_to is not null then
      v_ts := clock_timestamp();
      insert into events (id, ts, actor, pc, type, t, d)
      values (to_char(v_ts at time zone 'utc', 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text || r.id::text), 1, 6), v_ts,
              'System (presence)', 'server', 'agent.presence', null, jsonb_build_object('id', r.id, 'state', v_to, 'why', v_why, 'auto', true));
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.presence_sweep() from public, anon, authenticated;

do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('presence_sweep') where exists (select 1 from cron.job where jobname = 'presence_sweep');
    perform cron.schedule('presence_sweep', '*/2 * * * *', $$select public.presence_sweep();$$);
  end if;
end $do$;

-- statuses saved before this update (apps that loaded the new version first): start from each person's latest one
update public.agent_presence ap set state = x.st, manual = x.man, state_at = x.ts
from (select distinct on (d->>'id') d->>'id' as id, d->>'state' as st, coalesce((d->>'manual')::boolean, false) as man, ts
      from public.events where type = 'agent.presence' and d->>'state' in ('online', 'away', 'offline') order by d->>'id', ts desc) x
where ap.id::text = x.id;
