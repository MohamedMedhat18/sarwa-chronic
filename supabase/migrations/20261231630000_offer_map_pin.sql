-- 31 Dec 2026 (31d) – the offer on WhatsApp: the place on the map, sent after the address was written, is kept on the case.
-- Found on the first day for every member: an address was saved, then the member sent the location – and read "one of our team will read it".
-- Only the function dlv_wa_answer (from 20261231580000) changes: one more kind, 'map'. It fills an empty map link of a case that was agreed on
-- WhatsApp and has an address the member wrote in this talk (kept as 'typed' in last_out; not when somebody changed it since); it never replaces a link and never changes the question that is open. No table, no data changes.
-- Goes BEFORE the portal function; the old portal function works with it unchanged.
-- Back: first the portal function before 31d, then dlv_wa_answer from 20261231580000_offer_ask_again.sql.
begin;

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
  elsif p_kind = 'map' then   -- (31d) the place on the map after the address was written: only an empty place is filled, the step stays
    if coalesce(t.step, '') not in ('', 'window') or t.last_out->>'typed' is distinct from c.address or c.stage <> 'agreed' or c.answer_via is distinct from 'whatsapp' or coalesce(btrim(c.address), '') = '' or coalesce(btrim(c.map_link), '') <> '' then raise exception 'locked'; end if;
    if coalesce(p->>'map_link', '') !~ '^https://' then raise exception 'no place'; end if;
    update dlv_case set map_link = left(btrim(p->>'map_link'), 300) where id = p_case;
    nxt := coalesce(t.step, '');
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

  select jsonb_build_object('kind', p_kind, 'stage', k.stage, 'next', nxt, 'dest', k.destination, 'address', coalesce(k.address, ''), 'map', coalesce(k.map_link, ''), 'known', known, 'code', k.delivery_code) || case when nxt in ('address', 'window') and p_kind not in ('yes', 'work') and (coalesce((p->>'told')::boolean, false) or coalesce(t.last_out ? 'told', false)) then jsonb_build_object('told', coalesce((p->>'told')::boolean, false)) else '{}'::jsonb end
    || case when p_kind = 'ask' and nxt in ('address', 'window') then jsonb_strip_nulls(jsonb_build_object('heard', nullif(left(p->>'heard', 400), ''), 'person', case when p->>'person' = '1' then true end, 'quiet', case when p->>'quiet' = '1' then true end)) else '{}'::jsonb end
    || case when p_kind in ('yes', 'work', 'no') then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object('typed', case when p_kind = 'address' then k.address else t.last_out->>'typed' end)) end   -- the address the member wrote in this talk (not one of an earlier month)
    || case when p_kind in ('map', 'address') then jsonb_strip_nulls(jsonb_build_object('person', case when p->>'person' = '1' then true end)) else '{}'::jsonb end into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' and coalesce(p->>'quiet', '') <> '1' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step then step_at else now() end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' when 'address' then 'the member sent the address' || coalesce(' – and wrote about the time: ' || nullif(left(p->>'note', 100), ''), '') when 'window' then 'the member chose the time ' || left(p->>'window', 20) when 'map' then 'the member sent the place on the map – kept with the address'
    when 'reason' then 'the member gave the reason' when 'skip' then 'the member gave no reason' when 'stop' then 'the member asked for no more messages' when 'ask' then case nxt when 'address' then 'the address is not clear – asked once more' when 'window' then 'the time is not clear – asked once more' else 'an unclear yes – asked to send 1, 2 or 3' end || case when nxt <> '' then coalesce('. The member wrote: ' || nullif(left(p->>'heard', 400), ''), '') else '' end else 'the member wrote something else – a person reads it' end)));
  if p_kind = 'stop' or ((p_kind = 'help' or (p_kind in ('ask', 'map') and p->>'person' = '1')) and coalesce((p->>'problem')::boolean, false) is not true) then   -- a problem word has its own notice (wa_inbox_problem)
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', case p_kind when 'stop' then '🔕 The member asked for no more messages' else '💬 The member answered the offer in words – read it' end, left(coalesce(p->>'why', ''), 200), 'offerhelp:' || c.id || ':' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d) then
        perform dlv_agent_send(c, case p_kind when 'stop' then '🔕 The member asked for no more messages – ' || case when c.source = 'trial' then 'a trial: not put on the do-not-contact list' else 'on the do-not-contact list now' end else '💬 The member answered the offer in words – read it and answer' end, 'dlv:' || c.id || ':offerhelp:' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d, null);
      end if;
    exception when others then raise warning 'offer help notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  perform set_config('dlv.actor', '', true);
  return r;
end $$;
revoke all on function public.dlv_wa_answer(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_wa_answer(bigint, text, jsonb) to service_role;

commit;
