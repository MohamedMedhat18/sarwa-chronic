-- 22t (23 Dec 2026): the medicines' state LIVE from i-CARE.
-- The GlobeMed file says what was dispensed; i-CARE is the truth now. After every i-CARE read the portal compares the Snapshot
-- with the read before it and with our own pulls, and keeps here only what it has PROOF of:
--   cancelled – an approval i-CARE showed before (or that our pull made) is gone from i-CARE  → the line is "ready" again
--   approved  – i-CARE shows an approval newer than the GlobeMed line that says "ready"       → the line is "dispensed"
-- A line i-CARE simply does not show stays as GlobeMed says (about 5% of the lines are never on the Snapshot – no guessing).
-- GlobeMed data (member_meds) is never changed; the counts in chronic_member use the live state.
create table if not exists public.member_med_live (
  member      text not null,
  med_code    text not null,
  live        text not null check (live in ('cancelled', 'approved')),
  icare_date  date,                                   -- the approval's date in i-CARE (the one that went, or the new one)
  prov        text,                                   -- the pharmacy on that approval
  item        text,
  why         text,                                   -- 'read' (seen in the read before) | 'pull' (our pull made it)
  at          timestamptz not null default now(),     -- when the reader saw it
  primary key (member, med_code)
);
alter table public.member_med_live enable row level security;
revoke all on public.member_med_live from public, anon, authenticated;
grant select on public.member_med_live to authenticated;
drop policy if exists "members read member_med_live" on public.member_med_live;
create policy "members read member_med_live" on public.member_med_live for select to authenticated using (public.is_member());

-- the GlobeMed status with what i-CARE showed since (pure; GlobeMed wins again once its file has a newer dispense)
create or replace function public.med_status_live(p_status text, p_last date, p_live text, p_date date) returns text
language sql immutable set search_path = public as $$
  select case
    when p_live = 'cancelled' and coalesce(p_status, '') !~* '^ready' and (p_last is null or p_date is null or p_last <= p_date + 3) then 'Ready to be dispensed'
    when p_live = 'approved' and coalesce(p_status, '') ~* '^ready' and p_date is not null and (p_last is null or p_date > p_last) then 'Totally dispensed'
    else p_status end
$$;

-- one member's counts with the live state (after a read; and for every member with live lines after the nightly rebuild)
create or replace function public.member_live_apply(p_member text) returns boolean
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update chronic_member m set ready = c.ready, dispensed = c.dispensed, partial = c.partial
  from (select count(*) filter (where s ilike 'ready%')::int ready, count(*) filter (where s ilike 'totally%')::int dispensed, count(*) filter (where s ilike 'partial%')::int partial
        from chronic_member x join member_meds l on l.member = x.member and l.last_dist >= (x.export_month || '-01')::date
        left join member_med_live v on v.member = l.member and v.med_code = l.med_code
        cross join lateral (select public.med_status_live(l.status, l.last_dist, v.live, v.icare_date) s) z
        where x.member = p_member) c
  where m.member = p_member and (m.ready, m.dispensed, m.partial) is distinct from (c.ready, c.dispensed, c.partial);
  get diagnostics n = row_count; return n > 0;
end $$;
revoke all on function public.member_live_apply(text) from public, anon, authenticated;

create or replace function public.member_live_apply_all() returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; r record;
begin
  for r in select distinct member from member_med_live loop
    if public.member_live_apply(r.member) then n := n + 1; end if;
  end loop;
  return n;
end $$;
revoke all on function public.member_live_apply_all() from public, anon, authenticated;

-- as 20261223090000, plus the live state after the rebuild
create or replace function public.chronic_member_refresh_if_due() returns jsonb
language plpgsql security definer set search_path = public as $$
declare s record; r jsonb;
begin
  select * into s from chronic_member_state where id = 1;
  if (s.due_at is not null and s.due_at < now() - interval '10 minutes') or s.last_at is null or s.last_at < now() - interval '23 hours' then
    r := public.chronic_member_refresh();
    r := r || jsonb_build_object('extras', public.chronic_member_extras(), 'live', public.member_live_apply_all());
    update chronic_member_state set last = r where id = 1;
    return r;
  end if;
  return jsonb_build_object('ok', true, 'skipped', true);
end $$;
revoke all on function public.chronic_member_refresh_if_due() from public, anon, authenticated;

-- the live reads (every 10 min from the portal, Admin › i-CARE reader › Live reads):
--   members with an open delivery case – again after p_case_hours;  members whose dispense day is today or tomorrow – once in 20 h
create or replace function public.icare_live_refill(p_case_hours int default 3, p_limit int default 300) returns jsonb
language plpgsql security definer set search_path = public as $$
declare nc int; nd int; d1 int := extract(day from (now() at time zone 'Africa/Cairo'))::int;
        d2 int := extract(day from (now() at time zone 'Africa/Cairo') + interval '1 day')::int;
begin
  insert into icare_queue (ticket, member, requested_by, prio)
  select '', c.member, 'i-CARE live – open delivery case', 3
  from (select distinct member from dlv_case where removed_at is null and cycle >= (date_trunc('month', now()) - interval '1 month')::date
          and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed')) c
  left join member_icare i on i.member = c.member
  where c.member ~ '^\d{6,10}$' and (i.read_at is null or i.read_at < now() - make_interval(hours => greatest(1, least(coalesce(p_case_hours, 3), 24))))
    and not exists (select 1 from icare_queue q where q.member = c.member and q.ticket = '' and q.status in ('queued', 'taken'))
  limit greatest(1, least(coalesce(p_limit, 300), 1000))
  on conflict do nothing;
  get diagnostics nc = row_count;
  insert into icare_queue (ticket, member, requested_by, prio)
  select '', m.member, 'i-CARE live – dispense day', 2
  from chronic_member m left join member_icare i on i.member = m.member
  where m.risk_carrier = any((select public.dlv_carriers())::text[]) and m.member ~ '^\d{6,10}$'
    and (m.contract_expiry is null or m.contract_expiry >= current_date)
    and (i.read_at is null or i.read_at < now() - interval '20 hours')
    and exists (select 1 from member_meds l where l.member = m.member and l.last_dist >= (m.export_month || '-01')::date
                and (extract(day from l.last_dist)::int in (d1, d2) or (d2 = 1 and extract(day from l.last_dist)::int > d1)))
    and not exists (select 1 from icare_queue q where q.member = m.member and q.ticket = '' and q.status in ('queued', 'taken'))
  limit greatest(1, least(coalesce(p_limit, 300), 1000))
  on conflict do nothing;
  get diagnostics nd = row_count;
  return jsonb_build_object('cases', nc, 'day', nd);
end $$;
revoke all on function public.icare_live_refill(int, int) from public, anon, authenticated;

-- "🔄 Read i-CARE now" on the member card – the whole team, first in the line (as dlv_icare_ask, one member, logged by name)
create or replace function public.member_icare_ask(p_member text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare who text; n int;
begin
  if not public.is_member() then raise exception 'not allowed'; end if;
  if coalesce(p_member, '') !~ '^\d{6,10}$' or p_member ~ '^0+$' then raise exception 'not a card number'; end if;
  if exists (select 1 from icare_queue q where q.member = p_member and q.ticket = '' and q.status in ('queued', 'taken')) then return jsonb_build_object('ok', true, 'waiting', true); end if;
  select name into who from profiles where id = auth.uid();
  insert into icare_queue (ticket, member, requested_by, prio) values ('', p_member, 'Member card – ' || coalesce(who, ''), 3) on conflict do nothing;
  get diagnostics n = row_count; return jsonb_build_object('ok', true, 'asked', n > 0);
end $$;
revoke all on function public.member_icare_ask(text) from public, anon;
grant execute on function public.member_icare_ask(text) to authenticated;

-- as 20261231110000 / 20261231200000, the medicines with their live state ('s' live, 'g' GlobeMed's, 'lv'/'ld' what i-CARE showed)
create or replace function public.chronic_browse(f jsonb, p_cycle date, p_offset int, p_limit int) returns jsonb
language sql stable security invoker set search_path = public as $$
  with x as materialized (select * from public.chronic_match(f, p_cycle)),
  pg as (select * from x order by member_name nulls last, member offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 200)),
  cd as (select * from public.chronic_cycle_days() d where d.contract in (select contract from pg)),
  -- (20c) the totals of the whole filter: who can be contacted now (items ready, a mobile, not opted out, not in this cycle yet)
  t as (select x.member, coalesce(x.net, x.monthly_cost) amt, x.ready + x.partial > 0 rdy, x.has_mobile mob,
               exists (select 1 from dlv_optout o where o.member = x.member and o.removed_at is null) oo,
               exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = x.member and c.removed_at is null) inc from x)
  select jsonb_build_object('total', (select count(*) from x),
    'sum', (select jsonb_build_object('members', count(*), 'ready', count(*) filter (where rdy), 'mobile', count(*) filter (where mob),
        'in_cycle', count(*) filter (where inc), 'optout', count(*) filter (where oo),
        'contact', count(*) filter (where rdy and mob and not oo and not inc),
        'contact_no_mobile', count(*) filter (where rdy and not mob and not oo and not inc),
        'amount', round(coalesce(sum(amt), 0)), 'amount_contact', round(coalesce(sum(amt) filter (where rdy and mob and not oo and not inc), 0)),
        'with_amount', count(amt), 'with_net', (select count(x.net) from x)) from t),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('member', pg.member, 'name', pg.member_name, 'relation', pg.relation, 'gender', pg.gender, 'age', pg.age,
        'carrier', pg.risk_carrier_name, 'holder', pg.policy_holder, 'contract', pg.contract, 'provider', pg.provider, 'lines', pg.lines, 'ready', pg.ready,
        'dispensed', pg.dispensed, 'partial', pg.partial, 'cost', pg.monthly_cost, 'cov_end', pg.cov_end_max, 'contract_expiry', pg.contract_expiry,
        'day', coalesce((select d.day from cd d where d.contract = pg.contract), 1),
        'cycle_start', public.cycle_start_of(p_cycle, (select d.day from cd d where d.contract = pg.contract)),
        'has_mobile', pg.has_mobile, 'mobile', pg.mobile_masked, 'mobile_src', pg.mobile_src, 'icare_at', pg.icare_read_at,
        'stage', (select c.stage from dlv_case c where c.cycle = p_cycle and c.member = pg.member and c.removed_at is null order by c.id limit 1),
        'case_id', (select c.id from dlv_case c where c.cycle = p_cycle and c.member = pg.member and c.removed_at is null order by c.id limit 1),
        'net', pg.net, 'staff', pg.staff,
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'wait', exists (select 1 from icare_queue q where q.member = pg.member and q.status in ('queued', 'taken')),
        'pharm', (select x->>'prov' from member_icare i cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
                  where i.member = pg.member and coalesce(x->>'prov', '') <> '' order by x->>'date' desc limit 1),
        'area', public.member_area(pg.member),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', public.med_status_live(l.status, l.last_dist, v.live, v.icare_date), 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist,
                   'g', l.status, 'lv', v.live, 'ld', v.icare_date) order by l.med_desc)
                 from member_meds l left join member_med_live v on v.member = l.member and v.med_code = l.med_code
                 where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

create or replace function public.chronic_member_card(p_member text) returns jsonb
language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'm', (select to_jsonb(m) - 'mobile_masked' || jsonb_build_object('mobile', m.mobile_masked, 'area', public.member_area(m.member)) from chronic_member m where m.member = p_member),
    'meds', coalesce((select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', public.med_status_live(l.status, l.last_dist, v.live, v.icare_date), 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist,
                'g', l.status, 'c', l.med_code, 'lv', v.live, 'ld', v.icare_date, 'lp', v.prov, 'la', v.at,
                'mo', l.monthly, 'p', l.unit_price, 'n', l.net) order by l.last_dist desc nulls last, l.med_desc)
              from member_meds l left join member_med_live v on v.member = l.member and v.med_code = l.med_code where l.member = p_member
               and l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date - interval '2 months'), '[]'::jsonb),
    'icare', (select jsonb_build_object('d', i.d, 'read_at', i.read_at) from member_icare i where i.member = p_member limit 1),
    'wait', (select q.status from icare_queue q where q.member = p_member and q.ticket = '' and q.status in ('queued', 'taken') limit 1),
    'cases', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'cycle', c.cycle, 'stage', c.stage, 'stage_at', c.stage_at) order by c.cycle desc, c.id desc)
              from dlv_case c where c.member = p_member and c.removed_at is null), '[]'::jsonb),
    'optout', (select jsonb_build_object('reason', o.reason, 'at', o.added_at) from dlv_optout o where o.member = p_member and o.removed_at is null limit 1),
    -- (21e) the team's corrections and their history (mobiles masked)
    'name_fix', (select jsonb_build_object('name', f.name, 'by', f.by_name, 'at', f.at) from member_name_fix f where f.member = p_member),
    'area_fix', (select jsonb_build_object('area', f.area, 'by', f.by_name, 'at', f.at) from member_area_fix f where f.member = p_member),
    'fixes', coalesce((select jsonb_agg(jsonb_build_object('at', g.at, 'by', g.who_name, 'field', g.field, 'old', g.old_value, 'new', g.new_value, 'why', g.reason, 'cases', g.cases) order by g.at desc)
              from (select * from member_fix_log g where g.member = p_member order by g.at desc limit 20) g), '[]'::jsonb))
$$;

notify pgrst, 'reload schema';
