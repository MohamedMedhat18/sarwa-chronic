-- 27 Dec 2026: one medicine of one member is withdrawn in ONE delivery case a month (finding M12).
-- A member can have two cases in a month (a PSP case and a GlobeMed case, or two providers). "Never asked again" looked at one case only; between two
-- cases only the i-CARE Snapshot check stood in the way of a second approval. Now an item whose exact code is already asked, approved or sent to a
-- pharmacy in another case of the same member and month is not asked again: the first one asked keeps it, the team is told (and again every day), and a
-- person corrects one of the two cases. Nothing is corrected by itself; codes only, never names.
-- Eight new functions + one trigger; five functions are created again with only these lines added. No table, no row.
-- Undo: drop trigger dlv_case_twin on public.dlv_case; create icare_pull_left again from 20261231380000, icare_pull_request_by from 20261231390000,
--   icare_pull_auto from 20261231190000, icare_pull_waiting and dlv_remind_waiting from 20261231400000; then drop the new functions
--   dlv_twin_freed(bigint, bigint), dlv_twin_ask(bigint, text, text), dlv_case_twin_guard(), dlv_twin_out(bigint, int), dlv_twins_of(bigint), dlv_twin_tell(dlv_case, text), dlv_twin_text(dlv_case), dlv_case_twins(dlv_case).

-- the agreed items of this case (not approved here yet) that another case of the same member and month has too, by the exact code.
-- hard = the other case has it already: its withdrawal is open (the older one of two), an approval is out, or the case is at a pharmacy.
create or replace function public.dlv_case_twins(c public.dlv_case) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('n', i->'n', 'medicine', i->>'medicine', 'code', k.code, 'case', o.id, 'stage', o.stage, 'provider', o.provider, 'hard', h.pull or h.sent, 'gone', not dlv_pull_alive(o),
           'no', (select string_agg(distinct nullif(btrim(p.ssnbr), ''), ' ') from icare_pull p where p.case_id = o.id and not p.dry and p.status in ('done', 'skipped') and p.alert is distinct from 'reversed')) order by (i->>'n')::int, o.id), '[]'::jsonb)
    from jsonb_array_elements(icare_pull_left_all(c, false)) i
    cross join lateral (select upper(btrim(coalesce(i->>'med_code', ''))) as code) k
    join dlv_case o on o.member = c.member and o.cycle = c.cycle and o.id <> c.id
    cross join lateral (
      select dlv_pull_alive(o) and z.item as has, z.item from (select exists (select 1 from jsonb_array_elements(o.items) with ordinality t(y, m) where upper(btrim(coalesce(y->>'med_code', ''))) = k.code
                 and (jsonb_array_length(coalesce(o.chosen, '[]'::jsonb)) = 0 or o.chosen @> to_jsonb((m - 1)::int))) as item) z) a
    cross join lateral (
      select (a.has and o.stage in ('at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivery_failed', 'delivered', 'rated', 'closed'))
               or (a.item and o.approval_path is not null and not exists (select 1 from icare_pull p where p.case_id = o.id and not p.dry and p.got is not null)) as sent,   -- or it has an approval the pharmacy made itself, also when the case was stopped
        exists (select 1 from icare_pull p where p.case_id = o.id and not p.dry and (
            (p.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') and exists (select 1 from jsonb_array_elements(p.items) y where upper(btrim(coalesce(y->>'med_code', ''))) = k.code)
               and p.id < coalesce((select min(q.id) from icare_pull q where q.case_id = c.id and not q.dry and q.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel')), 9223372036854775807))
         or (p.status in ('done', 'skipped') and p.alert is distinct from 'reversed' and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p.got) = 'array' then p.got else '[]'::jsonb end) g
               where upper(btrim(coalesce(g->>'code', ''))) = k.code or exists (select 1 from jsonb_array_elements(p.items) y where y->>'n' = g->>'n' and upper(btrim(coalesce(y->>'med_code', ''))) = k.code))))) as pull) h
   where k.code <> '' and (a.has or h.pull or h.sent)
$$;
revoke all on function public.dlv_case_twins(public.dlv_case) from public, anon, authenticated;
grant execute on function public.dlv_case_twins(public.dlv_case) to service_role;

create or replace function public.dlv_twin_text(c public.dlv_case) returns text language sql stable security definer set search_path = public as $$
  select left(string_agg(t.x, ' + '), 700) || '. One of the two cases must be corrected (open the case)'
    from (select (w->>'medicine') || ' (' || (w->>'code') || ') is in case #' || string_agg(distinct w->>'case', ', #') || ' of this member already' as x
            from jsonb_array_elements(dlv_case_twins(c)) w where (w->>'hard')::boolean group by w->>'n', w->>'medicine', w->>'code') t
$$;
revoke all on function public.dlv_twin_text(public.dlv_case) from public, anon, authenticated;
grant execute on function public.dlv_twin_text(public.dlv_case) to service_role;

-- a medicine is free again: this case asks for it now. A withdrawal that is still planned takes it along; a running one is left alone (tried again later)
create or replace function public.dlv_twin_ask(p_case bigint, p_why text, p_who text) returns boolean language plpgsql security definer set search_path = public as $$
declare c dlv_case; its jsonb;
begin
  select * into c from dlv_case where id = p_case for update;
  if not dlv_pull_alive(c) then return false; end if;
  its := icare_pull_left(c, false);
  if jsonb_array_length(its) > 0 then
    update icare_pull set items = its, rest = false where case_id = c.id and not dry and status = 'queued' and items is distinct from its;
    if found then perform dlv_pull_event(c.id, 'the planned withdrawal now asks for: ' || icare_pull_items_text(its, ' + ') || ' (' || p_why || ')'); return true; end if;
  end if;
  return icare_pull_auto(c.id, p_why, p_who);
end $$;
revoke all on function public.dlv_twin_ask(bigint, text, text) from public, anon, authenticated;

-- the team only, in the app
create or replace function public.dlv_twin_tell(c public.dlv_case, p_key text) returns boolean language plpgsql security definer set search_path = public as $$
declare t text := dlv_twin_text(c);
begin
  if t is null then return false; end if;
  return dlv_notify('team', c.id, null, 'twin_item', 'bad', '⛔ The same medicine in two cases – case #' || c.id, t || '. No second approval is asked', p_key);
end $$;
revoke all on function public.dlv_twin_tell(public.dlv_case, text) from public, anon, authenticated;

-- ---- what is still to be asked: not what another case has ----
create or replace function public.icare_pull_left(c public.dlv_case, p_dry boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select case when p_dry then icare_pull_left_all(c, true) else (select coalesce(jsonb_agg(i order by k), '[]'::jsonb) from jsonb_array_elements(icare_pull_left_all(c, false)) with ordinality t(i, k)
    where not exists (select 1 from icare_pull p, jsonb_array_elements(p.left_ok->'items') y where p.case_id = c.id and p.left_ok is not null and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
      and not exists (select 1 from jsonb_array_elements(dlv_case_twins(c)) w where (w->>'hard')::boolean and w->>'n' = i->>'n')) end
$$;
revoke all on function public.icare_pull_left(public.dlv_case, boolean) from public, anon, authenticated;
grant execute on function public.icare_pull_left(public.dlv_case, boolean) to service_role;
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
  if jsonb_array_length(its) = 0 and dlv_twin_text(c) is not null then raise exception '%', dlv_twin_text(c); end if;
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
create or replace function public.icare_pull_auto(p_case bigint, p_why text, p_who text) returns boolean
language plpgsql security definer set search_path = public as $$
declare c dlv_case; cfg jsonb := icare_pull_cfg(); is_dry boolean; msg text;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return false; end if;
  is_dry := coalesce((cfg->>'dry')::boolean, true) is not false;
  select * into c from dlv_case where id = p_case;
  if not dlv_pull_alive(c) or coalesce(c.pharmacy_id, c.pref_pharmacy) is null then return false; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel')) then return false; end if;
  if not is_dry then perform dlv_twin_tell(c, 'twin:' || c.id); end if;   -- (27 Dec 2026) the same medicine in another case: a person decides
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
       where not exists (select 1 from jsonb_array_elements(dlv_case_twins(c)) w2 where (w2->>'hard')::boolean and w2->>'n' = i->>'n')   -- its own question
         and not exists (select 1 from icare_pull o, jsonb_array_elements(o.items) y where o.case_id = c.id and not o.dry and o.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
         and not coalesce((   -- the last Snapshot check that knew this item, on the case's pharmacy: approved there already
               select exists (select 1 from jsonb_array_elements(coalesce(h.have_here, '[]'::jsonb) || coalesce((select jsonb_agg(m) from jsonb_array_elements(case when jsonb_typeof(h.missing) = 'array' then h.missing else '[]'::jsonb end) m where (m->>'here')::boolean), '[]'::jsonb)) y where (y->>'ph' is null or y->>'ph' = h.pharmacy_id::text) and y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine')
                 from icare_pull h where h.case_id = c.id and not h.dry and h.pharmacy_id = coalesce(c.pharmacy_id, c.pref_pharmacy) and (h.have_here is not null or h.missing is not null)
                  and exists (select 1 from jsonb_array_elements(h.items) y where y->>'n' = i->>'n' and y->>'medicine' is not distinct from i->>'medicine') order by h.id desc limit 1), false)) w
    left join lateral (   -- ✓ was pressed but the approval is not usable until a person answers on the case (asked once before)
      select p.id, p.alert, (coalesce((select max(d.at) from dlv_notice d where d.case_id = c.id and d.pull_id = p.id and d.kind = 'pull_' || p.alert), p.done_at, p.created_at) at time zone 'Africa/Cairo')::date as at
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
declare x record; tc dlv_case; cai timestamp := now() at time zone 'Africa/Cairo'; k text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); n int := 0;
begin
  -- the other case does not have it any more (cancelled, taken out): this one is asked now, as after any change; the agent's ✓ stays
  for tc in select d.* from dlv_case d where exists (select 1 from dlv_notice o where o.kind = 'twin_item' and o.seen_by is distinct from '(no longer waiting)' and o.case_id = d.id) and dlv_pull_alive(d) and dlv_twin_text(d) is null
             and not exists (select 1 from icare_pull p where p.case_id = d.id and not p.dry and p.status in ('preparing', 'waiting', 'approved', 'cancel')) loop
    perform dlv_twin_ask(tc.id, 'the other case does not have the medicine any more', null);
  end loop;
  update dlv_notice o set seen_at = coalesce(o.seen_at, now()), seen_by = '(no longer waiting)' where o.kind = 'twin_item' and o.seen_by is distinct from '(no longer waiting)'
     and not exists (select 1 from dlv_case d where d.id = o.case_id and dlv_pull_alive(d) and (dlv_twin_text(d) is not null
           or exists (select 1 from icare_pull p where p.case_id = d.id and not p.dry and p.status in ('preparing', 'waiting', 'approved', 'cancel'))));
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
  -- the same medicine in two cases of one member: said again every day until one of the two cases is corrected
  for tc in select d.* from dlv_case d where dlv_pull_alive(d) and d.stage <> 'closed' and d.created_at > now() - interval '90 days'
              and exists (select 1 from dlv_case e where e.member = d.member and e.cycle = d.cycle and e.id <> d.id) and dlv_twin_text(d) is not null limit 200 loop
    if dlv_twin_tell(tc, 'twin:' || tc.id || ':' || k) then n := n + 1; end if;
  end loop;
  return n;
end $$;
revoke all on function public.dlv_remind_waiting() from public, anon, authenticated;
grant execute on function public.dlv_remind_waiting() to service_role;

-- ---- a case does not go to a pharmacy with a medicine another case has: the pharmacy would make its own approval ----
create or replace function public.dlv_case_twin_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare t text := dlv_twin_text(new);
begin
  if t is not null then raise exception 'Case #%: %', new.id, t; end if;
  return new;
end $$;
revoke all on function public.dlv_case_twin_guard() from public, anon, authenticated;
drop trigger if exists dlv_case_twin on public.dlv_case;
create trigger dlv_case_twin before update of stage on public.dlv_case for each row when (new.stage = 'at_provider' and old.stage is distinct from new.stage and old.removed_at is null) execute function public.dlv_case_twin_guard();

-- ---- the case window: what it shows, and "take it out of this case" ----
create or replace function public.dlv_twins_of(p_case bigint) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c dlv_case;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select * into c from dlv_case where id = p_case;
  if c.id is null or c.removed_at is not null or c.stage in ('cancelled', 'not_needed') then return '[]'::jsonb; end if;
  return dlv_case_twins(c);
end $$;
revoke all on function public.dlv_twins_of(bigint) from public, anon;
grant execute on function public.dlv_twins_of(bigint) to authenticated;

create or replace function public.dlv_twin_out(p_case bigint, p_n int) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; w jsonb; ch jsonb; tw jsonb;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is not null then raise exception 'Case not found'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin does this', coalesce(c.agent, 'none yet – assign one'); end if;
  if c.stage in ('prepared', 'offered', 'no_reply', 'call_list') then raise exception 'The member has not answered this case yet – the answer would put the medicine back. Correct the other case, or wait for the answer'; end if;
  if c.stage in ('cancelled', 'not_needed') then raise exception 'Not at this stage (%)', c.stage; end if;
  if c.stage in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed') and not public.dlv_is_manager() then raise exception 'The pharmacy has dispensed this case: only a manager / admin records that this medicine was not given'; end if;
  tw := dlv_case_twins(c);
  select x into w from jsonb_array_elements(tw) x where (x->>'n')::int = p_n limit 1;
  if w is null then raise exception 'This medicine is not in another case any more – open the case again'; end if;
  select jsonb_agg(n order by n) into ch from (select (k - 1)::int as n from jsonb_array_elements(c.items) with ordinality t(i, k)
    where (jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((k - 1)::int)) and k - 1 <> p_n) z;
  if ch is null then raise exception 'It is the only medicine of this case: remove this case (🗑 Remove case), or correct case #%', w->>'case'; end if;
  update dlv_case set chosen = ch where id = c.id;
  perform dlv_pull_event(c.id, (w->>'medicine') || ' (' || (w->>'code') || ') taken out of this case by ' || coalesce(me, '?') || ': case #' || (w->>'case') || ' has it');
  if c.pharmacy_id is not null then perform dlv_notify('pharmacy', c.id, null, 'item_out', 'warn', 'طلب #' || c.id || ': صنف اتشال من الطلب', 'ما تجهزش وما تصرفش: ' || (w->>'medicine') || '. باقي الأصناف زي ما هي.', 'itemout:' || c.id || ':' || p_n || ':' || to_char(now(), 'YYYYMMDDHH24MI')); end if;
  perform dlv_twin_ask(x.id, 'case #' || c.id || ' gave the medicine up', me) from (select distinct (y->>'case')::bigint as id from jsonb_array_elements(tw) y where (y->>'n')::int = p_n) x;   -- the case that keeps it is asked, when it was waiting for this
  update dlv_notice o set seen_at = now(), seen_by = me where o.case_id = c.id and o.kind = 'twin_item' and o.seen_at is null and (select dlv_twin_text(d) from dlv_case d where d.id = c.id) is null;
end $$;
revoke all on function public.dlv_twin_out(bigint, int) from public, anon;
grant execute on function public.dlv_twin_out(bigint, int) to authenticated;

-- the other case was removed / cancelled / not needed, but its approval is still out. A person cancels it in i-CARE and says so here; then this case is asked
create or replace function public.dlv_twin_freed(p_case bigint, p_other bigint) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; o dlv_case; me text; nos text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is not null then raise exception 'Case not found'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin does this', coalesce(c.agent, 'none yet – assign one'); end if;
  select * into o from dlv_case where id = p_other for update;
  if o.id is null or o.member is distinct from c.member or o.cycle is distinct from c.cycle or not exists (select 1 from jsonb_array_elements(dlv_case_twins(c)) x where (x->>'case')::bigint = p_other and (x->>'gone')::boolean and (x->>'hard')::boolean) then
    raise exception 'Case #% does not hold a medicine of this case any more, or it is still open: correct it there', p_other; end if;
  select string_agg(nullif(btrim(ssnbr), ''), ' ') into nos from icare_pull where case_id = o.id and not dry and status in ('done', 'skipped') and alert is distinct from 'reversed';
  update icare_pull set alert = 'reversed', error = 'cancelled in i-CARE – ' || coalesce(me, '?') where case_id = o.id and not dry and status in ('done', 'skipped') and alert is distinct from 'reversed';
  update dlv_case set approval_path = null, approval_at = null, approval_by = null where id = o.id and approval_path is not null;   -- a cancelled approval is not used after a restore
  perform dlv_pull_event(o.id, 'its approval' || coalesce(' No. ' || nos, '') || ' is cancelled in i-CARE, said by ' || coalesce(me, '?') || ' on case #' || c.id);
  perform dlv_pull_event(c.id, 'the approval of case #' || o.id || coalesce(' (No. ' || nos || ')', '') || ' is cancelled in i-CARE, said by ' || coalesce(me, '?'));
  perform dlv_twin_ask(c.id, 'the approval of case #' || o.id || ' was cancelled', me);
end $$;
revoke all on function public.dlv_twin_freed(bigint, bigint) from public, anon;
grant execute on function public.dlv_twin_freed(bigint, bigint) to authenticated;
notify pgrst, 'reload schema';
