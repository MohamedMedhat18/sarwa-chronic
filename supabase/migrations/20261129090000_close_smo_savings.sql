-- 29 Nov 2026: closing by role, Answered → auto-close, SMO cases (replaces the manual SMO register), cost avoided.

-- 1) only a Supervisor or Admin closes a ticket by hand. Server jobs (no signed-in user) and the automatic close of a pending
--    ticket (_autoClosed) are allowed; a merge is its own event type.
create or replace function public.events_close_guard() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.type = 'update' and new.d->>'status' = 'Closed' and auth.uid() is not null and not (new.d ? '_autoClosed')
     and not exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor')) then
    raise exception 'Only a Supervisor or Admin can close a ticket – send the decision instead (it closes by itself)';
  end if;
  return new;
end $$;
drop trigger if exists events_close_guard on public.events;
create trigger events_close_guard before insert on public.events for each row execute function public.events_close_guard();

-- 2) Answered (status Resolved) tickets due to close: answered since p_since (the switch-on – older tickets are never touched),
--    p_days working days (Sun–Thu, Cairo) without any new non-automatic message, not merged, not an Info Desk request.
create or replace function public.answered_due(p_since timestamptz, p_days int default 3)
returns table (ticket text, answered_at timestamptz) language sql stable security definer set search_path = public as $$
  with st as (select distinct on (t) t, ts, d->>'status' s from events where type in ('ticket.create', 'update') and d ? 'status' and ts >= p_since - interval '1 day' order by t, ts desc, id desc)
  select st.t, st.ts from st
  where st.s = 'Resolved' and st.ts >= p_since
    and not exists (select 1 from events g where g.t = st.t and g.type = 'merge')
    and not exists (select 1 from events c where c.t = st.t and c.type = 'ticket.create' and (c.d->>'source' = 'callcenter' or jsonb_typeof(c.d->'mcc') = 'object'))
    and not exists (select 1 from events m where m.t = st.t and m.type = 'msg.in' and m.ts > st.ts and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false))
    and (select count(*) from generate_series((st.ts at time zone 'Africa/Cairo')::date + 1, (now() at time zone 'Africa/Cairo')::date, interval '1 day') g(day)
         where extract(dow from g.day) not in (5, 6)) >= p_days
  order by st.ts limit 50
$$;
revoke all on function public.answered_due(timestamptz, int) from public, anon, authenticated;

-- 3) SMO cases: one row per case, linked to the Chronic ticket when there is one; every change kept in history
create table if not exists public.smo_cases (
  id bigserial primary key,
  ticket text, member text, member_name text, mobile text, holder text, contract text,
  condition text, reason text, request text, provider text, doctor text, specialty text,
  status text not null default 'Sent to SMO' check (status in ('Draft', 'Sent to SMO', 'Waiting for SMO', 'SMO replied', 'Closed')),
  outcome text not null default '' check (outcome in ('', 'Accepted after SMO', 'Rejected after SMO', 'Member refused SMO', 'Issued without SMO')),
  member_status text not null default '',
  sent_at timestamptz, replied_at timestamptz,
  amount_requested numeric, amount_approved numeric, months int,
  handler text, notes text,
  source text not null default 'helpdesk',          -- helpdesk | email (found by the sync) | register (imported)
  import_key text unique,                            -- register import: member + reception date (no duplicates)
  created_at timestamptz not null default now(), created_by text not null default '',
  updated_at timestamptz not null default now(), updated_by text not null default '',
  history jsonb not null default '[]'
);
create unique index if not exists smo_cases_ticket on public.smo_cases (ticket) where ticket is not null and ticket <> '';
create index if not exists smo_cases_sent on public.smo_cases (sent_at);
alter table public.smo_cases enable row level security;
drop policy if exists "members read smo_cases" on public.smo_cases;
create policy "members read smo_cases" on public.smo_cases for select to authenticated using (is_member());
drop policy if exists "members add smo_cases" on public.smo_cases;
create policy "members add smo_cases" on public.smo_cases for insert to authenticated with check (is_member() and source = 'helpdesk');
drop policy if exists "members change smo_cases" on public.smo_cases;
create policy "members change smo_cases" on public.smo_cases for update to authenticated using (is_member()) with check (is_member());
-- audit: who changed what (the signed-in person, or the server)
create or replace function public.smo_cases_audit() returns trigger language plpgsql security definer set search_path = public as $$
declare who text; ch jsonb := '{}';
begin
  select name into who from profiles where id = auth.uid();
  who := coalesce(who, nullif(new.updated_by, ''), 'System');
  if tg_op = 'INSERT' then new.created_by := coalesce(nullif(new.created_by, ''), who); new.history := jsonb_build_array(jsonb_build_object('at', now(), 'by', who, 'what', 'created')); return new; end if;
  select coalesce(jsonb_object_agg(k, jsonb_build_object('from', to_jsonb(old) -> k, 'to', to_jsonb(new) -> k)), '{}') into ch
    from jsonb_object_keys(to_jsonb(new)) k where k not in ('history', 'updated_at', 'updated_by') and (to_jsonb(new) -> k) is distinct from (to_jsonb(old) -> k);
  new.updated_at := now(); new.updated_by := who;
  if ch <> '{}' then new.history := (old.history || jsonb_build_array(jsonb_build_object('at', now(), 'by', who, 'changed', ch))); else new.history := old.history; end if;
  return new;
end $$;
drop trigger if exists smo_cases_audit on public.smo_cases;
create trigger smo_cases_audit before insert or update on public.smo_cases for each row execute function public.smo_cases_audit();

-- 4) cost avoided: the usual monthly cost of each medicine (median member line = monthly quantity × unit price, GlobeMed files),
--    refreshed every night; and the items our validation did not approve, priced with it
create table if not exists public.med_cost (med_code text primary key, monthly_cost numeric not null, members int not null, updated_at timestamptz not null default now());
alter table public.med_cost enable row level security;
drop policy if exists "members read med_cost" on public.med_cost;
create policy "members read med_cost" on public.med_cost for select to authenticated using (is_member());
create or replace function public.refresh_med_cost() returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  create temp table _m on commit drop as
    select med_code, round(percentile_cont(0.5) within group (order by monthly * unit_price)::numeric, 2) c, count(*)::int cnt
    from member_meds where monthly > 0 and unit_price > 0 and med_code is not null group by med_code;
  insert into med_cost (med_code, monthly_cost, members, updated_at) select med_code, c, cnt, now() from _m
  on conflict (med_code) do update set monthly_cost = excluded.monthly_cost, members = excluded.members, updated_at = now();
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.refresh_med_cost() from public, anon, authenticated;
do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then   -- production (the test project has no pg_cron)
    perform cron.unschedule('med_cost_nightly') where exists (select 1 from cron.job where jobname = 'med_cost_nightly');
    perform cron.schedule('med_cost_nightly', '50 1 * * *', $$set statement_timeout = '20min'; select public.refresh_med_cost();$$);
  end if;
end $do$;

-- items not approved by our validation on tickets answered in [p_from, p_to): one line per member + medicine per year
-- (a renewal of the same refused item is not counted twice). amount = usual monthly cost × months (1–12) – an ESTIMATE.
create or replace function public.cost_avoided(p_from timestamptz, p_to timestamptz)
returns table (ticket text, decided_at timestamptz, decision text, member text, holder text, code text, item text, final text, months int, monthly_cost numeric, amount numeric)
language sql stable security definer set search_path = public as $$
  with dec as (select distinct on (t) t, ts, d->>'decision' decision from events where type = 'update' and d ? 'decision' order by t, ts desc),
  v as (select distinct on (t) t, d from events where type = 'validation' order by t, ts desc),
  it as (
    select v.t, dec.ts decided_at, dec.decision, coalesce(nullif(v.d->>'member', ''), v.t) member, coalesce(v.d->>'holder', '') holder,
      nullif(r->>'code', '') code, coalesce(r->>'name', '') item, r->>'final' final,
      least(12, greatest(1, coalesce(case when r->>'months' ~ '^\d+$' then (r->>'months')::int end, case when v.d->>'months' ~ '^\d+$' then (v.d->>'months')::int end, 1))) months
    from dec join v on v.t = dec.t cross join lateral jsonb_array_elements(coalesce(v.d->'result', '[]')) r
    where dec.decision in ('Approved', 'Partially approved', 'Rejected') and dec.ts >= p_from and dec.ts < p_to
      and r->>'final' in ('NOT_COVERED', 'NOT_COVERED_DX', 'NOT_JUSTIFIED')
      and not exists (select 1 from events g where g.t = v.t and g.type = 'merge')),
  dd as (select distinct on (member, coalesce(code, lower(item)), extract(year from decided_at)) * from it order by member, coalesce(code, lower(item)), extract(year from decided_at), decided_at desc)
  select dd.t, dd.decided_at, dd.decision, dd.member, dd.holder, dd.code, dd.item, dd.final, dd.months, mc.monthly_cost, round(mc.monthly_cost * dd.months, 2)
  from dd left join med_cost mc on mc.med_code = dd.code
$$;
revoke all on function public.cost_avoided(timestamptz, timestamptz) from public, anon, authenticated;
