-- 22g (22 Dec 2026): the approval withdrawal starts by itself as soon as the pharmacy is chosen
--   Found on case 154 (test card 53911657): the member agreed, the pharmacy was chosen in the case, and nothing started by itself –
--   the automatic start was only on "Send to pharmacy". The two runs were by hand and were dry runs (the Admin dry-run switch is on).
--   1. icare_pull_request_by: the same checks as the button, for the system (no signed-in team member needed)
--   2. icare_pull_auto: asks quietly when a pull is already open / done; a refusal is written on the case AND told to the agent in the app
--   3. the case: choosing the pharmacy of an agreed case (or the member agreeing after it was chosen) starts the withdrawal
--   4. "Send to pharmacy" uses icare_pull_auto (no second ask when the choice already asked)
--   5. the withdrawal switched from off / dry run to real: agreed cases whose pharmacy is chosen but not sent yet, without a real withdrawal, are asked (at most 50)
--   6. the test card: WhatsApp meant for the case's agent goes to the test number, never to a real agent
--   Still the same: during the pilot (first 20) the PC fills i-CARE and the agent presses ✓; the dispense date still waits for 00:01.
-- Undo: drop trigger dlv_case_pull_on_choice on dlv_case; drop trigger events_pull_switch on events; drop trigger wa_outbox_test_card on wa_outbox;
--   re-run dlv_send_pharmacy from 20261231120000; drop functions icare_pull_auto, icare_pull_request_by, dlv_case_pull_on_choice,
--   events_pull_switch, wa_outbox_test_card, dlv_test_card.

-- the team's test cards (their messages never reach a real agent)
create or replace function public.dlv_test_card(p_member text) returns boolean language sql immutable set search_path = public as $$
  select coalesce(p_member, '') = any (array['53911657'])
$$;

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
  select p.alert into a from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy') order by p.id desc limit 1;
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

-- the button: a team member, then the same checks
create or replace function public.icare_pull_request(p_case bigint) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare me text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  return icare_pull_request_by(p_case, me);
end $$;
revoke all on function public.icare_pull_request(bigint) from public, anon;
grant execute on function public.icare_pull_request(bigint) to authenticated;

-- asked by the system: true = asked. Quiet when one is open or nothing is left; any other refusal → on the case + the agent's bell
create or replace function public.icare_pull_auto(p_case bigint, p_why text, p_who text) returns boolean
language plpgsql security definer set search_path = public as $$
declare c dlv_case; cfg jsonb := icare_pull_cfg(); is_dry boolean; msg text;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return false; end if;
  is_dry := coalesce((cfg->>'dry')::boolean, true) is not false;
  select * into c from dlv_case where id = p_case;
  if not dlv_pull_alive(c) or coalesce(c.pharmacy_id, c.pref_pharmacy) is null then return false; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel')) then return false; end if;
  if jsonb_array_length(icare_pull_left(c, is_dry)) = 0 then return false; end if;
  -- a dry run is shown once per pharmacy, not at every step
  if is_dry and exists (select 1 from icare_pull where case_id = c.id and dry and status in ('done', 'skipped') and pharmacy_id = coalesce(c.pharmacy_id, c.pref_pharmacy)) then return false; end if;
  begin
    perform icare_pull_request_by(c.id, coalesce(nullif(p_who, ''), 'the system') || ' (' || p_why || ')');
    return true;
  exception when others then
    msg := left(sqlerrm, 200);
    insert into dlv_event (case_id, actor, actor_name, changes)
    values (c.id, auth.uid(), coalesce(nullif(p_who, ''), 'the system'), jsonb_build_object('icare_pull', jsonb_build_array(null, 'not asked by itself (' || p_why || '): ' || msg)));
    perform dlv_notify('team', c.id, null, 'pull_not_asked', 'bad', '⛔ Approval not asked – case #' || c.id, msg || ' – fix it, then press the button in the case', 'notask:' || c.id || ':' || md5(msg));
    return false;
  end;
end $$;
revoke all on function public.icare_pull_auto(bigint, text, text) from public, anon, authenticated;

-- the case: the pharmacy chosen (before it is sent), or the member agreed after the choice
create or replace function public.dlv_case_pull_on_choice() returns trigger language plpgsql security definer set search_path = public as $$
declare who text;
begin
  if new.pharmacy_id is not null or new.pref_pharmacy is null or not dlv_pull_alive(new) then return null; end if;
  if new.pref_pharmacy is not distinct from old.pref_pharmacy and dlv_pull_alive(old) then return null; end if;
  select name into who from profiles where id = auth.uid();
  perform icare_pull_auto(new.id, case when new.pref_pharmacy is distinct from old.pref_pharmacy then 'pharmacy chosen' else 'member agreed' end,
                          coalesce(who, nullif(current_setting('dlv.actor', true), '')));
  return null;
exception when others then
  raise warning 'approval not asked for case %: %', new.id, sqlerrm;   -- never blocks the case change
  return null;
end $$;
drop trigger if exists dlv_case_pull_on_choice on public.dlv_case;
create trigger dlv_case_pull_on_choice after update of pref_pharmacy, decision, stage on public.dlv_case
  for each row execute function public.dlv_case_pull_on_choice();

-- as 20261231120000, the one change: icare_pull_auto (the choice may have asked already)
create or replace function public.dlv_send_pharmacy(p_cases bigint[], p_provider bigint, p_day date, p_new_day boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; b dlv_batch; cfg jsonb := dlv_batch_cfg(); big int; big_h numeric; small_h numeric;
        ids bigint[]; n_add int; n_after int; lead numeric; need numeric; bad text; who text; cid bigint; pulls int := 0; pull_note text;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  ids := array(select distinct x from unnest(coalesce(p_cases, '{}')) x where x is not null);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if;
  if cardinality(ids) > 500 then raise exception 'At most 500 cases at once'; end if;
  big := greatest(1, least(500, coalesce((cfg->>'big')::int, 40)));
  big_h := greatest(0, least(168, coalesce((cfg->>'bigLeadH')::numeric, 48)));
  small_h := greatest(0, least(168, coalesce((cfg->>'smallLeadH')::numeric, 24)));
  select * into pv from dlv_provider where id = p_provider;
  if pv.id is null or not pv.active then raise exception 'This pharmacy is not active on the portal'; end if;
  if p_day is null or p_day < (now() at time zone 'Africa/Cairo')::date then raise exception 'That day has passed'; end if;
  if not (extract(dow from p_day)::smallint = any (pv.work_days)) then raise exception '% does not work on % %', pv.name, trim(to_char(p_day, 'Day')), to_char(p_day, 'DD/MM'); end if;
  if p_day = any (pv.holidays) then raise exception '% is closed on % (holiday)', pv.name, to_char(p_day, 'DD/MM/YYYY'); end if;

  perform pg_advisory_xact_lock(734001, p_provider::int);
  insert into dlv_batch (provider_id, day) values (p_provider, p_day) on conflict (provider_id, day) do nothing;
  select * into b from dlv_batch where provider_id = p_provider and day = p_day for update;

  perform 1 from dlv_case where id = any (ids) for update;
  select count(*) into n_add from dlv_case where id = any (ids);
  if n_add <> cardinality(ids) then raise exception 'Some cases were not found'; end if;
  select string_agg('#' || id || ' is ' || stage, ', ') into bad from (select id, stage from dlv_case where id = any (ids) and stage <> 'details_confirmed' order by id limit 5) s;
  if bad is not null then raise exception 'Only cases with confirmed details go to the pharmacy: %', bad; end if;
  if not p_new_day then
    select string_agg('#' || id || ' is for ' || coalesce(to_char(slot_date, 'DD/MM'), 'no day'), ', ') into bad
      from (select id, slot_date from dlv_case where id = any (ids) and slot_date is distinct from p_day order by id limit 5) s;
    if bad is not null then raise exception 'Not the member’s day: % – choose that day, or tick that the member agreed to the new day', bad; end if;
  end if;

  n_after := b.n + n_add;
  if pv.daily_cap is not null and n_after > pv.daily_cap then
    raise exception '% is full on %: % of % already – % more do not fit', pv.name, to_char(p_day, 'DD/MM'), b.n, pv.daily_cap, n_add;
  end if;
  lead := round((extract(epoch from ((p_day::timestamp at time zone 'Africa/Cairo') - now())) / 3600)::numeric, 1);
  need := case when n_after > big then big_h else small_h end;
  -- (21n) today / tomorrow: the member chose it because the medicine waits on i-CARE (posted / partial)
  if n_after <= big and p_day <= (now() at time zone 'Africa/Cairo')::date + 1
     and not exists (select 1 from dlv_case where id = any (ids) and coalesce(mtype, '') not in ('posted', 'partial')) then need := 0;
  elsif lead < need then
    raise exception 'Too late for % at %: % case(s) that day must reach the pharmacy % h before the day (only % h left)', to_char(p_day, 'DD/MM'), pv.name, n_after, need, lead;
  end if;

  perform set_config('dlv.batch', '1', true);
  update dlv_case set pharmacy_id = p_provider, batch_id = b.id, slot_date = p_day, back_reason = null, stage = 'at_provider' where id = any (ids);
  perform set_config('dlv.batch', '', true);
  update dlv_batch set n = n_after, first_sent_at = coalesce(first_sent_at, now()), last_sent_at = now() where id = b.id;
  select name into who from profiles where id = auth.uid();
  insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, lead_h, need_h, new_day)
    values (b.id, 'send', who, ids, b.n, n_after, lead, need, coalesce(p_new_day, false));

  -- 21c: the approval pull on THIS pharmacy, asked by itself (the same checks as the button; a refusal never stops the send)
  if coalesce((icare_pull_cfg()->>'on')::boolean, false) then
    foreach cid in array ids loop
      begin
        if icare_pull_auto(cid, 'sent to the pharmacy', who) then pulls := pulls + 1; end if;
      exception when others then
        pull_note := sqlerrm;
        insert into dlv_event (case_id, actor, actor_name, changes)
        values (cid, auth.uid(), coalesce(who, '?'), jsonb_build_object('icare_pull', jsonb_build_array(null, 'not asked: ' || left(sqlerrm, 160))));
      end;
    end loop;
  else
    pull_note := 'the approval pull is switched off (Admin › Pharmacy portal)';
  end if;
  return jsonb_build_object('batch', b.id, 'pharmacy', pv.name, 'day', p_day, 'sent', n_add, 'n', n_after, 'lead_h', lead, 'need_h', need,
                            'pulls', pulls, 'pull_note', pull_note);
end $$;

revoke all on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) from public, anon;
grant execute on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) to authenticated;

-- the withdrawal goes from off / dry run to real: the agreed cases with a chosen pharmacy, not sent yet, are asked now
create or replace function public.events_pull_switch() returns trigger language plpgsql security definer set search_path = public as $$
declare was jsonb; x record; who text; n int := 0;
begin
  if new.type is distinct from 'settings' or new.d->>'section' is distinct from 'icarePull' then return null; end if;
  if not (coalesce((new.d->'value'->>'on')::boolean, false) and not coalesce((new.d->'value'->>'dry')::boolean, true)) then return null; end if;
  select d->'value' into was from events where type = 'settings' and d->>'section' = 'icarePull' and seq < new.seq order by seq desc limit 1;
  if coalesce((was->>'on')::boolean, false) and not coalesce((was->>'dry')::boolean, true) then return null; end if;   -- it was real already
  select name into who from profiles where id = auth.uid();
  for x in select d.id from dlv_case d where d.removed_at is null and d.decision = 'agreed' and d.pharmacy_id is null and d.pref_pharmacy is not null
             and d.stage in ('agreed', 'details_confirmed') and d.created_at > now() - interval '30 days'   -- chosen, not sent yet (sent ones were asked at the send)
             and not exists (select 1 from icare_pull p where p.case_id = d.id and not p.dry and p.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel', 'done'))
           order by d.id limit 50 loop
    if icare_pull_auto(x.id, 'the withdrawal was switched on', who) then n := n + 1; end if;
  end loop;
  return null;
exception when others then
  raise warning 'switch-on asks failed: %', sqlerrm;   -- never blocks saving the settings
  return null;
end $$;
drop trigger if exists events_pull_switch on public.events;
create trigger events_pull_switch after insert on public.events for each row execute function public.events_pull_switch();

-- the test card: a WhatsApp for the case's agent goes to the test number (the card's own mobile when it is a test number)
create or replace function public.wa_outbox_test_card() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; d text; wa jsonb;
begin
  if new.purpose is distinct from 'dlv_agent' or coalesce(new.ref, '') !~ '^dlv:[0-9]+:' then return new; end if;
  select * into c from dlv_case where id = substring(new.ref from '^dlv:([0-9]+):')::bigint;
  if c.id is null or not dlv_test_card(c.member) then return new; end if;
  d := dlv_member_to(c);
  if d is null or d like '!%' then
    select value into wa from portal_state where key = 'wa_config';
    d := (select t from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t ~ '^01[0125][0-9]{8}$' limit 1);
  end if;
  if d is null then return null; end if;   -- no test number: not sent at all
  new.chat_id := '20' || substr(d, 2) || '@c.us';
  new.chat_name := left(new.chat_name || ' · test card → …' || right(d, 3), 80);
  return new;
end $$;
drop trigger if exists wa_outbox_test_card on public.wa_outbox;
create trigger wa_outbox_test_card before insert on public.wa_outbox for each row execute function public.wa_outbox_test_card();

notify pgrst, 'reload schema';
