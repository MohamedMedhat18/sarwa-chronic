-- 22n (22 Dec 2026): a pull that stopped BEFORE ✓ was pressed in i-CARE because the Chronic PC could not reach Sarwa Chronic
-- (pull 124, case 163: a step picture did not upload 4 times after the agent's ✓) is asked again by itself. It is safe: nothing was
-- approved in i-CARE. The PC says so with the code 'net' (only before ✓; after ✓ it is 'unconfirmed' and never tried again by itself).
-- Tries: 3, 10 and 30 minutes later; in the pilot the agent presses ✓ again. Then a person.
-- As 20261231130000 with two changes: 'net' in the "again later" list of icare_pull_finish, and its waits in icare_pull_next_try.
--
-- Undo: run the two functions again from 20261231130000_scheduled_pull.sql.

create or replace function public.icare_pull_next_try(p_code text, p_n int, p_rest boolean, p_now timestamptz default now()) returns timestamptz language plpgsql stable set search_path = public as $$
declare hr int := extract(hour from p_now at time zone 'Africa/Cairo')::int; today date := (p_now at time zone 'Africa/Cairo')::date; w int[];
begin
  if p_code = 'not_posted' and p_rest then return case when p_n < 3 then icare_pull_due(today + 1, p_now) end; end if;   -- the rest: the next nights
  if p_code = 'no_answer' then   -- nobody pressed ✓ in 10 min: at night wait for the morning
    if p_n >= 3 then return null; end if;
    return case when hr < 9 then (today::timestamp + interval '9 hours') at time zone 'Africa/Cairo'
                when hr >= 20 then ((today + 1)::timestamp + interval '9 hours') at time zone 'Africa/Cairo' else p_now + interval '1 hour' end;
  end if;
  w := case p_code when 'not_posted' then array[15, 30, 60, 120, 240] when 'icare_down' then array[5, 10, 20, 40, 60, 120, 120, 120]
                   when 'pc_lost' then array[5, 15] when 'net' then array[3, 10, 30] when 'changed' then array[2, 5] else array[]::int[] end;
  return case when p_n between 1 and coalesce(array_length(w, 1), 0) then p_now + make_interval(mins => w[p_n]) end;
end $$;

create or replace function public.icare_pull_finish(p_id bigint, p_status text, p_code text, p_error text, p_ssnbr text, p_path text, p_qty jsonb, p_have jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; st text := p_status; cd text := nullif(btrim(coalesce(p_code, '')), ''); nt timestamptz; n int; g jsonb; ms jsonb; hv jsonb := coalesce(p_have, '[]'::jsonb);
        al text; q jsonb; has_check boolean; again_items jsonb; ph text; pv jsonb; err text := nullif(left(coalesce(p_error, ''), 300), ''); tomorrow date := (now() at time zone 'Africa/Cairo')::date + 1;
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
    select coalesce(jsonb_agg(jsonb_build_object('n', x->'n', 'medicine', coalesce((select i->>'medicine' from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' limit 1), x->>'name'), 'qty', q->(k::int - 1), 'unit', x->>'unit') order by k), '[]'::jsonb)
      into g from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) with ordinality t(x, k) where coalesce((q->>(k::int - 1))::numeric, 0) > 0;
    has_check := exists (select 1 from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) x where x->>'m' = 'check');
    select coalesce(jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', case
        when h.x is not null then 'already approved' || coalesce(' at ' || nullif(h.x->>'prov', ''), '')
        when w.x is not null and coalesce((w.x->>'want')::numeric, 0) > 0 then 'set to 0 by the agent' when has_check then 'checked by the agent' else 'not on i-CARE yet' end) order by (i->>'n')::int), '[]'::jsonb) into ms
      from jsonb_array_elements(r.items) i
      left join lateral (select y as x from jsonb_array_elements(hv) y where y->>'n' = i->>'n' limit 1) h on true
      left join lateral (select y as x from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) y where y->>'n' = i->>'n' limit 1) w on true
     where not exists (select 1 from jsonb_array_elements(g) y where y->>'n' = i->>'n');
    if st = 'done' then al := case when coalesce(btrim(p_ssnbr), '') = '' then 'unconfirmed' when cd = 'wrong_pharmacy' or coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy' end; end if;
  elsif st = 'skipped' and cd = 'here' then
    select coalesce(jsonb_agg(jsonb_build_object('n', i->'n', 'medicine', i->>'medicine', 'qty', coalesce(y->'qty', i->'qty'), 'unit', i->>'qty_type')), '[]'::jsonb) into g
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and coalesce((y->>'here')::boolean, false);
    select jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', 'already approved' || coalesce(' at ' || nullif(y->>'prov', ''), ''))) into ms
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and not coalesce((y->>'here')::boolean, false);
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
  if nt is not null then
    update icare_pull set status = 'queued', due_at = nt, code = cd, error = err, hist = hist || jsonb_build_object('at', now(), 'code', cd, 'error', err, 'steps', steps), steps = '[]'::jsonb,
           rows = null, fp = null, qty = null, waiting_at = null, taken_at = null, decided_by = null, decided_at = null where id = r.id;
    perform dlv_pull_event(r.case_id, 'try ' || (jsonb_array_length(r.hist) + 1) || ' not done: ' || coalesce(err, cd, '?') || ' – again ' || to_char(nt at time zone 'Africa/Cairo', 'DD/MM HH24:MI'));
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
      when st = 'done' then '✓ pressed, to check: ' || replace(al, '_', ' ') when r.dry then 'dry run – nothing approved' || case when g is not null then '; would withdraw: ' || coalesce(icare_pull_items_text(g, ' + '), '—') else '' end else st || coalesce(' (' || cd || ')', '') end || coalesce(' · ' || err, '')
      || case when jsonb_array_length(coalesce(ms, '[]'::jsonb)) > 0 then ' · not withdrawn: ' || icare_pull_items_text(ms, ' + ') else '' end);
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
revoke all on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb), public.icare_pull_timeouts(), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) to service_role;
