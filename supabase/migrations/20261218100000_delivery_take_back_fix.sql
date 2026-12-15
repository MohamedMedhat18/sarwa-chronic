-- Chronic Delivery v3, A-4 fix (15 Dec 2026): "↩ Take back" failed with 'column reference "n" is ambiguous' – its counter had the same
-- name as dlv_batch.n. Only the names change; the rules are those of 20261218090000. Found by the release test (cancelled transaction).
-- Undo: none needed (the earlier version of this function always failed).
create or replace function public.dlv_take_back(p_cases bigint[], p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids bigint[]; bad text; r record; who text; back_n int := 0;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'Write why the case comes back from the pharmacy'; end if;
  ids := array(select distinct x from unnest(coalesce(p_cases, '{}')) x where x is not null);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if;
  perform 1 from dlv_case where id = any (ids) for update;
  select string_agg('#' || id || ' is ' || stage, ', ') into bad from (select id, stage from dlv_case where id = any (ids) and (stage <> 'at_provider' or batch_id is null) order by id limit 5) s;
  if bad is not null then raise exception 'Only cases sent with “📤 Send to pharmacy” and not yet received can come back: %', bad; end if;
  if (select count(*) from dlv_case where id = any (ids)) <> cardinality(ids) then raise exception 'Some cases were not found'; end if;
  select name into who from profiles where id = auth.uid();
  for r in select c.batch_id, array_agg(c.id order by c.id) as cs from dlv_case c where c.id = any (ids) group by c.batch_id loop
    perform 1 from dlv_batch where id = r.batch_id for update;
    insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, reason)
      select r.batch_id, 'back', who, r.cs, b.n, greatest(0, b.n - cardinality(r.cs)), left(trim(p_reason), 300) from dlv_batch b where b.id = r.batch_id;
    update dlv_batch as b set n = greatest(0, b.n - cardinality(r.cs)) where b.id = r.batch_id;
    back_n := back_n + cardinality(r.cs);
  end loop;
  perform set_config('dlv.batch', '1', true);
  update dlv_case set stage = 'details_confirmed', pharmacy_id = null, batch_id = null, back_reason = left(trim(p_reason), 300) where id = any (ids);
  perform set_config('dlv.batch', '', true);
  return jsonb_build_object('back', back_n);
end $$;
revoke all on function public.dlv_take_back(bigint[], text) from public, anon;
grant execute on function public.dlv_take_back(bigint[], text) to authenticated;
