-- 19 Dec 2026 (delivery feedback 2): filters for VIP members (GlobeMed Staff Code) and for the member's monthly risk net
-- (Total Price − Copayment), both read from the GlobeMed files by Sync-ChronicHistory.ps1 (sent with every line from the next night run).
-- Undo: the two columns can stay (empty is harmless); re-run 20261220120000 to put chronic_match / chronic_browse back.
alter table public.member_meds add column if not exists staff_code text, add column if not exists net numeric;
create index if not exists member_meds_staff on public.member_meds (upper(btrim(staff_code))) where staff_code is not null;
-- the net filter reads two months of lines (~230,000): from the index alone, 2 s → 0.75 s (measured)
create index if not exists member_meds_dist_net on public.member_meds (last_dist) include (member, net, staff_code);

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
    -- (19 Dec 2026) the member's monthly risk net (Total Price − Copayment of each medicine's newest line, lines of the last two months)
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date - interval '1 month'
         group by l.member having sum(coalesce(l.net, 0)) >= (f->>'netMin')::numeric))
    -- (19 Dec 2026) VIP: one or more Staff Codes (comma, space or new line between them)
    and (coalesce(btrim(f->>'staff'), '') = '' or m.member in (select l.member from member_meds l
         where upper(btrim(l.staff_code)) = any(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;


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
        'net', (select round(sum(coalesce(l.net, 0))) from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date - interval '1 month'),
        'staff', (select l.staff_code from member_meds l where l.member = pg.member and coalesce(l.staff_code, '') <> '' order by l.last_dist desc nulls last limit 1),
        'optout', exists (select 1 from dlv_optout o where o.member = pg.member and o.removed_at is null),
        'wait', exists (select 1 from icare_queue q where q.member = pg.member and q.status in ('queued', 'taken')),
        'pharm', (select x->>'prov' from member_icare i cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
                  where i.member = pg.member and coalesce(x->>'prov', '') <> '' order by x->>'date' desc limit 1),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

