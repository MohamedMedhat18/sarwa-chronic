-- The cost of a medicine for one month (28 Dec 2026).
-- "Monthly" in the GlobeMed files is not a quantity: it is 1 on every one of the 323,962 lines ("each month"), while "Quantity"
-- (2 boxes, 3 strips, 30 tablets) lasts 30 days. The old rule, monthly × unit price, was therefore the price of ONE unit.
-- Checked on production: quantity × unit price is 1.03 × GlobeMed's own net (before the copayment); the sum of the members is
-- 85.8 million EGP a month against a net of 87.2 million, the old rule gave 53.4 million.
-- After applying: run both counts once, then chronic_member_refresh() (it copies the member's cost), or wait for the night.
-- Only the two nightly counts change. No table, no line of a member and no saved answer or estimate is changed.
create or replace function public.med_month_cost(p_qty numeric, p_price numeric, p_months numeric) returns numeric
language sql immutable parallel safe as $$
  select case when p_qty > 0 and p_price > 0 then p_qty * p_price / greatest(coalesce(p_months, 1), 1) end   -- null = not known, never 0
$$;
revoke all on function public.med_month_cost(numeric, numeric, numeric) from public, anon;
grant execute on function public.med_month_cost(numeric, numeric, numeric) to authenticated, service_role;

create or replace function public.refresh_member_cost_all() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  create temp table _mc on commit drop as
    select member, round(coalesce(sum(public.med_month_cost(qty, unit_price, monthly)), 0), 2) cost, count(*) lines, max(policy_holder) holder, max(contract) contract
    from public.member_meds where cov_end >= current_date group by member;
  insert into public.member_cost as c (member, monthly_cost, active_lines, holder, contract, updated_at)
  select member, cost, lines, holder, contract, now() from _mc
  on conflict (member) do update set monthly_cost = excluded.monthly_cost, active_lines = excluded.active_lines, holder = excluded.holder, contract = excluded.contract, updated_at = now();
  get diagnostics n = row_count;
  delete from public.member_cost m where not exists (select 1 from _mc where _mc.member = m.member);   -- no active medicine any more
  return n;
end $$;
revoke all on function public.refresh_member_cost_all() from public, anon, authenticated;

create or replace function public.refresh_med_cost() returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  create temp table _m on commit drop as
    select med_code, round(percentile_cont(0.5) within group (order by public.med_month_cost(qty, unit_price, monthly))::numeric, 2) c, count(*)::int cnt
    from member_meds where qty > 0 and unit_price > 0 and med_code is not null group by med_code;
  insert into med_cost (med_code, monthly_cost, members, updated_at) select med_code, c, cnt, now() from _m
  on conflict (med_code) do update set monthly_cost = excluded.monthly_cost, members = excluded.members, updated_at = now();
  get diagnostics n = row_count;
  delete from med_cost m where not exists (select 1 from _m where _m.med_code = m.med_code);   -- no priced quantity any more: not known, not the old figure
  return n;
end $$;
revoke all on function public.refresh_med_cost() from public, anon, authenticated;
