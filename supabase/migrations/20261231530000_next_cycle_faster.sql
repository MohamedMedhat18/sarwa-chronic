-- 29 Dec 2026: the groups of the next cycle, faster – the same rule and the same numbers as 28j (20261231490000).
-- The read took 3–6 s and was stopped at 8 s now and then ("Could not read the groups of the next cycle"). It asked the same things again for
-- each of 48,000 lines and for each member. Now: the days once per contract, "dispensed / partly" once per line, the live state only for the
-- lines that have one, the state a second time only when the member's day moved, and a pair of days once.
-- One function, only read: no table, row, right or setting is changed. Undo: run the chronic_next of 20261231490000 again.
begin;
create or replace function public.chronic_next(p_cycle date)
returns table (member text, next_day date, chk_day date, act int, disp int, part int, ren int, exp int, offer int, cost numeric, cost_ren numeric, cost_exp numeric, disp_at date, seg text)
language sql stable security invoker set search_path = public as $$
  with em as materialized (select (max(export_month) || '-01')::date d, public.cairo_today() t, p_cycle > (max(export_month) || '-01')::date later, (p_cycle + interval '1 month')::date nc from chronic_member),
  -- the days of a contract, once per contract (not once per member)
  cd as materialized (select c.contract, public.cycle_start_of(p_cycle, c.day) nd, public.cycle_start_of(em.nc, c.day) nn from public.chronic_cycle_days() c cross join em),
  mb as materialized (select c.member, coalesce(cd.nd, public.cycle_start_of(p_cycle, null)) nd, coalesce(cd.nn, public.cycle_start_of(em.nc, null)) nn
        from chronic_member c cross join em left join cd on cd.contract = c.contract where c.risk_carrier = any((select public.dlv_carriers())::text[])),
  -- the lines, with "dispensed" and "partly" read once per line; the live state only where there is one (without it the status is GlobeMed's)
  l0 as materialized (select r.member, r.nd, r.nn, r.cov_start, r.cov_end, r.last_dist, r.icare_date, r.live, r.st0, r.amt, r.s ilike '%totally%' tot, r.s ilike '%partial%' par
        from (select mb.member, mb.nd, mb.nn, m.cov_start, m.cov_end, m.last_dist, v.icare_date, v.live, public.med_next_state(m.cov_start, m.cov_end, m.last_dist, em.d, mb.nd, mb.nn, em.t) st0,
                coalesce(case when v.live is null then m.status else public.med_status_live(m.status, m.last_dist, v.live, v.icare_date) end, '') s,
                coalesce(nullif(m.net, 0), public.med_month_cost(m.qty, m.unit_price, m.monthly), 0) amt
              from mb join member_meds m on m.member = mb.member cross join em left join member_med_live v on v.member = m.member and v.med_code = m.med_code
              where m.last_dist >= em.d - interval '2 months') r),
  d0 as materialized (select l0.member, max(l0.nd) nd, count(*) filter (where st0 = 'active' and not tot) > 0 open, max(last_dist) filter (where st0 = 'active' and (em.later or not tot)) ld
        from l0 cross join em group by l0.member),
  -- the same two days give the same answer: asked once per pair
  k1 as materialized (select nd, ld, public.cycle_day_in(nd, ld) x from (select distinct nd, ld from d0 where open and ld is not null) q),
  d as materialized (select d0.member, d0.open, k1.x gd from d0 left join k1 on d0.open and k1.nd = d0.nd and k1.ld = d0.ld),
  l as (select l0.*, d.open, coalesce(d.gd, l0.nd) cday, case when d.gd is null or d.gd = l0.nd then l0.st0 else public.med_next_state(l0.cov_start, l0.cov_end, l0.last_dist, em.d, d.gd, l0.nn, em.t) end st
        from l0 join d on d.member = l0.member cross join em),
  g as materialized (select l.member, max(l.cday) cday, max(l.nd) nd0, bool_or(l.open) open, max(last_dist) filter (where st = 'active' and (em.later or not tot)) ld,
          count(*) filter (where st = 'active')::int act, count(*) filter (where st = 'active' and tot)::int disp,
          count(*) filter (where st = 'active' and par)::int part, count(*) filter (where st = 'renewal')::int ren, count(*) filter (where st in ('expired', 'stopped'))::int exp,
          coalesce(sum(amt) filter (where st = 'active'), 0) cost, coalesce(sum(amt) filter (where st = 'renewal'), 0) cost_ren, coalesce(sum(amt) filter (where st in ('expired', 'stopped')), 0) cost_exp,
          max(case when live = 'approved' then icare_date else last_dist end) filter (where st = 'active' and tot) disp_at
        from l cross join em group by l.member),
  k2 as materialized (select nd0, ld, public.cycle_day_in(nd0, ld) x from (select distinct nd0, ld from g where open and ld is not null) q)
  select g.member, coalesce(k2.x, g.cday), g.cday, g.act, g.disp, g.part, g.ren, g.exp, case when em.later then g.act else g.act - g.disp end, g.cost, g.cost_ren, g.cost_exp, g.disp_at,
         case when g.act = 0 then null when g.disp = g.act then 'done' when g.disp = 0 and g.part = 0 then 'todo' else 'part' end
  from g cross join em left join k2 on g.open and k2.nd0 = g.nd0 and k2.ld = g.ld
$$;
notify pgrst, 'reload schema';
commit;
