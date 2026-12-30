-- 31a (30 Dec 2026): one reminder system – every 8 hours, at most 2 – for every member (setting dlvOffer.oneRemind).
-- Offers sent before that switch have no row in dlv_offer_wa (or a row without a language), so they stayed on the old 24 / 48 / 72 h.
-- 1. dlv_wrote_after: the last message this mobile wrote to the team number after the offer, also when it was not linked to the case (a mobile of two cards, a newer case).
-- 2. dlv_offer_adopt gives those offers their row. The server calls it before the reminders, only while oneRemind is on AND the answers are on for every member.
--    It touches dlv_offer_wa only: the case, its history and the number of reminders already given stay as they are (so never more than 2 in all).
-- 3. dlv_remind_facts: what the dry-run list in Admin needs (team only, reads only; no mobile comes out).
-- 4. dlv_offer_mark: two more notice texts, for a case that goes to "No reply" without a reminder (out of date / do not contact). The rest is word for word as before.
-- Nothing changes by running this file. Undo: drop function dlv_offer_adopt(), dlv_remind_facts(bigint[]), dlv_wrote_after(text, timestamptz); re-run dlv_offer_mark from 20261231560000.
begin;

create or replace function public.dlv_wrote_after(p_chat text, p_since timestamptz) returns timestamptz language sql stable security definer set search_path = public as $$
  select max(i.at) from wa_inbox i where i.phone = '0' || substring(p_chat from '^20(\d{10})@') and i.at > p_since and i.ticket is not null
$$;
revoke all on function public.dlv_wrote_after(text, timestamptz) from public, anon, authenticated;
grant execute on function public.dlv_wrote_after(text, timestamptz) to service_role;

create or replace function public.dlv_offer_adopt() returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into dlv_offer_wa (case_id, offer_id, lang, sent_at, replied_at)
  select c.id, o.id, 'ar', c.offer_sent_at, greatest(case when w.last_in_at > c.offer_sent_at then w.last_in_at end, dlv_wrote_after(o.chat_id, c.offer_sent_at))
    from dlv_case c
    join lateral (select x.id, x.chat_id from wa_outbox x where x.ref = 'dlv:' || c.id || ':offer' and x.status = 'sent' order by x.id desc limit 1) o on true
    left join dlv_case_wa w on w.case_id = c.id
   where c.stage = 'offered' and c.answer_at is null and c.removed_at is null and c.source <> 'trial' and c.offer_sent_at is not null
     and not exists (select 1 from dlv_offer_wa t where t.case_id = c.id and t.lang is not null)
  on conflict (case_id) do update set lang = excluded.lang, offer_id = excluded.offer_id, sent_at = excluded.sent_at, replied_at = coalesce(dlv_offer_wa.replied_at, excluded.replied_at),
     -- "not on the phone" from more than 5 days ago is not looked up again by the PC: then the hours count from the send
     ack = case when dlv_offer_wa.ack = 1 and excluded.sent_at < now() - interval '5 days' then null else dlv_offer_wa.ack end
   where dlv_offer_wa.lang is null;
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.dlv_offer_adopt() from public, anon, authenticated;
grant execute on function public.dlv_offer_adopt() to service_role;

create or replace function public.dlv_remind_facts(p_ids bigint[]) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'team only'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('case_id', c.id, 'wrote', greatest(case when w.last_in_at > c.offer_sent_at then w.last_in_at end, dlv_wrote_after(o.chat_id, c.offer_sent_at)),
      'link', exists (select 1 from dlv_link l where l.case_id = c.id and l.revoked_at is null and l.expires_at > now()), 'offer', o.id is not null)), '[]'::jsonb)
    from dlv_case c left join lateral (select x.id, x.chat_id from wa_outbox x where x.ref = 'dlv:' || c.id || ':offer' and x.status = 'sent' order by x.id desc limit 1) o on true
    left join dlv_case_wa w on w.case_id = c.id where c.id = any (p_ids) and c.offer_sent_at is not null);
end $$;
revoke all on function public.dlv_remind_facts(bigint[]) from public, anon;
grant execute on function public.dlv_remind_facts(bigint[]) to authenticated, service_role;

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
        t := case when p_status ~ '^not delivered' then '📵 The offer did not reach the member’s phone – call the member' when p_status ~ '^out of date' then '⚠️ The offer is out of date, so no reminder went out – check the medicines and send it again' when p_status ~ '^do not contact' then '🔕 The member is on the do-not-contact list, no reminder went out – close the case' when p_status ~ '^unclear' then '👍 The member wrote OK without a choice, then nothing – call the member' else '📵 No answer after 2 reminders – call the member' end;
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

commit;
