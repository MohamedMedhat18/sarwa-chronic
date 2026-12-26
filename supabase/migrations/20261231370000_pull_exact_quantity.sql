-- 26 Dec 2026: an automatic ✓ needs the agreed quantity itself (and, since 20261231360000, the item's own code).
-- Before, a row whose unit differed was approved with i-CARE's own prefilled number (1 Box agreed, 3 Strip on the screen → 3).
-- The server (portal/pull-match.ts) now sends every difference to a person; this is the same rule in the database, at the last question before ✓.
-- A ✓ of a person works as before, and what was agreed is now said next to what was approved (the case, its history, the agent's message),
-- and why an item was left. The member's and the pharmacy's texts change in one case only: an item that already had its approval on this same
-- pharmacy was listed as "no approval yet"; now it is listed with its approval. No table, no row.
-- Undo: create icare_pull_gate and icare_pull_finish again from 20261231360000_pull_exact_code.sql, icare_pull_say from 20261231180000_approval_notice.sql.
create or replace function public.icare_pull_gate(p_id bigint, p_fp text, p_qty jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; cfg jsonb := icare_pull_cfg(); bad text; its jsonb; w text; k_code text;
begin
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  its := case when c.id is not null then icare_pull_left(c, false) end;
  if r.id is null then k_code := 'changed'; w := 'no such pull';
  elsif r.dry then k_code := 'dry'; w := 'dry run';
  elsif coalesce((cfg->>'on')::boolean, false) is not true or coalesce((cfg->>'dry')::boolean, true) then k_code := 'agent'; w := 'the withdrawal was switched off';
  elsif not (r.status = 'approved' or (r.status = 'preparing' and r.mode = 'auto')) then k_code := coalesce(r.code, 'changed'); w := 'not approved (' || r.status || ')';
  elsif not dlv_pull_alive(c) then k_code := 'case_closed'; w := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
  elsif coalesce(c.pharmacy_id, c.pref_pharmacy) is distinct from r.pharmacy_id then k_code := 'changed'; w := 'the pharmacy changed';
  elsif exists (select 1 from jsonb_array_elements(r.items) i where not exists (select 1 from jsonb_array_elements(its) o where o->>'n' = i->>'n' and o->>'medicine' is not distinct from i->>'medicine')) then k_code := 'changed'; w := 'the member’s items changed';
  elsif p_fp is distinct from r.fp or jsonb_typeof(p_qty) is distinct from 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then k_code := 'changed'; w := 'the i-CARE screen changed';
  elsif r.status = 'approved' and p_qty is distinct from r.qty then k_code := 'changed'; w := 'not the approved quantities';
  else
    select string_agg(x->>'name', ', ') into bad from jsonb_array_elements(r.rows) with ordinality t(x, k)
      where (p_qty->>(k::int - 1))::numeric > 0 and (x->>'m' = 'other' or (r.mode = 'auto' and (x->>'m' is distinct from 'agreed' or (p_qty->>(k::int - 1))::numeric > coalesce((x->>'want')::numeric, 0)
        or not exists (select 1 from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' and btrim(coalesce(i->>'med_code', '')) <> '' and upper(btrim(i->>'med_code')) = upper(btrim(x->>'code'))
          and case when i->>'qty' ~ '^[0-9]{1,6}(\.[0-9]+)?$' then (i->>'qty')::numeric end = (p_qty->>(k::int - 1))::numeric))));
    if bad is not null then k_code := 'not_agreed'; w := 'not agreed by the member, or not the agreed quantity: ' || left(bad, 120); end if;
  end if;
  if k_code is not null then return jsonb_build_object('ok', false, 'code', k_code, 'why', w); end if;
  if r.status = 'preparing' then update icare_pull set status = 'approved', decided_by = 'automatic', decided_at = now(), qty = p_qty where id = r.id; end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.icare_pull_gate(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_gate(bigint, text, jsonb) to service_role;

-- ---- 2. the agreed quantity, kept when another one was approved ----
-- p_unit: i-CARE's unit, to compare (null = known to be the same)
create or replace function public.icare_pull_agreed(i jsonb, p_qty jsonb, p_unit text) returns jsonb language sql immutable set search_path = public as $$
  select case when i is not null and ((case when i->>'qty' ~ '^[0-9]{1,6}(\.[0-9]+)?$' then (i->>'qty')::numeric end) is distinct from (p_qty#>>'{}')::numeric
      or (p_unit is not null and regexp_replace(regexp_replace(upper(p_unit), '[^A-Z]', '', 'g'), '(?<=X)ES$|S$', '') <> regexp_replace(regexp_replace(upper(coalesce(i->>'qty_type', '')), '[^A-Z]', '', 'g'), '(?<=X)ES$|S$', '')))
    then jsonb_build_object('agreed', btrim(coalesce(nullif(i->>'qty', ''), 'no number') || ' ' || coalesce(i->>'qty_type', ''))) else '{}'::jsonb end
$$;
create or replace function public.icare_pull_qty_note(p jsonb) returns text language sql immutable set search_path = public as $$
  select string_agg(nm || ': agreed ' || ag || ', approved ' || ap, ' + ' order by k0) from (
    select min(k) k0, min(coalesce(nullif(x->>'screen', ''), x->>'medicine')) nm, min(x->>'agreed') ag, string_agg(btrim(coalesce(x->>'qty', '?') || ' ' || coalesce(x->>'unit', '')), ' + ' order by k) ap
      from jsonb_array_elements(case when jsonb_typeof(p) = 'array' then p else '[]'::jsonb end) with ordinality t(x, k) where x ? 'agreed' group by x->>'n') s
$$;
create or replace function public.icare_pull_missing_note(p jsonb) returns text language sql immutable set search_path = public as $$
  select string_agg(icare_pull_items_text(jsonb_build_array(x), '') || coalesce(' (' || nullif(x->>'why', '') || ')', ''), ' + ' order by k)
    from jsonb_array_elements(case when jsonb_typeof(p) = 'array' then p else '[]'::jsonb end) with ordinality t(x, k)
$$;
revoke all on function public.icare_pull_agreed(jsonb, jsonb, text), public.icare_pull_qty_note(jsonb), public.icare_pull_missing_note(jsonb) from public, anon, authenticated;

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
        when w.x is null and exists (select 1 from jsonb_array_elements(coalesce(r.steps, '[]'::jsonb)) s where s->>'step' = '0 alike approval in the Snapshot' and s->'page'->'n' @> (i->'n')) then 'something alike is approved already'
        when w.x is not null and coalesce((w.x->>'want')::numeric, 0) > 0 then 'set to 0 by the agent' when w.x->>'m' = 'check' then coalesce(nullif(w.x->>'why', ''), 'checked by the agent') when has_check then 'checked by the agent' else 'not on i-CARE yet' end) order by (i->>'n')::int), '[]'::jsonb) into ms
      from jsonb_array_elements(r.items) i
      left join lateral (select y as x from jsonb_array_elements(hv) y where y->>'n' = i->>'n' limit 1) h on true
      left join lateral (select y as x from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) y where y->>'n' = i->>'n' limit 1) w on true
     where not exists (select 1 from jsonb_array_elements(coalesce(g, '[]'::jsonb)) y where y->>'n' = i->>'n');
    if st = 'done' then al := case when coalesce(btrim(p_ssnbr), '') = '' then 'unconfirmed' when cd = 'wrong_pharmacy' or coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy' end; end if;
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

  if (st = 'done' or cd = 'here') and p_path is not null and not r.dry then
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

-- ---- 3. the agent's message ----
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
