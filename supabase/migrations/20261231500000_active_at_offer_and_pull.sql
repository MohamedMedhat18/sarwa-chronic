-- 28k (28 Dec 2026): the active-only rule at the offer and once more at the withdrawal.
-- 1. dlv_items_now: right before an offer is made, the medicines of a case nobody has answered yet are checked again with the newest
--    file and the shared rule: one that is not active on the dispense day leaves the offer (kept in checks.left with the reason), a renewed
--    one comes back. When nothing is left, the open member link is closed (so no reminder goes out) and the team is told.
-- 2. On the dispense day an agreed medicine whose approval has ended is never withdrawn: the others are, and the agent, the pharmacy and
--    the member are told it is not withdrawn. With nothing else left the withdrawal stops for a person ("renewal"), as any failed one.
--    After the renewal the agent withdraws it from the case; the daily reminder keeps saying it until then.
-- PSP cases are not touched (their approvals are not in the GlobeMed file). No case is changed by this file itself.
begin;

create or replace function public.dlv_ended_items(c public.dlv_case) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(i || jsonb_build_object('cov_end', x.e) order by k), '[]'::jsonb)
    from jsonb_array_elements(icare_pull_left(c, false)) with ordinality t(i, k)
    cross join lateral (select max(l.cov_end) e from member_meds l where l.member = c.member and upper(btrim(l.med_code)) = upper(btrim(i->>'med_code'))) x
   where c.source = 'globemed' and coalesce(btrim(i->>'med_code'), '') <> '' and x.e < cairo_today()
$$;
create or replace function public.dlv_ended_text(c public.dlv_case, p_items jsonb) returns text language sql stable security definer set search_path = public as $$
  select left(string_agg(i->>'medicine' || ' (approval ended ' || to_char((i->>'cov_end')::date, 'DD/MM/YYYY') || ')', ' + '), 400) from jsonb_array_elements(dlv_ended_items(c)) i
   where exists (select 1 from jsonb_array_elements(p_items) o where o->>'n' = i->>'n')
$$;

create or replace function public.icare_pull_take(p_pc text, p_v int) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); is_dry boolean := coalesce((cfg->>'dry')::boolean, true) is not false; x record; r icare_pull; c dlv_case; pv dlv_provider; its jsonb; md text; since date; done_today int; w_no text;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return jsonb_build_object('ok', true, 'off', true, 'job', null); end if;
  perform icare_pull_timeouts();
  select count(*) into done_today from icare_pull where status = 'done' and done_at >= ((now() at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo';
  if done_today >= greatest(1, least(500, coalesce((cfg->>'cap')::int, 150))) then return jsonb_build_object('ok', true, 'capped', true, 'job', null); end if;
  if exists (select 1 from icare_pull where status in ('preparing', 'waiting', 'approved', 'cancel')) then return jsonb_build_object('ok', true, 'busy', true, 'job', null); end if;   -- one at a time
  for x in select id, case_id from icare_pull where status = 'queued' and due_at <= now() and (dry or not is_dry) order by dry, due_at, id limit 10 loop
    select * into c from dlv_case where id = x.case_id for update;
    select * into r from icare_pull where id = x.id for update;
    if r.status <> 'queued' then continue; end if;
    if not dlv_pull_alive(c) then
      update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end, done_at = now() where id = r.id; continue; end if;
    select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
    if pv.id is null then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case has no pharmacy', done_at = now() where id = r.id; continue; end if;
    if coalesce(pv.icare_code, '') = '' then update icare_pull set status = 'failed', code = 'no_code', error = pv.name || ' has no i-CARE code (Admin › Pharmacy portal)', done_at = now() where id = r.id; continue; end if;
    its := icare_pull_left(c, r.dry);
    if r.rest then select coalesce(jsonb_agg(i), '[]'::jsonb) into its from jsonb_array_elements(its) i where exists (select 1 from jsonb_array_elements(r.items) o where o->>'n' = i->>'n'); end if;
    -- (28k) an agreed medicine whose approval has ended is not withdrawn: the others are, and it is told as not withdrawn at the end.
    -- When nothing else is left, the withdrawal stops for a person: the agent and the pharmacy are told and the daily reminder keeps it
    if not r.dry then
      declare et text := dlv_ended_text(c, its); was jsonb := its;
      begin
        if et is not null then
          select coalesce(jsonb_agg(i order by k), '[]'::jsonb) into its from jsonb_array_elements(its) with ordinality t(i, k) where not exists (select 1 from jsonb_array_elements(dlv_ended_items(c)) ei where ei->>'n' = i->>'n');
          perform dlv_pull_event(r.case_id, 'not withdrawn: ' || et);
          if jsonb_array_length(its) = 0 then
            update icare_pull set status = 'failed', code = 'renewal', items = was, error = left(et || ' – renew the approval, then withdraw it from the case', 1200), done_at = now() where id = r.id; continue;
          end if;
        end if;
      end;
    end if;
    if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = r.id; continue; end if;
    -- (28 Dec 2026) automatic only when nothing about this member or pharmacy needs a person; otherwise the reason is kept and an agent checks (09:00–20:00)
    md := 'assisted'; w_no := null;
    if not r.dry and coalesce((cfg->>'auto')::boolean, false) and icare_pull_pilot_done() >= 20 then
      w_no := case when coalesce(p_v, 0) < 29 then 'the program on the Chronic PC is an old one' else icare_pull_auto_stop(c.member, pv, cfg) end;
      if w_no is null then md := 'auto'; end if;
    end if;
    -- (22p) the agent presses ✓ (pilot / assisted): only from 09:00 to 20:00 Cairo, when someone is there; at night it waits for 09:00
    if md = 'assisted' and not r.dry and not icare_pull_open_hours(now()) then
      update icare_pull set due_at = icare_pull_next_open(now()), auto_no = w_no where id = r.id;
      perform dlv_pull_event(r.case_id, 'waits for ' || to_char(icare_pull_next_open(now()) at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ' – the agent presses ✓ (09:00–20:00)' || coalesce(' · not automatic: ' || w_no, ''));
      continue;
    end if;
    -- an approval since the day we prepared the case counts (they may dispense by themselves days before their day), at most 15 days back
    since := coalesce(c.cycle_start, c.cycle); since := greatest(since - 15, least(since, (c.created_at at time zone 'Africa/Cairo')::date));
    update icare_pull set status = 'preparing', taken_at = now(), tries = tries + 1, pc = left(p_pc, 40), mode = md, auto_no = w_no, prov_name = null, items = its, others = icare_pull_others(c), pharmacy_id = pv.id, icare_code = pv.icare_code, code = null, error = null where id = r.id returning * into r;
    perform dlv_pull_event(r.case_id, 'the PC started (try ' || (jsonb_array_length(r.hist) + 1) || ')' || case when r.dry then ' – dry run' when md = 'auto' then ' – automatic' else ' – the agent checks' || coalesce(' (not automatic: ' || w_no || ')', '') end);
    return jsonb_build_object('ok', true, 'job', jsonb_build_object('id', r.id, 'member', r.member, 'code', r.icare_code, 'items', r.items, 'others', r.others, 'mtype', r.mtype, 'dry', r.dry, 'auto', md = 'auto', 'since', since, 'waitMin', 10));
  end loop;
  return jsonb_build_object('ok', true, 'job', null);
end $$;

create or replace function public.icare_pull_gate(p_id bigint, p_fp text, p_qty jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; cfg jsonb := icare_pull_cfg(); bad text; its jsonb; w text; k_code text; pv dlv_provider; w_no text;
begin
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  its := case when c.id is not null then (select coalesce(jsonb_agg(i), '[]'::jsonb) from jsonb_array_elements(icare_pull_left(c, false)) i where not exists (select 1 from jsonb_array_elements(dlv_ended_items(c)) ei where ei->>'n' = i->>'n')) end;   -- (28k) not one whose approval ended
  if r.id is null then k_code := 'changed'; w := 'no such pull';
  elsif r.dry then k_code := 'dry'; w := 'dry run';
  elsif coalesce((cfg->>'on')::boolean, false) is not true or coalesce((cfg->>'dry')::boolean, true) then k_code := 'agent'; w := 'the withdrawal was switched off';
  elsif not (r.status = 'approved' or (r.status = 'preparing' and r.mode = 'auto')) then k_code := coalesce(r.code, 'changed'); w := 'not approved (' || r.status || ')';
  elsif not dlv_pull_alive(c) then k_code := 'case_closed'; w := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
  elsif coalesce(c.pharmacy_id, c.pref_pharmacy) is distinct from r.pharmacy_id then k_code := 'changed'; w := 'the pharmacy changed';
  elsif exists (select 1 from jsonb_array_elements(r.items) i where not exists (select 1 from jsonb_array_elements(its) o where o->>'n' = i->>'n' and o->>'medicine' is not distinct from i->>'medicine')) then k_code := 'changed'; w := 'the member’s items changed';
  elsif p_fp is distinct from r.fp or jsonb_typeof(p_qty) is distinct from 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then k_code := 'changed'; w := 'the i-CARE screen changed';
  elsif r.status = 'approved' and p_qty is distinct from r.qty then k_code := 'changed'; w := 'not the approved quantities';
  elsif r.mode = 'auto' and r.status = 'preparing' and coalesce((cfg->>'auto')::boolean, false) is not true then k_code := 'changed'; w := 'automatic was switched off – an agent checks';
  else
    -- (28 Dec 2026) automatic: once more, at this moment – the member, the cover, the pharmacy’s name in i-CARE. 'changed' = asked again, then with a person
    if r.mode = 'auto' and r.status = 'preparing' then
      select * into pv from dlv_provider where id = r.pharmacy_id;
      w_no := coalesce(icare_pull_auto_stop(c.member, pv, cfg), case when icare_name_key(r.prov_name) is distinct from icare_name_key(pv.icare_name) then 'i-CARE shows another pharmacy name' end);
      if w_no is not null then return jsonb_build_object('ok', false, 'code', 'changed', 'why', 'a person must check it: ' || left(w_no, 300)); end if;
    end if;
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

  -- (28k) an agreed medicine left out because its approval had ended is told as not withdrawn (not one a person refused before)
  if not r.dry and (st = 'done' or (st = 'skipped' and cd = 'here')) then
    select jsonb_agg((i - 'cov_end') || jsonb_build_object('unit', i->>'qty_type', 'why', 'approval ended – renewal needed')) into again_items from jsonb_array_elements(dlv_ended_items(c)) i
     where not exists (select 1 from jsonb_array_elements(r.items) y where y->>'n' = i->>'n')
       and not exists (select 1 from icare_pull p, jsonb_array_elements(case when jsonb_typeof(p.missing) = 'array' then p.missing else '[]'::jsonb end) y where p.case_id = r.case_id and not p.dry and p.status in ('done', 'skipped')
             and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine' and y->>'why' not in ('not on i-CARE yet', 'approval ended – renewal needed'));
    if again_items is not null then ms := coalesce(ms, '[]'::jsonb) || again_items; end if;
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

-- the medicines of an unanswered case, checked again: what stays, what is left out and why (states as in the app: ended / renewal)
create or replace function public.dlv_items_now(p_case bigint, p_actor text) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; c2 dlv_case; l member_meds; day date; ws date; nn date; em date; td date := cairo_today(); soon date; x jsonb; e date; keep jsonb := '[]'; gone jsonb := '[]'; st text; out_n jsonb := '[]'; was jsonb; lefts text[] := array['ended', 'renewal', 'stopped', 'not_due'];
begin
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.source is distinct from 'globemed' or c.removed_at is not null or c.answer_at is not null or c.decision is not null or c.stage not in ('prepared', 'offered', 'no_reply', 'call_list') then
    return jsonb_build_object('items', jsonb_array_length(coalesce(c.items, '[]'::jsonb)), 'checked', false); end if;
  ws := coalesce(c.cycle_start, c.cycle); nn := (ws + interval '1 month')::date; soon := nn - 1 + 45;
  select (max(export_month) || '-01')::date into em from chronic_member;
  was := coalesce(c.checks->'left', '[]'::jsonb);
  -- the day: from every medicine that is active when the cycle starts, left out or not – so asking twice gives the same answer (as chronic_next)
  -- the type (posted / partial / dispensed gives the day) follows the newest file until the member answers
  c.mtype := coalesce(dlv_member_type(c.member, ws), c.mtype);
  update dlv_case set mtype = c.mtype where id = c.id and mtype is distinct from c.mtype;
  c2 := c;
  select coalesce(jsonb_agg(i), '[]'::jsonb) into c2.items from jsonb_array_elements(coalesce(c.items, '[]'::jsonb) || was) i
    where exists (select 1 from member_meds m where m.member = c.member and upper(btrim(m.med_code)) = upper(btrim(i->>'med_code')) and med_next_state(m.cov_start, m.cov_end, m.last_dist, em, ws, nn, td) = 'active');
  day := greatest(coalesce(dlv_dispense_day(c2), ws), td);
  for x in select i from jsonb_array_elements(coalesce(c.items, '[]'::jsonb) || was) i loop
    l := null; select * into l from member_meds m where m.member = c.member and coalesce(btrim(x->>'med_code'), '') <> '' and upper(btrim(m.med_code)) = upper(btrim(x->>'med_code')) order by m.last_dist desc nulls last limit 1;
    e := coalesce(l.cov_end, nullif(x->>'cov_end', '')::date);
    if l.member is null then   -- no line in the files to check with: only its own end date
      st := case when x->>'state' in ('stopped', 'not_due') then x->>'state' when e < td then 'ended' when e < day then 'renewal' when e is null and x->>'state' = any(lefts) then x->>'state' end;
    else
      st := case med_next_state(l.cov_start, e, l.last_dist, em, day, nn, td) when 'expired' then 'ended' when 'renewal' then 'renewal' when 'stopped' then 'stopped' when 'later' then 'not_due' end;
    end if;
    if st is null then keep := keep || jsonb_build_array(x || jsonb_build_object('cov_end', e, 'ends_soon', coalesce(e <= soon, false), 'state', case when x->>'state' = any(lefts) then 'available' else coalesce(x->>'state', 'available') end));
    else gone := gone || jsonb_build_array(x || jsonb_build_object('cov_end', e, 'state', st)); if x->>'state' is distinct from st then out_n := out_n || jsonb_build_array(x->>'medicine'); end if; end if;
  end loop;
  if jsonb_array_length(keep) = 0 then
    perform dlv_notify('team', c.id, null, 'renewal_item', 'bad', '⛔ No offer – case #' || c.id, 'No medicine has a valid approval on ' || to_char(day, 'DD/MM/YYYY') || '. Renew the approval first, then send the offer', 'nooffer:' || c.id || ':' || day);
    update dlv_link set revoked_at = now() where case_id = c.id and revoked_at is null;   -- an open offer has nothing valid left: its link and its reminders stop
  end if;
  if keep is distinct from coalesce(c.items, '[]'::jsonb) or gone is distinct from was then
    perform set_config('dlv.actor', coalesce(nullif(p_actor, ''), 'server'), true);
    update dlv_case set items = keep, checks = jsonb_set(coalesce(checks, '{}'::jsonb), '{left}', gone),
      renewals = coalesce((select jsonb_agg(r) from jsonb_array_elements(coalesce(c.renewals, '[]'::jsonb)) r where r->>'kind' is distinct from 'approval'), '[]'::jsonb)
        || coalesce((select jsonb_agg(jsonb_build_object('kind', 'approval', 'medicine', k->>'medicine', 'by', k->>'cov_end')) from jsonb_array_elements(keep) k where (k->>'ends_soon')::boolean), '[]'::jsonb)
      where id = c.id;
    perform set_config('dlv.actor', '', true);
  end if;
  select * into c from dlv_case where id = p_case;
  return jsonb_build_object('items', jsonb_array_length(keep), 'checked', true, 'day', greatest(coalesce(dlv_dispense_day(c), ws), td), 'out', out_n);
end $$;

revoke all on function public.dlv_ended_items(public.dlv_case), public.dlv_ended_text(public.dlv_case, jsonb), public.dlv_items_now(bigint, text), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb), public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_ended_items(public.dlv_case), public.dlv_ended_text(public.dlv_case, jsonb), public.dlv_items_now(bigint, text), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb), public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
