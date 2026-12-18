-- Chronic Delivery (18 Dec 2026): each member's cycle starts on the contract's Starting Day, not on the 1st – decided by the
-- team: for a contract that starts on day 15, the "January 2027" cycle is 15 Jan – 14 Feb. "📋 All chronic" shows active
-- contracts only (a contract is active when it does not end before the member's cycle starts), with a switch for the others.
-- The day is the same one the approval screen already uses (contractDay() in the app): the team's day for the contract, else
-- the team's day for the policy holder, else the contract's own GlobeMed day, else the holder's GlobeMed day, else 1.
-- Adds one column and two functions, replaces three functions (same arguments, same rights); deletes nothing.
-- Undo: alter table public.dlv_case drop column cycle_start; drop function public.chronic_cycle_days(), public.cycle_start_of(date, int);
--   then apply 20261216090000_chronic_browse.sql again.

-- the member's cycle start in the delivery month p_cycle (the 1st of a month) for a starting day (31 → the month's last day)
create or replace function public.cycle_start_of(p_cycle date, p_day int) returns date language sql immutable as $$
  select make_date(extract(year from p_cycle)::int, extract(month from p_cycle)::int,
    least(greatest(coalesce(p_day, 1), 1), extract(day from (date_trunc('month', p_cycle) + interval '1 month - 1 day'))::int))
$$;

-- the starting day of every contract of the newest GlobeMed file
create or replace function public.chronic_cycle_days() returns table (contract text, day int)
language sql stable security invoker set search_path = public as $$
  with s as (select coalesce((select e.d->'value' from events e where e.type = 'settings' and e.d->>'section' = 'contractDays' order by e.seq desc limit 1), '{}'::jsonb) cd,
                    coalesce((select e.d->'value' from events e where e.type = 'settings' and e.d->>'section' = 'holderDays' order by e.seq desc limit 1), '{}'::jsonb) hd),
  k as (select m.contract, min(m.policy_holder) holder from chronic_member m where coalesce(m.contract, '') <> '' group by m.contract)
  select k.contract, least(greatest(coalesce(
      case when (s.cd->>k.contract) ~ '^\d{1,2}$' then (s.cd->>k.contract)::int end,
      case when (s.hd->>k.holder) ~ '^\d{1,2}$' then (s.hd->>k.holder)::int end,
      case when coalesce(ci.members, 0) >= 1 then ci.start_day end,
      (select h.start_day from holder_days h where h.policy_holder = k.holder limit 1),
      1), 1), 31)
  from k cross join s left join contract_info ci on ci.contract = k.contract
$$;

-- the members that match a filter; new: ended = 'show' also lists contracts that end before the member's cycle starts
create or replace function public.chronic_match(f jsonb, p_cycle date) returns setof public.chronic_member
language sql stable security invoker set search_path = public as $$
  select m.* from chronic_member m left join public.chronic_cycle_days() cd on cd.contract = m.contract
  where (coalesce(f->>'ended', '') = 'show' or m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, cd.day))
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
$$;

-- the tree: one compact row per contract [carrier, carrier name, holder, contract, members, with a mobile, items ready, in the
-- cycle, opted out, starting day, active in p_cycle] – the app hides the inactive rows unless "ended contracts too" is chosen
create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle),
  oo as (select distinct member from dlv_optout where removed_at is null),
  cd as (select * from public.chronic_cycle_days())
  select jsonb_build_object('month', (select max(export_month) from chronic_member), 'refreshed', (select last_at from chronic_member_state where id = 1),
    'rows', coalesce(jsonb_agg(jsonb_build_array(rc, rn, h, c, n, mob, rdy, inc, oo, day, active) order by rn, h, c), '[]'::jsonb))
  from (select coalesce(m.risk_carrier, '') rc, coalesce(max(m.risk_carrier_name), '') rn, coalesce(m.policy_holder, '') h, coalesce(m.contract, '') c, count(*) n,
          count(*) filter (where m.has_mobile) mob, count(*) filter (where m.ready + m.partial > 0) rdy,
          count(*) filter (where i.member is not null) inc, count(*) filter (where o.member is not null) oo,
          coalesce(max(d.day), 1) as day, bool_or(m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, d.day)) as active
        from chronic_member m left join inc i on i.member = m.member left join oo o on o.member = m.member left join cd d on d.contract = m.contract
        group by 1, 3, 4) t
$$;

-- one page of members (at most 200) + how many match; new: each row's starting day and cycle start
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
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

-- the case remembers the member's cycle start (the member page offers delivery days from it to the day before the next one)
alter table public.dlv_case add column if not exists cycle_start date;
alter table public.dlv_case drop constraint if exists dlv_case_cycle_start;
alter table public.dlv_case add constraint dlv_case_cycle_start check (cycle_start is null or (cycle_start >= cycle and cycle_start < cycle + interval '1 month'));

revoke all on function public.chronic_cycle_days() from public, anon;
grant execute on function public.chronic_cycle_days() to authenticated;
grant execute on function public.cycle_start_of(date, int) to authenticated, service_role;
