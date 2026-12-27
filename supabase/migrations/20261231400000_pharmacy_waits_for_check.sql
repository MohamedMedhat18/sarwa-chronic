-- 27 Dec 2026: while our team has a question on an approval, the pharmacy does not dispense on it.
-- Before, an approval that was not confirmed, or that came out on another pharmacy, looked to the pharmacy like "no withdrawal of ours": it was asked to
-- make and upload its own – a second approval for the same member. And after a case moved to another pharmacy, the first pharmacy's approval let the new one dispense.
-- The portal function (provider/index.ts, apprHold) says it first; this is the same rule in the database.
-- And at the source, so that nobody is stuck: a moved case makes a question of every approval of the first pharmacy (also items_changed and 'here'),
-- moving it back ends that question, an answer looks at the case's pharmacy, and two open questions no longer block each other's answer.
-- A question that opens again is told again, and items_changed is in the daily reminder too (it holds the pharmacy now).
-- Six functions, only these lines changed; no table, no row.
-- Undo: create dlv_provider_step again from 20261231150000, dlv_case_pull_sync from 20261231130000, icare_pull_resolve, icare_pull_say,
--   icare_pull_waiting and dlv_remind_waiting from 20261231390000.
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
  -- (27 Dec 2026) our team has an open question on the approval, nothing of ours is clean on this pharmacy, and the case has no file, or only that of another pharmacy's approval
  if p_to = 'dispensed'
     and exists (select 1 from icare_pull q where q.case_id = c.id and not q.dry and q.status = 'done' and q.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed')
          and (c.approval_path is null or (q.alert = 'wrong_pharmacy' and q.eob_path = c.approval_path)))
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
    update icare_pull x set status = case when code = 'here' then 'skipped' else status end, alert = case when code = 'here' then null when jsonb_array_length(coalesce(new.chosen, '[]'::jsonb)) > 0 and exists (select 1 from jsonb_array_elements(coalesce(x.got, '[]'::jsonb)) g where jsonb_typeof(g->'n') = 'number' and not new.chosen @> (g->'n')) then 'items_changed' end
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
    if exists (select 1 from icare_pull o where o.case_id = r.case_id and not o.dry and o.status in ('preparing', 'waiting', 'approved', 'cancel')) then raise exception 'A withdrawal is running for this case – answer again when it ends'; end if;
    if not exists (select 1 from icare_pull o where o.case_id = r.case_id and not o.dry and o.status = 'done' and o.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ')) then
      -- the planned withdrawal of "the rest" takes the cancelled items too: two are never open together
      select * into c from dlv_case where id = c.id;
      update icare_pull set items = icare_pull_left(c, false), rest = false, due_at = least(due_at, icare_pull_due(dlv_dispense_day(c)))
        where case_id = r.case_id and not dry and status = 'queued' and rest and jsonb_array_length(icare_pull_left(c, false)) > 0;
      if found then perform dlv_pull_event(r.case_id, 'the planned withdrawal now asks for: ' || icare_pull_items_text(icare_pull_left(c, false), ' + '));
      else perform icare_pull_auto(r.case_id, 'cancelled in i-CARE', me); end if;
    end if;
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

-- ---- the notices and the daily reminder ----
create or replace function public.icare_pull_say(r public.icare_pull) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; cfg jsonb := icare_pull_cfg(); what text; lvl text := 'info'; ttl text; bd text; k text; told text[] := '{}'; x text; ok_done boolean; items_t text; part boolean; nt jsonb; qn text := icare_pull_qty_note(r.got); r0 icare_pull; hr jsonb;
begin
  select * into c from dlv_case where id = r.case_id;
  select * into pv from dlv_provider where id = r.pharmacy_id;
  k := 'pull:' || r.id || ':' || r.status || coalesce(':' || r.alert, '');
  if r.alert in ('wrong_pharmacy', 'items_changed') and exists (select 1 from dlv_notice o where o.once_key = k) then k := k || ':' || to_char(now(), 'YYYYMMDDHH24MI'); end if;   -- a question that opens again is told again
  ok_done := r.status = 'done' and not r.dry and r.alert is null;
  part := jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0;
  items_t := coalesce(icare_pull_items_text(r.got, ' + '), '—');
  if r.dry and r.status not in ('skipped', 'failed') then return; end if;
  if r.status = 'waiting' then ttl := '🧾 Check the approval now'; bd := 'The PC waits 10 minutes on the medicines screen for your ✓'; lvl := 'warn'; k := k || ':' || jsonb_array_length(r.hist);
    what := '🧾 The i-CARE approval is ready for your check – open the case and press ✓ (it waits 10 minutes)';
  elsif r.alert = 'reversed' then return;
  elsif r.alert = 'wrong_pharmacy' then ttl := '⛔ The approval is on the wrong pharmacy'; lvl := 'bad';
    bd := 'It was withdrawn on ' || coalesce(pv.name, '?') || coalesce(' (No. ' || r.ssnbr || ')', '') || ', the case is with ' || coalesce((select name from dlv_provider where id = c.pharmacy_id), '?') || '. Cancel it in i-CARE, then press “Cancelled in i-CARE – withdraw again” on the case';
    what := ttl || ' – ' || bd;
  elsif r.alert = 'items_changed' then ttl := '⚠ The member’s items changed after the approval'; lvl := 'warn'; bd := 'Withdrawn: ' || items_t || '. Check with the member and the pharmacy'; what := ttl || ' – ' || bd;
  elsif r.alert = 'items_differ' then ttl := '⛔ i-CARE approved something else than what was asked'; lvl := 'bad'; bd := left(coalesce(r.error, '?'), 760) || coalesce(' · No. ' || nullif(r.ssnbr, ''), '') || '. Look at it in i-CARE, then answer on the case. The member and the pharmacy were not told'; what := ttl || ' – ' || left(coalesce(r.error, '?'), 400);
  elsif r.alert = 'unconfirmed' then ttl := '⛔ Check i-CARE: ✓ was pressed but no approval was seen'; lvl := 'bad'; bd := coalesce(r.error || '. ', '') || 'Open the Snapshot, then answer on the case. Nobody else was told'; what := ttl;
  elsif ok_done then ttl := '✅ Approval withdrawn on ' || coalesce(pv.name, 'the pharmacy'); lvl := case when part or qn is not null then 'warn' else 'ok' end;
    bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), '') || coalesce(' · ⚠ another quantity than the agreed: ' || qn, '') || case when part then ' · NOT withdrawn: ' || icare_pull_missing_note(r.missing) else '' end;
    if not dlv_pull_alive(c) then ttl := '⛔ An approval came out for a stopped case – cancel it in i-CARE'; lvl := 'bad'; end if;
    what := ttl || ' – ' || bd;
  elsif r.status = 'skipped' and r.dry then ttl := '🧪 Dry run finished – nothing approved'; bd := case when r.got is null then coalesce(r.error, '') else 'Would withdraw: ' || items_t || case when part then ' · not withdrawn: ' || icare_pull_missing_note(r.missing) else '' end end;
  elsif r.status = 'skipped' and r.code = 'elsewhere' then ttl := '✋ The member already dispensed these items elsewhere'; lvl := 'warn'; bd := coalesce(r.error, '') || ' – call the member, then close or change the case'; what := ttl || ' – nothing withdrawn, the pharmacy was told to stop';
  elsif r.status = 'skipped' and r.code = 'here' then ttl := '✅ The approval was already on the pharmacy – attached'; lvl := case when qn is not null then 'warn' else 'ok' end; bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), '') || coalesce(' · ⚠ another quantity than the agreed: ' || qn, ''); what := ttl || coalesce(' – ⚠ another quantity than the agreed: ' || qn, '');
  elsif r.status in ('failed', 'skipped') then ttl := '⛔ The approval was NOT withdrawn – needs you'; lvl := 'bad'; bd := coalesce(r.error, '?') || case when jsonb_array_length(r.hist) > 0 then ' (after ' || (jsonb_array_length(r.hist) + 1) || ' tries)' else '' end; what := ttl || ': ' || left(bd, 160);
  elsif r.status = 'queued' and jsonb_array_length(r.hist) > 0 then ttl := '🔁 The withdrawal will be tried again'; bd := coalesce(r.error || ' – ', '') || 'next try ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI'); k := 'pull:' || r.id || ':retry:' || coalesce(r.code, '');
  elsif r.status = 'cancelled' and r.code in ('case_closed', 'taken_back', 'no_items') then ttl := 'The waiting withdrawal was stopped'; bd := coalesce(r.error, '');
  else return; end if;

  if dlv_notify('team', c.id, r.id, 'pull_' || coalesce(r.alert, r.status), lvl, ttl, bd, k) then told := told || 'agent in the app'::text; end if;
  if what is not null and not r.dry then
    x := dlv_agent_send(c, what, 'dlv:' || c.id || ':' || k, case when ok_done or r.code = 'here' then r.eob_path end);
    told := told || case when x = '' then 'agent WhatsApp' else 'agent WhatsApp no – ' || x end;
  end if;

  -- an item that already had its approval on this same pharmacy is not "without an approval" (26 Dec 2026); our own notice (the PDF) has only the approval of today
  r0 := r;
  select jsonb_agg(m || jsonb_build_object('qty', coalesce(m->'here_qty', m->'qty'), 'screen', (m->>'medicine') || ' (موافقته موجودة من قبل)')) into hr from jsonb_array_elements(coalesce(r.missing, '[]'::jsonb)) m where coalesce((m->>'here')::boolean, false);
  if hr is not null and ok_done then
    r.missing := coalesce((select jsonb_agg(m) from jsonb_array_elements(r.missing) m where not coalesce((m->>'here')::boolean, false)), '[]'::jsonb); r0.missing := r.missing;
    r.got := coalesce(r.got, '[]'::jsonb) || hr; part := jsonb_array_length(r.missing) > 0; items_t := icare_pull_items_text(r.got, ' + ');
  end if;

  -- the pharmacy: only the one the case is with now
  if not r.dry and c.pharmacy_id = r.pharmacy_id and dlv_pull_alive(c) then
    if ok_done or r.code = 'here' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_ready', 'ok', 'الموافقة اتسحبت – طلب #' || c.id, items_t || case when part then ' · لسه من غير موافقة: ' || icare_pull_items_text(r.missing, ' + ') else '' end, k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
        values ('pgroup', 'dlv_group_approval', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), icare_pull_group_text(c, r, pv.name), r.eob_path, case when r.eob_path is not null then 'approval-' || c.id || '.pdf' end, 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      else told := told || 'pharmacy group no – no WhatsApp group'::text; end if;
    elsif r.status = 'skipped' and r.code = 'elsewhere' and c.stage not in ('delivered', 'rated', 'closed') then
      if dlv_notify('pharmacy', c.id, r.id, 'stop', 'bad', 'وقّف طلب #' || c.id, 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
        values ('pgroup', 'dlv_group_stop', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), '✋ وقّف طلب #' || c.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || chr(10) || 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      end if;
    elsif r.status = 'failed' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_late', 'warn', 'موافقة طلب #' || c.id || ' لسه ما اتسحبتش', 'فريق ثروة لايف بيتابعها. كمّل التجهيز عادي.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
    end if;
  end if;

  -- the member: only a real approval that was seen in i-CARE
  if (ok_done or (r.code = 'here' and r.status = 'skipped' and not r.dry)) and dlv_pull_alive(c) and coalesce((cfg->>'tellMember')::boolean, true) then
    x := dlv_member_to(c);
    if x like '!%' then told := told || ('member WhatsApp no – ' || substr(x, 2));
    else
      nt := icare_pull_notice(c, r0, pv.name);   -- (22f) our own notice; the PDF is made when the message goes out
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, media_path, media_name, created_by_name, auto)
      values ('member', 'dlv_pulled', 'dlv:' || c.id || ':pulled:' || r.id, '20' || substr(x, 2) || '@c.us', 'member …' || right(x, 3), icare_pull_member_text(c, r, pv.name), nt, case when nt is null then r.eob_path end, case when nt is not null or r.eob_path is not null then 'Sarwa-Life-approval.pdf' end, 'i-CARE pull', true) on conflict do nothing;
      told := told || 'member WhatsApp'::text;
    end if;
  end if;
  if array_length(told, 1) > 0 and r.status <> 'queued' then perform dlv_pull_event(c.id, 'told: ' || array_to_string(told, ' · ')); end if;
exception when others then
  raise warning 'pull %: messages not queued: %', r.id, sqlerrm;
  begin perform dlv_notify('team', r.case_id, r.id, 'automation_error', 'bad', '⛔ Messages about an approval could not be made', sqlerrm, 'err:say:' || r.id || ':' || r.status); exception when others then null; end;
end $$;
revoke all on function public.icare_pull_say(public.icare_pull) from public, anon, authenticated;
create or replace function public.icare_pull_waiting(p_case bigint default null) returns table (case_id bigint, agent text, pull_id bigint, since date, days int, items jsonb, handled jsonb, question text)
language sql stable security definer set search_path = public as $$
  select c.id, c.agent, case when w.items is null then coalesce(qs.id, z.pid) else z.pid end, x.since, ((now() at time zone 'Africa/Cairo')::date - x.since)::int, case when c.stage <> 'closed' then w.items end, w.handled, case when c.stage <> 'closed' then qs.alert end
    from dlv_case c
    cross join lateral (
      select max(f.id) as pid, max(coalesce(f.done_at, f.created_at)) as at, bool_or(f.got is not null and f.alert is distinct from 'reversed') as had from icare_pull f where f.case_id = c.id and not f.dry and f.status in ('done', 'skipped', 'failed', 'cancelled')) z
    cross join lateral (   -- never asked: since the items were last chosen; and never counted before the day the approval may be made
      select greatest(min(coalesce(k.first, (greatest(z.at, (select max(e.at) from dlv_event e where e.case_id = c.id and e.changes ? 'chosen')) at time zone 'Africa/Cairo')::date)) filter (where k.ok is null),
                             case when bool_or(k.ok is null) then dlv_dispense_day(c) end) as since,
             jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', k.why) order by (i->>'n')::int) filter (where k.ok is null) as items,
             jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', k.ok->>'note', 'by', k.ok->>'by', 'at', k.ok->>'at') order by (i->>'n')::int) filter (where k.ok is not null) as handled
        from jsonb_array_elements(icare_pull_left_all(c, false)) i
        cross join lateral (
          select (select min((coalesce(p.done_at, p.created_at) at time zone 'Africa/Cairo')::date) from icare_pull p where p.case_id = c.id and not p.dry and p.status in ('done', 'skipped', 'failed', 'cancelled')
                     and exists (select 1 from jsonb_array_elements(p.items) y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
                     and not exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p.got) = 'array' then p.got else '[]'::jsonb end) y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')) as first,
                 coalesce((select coalesce((select nullif(m->>'why', '') from jsonb_array_elements(case when jsonb_typeof(p.missing) = 'array' then p.missing else '[]'::jsonb end) m where m->>'n' = i->>'n' and m->>'medicine' is not distinct from i->>'medicine' limit 1),
                                           case when p.alert = 'reversed' then 'its approval was cancelled in i-CARE' else left(coalesce(nullif(p.error, ''), nullif(replace(p.code, '_', ' '), ''), 'not withdrawn'), 200) end)
                             from icare_pull p where p.case_id = c.id and not p.dry and p.status in ('done', 'skipped', 'failed', 'cancelled') and exists (select 1 from jsonb_array_elements(p.items) y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine') order by p.id desc limit 1), 'not asked yet') as why,
                 (select p.left_ok from icare_pull p where p.case_id = c.id and p.left_ok is not null and exists (select 1 from jsonb_array_elements(p.left_ok->'items') y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine') order by p.id desc limit 1) as ok) k
       where not exists (select 1 from icare_pull o, jsonb_array_elements(o.items) y where o.case_id = c.id and not o.dry and o.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
         and not coalesce((   -- the last Snapshot check that knew this item, on the case's pharmacy: approved there already
               select exists (select 1 from jsonb_array_elements(coalesce(h.have_here, '[]'::jsonb) || coalesce((select jsonb_agg(m) from jsonb_array_elements(case when jsonb_typeof(h.missing) = 'array' then h.missing else '[]'::jsonb end) m where (m->>'here')::boolean), '[]'::jsonb)) y where (y->>'ph' is null or y->>'ph' = h.pharmacy_id::text) and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
                 from icare_pull h where h.case_id = c.id and not h.dry and h.pharmacy_id = coalesce(c.pharmacy_id, c.pref_pharmacy) and (h.have_here is not null or h.missing is not null)
                  and exists (select 1 from jsonb_array_elements(h.items) y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine') order by h.id desc limit 1), false)) w
    left join lateral (   -- ✓ was pressed but the approval is not usable until a person answers on the case (asked once before)
      select p.id, p.alert, (coalesce((select min(d.at) from dlv_notice d where d.case_id = c.id and d.pull_id = p.id and d.kind = 'pull_' || p.alert), p.done_at, p.created_at) at time zone 'Africa/Cairo')::date as at
        from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed') order by p.id desc limit 1) qs on true
    cross join lateral (select coalesce(least(w.since, qs.at), (z.at at time zone 'Africa/Cairo')::date) as since) x
   where (p_case is null or c.id = p_case) and dlv_pull_alive(c) and (c.stage <> 'closed' or (p_case is not null and w.handled is not null)) and   -- closed: nothing waits; its window still shows what was marked not needed
          coalesce(c.pharmacy_id, c.pref_pharmacy) is not null and z.pid is not null
     and (c.approval_path is null or z.had or qs.id is not null)   -- an approval the pharmacy uploaded, with no withdrawal of ours: the case has its approval (as in icare_pull_request_by)
     and (w.items is not null or w.handled is not null or qs.id is not null)
$$;
revoke all on function public.icare_pull_waiting(bigint) from public, anon, authenticated;
grant execute on function public.icare_pull_waiting(bigint) to service_role;
create or replace function public.dlv_remind_waiting() returns int language plpgsql security definer set search_path = public as $$
declare x record; cai timestamp := now() at time zone 'Africa/Cairo'; k text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); n int := 0;
begin
  if coalesce((icare_pull_cfg()->>'remind')::boolean, true) is not true or extract(hour from cai) not between 9 and 21 then return 0; end if;
  -- a reminder nobody opened, and the item does not wait any more
  update dlv_notice o set seen_at = now(), seen_by = '(no longer waiting)' where o.kind = 'pull_left' and o.seen_at is null
     and not exists (select 1 from icare_pull_waiting(o.case_id) w where w.items is not null or w.question is not null);
  for x in select w.* from icare_pull_waiting() w where (w.items is not null or w.question is not null) and w.days >= 1
             and not exists (select 1 from dlv_notice d where d.once_key = 'remind:' || w.case_id || ':' || k) order by w.since desc, w.case_id limit 200 loop
    if dlv_notify('team', x.case_id, x.pull_id, 'pull_left', case when x.days >= 3 then 'bad' else 'warn' end, '⏰ Still without an approval – ' || x.days || ' day' || case when x.days > 1 then 's' else '' end,
        left(concat_ws(' · ', case x.question when 'unconfirmed' then '✓ was pressed but nobody confirmed the approval: look in i-CARE and answer on the case' when 'items_differ' then 'i-CARE approved something else than what was asked: look at it and answer on the case' when 'items_changed' then 'the member’s items changed after the approval: check it and answer on the case' when 'wrong_pharmacy' then 'the approval is on another pharmacy: cancel it in i-CARE and answer on the case' end,
          left(icare_pull_missing_note(x.items), 700) || '. Withdraw it, or write on the case why it is not needed'), 990), 'remind:' || x.case_id || ':' || k) then
      n := n + 1;
      update dlv_notice o set seen_at = now(), seen_by = '(said again ' || to_char(cai, 'DD/MM') || ')' where o.case_id = x.case_id and o.kind = 'pull_left' and o.seen_at is null and o.once_key <> 'remind:' || x.case_id || ':' || k;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.dlv_remind_waiting() from public, anon, authenticated;
grant execute on function public.dlv_remind_waiting() to service_role;
notify pgrst, 'reload schema';
