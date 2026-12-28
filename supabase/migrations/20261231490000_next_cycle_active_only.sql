-- 28j (28 Dec 2026): active medicines only, always for the NEXT dispense cycle – one rule, used by every place.
--   active    in the newest GlobeMed file and its approval ends on or after the member's next dispense day
--   renewal   valid today, but its approval ends before that day (or the file has no end date) – not offered, renew first
--   expired   its approval has ended – never offered, counted nowhere but in "Expired – not included"
--   stopped   no longer in the newest file (shown with the expired ones)
--   later     its approval starts after that cycle
-- Before: the list, the groups and the cost looked only at the dispensed / ready text of the newest file, so an expired medicine
-- counted as "dispensed – next cycle" and as cost. Functions only: no table, no row, no case and no setting is changed.
begin;

-- today in Cairo (the database clock is UTC)
create or replace function public.cairo_today() returns date language sql stable as $$ select (now() at time zone 'Africa/Cairo')::date $$;
create or replace function public.med_next_state(p_start date, p_end date, p_last date, p_file date, p_day date, p_next date, p_today date) returns text
language sql immutable parallel safe as $$
  select case when p_end < p_today then 'expired'
              when p_last is null or p_last < p_file then 'stopped'
              when p_end is null or p_end < greatest(p_day, p_today) then 'renewal'
              when p_start >= p_next then 'later'
              else 'active' end
$$;
-- GlobeMed says dispensed, but the member's i-CARE Snapshot (it goes 70 days back) read after that day has no approval of it: a person checks
create or replace function public.med_not_on_icare(p_d jsonb, p_read timestamptz, p_code text, p_status text, p_live text, p_last date) returns boolean
language sql stable parallel safe set search_path = public as $$
  select coalesce(p_live, '') = '' and coalesce(p_status, '') ~* '(totally|partial)' and coalesce(p_code, '') <> '' and p_last is not null and p_read is not null
    and jsonb_typeof(p_d->'meds') = 'array' and (p_read at time zone 'utc')::date > p_last and p_last >= (p_read at time zone 'utc')::date - 67
    and not exists (select 1 from jsonb_array_elements(p_d->'meds') x where upper(coalesce(x->>'code', '')) = upper(p_code) and x->>'date' >= (p_last - 3)::text)
$$;
create or replace function public.chronic_next_in(p_key text, p_seg text, p_ren int, p_exp int) returns boolean
language sql immutable parallel safe as $$
  select case p_key when 'all' then p_seg is not null when 'renew' then coalesce(p_ren, 0) > 0 when 'expired' then coalesce(p_exp, 0) > 0 else coalesce(p_seg = p_key, false) end
$$;

-- the dispense day of a medicine inside a cycle: the day of the month GlobeMed dispensed it (as dlv_globemed_day does for a case)
create or replace function public.cycle_day_in(p_start date, p_last date) returns date
language sql immutable parallel safe set search_path = public as $$
  select case when p_start is null or p_last is null then null when p_last between p_start and (p_start + interval '1 month')::date - 1 then p_last
    else (select min(x) from (values (public.cycle_start_of(p_start, extract(day from p_last)::int)), (public.cycle_start_of((date_trunc('month', p_start) + interval '1 month')::date, extract(day from p_last)::int))) v(x)
           where x between p_start and (p_start + interval '1 month')::date - 1) end
$$;

-- the dispense day (as at the offer and the withdrawal): everything active is dispensed already → the first day of the member's cycle;
-- otherwise the GlobeMed day. chk_day = the day the approvals are compared with; next_day = the day of what stays
-- every member of the delivery carriers, for the cycle of a month: the items of each state, the cost of a month (GlobeMed's net of the
-- line when it is in, else quantity × price), what can be offered, and the group of the active items (todo / done / part)
create or replace function public.chronic_next(p_cycle date)
returns table (member text, next_day date, chk_day date, act int, disp int, part int, ren int, exp int, offer int, cost numeric, cost_ren numeric, cost_exp numeric, disp_at date, seg text)
language sql stable security invoker set search_path = public as $$
  with cd as materialized (select * from public.chronic_cycle_days()), em as materialized (select (max(export_month) || '-01')::date d from chronic_member),
  mb as materialized (select c.member, public.cycle_start_of(p_cycle, cd.day) nd, public.cycle_start_of((p_cycle + interval '1 month')::date, cd.day) nn from chronic_member c left join cd on cd.contract = c.contract where c.risk_carrier = any((select public.dlv_carriers())::text[])),
  l0 as materialized (select mb.member, mb.nd, mb.nn, m.cov_start, m.cov_end, m.last_dist, v.icare_date, v.live, public.med_next_state(m.cov_start, m.cov_end, m.last_dist, em.d, mb.nd, mb.nn, public.cairo_today()) st0,
          coalesce(public.med_status_live(m.status, m.last_dist, v.live, v.icare_date), '') s, coalesce(nullif(m.net, 0), public.med_month_cost(m.qty, m.unit_price, m.monthly), 0) amt
        from mb join member_meds m on m.member = mb.member cross join em left join member_med_live v on v.member = m.member and v.med_code = m.med_code
        where m.last_dist >= em.d - interval '2 months'),
  d as (select l0.member, max(l0.nd) nd, count(*) filter (where st0 = 'active' and s not ilike '%totally%') > 0 open,
          case when count(*) filter (where st0 = 'active' and s not ilike '%totally%') > 0 then public.cycle_day_in(max(l0.nd), max(last_dist) filter (where st0 = 'active' and (p_cycle > em.d or s not ilike '%totally%'))) end gd
        from l0 cross join em group by l0.member, em.d),
  l as (select l0.*, d.open, coalesce(d.gd, d.nd) cday, public.med_next_state(l0.cov_start, l0.cov_end, l0.last_dist, em.d, coalesce(d.gd, d.nd), l0.nn, public.cairo_today()) st from l0 join d on d.member = l0.member cross join em),
  g as (select l.member, max(l.cday) cday, coalesce(case when bool_or(l.open) then public.cycle_day_in(max(l.nd), max(last_dist) filter (where st = 'active' and (p_cycle > em.d or s not ilike '%totally%'))) end, max(l.cday)) nd, count(*) filter (where st = 'active')::int act, count(*) filter (where st = 'active' and s ilike '%totally%')::int disp,
          count(*) filter (where st = 'active' and s ilike '%partial%')::int part, count(*) filter (where st = 'renewal')::int ren, count(*) filter (where st in ('expired', 'stopped'))::int exp,
          coalesce(sum(amt) filter (where st = 'active'), 0) cost, coalesce(sum(amt) filter (where st = 'renewal'), 0) cost_ren, coalesce(sum(amt) filter (where st in ('expired', 'stopped')), 0) cost_exp,
          max(case when live = 'approved' then icare_date else last_dist end) filter (where st = 'active' and s ilike '%totally%') disp_at
        from l cross join em group by l.member)
  select g.member, g.nd, g.cday, g.act, g.disp, g.part, g.ren, g.exp, case when p_cycle > em.d then g.act else g.act - g.disp end, g.cost, g.cost_ren, g.cost_exp, g.disp_at,
         case when g.act = 0 then null when g.disp = g.act then 'done' when g.disp = 0 and g.part = 0 then 'todo' else 'part' end
  from g cross join em
$$;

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
    and (coalesce(f->>'items', '') = '' or m.member in (select n.member from public.chronic_next(p_cycle) n where case when f->>'items' = 'ready' then n.offer > 0 when f->>'items' = 'dispensed' then n.seg = 'done' end))
    -- (28j) the group of the next cycle: not dispensed yet, already dispensed, partly, renewal needed, expired
    and (coalesce(f->>'next', '') = '' or m.member in (select n.member from public.chronic_next(p_cycle) n where public.chronic_next_in(f->>'next', n.seg, n.ren, n.exp)))
    and (coalesce(btrim(f->>'medicine'), '') = '' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date and l.med_desc ilike '%' || public.like_esc(btrim(f->>'medicine')) || '%'))
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member and c.removed_at is null))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select af.member from member_area_fix af where af.area ilike '%' || public.like_esc(btrim(f->>'area')) || '%') or m.member in (select i.member from member_icare i
         cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
         where x->>'prov' ilike '%' || public.like_esc(btrim(f->>'area')) || '%'))
    -- (28j) the cost of a month of the active medicines only
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or m.member in (select n.member from public.chronic_next(p_cycle) n where n.cost >= (f->>'netMin')::numeric))
    -- (22h) the name is missing (a dot or empty in the GlobeMed file, and no i-CARE name or correction yet)
    and (coalesce(f->>'name', '') <> 'missing' or not public.member_name_ok(m.member_name))
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;

create or replace function public.chronic_browse(f jsonb, p_cycle date, p_offset int, p_limit int) returns jsonb
language sql stable security invoker set search_path = public as $$
  with x0 as materialized (select * from public.chronic_match(f - 'next', p_cycle)),
  nx as materialized (select n.* from public.chronic_next(p_cycle) n join x0 on x0.member = n.member),
  x as materialized (select x0.* from x0 where coalesce(f->>'next', '') = '' or x0.member in (select n.member from nx n where public.chronic_next_in(f->>'next', n.seg, n.ren, n.exp))),
  em as materialized (select (max(export_month) || '-01')::date d from chronic_member),
  pg as (select * from x order by member_name nulls last, member offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 200)),
  cd as (select * from public.chronic_cycle_days() d where d.contract in (select contract from pg)),
  -- (20c) the totals of the whole filter: who can be contacted now (items ready, a mobile, not opted out, not in this cycle yet)
  t as (select x.member, n.cost amt, coalesce(n.offer, 0) > 0 rdy, x.has_mobile mob,
               exists (select 1 from dlv_optout o where o.member = x.member and o.removed_at is null) oo,
               exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = x.member and c.removed_at is null) inc from x left join nx n on n.member = x.member)
  select jsonb_build_object('total', (select count(*) from x),
    'sum', (select jsonb_build_object('members', count(*), 'ready', count(*) filter (where rdy), 'mobile', count(*) filter (where mob),
        'in_cycle', count(*) filter (where inc), 'optout', count(*) filter (where oo),
        'contact', count(*) filter (where rdy and mob and not oo and not inc),
        'contact_no_mobile', count(*) filter (where rdy and not mob and not oo and not inc),
        'amount', round(coalesce(sum(amt), 0)), 'amount_contact', round(coalesce(sum(amt) filter (where rdy and mob and not oo and not inc), 0)),
        'with_amount', count(amt), 'with_net', (select count(x.net) from x)) from t),
    -- (28j) the groups of everything that matches (the chosen group itself does not change them): members, items, cost of a month
    'next', (select jsonb_build_object('todo', jsonb_build_array(count(*) filter (where seg = 'todo'), coalesce(sum(act) filter (where seg = 'todo'), 0), round(coalesce(sum(cost) filter (where seg = 'todo'), 0))),
        'done', jsonb_build_array(count(*) filter (where seg = 'done'), coalesce(sum(act) filter (where seg = 'done'), 0), round(coalesce(sum(cost) filter (where seg = 'done'), 0))),
        'part', jsonb_build_array(count(*) filter (where seg = 'part'), coalesce(sum(act) filter (where seg = 'part'), 0), round(coalesce(sum(cost) filter (where seg = 'part'), 0))),
        'all', jsonb_build_array(count(*) filter (where act > 0), coalesce(sum(act), 0), round(coalesce(sum(cost), 0))),
        'renew', jsonb_build_array(count(*) filter (where ren > 0), coalesce(sum(ren), 0), round(coalesce(sum(cost_ren), 0))),
        'expired', jsonb_build_array(count(*) filter (where exp > 0), coalesce(sum(exp), 0), round(coalesce(sum(cost_exp), 0)))) from nx),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('member', pg.member, 'name', pg.member_name, 'relation', pg.relation, 'gender', pg.gender, 'age', pg.age,
        'carrier', pg.risk_carrier_name, 'holder', pg.policy_holder, 'contract', pg.contract, 'provider', pg.provider, 'lines', pg.lines, 'ready', pg.ready,
        'dispensed', pg.dispensed, 'partial', pg.partial, 'cost', pg.monthly_cost, 'cov_end', pg.cov_end_max, 'contract_expiry', pg.contract_expiry,
        'day', coalesce((select d.day from cd d where d.contract = pg.contract), 1),
        'cycle_start', public.cycle_start_of(p_cycle, (select d.day from cd d where d.contract = pg.contract)),
        'has_mobile', pg.has_mobile, 'mobile', pg.mobile_masked, 'mobile_src', pg.mobile_src, 'icare_at', pg.icare_read_at,
        'stage', (select c.stage from dlv_case c where c.cycle = p_cycle and c.member = pg.member and c.removed_at is null order by c.id limit 1),
        'case_id', (select c.id from dlv_case c where c.cycle = p_cycle and c.member = pg.member and c.removed_at is null order by c.id limit 1),
        'net', pg.net, 'staff', pg.staff,
        'nx', (select jsonb_build_object('seg', n.seg, 'act', n.act, 'disp', n.disp, 'part', n.part, 'ren', n.ren, 'exp', n.exp, 'offer', n.offer, 'cost', round(n.cost), 'cost_ren', round(n.cost_ren), 'cost_exp', round(n.cost_exp), 'day', n.next_day, 'at', n.disp_at) from nx n where n.member = pg.member),
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'wait', exists (select 1 from icare_queue q where q.member = pg.member and q.status in ('queued', 'taken')),
        'pharm', (select x->>'prov' from member_icare i cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
                  where i.member = pg.member and coalesce(x->>'prov', '') <> '' order by x->>'date' desc limit 1),
        'area', public.member_area(pg.member),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', public.med_status_live(l.status, l.last_dist, v.live, v.icare_date), 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist,
                   'g', l.status, 'lv', v.live, 'ld', v.icare_date, 'c', l.med_code, 'cur', l.last_dist >= em.d,
                   'st', public.med_next_state(l.cov_start, l.cov_end, l.last_dist, em.d, coalesce((select n.chk_day from nx n where n.member = pg.member), public.cycle_start_of(p_cycle, (select d.day from cd d where d.contract = pg.contract))), public.cycle_start_of((p_cycle + interval '1 month')::date, (select d.day from cd d where d.contract = pg.contract)), public.cairo_today()),
                   'u', public.med_not_on_icare(i.d, i.read_at, l.med_code, l.status, v.live, l.last_dist)) order by l.med_desc)
                 from member_meds l cross join em left join member_med_live v on v.member = l.member and v.med_code = l.med_code left join member_icare i on i.member = l.member
                 where l.member = pg.member and l.last_dist >= em.d - interval '2 months'))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle and removed_at is null),
  oo as (select distinct member from dlv_optout where removed_at is null),
  cd as (select * from public.chronic_cycle_days()),
  nx as (select n.member from public.chronic_next(p_cycle) n where n.offer > 0)
  select jsonb_build_object('month', (select max(export_month) from chronic_member), 'refreshed', (select last_at from chronic_member_state where id = 1),
    'carriers', to_jsonb((select public.dlv_carriers())),
    'rows', coalesce(jsonb_agg(jsonb_build_array(rc, rn, h, c, n, mob, rdy, inc, oo, day, active) order by rn, h, c), '[]'::jsonb))
  from (select coalesce(m.risk_carrier, '') rc, coalesce(max(m.risk_carrier_name), '') rn, coalesce(m.policy_holder, '') h, coalesce(m.contract, '') c, count(*) n,
          count(*) filter (where m.has_mobile) mob, count(*) filter (where n.member is not null) rdy,
          count(*) filter (where i.member is not null) inc, count(*) filter (where o.member is not null) oo,
          coalesce(max(d.day), 1) as day, bool_or(m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, d.day) - 1) as active
        from chronic_member m left join inc i on i.member = m.member left join oo o on o.member = m.member left join cd d on d.contract = m.contract left join nx n on n.member = m.member
        where m.risk_carrier = any((select public.dlv_carriers())::text[])
        group by 1, 3, 4) t
$$;

create or replace function public.chronic_member_card(p_member text) returns jsonb
language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'm', (select to_jsonb(m) - 'mobile_masked' || jsonb_build_object('mobile', m.mobile_masked, 'area', public.member_area(m.member)) from chronic_member m where m.member = p_member),
    'meds', coalesce((select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', public.med_status_live(l.status, l.last_dist, v.live, v.icare_date), 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'b', l.cov_start, 'd', l.last_dist,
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

-- the type of a new case (posted / partial / dispensed – it gives the dispense day) from the active medicines only
create or replace function public.dlv_member_type(p_member text, p_day date) returns text language sql stable set search_path = public as $$
  select coalesce((select case when count(*) = 0 then null when count(*) filter (where s ilike '%totally%') = count(*) then 'dispensed'
                               when count(*) filter (where s ilike '%totally%' or s ilike '%partial%') = 0 then 'posted' else 'partial' end
    from (select public.med_status_live(m.status, m.last_dist, v.live, v.icare_date) s
          from chronic_member c join member_meds m on m.member = c.member left join member_med_live v on v.member = m.member and v.med_code = m.med_code
          where c.member = p_member and p_day is not null
            and public.med_next_state(m.cov_start, m.cov_end, m.last_dist, (c.export_month || '-01')::date, p_day, (p_day + interval '1 month')::date, public.cairo_today()) = 'active') a), public.dlv_member_type(p_member))
$$;
create or replace function public.dlv_case_mtype() returns trigger language plpgsql set search_path = public as $$
begin
  if new.mtype is null then new.mtype := dlv_member_type(new.member, new.cycle_start); end if;
  return new;
end $$;

revoke all on function public.cycle_day_in(date, date), public.cairo_today(), public.med_next_state(date, date, date, date, date, date, date), public.med_not_on_icare(jsonb, timestamptz, text, text, text, date), public.chronic_next_in(text, text, int, int),
  public.chronic_next(date), public.dlv_member_type(text, date) from public, anon;
grant execute on function public.cycle_day_in(date, date), public.cairo_today(), public.med_next_state(date, date, date, date, date, date, date), public.med_not_on_icare(jsonb, timestamptz, text, text, text, date), public.chronic_next_in(text, text, int, int),
  public.chronic_next(date), public.dlv_member_type(text, date) to authenticated, service_role;
notify pgrst, 'reload schema';
commit;
