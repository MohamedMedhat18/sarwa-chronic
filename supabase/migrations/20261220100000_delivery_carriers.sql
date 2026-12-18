-- Chronic Delivery (18 Dec 2026): the delivery cycle works on two Risk Carriers only for now – decided by the team:
-- Sarwa Life Insurance (GlobeMed code 129) and SLI SFP (code 200). The other carriers are hidden from "📋 All chronic" and
-- the New cycle check (nothing is deleted; the GlobeMed data stays as it is).
-- The list is a team setting (section 'dlvCarriers', a list of carrier codes) changed in Admin › Pharmacy portal › Delivery
-- carriers – saved as a settings event like every other setting (who / when kept). No setting saved yet = 129 + 200.
-- An empty list saved by an Admin = every carrier.
-- Undo: drop function public.dlv_carriers(), public.chronic_carriers(); then re-create public.chronic_match, public.chronic_tree and public.chronic_browse from
--   20261219090000_cycle_start_day.sql.

create or replace function public.dlv_carriers() returns text[]
language sql stable security invoker set search_path = public as $$
  select coalesce(
    (select array(select x from jsonb_array_elements_text(case when jsonb_typeof(e.d->'value') = 'array' then e.d->'value' else '[]'::jsonb end) x where x ~ '^\d{1,12}$')
       from events e where e.type = 'settings' and e.d->>'section' = 'dlvCarriers' order by e.seq desc limit 1),
    array['129', '200'])
$$;
revoke all on function public.dlv_carriers() from public, anon;
grant execute on function public.dlv_carriers() to authenticated, service_role;

-- the members the page and the cycle check may show: the same rules as before + the delivery carriers
create or replace function public.chronic_match(f jsonb, p_cycle date) returns setof public.chronic_member
language sql stable security invoker set search_path = public as $$
  with cr as (select public.dlv_carriers() a)
  select m.* from chronic_member m cross join cr left join public.chronic_cycle_days() cd on cd.contract = m.contract
  where (cardinality(cr.a) = 0 or m.risk_carrier = any(cr.a))
    and (coalesce(f->>'ended', '') = 'show' or m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, cd.day))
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

-- the tree: the delivery carriers only; 'carriers' tells the page which list is in force
create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle),
  oo as (select distinct member from dlv_optout where removed_at is null),
  cd as (select * from public.chronic_cycle_days()),
  cr as (select public.dlv_carriers() a)
  select jsonb_build_object('month', (select max(export_month) from chronic_member), 'refreshed', (select last_at from chronic_member_state where id = 1),
    'carriers', (select to_jsonb(a) from cr),
    'rows', coalesce(jsonb_agg(jsonb_build_array(rc, rn, h, c, n, mob, rdy, inc, oo, day, active) order by rn, h, c), '[]'::jsonb))
  from (select coalesce(m.risk_carrier, '') rc, coalesce(max(m.risk_carrier_name), '') rn, coalesce(m.policy_holder, '') h, coalesce(m.contract, '') c, count(*) n,
          count(*) filter (where m.has_mobile) mob, count(*) filter (where m.ready + m.partial > 0) rdy,
          count(*) filter (where i.member is not null) inc, count(*) filter (where o.member is not null) oo,
          coalesce(max(d.day), 1) as day, bool_or(m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, d.day)) as active
        from chronic_member m cross join cr left join inc i on i.member = m.member left join oo o on o.member = m.member left join cd d on d.contract = m.contract
        where cardinality(cr.a) = 0 or m.risk_carrier = any(cr.a)
        group by 1, 3, 4) t
$$;

-- every carrier with its member count, for the Admin list (names and counts only)
create or replace function public.chronic_carriers() returns jsonb
language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_array(rc, rn, n) order by n desc), '[]'::jsonb)
  from (select coalesce(risk_carrier, '') rc, coalesce(max(risk_carrier_name), '') rn, count(*) n from chronic_member group by 1) t
$$;
revoke all on function public.chronic_carriers() from public, anon;
grant execute on function public.chronic_carriers() to authenticated;

-- the member list: each medicine's last dispense date (so the page shows "dispensed 05/12 – not offered" apart from what is
-- ready now), and whether an i-CARE read is waiting for the member (a missing mobile is read from i-CARE at night)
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
        'wait', exists (select 1 from icare_queue q where q.member = pg.member and q.status in ('queued', 'taken')),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;
