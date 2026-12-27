-- 27 Dec 2026: PSP medicines now bring their GlobeMed code into the delivery case. A case with a coded AND an uncoded medicine must not
-- look at the coded one only when it works out the dispense day: by the codes only when every medicine has one, else all lines of the member, as before.
-- The member page (member/index.ts, dueOf) has the same rule. One function, one condition added; cases whose medicines all have codes do not change.
-- Undo: create dlv_globemed_day again from 20261231240000_pull_dispense_day_hours.sql.
create or replace function public.dlv_globemed_day(c public.dlv_case) returns date language sql stable security definer set search_path = public as $$
  with codes as (select i->>'med_code' code from jsonb_array_elements(case when jsonb_typeof(c.items) = 'array' then c.items else '[]'::jsonb end) i where coalesce(i->>'med_code', '') <> ''),
       g as (select max(l.last_dist) d from member_meds l
              where l.member = c.member and l.last_dist is not null and (not exists (select 1 from codes) or l.med_code in (select code from codes)
                   or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(c.items) = 'array' then c.items else '[]'::jsonb end) u where coalesce(u->>'med_code', '') = ''))),
       w as (select coalesce(c.cycle_start, c.cycle) s, (coalesce(c.cycle_start, c.cycle) + interval '1 month')::date - 1 e)
  select case when g.d is null then null
              when g.d between w.s and w.e then g.d
              else (select x::date from generate_series(w.s::timestamp, w.e::timestamp, interval '1 day') x
                     where extract(day from x) = least(extract(day from g.d), extract(day from (date_trunc('month', x) + interval '1 month - 1 day'))) order by x limit 1) end
    from g, w
$$;
revoke all on function public.dlv_globemed_day(public.dlv_case) from public, anon;
grant execute on function public.dlv_globemed_day(public.dlv_case) to authenticated, service_role;
