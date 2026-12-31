-- 32a (31 Dec 2026): no member message goes out twice – forbidden by the database, not only by the page or the server.
-- 1. wa_outbox.once_key: ONE delivery offer per member and month (over all the cases of the month), one PSP message per approval and kind, one PSP rating a day per member and provider.
--    A message holds its key while it waits, is being sent, was sent, or MAY have been sent (“no answer from the PC”). It gives the key back only when it surely did not go.
--    A second offer needs doc.again = true: the server sets that only for ONE case, after a person saw when the last one went out.
--    (The other member messages already have a unique ref per case and step: wa_outbox_ref.)
-- 2. A failed message that comes back (the 10-minute retry, “Send again”) never goes out when a newer one took its place: it is cancelled instead.
-- 3. dlv_offer_prior: the last offer of the same member and month, for the server's question before an offer.
-- 4. dlv_offer_twin: an offer whose member answered (or got a newer offer) on another case of the same month gets no more reminders.
-- 5. wa_day_guard: at most N automatic messages a day to one mobile (Admin › WhatsApp & SMS, 5). The next one is stopped and the case's agent is told.
-- 6. wa_outbox.taken_pc: which PC took a message, so a second PC never repeats what the first one may have sent.
-- 7. dlv_offer_mark: one more notice text; incident_retry: says it when nothing was sent. The rest of both is word for word as before.
-- Only adds: two columns, one index, functions, one trigger; the keys of the messages of before are filled in. No message is sent, stopped or changed by running this file.
-- Undo: drop trigger wa_outbox_zzz_once on wa_outbox; drop index wa_outbox_once; drop function wa_outbox_once(), wa_once_base(wa_outbox), dlv_offer_base(dlv_case), dlv_offer_prior(bigint[]),
--   dlv_offer_twin(bigint[]), wa_day_guard(bigint, int), wa_row_member(wa_outbox), psp_rate_given(bigint, text), psp_rate_base(bigint, text, timestamptz), wa_maybe_sent(text); re-run dlv_offer_mark from 20261231610000 and incident_retry from 20261231550000. (The two columns can stay.)
begin;

alter table public.wa_outbox add column if not exists once_key text, add column if not exists taken_pc text;

create or replace function public.wa_maybe_sent(p_error text) returns boolean language sql immutable as $$ select coalesce(p_error, '') ~* 'no answer from the PC|may have been sent' $$;

-- which month's offer this is; a trial of the test card stands alone
create or replace function public.dlv_offer_base(c public.dlv_case) returns text language sql stable set search_path = public as $$
  select case when c.id is null then null when c.source = 'trial' or coalesce(trim(c.member), '') = '' then 'offer:case' || c.id else 'offer:' || trim(c.member) || ':' || to_char(c.cycle, 'YYYYMM') end
$$;
-- one rating poll a day for the same member and provider (a second member on the same mobile, or another provider, has its own)
create or replace function public.psp_rate_base(p_issue bigint, p_chat text, p_at timestamptz) returns text language sql stable security definer set search_path = public as $$
  select 'psprate:' || p_chat || ':' || to_char(p_at at time zone 'Africa/Cairo', 'YYYYMMDD') || ':' || md5(coalesce(trim(p.member), '') || '|' || lower(trim(coalesce(i.provider, p.provider, '')))) from psp_issue i join psp_plan p on p.id = i.plan_id where i.id = p_issue
$$;
revoke all on function public.psp_rate_base(bigint, text, timestamptz) from public, anon, authenticated;
create or replace function public.psp_rate_given(p_issue bigint, p_chat text) returns text language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from wa_outbox w, (select psp_rate_base(p_issue, p_chat, now()) as base) b where w.issue_id is distinct from p_issue and w.once_key ~>=~ (b.base || '#') and w.once_key ~<~ (b.base || '$')) then 'given' else '' end
$$;
revoke all on function public.psp_rate_given(bigint, text) from public, anon, authenticated;
grant execute on function public.psp_rate_given(bigint, text) to service_role;
create or replace function public.wa_once_base(w public.wa_outbox) returns text language plpgsql stable security definer set search_path = public as $$
declare c dlv_case;
begin
  if w.kind is distinct from 'member' then return null; end if;
  if w.purpose = 'dlv_offer' and w.ref ~ '^dlv:\d+:offer(@\d+)?$' then
    select * into c from dlv_case where id = substring(w.ref from '^dlv:(\d+):')::bigint;
    return dlv_offer_base(c);
  end if;
  if w.issue_id is not null and w.purpose in ('member_approval', 'member_contacted', 'member_delivered') then return 'psp:' || w.issue_id || ':' || w.purpose; end if;
  if w.issue_id is not null and w.purpose = 'member_rating' then return psp_rate_base(w.issue_id, w.chat_id, coalesce(w.created_at, now())); end if;
  return null;
end $$;
revoke all on function public.dlv_offer_base(public.dlv_case) from public, anon, authenticated;
revoke all on function public.wa_once_base(public.wa_outbox) from public, anon, authenticated;

-- the messages of before get their key (a second one of the same month gets the next number: history stays as it is)
with x as (select w.id, wa_once_base(w) as base from wa_outbox w where w.kind = 'member' and w.once_key is null and (w.status in ('queued', 'sending', 'sent') or (w.status = 'failed' and wa_maybe_sent(w.error)))),
     y as (select x.id, x.base, row_number() over (partition by x.base order by x.id) as n from x where x.base is not null)
update wa_outbox w set once_key = y.base || '#' || y.n from y where y.id = w.id;

create unique index if not exists wa_outbox_once on public.wa_outbox (once_key text_pattern_ops) where once_key is not null;

create or replace function public.wa_outbox_once() returns trigger language plpgsql security definer set search_path = public as $$
declare base text; m int;
begin
  -- the PC took it before and nobody knows whether it went (the member answered meanwhile, the offer ended …): the key stays
  if tg_op = 'UPDATE' and old.status = 'sending' and new.once_key is not null and new.purpose = 'dlv_offer' and (new.status = 'cancelled' or (new.status = 'failed' and new.error ~ '^not sent: ')) then return new; end if;
  if not (new.status in ('queued', 'sending', 'sent') or (new.status = 'failed' and wa_maybe_sent(new.error))) then new.once_key := null; return new; end if;   -- it surely did not go: the key is free
  if tg_op = 'UPDATE' then
    if new.once_key is not null then return new; end if;
    if new.status = 'queued' and coalesce(new.ref, '') ~ '^dlv:\d+:offer@' then new.status := 'cancelled'; new.error := 'not sent: a newer offer was made for this case'; return new; end if;
  end if;
  base := wa_once_base(new); if base is null then return new; end if;
  select max(substring(w.once_key from '#(\d+)$')::int) into m from wa_outbox w where w.once_key ~>=~ (base || '#') and w.once_key ~<~ (base || '$') and w.id is distinct from new.id;
  if m is null then new.once_key := base || '#1'; return new; end if;
  if coalesce(new.doc->>'again', '') = 'true' and (tg_op = 'INSERT' or not exists (select 1 from wa_outbox w where w.once_key ~>=~ (base || '#') and w.once_key ~<~ (base || '$') and w.id > new.id)) then new.once_key := base || '#' || (m + 1); return new; end if;
  if tg_op = 'UPDATE' then
    if new.status = 'queued' then new.status := 'cancelled'; new.error := 'not sent: the member got this message already'; end if;
    return new;
  end if;
  raise exception 'duplicate key: the member got this message already (or it is waiting)' using errcode = '23505';
end $$;
revoke all on function public.wa_outbox_once() from public, anon, authenticated;
drop trigger if exists wa_outbox_zzz_once on public.wa_outbox;   -- "zzz": after every other rule on a new message (the test card's chat, the agents' digest)
create trigger wa_outbox_zzz_once before insert or update of status on public.wa_outbox for each row execute function public.wa_outbox_once();

-- the last offer this member got (or may have got, or that waits) for the same month, on whichever case
create or replace function public.dlv_offer_prior(p_ids bigint[]) returns table (case_id bigint, id bigint, on_case bigint, at timestamptz, state text) language sql stable security definer set search_path = public as $$
  select c.id, o.id, substring(o.ref from '^dlv:(\d+):')::bigint, coalesce(o.sent_at, o.taken_at, o.created_at), case when o.status = 'sent' then 'sent' when o.status in ('queued', 'sending') then 'waiting' else 'maybe' end
    from dlv_case c cross join lateral (select dlv_offer_base(c) as base) b
    join lateral (select w.* from wa_outbox w where w.once_key ~>=~ (b.base || '#') and w.once_key ~<~ (b.base || '$') order by w.id desc limit 1) o on true
   where c.id = any (p_ids)
$$;
revoke all on function public.dlv_offer_prior(bigint[]) from public, anon, authenticated;
grant execute on function public.dlv_offer_prior(bigint[]) to service_role;

create or replace function public.dlv_offer_twin(p_ids bigint[]) returns table (case_id bigint, twin bigint) language sql stable security definer set search_path = public as $$
  select c.id, max(t.id) from dlv_case c
    join dlv_case t on t.member = c.member and t.cycle = c.cycle and t.id <> c.id and t.removed_at is null and t.source is distinct from 'trial'
     and (t.answer_at > c.offer_sent_at or (t.offer_sent_at > c.offer_sent_at and t.stage <> 'cancelled') or (t.stage in ('agreed', 'details_confirmed', 'not_needed') and t.stage_at > c.offer_sent_at))
   where c.id = any (p_ids) and c.source is distinct from 'trial' and coalesce(trim(c.member), '') <> '' group by c.id
$$;
revoke all on function public.dlv_offer_twin(bigint[]) from public, anon, authenticated;
grant execute on function public.dlv_offer_twin(bigint[]) to service_role;

-- whose message this is (a family can share one mobile: each member has the own limit); null = not known, counted for everyone on that mobile
create or replace function public.wa_row_member(w public.wa_outbox) returns text language sql stable security definer set search_path = public as $$
  select nullif(trim(coalesce((select c.member from dlv_case c where c.id = substring(w.ref from '^dlv:(\d+):')::bigint), (select p.member from psp_issue i join psp_plan p on p.id = i.plan_id where i.id = w.issue_id))), '')
$$;
revoke all on function public.wa_row_member(public.wa_outbox) from public, anon, authenticated;

-- before the PC gets a member message: too many automatic ones today? '' = it goes. Else it is stopped here and the reason comes back.
-- not counted and never stopped: our answer to something the member just wrote, the rating poll that belongs to “delivered”, a trial, what an agent writes on a ticket.
-- counted but never stopped: “dispensed” (with the approval) and “delivered” – each goes once per case anyway. A message a person asked for is counted, not stopped (but an offer is).
create or replace function public.wa_day_guard(p_id bigint, p_limit int) returns text language plpgsql security definer set search_path = public as $$
declare w wa_outbox; k int; why text; cid bigint; mem text; day0 timestamptz := ((now() at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo';
begin
  select * into w from wa_outbox where id = p_id;
  if w.id is null or w.status <> 'queued' or w.kind <> 'member' or coalesce(p_limit, 0) < 1 or w.purpose like 'dlv\_reply%' or w.purpose ~ '(dispensed|delivered|rating)$' or w.doc->>'trial' = 'true' or not (coalesce(w.auto, false) or w.purpose = 'dlv_offer') then return ''; end if;
  mem := wa_row_member(w);
  select count(*) into k from wa_outbox x where x.chat_id = w.chat_id and x.kind = 'member' and x.id <> w.id and x.purpose not like 'dlv\_reply%' and x.purpose !~ 'rating$' and x.doc->>'trial' is distinct from 'true'
    and coalesce(wa_row_member(x) = mem, true)
    and (x.status in ('sent', 'sending') or (x.status = 'failed' and wa_maybe_sent(x.error))) and coalesce(x.sent_at, x.taken_at, x.created_at) >= day0;
  if k < p_limit then return ''; end if;
  why := 'the member already got ' || k || ' automatic messages today (the limit is ' || p_limit || ')';
  update wa_outbox set status = 'cancelled', error = 'not sent: ' || why, ref = case when purpose in ('dlv_sent', 'dlv_ready') then ref || ':x' || id else ref end where id = p_id and status = 'queued';
  if not found then return ''; end if;
  begin
      cid := substring(w.ref from '^dlv:(\d+):')::bigint; if not exists (select 1 from dlv_case where id = cid) then cid := null; end if;
      perform dlv_notify('team', cid, null, 'msg_limit', 'warn', '✋ A message to the member was stopped', coalesce(w.chat_name, 'member') || ': ' || why || '. Stopped: ' || replace(regexp_replace(w.purpose, '^(dlv|member)_', ''), '_', ' ')
        || case when w.issue_id is not null then ' (PSP approval)' else '' end || '. If the member needs to know it, please call.', 'lim:' || w.id);
    exception when others then raise warning 'limit notice not made for message %: %', p_id, sqlerrm; end;
  return why;
end $$;
revoke all on function public.wa_day_guard(bigint, int) from public, anon, authenticated;
grant execute on function public.wa_day_guard(bigint, int) to service_role;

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
        t := case when p_status ~ '^not delivered' then '📵 The offer did not reach the member’s phone – call the member' when p_status ~ '^out of date' then '⚠️ The offer is out of date, so no reminder went out – check the medicines and send it again' when p_status ~ '^do not contact' then '🔕 The member is on the do-not-contact list, no reminder went out – close the case' when p_status ~ '^other case #' then '💬 The other case of this month has the member’s answer or a newer offer – no reminder went out here, look at that case first' when p_status ~ '^unclear' then '👍 The member wrote OK without a choice, then nothing – call the member' else '📵 No answer after 2 reminders – call the member' end;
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

create or replace function public.incident_retry(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; o incident; w wa_outbox; c dlv_case; st text;
begin
  if not is_psp_mgr() then raise exception 'An Admin, a Supervisor or a Senior does this'; end if;
  select name into me from profiles where id = auth.uid();
  select * into o from incident where id = p_id and closed_at is null for update;
  if o.id is null then raise exception 'It is closed already'; end if;
  if o.kind <> 'msg_failed' or o.ref !~ '^\d+$' then raise exception 'This one is solved from its own case or ticket'; end if;
  select * into w from wa_outbox where id = o.ref::bigint for update;
  if w.id is null or w.status <> 'failed' then raise exception 'The message is not waiting for a retry any more'; end if;
  if coalesce(w.ref, '') !~ '^dlv:\d+' then raise exception 'Send it again from its own page'; end if;
  if exists (select 1 from incident i where i.ref = o.ref and i.kind = 'msg_failed' and i.id <> o.id and i.how = 'Sent again') then raise exception 'It was sent again once already – call, or write from the case'; end if;
  if w.ref ~ ':offer@' then raise exception 'A newer offer was made for this case'; end if;
  if w.error ~* 'no answer from the PC|may have been sent' then raise exception 'It may have been sent already – look at the chat'; end if;
  if w.error ~* 'not on WhatsApp|not in this group|not a |group no longer|^not sent' then raise exception 'It would fail again – correct the number or the group first'; end if;
  if w.created_at < now() - interval '24 hours' then raise exception 'It is older than a day – write to the member from the case'; end if;
  select * into c from dlv_case where id = substring(w.ref from '^dlv:(\d+)')::bigint;
  if c.id is null or c.removed_at is not null or c.stage in ('cancelled', 'not_needed', 'closed') then raise exception 'The case is closed – the message is old'; end if;
  -- the mobile was corrected meanwhile: the member's medicines never go to the old number
  if w.kind = 'member' and not coalesce(dlv_test_card(c.member), false) and right(regexp_replace(w.chat_id, '\D', '', 'g'), 10) is distinct from right(dlv_member_to(c), 10) then raise exception 'The mobile of the case is not the one of this message – send it again from the case'; end if;
  update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by ' || coalesce(me, '?') || ': ' || left(coalesce(w.error, ''), 150) where id = w.id returning status into st;
  if st is distinct from 'queued' then raise exception 'Not sent: the member got a newer offer of this month already – close this problem'; end if;
  update incident set closed_at = now(), closed_by = coalesce(me, 'a manager'), how = 'Sent again', taken_by = coalesce(taken_by, me) where id = p_id;
  update dlv_notice set seen_at = now(), seen_by = me where kind = 'incident' and seen_at is null and once_key like 'inc:' || p_id || ':%';
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.incident_retry(bigint) from public, anon;
grant execute on function public.incident_retry(bigint) to authenticated;

commit;
