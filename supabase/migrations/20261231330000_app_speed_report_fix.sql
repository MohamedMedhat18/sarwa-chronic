-- 26 Dec 2026: "App speed" never saved a reading since 14 Dec. The function named its own variable app_speed_report.pc, but PostgreSQL
-- allows that form only for parameters, so every call ended in an error (the app ignores it). Only the name of the variable changes.
-- No data is changed. Undo: re-run app_speed_report of 20261215120000_app_speed.sql.
create or replace function public.app_speed_report(p jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_pc text := left(coalesce(p->>'pc', ''), 40);
  num constant text := '^\d{1,9}(\.\d{1,3})?$';
begin
  if auth.uid() is null or not public.is_member() then return false; end if;
  -- at most one report per person and PC every 25 minutes (several tabs, a reload loop)
  if exists (select 1 from app_speed where who = auth.uid() and app_speed.pc = v_pc and at > now() - interval '25 minutes')
     and coalesce(p->>'first', '') <> 'true' then return false; end if;
  if exists (select 1 from app_speed where who = auth.uid() and at > now() - interval '1 minute') then return false; end if;
  insert into app_speed (who, pc, version, start_ms, cache_ms, cached, events, fold_ms, folds, full_late, inc, inc_ms, up_min)
  values (auth.uid(), v_pc, left(coalesce(p->>'version', ''), 20),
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
