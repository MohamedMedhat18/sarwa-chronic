-- Chronic Delivery v3, A-2 (16 Dec 2026): "📋 All chronic" on the 🚚 Chronic delivery page – browse every member of the newest
-- GlobeMed file by Risk Carrier → Policy holder → Contract, search, filter, page through, select. All three functions run as the
-- signed-in person (security invoker: the row rules of chronic_member, member_meds, dlv_case and dlv_optout apply) and only read.
-- The selection goes into the same check as "New cycle" (limits, coverage, dispensed, mobile, opt-out) before any case is made.
-- Masked mobiles only – a full number still comes only from member_mobile() (one member, a reason, logged).
-- Undo: drop function public.chronic_tree(date), public.chronic_browse(jsonb, date, int, int), public.chronic_ids(jsonb, date, int),
--   public.chronic_match(jsonb, date), public.like_esc(text);

create or replace function public.like_esc(t text) returns text language sql immutable as $$
  select replace(replace(replace(coalesce(t, ''), '\', '\\'), '%', '\%'), '_', '\_')
$$;

-- the members that match a filter { carrier, holder, contract, q, provider, medicine, mobile: yes|no, items: ready|dispensed,
-- cycle: in|out (has a case in the delivery month p_cycle), optout: yes|no }
create or replace function public.chronic_match(f jsonb, p_cycle date) returns setof public.chronic_member
language sql stable security invoker set search_path = public as $$
  select m.* from chronic_member m
  where (coalesce(f->>'carrier', '') = '' or m.risk_carrier = f->>'carrier')
    and (coalesce(f->>'holder', '') = '' or m.policy_holder = f->>'holder')
    and (coalesce(f->>'contract', '') = '' or m.contract = f->>'contract')
    and (coalesce(btrim(f->>'provider'), '') = '' or m.provider ilike '%' || public.like_esc(btrim(f->>'provider')) || '%')
    and (coalesce(btrim(f->>'q'), '') = ''
         or m.member = regexp_replace(f->>'q', '\D', '', 'g') or m.contract = regexp_replace(f->>'q', '\D', '', 'g') or m.principal_id = btrim(f->>'q')
         or m.member_name ilike '%' || public.like_esc(btrim(f->>'q')) || '%' or m.policy_holder ilike '%' || public.like_esc(btrim(f->>'q')) || '%')
    and (coalesce(f->>'mobile', '') = '' or m.has_mobile = (f->>'mobile' = 'yes'))
    and (coalesce(f->>'items', '') = '' or (f->>'items' = 'ready' and m.ready + m.partial > 0) or (f->>'items' = 'dispensed' and m.ready + m.partial = 0))
    -- one pass over this month's medicine lines (a check per member took 8.7 s)
    and (coalesce(btrim(f->>'medicine'), '') = '' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date and l.med_desc ilike '%' || public.like_esc(btrim(f->>'medicine')) || '%'))
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
$$;

-- the tree: one compact row per contract [carrier, carrier name, holder, contract, members, with a mobile, items ready, in the cycle, opted out]
create or replace function public.chronic_tree(p_cycle date) returns jsonb
language sql stable security invoker set search_path = public as $$
  with inc as (select distinct member from dlv_case where cycle = p_cycle),
  oo as (select distinct member from dlv_optout where removed_at is null)
  select jsonb_build_object('month', (select max(export_month) from chronic_member), 'refreshed', (select last_at from chronic_member_state where id = 1),
    'rows', coalesce(jsonb_agg(jsonb_build_array(rc, rn, h, c, n, mob, rdy, inc, oo) order by rn, h, c), '[]'::jsonb))
  from (select coalesce(m.risk_carrier, '') rc, coalesce(max(m.risk_carrier_name), '') rn, coalesce(m.policy_holder, '') h, coalesce(m.contract, '') c, count(*) n,
          count(*) filter (where m.has_mobile) mob, count(*) filter (where m.ready + m.partial > 0) rdy,
          count(*) filter (where i.member is not null) inc, count(*) filter (where o.member is not null) oo
        from chronic_member m left join inc i on i.member = m.member left join oo o on o.member = m.member
        group by 1, 3, 4) t
$$;

-- one page of members (at most 200) + how many match; each row with its medicines this month, the case of p_cycle and the opt-out
create or replace function public.chronic_browse(f jsonb, p_cycle date, p_offset int, p_limit int) returns jsonb
language sql stable security invoker set search_path = public as $$
  with x as (select * from public.chronic_match(f, p_cycle)),
  pg as (select * from x order by member_name nulls last, member offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 200))
  select jsonb_build_object('total', (select count(*) from x),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('member', pg.member, 'name', pg.member_name, 'relation', pg.relation, 'gender', pg.gender, 'age', pg.age,
        'carrier', pg.risk_carrier_name, 'holder', pg.policy_holder, 'contract', pg.contract, 'provider', pg.provider, 'lines', pg.lines, 'ready', pg.ready,
        'dispensed', pg.dispensed, 'partial', pg.partial, 'cost', pg.monthly_cost, 'cov_end', pg.cov_end_max, 'contract_expiry', pg.contract_expiry,
        'has_mobile', pg.has_mobile, 'mobile', pg.mobile_masked, 'mobile_src', pg.mobile_src, 'icare_at', pg.icare_read_at,
        'stage', (select c.stage from dlv_case c where c.cycle = p_cycle and c.member = pg.member order by c.id limit 1),
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

-- "select all that match": the cards (at most p_max, never more than 3,000 – one cycle run) + how many match
create or replace function public.chronic_ids(f jsonb, p_cycle date, p_max int) returns jsonb
language sql stable security invoker set search_path = public as $$
  with x as (select member, member_name from public.chronic_match(f, p_cycle))
  select jsonb_build_object('total', (select count(*) from x),
    'ids', coalesce((select jsonb_agg(member) from (select member from x order by member_name nulls last, member limit least(greatest(coalesce(p_max, 3000), 1), 3000)) y), '[]'::jsonb))
$$;

revoke all on function public.chronic_match(jsonb, date) from public, anon;
revoke all on function public.chronic_tree(date) from public, anon;
revoke all on function public.chronic_browse(jsonb, date, int, int) from public, anon;
revoke all on function public.chronic_ids(jsonb, date, int) from public, anon;
grant execute on function public.chronic_match(jsonb, date) to authenticated;
grant execute on function public.chronic_tree(date) to authenticated;
grant execute on function public.chronic_browse(jsonb, date, int, int) to authenticated;
grant execute on function public.chronic_ids(jsonb, date, int) to authenticated;
