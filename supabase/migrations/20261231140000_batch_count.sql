-- 22b (21 Dec 2026): the pharmacy's cases of a day are COUNTED, not added up by hand.
-- Found in the dry run of 22a: the batch of 22/12 said 5, one case was there. Removing a case gave its place back only while the pharmacy
-- had not received it yet; a case removed later (or cancelled) stayed in the count, so a pharmacy with a daily limit could look full.
-- Now, after any change of the cases, the number of each touched batch = its cases that are not removed and not cancelled.
-- "Send to pharmacy" and "Take back" keep their own rules and log; their result is the same number.
-- Undo: drop trigger dlv_case_batch_upd on dlv_case; drop trigger dlv_case_batch_del on dlv_case; drop function dlv_case_batch_count();
create or replace function public.dlv_case_batch_count() returns trigger
language plpgsql security definer set search_path = public as $$
declare ids bigint[]; b bigint;
begin
  if tg_op = 'DELETE' then
    select array_agg(distinct o.batch_id order by o.batch_id) into ids from was_rows o where o.batch_id is not null;
  else
    select array_agg(distinct x.b order by x.b) into ids from now_rows n join was_rows o on o.id = n.id cross join lateral (values (o.batch_id), (n.batch_id)) x(b)
     where x.b is not null and (n.batch_id is distinct from o.batch_id or n.removed_at is distinct from o.removed_at or (n.stage = 'cancelled') is distinct from (o.stage = 'cancelled'));
  end if;
  foreach b in array coalesce(ids, '{}') loop
    perform 1 from dlv_batch where id = b for update;   -- first the lock, then the count: two people at once cannot leave an old number
    update dlv_batch set n = (select count(*) from dlv_case c where c.batch_id = b and c.removed_at is null and c.stage <> 'cancelled') where id = b;
  end loop;
  return null;
end $$;
revoke all on function public.dlv_case_batch_count() from public, anon, authenticated;
drop trigger if exists dlv_case_batch_upd on public.dlv_case;
create trigger dlv_case_batch_upd after update on public.dlv_case referencing old table as was_rows new table as now_rows for each statement execute function public.dlv_case_batch_count();
drop trigger if exists dlv_case_batch_del on public.dlv_case;
create trigger dlv_case_batch_del after delete on public.dlv_case referencing old table as was_rows for each statement execute function public.dlv_case_batch_count();

-- the numbers that are wrong today, once (kept in the admin log)
with t as (select b.id, b.n was, (select count(*) from dlv_case c where c.batch_id = b.id and c.removed_at is null and c.stage <> 'cancelled')::int real from dlv_batch b),
     u as (update dlv_batch b set n = t.real from t where t.id = b.id and t.real <> t.was returning b.id, t.was, t.real)
insert into dlv_admin_log (actor_name, what, ref, changes) select 'migration 22b', 'pharmacy day count corrected', u.id, jsonb_build_object('n', jsonb_build_array(u.was, u.real)) from u;
