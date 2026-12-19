-- 19 Dec 2026 (release 20c) – 📋 All chronic
-- 1. "Net ≥ does not work": GlobeMed's net (Total Price − Copayment) comes with the lines only from tonight's file sync, so every
--    member's net was empty and the filter found nobody. Until the net is in, the member's monthly medicine cost (member_cost:
--    monthly quantity × unit price of the medicines still covered, counted every night) is used. The page says which one it is.
-- 2. The member's area from the pharmacy of their approvals in i-CARE: "Dr. Adel Pharmacy - Kalioub Master Provider" → Kalioub.
-- 3. The list says, for the filter on screen (for example "from today"), how many members to contact and what their medicines cost a month.
-- 4. chronic_member_card(): everything about one member for the member card (opened from the row).
-- Read-only functions; nothing is changed or deleted. Undo: re-run 20261223090000 (chronic_match, chronic_browse) and
--   drop function public.pharm_area(text), public.chronic_areas(), public.chronic_member_card(text).

-- "Dr. Adel Pharmacy - Kalioub Master Provider" → "Kalioub"; "sss pharmacy ( Al Agouza )" → "Al Agouza"; "El Ezaby Master Provider" and "Makka Pharmacies - Master" → null
create or replace function public.pharm_area(p text) returns text
language sql immutable parallel safe set search_path = public as $$
  select nullif(btrim(regexp_replace(
    case when p ~ '\(\s*[^()]*[[:alpha:]][^()]*\)\s*$' then substring(p from '\(\s*([^()]*)\)\s*$')
         when p ~ '\s[-–]\s' then regexp_replace(p, '^.*\s[-–]\s', '')
         else '' end,
    '\s*(master\s+provider|master|provider|branch)\s*$', '', 'i')), '')
$$;

-- the member's area: the area of their newest i-CARE approval that names one
create or replace function public.member_area(p_member text) returns text
language sql stable security invoker set search_path = public as $$
  select public.pharm_area(x->>'prov') from member_icare i
    cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
   where i.member = p_member and public.pharm_area(x->>'prov') is not null order by x->>'date' desc limit 1
$$;
revoke all on function public.member_area(text) from public, anon;
grant execute on function public.member_area(text) to authenticated;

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
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select i.member from member_icare i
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
               exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = x.member) inc from x)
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
        'stage', (select c.stage from dlv_case c where c.cycle = p_cycle and c.member = pg.member order by c.id limit 1),
        'case_id', (select c.id from dlv_case c where c.cycle = p_cycle and c.member = pg.member order by c.id limit 1),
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

-- the areas seen in i-CARE (for the Area box), with how many members each
create or replace function public.chronic_areas() returns jsonb
language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_array(a, n) order by n desc, a), '[]'::jsonb) from (
    select public.pharm_area(x->>'prov') a, count(distinct i.member) n from member_icare i
      cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
     where public.pharm_area(x->>'prov') is not null group by 1 order by 2 desc limit 300) t
$$;
revoke all on function public.chronic_areas() from public, anon;
grant execute on function public.chronic_areas() to authenticated;

-- the member card: the member, their medicines (newest file and the two months before), i-CARE, their delivery cases, opt-out.
-- Security invoker: the same table rules as the list (team members only); the mobile stays masked (📞 opens it, logged).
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
              from dlv_case c where c.member = p_member), '[]'::jsonb),
    'optout', (select jsonb_build_object('reason', o.reason, 'at', o.added_at) from dlv_optout o where o.member = p_member and o.removed_at is null limit 1))
$$;
revoke all on function public.chronic_member_card(text) from public, anon;
grant execute on function public.chronic_member_card(text) to authenticated;
