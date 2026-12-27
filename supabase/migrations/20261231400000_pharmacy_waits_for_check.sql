-- 27 Dec 2026: while our team has a question on an approval, the pharmacy does not dispense on it.
-- Before, an approval that was not confirmed, or that came out on another pharmacy, looked to the pharmacy like "no withdrawal of ours": it was asked to
-- make and upload its own – a second approval for the same member. And after a case moved to another pharmacy, the first pharmacy's approval let the new one dispense.
-- The portal function (provider/index.ts, apprHold) says it first; this is the same rule in the database.
-- And at the source, so that nobody is stuck: a moved case makes a question of every approval of the first pharmacy (also items_changed and 'here'),
-- moving it back ends that question, an answer looks at the case's pharmacy, and two open questions no longer block each other's answer.
-- Three functions, only these lines changed; no table, no row.
-- Undo: create dlv_provider_step again from 20261231150000, dlv_case_pull_sync from 20261231130000, icare_pull_resolve from 20261231390000.
create or replace function public.dlv_provider_step(p_case bigint, p_provider bigint, p_to text, p_missing jsonb, p_fail text, p_actor text)
returns public.dlv_case language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; allowed text[];
begin
  select * into pv from dlv_provider where id = p_provider and active;
  if pv.id is null then raise exception 'This pharmacy cannot use the portal now'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or not (case when c.pharmacy_id is not null then c.pharmacy_id = pv.id else dlv_prov_key(c.provider) = any (pv.match_keys) end) then
    raise exception 'Case not found';
  end if;
  allowed := case when pv.delivers then array['received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivered', 'delivery_failed']
                  else array['received', 'preparing', 'item_missing', 'ready', 'dispensed'] end;
  if not (p_to = any (allowed)) or c.stage not in ('at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivery_failed') then
    raise exception 'Not allowed from the portal: % → %', c.stage, p_to;
  end if;
  if c.stage = 'delivery_failed' and p_to <> 'out_for_delivery' then raise exception 'Not allowed from the portal: % → %', c.stage, p_to; end if;
  if p_to = 'item_missing' and (p_missing is null or jsonb_typeof(p_missing) <> 'array' or jsonb_array_length(p_missing) = 0) then raise exception 'Choose the missing item'; end if;
  -- (27 Dec 2026) our team has an open question on the approval, nothing of ours is clean on this pharmacy, and the case has no approval the pharmacy uploaded itself
  if p_to = 'dispensed' and (c.approval_path is null or coalesce(c.approval_by, '') ~ '^i-CARE pull| · No\. [0-9]')
     and exists (select 1 from icare_pull q where q.case_id = c.id and not q.dry and q.status = 'done' and q.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ')
          and (c.approval_path is null or q.alert = 'wrong_pharmacy'))
     and not exists (select 1 from icare_pull g where g.case_id = c.id and not g.dry and g.pharmacy_id = pv.id and ((g.status = 'done' and g.alert is null) or (g.status = 'skipped' and g.code = 'here'))) then
     raise exception 'The approval is being checked by Sarwa Life'; end if;
  -- (19 Dec 2026) "dispensed" from the portal only with the i-CARE approval – or (22a) while our own real withdrawal is planned for it
  if p_to = 'dispensed' and c.approval_path is null and not exists (select 1 from icare_pull where case_id = c.id and not dry
     and (status in ('queued', 'preparing', 'waiting', 'approved')
          or (pharmacy_id = pv.id and ((status = 'done' and alert is null) or (status = 'skipped' and code = 'here'))))) then   -- (22c) withdrawn, PDF missing
     raise exception 'Upload the approval first'; end if;
  perform set_config('dlv.actor', left(coalesce(p_actor, 'Pharmacy'), 120), true);
  update dlv_case set stage = p_to,
    missing = case when p_to = 'item_missing' then p_missing else missing end,
    fail_reason = case when p_to = 'delivery_failed' then left(p_fail, 300) else fail_reason end
  where id = p_case returning * into c;
  perform set_config('dlv.actor', '', true);
  return c;
end $$;
revoke all on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) to service_role;

-- ---- the case moves to another pharmacy, or back ----
create or replace function public.dlv_case_pull_sync() returns trigger language plpgsql security definer set search_path = public as $$
declare p icare_pull; its jsonb; pv dlv_provider; items_ch boolean; pday date;
begin
  items_ch := new.chosen is distinct from old.chosen or new.items is distinct from old.items;
  select * into p from icare_pull where case_id = new.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') for update;
  if p.id is not null then
    if not dlv_pull_alive(new) then
      if p.status = 'queued' then update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when new.removed_at is not null then 'removed' else new.stage end, done_at = now() where id = p.id;
      elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'case_closed', decided_by = 'the case was stopped', decided_at = now() where id = p.id; end if;
    elsif new.pharmacy_id is null and old.pharmacy_id is not null then
      if p.status = 'queued' then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case came back from the pharmacy – asked again at the next send', done_at = now() where id = p.id;
      elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'taken_back', decided_by = 'the case came back', decided_at = now() where id = p.id; end if;
    else
      if items_ch or new.pharmacy_id is distinct from old.pharmacy_id then
        its := icare_pull_left(new, p.dry);
        select * into pv from dlv_provider where id = coalesce(new.pharmacy_id, new.pref_pharmacy);
        if p.status = 'queued' then
          if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = p.id;
          else
            update icare_pull set items = case when rest then items else its end, others = icare_pull_others(new), pharmacy_id = coalesce(pv.id, pharmacy_id), icare_code = coalesce(nullif(pv.icare_code, ''), icare_code) where id = p.id;
            if items_ch then perform dlv_pull_event(new.id, 'the waiting withdrawal now asks for: ' || icare_pull_items_text(its, ' + ')); end if;
            if new.pharmacy_id is distinct from old.pharmacy_id and pv.id is distinct from p.pharmacy_id then perform dlv_pull_event(new.id, 'the waiting withdrawal moved to ' || pv.name); end if;
          end if;
        elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'changed', decided_by = 'the case changed', decided_at = now() where id = p.id; end if;   -- preparing / approved: icare_pull_gate stops it before ✓
      end if;
      pday := dlv_dispense_day(new);
      if pday is distinct from dlv_dispense_day(old) and p.status = 'queued' and not p.rest and jsonb_array_length(p.hist) = 0 then
        update icare_pull set plan_day = pday, due_at = icare_pull_due(pday) where id = p.id;
        perform dlv_pull_event(new.id, 'the withdrawal moved to ' || to_char(icare_pull_due(pday) at time zone 'Africa/Cairo', 'DD/MM HH24:MI'));
      end if;
    end if;
  end if;
  -- an approval that is already out
  if dlv_pull_alive(old) and not dlv_pull_alive(new) and exists (select 1 from icare_pull where case_id = new.id and not dry and status = 'done' and alert is distinct from 'reversed') then
    perform dlv_notify('team', new.id, null, 'approval_left', 'bad', '⛔ The case was stopped after its approval – cancel it in i-CARE',
      (select string_agg(coalesce('No. ' || ssnbr || ' · ', '') || coalesce(icare_pull_items_text(got, ' + '), '?'), ' | ') from icare_pull where case_id = new.id and not dry and status = 'done' and alert is distinct from 'reversed'), 'left:' || new.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'));
  end if;
  if new.removed_at is null and new.pharmacy_id is not null and new.pharmacy_id is distinct from old.pharmacy_id then
    -- back on the pharmacy that has the approval: the question ends by itself (not when i-CARE itself put it on another pharmacy)
    update icare_pull x set alert = case when jsonb_array_length(coalesce(new.chosen, '[]'::jsonb)) > 0 and exists (select 1 from jsonb_array_elements(coalesce(x.got, '[]'::jsonb)) g where jsonb_typeof(g->'n') = 'number' and not new.chosen @> (g->'n')) then 'items_changed' end
      where case_id = new.id and not dry and status = 'done' and alert = 'wrong_pharmacy' and code is distinct from 'wrong_pharmacy' and pharmacy_id = new.pharmacy_id;
    -- also one with changed items, and one that was already there before we asked ('here'): on the first pharmacy it does not serve the new one
    update icare_pull set alert = 'wrong_pharmacy' where case_id = new.id and not dry and status = 'done' and (alert is null or alert = 'items_changed') and pharmacy_id <> new.pharmacy_id;
    update icare_pull set status = 'done', alert = 'wrong_pharmacy' where case_id = new.id and not dry and status = 'skipped' and code = 'here' and pharmacy_id <> new.pharmacy_id;
  end if;
  if items_ch and new.removed_at is null and jsonb_array_length(coalesce(new.chosen, '[]'::jsonb)) > 0 then
    update icare_pull x set alert = 'items_changed' where case_id = new.id and not dry and status = 'done' and alert is null
       and exists (select 1 from jsonb_array_elements(coalesce(x.got, '[]'::jsonb)) g where jsonb_typeof(g->'n') = 'number' and not new.chosen @> (g->'n'));
  end if;
  -- restored: a withdrawal that the removal stopped is asked again
  if old.removed_at is not null and new.removed_at is null and new.pharmacy_id is not null and dlv_pull_alive(new)
     and exists (select 1 from icare_pull where case_id = new.id and status = 'cancelled' and code = 'case_closed') and coalesce((icare_pull_cfg()->>'on')::boolean, false) then
    begin perform icare_pull_request(new.id); exception when others then perform dlv_pull_event(new.id, 'not asked again after the restore: ' || left(sqlerrm, 160)); end;
  end if;
  return null;
exception when others then   -- never blocks the case, but never silent either
  raise warning 'withdrawal of case % did not follow the change: %', new.id, sqlerrm;
  begin perform dlv_notify('team', new.id, null, 'automation_error', 'bad', '⛔ The waiting withdrawal did not follow a change of the case', sqlerrm, 'err:sync:' || new.id || ':' || to_char(now(), 'YYYYMMDD')); exception when others then null; end;
  return null;
end $$;

-- ---- a person's answer ----
create or replace function public.icare_pull_resolve(p_id bigint, p_how text, p_no text default null) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; me text; num text := regexp_replace(coalesce(p_no, ''), '\D', '', 'g'); again_items jsonb; tomorrow date := (now() at time zone 'Africa/Cairo')::date + 1;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin answers this', coalesce(c.agent, 'none yet – assign one'); end if;
  if r.status <> 'done' or r.alert is null or r.alert = 'reversed' then raise exception 'There is no open question on this approval'; end if;
  if p_how = 'confirmed' and r.alert = 'wrong_pharmacy' then raise exception 'The approval is on another pharmacy – cancel it in i-CARE first'; end if;
  if p_how = 'confirmed' and r.alert = 'unconfirmed' and length(num) < 5 then raise exception 'Write the approval number (SSNBR) from the Snapshot'; end if;
  if p_how = 'confirmed' and r.alert = 'items_differ' and jsonb_array_length(coalesce(r.got, '[]'::jsonb)) = 0 then raise exception 'None of the asked items is in this approval – cancel it in i-CARE, then withdraw again'; end if;
  perform dlv_pull_event(r.case_id, 'answered by ' || coalesce(me, '?') || ': ' || replace(coalesce(p_how, '?'), '_', ' ') || coalesce(' · No. ' || nullif(num, ''), '') || case when r.alert = 'items_differ' then ' · ' || coalesce(r.error, '') else '' end);
  if p_how = 'confirmed' and r.alert = 'items_differ' then   -- right as it is in i-CARE: got / missing say already what i-CARE approved
    if r.eob_path is not null then update dlv_case set approval_path = r.eob_path, approval_at = now(), approval_by = 'i-CARE pull (checked by ' || coalesce(me, '?') || ')' || coalesce(' · No. ' || nullif(btrim(r.ssnbr), ''), '') where id = c.id and approval_path is null; end if;
    update icare_pull set alert = case when coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy'
        when jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) > 0 and exists (select 1 from jsonb_array_elements(r.got) g where jsonb_typeof(g->'n') = 'number' and not c.chosen @> (g->'n')) then 'items_changed' end, error = null where id = r.id returning * into r;   -- what changed on the case meanwhile is the next question (as dlv_case_pull_sync)
  elsif p_how = 'confirmed' then
    update icare_pull set alert = case when coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy' end, ssnbr = coalesce(nullif(num, ''), ssnbr), error = null where id = r.id returning * into r;   -- the case moved meanwhile: that is the next question
  elsif p_how = 'not_in_icare' and r.alert = 'unconfirmed' then
    update icare_pull set status = 'failed', alert = null, got = null, code = 'not_in_icare', error = 'not in i-CARE – checked by ' || coalesce(me, '?') where id = r.id returning * into r;
  elsif p_how = 'reversed' then
    update icare_pull set alert = 'reversed', error = 'cancelled in i-CARE – ' || coalesce(me, '?') where id = r.id returning * into r;
    if r.eob_path is not null and c.approval_path = r.eob_path then update dlv_case set approval_path = null, approval_at = null, approval_by = null where id = c.id; end if;
    -- asked again by itself when this was the last open question; a refusal is written on the case and told to the team, the answer stays
    if not exists (select 1 from icare_pull o where o.case_id = r.case_id and not o.dry and o.status = 'done' and o.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ')) then perform icare_pull_auto(r.case_id, 'cancelled in i-CARE', me); end if;
  else raise exception 'Unknown answer'; end if;
  -- a different approval is settled now: what i-CARE did not have yet is asked again the next night, as after any withdrawal – once, and only what is still wanted
  if p_how = 'confirmed' and r.code = 'items_differ' and r.alert is null and dlv_pull_alive(c) and coalesce((icare_pull_cfg()->>'on')::boolean, false)
     and not exists (select 1 from icare_pull x where x.case_id = r.case_id and x.requested_by = 'the system (the rest of #' || r.id || ')') then
    select jsonb_agg(m - 'why' - 'unit') into again_items from jsonb_array_elements(coalesce(r.missing, '[]'::jsonb)) m where m->>'why' = 'not on i-CARE yet'
       and exists (select 1 from jsonb_array_elements(icare_pull_left(c, false)) l where l->>'n' = m->>'n' and l->>'medicine' is not distinct from m->>'medicine');
    if again_items is not null then
      insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, others, mtype, plan_day, due_at, requested_by, dry, rest)
      values (r.case_id, r.member, r.pharmacy_id, r.icare_code, again_items, r.others, r.mtype, tomorrow, icare_pull_due(tomorrow), 'the system (the rest of #' || r.id || ')', false, true) on conflict do nothing;
      if found then perform dlv_pull_event(r.case_id, 'the rest is asked again tomorrow 00:01: ' || icare_pull_items_text(again_items, ' + ')); end if;
    end if;
  end if;
  return r;
end $$;
revoke all on function public.icare_pull_resolve(bigint, text, text) from public, anon;
grant execute on function public.icare_pull_resolve(bigint, text, text) to authenticated;
notify pgrst, 'reload schema';
