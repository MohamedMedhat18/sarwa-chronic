-- 30b (29 Dec 2026): the offer is answered on WhatsApp (1 home / 2 work / 3 no), reminders every 8 hours after the member READ it.
-- OFF until an Admin switches it on (setting dlvOffer.reply: 'off' | 'test' = the test card only | 'on'). An offer sent the old way stays the old way
-- (24 / 48 / 72 h, the link only), also after the switch: only an offer whose own message carried 1 / 2 / 3 works the new way.
-- 1. dlv_offer_wa: one row per case – the last offer sent, delivered / read (WhatsApp's own ticks), did the member write, which question is open.
--    A table of its own: a tick must not touch the case (no history line, no trigger).
-- 2. dlv_offer_mark: also starts that row; and tells the agent when such a case goes to "No reply" (before: nobody was told).
-- 3. dlv_offer_receipt / dlv_offer_unread: the ticks from the Chronic PC.
-- 4. dlv_wa_answer: the member's answer – the same allowed moves as the page; the history says "Member (WhatsApp)". The same message twice changes nothing.
-- 5. dlv_need_rows: a new reason "the member wrote, read it"; dlv_note_class / dlv_digest_text know "no reply".
-- No data is changed. Undo: re-run dlv_offer_mark from 20261217090000, dlv_agent_send from 20261231130000, dlv_need_rows / dlv_note_class /
--   dlv_digest_text from 20261231440000; drop function dlv_wa_answer(bigint, text, jsonb), dlv_offer_receipt(jsonb), dlv_offer_unread(); drop table dlv_offer_wa.
begin;

create table if not exists public.dlv_offer_wa (
  case_id      bigint primary key references public.dlv_case (id) on delete cascade,
  offer_id     bigint,                        -- the wa_outbox row of the offer
  lang         text check (lang in ('ar', 'en')),   -- null = an offer of the old kind (link only)
  sent_at      timestamptz not null default now(),
  ack          smallint,                      -- 1 = WhatsApp has it, 2 = on the member's phone, 3 = read; null = the PC never told
  delivered_at timestamptz,
  read_at      timestamptz,
  looked_at    timestamptz,                   -- when the PC last looked its tick up in WhatsApp
  replied_at   timestamptz,                   -- the member wrote something after the offer: no reminder any more
  asked_at     timestamptz,                   -- "did you mean yes?" was asked once
  step         text not null default '' check (step in ('', 'address', 'window', 'reason')),
  step_at      timestamptz,
  last_msg     text,                          -- the last message that was answered, and what came out (the same message again → the same answer)
  last_out     jsonb
);
alter table public.dlv_offer_wa enable row level security;
revoke all on public.dlv_offer_wa from public, anon, authenticated;
grant select on public.dlv_offer_wa to authenticated;
grant all on public.dlv_offer_wa to service_role;
drop policy if exists "team reads dlv_offer_wa" on public.dlv_offer_wa;
create policy "team reads dlv_offer_wa" on public.dlv_offer_wa for select to authenticated using (public.is_member());

-- the part of a WhatsApp message id that stays the same when the chat's own id changes (…@c.us → …@lid)
create or replace function public.wa_msg_tail(p text) returns text language sql immutable as $$ select substring(coalesce(p, '') from '_([0-9A-Za-z]{12,})(?:_|$)') $$;
create index if not exists wa_outbox_offer_tail on public.wa_outbox (public.wa_msg_tail(wa_msg_id)) where purpose in ('dlv_offer', 'dlv_remind') and wa_msg_id is not null;

-- who the message says it is from: a line of the reminders is not an i-CARE pull
create or replace function public.dlv_agent_send(c public.dlv_case, p_what text, p_ref text, p_media text) returns text language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; mob text; got_n int;
begin
  if c.agent is null then return 'no agent on the case'; end if;
  select e.d->'value' into cfg from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return 'agent messages are off'; end if;
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return 'WhatsApp sending is off'; end if;
  select a.mobile into mob from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = c.agent and p.active and a.on_wa limit 1;
  if mob is null then return 'no WhatsApp number for ' || c.agent; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
  values ('team', 'dlv_agent', p_ref, '20' || substr(mob, 2) || '@c.us', 'agent ' || c.agent, dlv_agent_text(c, p_what, case when p_ref ~ '^dlv:\d+:(agent:no_reply|offerhelp):' then 'the member offers' else 'i-CARE pull' end), p_media, case when p_media is not null then 'approval-' || c.id || '.pdf' end, 'delivery (agent copy)', true)
  on conflict do nothing;
  get diagnostics got_n = row_count; return case when got_n > 0 then '' else 'already told' end;
end $$;
revoke all on function public.dlv_agent_send(public.dlv_case, text, text, text) from public, anon, authenticated;

create or replace function public.dlv_offer_mark(p_case bigint, p_kind text, p_status text) returns void
language plpgsql security definer set search_path = public as $$
declare c dlv_case; o record; k text; t text;
begin
  if p_kind = 'offer' then
    perform set_config('dlv.actor', 'WhatsApp (team number)', true);
    -- the time WhatsApp took it (the report can come minutes later, after the member's answer)
    update dlv_case set offer_sent_at = least(now(), coalesce((select w.sent_at from wa_outbox w where w.ref = 'dlv:' || p_case || ':offer' and w.status = 'sent' order by w.id desc limit 1), now())), reminders = 0, reminded_at = null, offer_status = left(p_status, 200) where id = p_case;
    begin   -- the ticks never stop the offer itself
      select w.id, w.doc->>'flow' as lang, w.sent_at into o from wa_outbox w where w.ref = 'dlv:' || p_case || ':offer' order by w.id desc limit 1;
      insert into dlv_offer_wa (case_id, offer_id, lang, sent_at) values (p_case, o.id, case when o.lang in ('ar', 'en') then o.lang end, least(now(), coalesce(o.sent_at, now())))
      on conflict (case_id) do update set offer_id = excluded.offer_id, lang = excluded.lang, sent_at = excluded.sent_at, ack = null, delivered_at = null, read_at = null, replied_at = null, asked_at = null, step = '', step_at = null, last_msg = null, last_out = null;
    exception when others then raise warning 'offer row not made for case %: %', p_case, sqlerrm; end;
  elsif p_kind = 'remind' then
    perform set_config('dlv.actor', 'WhatsApp (team number)', true);
    update dlv_case set reminders = least(reminders + 1, 9), reminded_at = now(), offer_status = left(p_status, 200) where id = p_case;
  elsif p_kind = 'no_reply' then
    perform set_config('dlv.actor', 'Reminders (no answer)', true);
    update dlv_case set stage = 'no_reply', offer_status = left(p_status, 200) where id = p_case and stage = 'offered' and answer_at is null
      and not exists (select 1 from dlv_offer_wa x where x.case_id = p_case and x.lang is not null and x.replied_at is not null and x.replied_at is distinct from x.asked_at) returning * into c;   -- wrote meanwhile: a person reads it
    if c.id is not null and exists (select 1 from dlv_offer_wa x where x.case_id = p_case and x.lang is not null) then
      begin
        k := extract(epoch from c.stage_at)::bigint::text;
        t := case when p_status ~ '^not delivered' then '📵 The offer did not reach the member’s phone – call the member' when p_status ~ '^unclear' then '👍 The member wrote OK without a choice, then nothing – call the member' else '📵 No answer after 2 reminders – call the member' end;
        perform dlv_notify('team', c.id, null, 'stage_no_reply', 'warn', t, 'Reminders', 'stage:' || c.id || ':no_reply:' || k);
        perform dlv_agent_send(c, t, 'dlv:' || c.id || ':agent:no_reply:' || k, null);
      exception when others then raise warning 'no-reply notice not made for case %: %', p_case, sqlerrm; end;
    end if;
  else
    raise exception 'unknown kind %', p_kind;
  end if;
  perform set_config('dlv.actor', '', true);
end $$;
revoke all on function public.dlv_offer_mark(bigint, text, text) from public, anon, authenticated;
grant execute on function public.dlv_offer_mark(bigint, text, text) to service_role;

-- the ticks: [{id, ack, at}] → the ids that are not (yet) one of our offers / reminders. Only upwards; a time is never before the send or in the future.
create or replace function public.dlv_offer_receipt(p_list jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare x record; w record; cid bigint; miss jsonb := '[]'::jsonb; ts timestamptz;
begin
  for x in select e->>'id' as id, (e->>'ack')::int as ack, e->>'at' as at, coalesce((e->>'seen')::boolean, false) as seen from jsonb_array_elements(coalesce(p_list, '[]'::jsonb)) with ordinality q(e, n) where e->>'ack' ~ '^[1-4]$' order by n limit 200 loop
    select o.id, o.ref, o.sent_at into w from wa_outbox o where o.purpose in ('dlv_offer', 'dlv_remind') and o.wa_msg_id is not null and wa_msg_tail(o.wa_msg_id) = wa_msg_tail(x.id) order by o.id desc limit 1;
    if w.id is null then miss := miss || to_jsonb(x.id); continue; end if;
    cid := substring(w.ref from '^dlv:(\d+):(?:offer$|remind[12]:)')::bigint; if cid is null then continue; end if;   -- an older offer (…:offer@…)
    if x.seen then update dlv_offer_wa t set looked_at = now() where t.case_id = cid and t.offer_id = w.id; end if;
    begin ts := x.at::timestamptz; exception when others then ts := now(); end;
    ts := least(now(), greatest(coalesce(ts, now()), coalesce(w.sent_at, now())));
    update dlv_offer_wa t set ack = greatest(coalesce(t.ack, 0), least(x.ack, 3)), delivered_at = case when x.ack >= 2 then coalesce(t.delivered_at, ts) else t.delivered_at end, read_at = case when x.ack >= 3 then coalesce(t.read_at, ts) else t.read_at end
     where t.case_id = cid and (t.offer_id = w.id or w.ref like 'dlv:' || cid || ':remind%:' || t.offer_id) and (coalesce(t.ack, 0) < least(x.ack, 3));
  end loop;
  return miss;
end $$;
revoke all on function public.dlv_offer_receipt(jsonb) from public, anon, authenticated;
grant execute on function public.dlv_offer_receipt(jsonb) to service_role;

-- our messages whose "read" is still missing (the PC reads their ticks again: after a start and every half hour)
create or replace function public.dlv_offer_unread() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x.m), '[]'::jsonb) from (select w.wa_msg_id as m from dlv_offer_wa t join dlv_case c on c.id = t.case_id join wa_outbox w on w.id = t.offer_id
     where t.lang is not null and t.read_at is null and c.stage = 'offered' and c.answer_at is null and c.removed_at is null and w.status = 'sent' and coalesce(w.wa_msg_id, '') <> '' and t.sent_at > now() - interval '5 days' order by t.looked_at nulls first, t.sent_at limit 100) x
$$;
revoke all on function public.dlv_offer_unread() from public, anon, authenticated;
grant execute on function public.dlv_offer_unread() to service_role;

-- the member's answer on WhatsApp. p_kind: yes · work · no · address · window · reason · skip (nothing more to ask) · ask (did you mean yes?) · stop (no more messages) · help (a person reads it).
-- p: {msg, address, map_link, window, reason, note, problem, why}. Returns {stage, next, address, known, code, again}.
create or replace function public.dlv_wa_answer(p_case bigint, p_kind text, p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; t dlv_offer_wa; prev record; dest text; nxt text := ''; r jsonb; msg text := nullif(p->>'msg', ''); known boolean := false; has boolean; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); today date := (now() at time zone 'Africa/Cairo')::date;
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null then raise exception 'case not found'; end if;
  select * into t from dlv_offer_wa where case_id = p_case for update; if t.case_id is null or t.lang is null then raise exception 'this offer takes no answer on WhatsApp'; end if;
  if msg is not null and t.last_msg = msg then return t.last_out || '{"again": true}'::jsonb; end if;   -- the same message handed over twice
  if c.removed_at is not null then raise exception 'locked'; end if;
  perform set_config('dlv.actor', 'Member (WhatsApp)', true);

  if p_kind in ('yes', 'work') then
    if c.cycle + interval '2 months' <= today then raise exception 'locked'; end if;   -- an offer of a month long gone
    if c.stage not in ('offered', 'no_reply', 'call_list') or c.answer_at is not null then raise exception 'locked'; end if;
    if jsonb_array_length(coalesce(c.items, '[]'::jsonb)) = 0 or exists (select 1 from jsonb_array_elements(c.items) i where nullif(i->>'cov_end', '') is not null and left(i->>'cov_end', 10)::date < today) then raise exception 'medicines changed'; end if;
    dest := case p_kind when 'yes' then 'home' else 'work' end;
    if c.destination is distinct from dest then c.address := null; c.map_link := null; c.area := null; c.slot_window := null; end if;
    -- "the area stands in for the address" (the page) is not an address
    has := coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area);
    if not has then   -- the same place on an earlier case of this member: asked only when there is none
      select k.address, k.map_link, k.area into prev from dlv_case k where k.member = c.member and k.id <> c.id and k.removed_at is null and k.destination = dest
         and (coalesce(btrim(k.map_link), '') <> '' or (coalesce(btrim(k.address), '') <> '' and k.address is distinct from k.area)) order by k.id desc limit 1;
      if found then c.address := prev.address; c.map_link := prev.map_link; c.area := prev.area; has := true; known := true; end if;
    else known := true; end if;
    nxt := case when not has then 'address' when dest = 'work' then 'window' else '' end;
    update dlv_case set stage = 'agreed', destination = dest, address = c.address, map_link = c.map_link, area = c.area, slot_window = c.slot_window,
      chosen = (select jsonb_agg(i) from generate_series(0, jsonb_array_length(c.items) - 1) i), delivery_code = coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0')),
      answer_via = 'whatsapp', answer_at = now() where id = p_case;
  elsif p_kind = 'no' then
    if c.stage not in ('offered', 'no_reply', 'call_list') or c.answer_at is not null then raise exception 'locked'; end if;
    update dlv_case set stage = 'not_needed', not_needed_reason = 'not_this_month', not_needed_note = null, chosen = '[]'::jsonb, answer_via = 'whatsapp', answer_at = now() where id = p_case;
    nxt := 'reason';
  elsif p_kind in ('address', 'window') then
    if t.step <> p_kind or c.stage <> 'agreed' or c.answer_via is distinct from 'whatsapp' then raise exception 'locked'; end if;
    if p_kind = 'address' then
      if coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area) then raise exception 'locked'; end if;   -- an agent wrote one meanwhile
      if coalesce(btrim(p->>'address'), '') = '' and coalesce(btrim(p->>'map_link'), '') = '' then raise exception 'no address'; end if;
      update dlv_case set address = nullif(left(btrim(coalesce(p->>'address', '')), 300), ''), map_link = nullif(left(btrim(coalesce(p->>'map_link', '')), 300), '') where id = p_case;
      nxt := case when c.destination = 'work' then 'window' else '' end;
    else
      if coalesce(btrim(p->>'window'), '') = '' then raise exception 'no window'; end if;
      if coalesce(btrim(c.slot_window), '') <> '' then raise exception 'locked'; end if;
      update dlv_case set slot_window = left(btrim(p->>'window'), 20) where id = p_case;
    end if;
  elsif p_kind = 'reason' then
    if t.step <> 'reason' or c.stage <> 'not_needed' or c.answer_via is distinct from 'whatsapp' then raise exception 'locked'; end if;
    if coalesce(p->>'reason', '') not in ('self', 'stopped', 'other') then raise exception 'unknown reason'; end if;
    update dlv_case set not_needed_reason = p->>'reason', not_needed_note = nullif(left(btrim(coalesce(p->>'note', '')), 300), '') where id = p_case;
  elsif p_kind = 'stop' then
    if c.member ~ '^\d{4,12}$' then insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'whatsapp', 'wrote it as an answer to the offer', 'Member (WhatsApp)') on conflict do nothing; end if;
  elsif p_kind in ('ask', 'help') then nxt := t.step;
  elsif p_kind = 'skip' then nxt := '';
  else raise exception 'unknown answer %', p_kind;
  end if;

  select jsonb_build_object('kind', p_kind, 'stage', k.stage, 'next', nxt, 'dest', k.destination, 'address', coalesce(k.address, ''), 'map', coalesce(k.map_link, ''), 'known', known, 'code', k.delivery_code) into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step then step_at else now() end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' when 'address' then 'the member sent the address' when 'window' then 'the member chose the time ' || left(p->>'window', 20)
    when 'reason' then 'the member gave the reason' when 'skip' then 'the member gave no reason' when 'stop' then 'the member asked for no more messages' when 'ask' then 'an unclear yes – asked to send 1, 2 or 3' else 'the member wrote something else – a person reads it' end)));
  if p_kind = 'stop' or (p_kind = 'help' and coalesce((p->>'problem')::boolean, false) is not true) then   -- a problem word has its own notice (wa_inbox_problem)
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', case p_kind when 'stop' then '🔕 The member asked for no more messages' else '💬 The member answered the offer in words – read it' end, left(coalesce(p->>'why', ''), 200), 'offerhelp:' || c.id || ':' || p_kind || ':' || d) then
        perform dlv_agent_send(c, case p_kind when 'stop' then '🔕 The member asked for no more messages – on the do-not-contact list now' else '💬 The member answered the offer in words – read it and answer' end, 'dlv:' || c.id || ':offerhelp:' || p_kind || ':' || d, null);
      end if;
    exception when others then raise warning 'offer help notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  perform set_config('dlv.actor', '', true);
  return r;
end $$;
revoke all on function public.dlv_wa_answer(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_wa_answer(bigint, text, jsonb) to service_role;

create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
  s as (select e.d->'value'->>'reply' as reply from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1),   -- (30b) switched off: nothing new here
  n as (select c.id, c.agent, c.member, case
      when c.stage = 'item_missing' then 1 when c.stage = 'delivery_failed' then 2 when c.appr then 3 when c.slot_date < d.today then 4
      when c.stage in ('at_provider', 'received', 'preparing') and c.stage_at < p_now - interval '48 hours' then 5
      when c.stage in ('prepared', 'offered', 'no_reply', 'call_list') and c.offer_status ~ '^failed' then 6
      when c.stage = 'details_confirmed' then 7 when c.stage = 'agreed' then 8
      when c.stage in ('offered', 'no_reply', 'call_list') and c.answer_at is null and (select s.reply from s) = any (case when t.lang is null then array['on'] else array['on', 'test'] end) and greatest(w.last_in_at, case when t.replied_at is distinct from t.asked_at then t.replied_at end) > greatest(c.stage_at, c.offer_sent_at)
        then case when exists (select 1 from dlv_optout x where x.member = c.member and x.removed_at is null) then 11 else 10 end   -- (30b) the member wrote after the offer: the reminders stopped, a person reads it
      when c.stage in ('no_reply', 'call_list') then 9 end as rk, c.slot_date, d.today from c cross join d left join dlv_case_wa w on w.case_id = c.id left join dlv_offer_wa t on t.case_id = c.id)
  select n.id, n.agent, n.member, case when n.rk >= 10 then 8 else n.rk end, (array['missing', 'failed', 'approval', 'late', 'pharmacy48', 'message', 'send', 'details', 'call', 'replied', 'replied'])[n.rk],
    case n.rk when 1 then 'صنف ناقص في الصيدلية، كلّم العميل' when 2 then 'التوصيل فشل، كلّم العميل' when 3 then 'الموافقة محتاجة مراجعتك' when 4 then 'ميعادها عدّى (' || to_char(n.slot_date, 'DD/MM') || ')، تابعها'
      when 5 then 'عند الصيدلية من أكتر من يومين، تابعها' when 6 then 'رسالة العرض ما وصلتش، راجع الموبايل' when 7 then 'ابعتها للصيدلية' || case when n.slot_date = n.today then ' النهارده' else coalesce('، ميعادها ' || to_char(n.slot_date, 'DD/MM'), '') end
      when 8 then 'محتاجة عنوان وميعاد' when 9 then 'العميل ما ردش، اتصل بيه' when 10 then 'العميل كتب رد، اقراه وكلّمه' when 11 then 'العميل طلب ما نبعتلوش رسايل، قفّل الحالة' end,
    case n.rk when 1 then 'Item missing – call the member' when 2 then 'Delivery failed – call the member' when 3 then 'The approval needs your check' when 4 then 'Past its day (' || to_char(n.slot_date, 'DD/MM') || ')'
      when 5 then 'Over 48 h at the pharmacy' when 6 then 'Offer message failed – check the mobile' when 7 then 'Send to the pharmacy' || coalesce(' – day ' || to_char(n.slot_date, 'DD/MM'), '')
      when 8 then 'Address and day needed' when 9 then 'No answer – call' when 10 then 'The member wrote – read it' when 11 then 'Asked for no messages – close the case' end
  from n where n.rk is not null
$$;

create or replace function public.dlv_note_class(p_ref text, p_text text, p_urgent boolean) returns text language plpgsql immutable as $$
declare st text;
begin
  if p_ref like 'dlva:%' then return 'digest'; end if;
  st := substring(p_ref from '^dlv:\d+:agent:([a-z_]+)');
  if st is not null then
    if st in ('at_provider', 'received') then return 'app'; end if;
    if coalesce(p_urgent, false) and st in ('agreed', 'assigned') then return 'now'; end if;
    if st in ('agreed', 'assigned', 'not_needed', 'ready', 'dispensed', 'delivered', 'no_reply') then return 'digest'; end if;
    if st = 'rated' then return case when p_text ~ 'rated it [45] / 5' then 'digest' else 'now' end; end if;
    return 'now';   -- item missing, delivery failed
  end if;
  -- an approval that came out as asked; every other answer of a withdrawal needs a person
  if p_ref ~ '^dlv:\d+:pull:' and p_text ~ '✅' and p_text !~ '⚠|⛔|NOT withdrawn' then return 'digest'; end if;
  return 'now';
end $$;

create or replace function public.dlv_digest_text(p_agent text, p_counts jsonb, p_label text, p_test boolean, p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with k(o, key, ar) as (values (1, 'agreed', 'وافق'), (2, 'not_needed', 'مش محتاج'), (3, 'pulled', 'موافقة اتسحبت'), (4, 'ready', 'جاهز'), (5, 'dispensed', 'اتصرف'), (6, 'delivered', 'اتسلم'), (7, 'rated', 'قيّم الخدمة'), (8, 'assigned', 'حالة جديدة ليك'), (9, 'members', 'عميل جديد ليك'), (10, 'problem', 'مشكلة'), (11, 'no_reply', 'ما ردش على العرض')),
  nd as (select r.*, nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), '') as first, row_number() over (order by c.urgent desc, r.rank, r.case_id) as i from dlv_need_rows(p_agent, p_now) r join dlv_case c on c.id = r.case_id where dlv_test_card(r.member) = p_test)
  select '🚚 ملخص ' || p_label || ' – Chronic delivery'
    || coalesce(E'\n' || (select string_agg(k.ar || ': ' || (p_counts->>k.key), ' · ' order by k.o) from k where coalesce((p_counts->>k.key)::int, 0) > 0), '')
    || E'\n\n' || dlv_ar_count((select count(*) from nd)) || case when exists (select 1 from nd) then ':' else '.' end
    || coalesce((select string_agg(E'\n• #' || nd.case_id || coalesce(' ' || nd.first, '') || ' – ' || nd.ar, '' order by nd.i) from nd where nd.i <= 12), '')
    || case when (select count(*) from nd) > 12 then E'\n+ ' || ((select count(*) from nd) - 12) || ' كمان في القايمة' else '' end
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need&mine=1'
$$;

commit;
