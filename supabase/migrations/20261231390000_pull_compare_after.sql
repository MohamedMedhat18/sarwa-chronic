-- 27 Dec 2026: after ✓, what i-CARE really approved is compared with what was asked, medicine by medicine (exact code, exact number).
-- Before, only the approval number was read; the case, the member and the pharmacy were told the ASKED list as if it had been approved.
-- The Chronic PC sends the Snapshot lines of the new approval, the server compares (portal/pull-match.ts, pullSeen). Any difference = alert
-- items_differ: got / missing hold what i-CARE has, only the team is told, and nothing goes on until a person answers on the case
-- ("right as it is" → everyone is told what was approved · "cancelled in i-CARE" → asked again). Nothing is corrected by itself.
-- Six functions are created again with only these lines added; no table, no row.
-- Undo: create icare_pull_finish and icare_pull_say again from 20261231370000, icare_pull_resolve from 20261231130000,
--   icare_pull_request_by from 20261231190000, icare_pull_waiting and dlv_remind_waiting from 20261231380000 (first answer the open items_differ questions).

-- ---- 1. the end of a withdrawal ----
create or replace function public.icare_pull_finish(p_id bigint, p_status text, p_code text, p_error text, p_ssnbr text, p_path text, p_qty jsonb, p_have jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; st text := p_status; cd text := nullif(btrim(coalesce(p_code, '')), ''); nt timestamptz; n int; g jsonb; ms jsonb; hv jsonb := coalesce(p_have, '[]'::jsonb);
        al text; q jsonb; has_check boolean; again_items jsonb; ph text; pv jsonb; err text := nullif(left(coalesce(p_error, ''), 1200), ''); tomorrow date := (now() at time zone 'Africa/Cairo')::date + 1;
begin
  if st is null or st not in ('done', 'failed', 'skipped', 'cancelled') then return jsonb_build_object('error', 'bad status'); end if;
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;   -- the case first, then the pull (one order everywhere)
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then return jsonb_build_object('error', 'no pull'); end if;
  if r.status in ('done', 'failed', 'skipped', 'cancelled', 'queued') then return jsonb_build_object('ok', true, 'already', r.status); end if;
  if st = 'done' and (r.dry or r.status <> 'approved') then return jsonb_build_object('error', 'a ✓ without the agent’s ✓ – refused'); end if;
  if r.status = 'cancel' and r.code is not null then cd := r.code; end if;   -- why it was stopped is known here, not on the PC
  select name into ph from dlv_provider where id = r.pharmacy_id;

  if st = 'done' or (r.dry and st = 'skipped' and r.rows is not null) then
    q := case when r.dry then (select jsonb_agg(coalesce(x->'want', '0'::jsonb) order by k) from jsonb_array_elements(r.rows) with ordinality t(x, k)) else coalesce(p_qty, r.qty) end;
    select coalesce(jsonb_agg(jsonb_build_object('n', x->'n', 'medicine', coalesce((select i->>'medicine' from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' limit 1), x->>'name'), 'qty', q->(k::int - 1), 'unit', x->>'unit', 'code', x->>'code', 'signa', x->>'signa')
        || case when x->>'m' = 'check' and x->>'n' is not null then jsonb_build_object('screen', x->>'name') else '{}'::jsonb end
        || icare_pull_agreed(a.i, (select to_jsonb(sum((q->>(k2::int - 1))::numeric)) from jsonb_array_elements(r.rows) with ordinality t2(x2, k2) where x2->>'n' = x->>'n'), case when x->>'m' = 'check' then x->>'unit' end) order by k), '[]'::jsonb)
      into g from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) with ordinality t(x, k)
      left join lateral (select i from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' limit 1) a on true where coalesce((q->>(k::int - 1))::numeric, 0) > 0;
    if r.dry and g = '[]'::jsonb then g := null; end if;   -- a dry run that would withdraw nothing says why, and shows no message
    has_check := exists (select 1 from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) x where x->>'m' = 'check' and x->>'n' is null);   -- a row nobody could place makes the others doubtful; a row of its own item does not
    select coalesce(jsonb_agg(i || case when h.x is null then '{}'::jsonb else jsonb_build_object('here', coalesce((h.x->>'here')::boolean, false), 'here_qty', h.x->'qty') end || jsonb_build_object('unit', i->>'qty_type', 'why', case
        when h.x is not null then 'already approved' || coalesce(' at ' || nullif(h.x->>'prov', ''), '')
        when st = 'done' and exists (select 1 from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) with ordinality z(y, k) where y->>'n' = i->>'n' and coalesce((r.qty->>(k::int - 1))::numeric, 0) > 0) then 'asked, but it is not in the i-CARE approval'
        when w.x is null and exists (select 1 from jsonb_array_elements(coalesce(r.steps, '[]'::jsonb)) s where s->>'step' = '0 alike approval in the Snapshot' and s->'page'->'n' @> (i->'n')) then 'something alike is approved already'
        when w.x is not null and coalesce((w.x->>'want')::numeric, 0) > 0 then 'set to 0 by the agent' when w.x->>'m' = 'check' then coalesce(nullif(w.x->>'why', ''), 'checked by the agent') when has_check then 'checked by the agent' else 'not on i-CARE yet' end) order by (i->>'n')::int), '[]'::jsonb) into ms
      from jsonb_array_elements(r.items) i
      left join lateral (select y as x from jsonb_array_elements(hv) y where y->>'n' = i->>'n' limit 1) h on true
      left join lateral (select y as x from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) y where y->>'n' = i->>'n' limit 1) w on true
     where not exists (select 1 from jsonb_array_elements(coalesce(g, '[]'::jsonb)) y where y->>'n' = i->>'n');
    if st = 'done' then al := case when coalesce(btrim(p_ssnbr), '') = '' then 'unconfirmed' when cd = 'wrong_pharmacy' or coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy' when cd = 'items_differ' then 'items_differ' end; end if;
  elsif st = 'skipped' and cd = 'here' then
    select coalesce(jsonb_agg(jsonb_build_object('n', i->'n', 'medicine', i->>'medicine', 'qty', coalesce(y->'qty', i->'qty'), 'unit', i->>'qty_type') || icare_pull_agreed(i, coalesce(y->'qty', i->'qty'), null)), '[]'::jsonb) into g
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and coalesce((y->>'here')::boolean, false);
    select jsonb_agg(i || jsonb_build_object('here', false, 'unit', i->>'qty_type', 'why', 'already approved' || coalesce(' at ' || nullif(y->>'prov', ''), ''))) into ms
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and not coalesce((y->>'here')::boolean, false);
  end if;

  -- nobody approved: what the person had to decide is kept (the rows are cleared before the next try)
  if jsonb_typeof(r.rows) = 'array' and ((st in ('failed', 'cancelled') and cd in ('agent', 'no_answer')) or (r.dry and st = 'skipped' and g is null)) then
    err := left(concat_ws(' · ', err, (select string_agg((x->>'name') || ': ' || (x->>'why'), ' · ' order by k) from jsonb_array_elements(r.rows) with ordinality t(x, k) where x->>'m' = 'check' and coalesce(x->>'why', '') <> '')), 1200);
  end if;

  -- again later? (after ✓ was given only when the last question said no, so ✓ was not pressed)
  if st in ('failed', 'cancelled') and not r.dry and (r.status <> 'approved' or cd in ('changed', 'case_closed', 'taken_back', 'net')) then
    if not dlv_pull_alive(c) then st := 'cancelled'; cd := 'case_closed'; err := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
    elsif c.pharmacy_id is null and c.pref_pharmacy is null then st := 'cancelled'; cd := 'taken_back'; err := 'the case left the pharmacy';
    else
      n := 1 + (select count(*) from jsonb_array_elements(r.hist) h where h->>'code' = cd);
      nt := icare_pull_next_try(cd, n, r.rest);
    end if;
  end if;
  if nt is null and st = 'cancelled' and coalesce(cd, 'agent') not in ('agent', 'case_closed', 'taken_back', 'no_items') then st := 'failed'; end if;   -- tries used up: a person
  if st = 'failed' and nt is null and position('already approved in this period' in coalesce(err, '')) = 0 then   -- whatever ended it: what the Snapshot had is told
    err := left(concat_ws(' · ', err, (select string_agg(distinct a, ' · ') from jsonb_array_elements(coalesce(r.steps, '[]'::jsonb)) s, jsonb_array_elements_text(case when jsonb_typeof(s->'page'->'alike') = 'array' then s->'page'->'alike' else '[]'::jsonb end) a
      where s->>'step' = '0 alike approval in the Snapshot')), 1200);
  end if;
  if nt is not null then
    update icare_pull set status = 'queued', due_at = nt, code = cd, error = err, hist = hist || jsonb_build_object('at', now(), 'code', cd, 'error', err, 'steps', steps), steps = '[]'::jsonb,
           rows = null, fp = null, qty = null, waiting_at = null, taken_at = null, decided_by = null, decided_at = null where id = r.id;
    perform dlv_pull_event(r.case_id, 'try ' || (jsonb_array_length(r.hist) + 1) || ' not done – again ' || to_char(nt at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ': ' || coalesce(err, cd, '?'));   -- the time first: the history cuts a long text
    return jsonb_build_object('ok', true, 'retry', nt, 'code', cd);
  end if;

  if (st = 'done' or cd = 'here') and p_path is not null and not r.dry and al is distinct from 'items_differ' then   -- a different approval reaches the case only after a person's answer
    perform set_config('dlv.actor', 'i-CARE pull', true);
    update dlv_case set approval_path = p_path, approval_at = now(), approval_by = 'i-CARE pull' || case when r.decided_by = 'automatic' then ' (automatic)' when r.decided_by is not null then ' (✓ ' || r.decided_by || ')' else '' end || coalesce(' · No. ' || nullif(btrim(p_ssnbr), ''), '')
     where id = r.case_id and approval_path is null;
    perform set_config('dlv.actor', '', true);
    select * into c from dlv_case where id = r.case_id;
  end if;
  r.got := g; r.missing := ms; r.ssnbr := nullif(btrim(coalesce(p_ssnbr, '')), ''); r.eob_path := p_path;
  if r.dry and g is not null then
    pv := jsonb_build_object('member', icare_pull_member_text(c, r, ph), 'group', icare_pull_group_text(c, r, ph),
      'agent', dlv_agent_text(c, '✅ Approval withdrawn on ' || coalesce(ph, '?') || ' – ' || coalesce(icare_pull_items_text(g, ' + '), '—'), 'i-CARE pull'), 'member_to', case when dlv_member_to(c) like '!%' then 'no – ' || substr(dlv_member_to(c), 2) else 'yes' end);
  end if;
  -- written before the messages: the history reads in the order things happened
  perform dlv_pull_event(r.case_id, case when st = 'done' and al is null then '✓ withdrawn on ' || coalesce(ph, '?') || ': ' || coalesce(icare_pull_items_text(g, ' + '), '—') || coalesce(' · No. ' || r.ssnbr, '')
        || coalesce((select ' · another code than the agreed: ' || string_agg(i->>'medicine' || ' (' || coalesce(nullif(i->>'med_code', ''), 'no code') || ' → ' || coalesce(nullif(y->>'code', ''), 'no code') || ')', ' + ')
             from jsonb_array_elements(g) y join jsonb_array_elements(r.items) i on i->>'n' = y->>'n' where upper(btrim(coalesce(i->>'med_code', ''))) <> upper(btrim(coalesce(y->>'code', '')))), '')
      when st = 'done' then '✓ pressed, to check: ' || replace(al, '_', ' ') when r.dry then 'dry run – nothing approved' || case when g is not null then '; would withdraw: ' || coalesce(icare_pull_items_text(g, ' + '), '—') else '' end else st || coalesce(' (' || cd || ')', '') end
      || case when jsonb_array_length(coalesce(ms, '[]'::jsonb)) > 0 then ' · not withdrawn: ' || icare_pull_items_text(ms, ' + ') else '' end
      || coalesce(' · another quantity than the agreed: ' || icare_pull_qty_note(g), '') || coalesce(' · ' || err, ''));
  update icare_pull set status = st, code = cd, alert = al, error = err, ssnbr = r.ssnbr, eob_path = p_path, got = g, missing = ms, preview = pv, done_at = now() where id = r.id returning * into r;
  -- what i-CARE does not have yet: its own withdrawal, the next nights
  if st = 'done' and al is null then
    select jsonb_agg(m - 'why' - 'unit') into again_items from jsonb_array_elements(coalesce(ms, '[]'::jsonb)) m where m->>'why' = 'not on i-CARE yet';
    if again_items is not null then
      insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, others, mtype, plan_day, due_at, requested_by, dry, rest)
      values (r.case_id, r.member, r.pharmacy_id, r.icare_code, again_items, r.others, r.mtype, tomorrow, icare_pull_due(tomorrow), 'the system (the rest of #' || r.id || ')', false, true)
      on conflict do nothing;
      perform dlv_pull_event(r.case_id, 'the rest is asked again tomorrow 00:01: ' || icare_pull_items_text(again_items, ' + '));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'status', st, 'code', cd, 'alert', al, 'got', g, 'missing', ms);
end $$;
revoke all on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) to service_role;

-- ---- 2. who hears it: the team only ----
create or replace function public.icare_pull_say(r public.icare_pull) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; cfg jsonb := icare_pull_cfg(); what text; lvl text := 'info'; ttl text; bd text; k text; told text[] := '{}'; x text; ok_done boolean; items_t text; part boolean; nt jsonb; qn text := icare_pull_qty_note(r.got); r0 icare_pull; hr jsonb;
begin
  select * into c from dlv_case where id = r.case_id;
  select * into pv from dlv_provider where id = r.pharmacy_id;
  k := 'pull:' || r.id || ':' || r.status || coalesce(':' || r.alert, '');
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

-- ---- 3. a person's answer ----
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
    update icare_pull set alert = null, ssnbr = coalesce(nullif(num, ''), ssnbr), error = null where id = r.id returning * into r;
  elsif p_how = 'not_in_icare' and r.alert = 'unconfirmed' then
    update icare_pull set status = 'failed', alert = null, got = null, code = 'not_in_icare', error = 'not in i-CARE – checked by ' || coalesce(me, '?') where id = r.id returning * into r;
  elsif p_how = 'reversed' then
    update icare_pull set alert = 'reversed', error = 'cancelled in i-CARE – ' || coalesce(me, '?') where id = r.id returning * into r;
    if r.eob_path is not null and c.approval_path = r.eob_path then update dlv_case set approval_path = null, approval_at = null, approval_by = null where id = c.id; end if;
    if coalesce((icare_pull_cfg()->>'on')::boolean, false) then perform icare_pull_request(r.case_id); end if;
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

-- ---- 4. no new withdrawal while the question is open; it is said again every day ----
create or replace function public.icare_pull_request_by(p_case bigint, p_who text) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; me text; cfg jsonb; r icare_pull; its jsonb; is_dry boolean; pday date; a text; sched boolean;
begin
  cfg := icare_pull_cfg(); is_dry := coalesce((cfg->>'dry')::boolean, true) is not false;
  if coalesce((cfg->>'on')::boolean, false) is not true then raise exception 'The approval pull is switched off (Admin › Pharmacy portal)'; end if;
  me := nullif(btrim(coalesce(p_who, '')), '');
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if not dlv_pull_alive(c) then raise exception 'Not at this stage (%)', case when c.removed_at is not null then 'removed' else c.stage end; end if;
  select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
  if pv.id is null then raise exception 'Choose the pharmacy first'; end if;
  if coalesce(pv.icare_code, '') = '' then raise exception 'Add the i-CARE provider code of % (Admin › Pharmacy portal)', pv.name; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel')) then raise exception 'A pull is already open for this case'; end if;
  select p.alert into a from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ') order by p.id desc limit 1;
  if a is not null then raise exception 'Answer the open question on the last approval first (%)', replace(a, '_', ' '); end if;
  its := icare_pull_left(c, is_dry);
  if jsonb_array_length(its) = 0 then raise exception 'The approval was already pulled for this case'; end if;
  if not is_dry and c.approval_path is not null and not exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.got is not null) then raise exception 'This case already has its approval'; end if;
  pday := dlv_dispense_day(c);
  insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, others, mtype, plan_day, due_at, requested_by, dry)
  values (c.id, c.member, pv.id, pv.icare_code, its, icare_pull_others(c), coalesce(c.mtype, dlv_member_type(c.member)), pday, icare_pull_due(pday), coalesce(me, 'the system'), is_dry)
  returning * into r;
  sched := r.due_at > now() + interval '1 minute';
  perform dlv_pull_event(c.id, case when is_dry then 'dry run ' else '' end || 'asked on ' || pv.name || ' for: ' || icare_pull_items_text(its, ' + ') || case when sched then ' – at ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') else '' end);
  if sched and not is_dry then
    perform dlv_notify('team', c.id, r.id, 'pull_scheduled', 'info', '📅 Approval planned for ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI'), pv.name || ' · ' || icare_pull_items_text(its, ' + '), 'pull:' || r.id || ':sched');
    perform dlv_notify('pharmacy', c.id, r.id, 'approval_scheduled', 'info', 'طلب #' || c.id || ': الموافقة هتتسحب يوم ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM'), 'جهّز الطلب ووصّله عادي في معاده. الموافقة هتتسحب لوحدها وهتوصلك هنا وعلى الواتساب.', 'pull:' || r.id || ':sched:ph');
  end if;
  return r;
end $$;
revoke all on function public.icare_pull_request_by(bigint, text) from public, anon, authenticated;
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
        from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ') order by p.id desc limit 1) qs on true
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
        left(concat_ws(' · ', case x.question when 'unconfirmed' then '✓ was pressed but nobody confirmed the approval: look in i-CARE and answer on the case' when 'items_differ' then 'i-CARE approved something else than what was asked: look at it and answer on the case' when 'wrong_pharmacy' then 'the approval is on another pharmacy: cancel it in i-CARE and answer on the case' end,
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
