-- 33a (1 Jan 2027): the member answers the offer on WhatsApp after an agent wrote "agreed" by hand (case 200: "1" got no answer).
-- Only three functions are replaced; no table, no row and no message is changed by this file. It can run twice.
begin;
create or replace function public.dlv_wa_answer(p_case bigint, p_kind text, p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; t dlv_offer_wa; prev record; dest text; nxt text := ''; r jsonb; msg text := nullif(p->>'msg', ''); known boolean := false; has boolean; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); today date := (now() at time zone 'Africa/Cairo')::date; hand boolean; kept boolean := false; pl boolean;
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null then raise exception 'case not found'; end if;
  select * into t from dlv_offer_wa where case_id = p_case for update; if t.case_id is null or t.lang is null then raise exception 'this offer takes no answer on WhatsApp'; end if;
  if msg is not null and t.last_msg = msg then return t.last_out || '{"again": true}'::jsonb; end if;   -- the same message handed over twice
  if c.removed_at is not null then raise exception 'locked'; end if;
  perform set_config('dlv.actor', 'Member (WhatsApp)', true);

  -- (33a) an agent wrote "agreed" by hand (a call) and the member answers our offer now: the agent's work stays as it is, only what is missing is filled in
  hand := c.stage in ('agreed', 'details_confirmed') and c.answer_at is null and c.answer_via is null and coalesce(t.step, '') = '';

  if p_kind in ('yes', 'work') and hand then
    if c.cycle + interval '2 months' <= today then raise exception 'locked'; end if;
    if exists (select 1 from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality i(v, k) where (coalesce(jsonb_array_length(c.chosen), 0) = 0 or c.chosen @> to_jsonb(i.k - 1)) and nullif(i.v->>'cov_end', '') is not null and left(i.v->>'cov_end', 10)::date < today) then raise exception 'medicines changed'; end if;
    dest := case p_kind when 'yes' then 'home' else 'work' end;
    has := c.stage = 'details_confirmed' or coalesce(btrim(c.map_link), '') <> '' or (coalesce(btrim(c.address), '') <> '' and c.address is distinct from c.area);   -- confirmed = complete, nothing to ask
    if (c.destination is not null and c.destination <> dest) or (c.destination is null and has and dest = 'work') then raise exception 'locked'; end if;   -- the agent wrote another place: a person asks
    if not has and coalesce(btrim(c.address), '') = '' and coalesce(btrim(c.area), '') = '' then   -- an area that the agent wrote stays, the full address is asked for
      select k.address, k.map_link, k.area into prev from dlv_case k where k.member = c.member and k.id <> c.id and k.removed_at is null and k.destination = dest
         and (coalesce(btrim(k.map_link), '') <> '' or (coalesce(btrim(k.address), '') <> '' and k.address is distinct from k.area)) order by k.id desc limit 1;
      if found then c.address := prev.address; c.map_link := prev.map_link; c.area := prev.area; has := true; known := true; end if;
    elsif has then known := true; end if;
    nxt := case when not has then 'address' when dest = 'work' and coalesce(btrim(c.slot_window), '') = '' then 'window' else '' end;
    update dlv_case set destination = dest, address = c.address, map_link = c.map_link, area = c.area, delivery_code = coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0')),
      answer_via = 'whatsapp', answer_at = now() where id = p_case;   -- not the stage, the medicines, the day, the pharmacy or a withdrawal
    update dlv_follow set state = 'done', result = 'agreed', reason = 'agreed', note = 'Closed by itself: the member agreed (Member (WhatsApp))', done_at = now(), done_by = 'Member (WhatsApp)', next_call_at = null, updated_at = now() where case_id = p_case and kind = 'no' and state <> 'done';   -- "3" by mistake, then "1"
  elsif p_kind = 'no' and hand then   -- never cancelled by a message: a withdrawal may be on its way. A person calls and decides
    kept := true; pl := exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.status in ('queued', 'preparing', 'waiting', 'approved', 'done') and p.alert is distinct from 'reversed');
    if dlv_follow_on(c.member) then perform dlv_follow_make(c.id, 'no', 'whatsapp', c.stage, null, 'Member (WhatsApp)'); end if;
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', '✋ The member answered “No” – the case is Agreed: call now', case when pl then 'A withdrawal is asked for on this case: stop it if the member does not want the medicine' else 'Nothing was cancelled: decide after the call' end, 'offerhelp:' || c.id || ':no:' || d) then
        perform dlv_agent_send(c, '✋ The member answered “No” to the offer, and the case is Agreed – call now' || case when pl then '. A withdrawal is asked for: stop it if the medicine is not wanted' else '' end, 'dlv:' || c.id || ':offerhelp:no:' || d, null);
      end if;
    exception when others then raise warning 'offer "no" notice not made for case %: %', p_case, sqlerrm; end;
  elsif p_kind in ('yes', 'work') then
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
    update dlv_case set stage = 'not_needed', not_needed_reason = case when p->>'reason' = 'self' then 'self' else 'not_this_month' end, not_needed_note = null, chosen = '[]'::jsonb, answer_via = 'whatsapp', answer_at = now() where id = p_case;
    nxt := case when p->>'reason' = 'self' then '' else 'reason' end;   -- (32b) "I will collect it myself" says why already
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
  elsif p_kind = 'stop' and dlv_follow_on(c.member) then perform dlv_follow_stop_do(c, null);   -- (32b) out of the offers at once, and a person calls
  elsif p_kind = 'stop' then
    if c.member ~ '^\d{4,12}$' then insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'whatsapp', 'wrote it as an answer to the offer', 'Member (WhatsApp)') on conflict do nothing; end if;
  elsif p_kind in ('ask', 'help') then nxt := t.step;
  elsif p_kind = 'skip' then nxt := '';
  else raise exception 'unknown answer %', p_kind;
  end if;

  select jsonb_build_object('kind', p_kind, 'stage', k.stage, 'next', nxt, 'dest', k.destination, 'address', coalesce(k.address, ''), 'map', coalesce(k.map_link, ''), 'known', known, 'code', k.delivery_code) || case when nxt in ('address', 'window') and p_kind not in ('yes', 'work') and (coalesce((p->>'told')::boolean, false) or coalesce(t.last_out ? 'told', false)) then jsonb_build_object('told', coalesce((p->>'told')::boolean, false)) else '{}'::jsonb end
    || case when p_kind = 'ask' and nxt in ('address', 'window') then jsonb_strip_nulls(jsonb_build_object('heard', nullif(left(p->>'heard', 400), ''), 'person', case when p->>'person' = '1' then true end, 'quiet', case when p->>'quiet' = '1' then true end)) else '{}'::jsonb end
    || case when p_kind in ('yes', 'work', 'no') then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object('typed', case when p_kind = 'address' then k.address else t.last_out->>'typed' end)) end   -- the address the member wrote in this talk (not one of an earlier month)
    || case when p_kind in ('map', 'address') then jsonb_strip_nulls(jsonb_build_object('person', case when p->>'person' = '1' then true end)) else '{}'::jsonb end
    || case when kept then jsonb_strip_nulls(jsonb_build_object('kept', true, 'person', case when not dlv_follow_on(k.member) then true end)) when hand and p_kind = 'help' then jsonb_strip_nulls(jsonb_build_object('told', case when p->>'told' = 'true' then true end)) else '{}'::jsonb end   -- (33a)
    || case when hand and p_kind in ('yes', 'work') then jsonb_strip_nulls(jsonb_build_object('window', nullif(btrim(k.slot_window), ''), 'day', case when nullif(btrim(k.slot_window), '') is not null and k.slot_date >= today then to_char(k.slot_date, 'DD/MM/YYYY') end)) else '{}'::jsonb end into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' and coalesce(p->>'quiet', '') <> '1' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step then step_at else now() end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' || case when kept then ' (the case was Agreed already: nothing cancelled, a person calls)' else '' end when 'address' then 'the member sent the address' || coalesce(' – and wrote about the time: ' || nullif(left(p->>'note', 100), ''), '') when 'window' then 'the member chose the time ' || left(p->>'window', 20) when 'map' then 'the member sent the place on the map – kept with the address'
    when 'reason' then 'the member gave the reason' when 'skip' then 'the member gave no reason' when 'stop' then 'the member asked for no more messages' when 'ask' then case nxt when 'address' then 'the address is not clear – asked once more' when 'window' then 'the time is not clear – asked once more' else 'an unclear yes – asked to send 1, 2 or 3' end || case when nxt <> '' then coalesce('. The member wrote: ' || nullif(left(p->>'heard', 400), ''), '') else '' end else 'the member wrote something else – a person reads it' end)));
  perform dlv_follow_said(p_case, p->>'text', msg);   -- (32b) the member's own words, on the open follow-up call
  if (p_kind = 'stop' and not dlv_follow_on(c.member)) or ((p_kind = 'help' or (p_kind in ('ask', 'map') and p->>'person' = '1')) and coalesce((p->>'problem')::boolean, false) is not true) then   -- a problem word has its own notice (wa_inbox_problem)
    begin
      if dlv_notify('team', c.id, null, 'offer_help', 'warn', case p_kind when 'stop' then '🔕 The member asked for no more messages' else '💬 The member answered the offer in words – read it' end, left(coalesce(p->>'why', ''), 200), 'offerhelp:' || c.id || ':' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d) then
        perform dlv_agent_send(c, case p_kind when 'stop' then '🔕 The member asked for no more messages – ' || case when c.source = 'trial' then 'a trial: not put on the do-not-contact list' else 'on the do-not-contact list now' end else '💬 The member answered the offer in words – read it and answer' end, 'dlv:' || c.id || ':offerhelp:' || case p_kind when 'stop' then 'stop' else 'help' end || ':' || d, null);
      end if;
    exception when others then raise warning 'offer help notice not made for case %: %', p_case, sqlerrm; end;
  end if;
  perform set_config('dlv.actor', '', true);
  return r;
end $$;
create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.source <> 'trial' and k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
  s as (select e.d->'value'->>'reply' as reply from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1),   -- (30b) switched off: nothing new here
  n as (select c.id, c.agent, c.member, case
      when c.stage in ('agreed', 'details_confirmed') and exists (select 1 from dlv_follow f where f.case_id = c.id and f.kind = 'no' and f.state <> 'done' and f.lifted_at is null and (f.state = 'to_call' or f.next_call_at <= p_now)) then null   -- (33a) said "no" after an agent wrote "agreed": the call comes first (its row is below)
      when c.stage = 'item_missing' then 1 when c.stage = 'delivery_failed' then 2 when c.appr then 3 when c.slot_date < d.today then 4
      when c.stage in ('at_provider', 'received', 'preparing') and c.stage_at < p_now - interval '48 hours' then 5
      when c.stage in ('prepared', 'offered', 'no_reply', 'call_list') and c.offer_status ~ '^failed' then 6
     
      when c.stage in ('agreed', 'details_confirmed') and exists (select 1 from dlv_follow f where f.case_id = c.id and f.kind = 'no' and f.state <> 'done' and f.lifted_at is null) then null   -- (33a) called, no answer yet: nobody sends it to the pharmacy meanwhile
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
  union all   -- (32b) the follow-up calls: "no, thanks" and "stop" (a call without an answer comes back at its time)
  select k.id, k.agent, k.member, 8, 'followcall', case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'وافق بعد الإيقاف، اسأله عن الشهور الجاية' when f.kind = 'stop' then 'طلب إيقاف الرسايل، كلّمه' else 'مش محتاج التوصيل، كلّمه' end || case when f.attempts > 0 then ' (مرة تانية)' else '' end,
    case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'Agreed after “stop” – ask about the coming months' when f.kind = 'stop' then 'Asked for no messages – call' else 'Said not needed – call' end || case when f.attempts > 0 then ' again' else '' end
    from dlv_follow f join dlv_case k on k.id = f.case_id
   where f.state <> 'done' and (f.lifted_at is null or k.stage in ('not_needed', 'closed', 'delivered', 'rated')) and (f.state = 'to_call' or f.next_call_at <= p_now) and k.source <> 'trial' and k.removed_at is null and (p_agent is null or k.agent = p_agent) and not exists (select 1 from n where n.id = k.id and n.rk is not null)
$$;
create or replace function public.dlv_member_answer(p_case bigint, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; code text;
begin
  perform set_config('dlv.actor', 'Member (page)', true);
  select * into c from dlv_case where id = p_case for update;
  if not found then raise exception 'case not found'; end if;
  if c.stage not in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed') then raise exception 'locked'; end if;
  if p->>'choice' = 'self' then
    update dlv_case set stage = 'not_needed', not_needed_reason = p->>'reason', not_needed_note = nullif(p->>'note', ''), chosen = '[]'::jsonb,
      answer_via = 'page', answer_at = now() where id = p_case;
  elsif p->>'choice' = 'delivery' then
    if c.stage not in ('agreed', 'details_confirmed') then update dlv_case set stage = 'agreed' where id = p_case; end if;
    code := coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0'));
    update dlv_case set destination = p->>'destination', address = nullif(p->>'address', ''), map_link = nullif(p->>'map_link', ''), area = nullif(p->>'area', ''),
      slot_date = (p->>'slot_date')::date, slot_window = p->>'slot_window', receiver = nullif(p->>'receiver', ''), receiver_phone = nullif(p->>'receiver_phone', ''),
      alt_phone = nullif(p->>'alt_phone', ''), chosen = coalesce(p->'items', '[]'::jsonb), delivery_code = code, answer_via = 'page', answer_at = now(),
      stage = 'details_confirmed' where id = p_case;
    update dlv_follow set state = 'done', result = 'agreed', reason = 'agreed', note = 'Closed by itself: the member agreed (Member (page))', done_at = now(), done_by = 'Member (page)', next_call_at = null, updated_at = now() where case_id = p_case and kind = 'no' and state <> 'done';   -- (33a) "3" on WhatsApp, then a yes on the page
  else raise exception 'bad choice';
  end if;
  perform set_config('dlv.actor', '', true);
  return (select jsonb_build_object('stage', stage, 'code', delivery_code) from dlv_case where id = p_case);
end $$;
revoke all on function public.dlv_member_answer(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_member_answer(bigint, jsonb) to service_role;
revoke all on function public.dlv_wa_answer(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_wa_answer(bigint, text, jsonb) to service_role;
revoke all on function public.dlv_need_rows(text, timestamptz) from public, anon, authenticated;
commit;
