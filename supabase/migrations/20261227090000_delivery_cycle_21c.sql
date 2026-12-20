-- 21c (20 Dec 2026): the delivery cycle end to end – the user's decisions of 20 Dec (memory: delivery-cycle-decisions):
--   1. "🗑 Remove case" – managers (supervisor) and admins only, with a reason. NOT a delete: the case is cancelled and hidden,
--      everything stays (steps, messages, pulls) and an admin can restore it. A new case can be made for the member at once.
--   2. "📤 Send to pharmacy" asks for the i-CARE approval pull on that pharmacy by itself (when the pull is switched on).
--   3. During the pilot only the case's agent (or a manager / admin) may press ✓ on the medicines screen.
--   4. The member gets a WhatsApp when the case goes to the pharmacy and when it is ready (same switches as every member
--      message: WhatsApp on, member messages on, "test numbers only" while member offers are in test).
--   5. The member's messages name the case's agent as the contact (name + WhatsApp); the team number when no agent is set.
-- Undo: drop the functions / trigger below; drop index dlv_case_one and re-create it without "where removed_at is null";
--   re-run dlv_case_guard and dlv_send_pharmacy from 20261218090000 and icare_pull_decide from 20261226090000;
--   alter table public.dlv_case drop column removed_at, drop column removed_by, drop column removed_reason, drop column removed_stage.

-- ---- 1. Remove / restore ----
alter table public.dlv_case add column if not exists removed_at     timestamptz;
alter table public.dlv_case add column if not exists removed_by     text;
alter table public.dlv_case add column if not exists removed_reason text;
alter table public.dlv_case add column if not exists removed_stage  text;
-- one live case per member, month and provider – a removed case no longer counts
drop index if exists public.dlv_case_one;
create unique index if not exists dlv_case_one on public.dlv_case (cycle, member, lower(provider)) where removed_at is null;

-- the guard of 20261218090000, unchanged, plus: Remove / Restore (only through the two functions below) skip the move rules
create or replace function public.dlv_case_guard() returns trigger language plpgsql set search_path = public as $$
declare via_batch boolean := coalesce(current_setting('dlv.batch', true), '') = '1';
        via_remove boolean := coalesce(current_setting('dlv.remove', true), '') = '1';
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'prepared' then raise exception 'A new case starts as prepared'; end if;
    if new.pharmacy_id is not null or new.batch_id is not null then raise exception 'A new case has no pharmacy batch yet'; end if;
    if new.removed_at is not null then raise exception 'A new case is not removed'; end if;
    new.stage_at := now(); new.attempts := 0;
    return new;
  end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  new.created_at := old.created_at; new.created_by := old.created_by; new.cycle := old.cycle; new.member := old.member;
  if via_remove then
    if new.stage is distinct from old.stage then new.stage_at := now(); end if;
    return new;
  end if;
  if new.removed_at is distinct from old.removed_at or new.removed_stage is distinct from old.removed_stage
     or new.removed_by is distinct from old.removed_by or new.removed_reason is distinct from old.removed_reason then
    raise exception 'Use “🗑 Remove case” / “Restore” (managers and admins)';
  end if;
  if old.stage in ('closed', 'cancelled') and (new.stage is distinct from old.stage or new.provider is distinct from old.provider) then
    raise exception 'This case is % – it cannot change any more', old.stage;
  end if;
  if not via_batch and (new.pharmacy_id is distinct from old.pharmacy_id or new.batch_id is distinct from old.batch_id) then
    raise exception 'The pharmacy batch changes only with “📤 Send to pharmacy” / “↩ Take back”';
  end if;
  if not via_batch and old.stage = 'at_provider' and old.batch_id is not null and new.slot_date is distinct from old.slot_date then
    raise exception 'The case is in the pharmacy’s batch for %: “↩ Take back” first, then send it for the new day', to_char(old.slot_date, 'DD/MM');
  end if;
  if new.stage is distinct from old.stage then
    if not exists (select 1 from dlv_moves where from_stage = old.stage and to_stage = new.stage) then
      raise exception 'Not allowed: % → %', old.stage, new.stage;
    end if;
    if old.stage = 'at_provider' and new.stage = 'details_confirmed' and not via_batch then
      raise exception 'Use “↩ Take back” (it needs the reason)';
    end if;
    if new.stage = 'at_provider' and not via_batch and exists (select 1 from dlv_provider p where p.active and dlv_prov_key(new.provider) = any (p.match_keys)) then
      raise exception 'This pharmacy is on the portal – use “📤 Send to pharmacy” (it checks the day, the capacity and the 40 / 48 h rule)';
    end if;
    new.stage_at := now();
    if new.stage = 'agreed' then new.decision := 'agreed'; end if;
    if new.stage = 'not_needed' then
      new.decision := 'not_needed';
      if coalesce(trim(new.not_needed_reason), '') = '' then raise exception 'Choose the reason the member does not need it'; end if;
    end if;
    if new.stage = 'details_confirmed' and (new.destination is null or coalesce(trim(new.address), '') || coalesce(trim(new.map_link), '') = ''
        or new.slot_date is null or coalesce(trim(new.slot_window), '') = '') then
      raise exception 'Delivery details missing: home or work, the address or map link, the day and the time window';
    end if;
    if new.stage = 'delivery_failed' and coalesce(trim(new.fail_reason), '') = '' then raise exception 'Write why the delivery failed'; end if;
    if new.stage = 'cancelled' and coalesce(trim(new.cancel_reason), '') = '' then raise exception 'Write why the case is cancelled'; end if;
    if new.stage = 'rated' and new.rating is null then raise exception 'The rating (1–5) is missing'; end if;
    if new.stage = 'no_reply' then new.attempts := old.attempts + 1; new.last_attempt_at := now(); end if;
  end if;
  return new;
end $$;

create or replace function public.dlv_is_manager() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor'))
$$;

-- 🗑 Remove: cancel + hide, stop what is still waiting for it (queued WhatsApp, a pull not yet on the medicines screen, the
-- member's page link, its place in a pharmacy batch not yet received). Nothing is deleted.
create or replace function public.dlv_case_remove(p_case bigint, p_reason text) returns public.dlv_case
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; why text := left(btrim(coalesce(p_reason, '')), 300); n_wa int; n_pull int;
begin
  if not public.dlv_is_manager() then raise exception 'Only a manager (supervisor) or an admin removes a case'; end if;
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

-- Restore: back to the stage it had (not when a newer live case exists for the same member and month)
create or replace function public.dlv_case_restore(p_case bigint) returns public.dlv_case
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; was text;
begin
  if not public.dlv_is_manager() then raise exception 'Only a manager (supervisor) or an admin restores a case'; end if;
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

-- ---- 5. the member's contact: the case's agent (name + WhatsApp), else the team (pure + tested) ----
create or replace function public.dlv_contact_line(c public.dlv_case) returns text language sql stable security definer set search_path = public as $$
  select coalesce(
    (select 'متابعة طلبك: ' || p.name || ' – واتساب ' || a.mobile from profiles p join dlv_agent_phone a on a.profile_id = p.id
      where c.agent is not null and p.name = c.agent and p.active and a.mobile ~ '^01[0125][0-9]{8}$' limit 1),
    'للاستفسار: واتساب فريق الأدوية المزمنة 01011990539 أو Chronic@sarwa.life')
$$;
revoke all on function public.dlv_contact_line(public.dlv_case) from public, anon, authenticated;
-- for the server functions (offer, reminders, dispensed, delivered)
create or replace function public.dlv_contact_line_for(p_case bigint) returns text language sql stable security definer set search_path = public as $$
  select dlv_contact_line(c) from dlv_case c where c.id = p_case
$$;
revoke all on function public.dlv_contact_line_for(bigint) from public, anon, authenticated;
grant execute on function public.dlv_contact_line_for(bigint) to service_role;

-- ---- 4. the member's WhatsApp: sent to the pharmacy, ready (pure + tested) ----
create or replace function public.dlv_member_step_text(c public.dlv_case, p_kind text, p_pharmacy text, p_delivers boolean) returns text
language sql stable security definer set search_path = public as $$
  select 'أهلاً' || coalesce(' ' || nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), '') || ' 🌿' || chr(10)
    || case p_kind
         when 'sent' then 'طلب علاجك الشهري اتبعت لـ ' || coalesce(nullif(p_pharmacy, ''), 'الصيدلية') || ' ✅' || chr(10)
                          || 'وهيوصلك ' || case when c.slot_date is null then 'في المعاد اللي اخترته'
                               else 'يوم ' || (array['الأحد','الاتنين','التلات','الأربع','الخميس','الجمعة','السبت'])[extract(dow from c.slot_date)::int + 1]
                                    || ' ' || extract(day from c.slot_date)::int || '/' || extract(month from c.slot_date)::int || coalesce(' من ' || nullif(c.slot_window, ''), '') end || ' 🚚'
         else 'علاجك الشهري جاهز في ' || coalesce(nullif(p_pharmacy, ''), 'الصيدلية') || ' 📦' || chr(10)
              || case when p_delivers then 'وهيتحرك لك في معاده – هنبلغك أول ما يتصرف.' else 'وهنبلغك أول ما يتصرف علشان تستلمه.' end
       end || chr(10) || chr(10)
    || dlv_contact_line(c) || chr(10) || 'ثروة لايف للتأمين'
$$;
revoke all on function public.dlv_member_step_text(public.dlv_case, text, text, boolean) from public, anon, authenticated;

create or replace function public.dlv_case_member_wa() returns trigger language plpgsql security definer set search_path = public as $$
declare wa jsonb; offer jsonb; to_no text; pv dlv_provider; kind text; d text; v_ref text;
begin
  if new.stage is not distinct from old.stage or new.removed_at is not null or coalesce(current_setting('dlv.remove', true), '') = '1' then return null; end if;   -- not on Remove / Restore
  kind := case new.stage when 'at_provider' then 'sent' when 'ready' then 'ready' else null end;
  if kind is null then return null; end if;
  select value into wa from portal_state where key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true or coalesce((wa->>'memberOn')::boolean, false) is not true then return null; end if;
  -- the mobile as the server functions read it (normPhone)
  d := translate(coalesce(new.mobile, ''), '٠١٢٣٤٥٦٧٨٩', '0123456789'); d := regexp_replace(d, '\D', '', 'g');
  if d like '0020%' then d := substr(d, 5); elsif d like '20%' and length(d) = 12 then d := substr(d, 3); end if;
  if length(d) = 10 and d like '1%' then d := '0' || d; end if;
  if d !~ '^01[0125][0-9]{8}$' then return null; end if;
  to_no := d;
  select e.d->'value' into offer from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1;
  if coalesce((offer->>'testOnly')::boolean, true) is not false
     and not exists (select 1 from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t = to_no) then return null; end if;
  select * into pv from dlv_provider where id = new.pharmacy_id;
  v_ref := 'dlv:' || new.id || ':' || kind || case when kind = 'sent' then ':' || coalesce(new.batch_id, 0) else '' end;
  if exists (select 1 from wa_outbox where wa_outbox.ref = v_ref and status in ('queued', 'sending', 'sent')) then return null; end if;   -- once per step (ready → item missing → ready: one message)
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
  values ('member', 'dlv_' || kind, v_ref, '20' || substr(to_no, 2) || '@c.us', 'member …' || right(to_no, 3),
          dlv_member_step_text(new, kind, pv.name, coalesce(pv.delivers, false)), 'delivery (member)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'member WhatsApp not queued for case %: %', new.id, sqlerrm;   -- never blocks the case change
  return null;
end $$;
drop trigger if exists dlv_case_member_wa on public.dlv_case;
create trigger dlv_case_member_wa after update of stage on public.dlv_case for each row execute function public.dlv_case_member_wa();

-- ---- 2. 📤 Send to pharmacy (20261218090000, unchanged) + the i-CARE approval pull asked on that pharmacy ----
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
  if lead < need then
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
        perform icare_pull_request(cid); pulls := pulls + 1;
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

-- ---- 3. the ✓ on the medicines screen: the case's agent, or a manager / admin (21a + this rule) ----
create or replace function public.icare_pull_decide(p_id bigint, p_ok boolean, p_fp text, p_qty jsonb) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text; c dlv_case;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  select * into c from dlv_case where id = r.case_id;
  if p_ok and c.removed_at is not null then raise exception 'This case was removed'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then
    raise exception 'Only the case’s agent (%) or a manager / admin answers this pull', coalesce(c.agent, 'none yet – assign one');
  end if;
  if r.status <> 'waiting' then raise exception 'This pull is not waiting for a check (%)', r.status; end if;
  if p_ok then
    if r.dry then raise exception 'Dry run: ✓ is never pressed in a dry run'; end if;
    if p_fp is distinct from r.fp then raise exception 'The i-CARE screen changed – open it again'; end if;
    if jsonb_typeof(p_qty) <> 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then raise exception 'One quantity per medicine'; end if;
    if exists (select 1 from jsonb_array_elements(p_qty) q where jsonb_typeof(q) <> 'number' or (q)::numeric < 0
               or (q)::numeric > 9999) then raise exception 'Quantities must be 0 or more'; end if;
    update icare_pull set status = 'approved', decided_by = coalesce(me, '?'), decided_at = now(), qty = p_qty where id = r.id returning * into r;
  else
    update icare_pull set status = 'cancel', decided_by = coalesce(me, '?'), decided_at = now() where id = r.id returning * into r;
  end if;
  insert into dlv_event (case_id, actor, actor_name, changes)
  values (r.case_id, auth.uid(), coalesce(me, '?'), jsonb_build_object('icare_pull', jsonb_build_array(null, case when p_ok then '✓ approved by ' || coalesce(me, '?') else 'cancelled by ' || coalesce(me, '?') end)));
  return r;
end $$;
revoke all on function public.icare_pull_decide(bigint, boolean, text, jsonb) from public, anon;
grant execute on function public.icare_pull_decide(bigint, boolean, text, jsonb) to authenticated;
