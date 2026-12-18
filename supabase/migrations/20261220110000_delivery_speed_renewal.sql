-- Chronic Delivery (18 Dec 2026, after 20261220100000): two fixes seen live the same evening.
-- 1. Speed: the carrier list joined into the member query made "All members" take about 4 s (the page timed out). The list is
--    now read once per query ((select public.dlv_carriers()), an init plan) - about 0.1 s again. An empty Admin list now
--    returns every carrier code, so the filter is always "carrier = any(list)".
-- 2. A contract that ends the day before the member's cycle starts is the yearly renewal day (SLI SFP: ends 05/01/2027,
--    Starting Day 6, January cycle from 06/01) - it is shown as active; the New cycle check asks a person to check the renewal.
-- Undo: re-create the three functions from 20261220100000_delivery_carriers.sql.

create or replace function public.dlv_carriers() returns text[]
language sql stable security invoker set search_path = public as $$
  with s as (select coalesce(
    (select array(select x from jsonb_array_elements_text(case when jsonb_typeof(e.d->'value') = 'array' then e.d->'value' else '[]'::jsonb end) x where x ~ '^\d{1,12}$')
       from events e where e.type = 'settings' and e.d->>'section' = 'dlvCarriers' order by e.seq desc limit 1),
    array['129', '200']) a)
  select case when cardinality(s.a) > 0 then s.a else array(select distinct m.risk_carrier from chronic_member m where m.risk_carrier is not null) end from s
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
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
$$;

create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle),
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
