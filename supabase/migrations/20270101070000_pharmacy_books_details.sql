-- 35g (1 Jan 2027): a pharmacy that was told early may call the member itself and record the address, the area, the day and the time on its portal.
-- The case then goes to it by itself, with the same checks as the automatic send; what does not pass waits for our team. "No answer" and "does not need it"
-- only tell the team: a pharmacy never ends a case. Behind settings › dlvSendNow.book = [pharmacy ids] (nobody by default). Additive only.
-- Back: set book to []. The column and the functions may stay.
begin;
alter table public.dlv_early add column if not exists calls jsonb not null default '[]'::jsonb;   -- [{ at, by, what: no_answer | not_needed | details | held, note }]

create or replace function public.dlv_book_on(p_provider bigint) returns boolean language sql stable security definer set search_path = public as $$
  select dlv_now_on(p_provider) and coalesce((select case when jsonb_typeof(s.v->'book') = 'array' then s.v->'book' @> to_jsonb(p_provider) else false end
    from (select e.d->'value' as v from events e where e.type = 'settings' and e.d->>'section' = 'dlvSendNow' order by e.seq desc limit 1) s), false)
$$;

-- is there an address the courier can use? (the area alone is not one)
create or replace function public.dlv_has_address(c public.dlv_case) returns boolean language sql immutable set search_path = public as $$
  select coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and btrim(c.address) is distinct from btrim(c.area))
$$;

-- why this pharmacy may not record anything for the case now ('' = it may)
create or replace function public.dlv_book_why(c public.dlv_case, p_provider bigint) returns text language sql stable security definer set search_path = public as $$
  select case when not exists (select 1 from dlv_provider v where v.id = p_provider and v.active) or not dlv_book_on(p_provider) then 'off'
    when c.id is null or c.removed_at is not null or c.source = 'trial' then 'gone'
    when c.pharmacy_id = p_provider then 'done'
    when not exists (select 1 from dlv_early e where e.case_id = c.id and e.pharmacy_id = p_provider and e.state = 'open') or c.pref_pharmacy is distinct from p_provider then 'gone'
    when c.stage = 'details_confirmed' then 'done' when c.stage <> 'agreed' or c.decision is distinct from 'agreed' then 'gone'
    when exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then 'call' else '' end
$$;

-- what the form shows: the days this pharmacy and this member can have (the same rule as the send), and what is known already. Never the address itself
create or replace function public.dlv_book_form(p_case bigint, p_provider bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; why text; d date; s date; days jsonb := '[]'::jsonb;
begin
  select * into c from dlv_case where id = p_case; why := dlv_book_why(c, p_provider); if why <> '' then return jsonb_build_object('ok', false, 'code', why); end if;
  s := coalesce(c.cycle_start, c.cycle); d := greatest((now() at time zone 'Africa/Cairo')::date + 1, s);
  while d < (s + interval '1 month')::date loop if dlv_day_why(c, d, now(), true) = '' then days := days || to_jsonb(to_char(d, 'YYYY-MM-DD')); end if; d := d + 1; end loop;
  if days = '[]'::jsonb then perform dlv_notify('team', c.id, null, 'ask_call', 'warn', '📞 No free delivery day for the pharmacy – agree the day with the member', 'The pharmacy wanted to record the details, but no delivery day is free in this cycle', 'bookday:' || c.id || ':' || to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD')); end if;
  return jsonb_build_object('ok', true, 'days', days, 'has_address', dlv_has_address(c), 'destination', c.destination, 'area', coalesce(c.area, ''), 'slot_date', c.slot_date, 'slot_window', coalesce(c.slot_window, ''));
end $$;

-- the pharmacy called the member. p = { what, destination, address, map_link, area, slot_date, slot_window, receiver, receiver_phone, note }
create or replace function public.dlv_book(p_case bigint, p_provider bigint, p jsonb, p_actor text) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; e dlv_early; why text; act text := left(coalesce(nullif(btrim(p_actor), ''), 'Pharmacy'), 120); what text := p->>'what'; note text := nullif(left(btrim(coalesce(p->>'note', '')), 300), ''); today text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD');
        dest text := p->>'destination'; addr text := nullif(left(btrim(coalesce(p->>'address', '')), 300), ''); map text := nullif(left(btrim(coalesce(p->>'map_link', '')), 300), ''); ar text := left(btrim(coalesce(p->>'area', '')), 80); win text := left(btrim(coalesce(p->>'slot_window', '')), 20); day date; r jsonb; last jsonb; same boolean; agreed timestamptz;
begin
  if what is null or what not in ('details', 'no_answer', 'not_needed') then raise exception 'Unknown answer'; end if;
  perform pg_advisory_xact_lock(734001, p_provider::int);   -- the same lock, in the same order, as every send to this pharmacy
  select * into c from dlv_case where id = p_case for update; why := dlv_book_why(c, p_provider); if why <> '' then return jsonb_build_object('ok', false, 'code', why); end if;
  select * into e from dlv_early where case_id = c.id and pharmacy_id = p_provider and state = 'open' for update;
  if jsonb_array_length(e.calls) >= 50 then return '{"ok": false, "code": "many"}'::jsonb; end if;
  if what <> 'details' then
    last := e.calls->-1; if last->>'what' = what and (last->>'at')::timestamptz > now() - interval '1 minute' then return jsonb_build_object('ok', true, 'state', 'noted'); end if;   -- pressed twice
    update dlv_early set calls = calls || jsonb_strip_nulls(jsonb_build_object('at', now(), 'by', act, 'what', what, 'note', note)) where id = e.id;
    insert into dlv_event (case_id, actor_name, changes) values (c.id, act, jsonb_build_object('pharmacy_call', jsonb_build_array(null, case what when 'no_answer' then 'the member did not answer' else 'the member said: not needed' end || coalesce(' – ' || note, ''))));
    if what = 'no_answer' then perform dlv_notify('team', c.id, null, 'book_no_answer', 'warn', '📵 The pharmacy called, the member did not answer', act || coalesce(': ' || note, '') || '. Please call for the address and the day', 'book:na:' || e.id || ':' || today);
    else perform dlv_notify('team', c.id, null, 'book_not_needed', 'bad', '✖ The member told the pharmacy: not needed – call the member', act || coalesce(': ' || note, '') || '. The case is still “Agreed” and the pharmacy still prepares it: save “Not needed” if it is true', 'book:no:' || e.id || ':' || today); end if;
    return jsonb_build_object('ok', true, 'state', 'noted');
  end if;
  if dest is null or dest not in ('home', 'work', 'other') then return '{"ok": false, "code": "place"}'::jsonb; end if;
  if length(ar) < 2 then return '{"ok": false, "code": "area"}'::jsonb; end if;
  same := (c.destination is null or dest = c.destination) and (coalesce(btrim(c.area), '') = '' or ar = btrim(c.area));   -- a place or an area we do not know (an address from WhatsApp) is not another one
  if addr is null and map is null then   -- the one we have stays, only for the same place
    if not dlv_has_address(c) or not same then return '{"ok": false, "code": "address"}'::jsonb; end if; addr := c.address; map := c.map_link;
  elsif addr is null and same and coalesce(btrim(c.address), '') <> '' and btrim(c.address) is distinct from btrim(c.area) then addr := c.address;   -- only a pin is added: the written address stays. The other way the old pin goes: it may be of another building
  elsif map is null and (length(addr) < 6 or addr = ar or addr in (select btrim(x) from unnest(string_to_array(ar, '|')) x)) then return '{"ok": false, "code": "address"}'::jsonb; end if;
  if win = '' then return '{"ok": false, "code": "window"}'::jsonb; end if;
  if coalesce(p->>'slot_date', '') !~ '^\d{4}-\d{2}-\d{2}$' then return '{"ok": false, "code": "day"}'::jsonb; end if;
  begin day := (p->>'slot_date')::date; exception when others then return '{"ok": false, "code": "day"}'::jsonb; end;
  if dlv_day_why(c, day, now(), true) <> '' then return '{"ok": false, "code": "day"}'::jsonb; end if;
  agreed := c.stage_at; perform set_config('dlv.actor', act, true);
  update dlv_case set destination = dest, address = addr, map_link = map, area = ar, slot_date = day, slot_window = win, receiver = coalesce(nullif(left(btrim(coalesce(p->>'receiver', '')), 80), ''), receiver), receiver_phone = coalesce(nullif(left(btrim(coalesce(p->>'receiver_phone', '')), 20), ''), receiver_phone), stage = 'details_confirmed' where id = c.id returning * into c;
  why := dlv_auto_hold(c);
  if why = '' and coalesce(c.mobile, '') ~ '^01\d{9}$' and dlv_wrote_after('20' || substr(c.mobile, 2) || '@c.us', agreed) is not null then why := 'the member wrote after agreeing – read it first'; end if;
  if why = '' then
    begin r := dlv_send_pharmacy_do(array[c.id], p_provider, day, false, act);
    exception when others then why := left(sqlerrm, 300); end;
  end if;
  perform set_config('dlv.batch', '', true); perform set_config('dlv.actor', '', true);
  update dlv_early set calls = calls || jsonb_build_object('at', now(), 'by', act, 'what', case when why = '' then 'details' else 'held' end) where id = e.id;
  if why = '' then perform dlv_notify('team', c.id, null, 'book_done', 'ok', '📍 The pharmacy agreed the address and the day with the member', act || ' · ' || to_char(day, 'DD/MM/YYYY') || ' · ' || win || '. The case is at the pharmacy', 'book:ok:' || c.id || ':' || extract(epoch from c.stage_at)::bigint);
  else perform dlv_notify('team', c.id, null, 'book_held', 'warn', '✋ The pharmacy recorded the address and the day – check it, then send it', act || ' · ' || to_char(day, 'DD/MM/YYYY') || ' · ' || win || '. Not sent by itself: ' || why, 'book:held:' || c.id || ':' || extract(epoch from c.stage_at)::bigint); end if;
  return jsonb_build_object('ok', true, 'state', case when why = '' then 'sent' else 'held' end);
end $$;

-- the early message: the pharmacies that may record the details are asked to call (only that line is new)
create or replace function public.dlv_early_texts(p_cases bigint[], p_provider bigint, p_why text default null) returns table (part int, parts int, cases bigint[], txt text)
language plpgsql stable security definer set search_path = public as $$
declare c dlv_case; pname text; n int := 0; tot int; urg int; one text; body text[] := '{}'; ids jsonb[] := '{}'; cur text := ''; cids bigint[] := '{}'; k int; upd boolean := nullif(btrim(coalesce(p_why, '')), '') is not null; max_len constant int := 3200;
begin
  select name into pname from dlv_provider where id = p_provider;
  select count(*), count(*) filter (where urgent) into tot, urg from dlv_case where id = any (p_cases);
  if pname is null or tot = 0 then return; end if;
  for c in select * from dlv_case where id = any (p_cases) order by urgent is true desc, id loop
    n := n + 1; one := n || '. ' || dlv_early_case(c, p_provider);
    if length(one) > max_len then one := left(one, max_len - 60) || E'…\nالباقي على البوابة – طلب رقم: #' || c.id; end if;
    if cur <> '' and length(cur) + length(one) + 2 > max_len then body := body || cur; ids := ids || to_jsonb(cids); cur := ''; cids := '{}'; end if;
    cur := cur || case when cur = '' then '' else E'\n\n' end || one; cids := cids || c.id;
  end loop;
  body := body || cur; ids := ids || to_jsonb(cids);
  for k in 1 .. cardinality(body) loop
    part := k; parts := cardinality(body); cases := array(select x::bigint from jsonb_array_elements_text(ids[k]) x);
    txt := case when upd then '🔄 تحديث – مش طلبات جديدة – ' else '📦 طلبات جديدة من ثروة لايف للتأمين – ' end || pname || case when parts > 1 then ' (رسالة ' || k || ' من ' || parts || ')' else '' end || E'\n'
        || case when upd then 'سبب التحديث: ' || btrim(p_why) || E'\n' else '' end
        || 'عدد الطلبات: ' || tot || case when urg > 0 then ' · 🔴 عاجل: ' || urg else '' end || E'\n'
        || case when dlv_book_on(p_provider) and not exists (select 1 from dlv_case k where k.id = any (p_cases) and k.stage <> 'agreed') then E'⏳ ابدأوا التحضير، وكلّموا العميل تاخدوا منه العنوان واليوم المناسب.\nسجّلوهم على البوابة من «جايّة»، والطلب هيتأكد عندكم على طول.\nما تبعتوش الطلب قبل ما اليوم يتسجّل.'
                else '⏳ ابدأوا التحضير. العنوان ويوم التوصيل لسه هيتأكدوا، وما تبعتوش الطلب للعميل قبل رسالة التأكيد.' end || E'\n\n' || body[k]
        || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html';
    return next;
  end loop;
end $$;

-- what the pharmacy recorded and did not pass is sent by a person, never by the automatic send later (one line is new)
create or replace function public.dlv_auto_hold(c public.dlv_case) returns text language plpgsql stable security definer set search_path = public as $$
declare t text; w record; since timestamptz := c.stage_at;
begin
  if c.stage <> 'details_confirmed' or c.removed_at is not null or c.source = 'trial' then return 'the case moved on'; end if;
  if c.pharmacy_id is not null or c.batch_id is not null or c.back_reason is not null then return 'it was at a pharmacy before – a person sends it again'; end if;
  if c.pref_pharmacy is null then return 'no pharmacy is chosen'; end if;
  if exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then return 'a follow-up call is open'; end if;
  if exists (select 1 from dlv_early e where e.case_id = c.id and e.calls->-1->>'what' = 'held' and (e.calls->-1->>'at')::timestamptz >= c.stage_at) then return 'the pharmacy recorded the details and they wait for your check'; end if;   -- (35g) the first look said why; only a person sends it
  -- confirmed by the bot: everything a person had to read since the talk began counts ("the address changed" between two answers)
  if exists (select 1 from dlv_event e where e.case_id = c.id and e.actor_name = 'Member (WhatsApp)' and e.to_stage = 'details_confirmed' and e.at between c.stage_at - interval '5 seconds' and c.stage_at + interval '5 seconds') then
    since := least(c.stage_at, coalesce(c.answer_at, c.stage_at), coalesce((select a.asked_at from dlv_ask a where a.case_id = c.id), c.stage_at));
  end if;
  if coalesce(c.mobile, '') ~ '^01\d{9}$' and dlv_wrote_after('20' || substr(c.mobile, 2) || '@c.us', since) is not null then return 'the member wrote during or after the confirmation – read it first'; end if;
  if coalesce(btrim(c.map_link), '') = '' and (coalesce(btrim(c.address), '') = '' or c.address is not distinct from c.area) then return 'the address is only an area'; end if;
  if c.mobile is null and c.receiver_phone is null then return 'no mobile for the delivery'; end if;
  t := dlv_twin_text(c); if t is not null then return left(t, 300); end if;
  select q.question, q.items into w from icare_pull_waiting(c.id) q limit 1;
  if found and w.question is not null then return 'the approval needs your check'; elsif found and w.items is not null then return 'a medicine has no approval yet'; end if;
  if c.approval_path is null and not exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.pharmacy_id = c.pref_pharmacy and ((p.status = 'done' and p.alert is distinct from 'reversed') or (p.status in ('queued', 'preparing', 'waiting', 'approved') and (p.due_at at time zone 'Africa/Cairo')::date <= c.slot_date))) then return 'no approval and no withdrawal planned before the delivery day'; end if;
  return dlv_day_why(c, c.slot_date, now(), true);
end $$;

revoke all on function public.dlv_auto_hold(public.dlv_case), public.dlv_book_on(bigint), public.dlv_has_address(public.dlv_case), public.dlv_book_why(public.dlv_case, bigint), public.dlv_book_form(bigint, bigint), public.dlv_book(bigint, bigint, jsonb, text), public.dlv_early_texts(bigint[], bigint, text) from public, anon, authenticated;
grant execute on function public.dlv_book_on(bigint), public.dlv_book_form(bigint, bigint), public.dlv_book(bigint, bigint, jsonb, text) to service_role;
commit;
notify pgrst, 'reload schema';
