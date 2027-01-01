-- 1 Jan 2027 (34b, fix): the list of delivery days reads "No delivery on" the same way as the member's page.
-- The live setting has all seven weekdays ticked. The page (closedOf, 22m) takes that as a mistake and closes only Friday;
-- dlv_day_why took it word for word, so no case had a free day and the bot never asked for one (trial case 207).
-- Only this function changes; nothing is sent or changed by it. Undo: run dlv_day_why from 20270101030000 again.
create or replace function public.dlv_day_why(c public.dlv_case, d date, p_at timestamptz, p_near boolean) returns text language plpgsql stable security definer set search_path = public as $$
declare o jsonb := dlv_offer_cfg(); b jsonb; pv dlv_provider; today date := (p_at at time zone 'Africa/Cairo')::date; s date := coalesce(c.cycle_start, c.cycle); x date; n int := 0; big int; lead numeric; need numeric;
begin
  if d is null then return 'no day'; end if;
  if d <= today then return 'the day has passed or is today'; end if;
  if d < s or d >= (s + interval '1 month')::date then return 'outside the cycle of the member'; end if;
  x := dlv_dispense_day(c); if x is not null and d < x then return 'before the dispense day (' || to_char(x, 'DD/MM') || ')'; end if;
  select min(left(i.v->>'cov_end', 10)::date) into x from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality i(v, k)
    where (coalesce(jsonb_array_length(c.chosen), 0) = 0 or c.chosen @> to_jsonb(i.k - 1)) and nullif(i.v->>'cov_end', '') is not null;
  if d > x then return 'after the end of an approval (' || to_char(x, 'DD/MM') || ')'; end if;
  if (case when jsonb_typeof(o->'closedDays') = 'array' and not o->'closedDays' @> '[0, 1, 2, 3, 4, 5, 6]'::jsonb then o->'closedDays' else '[5]'::jsonb end) @> to_jsonb(extract(dow from d)::int) then return 'no delivery on that weekday'; end if;
  b := dlv_batch_cfg(); big := greatest(1, least(500, coalesce((b->>'big')::int, 40)));
  if c.pref_pharmacy is not null then
    select * into pv from dlv_provider where id = c.pref_pharmacy;
    if pv.id is null or not pv.active then return 'the pharmacy is not active on the portal'; end if;
    if not (extract(dow from d)::smallint = any (pv.work_days)) then return 'the pharmacy does not work that day'; end if;
    if d = any (pv.holidays) then return 'the pharmacy is closed that day'; end if;
    select t.n into n from dlv_batch t where t.provider_id = pv.id and t.day = d; n := coalesce(n, 0);
    if pv.daily_cap is not null and n + 1 > pv.daily_cap then return 'the pharmacy is full that day'; end if;
  end if;
  lead := extract(epoch from ((d::timestamp at time zone 'Africa/Cairo') - p_at)) / 3600;
  need := case when n + 1 > big then greatest(0, least(168, coalesce((b->>'bigLeadH')::numeric, 48))) else greatest(0, least(168, coalesce((b->>'smallLeadH')::numeric, 24))) end;
  if lead < need and not (p_near and n + 1 <= big and d = today + 1 and coalesce(c.mtype, '') in ('posted', 'partial')) then return 'too near: the pharmacy needs ' || need || ' hours'; end if;
  return '';
end $$;
