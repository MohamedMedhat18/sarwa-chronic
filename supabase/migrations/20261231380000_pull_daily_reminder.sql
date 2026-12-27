-- 27 Dec 2026: an agreed item left without an approval is said again to the team every day.
-- Before, the agent heard it once (icare_pull_say) and nothing came back to it, while the member had been told "we follow it up".
-- The reminder is a notice in the app (🔔), once a day per case from 09:00 Cairo, from the day after the withdrawal ended, until the item is
-- withdrawn, the case is closed / stopped, or the case's agent (or a manager) writes why nothing more is needed (such an item is then not asked
-- in i-CARE again either, until “Remind again”). An approval whose question nobody answered (not confirmed / on another pharmacy) is said again the same way. Nothing goes to the member,
-- to the pharmacy or to WhatsApp, and no withdrawal is asked by it. Switch: Admin › Pharmacy portal › i-CARE approval pull (icarePull.remind, on unless switched off).
-- Undo: create dlv_watch and icare_pull_left again from 20261231130000_scheduled_pull.sql, then
--   drop function public.dlv_remind_waiting(), public.icare_pull_left_ok(bigint, text, boolean), public.icare_pull_waiting_of(bigint), public.icare_pull_waiting(bigint), public.icare_pull_left_all(public.dlv_case, boolean);
--   (the columns icare_pull.left_ok / have_here and the index may stay: nothing else reads them)
alter table public.icare_pull add column if not exists left_ok jsonb;   -- {at, by, note, items}: "no approval needed any more" for these items
create index if not exists icare_pull_case on public.icare_pull (case_id, id);

alter table public.icare_pull add column if not exists have_here jsonb;   -- [{n, medicine, ph}]: what the Snapshot showed approved on pharmacy ph at the last check (portal, pullCheck): kept however the pull ends

-- ---- 0. what is left to withdraw: as before, without the items a person marked "no approval needed" (p_dry: every agreed item, as before) ----
create or replace function public.icare_pull_left_all(c public.dlv_case, p_dry boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('n', n - 1, 'medicine', i->>'medicine', 'med_code', i->>'med_code', 'qty', i->'qty', 'qty_type', i->>'qty_type') order by n), '[]'::jsonb)
    from jsonb_array_elements(c.items) with ordinality t(i, n)
   where (jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((n - 1)::int))
     and (p_dry or not exists (select 1 from icare_pull p, jsonb_array_elements(coalesce(p.got, '[]'::jsonb)) g
          where p.case_id = c.id and not p.dry and p.status in ('done', 'skipped') and p.alert is distinct from 'reversed'
            and (g->>'n') = (n - 1)::text and g->>'medicine' is not distinct from i->>'medicine'))
$$;
revoke all on function public.icare_pull_left_all(public.dlv_case, boolean) from public, anon, authenticated;
create or replace function public.icare_pull_left(c public.dlv_case, p_dry boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select case when p_dry then icare_pull_left_all(c, true) else (select coalesce(jsonb_agg(i order by k), '[]'::jsonb) from jsonb_array_elements(icare_pull_left_all(c, false)) with ordinality t(i, k)
    where not exists (select 1 from icare_pull p, jsonb_array_elements(p.left_ok->'items') y where p.case_id = c.id and p.left_ok is not null and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')) end
$$;
revoke all on function public.icare_pull_left(public.dlv_case, boolean) from public, anon, authenticated;

-- ---- 1. which items wait, since when and why (p_case null = every case) ----
-- An item waits when it is agreed, no withdrawal has it, none that is open will ask for it, and it was not already approved on this pharmacy.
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
        from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy') order by p.id desc limit 1) qs on true
    cross join lateral (select coalesce(least(w.since, qs.at), (z.at at time zone 'Africa/Cairo')::date) as since) x
   where (p_case is null or c.id = p_case) and dlv_pull_alive(c) and (c.stage <> 'closed' or (p_case is not null and w.handled is not null)) and   -- closed: nothing waits; its window still shows what was marked not needed
          coalesce(c.pharmacy_id, c.pref_pharmacy) is not null and z.pid is not null
     and (c.approval_path is null or z.had or qs.id is not null)   -- an approval the pharmacy uploaded, with no withdrawal of ours: the case has its approval (as in icare_pull_request_by)
     and (w.items is not null or w.handled is not null or qs.id is not null)
$$;
revoke all on function public.icare_pull_waiting(bigint) from public, anon, authenticated;
grant execute on function public.icare_pull_waiting(bigint) to service_role;

-- the case window
create or replace function public.icare_pull_waiting_of(p_case bigint) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  return (select jsonb_build_object('since', w.since, 'days', w.days, 'items', w.items, 'handled', w.handled, 'question', w.question) from icare_pull_waiting(p_case) w);
end $$;
revoke all on function public.icare_pull_waiting_of(bigint) from public, anon;
grant execute on function public.icare_pull_waiting_of(bigint) to authenticated;

-- ---- 2. "nothing more is needed", with the reason; p_off = remind (and ask in i-CARE) again ----
create or replace function public.icare_pull_left_ok(p_case bigint, p_note text, p_off boolean default false) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; w record; nt text := left(btrim(coalesce(p_note, '')), 300);
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin answers this', coalesce(c.agent, 'none yet – assign one'); end if;
  if coalesce(p_off, false) then
    update icare_pull set left_ok = null where case_id = c.id and left_ok is not null;
    if found then perform dlv_pull_event(c.id, 'the daily approval reminder is on again'); end if;
    return;
  end if;
  if length(nt) < 3 then raise exception 'Write why no approval is needed any more'; end if;
  select * into w from icare_pull_waiting(c.id);
  if w.items is null then raise exception 'No item of this case waits for an approval'; end if;
  update icare_pull set left_ok = jsonb_build_object('at', now(), 'by', me, 'note', concat_ws(' · ', left_ok->>'note', nt),
      'items', coalesce(left_ok->'items', '[]'::jsonb) || (select jsonb_agg(jsonb_build_object('n', i->'n', 'medicine', i->>'medicine')) from jsonb_array_elements(w.items) i)) where id = w.pull_id;
  perform dlv_pull_event(c.id, 'no approval needed any more (' || nt || '): ' || icare_pull_items_text(w.items, ' + '));
  update dlv_notice n set seen_at = now(), seen_by = me where n.case_id = c.id and n.kind = 'pull_left' and n.seen_at is null;
end $$;
revoke all on function public.icare_pull_left_ok(bigint, text, boolean) from public, anon;
grant execute on function public.icare_pull_left_ok(bigint, text, boolean) to authenticated;

-- ---- 3. the reminder ----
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
        left(concat_ws(' · ', case x.question when 'unconfirmed' then '✓ was pressed but nobody confirmed the approval: look in i-CARE and answer on the case' when 'wrong_pharmacy' then 'the approval is on another pharmacy: cancel it in i-CARE and answer on the case' end,
          left(icare_pull_missing_note(x.items), 700) || '. Withdraw it, or write on the case why it is not needed'), 990), 'remind:' || x.case_id || ':' || k) then
      n := n + 1;
      update dlv_notice o set seen_at = now(), seen_by = '(said again ' || to_char(cai, 'DD/MM') || ')' where o.case_id = x.case_id and o.kind = 'pull_left' and o.seen_at is null and o.once_key <> 'remind:' || x.case_id || ':' || k;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.dlv_remind_waiting() from public, anon, authenticated;
grant execute on function public.dlv_remind_waiting() to service_role;

-- ---- 4. the watcher (every 2 minutes) calls it; the rest is as in 20261231130000 ----
create or replace function public.dlv_watch() returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); h jsonb; x record; c dlv_case; n_late int := 0; n_again int := 0; n_told int := 0; n_noap int := 0; tonight int; cai timestamp := now() at time zone 'Africa/Cairo'; t text; n_left int := 0;
begin
  perform icare_pull_timeouts();
  if coalesce((cfg->>'on')::boolean, false) then
    -- due 30 minutes ago and still not started (the PC is off, i-CARE is signed out, or the switch went to dry run)
    for x in select p.id, p.case_id, p.due_at from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < now() - interval '30 minutes' order by p.due_at limit 50 loop
      if dlv_notify('team', x.case_id, x.id, 'pull_late', 'bad', '⏰ The withdrawal did not start', 'Planned for ' || to_char(x.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || '. Check that the Chronic PC is on and i-CARE is signed in – it starts by itself then', 'late:' || x.id || ':' || to_char(cai, 'YYYYMMDD')) then
        n_late := n_late + 1; select * into c from dlv_case where id = x.case_id;
        if n_late <= 5 then perform dlv_agent_send(c, '⏰ The approval withdrawal did not start – check the Chronic PC and the i-CARE sign-in', 'dlv:' || c.id || ':late:' || x.id || ':' || to_char(cai, 'YYYYMMDD'), null); end if;
      end if;
    end loop;
    -- evening check: something waits for 00:01 and i-CARE is not signed in (the code stays a person's step)
    select count(*) into tonight from icare_pull p where p.status = 'queued' and not p.dry and p.due_at between now() and now() + interval '5 hours';
    if tonight > 0 and extract(hour from cai) >= 20 then
      select ps.value into h from portal_state ps where ps.key = 'icare_health';
      if h->>'state' is distinct from 'ok' or coalesce(nullif(h->>'at', '')::timestamptz, '-infinity') < now() - interval '15 minutes' then
        perform dlv_notify('team', null, null, 'icare_not_ready', 'bad', '🔑 Sign in to i-CARE before midnight', tonight || ' approval(s) are planned for 00:01 and i-CARE is not connected now', 'ready:' || to_char(cai, 'YYYYMMDD'));
      end if;
    end if;
    -- delivered, and no approval is on its way
    if not coalesce((cfg->>'dry')::boolean, true) then
      for x in select d.id from dlv_case d where d.stage in ('delivered', 'rated') and d.removed_at is null and d.approval_path is null and d.stage_at > now() - interval '7 days'
                 and not exists (select 1 from icare_pull p where p.case_id = d.id and not p.dry and (p.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') or (p.status = 'done' and p.alert is null))) limit 50 loop
        if dlv_notify('team', x.id, null, 'no_approval', 'bad', '⛔ Delivered without an approval', 'Withdraw it now from the case, or attach it by hand', 'noap:' || x.id) then n_noap := n_noap + 1; end if;
      end loop;
    end if;
  end if;
  -- WhatsApp that failed: once more after 10 minutes, then the agent hears it in the app (the pharmacy still has it on the portal)
  for x in select w.id, w.ref, w.purpose, w.error, w.resent, w.chat_name from wa_outbox w where w.status = 'failed' and w.ref like 'dlv:%' and w.created_at > now() - interval '24 hours' and coalesce(w.taken_at, w.created_at) < now() - interval '10 minutes'
             and not exists (select 1 from dlv_notice n where n.once_key = 'wa:' || w.id) order by w.id limit 50 loop
    -- the case was stopped meanwhile: an old message is not sent any more (only "stop" to the pharmacy still is)
    if x.purpose <> 'dlv_group_stop' and exists (select 1 from dlv_case d where d.id = substring(x.ref from '^dlv:(\d+)')::bigint and (d.removed_at is not null or d.stage in ('cancelled', 'not_needed'))) then continue; end if;
    if x.resent = 0 and coalesce(x.error, '') !~* '^(not sent|no answer from the PC|not a|group no longer)' then   -- "no answer" may have been delivered: never twice
      update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by itself: ' || left(coalesce(x.error, ''), 150) where id = x.id and status = 'failed'; n_again := n_again + 1;
    else
      t := substring(x.ref from '^dlv:(\d+)');
      if exists (select 1 from dlv_case where id = t::bigint) and dlv_notify('team', t::bigint, null, 'msg_failed', 'warn', '✉ A WhatsApp was not delivered', coalesce(x.chat_name, '') || ' (' || x.purpose || '): ' || left(coalesce(x.error, '?'), 200) || case when x.purpose like 'dlv_group%' then ' – the pharmacy sees it on the portal' else ' – please call' end, 'wa:' || x.id) then n_told := n_told + 1; end if;
    end if;
  end loop;
  -- (27 Dec 2026) items still without an approval: said again every day. A fault here never stops the rest
  begin if extract(minute from now())::int % 10 < 2 then n_left := dlv_remind_waiting(); end if;
  exception when others then raise warning 'approval reminder: %', sqlerrm; begin perform dlv_notify('team', null, null, 'automation_error', 'bad', '⛔ The daily approval reminder did not run', sqlerrm, 'err:remind:' || to_char(cai, 'YYYYMMDD')); exception when others then null; end; end;
  return jsonb_build_object('late', n_late, 'resent', n_again, 'told', n_told, 'no_approval', n_noap, 'left', n_left);
end $$;
revoke all on function public.dlv_watch() from public, anon, authenticated;
grant execute on function public.dlv_watch() to service_role;
notify pgrst, 'reload schema';
