-- 18 Dec 2026 (delivery test feedback)
-- 1. Speed: every "members read …" rule called is_member() / is_psp_mgr() / auth.uid() once per ROW (10,000 rows = 10,000 checks:
--    the All chronic tree 1.7 s, the list 1.8 s). Written as (select …) Postgres checks it once per query (0.16 s / 0.19 s, measured
--    as a signed-in team member). The rules themselves do not change: the same functions, the same tables, the same commands.
do $$ declare r record; q text; c text; n int := 0;
begin
  for r in select * from pg_policies where schemaname = 'public' loop
    q := r.qual; c := r.with_check;
    if q is not null and q !~* 'select' then q := regexp_replace(regexp_replace(q, '\m(is_member|is_psp_mgr)\(\)', '(select public.\1())', 'g'), 'auth\.uid\(\)', '(select auth.uid())', 'g'); end if;
    if c is not null and c !~* 'select' then c := regexp_replace(regexp_replace(c, '\m(is_member|is_psp_mgr)\(\)', '(select public.\1())', 'g'), 'auth\.uid\(\)', '(select auth.uid())', 'g'); end if;
    if q is distinct from r.qual or c is distinct from r.with_check then
      execute format('alter policy %I on public.%I', r.policyname, r.tablename)
        || case when q is not null then format(' using (%s)', q) else '' end || case when c is not null then format(' with check (%s)', c) else '' end;
      n := n + 1;
    end if;
  end loop;
  raise notice 'rules checked once per query: %', n;
end $$;

-- 2. All chronic: filter by the day the member dispenses (the day of the month GlobeMed dispenses each line, last_dist) and by
--    the area / pharmacy branch of the member's latest approvals in i-CARE (Snapshot; members read so far only)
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
$$;

-- 3. the list shows the pharmacy branch of the member's latest approval in i-CARE (Snapshot), when read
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
        'pharm', (select x->>'prov' from member_icare i cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
                  where i.member = pg.member and coalesce(x->>'prov', '') <> '' order by x->>'date' desc limit 1),
        'meds', (select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist) order by l.med_desc)
                 from member_meds l where l.member = pg.member and l.last_dist >= (pg.export_month || '-01')::date))
      order by pg.member_name nulls last, pg.member) from pg), '[]'::jsonb))
$$;

-- 4. the pharmacy branches seen in i-CARE (for the Area box), with how many members each
create or replace function public.chronic_pharmacies() returns jsonb
language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_array(p, n) order by n desc, p), '[]'::jsonb) from (
    select x->>'prov' p, count(distinct i.member) n from member_icare i
      cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
     where coalesce(x->>'prov', '') <> '' group by 1 order by 2 desc limit 500) t
$$;
revoke all on function public.chronic_pharmacies() from public, anon;
grant execute on function public.chronic_pharmacies() to authenticated;
