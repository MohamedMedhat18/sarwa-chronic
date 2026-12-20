-- 20 Dec 2026 (release 21k): the user's decision of 20 Dec (night)
--   * Remove and Restore a delivery case: ADMIN only (before: supervisor too)
--   * 🗑 Delete forever (test cases): only a case that is already removed, only an admin, typed DELETE + a reason. Erases the case,
--     its history (dlv_event), its links, its i-CARE pulls and its WhatsApp rows (queued or sent); the portal function then deletes the
--     files (approval / EOB). One audit line stays in dlv_admin_log: who, when, case #, why, what was erased (counts, no member data).
-- Undo: none for deleted rows (that is the point); the functions can be dropped.

create or replace function public.dlv_is_admin() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and active and role = 'admin')
$$;
revoke all on function public.dlv_is_admin() from public, anon;
grant execute on function public.dlv_is_admin() to authenticated;

create or replace function public.dlv_case_remove(p_case bigint, p_reason text) returns public.dlv_case
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; why text := left(btrim(coalesce(p_reason, '')), 300); n_wa int; n_pull int;
begin
  if not public.dlv_is_admin() then raise exception 'Only an admin removes a case'; end if;
  if length(why) < 3 then raise exception 'Write why the case is removed'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.removed_at is not null then raise exception 'This case is already removed'; end if;
  -- its place in a pharmacy batch (sent, not received yet) is given back
  if c.stage = 'at_provider' and c.batch_id is not null then
    perform 1 from dlv_batch where id = c.batch_id for update;
    insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, reason)
      select b.id, 'back', me, array[c.id], b.n, greatest(0, b.n - 1), 'case removed: ' || why from dlv_batch b where b.id = c.batch_id;
    update dlv_batch set n = greatest(0, n - 1) where id = c.batch_id;
  end if;
  perform set_config('dlv.remove', '1', true);
  perform set_config('dlv.actor', left(coalesce(me, 'manager'), 120), true);
  update dlv_case set removed_stage = stage, stage = 'cancelled', cancel_reason = coalesce(cancel_reason, 'Removed: ' || why),
         removed_at = now(), removed_by = coalesce(me, '?'), removed_reason = why, urgent = false
   where id = c.id returning * into c;
  perform set_config('dlv.remove', '', true);
  perform set_config('dlv.actor', '', true);
  update wa_outbox set status = 'cancelled', error = 'case removed by ' || coalesce(me, '?')
   where ref like 'dlv:' || c.id || ':%' and status = 'queued';
  get diagnostics n_wa = row_count;
  update icare_pull set status = 'cancelled', done_at = now(), decided_by = coalesce(me, '?'), error = 'case removed' where case_id = c.id and status = 'queued';
  get diagnostics n_pull = row_count;
  update icare_pull set status = 'cancel', decided_by = coalesce(me, '?'), decided_at = now() where case_id = c.id and status = 'waiting';   -- the PC presses ✗
  update dlv_link set revoked_at = now() where case_id = c.id and revoked_at is null;
  insert into dlv_event (case_id, actor, actor_name, changes)
  values (c.id, auth.uid(), coalesce(me, '?'), jsonb_build_object('removed', jsonb_build_array(c.removed_stage, why), 'stopped', jsonb_build_object('whatsapp', n_wa, 'pull', n_pull)));
  insert into dlv_admin_log (actor, actor_name, what, ref, changes)
  values (auth.uid(), coalesce(me, '?'), 'delivery case removed', c.id, jsonb_build_object('stage', c.removed_stage, 'reason', why, 'member', '…' || right(c.member, 4)));
  return c;
end $$;
revoke all on function public.dlv_case_remove(bigint, text) from public, anon;
grant execute on function public.dlv_case_remove(bigint, text) to authenticated;

create or replace function public.dlv_case_restore(p_case bigint) returns public.dlv_case
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; was text;
begin
  if not public.dlv_is_admin() then raise exception 'Only an admin restores a case'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is null then raise exception 'This case is not removed'; end if;
  if exists (select 1 from dlv_case x where x.id <> c.id and x.cycle = c.cycle and x.member = c.member and lower(x.provider) = lower(c.provider) and x.removed_at is null) then
    raise exception 'A newer case exists for this member and month (#%) – remove that one first',
      (select x.id from dlv_case x where x.id <> c.id and x.cycle = c.cycle and x.member = c.member and lower(x.provider) = lower(c.provider) and x.removed_at is null limit 1);
  end if;
  was := coalesce(c.removed_stage, 'cancelled');
  perform set_config('dlv.remove', '1', true);
  perform set_config('dlv.actor', left(coalesce(me, 'manager'), 120), true);
  update dlv_case set stage = was, cancel_reason = case when was = 'cancelled' then cancel_reason else null end,
         removed_at = null, removed_by = null, removed_reason = null, removed_stage = null
   where id = c.id returning * into c;
  perform set_config('dlv.remove', '', true);
  perform set_config('dlv.actor', '', true);
  insert into dlv_event (case_id, actor, actor_name, changes) values (c.id, auth.uid(), coalesce(me, '?'), jsonb_build_object('restored', jsonb_build_array(null, was)));
  insert into dlv_admin_log (actor, actor_name, what, ref, changes) values (auth.uid(), coalesce(me, '?'), 'delivery case restored', c.id, jsonb_build_object('stage', was));
  return c;
end $$;
revoke all on function public.dlv_case_restore(bigint) from public, anon;
grant execute on function public.dlv_case_restore(bigint) to authenticated;

-- called only by the portal function (service role), which checked the caller is an admin; p_actor is checked again here
create or replace function public.dlv_case_purge(p_case bigint, p_reason text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; why text := left(btrim(coalesce(p_reason, '')), 300); paths text[]; n_ev int; n_ln int; n_pl int; n_wa int;
begin
  select name into me from profiles where id = p_actor and active and role = 'admin';
  if me is null then raise exception 'Only an admin deletes a case forever'; end if;
  if length(why) < 3 then raise exception 'Write why the case is deleted'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.removed_at is null then raise exception 'Remove the case first – only a removed case can be deleted forever'; end if;
  select array_agg(distinct p) filter (where p is not null and p <> '') into paths from (
    select c.approval_path p union all select eob_path from icare_pull where case_id = c.id
    union all select media_path from wa_outbox where ref like 'dlv:' || c.id || ':%') x;
  delete from wa_outbox where ref like 'dlv:' || c.id || ':%'; get diagnostics n_wa = row_count;
  delete from icare_pull where case_id = c.id; get diagnostics n_pl = row_count;
  delete from dlv_link where case_id = c.id; get diagnostics n_ln = row_count;
  delete from dlv_event where case_id = c.id; get diagnostics n_ev = row_count;
  update dlv_batch_log set cases = array_remove(cases, c.id) where c.id = any (cases);
  delete from dlv_case where id = c.id;
  insert into dlv_admin_log (actor, actor_name, what, ref, changes)
  values (p_actor, me, 'delivery case deleted forever', c.id, jsonb_build_object('reason', why, 'cycle', c.cycle, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'files', coalesce(array_length(paths, 1), 0)));
  return jsonb_build_object('case', c.id, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'paths', coalesce(to_jsonb(paths), '[]'::jsonb));
end $$;
revoke all on function public.dlv_case_purge(bigint, text, uuid) from public, anon, authenticated;
grant execute on function public.dlv_case_purge(bigint, text, uuid) to service_role;
