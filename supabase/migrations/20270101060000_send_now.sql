-- 35f (1 Jan 2027): "Send to pharmacy now". An agreed case can be told to its pharmacy before the address and the day are known, so it starts preparing.
-- This is an early notice, not the send: the case stays "agreed" (the bot goes on asking, the real send keeps every check) and the pharmacy has no buttons for it.
-- Also: the group is told when a case it knows changes or stops. Everything is behind settings › dlvSendNow (off | test = the listed pharmacies | on). Additive only.
create table if not exists public.dlv_early (
  id          bigint generated always as identity primary key,
  case_id     bigint not null references public.dlv_case (id) on delete cascade,
  pharmacy_id bigint not null references public.dlv_provider (id),
  at          timestamptz not null default now(),
  by_id       uuid,
  by_name     text,
  items       jsonb not null default '[]'::jsonb,            -- what the pharmacy was told to prepare
  updates     jsonb not null default '[]'::jsonb,            -- [{ at, by, why }] told again, with the reason
  state       text not null default 'open' check (state in ('open', 'confirmed', 'stopped')),
  closed_at   timestamptz,
  closed_why  text
);
create unique index if not exists dlv_early_one on public.dlv_early (case_id) where state = 'open';   -- one open notice per case: never told twice by mistake
create index if not exists dlv_early_case on public.dlv_early (case_id);
create index if not exists dlv_early_pharm on public.dlv_early (pharmacy_id) where state = 'open';
alter table public.dlv_early enable row level security;
revoke all on public.dlv_early from public, anon, authenticated;
grant select on public.dlv_early to authenticated;
drop policy if exists "members read dlv_early" on public.dlv_early;
create policy "members read dlv_early" on public.dlv_early for select to authenticated using (public.is_member());

-- may this pharmacy get the early, update and stop messages?
create or replace function public.dlv_now_on(p_provider bigint) returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select case s.v->>'mode' when 'on' then true when 'test' then coalesce(s.v->'pharm', '[]'::jsonb) @> to_jsonb(p_provider) else false end
    from (select e.d->'value' as v from events e where e.type = 'settings' and e.d->>'section' = 'dlvSendNow' order by e.seq desc limit 1) s), false)
$$;
-- the medicines of a case as the pharmacy prepares them
create or replace function public.dlv_case_picked(c public.dlv_case) returns jsonb language sql immutable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('medicine', i->>'medicine', 'qty', i->>'qty', 'unit', i->>'qty_type') order by k), '[]'::jsonb)
    from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality t(i, k)
   where jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((k - 1)::int)
$$;
-- one case in the early message: the same text as in the real one; only the delivery line says what is not known yet
create or replace function public.dlv_early_case(c public.dlv_case, p_provider bigint) returns text language plpgsql stable security definer set search_path = public as $$
declare line text;
begin
  c.pharmacy_id := p_provider;   -- only in this copy: the approvals of this pharmacy
  line := E'\nالتوصيل: ' || coalesce(to_char(c.slot_date, 'DD/MM/YYYY'), 'اليوم لسه هيتأكد') || ' · ' || coalesce(nullif(btrim(c.slot_window), ''), 'الوقت لسه هيتأكد') || ' · '
       || case when coalesce(btrim(c.address), '') || coalesce(btrim(c.map_link), '') = '' then 'العنوان لسه هيتأكد'
               else coalesce(nullif(concat_ws(' – ', case c.destination when 'home' then 'البيت' when 'work' then 'الشغل' when 'other' then 'مكان تاني' end, nullif(btrim(split_part(coalesce(c.area, ''), '|', 1)), '')), ''), 'العنوان عندنا') end;
  return replace(regexp_replace(dlv_group_case(c, null), '\nالتوصيل: [^\n]*', replace(line, '\', '\\')), E'\nالموافقة: التفاصيل على البوابة', E'\nالموافقة: لسه ما اتسحبتش – هنبلّغكم أول ما تجهز');
end $$;
-- the early message(s) of one press. p_why empty = first time, else an update with its reason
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
        || E'⏳ ابدأوا التحضير. العنوان ويوم التوصيل لسه هيتأكدوا، وما تبعتوش الطلب للعميل قبل رسالة التأكيد.\n\n' || body[k]
        || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html';
    return next;
  end loop;
end $$;

-- did a later message about one of its cases go (or wait) to the same group? An old text never comes after a newer one
create or replace function public.dlv_now_later(p_id bigint, p_chat text, p_cases jsonb, p_status text[]) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from wa_outbox n where n.id > p_id and n.chat_id = p_chat and n.ref like 'dlvg:%' and n.status = any (p_status)
    and exists (select 1 from jsonb_array_elements(coalesce(p_cases, '[]'::jsonb)) v where n.doc->'cases' @> v))
$$;
-- one line to the group (and a notice on its portal): "stop" or "changed". Never stops what the person was saving
create or replace function public.dlv_now_tell(p_kind text, c public.dlv_case, p_provider bigint, p_ref text, p_lines jsonb) returns void language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; w wa_outbox; L jsonb := coalesce(p_lines, '{}'::jsonb); t text; nm text := coalesce(nullif(regexp_replace(btrim(coalesce(c.member_name, '')), '\s+', ' ', 'g'), ''), 'عميل'); body text;
begin
  select * into pv from dlv_provider where id = p_provider; if pv.id is null then return; end if;
  if p_kind = 'update' and pv.wa_group is not null then   -- several saves one after the other: one message, while it has not left
    select * into w from wa_outbox o where o.purpose = 'dlv_group_update' and o.status = 'queued' and o.chat_id = pv.wa_group and o.doc->'cases' = jsonb_build_array(c.id) and not dlv_now_later(o.id, o.chat_id, o.doc->'cases', array['queued', 'sending', 'sent']) order by o.id desc limit 1 for update skip locked;
    if w.id is not null then L := coalesce(w.doc->'lines', '{}'::jsonb) || L; end if;
  end if;
  select string_agg('• ' || value, E'\n' order by key) into body from jsonb_each_text(L);
  t := case when p_kind = 'halt' then coalesce(L->>'head', '⛔ وقّفوا تحضير طلب #') || c.id || ' – ' || nm || E'\nرقم العضو: ' || c.member || E'\nالسبب: ' || coalesce(L->>'why', '') || E'\nلو جهزتوا حاجة أو بعتوها، كلّموا فريق ثروة لايف.'
            else '🔄 تحديث لطلب #' || c.id || ' – مش طلب جديد' || E'\nالعميل: ' || nm || ' · رقم العضو: ' || c.member || E'\n' || coalesce(body, '') || E'\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html' end;
  if pv.wa_group is not null and pv.active then
    if w.id is not null then update wa_outbox set text = left(t, 3900), doc = jsonb_build_object('cases', jsonb_build_array(c.id), 'lines', L) where id = w.id;
    else insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
      values ('pgroup', 'dlv_group_' || p_kind, 'dlvg:' || p_kind || ':' || p_ref, pv.wa_group, coalesce(pv.wa_group_name, pv.name), left(t, 3900), jsonb_build_object('cases', jsonb_build_array(c.id), 'lines', L), 'delivery (pharmacy group)', true) on conflict do nothing; end if;
  end if;
  insert into dlv_notice (audience, pharmacy_id, case_id, kind, level, title, body, once_key)
  values ('pharmacy', pv.id, c.id, 'now_' || p_kind, case when p_kind = 'halt' then 'bad' else 'warn' end, case when p_kind = 'halt' then coalesce(L->>'head', '⛔ وقّفوا تحضير طلب #') else '🔄 تحديث لطلب #' end || c.id || ' – ' || nm, left(case when p_kind = 'halt' then L->>'why' else body end, 1000), 'now:' || p_kind || ':' || p_ref) on conflict (once_key) do nothing;
  if not pv.active then   -- nobody there reads it: a person calls
    insert into dlv_notice (audience, agent, case_id, kind, level, title, body, once_key) values ('team', c.agent, c.id, 'msg_failed', 'bad', case when p_kind = 'halt' then '⛔ The pharmacy was not told to stop' else '✉ The pharmacy was not told about a change' end,
      left('Case #' || c.id || ': ' || pv.name || ' is switched off on the portal – please call the pharmacy', 1000), 'nowoff:' || p_kind || ':' || p_ref) on conflict (once_key) do nothing;
    return;
  end if;
  insert into dlv_event (case_id, actor, actor_name, changes) values (c.id, auth.uid(), coalesce((select name from profiles where id = auth.uid()), 'system'), jsonb_build_object(case when p_kind = 'halt' then 'pharmacy_stop' else 'pharmacy_update' end, jsonb_build_array(null, pv.name || ': ' || left(coalesce(L->>'why', body, ''), 200))));
end $$;

-- the press. Every case is judged alone: what cannot go is said with its reason, the others go. A second press does nothing unless a reason makes it an update
-- p_move = the cases the person saw with another pharmacy preparing them, and still moves
create or replace function public.dlv_early_send(p_cases bigint[], p_provider bigint, p_why text default null, p_move bigint[] default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids bigint[]; pv dlv_provider; c dlv_case; e dlv_early; who text; why text := nullif(left(btrim(regexp_replace(coalesce(p_why, ''), '\s+', ' ', 'g')), 200), ''); skip jsonb := '[]'::jsonb; fresh bigint[] := '{}'; upd bigint[] := '{}'; no text; x record; k int; tag text; rows int := 0;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  ids := array(select distinct v from unnest(coalesce(p_cases, '{}')) v where v is not null order by v);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if; if cardinality(ids) > 100 then raise exception 'At most 100 cases at once'; end if;
  select * into pv from dlv_provider where id = p_provider;
  if pv.id is null or not pv.active then raise exception 'This pharmacy is not active on the portal'; end if;
  if not dlv_now_on(pv.id) then raise exception '“Send to pharmacy now” is not switched on for % (Admin › Pharmacy portal)', pv.name; end if;
  select name into who from profiles where id = auth.uid();
  for c in select * from dlv_case where id = any (ids) order by id for update loop
    select * into e from dlv_early where case_id = c.id and state = 'open';
    no := case when c.removed_at is not null then 'the case was removed' when c.source = 'trial' then 'a trial never goes to a pharmacy'
      when c.stage = 'details_confirmed' and e.id is null then 'its details are confirmed – use “Send to pharmacy”' when c.stage not in ('agreed', 'details_confirmed') or c.decision is distinct from 'agreed' then 'it is ' || replace(c.stage, '_', ' ')
      when exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') then 'the member wrote “no” or “stop” – call first'
      when dlv_twin_text(c) is not null then dlv_twin_text(c)
      when jsonb_array_length(dlv_case_picked(c)) = 0 then 'it has no medicine'
      when e.id is not null and e.pharmacy_id <> pv.id and not (c.id = any (coalesce(p_move, '{}'))) then (select name from dlv_provider where id = e.pharmacy_id) || ' was told on ' || to_char(e.at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ' by ' || coalesce(e.by_name, '?') || ' – look again before you move it'
      when e.id is not null and e.pharmacy_id = pv.id and why is null then 'the pharmacy was told already on ' || to_char(e.at at time zone 'Africa/Cairo', 'DD/MM HH24:MI')
      when e.id is not null and e.pharmacy_id = pv.id and coalesce((e.updates->-1->>'at')::timestamptz, e.at) > now() - interval '1 minute' then 'the pharmacy was told a moment ago' end;
    if no is not null then skip := skip || jsonb_build_object('id', c.id, 'why', no); continue; end if;
    if e.id is not null and e.pharmacy_id = pv.id then
      update dlv_early set updates = updates || jsonb_build_object('at', now(), 'by', who, 'why', why), items = dlv_case_picked(c) where id = e.id; upd := upd || c.id;
    else
      update dlv_case set pref_pharmacy = pv.id where id = c.id and pref_pharmacy is distinct from pv.id;   -- another pharmacy that was told before is told to stop (trigger below)
      update dlv_early set state = 'stopped', closed_at = now(), closed_why = 'another pharmacy' where case_id = c.id and state = 'open';
      insert into dlv_early (case_id, pharmacy_id, by_id, by_name, items) values (c.id, pv.id, auth.uid(), who, dlv_case_picked(c)); fresh := fresh || c.id;
    end if;
    insert into dlv_event (case_id, actor, actor_name, changes) values (c.id, auth.uid(), coalesce(who, '?'), jsonb_build_object('sent_now', jsonb_build_array(null, pv.name || coalesce(' – update: ' || why, ''))));
  end loop;
  if pv.wa_group is not null then
    for k in 1 .. 2 loop
      tag := case when k = 1 then 'early:' else 'again:' end || (extract(epoch from clock_timestamp()) * 1000000)::bigint;
      for x in select * from dlv_early_texts(case when k = 1 then fresh else upd end, pv.id, case when k = 2 then why end) order by part loop
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
        values ('pgroup', 'dlv_group_early', 'dlvg:' || tag || ':' || x.part, pv.wa_group, coalesce(pv.wa_group_name, pv.name), left(x.txt, 3900), jsonb_build_object('cases', to_jsonb(x.cases), 'update', k = 2), coalesce(who, 'team') || ' (send now)', true);
        rows := rows + 1;
      end loop;
    end loop;
  end if;
  return jsonb_build_object('pharmacy', pv.name, 'sent', to_jsonb(fresh), 'updated', to_jsonb(upd), 'skipped', skip || coalesce((select jsonb_agg(jsonb_build_object('id', v, 'why', 'not found')) from unnest(ids) v where not exists (select 1 from dlv_case d where d.id = v)), '[]'::jsonb), 'messages', rows, 'group', pv.wa_group is not null);
end $$;
-- the texts before the press: the same function the press uses, nothing is written
create or replace function public.dlv_early_preview(p_cases bigint[], p_provider bigint, p_why text default null) returns table (part int, parts int, cases bigint[], txt text)
language plpgsql stable security definer set search_path = public as $$
begin if not public.is_member() then raise exception 'Sign in as a team member'; end if; return query select * from dlv_early_texts(p_cases, p_provider, p_why); end $$;

-- what happens to a case that a pharmacy knows
create or replace function public.dlv_case_now() returns trigger language plpgsql security definer set search_path = public as $$
declare e dlv_early; why text; L jsonb := '{}'::jsonb; here constant text[] := array['at_provider', 'received', 'preparing', 'item_missing', 'ready']; gone constant text[] := array['dispensed', 'out_for_delivery', 'delivery_failed', 'details_confirmed']; stamp text := new.id || ':' || (extract(epoch from clock_timestamp()) * 1000000)::bigint;
begin
  select * into e from dlv_early where case_id = new.id and state = 'open';
  if e.id is not null then
    if new.removed_at is null and new.stage = 'at_provider' and new.pharmacy_id = e.pharmacy_id then update dlv_early set state = 'confirmed', closed_at = now() where id = e.id; return null; end if;
    why := case when new.removed_at is not null or new.stage = 'cancelled' then 'الطلب اتلغى' when new.stage in ('not_needed', 'closed') or new.decision = 'not_needed' then 'العميل مش محتاج الطلب'
                when new.stage not in ('agreed', 'details_confirmed') or new.pref_pharmacy <> e.pharmacy_id then 'الطلب هيتصرف من صيدلية تانية' when new.pref_pharmacy is null then 'الطلب اتسحب من عندكم' end;
    if why is not null then
      update dlv_early set state = 'stopped', closed_at = now(), closed_why = why where id = e.id; perform dlv_now_tell('halt', new, e.pharmacy_id, 'e' || e.id, jsonb_build_object('why', why));
    elsif dlv_case_picked(new) is distinct from e.items then
      update dlv_early set items = dlv_case_picked(new) where id = e.id;
      perform dlv_now_tell('update', new, e.pharmacy_id, stamp, jsonb_build_object('1', E'الأدوية اتغيّرت، المطلوب دلوقتي:\n' || coalesce((select string_agg('   - ' || (i->>'medicine') || coalesce(' × ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'unit', ''), ''), ''), E'\n') from jsonb_array_elements(dlv_case_picked(new)) i), '—')));
    end if;
    return null;
  end if;
  if old.removed_at is not null then   -- restored: the last word was "stop"
    if new.removed_at is null and new.pharmacy_id is not null and new.stage = any (here || gone) and dlv_now_on(new.pharmacy_id) then
      perform dlv_now_tell('update', new, new.pharmacy_id, stamp, jsonb_build_object('0', case when new.stage in ('dispensed', 'out_for_delivery') then 'الطلب رجع تاني. كمّلوا التوصيل عادي' when new.stage = any (gone) then 'الطلب رجع تاني. خلّوه عندكم لحد ما نبلّغكم بالتوصيل' else 'الطلب رجع تاني. كمّلوا التحضير عادي' end));
    end if;
    return null;
  end if;
  if old.pharmacy_id is null or not (old.stage = any (here || gone)) or not dlv_now_on(old.pharmacy_id) then return null; end if;
  if new.removed_at is not null or (new.stage in ('cancelled', 'not_needed') and old.stage <> new.stage) or new.pharmacy_id is distinct from old.pharmacy_id then
    -- the medicines are out already, or came back to the pharmacy after a failed delivery
    perform dlv_now_tell('halt', new, old.pharmacy_id, stamp, jsonb_build_object('why', case when new.removed_at is not null or new.stage = 'cancelled' then 'الطلب اتلغى' when new.stage = 'not_needed' then 'العميل مش محتاج الطلب' when new.pharmacy_id is not null then 'الطلب هيتصرف من صيدلية تانية' else 'الطلب اتسحب من عندكم' end)
      || case when old.stage = any (gone) then jsonb_build_object('head', '⛔ ما توصّلوش طلب #') else '{}'::jsonb end); return null;
  end if;
  if not (old.stage = any (here)) or not (new.stage = any (here)) then return null; end if;
  if dlv_case_picked(new) is distinct from dlv_case_picked(old) then L := L || jsonb_build_object('1', E'الأدوية اتغيّرت، المطلوب دلوقتي:\n' || coalesce((select string_agg('   - ' || (i->>'medicine') || coalesce(' × ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'unit', ''), ''), ''), E'\n') from jsonb_array_elements(dlv_case_picked(new)) i), '—')); end if;
  if new.slot_window is distinct from old.slot_window then L := L || jsonb_build_object('2', 'الوقت بقى: ' || coalesce(nullif(btrim(new.slot_window), ''), 'لسه هيتأكد')); end if;
  if (new.destination, btrim(coalesce(new.address, '')), btrim(coalesce(new.map_link, '')), btrim(coalesce(new.area, ''))) is distinct from (old.destination, btrim(coalesce(old.address, '')), btrim(coalesce(old.map_link, '')), btrim(coalesce(old.area, ''))) then
    L := L || jsonb_build_object('3', 'العنوان اتغيّر' || coalesce(' – المنطقة: ' || nullif(btrim(split_part(coalesce(new.area, ''), '|', 1)), ''), '') || '. العنوان الكامل على البوابة لما الطلب يبقى جاهز'); end if;
  if (btrim(coalesce(new.receiver, '')), btrim(coalesce(new.receiver_phone, ''))) is distinct from (btrim(coalesce(old.receiver, '')), btrim(coalesce(old.receiver_phone, ''))) then L := L || jsonb_build_object('4', 'اللي هيستلم اتغيّر – الاسم على البوابة لما الطلب يبقى جاهز'); end if;
  if L <> '{}'::jsonb then perform dlv_now_tell('update', new, old.pharmacy_id, stamp, L); end if;
  return null;
exception when others then
  raise warning 'pharmacy not told about the change of case %: %', new.id, sqlerrm;   -- never stops the save, and never silent
  begin insert into dlv_notice (audience, agent, case_id, kind, level, title, body, once_key) values ('team', new.agent, new.id, 'msg_failed', 'bad', '✉ The pharmacy was not told about a change', left('Case #' || new.id || ' changed and the message to the pharmacy could not be made (' || sqlerrm || ') – please call the pharmacy', 1000), 'nowfail:' || stamp) on conflict (once_key) do nothing; exception when others then null; end;
  return null;
end $$;
drop trigger if exists dlv_case_now on public.dlv_case;
create trigger dlv_case_now after update of stage, pharmacy_id, pref_pharmacy, decision, removed_at, chosen, items, destination, address, map_link, area, slot_window, receiver, receiver_phone on public.dlv_case for each row execute function public.dlv_case_now();

-- the member wrote "no, thanks": the pharmacy waits until the team has called
create or replace function public.dlv_follow_now() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; e dlv_early; ph bigint;
begin
  if tg_op = 'INSERT' and new.kind <> 'no' then return null; end if;   -- a "stop" written later joins the same call: its end still counts
  select * into c from dlv_case where id = new.case_id;
  if tg_op = 'UPDATE' then   -- the call is done and the member wants it: the pharmacy that was told to wait goes on
    if new.state = 'done' and old.state <> 'done' and new.result = 'agreed' and c.removed_at is null and c.stage in ('at_provider', 'received', 'preparing', 'item_missing', 'ready')
       and exists (select 1 from dlv_notice n where n.once_key = 'now:halt:f' || new.id and n.pharmacy_id = c.pharmacy_id) then
      perform dlv_now_tell('update', c, c.pharmacy_id, 'f' || new.id || ':' || (extract(epoch from clock_timestamp()) * 1000000)::bigint, jsonb_build_object('0', 'العميل أكد إنه عايز الطلب. كمّلوا التحضير عادي'));
    elsif new.state = 'done' and old.state <> 'done' and new.result = 'agreed' and c.removed_at is null and c.stage in ('agreed', 'details_confirmed') and not exists (select 1 from dlv_early o where o.case_id = c.id and o.state = 'open') then
      -- told early, then told to wait: the early notice is open again
      select * into e from dlv_early o where o.case_id = c.id and o.state = 'stopped' and o.closed_why = 'the member wrote no' and o.pharmacy_id = c.pref_pharmacy order by o.id desc limit 1;
      if e.id is not null and exists (select 1 from dlv_notice n where n.once_key = 'now:halt:f' || new.id and n.pharmacy_id = e.pharmacy_id) then
        update dlv_early set state = 'open', closed_at = null, closed_why = null, items = dlv_case_picked(c) where id = e.id;
        perform dlv_now_tell('update', c, e.pharmacy_id, 'f' || new.id || ':' || (extract(epoch from clock_timestamp()) * 1000000)::bigint, jsonb_build_object('0', 'العميل أكد إنه عايز الطلب. كمّلوا التحضير عادي'));
      end if;
    end if;
    return null;
  end if; select * into e from dlv_early where case_id = new.case_id and state = 'open';
  if e.id is not null then update dlv_early set state = 'stopped', closed_at = now(), closed_why = 'the member wrote no' where id = e.id; ph := e.pharmacy_id;
  elsif c.pharmacy_id is not null and c.removed_at is null and c.stage in ('at_provider', 'received', 'preparing', 'item_missing', 'ready') and dlv_now_on(c.pharmacy_id) then ph := c.pharmacy_id; end if;
  if ph is not null then perform dlv_now_tell('halt', c, ph, 'f' || new.id, jsonb_build_object('why', 'العميل كتب إنه مش محتاج الطلب. استنوا لحد ما نكلّمه ونأكد لكم')); end if;
  return null;
exception when others then
  raise warning 'pharmacy not told about follow-up %: %', new.id, sqlerrm;
  begin insert into dlv_notice (audience, agent, case_id, kind, level, title, body, once_key) values ('team', (select agent from dlv_case where id = new.case_id), new.case_id, 'msg_failed', 'bad', '⛔ The pharmacy was not told',
    left('Case #' || new.case_id || ': the message to the pharmacy about the member’s answer could not be made (' || sqlerrm || ') – please call the pharmacy', 1000), 'nowfail:f' || new.id || ':' || tg_op) on conflict (once_key) do nothing; exception when others then null; end;
  return null;
end $$;
drop trigger if exists dlv_follow_now on public.dlv_follow;
create trigger dlv_follow_now after insert or update of state on public.dlv_follow for each row execute function public.dlv_follow_now();

-- the member got the same medicines elsewhere: a pharmacy that was told early stops too
create or replace function public.icare_pull_say(r public.icare_pull) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; cfg jsonb := icare_pull_cfg(); what text; lvl text := 'info'; ttl text; bd text; k text; told text[] := '{}'; x text; ok_done boolean; items_t text; part boolean; nt jsonb; qn text := icare_pull_qty_note(r.got); r0 icare_pull; hr jsonb;
begin
  select * into c from dlv_case where id = r.case_id;
  select * into pv from dlv_provider where id = r.pharmacy_id;
  k := 'pull:' || r.id || ':' || r.status || coalesce(':' || r.alert, '');
  if r.alert in ('wrong_pharmacy', 'items_changed') and exists (select 1 from dlv_notice o where o.once_key = k) then k := k || ':' || to_char(now(), 'YYYYMMDDHH24MI'); end if;   -- a question that opens again is told again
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
  elsif r.status = 'skipped' and r.code = 'elsewhere' then ttl := '✋ The member already dispensed these items elsewhere'; lvl := 'warn'; bd := coalesce(r.error, '') || ' – call the member, then close or change the case'; what := ttl || ' – nothing withdrawn' || case when c.pharmacy_id = r.pharmacy_id or exists (select 1 from dlv_early e where e.case_id = c.id and e.pharmacy_id = r.pharmacy_id and e.state = 'open') then ', the pharmacy was told to stop' else '' end;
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

  -- (35f) a pharmacy that was told early and is preparing it: stop as well
  if not r.dry and r.status = 'skipped' and r.code = 'elsewhere' and c.pharmacy_id is null then
    update dlv_early set state = 'stopped', closed_at = now(), closed_why = 'dispensed elsewhere' where case_id = c.id and pharmacy_id = r.pharmacy_id and state = 'open';
    if found then perform dlv_now_tell('halt', c, r.pharmacy_id, 'p' || r.id, jsonb_build_object('why', 'العميل صرف نفس الأصناف من مكان تاني. استنوا لحد ما فريق ثروة لايف يكلّمكم')); told := told || 'pharmacy: stop'::text; end if;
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
-- a case is not deleted forever while its "stop" still waits
create or replace function public.dlv_case_purge(p_case bigint, p_reason text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; why text := left(btrim(coalesce(p_reason, '')), 300); paths text[]; n_ev int; n_ln int; n_pl int; n_wa int; n_g int;
begin
  select name into me from profiles where id = p_actor and active and role = 'admin';
  if me is null then raise exception 'Only an admin deletes a case forever'; end if;
  if length(why) < 3 then raise exception 'Write why the case is deleted'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.removed_at is null then raise exception 'Remove the case first – only a removed case can be deleted forever'; end if;
  if exists (select 1 from wa_outbox where purpose = 'dlv_group_halt' and doc->'cases' = jsonb_build_array(c.id) and (status in ('queued', 'sending')
       or (status = 'failed' and coalesce(taken_at, created_at) > now() - interval '30 minutes' and not exists (select 1 from dlv_notice d where d.once_key = 'wa:' || wa_outbox.id)))) then raise exception 'The pharmacy has not been told to stop yet – try again in a few minutes'; end if;   -- (35f)
  select array_agg(distinct p) filter (where p is not null and p <> '') into paths from (
    select c.approval_path p union all select eob_path from icare_pull where case_id = c.id
    union all select media_path from wa_outbox where ref like 'dlv:' || c.id || ':%') x;
  delete from wa_outbox where ref like 'dlv:' || c.id || ':%'; get diagnostics n_wa = row_count;
  -- (34a) the pharmacy group's message of this case: a list of its own goes, a shared list loses its text (its case numbers stay, so it is never sent again)
  delete from wa_outbox where ref like 'dlvg:%' and doc->'cases' = jsonb_build_array(c.id); get diagnostics n_g = row_count; n_wa := n_wa + n_g;
  update wa_outbox set text = '(a list with a case that was deleted forever)' where ref like 'dlvg:%' and doc->'cases' @> to_jsonb(c.id) and status not in ('queued', 'sending');
  delete from icare_pull where case_id = c.id; get diagnostics n_pl = row_count;
  delete from dlv_link where case_id = c.id; get diagnostics n_ln = row_count;
  delete from dlv_event where case_id = c.id; get diagnostics n_ev = row_count;
  update dlv_batch_log set cases = array_remove(cases, c.id) where c.id = any (cases);
  delete from dlv_case where id = c.id;
  insert into dlv_admin_log (actor, actor_name, what, ref, changes)
  values (p_actor, me, 'delivery case deleted forever', c.id, jsonb_build_object('reason', why, 'cycle', c.cycle, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'files', coalesce(array_length(paths, 1), 0)));
  return jsonb_build_object('case', c.id, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'paths', coalesce(to_jsonb(paths), '[]'::jsonb));
end $$;

-- the approval message lists the medicines in the order of the case, as every other message and the case window do (a row that was ticked by hand has no number: last)
create or replace function public.dlv_by_case(j jsonb) returns jsonb language sql immutable set search_path = public as $$
  select case when jsonb_typeof(j) = 'array' then coalesce((select jsonb_agg(x order by case when x->>'n' ~ '^\d{1,4}$' then (x->>'n')::int end nulls last, k) from jsonb_array_elements(j) with ordinality t(x, k)), j) else j end
$$;
create or replace function public.icare_pull_group_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select '✅ موافقة i-CARE اتسحبت – ' || coalesce(p_pharmacy, '') || chr(10)
    || 'العميل: ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || ' (طلب #' || c.id || ')' || chr(10)
    || 'رقم الكارت (ID): ' || coalesce(nullif(btrim(c.member), ''), 'مش مسجّل') || chr(10)
    || 'موبايل العميل: ' || coalesce(nullif(btrim(c.mobile), ''), 'مش مسجّل – كلّم فريق ثروة لايف') || chr(10)
    || coalesce('رقم الموافقة: ' || nullif(r.ssnbr, '') || chr(10), '')
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(dlv_by_case(r.got), chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then 'لسه من غير موافقة (ما تتصرفش دلوقتي):' || chr(10) || '• ' || icare_pull_items_text(dlv_by_case(r.missing), chr(10) || '• ') || chr(10) else '' end
    || case when c.slot_date is not null and c.stage not in ('delivered', 'rated', 'closed') then 'يوم التوصيل: ' || to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') || chr(10) else '' end
    || chr(10) || case when c.stage in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed') then 'الطلب ده اتصرف قبل كده – دي موافقته، مفيش حاجة مطلوبة.'
                       else 'المطلوب: جهّز الأصناف دي بس بالكميات دي، وسجّل "تم الصرف" على البوابة.' end
    || case when r.eob_path is not null then ' الموافقة مرفقة هنا وعلى البوابة، مش محتاج ترفعها.' when nullif(r.ssnbr, '') is not null then ' ولو محتاج ورقة الموافقة (EOB)، اطبعها من i-CARE برقم الموافقة.' else '' end || chr(10)
    || 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
$$;

-- the real send: a case the pharmacy knows from the early notice is a confirmation
create or replace function public.dlv_group_texts(p_cases bigint[], p_provider bigint, p_day date) returns table (part int, parts int, cases bigint[], txt text)
language plpgsql stable security definer set search_path = public as $$
declare c dlv_case; pname text; n int := 0; tot int; one text; body text[] := '{}'; ids jsonb[] := '{}'; cur text := ''; cids bigint[] := '{}'; k int; known int := 0; max_len constant int := 3300;
begin
  select name into pname from dlv_provider where id = p_provider;
  select count(*) into tot from dlv_case where id = any (p_cases);
  if pname is null or tot = 0 then return; end if;
  for c in select * from dlv_case where id = any (p_cases) order by urgent is true desc, id loop
    n := n + 1; one := n || '. ' || dlv_group_case(c, p_day);
    -- (35f) the pharmacy was told early and is preparing it: this is the confirmation, not a new case
    if exists (select 1 from dlv_early e where e.case_id = c.id and e.pharmacy_id = p_provider and (e.state = 'open' or (e.state = 'confirmed' and e.closed_at = now()))) then known := known + 1; one := n || '. 🔄 تحديث لطلب #' || c.id || E' – مش طلب جديد، العنوان واليوم اتأكدوا\n' || dlv_group_case(c, p_day); end if;
    if length(one) > max_len then one := left(one, max_len - 60) || E'…\nالباقي على البوابة – طلب رقم: #' || c.id; end if;
    if cur <> '' and length(cur) + length(one) + 2 > max_len then body := body || cur; ids := ids || to_jsonb(cids); cur := ''; cids := '{}'; end if;
    cur := cur || case when cur = '' then '' else E'\n\n' end || one; cids := cids || c.id;
  end loop;
  body := body || cur; ids := ids || to_jsonb(cids);
  for k in 1 .. cardinality(body) loop
    part := k; parts := cardinality(body); cases := array(select x::bigint from jsonb_array_elements_text(ids[k]) x);
    txt := case when known = tot then '🔄 تأكيد طلبات عندكم – ثروة لايف للتأمين – ' else '📦 طلبات جديدة من ثروة لايف للتأمين – ' end || pname || case when parts > 1 then ' (رسالة ' || k || ' من ' || parts || ')' else '' end || E'\n'
        || 'يوم التوصيل: ' || to_char(p_day, 'DD/MM/YYYY') || ' · عدد الطلبات: ' || tot || E'\n\n' || body[k]
        || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html';
    return next;
  end loop;
end $$;

create or replace function public.dlv_watch_shared() returns int language plpgsql security definer set search_path = public as $$
declare x record; n int := 0; md text := dlv_digest_cfg()->>'mode'; tot int; here int; ok boolean;
begin
  -- the PC took a summary and never answered, and its hours are over: nobody takes it again – it may have been sent, so it is told and not repeated
  update wa_outbox set status = 'failed', error = 'no answer from the PC – it may have been sent: check the chat' where purpose in ('dlv_digest', 'dlv_summary') and status = 'sending'
     and taken_at < now() - interval '10 minutes' and doc->>'until' <= to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  for x in select w.* from wa_outbox w where (w.status = 'failed' or (w.status = 'cancelled' and w.ref ~ '^dlv[dl]:' and w.error like 'not sent:%' and w.error !~ 'switched off')
               or (w.status = 'cancelled' and w.ref like 'dlvg:%' and w.error like 'not sent: the list changed%')
               or (w.status = 'cancelled' and w.purpose in ('dlv_group_early', 'dlv_group_update', 'dlv_group_halt') and w.error like 'not sent: the group is no longer linked%')) and w.ref ~ '^dlv[gadlm]:' and w.created_at > now() - interval '24 hours' and coalesce(w.taken_at, w.created_at) < now() - interval '10 minutes'
             and not exists (select 1 from dlv_notice d where d.once_key = 'wa:' || w.id)
             and (w.ref ~ '^dlv[dlm]:' or md = 'on' or (md = 'test' and w.ref like 'dlvg:%' and jsonb_array_length(coalesce(w.doc->'cases', '[]'::jsonb)) > 0
                  and not exists (select 1 from jsonb_array_elements_text(w.doc->'cases') v left join dlv_case c on c.id = v::bigint where not coalesce(dlv_test_card(c.member), false)))) order by w.id limit 50 loop
    ok := x.status = 'failed';
    if x.purpose = 'dlv_group_halt' and (select count(*) from dlv_provider p where p.wa_group = x.chat_id and p.active) > 1 then ok := false;   -- two pharmacies read this group: a later message may be for the other one, so a person calls
    elsif x.ref like 'dlvg:%' and dlv_now_later(x.id, x.chat_id, x.doc->'cases', array['sending', 'sent']) then   -- (35f) a newer message about the same case went: the old text never comes after it
      if x.purpose <> 'dlv_group_halt' then ok := false;
      elsif exists (select 1 from wa_outbox n where n.id > x.id and n.chat_id = x.chat_id and n.ref like 'dlvg:%' and n.status in ('sending', 'sent') and (n.purpose <> 'dlv_group_update' or n.doc->'lines' ? '0')
                    and exists (select 1 from jsonb_array_elements(coalesce(x.doc->'cases', '[]'::jsonb)) v where n.doc->'cases' @> v)) then continue;   -- "go on", a new list or a newer stop: this one is over. A mere change of the time is not
      end if;
    end if;
    if x.ref like 'dlvg:%' and x.purpose not in ('dlv_group_early', 'dlv_group_update', 'dlv_group_halt') then   -- (35f) those three are sent again once, whatever became of the case: the server looks at it again
      tot := jsonb_array_length(coalesce(x.doc->'cases', '[]'::jsonb));   -- 0 = made before this release: never again by itself, only told
      select count(*) into here from dlv_case c join dlv_provider p on p.id = c.pharmacy_id and p.active and p.wa_group = x.chat_id
       where x.doc->'cases' @> to_jsonb(c.id) and c.removed_at is null and c.stage in ('at_provider', 'received', 'preparing', 'item_missing', 'ready');
      if tot > 0 and here = 0 then continue; end if;   -- none of them is there any more: nothing to tell
      ok := ok and tot > 0 and here = tot;
    end if;
    if ok and x.resent = 0 and coalesce(x.error, '') !~* '^(not sent|no answer from the PC|not a|group no longer)' then
      update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by itself: ' || left(coalesce(x.error, ''), 150) where id = x.id and status = 'failed'; n := n + 1;
    else
      insert into dlv_notice (audience, agent, kind, level, title, body, once_key) values ('team', case when x.ref not like 'dlvg:%' then x.doc->>'agent' end, 'msg_failed', 'warn',
        case when x.purpose = 'dlv_group_halt' then '⛔ The pharmacy was not told to stop' when x.purpose = 'dlv_group_update' then '✉ The pharmacy was not told about a change' when x.ref like 'dlvg:%' then '✉ The pharmacy group did not get its new cases' else '✉ A WhatsApp to you was not delivered' end,
        left(coalesce(x.chat_name, '') || ': ' || left(coalesce(x.error, '?'), 200) || case when x.ref like 'dlvg:%' then case when x.purpose in ('dlv_group_halt', 'dlv_group_update') then ' – please call the pharmacy: #' || coalesce(x.doc->'cases'->>0, '?') else ' – the pharmacy sees them on the portal; please tell them' end else ' – look at your cases in the app' end, 1000), 'wa:' || x.id) on conflict (once_key) do nothing;
    end if;
  end loop;
  return n;
end $$;

revoke all on function public.dlv_now_on(bigint) from public, anon, authenticated;
revoke all on function public.dlv_case_picked(public.dlv_case) from public, anon, authenticated;
revoke all on function public.dlv_early_case(public.dlv_case, bigint) from public, anon, authenticated;
revoke all on function public.dlv_early_texts(bigint[], bigint, text) from public, anon, authenticated;
revoke all on function public.dlv_now_tell(text, public.dlv_case, bigint, text, jsonb) from public, anon, authenticated;
revoke all on function public.dlv_case_now() from public, anon, authenticated;
revoke all on function public.dlv_follow_now() from public, anon, authenticated;
revoke all on function public.dlv_by_case(jsonb) from public, anon;
revoke all on function public.dlv_now_later(bigint, text, jsonb, text[]) from public, anon, authenticated;
revoke all on function public.dlv_early_send(bigint[], bigint, text, bigint[]), public.dlv_early_preview(bigint[], bigint, text) from public, anon;
grant execute on function public.dlv_early_send(bigint[], bigint, text, bigint[]), public.dlv_early_preview(bigint[], bigint, text) to authenticated;
