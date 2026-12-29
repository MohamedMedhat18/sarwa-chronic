-- Part B, step 1 (28 Dec 2026): keep what every chronic line looked like in each month.
-- member_meds holds one row per member and medicine and is overwritten: when January's GlobeMed file loads, December's quantity, dose and
-- price are gone, and "nothing changed since the last cycle" can never be answered. This table keeps them.
-- A changed value adds a row, it never replaces one. Nothing else is read or written, no message, no case, no pull.
-- Undo: select cron.unschedule('refill_copy'); drop function public.refill_copy(); drop table public.refill_line, public.refill_copy_run;
begin;
create table if not exists public.refill_line (
  member text not null, med_code text not null, last_dist date not null,
  h text not null,                                   -- the compared values in one word: another value = another row
  med_desc text, qty numeric, qty_type text, daily numeric, unit_price numeric,
  net numeric, monthly numeric, cov_start date, cov_end date, provider text, contract text,   -- as they were when the row was made
  seen_at timestamptz not null default now(),
  primary key (member, med_code, last_dist, h));
create index if not exists refill_line_dist on public.refill_line (last_dist);
alter table public.refill_line enable row level security;
revoke all on public.refill_line from public, anon, authenticated, service_role;
grant select on public.refill_line to authenticated;
drop policy if exists "members read refill_line" on public.refill_line;
create policy "members read refill_line" on public.refill_line for select to authenticated using ((select public.is_member()));

create table if not exists public.refill_copy_run (id boolean primary key default true check (id), at timestamptz not null, added int not null);   -- one row: when the copy last ran
alter table public.refill_copy_run enable row level security;
revoke all on public.refill_copy_run from public, anon, authenticated, service_role;

create or replace function public.refill_copy() returns int language plpgsql security definer set search_path = public as $$
declare n int; em date;
begin
  select (max(export_month) || '-01')::date into em from chronic_member;
  if em is null then return 0; end if;
  insert into refill_line (member, med_code, last_dist, h, med_desc, qty, qty_type, daily, unit_price, net, monthly, cov_start, cov_end, provider, contract)
  select distinct on (m.member, k.code, m.last_dist) m.member, k.code, m.last_dist,
         md5(concat_ws('|', coalesce(trim_scale(m.qty)::text, '-'), coalesce(btrim(m.qty_type), '-'), coalesce(trim_scale(m.daily)::text, '-'), coalesce(trim_scale(m.unit_price)::text, '-'), coalesce(btrim(m.med_desc), '-'))),
         btrim(m.med_desc), m.qty, btrim(m.qty_type), m.daily, m.unit_price, m.net, m.monthly, m.cov_start, m.cov_end, m.provider, m.contract
    from member_meds m cross join lateral (select upper(btrim(m.med_code)) code) k
   where m.last_dist >= (em - interval '1 month')::date and k.code <> ''
     and m.member in (select c.member from chronic_member c where c.risk_carrier = any((select dlv_carriers())::text[]))
   order by m.member, k.code, m.last_dist, m.updated_at desc nulls last
  on conflict do nothing;
  get diagnostics n = row_count;
  delete from refill_line where last_dist < current_date - 400;   -- 13 months
  insert into refill_copy_run (at, added) values (now(), n) on conflict (id) do update set at = excluded.at, added = excluded.added;
  return n;
end $$;
revoke all on function public.refill_copy() from public, anon, authenticated, service_role;

-- 20:10 / 21:10 in Cairo (before the night upload starts at 22:00) and in the morning after it
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'refill_copy') then perform cron.unschedule('refill_copy'); end if;
    perform cron.schedule('refill_copy', '10 6,18 * * *', $c$set statement_timeout = '2min'; select public.refill_copy();$c$);
  end if;
end $$;
commit;
