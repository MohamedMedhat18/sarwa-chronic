-- 21 Dec 2026 (release 21m): All chronic ignores REMOVED delivery cases
--   before: a member whose only case of the month was removed still counted as "in this month's cycle" (tree ✓, totals, "to contact",
--   the cycle filter) and showed "Cancelled". Only "and c.removed_at is null" is added; nothing else changes. No data is touched.
-- Undo: run the same functions from 20261220110000_delivery_speed_renewal.sql, 20261229090000_member_area_mobile_fix.sql, 20261225090000_chronic_cost_area_card.sql

create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle and removed_at is null),
  oo as (select distinct member from dlv_optout where removed_at is null),
  cd as (select * from public.chronic_cycle_days())
  select jsonb_build_object('month', (select max(export_month) from chronic_member), 'refreshed', (select last_at from chronic_member_state where id = 1),
    'carriers', to_jsonb((select public.dlv_carriers())),
    'rows', coalesce(jsonb_agg(jsonb_build_array(rc, rn, h, c, n, mob, rdy, inc, oo, day, active) order by rn, h, c), '[]'::jsonb))
  from (select coalesce(m.risk_carrier, '') rc, coalesce(max(m.risk_carrier_name), '') rn, coalesce(m.policy_holder, '') h, coalesce(m.contract, '') c, count(*) n,
          count(*) filter (where m.has_mobile) mob, count(*) filter (where m.ready + m.partial > 0) rdy,
          count(*) filter (where i.member is not null) inc, count(*) filter (where o.member is not null) oo,
          coalesce(max(d.day), 1) as day, bool_or(m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, d.day) - 1) as active
        from chronic_member m left join inc i on i.member = m.member left join oo o on o.member = m.member left join cd d on d.contract = m.contract
        where m.risk_carrier = any((select public.dlv_carriers())::text[])
        group by 1, 3, 4) t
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
    and (coalesce(f->>'items', '') = '' or (f->>'items' = 'ready' and m.ready + m.partial > 0) or (f->>'items' = 'dispensed' and m.ready + m.partial = 0))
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
    -- (19 Dec 2026, 20c) GlobeMed's net when it is in, else the monthly medicine cost
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or coalesce(m.net, m.monthly_cost) >= (f->>'netMin')::numeric)
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;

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
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

create or replace function public.chronic_member_card(p_member text) returns jsonb
language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'm', (select to_jsonb(m) - 'mobile_masked' || jsonb_build_object('mobile', m.mobile_masked, 'area', public.member_area(m.member)) from chronic_member m where m.member = p_member),
    'meds', coalesce((select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist,
                'mo', l.monthly, 'p', l.unit_price, 'n', l.net) order by l.last_dist desc nulls last, l.med_desc)
              from member_meds l where l.member = p_member
               and l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date - interval '2 months'), '[]'::jsonb),
    'icare', (select jsonb_build_object('d', i.d, 'read_at', i.read_at) from member_icare i where i.member = p_member limit 1),
    'wait', (select q.status from icare_queue q where q.member = p_member and q.ticket = '' and q.status in ('queued', 'taken') limit 1),
    'cases', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'cycle', c.cycle, 'stage', c.stage, 'stage_at', c.stage_at) order by c.cycle desc, c.id desc)
              from dlv_case c where c.member = p_member and c.removed_at is null), '[]'::jsonb),
    'optout', (select jsonb_build_object('reason', o.reason, 'at', o.added_at) from dlv_optout o where o.member = p_member and o.removed_at is null limit 1),
    -- (21e) the team's corrections and their history (mobiles masked)
    'area_fix', (select jsonb_build_object('area', f.area, 'by', f.by_name, 'at', f.at) from member_area_fix f where f.member = p_member),
    'fixes', coalesce((select jsonb_agg(jsonb_build_object('at', g.at, 'by', g.who_name, 'field', g.field, 'old', g.old_value, 'new', g.new_value, 'why', g.reason, 'cases', g.cases) order by g.at desc)
              from (select * from member_fix_log g where g.member = p_member order by g.at desc limit 20) g), '[]'::jsonb))
$$;
