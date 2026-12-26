-- 26 Dec 2026: a medicine is withdrawn by itself only when i-CARE's row has exactly the code of the agreed item.
-- Evidence: 216 pairs of different codes counted as one medicine by their name (CONCOR / CONCOR PLUS, AMARYL / AMARYL M …). The server's
-- matcher (portal/pull-match.ts) now goes by the code; this is the same rule in the database, at the last question before ✓.
-- 1. icare_pull_gate: one more condition, automatic pulls only. A ✓ of a person works as before.
-- 2. When a person gives ✓ to a row marked "check" (another code, another strength in the name), every message, the notice and the case history
--    name what i-CARE really approved (got.screen, got.code) – not the agreed item's name. got.medicine stays: icare_pull_left compares it.
--    Its dose is printed too. An item with an alike approval before is not asked again by itself; one doubtful row no longer stops the rest.
-- No table, no row changes.
-- Undo: create icare_pull_gate and icare_pull_items_text again from 20261231130000, icare_pull_finish from 20261231220000, icare_pull_notice from 20261231180000.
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
        or not exists (select 1 from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' and btrim(coalesce(i->>'med_code', '')) <> '' and upper(btrim(i->>'med_code')) = upper(btrim(x->>'code'))))));
    if bad is not null then k_code := 'not_agreed'; w := 'not agreed by the member: ' || left(bad, 120); end if;
  end if;
  if k_code is not null then return jsonb_build_object('ok', false, 'code', k_code, 'why', w); end if;
  if r.status = 'preparing' then update icare_pull set status = 'approved', decided_by = 'automatic', decided_at = now(), qty = p_qty where id = r.id; end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.icare_pull_gate(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_gate(bigint, text, jsonb) to service_role;

-- ---- 2. the real name ----
create or replace function public.icare_pull_items_text(p jsonb, p_sep text) returns text language sql immutable set search_path = public as $$
  select string_agg(coalesce(nullif(x->>'screen', ''), x->>'medicine') || coalesce(' × ' || nullif(x->>'qty', '') || coalesce(' ' || nullif(coalesce(x->>'unit', x->>'qty_type'), ''), ''), ''), p_sep order by k)
    from jsonb_array_elements(coalesce(p, '[]'::jsonb)) with ordinality t(x, k)
$$;

create or replace function public.icare_pull_notice(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('kind', 'notice', 'case', c.id, 'no', btrim(r.ssnbr), 'name', c.member_name, 'card', '•••' || right(c.member, 4),
      'date', to_char(coalesce(r.done_at, now()) at time zone 'Africa/Cairo', 'YYYY-MM-DD'), 'pharmacy', p_pharmacy,
      'slot', case when c.slot_date is not null then to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') end,
      'stage', case when c.stage in ('delivered', 'rated', 'closed') then 'delivered' when c.stage in ('dispensed', 'out_for_delivery') then 'way' else 'prepare' end,
      'items', (select jsonb_agg(jsonb_build_object('medicine', coalesce(nullif(g->>'screen', ''), g->>'medicine'), 'qty', g->'qty', 'unit', g->>'unit',
          'signa', coalesce(nullif(g->>'signa', ''), (select x->>'signa' from jsonb_array_elements(case when jsonb_typeof(r.rows) = 'array' then r.rows else '[]'::jsonb end) x where x->>'m' in ('agreed', 'check') and (x->>'n' = g->>'n' or (g->>'n' is null and x->>'name' = g->>'medicine')) order by (x->>'code' = g->>'code') desc nulls last limit 1))) order by o)
        from jsonb_array_elements(r.got) with ordinality t(g, o)),
      'missing', coalesce((select jsonb_agg(m->>'medicine') from jsonb_array_elements(coalesce(r.missing, '[]'::jsonb)) m), '[]'::jsonb),
      'contact', dlv_contact_line(c))
   where coalesce((icare_pull_cfg()->>'notice')::boolean, true) and not r.dry and r.alert is null and (r.status = 'done' or (r.status = 'skipped' and r.code = 'here'))
     and btrim(coalesce(r.ssnbr, '')) ~ '^\d{5,14}( \d{5,14})*$' and jsonb_array_length(coalesce(r.got, '[]'::jsonb)) > 0
$$;
revoke all on function public.icare_pull_notice(public.dlv_case, public.icare_pull, text) from public, anon, authenticated;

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
        || case when x->>'m' = 'check' and x->>'n' is not null then jsonb_build_object('screen', x->>'name') else '{}'::jsonb end order by k), '[]'::jsonb)
      into g from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) with ordinality t(x, k) where coalesce((q->>(k::int - 1))::numeric, 0) > 0;
    has_check := exists (select 1 from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) x where x->>'m' = 'check' and x->>'n' is null);   -- a row nobody could place makes the others doubtful; a row of its own item does not
    select coalesce(jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', case
        when h.x is not null then 'already approved' || coalesce(' at ' || nullif(h.x->>'prov', ''), '')
        when w.x is null and exists (select 1 from jsonb_array_elements(coalesce(r.steps, '[]'::jsonb)) s where s->>'step' = '0 alike approval in the Snapshot' and s->'page'->'n' @> (i->'n')) then 'something alike is approved already'
        when w.x is not null and coalesce((w.x->>'want')::numeric, 0) > 0 then 'set to 0 by the agent' when has_check or w.x->>'m' = 'check' then 'checked by the agent' else 'not on i-CARE yet' end) order by (i->>'n')::int), '[]'::jsonb) into ms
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
  if st = 'failed' and nt is null and position('already approved in this period' in coalesce(err, '')) = 0 then   -- whatever ended it: what the Snapshot had is told
    err := left(concat_ws(' · ', err, (select string_agg(distinct a, ' · ') from jsonb_array_elements(coalesce(r.steps, '[]'::jsonb)) s, jsonb_array_elements_text(case when jsonb_typeof(s->'page'->'alike') = 'array' then s->'page'->'alike' else '[]'::jsonb end) a
      where s->>'step' = '0 alike approval in the Snapshot')), 1200);
  end if;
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
        || coalesce((select ' · another code than the agreed: ' || string_agg(i->>'medicine' || ' (' || coalesce(nullif(i->>'med_code', ''), 'no code') || ' → ' || coalesce(nullif(y->>'code', ''), 'no code') || ')', ' + ')
             from jsonb_array_elements(g) y join jsonb_array_elements(r.items) i on i->>'n' = y->>'n' where upper(btrim(coalesce(i->>'med_code', ''))) <> upper(btrim(coalesce(y->>'code', '')))), '')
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
revoke all on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb) to service_role;
