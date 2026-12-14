-- 14 Dec 2026 (P1 speed): how fast the helpdesk really is in the team's browsers + one slow lookup.
--   * app_speed: each open app reports its own timings once after start-up and at most every 30 minutes (start-up, cache read,
--     full rebuilds, one-by-one updates). Numbers only: no member, ticket or message data. The daily health report shows the
--     last 24 hours (portal function, "App speed" line).
--   * member_meds index for the "member -> policy holder" lookup (view member_holders): 0.15 s per call on 14 Dec.
-- Nothing existing is changed or deleted. Order: this migration, then the portal function, then the app (an app without the
-- function just ignores the error).
-- Undo: drop function public.app_speed_report(jsonb); drop table public.app_speed; drop index public.member_meds_member_last;

create table if not exists public.app_speed (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  who        uuid references public.profiles(id) on delete set null,
  pc         text,
  version    text,
  start_ms   int,       -- page opened -> tickets on screen
  cache_ms   int,       -- reading this browser's saved copy of the events
  cached     int,       -- events found in that copy
  events     int,       -- events in the app now
  fold_ms    int,       -- the last full rebuild
  folds      int,       -- full rebuilds since start-up (start-up itself = 1)
  full_late  int,       -- of these, caused by a late / out-of-order event or a team setting
  inc        int,       -- times new events were added one by one
  inc_ms     numeric,   -- total time of those
  up_min     int        -- minutes since start-up
);
create index if not exists app_speed_at on public.app_speed (at desc);
alter table public.app_speed enable row level security;
revoke all on public.app_speed from anon;
drop policy if exists app_speed_read on public.app_speed;
create policy app_speed_read on public.app_speed for select to authenticated using (public.is_member());
-- no insert / update / delete policy: only app_speed_report() writes it

create or replace function public.app_speed_report(p jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int := 0; pc text := left(coalesce(p->>'pc', ''), 40);
  num constant text := '^\d{1,9}(\.\d{1,3})?$';
begin
  if auth.uid() is null or not public.is_member() then return false; end if;
  -- at most one report per person and PC every 25 minutes (several tabs, a reload loop)
  if exists (select 1 from app_speed where who = auth.uid() and app_speed.pc = app_speed_report.pc and at > now() - interval '25 minutes')
     and coalesce(p->>'first', '') <> 'true' then return false; end if;
  if exists (select 1 from app_speed where who = auth.uid() and at > now() - interval '1 minute') then return false; end if;
  insert into app_speed (who, pc, version, start_ms, cache_ms, cached, events, fold_ms, folds, full_late, inc, inc_ms, up_min)
  values (auth.uid(), pc, left(coalesce(p->>'version', ''), 20),
    case when p->>'startMs' ~ num then least((p->>'startMs')::numeric, 600000)::int end,
    case when p->>'cacheMs' ~ num then least((p->>'cacheMs')::numeric, 600000)::int end,
    case when p->>'cached' ~ num then least((p->>'cached')::numeric, 100000000)::int end,
    case when p->>'events' ~ num then least((p->>'events')::numeric, 100000000)::int end,
    case when p->>'foldMs' ~ num then least((p->>'foldMs')::numeric, 600000)::int end,
    case when p->>'folds' ~ num then least((p->>'folds')::numeric, 1000000)::int end,
    case when p->>'full' ~ num then least((p->>'full')::numeric, 1000000)::int end,
    case when p->>'inc' ~ num then least((p->>'inc')::numeric, 10000000)::int end,
    case when p->>'incMs' ~ num then least((p->>'incMs')::numeric, 100000000) end,
    case when p->>'upMin' ~ num then least((p->>'upMin')::numeric, 1000000)::int end);
  delete from app_speed where at < now() - interval '60 days';
  return true;
end $$;
revoke all on function public.app_speed_report(jsonb) from public, anon;
grant execute on function public.app_speed_report(jsonb) to authenticated;

-- member -> policy holder (view member_holders: distinct on (member) ... order by member, last_dist desc nulls last)
create index if not exists member_meds_member_last on public.member_meds (member, last_dist desc nulls last)
  where coalesce(policy_holder, '') <> '';
