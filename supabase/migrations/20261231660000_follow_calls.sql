-- 32b (31 Dec 2026): "No, thanks" / "stop" of a member = no ticket, a follow-up call that closes only with a reason and a note.
-- New table dlv_follow (one open call per case) and its functions. A member who writes "stop" is taken out of the offers at once: the case goes to
-- "Not needed" (not when an approval is out or the pharmacy has it: then a person calls first), the waiting messages are cancelled and no automatic
-- message about this case goes out any more, until the member agrees on the phone. The do-not-contact list decides about the coming months, on the call.
-- Switch: settings › dlvOffer › stopCall = 'off' | 'test' (default: the test card only) | 'on'. Off = everything as before 32b.
-- Changed, word for word but for the lines marked (32b): dlv_case_guard, dlv_wa_answer, dlv_need_rows, dlv_summary_text, incident_retry. No data changes, nothing is deleted.
-- Goes BEFORE the portal function and the page; the old ones work with it unchanged.
-- Back: set the switch to 'off'; then drop trigger dlv_case_follow on dlv_case; drop trigger wa_outbox_zza_stop on wa_outbox; incident_retry from 20261231650000_no_repeats.sql; the four functions from
-- 20261231570000_trial_offer.sql (guard, need_rows, summary_text) and 20261231630000_offer_map_pin.sql (dlv_wa_answer). The table can stay.
begin;

create table if not exists public.dlv_follow (
  id              bigint generated always as identity primary key,
  case_id         bigint not null references public.dlv_case (id) on delete cascade,
  kind            text not null check (kind in ('no', 'stop')),                        -- "no, thanks" | "no more messages"
  via             text not null check (via in ('whatsapp', 'page', 'ticket', 'hand')),
  was_stage       text,                                                                -- where the case was when the member wrote
  replies         jsonb not null default '[]'::jsonb,                                  -- [{ at, text, msg }] the member's own words
  ticket          text,
  state           text not null default 'to_call' check (state in ('to_call', 'no_answer', 'done')),
  attempts        int not null default 0 check (attempts >= 0),
  last_attempt_at timestamptz,
  next_call_at    timestamptz,
  calls           jsonb not null default '[]'::jsonb,                                  -- [{ at, by, what, note }]
  result          text check (result in ('agreed', 'not_needed')),
  reason          text,
  note            text,
  offers          boolean,                                                             -- may offers go to this member in the coming months?
  optout_id       bigint,                                                              -- the line this "stop" put on the do-not-contact list
  lifted_at       timestamptz,                                                         -- the member agreed after this "stop": the messages of the case go out again
  done_at         timestamptz,
  done_by         text,
  created_by      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint dlv_follow_done_note check (state <> 'done' or (result is not null and coalesce(reason, '') <> '' and length(btrim(coalesce(note, ''))) >= 3 and done_at is not null and coalesce(done_by, '') <> ''))
);
create unique index if not exists dlv_follow_open on public.dlv_follow (case_id) where state <> 'done';
create index if not exists dlv_follow_case on public.dlv_follow (case_id);
alter table public.dlv_follow enable row level security;
revoke all on public.dlv_follow from public, anon, authenticated;
grant select on public.dlv_follow to authenticated;   -- written only by the functions below
grant select on public.dlv_follow to service_role;
drop policy if exists "members read dlv_follow" on public.dlv_follow;
create policy "members read dlv_follow" on public.dlv_follow for select to authenticated using (public.is_member());

create or replace function public.dlv_follow_mode() returns text language sql stable security definer set search_path = public as $$
  select case when m in ('off', 'on') then m else 'test' end from (select (select e.d->'value'->>'stopCall' from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1) as m) x
$$;
create or replace function public.dlv_follow_on(p_member text) returns boolean language sql stable security definer set search_path = public as $$
  select case dlv_follow_mode() when 'on' then true when 'test' then dlv_test_card(p_member) else false end
$$;
revoke all on function public.dlv_follow_mode() from public, anon; revoke all on function public.dlv_follow_on(text) from public, anon;
grant execute on function public.dlv_follow_mode() to authenticated, service_role; grant execute on function public.dlv_follow_on(text) to authenticated, service_role;

-- one open call per case: a second reason to call joins it, and "stop" is the stronger one
create or replace function public.dlv_follow_make(p_case bigint, p_kind text, p_via text, p_was text, p_ticket text, p_by text) returns bigint language plpgsql security definer set search_path = public as $$
declare v bigint;
begin
  insert into dlv_follow (case_id, kind, via, was_stage, ticket, created_by) values (p_case, p_kind, p_via, p_was, p_ticket, p_by)
  on conflict (case_id) where state <> 'done' do update set kind = case when excluded.kind = 'stop' then 'stop' else dlv_follow.kind end, ticket = coalesce(dlv_follow.ticket, excluded.ticket), state = 'to_call', next_call_at = null, lifted_at = case when excluded.kind = 'stop' then null else dlv_follow.lifted_at end, updated_at = now()
  returning id into v;
  return v;
end $$;
revoke all on function public.dlv_follow_make(bigint, text, text, text, text, text) from public, anon, authenticated;

create or replace function public.dlv_follow_said(p_case bigint, p_text text, p_msg text) returns boolean language plpgsql security definer set search_path = public as $$
begin
  if coalesce(btrim(p_text), '') = '' then return false; end if;
  update dlv_follow set replies = replies || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('at', now(), 'text', left(btrim(p_text), 500), 'msg', nullif(p_msg, '')))), updated_at = now()
   where case_id = p_case and state <> 'done' and jsonb_array_length(replies) < 30 and (coalesce(p_msg, '') = '' or not replies @> jsonb_build_array(jsonb_build_object('msg', p_msg)));
  return found;
end $$;
revoke all on function public.dlv_follow_said(bigint, text, text) from public, anon, authenticated;

-- an approval that is out (or just being issued): the case is not stopped by a word, a person calls first
create or replace function public.dlv_follow_locked(p_case bigint) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from icare_pull p where p.case_id = p_case and not p.dry and p.alert is distinct from 'reversed' and (p.status in ('approved', 'done') or (p.status = 'skipped' and p.code = 'here')))
$$;
revoke all on function public.dlv_follow_locked(bigint) from public, anon, authenticated;

-- "stop": p_by null = the member wrote it now; else the person who made the call from a ticket
create or replace function public.dlv_follow_stop_do(c public.dlv_case, p_by text, p_ticket text default null) returns jsonb language plpgsql security definer set search_path = public as $$
declare oid bigint; fid bigint; moved boolean; running boolean; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); t text; was text := coalesce(current_setting('dlv.actor', true), '');
begin
  if c.member ~ '^\d{4,12}$' then
    insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'whatsapp', 'wrote “stop” – the follow-up call decides about the coming months', coalesce(p_by, 'Member (WhatsApp)')) on conflict do nothing returning id into oid;
    -- on the list already by an earlier "stop": this call decides about that line; one that a person or another reason put there is not touched
    if oid is null then select x.id into oid from dlv_optout x where x.member = c.member and x.removed_at is null and x.reason = 'member_asked' and (x.channel = 'whatsapp' or exists (select 1 from dlv_follow f where f.optout_id = x.id or (f.state = 'done' and f.offers is false and x.channel = 'call' and f.case_id in (select k.id from dlv_case k where k.member = c.member)))); end if;
  end if;
  moved := c.removed_at is null and c.stage in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'details_confirmed') and not dlv_follow_locked(c.id);
  running := c.removed_at is null and not moved and c.stage not in ('not_needed', 'closed', 'cancelled', 'delivered', 'rated');
  fid := dlv_follow_make(c.id, 'stop', case when p_by is null then 'whatsapp' else 'ticket' end, c.stage, p_ticket, coalesce(p_by, 'Member (WhatsApp)'));
  if oid is not null then update dlv_follow set optout_id = oid where id = fid; end if;
  if moved then
    if p_by is null then perform set_config('dlv.actor', 'Member (WhatsApp)', true); end if;
    update dlv_case set stage = 'not_needed', not_needed_reason = 'no_messages', not_needed_note = null, answer_via = case when p_by is null then coalesce(answer_via, 'whatsapp') else answer_via end, answer_at = case when p_by is null then coalesce(answer_at, now()) else answer_at end where id = c.id;
    if p_by is null then perform set_config('dlv.actor', was, true); end if;   -- the name goes back: a later change is not the member's
  end if;
  update wa_outbox set status = 'cancelled', error = 'not sent: the member asked for no more messages', ref = case when purpose in ('dlv_sent', 'dlv_ready') then ref || ':x' || id else ref end where kind = 'member' and status = 'queued' and ref like 'dlv:' || c.id || ':%' and purpose not like 'dlv\_reply%';
  update dlv_offer_wa set step = '', step_at = null, replied_at = coalesce(replied_at, now()) where case_id = c.id;
  if p_by is null and not moved then   -- a case that moved has its own line in the agent's summary
    begin
      t := case when running then '🔕 The member asked for no more messages – the delivery is still running: call now' else '🔕 The member asked for no more messages – a follow-up call is waiting' end;
      if dlv_notify('team', c.id, null, 'follow_call', case when running then 'warn' else 'info' end, t, 'No automatic message goes to this member', 'followstop:' || c.id || ':' || d) then
        perform dlv_agent_send(c, t, 'dlv:' || c.id || case when not running and dlv_digest_on(c.member) then ':agent:not_needed:stop:' else ':offerhelp:stop:' end || d, null);
      end if;
    exception when others then raise warning 'stop notice not made for case %: %', c.id, sqlerrm; end;
  end if;
  return jsonb_build_object('follow', fid, 'moved', moved, 'running', running);
end $$;
revoke all on function public.dlv_follow_stop_do(public.dlv_case, text, text) from public, anon, authenticated;

-- the server: a "stop" (or a second "no, thanks") outside the conversation about an open offer. Null = nothing here: the usual way (a ticket)
create or replace function public.dlv_follow_word(p_case bigint, p_kind text, p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c dlv_case; msg text := nullif(p->>'msg', ''); r jsonb; first boolean;
begin
  select * into c from dlv_case where id = p_case for update; if c.id is null or c.removed_at is not null or not dlv_follow_on(c.member) or p_kind not in ('no', 'stop') then return null; end if;
  if msg is not null and exists (select 1 from dlv_follow f where f.case_id = c.id and f.replies @> jsonb_build_array(jsonb_build_object('msg', msg))) then return jsonb_build_object('again', true); end if;
  if p_kind = 'stop' then
    first := not exists (select 1 from dlv_follow f where f.case_id = c.id and f.kind = 'stop' and f.state <> 'done' and f.lifted_at is null);   -- answered once, not after every "stop"
    r := dlv_follow_stop_do(c, null, nullif(p->>'ticket', '')) || jsonb_build_object('first', first);
    insert into dlv_event (case_id, actor_name, changes) values (c.id, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, 'the member asked for no more messages')));
  else
    if c.stage <> 'not_needed' and not (c.stage = 'closed' and c.decision = 'not_needed') then return null; end if;
    if not exists (select 1 from dlv_follow f where f.case_id = c.id and f.state <> 'done') and exists (select 1 from dlv_follow f where f.case_id = c.id) then return null; end if;   -- called already: a person reads it
    r := jsonb_build_object('follow', dlv_follow_make(c.id, 'no', 'whatsapp', c.stage, nullif(p->>'ticket', ''), 'Member (WhatsApp)'));
  end if;
  perform dlv_follow_said(c.id, p->>'text', msg);
  return r;
end $$;
revoke all on function public.dlv_follow_word(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_follow_word(bigint, text, jsonb) to service_role;

-- the member said no (WhatsApp or page) → a call. The case went on another way → the call is closed by itself, with the note that says why
create or replace function public.dlv_case_follow() returns trigger language plpgsql security definer set search_path = public as $$
declare who text := nullif(current_setting('dlv.actor', true), ''); u text; why text; res text := 'not_needed';
begin
  if new.stage = 'not_needed' and old.stage <> 'not_needed' and new.removed_at is null and auth.uid() is null and who in ('Member (WhatsApp)', 'Member (page)') and dlv_follow_on(new.member) then
    perform dlv_follow_make(new.id, 'no', case who when 'Member (page)' then 'page' else 'whatsapp' end, old.stage, null, who);
    return null;
  end if;
  if new.removed_at is null and old.removed_at is not null then   -- removed by mistake and put back: the call it closed is open again
    update dlv_follow f set state = 'to_call', result = null, reason = null, note = null, done_at = null, done_by = null, next_call_at = null, updated_at = now()
     where f.id = (select max(x.id) from dlv_follow x where x.case_id = new.id) and f.state = 'done' and f.note = 'Closed by itself: the case was removed';
    return null;
  end if;
  if coalesce(current_setting('dlv.follow', true), '') = '1' then return null; end if;   -- the call itself is being saved
  select name into u from profiles where id = auth.uid(); who := coalesce(u, who, 'system');
  if new.removed_at is not null and old.removed_at is null then why := 'Closed by itself: the case was removed';
  elsif new.stage = 'cancelled' and old.stage <> 'cancelled' then why := 'Closed by itself: the case was cancelled';
  elsif new.stage = 'agreed' and old.stage = 'not_needed' then why := 'Closed by itself: the member agreed (' || who || ')'; res := 'agreed'; end if;
  if res = 'agreed' then
    update dlv_follow set lifted_at = now(), updated_at = now() where case_id = new.id and kind = 'stop' and lifted_at is null;
    -- after a "stop" nobody has asked yet about the coming months: the call stays on the list for that question
    if exists (select 1 from dlv_follow f join dlv_optout x on x.id = f.optout_id where f.case_id = new.id and f.state <> 'done' and f.kind = 'stop' and x.removed_at is null) then
      update dlv_follow set state = 'to_call', next_call_at = null where case_id = new.id and state <> 'done';
      perform dlv_notify('team', new.id, null, 'follow_call', 'info', '☎ The member agreed after “stop” – ask about the coming months', 'The member is still on the do-not-contact list. Record it in the follow-up call.', 'followask:' || new.id || ':' || to_char(now(), 'YYYYMMDD'));
      return null;
    end if;
  end if;
  if why is not null then
    update dlv_follow set state = 'done', result = res, reason = case res when 'agreed' then 'agreed' else 'other' end, note = why, done_at = now(), done_by = who, next_call_at = null, updated_at = now() where case_id = new.id and state <> 'done';
  end if;
  return null;
exception when others then   -- never blocks the case, never silent
  raise warning 'follow-up call of case % did not follow the change: %', new.id, sqlerrm;
  begin perform dlv_notify('team', new.id, null, 'automation_error', 'bad', '⛔ The follow-up call of this case was not made', sqlerrm, 'err:follow:' || new.id || ':' || to_char(now(), 'YYYYMMDD')); exception when others then null; end;
  return null;
end $$;
revoke all on function public.dlv_case_follow() from public, anon, authenticated;
drop trigger if exists dlv_case_follow on public.dlv_case;
create trigger dlv_case_follow after update of stage, removed_at on public.dlv_case for each row execute function public.dlv_case_follow();

-- after "stop" no automatic message about this case goes to the member, until the member agrees on the phone. Our answer to what the member just wrote still goes
create or replace function public.wa_outbox_stop() returns trigger language plpgsql security definer set search_path = public as $$
declare cid bigint;
begin
  if tg_op = 'UPDATE' and old.status is not distinct from new.status then return new; end if;   -- on a change only what goes back to the queue (a second try after a failure)
  if new.kind is distinct from 'member' or coalesce(new.status, 'queued') <> 'queued' or new.purpose like 'dlv\_reply%' or coalesce(new.ref, '') !~ '^dlv:\d+:' or not (coalesce(new.auto, false) or new.purpose = 'dlv_offer') then return new; end if;
  cid := substring(new.ref from '^dlv:(\d+):')::bigint;
  if exists (select 1 from dlv_follow f where f.case_id = cid and f.kind = 'stop' and f.lifted_at is null) then
    new.status := 'cancelled'; new.error := 'not sent: the member asked for no more messages';
    begin perform dlv_notify('team', cid, null, 'follow_call', 'info', '🔕 Not sent – the member asked for no messages: ' || replace(regexp_replace(new.purpose, '^(dlv|member)_', ''), '_', ' '), 'Tell the member by phone if it matters', 'stopmsg:' || new.ref); exception when others then null; end;
    if new.purpose in ('dlv_sent', 'dlv_ready') then new.ref := new.ref || ':x' || new.id; end if;   -- as wa_day_guard: the same step can be told later, when the member agreed
  end if;
  return new;
exception when others then raise warning 'stop not checked: %', sqlerrm; return new;
end $$;
revoke all on function public.wa_outbox_stop() from public, anon, authenticated;
drop trigger if exists wa_outbox_zza_stop on public.wa_outbox;   -- before "zzz_once": a stopped message takes no key
create trigger wa_outbox_zza_stop before insert or update of status on public.wa_outbox for each row execute function public.wa_outbox_stop();

-- the person who called. p_do: 'no_answer' { next: 'later' | 'tomorrow', note } | 'done' { result, reason, note, offers }. attempts = what the screen showed (a double click, two people)
create or replace function public.dlv_follow_call(p_id bigint, p_do text, p jsonb) returns public.dlv_follow language plpgsql security definer set search_path = public as $$
declare f dlv_follow; c dlv_case; nm text; nt text := left(btrim(coalesce(p->>'note', '')), 1000); res text := p->>'result'; rs text := p->>'reason'; ok_offers boolean; cnow timestamp := now() at time zone 'Africa/Cairo'; nx timestamp; txt text; cid bigint; stay boolean := false;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  select name into nm from profiles where id = auth.uid();
  select case_id into cid from dlv_follow where id = p_id; if cid is null then raise exception 'This follow-up call is not there any more'; end if;
  select * into c from dlv_case where id = cid for update;   -- the case first, as everywhere
  select * into f from dlv_follow where id = p_id for update;
  if f.state = 'done' then raise exception 'This call was closed already by %', f.done_by; end if;
  if coalesce(p->>'attempts', '') <> f.attempts::text then raise exception 'Somebody recorded a call meanwhile – open the list again'; end if;
  if p_do = 'no_answer' then
    nx := cnow + interval '2 hours'; if p->>'next' = 'tomorrow' or nx::time > time '17:00' or nx::date > cnow::date then nx := cnow::date + 1 + time '10:00'; elsif nx::time < time '09:00' then nx := cnow::date + time '10:00'; end if;
    update dlv_follow set state = 'no_answer', attempts = attempts + 1, last_attempt_at = now(), next_call_at = nx at time zone 'Africa/Cairo', updated_at = now(),
      calls = calls || jsonb_build_array(jsonb_build_object('at', now(), 'by', nm, 'what', 'no answer', 'note', nt)) where id = f.id returning * into f;
    txt := 'called – no answer (' || f.attempts || '), next ' || to_char(nx, 'DD/MM HH24:MI') || case when nt <> '' then ' · ' || nt else '' end;
  elsif p_do = 'done' then
    if length(nt) < 3 or nt !~ '[[:alnum:]\u0621-\u064A]' then raise exception 'Write what happened with the member'; end if;
    if coalesce(res, '') not in ('agreed', 'not_needed') then raise exception 'What did the member say?'; end if;
    if res = 'agreed' then rs := 'agreed'; elsif coalesce(rs, '') not in ('self', 'changed', 'no_delivery', 'price', 'bad_experience', 'next_month', 'no_messages', 'other') then raise exception 'Choose the reason'; end if;
    if rs = 'no_messages' then ok_offers := false; elsif p->>'offers' in ('yes', 'no') then ok_offers := p->>'offers' = 'yes'; elsif f.kind = 'stop' then raise exception 'May we send offers in the coming months? Choose yes or no'; end if;
    perform set_config('dlv.follow', '1', true);
    if res = 'agreed' then
      if c.removed_at is not null or c.stage = 'cancelled' or (c.stage = 'closed' and coalesce(c.decision, '') not in ('not_needed', 'agreed')) then raise exception 'Case #% is % – it cannot go back to Agreed', c.id, case when c.removed_at is not null then 'removed' else c.stage end; end if;
      if c.stage = 'not_needed' or (c.stage = 'closed' and c.decision = 'not_needed') then   -- delivered or running already: only the answer is kept
        if coalesce(c.cycle_start, c.cycle) + interval '1 month' <= cnow::date then raise exception 'The month of case #% is over – the member gets the next offer', c.id; end if;
        update dlv_case set stage = 'agreed', not_needed_reason = null, not_needed_note = null where id = c.id;
      end if;
    elsif c.removed_at is null and c.decision = 'not_needed' and c.stage in ('not_needed', 'closed') then
      update dlv_case set not_needed_reason = rs, not_needed_note = left(nt, 300) where id = c.id;
    end if;
    perform set_config('dlv.follow', '', true);
    if ok_offers is false and c.member ~ '^\d{4,12}$' then
      insert into dlv_optout (member, reason, channel, note, added_by_name) values (c.member, 'member_asked', 'call', left(nt, 500), nm) on conflict do nothing;
    elsif ok_offers then   -- only the line this "stop" made; one that was there before stays
      update dlv_optout set removed_at = now(), removed_by = auth.uid(), removed_by_name = nm, remove_note = left('Agreed on the follow-up call: ' || nt, 500) where id = f.optout_id and removed_at is null;
      stay := exists (select 1 from dlv_optout x where x.member = c.member and x.removed_at is null);   -- put there for another reason: a person takes it off
    end if;
    update dlv_offer_wa set step = '', step_at = null where case_id = c.id and step = 'reason';   -- the reason is known: what the member writes now is a new message
    if res = 'agreed' then update dlv_follow set lifted_at = now() where case_id = c.id and kind = 'stop' and lifted_at is null; end if;
    update dlv_follow set state = 'done', result = res, reason = rs, note = nt, offers = ok_offers and not stay, lifted_at = case when res = 'agreed' then now() else lifted_at end, done_at = now(), done_by = nm, next_call_at = null, last_attempt_at = now(), updated_at = now(),
      calls = calls || jsonb_build_array(jsonb_build_object('at', now(), 'by', nm, 'what', 'answered', 'note', nt)) where id = f.id returning * into f;
    txt := 'called – ' || case res when 'agreed' then 'the member agrees now' else 'not needed (' || replace(rs, '_', ' ') || ')' end || case when ok_offers is false then ', no offers any more' when stay then ', offers are fine for the member, but an older do-not-contact entry stays' when ok_offers then ', offers may go on' else '' end || ' · ' || nt;
  else raise exception 'unknown step %', p_do; end if;
  insert into dlv_event (case_id, actor, actor_name, changes) values (c.id, auth.uid(), nm, jsonb_build_object('follow_call', jsonb_build_array(null, left(txt, 600))));
  return f;
end $$;
revoke all on function public.dlv_follow_call(bigint, text, jsonb) from public, anon;
grant execute on function public.dlv_follow_call(bigint, text, jsonb) to authenticated;

-- by hand: from a WhatsApp ticket that was opened for such a reply, or for a case that said no before 32b
create or replace function public.dlv_follow_add(p_case bigint, p_kind text, p_text text, p_ticket text) returns bigint language plpgsql security definer set search_path = public as $$
declare c dlv_case; nm text; v bigint;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if p_kind not in ('no', 'stop') then raise exception 'unknown kind'; end if;
  if p_ticket is not null and p_ticket !~ '^CHR-\d{6}$' then raise exception 'Ticket number like CHR-000123'; end if;
  select name into nm from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is not null then raise exception 'The case is not there any more'; end if;
  if not dlv_follow_on(c.member) then raise exception 'Follow-up calls are not on for this member (Admin › Pharmacy portal › Member offers)'; end if;
  if p_kind = 'stop' then v := (dlv_follow_stop_do(c, nm, p_ticket)->>'follow')::bigint;
  else
    if c.stage in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'details_confirmed') then
      if dlv_follow_locked(c.id) then raise exception 'Case #% has an approval already – open the case first', c.id; end if;
      update dlv_case set stage = 'not_needed', not_needed_reason = 'not_this_month', not_needed_note = null where id = c.id;
    elsif c.stage <> 'not_needed' and not (c.stage = 'closed' and c.decision = 'not_needed') then raise exception 'Case #% is % – not a “not needed” case', c.id, c.stage; end if;
    v := dlv_follow_make(c.id, 'no', case when p_ticket is null then 'hand' else 'ticket' end, c.stage, p_ticket, nm);
  end if;
  perform dlv_follow_said(c.id, p_text, null);
  insert into dlv_event (case_id, actor, actor_name, changes) values (c.id, auth.uid(), nm, jsonb_build_object('follow_call', jsonb_build_array(null, 'a follow-up call was asked for' || coalesce(' from ticket ' || p_ticket, ''))));
  return v;
end $$;
revoke all on function public.dlv_follow_add(bigint, text, text, text) from public, anon;
grant execute on function public.dlv_follow_add(bigint, text, text, text) to authenticated;

create or replace function public.dlv_case_guard() returns trigger language plpgsql set search_path = public as $$
declare via_batch boolean := coalesce(current_setting('dlv.batch', true), '') = '1';
        via_remove boolean := coalesce(current_setting('dlv.remove', true), '') = '1';
        back_agreed boolean := false;   -- (32b) the follow-up call: the member wants it after all
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'prepared' then raise exception 'A new case starts as prepared'; end if;
    if new.pharmacy_id is not null or new.batch_id is not null then raise exception 'A new case has no pharmacy batch yet'; end if;
    if new.removed_at is not null then raise exception 'A new case is not removed'; end if;
    if new.source = 'trial' or new.member like 'TRIAL-%' then   -- (30c)
      if new.source is distinct from 'trial' or new.member not like 'TRIAL-%' or coalesce(current_setting('dlv.trial', true), '') <> '1' or current_user = 'authenticated' then raise exception 'A trial is made only in Admin › Pharmacy portal › Member offers'; end if;
      if not dlv_test_card(new.member) then raise exception 'A trial is only for the test card'; end if;
      if new.pref_pharmacy is not null or new.approval_path is not null then raise exception 'A trial has no pharmacy'; end if;
    end if;
    new.stage_at := now(); new.attempts := 0;
    return new;
  end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  new.created_at := old.created_at; new.created_by := old.created_by; new.cycle := old.cycle; new.member := old.member;
  if old.source = 'trial' or new.source = 'trial' then   -- (30c) before everything else, also before “Remove case”
    if old.source is distinct from new.source then raise exception 'A trial stays a trial, a case stays a case'; end if;
    if current_user = 'authenticated' then raise exception 'Case #% is a trial – it is worked only from Admin › Pharmacy portal › Member offers', old.id; end if;
    if new.pref_pharmacy is not null or new.pharmacy_id is not null or new.batch_id is not null or new.approval_path is not null
       or new.stage not in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed', 'cancelled') then
      raise exception 'Case #% is a trial – it never goes to a pharmacy', old.id;
    end if;
  end if;
  if via_remove then
    if new.stage is distinct from old.stage then new.stage_at := now(); end if;
    return new;
  end if;
  if new.removed_at is distinct from old.removed_at or new.removed_stage is distinct from old.removed_stage
     or new.removed_by is distinct from old.removed_by or new.removed_reason is distinct from old.removed_reason then
    raise exception 'Use “🗑 Remove case” / “Restore” (managers and admins)';
  end if;
  back_agreed := coalesce(current_setting('dlv.follow', true), '') = '1' and current_user <> 'authenticated' and old.stage = 'closed' and old.decision = 'not_needed' and new.stage = 'agreed' and new.provider is not distinct from old.provider;
  if not back_agreed and old.stage in ('closed', 'cancelled') and (new.stage is distinct from old.stage or new.provider is distinct from old.provider) then
    raise exception 'This case is % – it cannot change any more', old.stage;
  end if;
  if not via_batch and (new.pharmacy_id is distinct from old.pharmacy_id or new.batch_id is distinct from old.batch_id) then
    raise exception 'The pharmacy batch changes only with “📤 Send to pharmacy” / “↩ Take back”';
  end if;
  if not via_batch and old.stage = 'at_provider' and old.batch_id is not null and new.slot_date is distinct from old.slot_date then
    raise exception 'The case is in the pharmacy’s batch for %: “↩ Take back” first, then send it for the new day', to_char(old.slot_date, 'DD/MM');
  end if;
  if new.stage is distinct from old.stage then
    if not back_agreed and not exists (select 1 from dlv_moves where from_stage = old.stage and to_stage = new.stage) then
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
    || case when p_kind in ('map', 'address') then jsonb_strip_nulls(jsonb_build_object('person', case when p->>'person' = '1' then true end)) else '{}'::jsonb end into r from dlv_case k where k.id = p_case;
  update dlv_offer_wa set replied_at = now(), asked_at = case when p_kind = 'ask' and coalesce(p->>'quiet', '') <> '1' then now() else asked_at end, step = nxt, step_at = case when nxt = '' then null when nxt = t.step then step_at else now() end, last_msg = msg, last_out = r where case_id = p_case;
  insert into dlv_event (case_id, actor_name, changes) values (p_case, 'Member (WhatsApp)', jsonb_build_object('whatsapp', jsonb_build_array(null, case p_kind when 'yes' then 'the member chose 1 – deliver home' when 'work' then 'the member chose 2 – deliver to work' when 'no' then 'the member chose 3 – not needed' when 'address' then 'the member sent the address' || coalesce(' – and wrote about the time: ' || nullif(left(p->>'note', 100), ''), '') when 'window' then 'the member chose the time ' || left(p->>'window', 20) when 'map' then 'the member sent the place on the map – kept with the address'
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
revoke all on function public.dlv_wa_answer(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_wa_answer(bigint, text, jsonb) to service_role;

create or replace function public.dlv_need_rows(p_agent text, p_now timestamptz default now()) returns table (case_id bigint, agent text, member text, rank int, code text, ar text, en text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_now at time zone 'Africa/Cairo')::date as today),
  c as (select k.*, exists (select 1 from icare_pull p where p.case_id = k.id and not p.dry) and (   -- only a case that had a withdrawal is looked at in full
           exists (select 1 from icare_pull p where p.case_id = k.id and p.status = 'waiting' and not p.dry)
           or exists (select 1 from icare_pull_waiting(k.id) x where x.question is not null or (x.items is not null and x.days >= 1))) as appr from dlv_case k
         where k.source <> 'trial' and k.removed_at is null and k.stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and k.created_at > p_now - interval '90 days' and (p_agent is null or k.agent = p_agent)),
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
  union all   -- (32b) the follow-up calls: "no, thanks" and "stop" (a call without an answer comes back at its time)
  select k.id, k.agent, k.member, 8, 'followcall', case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'وافق بعد الإيقاف، اسأله عن الشهور الجاية' when f.kind = 'stop' then 'طلب إيقاف الرسايل، كلّمه' else 'مش محتاج التوصيل، كلّمه' end || case when f.attempts > 0 then ' (مرة تانية)' else '' end,
    case when f.lifted_at is not null and k.decision is distinct from 'not_needed' then 'Agreed after “stop” – ask about the coming months' when f.kind = 'stop' then 'Asked for no messages – call' else 'Said not needed – call' end || case when f.attempts > 0 then ' again' else '' end
    from dlv_follow f join dlv_case k on k.id = f.case_id
   where f.state <> 'done' and (f.lifted_at is null or k.stage in ('not_needed', 'closed', 'delivered', 'rated')) and (f.state = 'to_call' or f.next_call_at <= p_now) and k.source <> 'trial' and k.removed_at is null and (p_agent is null or k.agent = p_agent) and not exists (select 1 from n where n.id = k.id and n.rk is not null)
$$;
revoke all on function public.dlv_need_rows(text, timestamptz) from public, anon, authenticated;

create or replace function public.dlv_summary_text(p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with t as (select (p_now at time zone 'Africa/Cairo')::date as today),
  o as (select * from dlv_case where source <> 'trial' and removed_at is null and stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and created_at > p_now - interval '90 days'),
  ev as (select e.to_stage as st, count(distinct e.case_id) as n from dlv_event e, t where e.to_stage in ('delivered', 'agreed') and e.from_stage is distinct from e.to_stage and (e.at at time zone 'Africa/Cairo')::date = t.today - 1 and not exists (select 1 from dlv_case k where k.id = e.case_id and k.source = 'trial') group by 1),
  nd as (select * from dlv_need_rows(null, p_now)),
  c as (select (select count(*) from o) as open, (select count(*) from o where agent is null) as nobody, (select coalesce(sum(n), 0) from ev where st = 'delivered') as deliv, (select coalesce(sum(n), 0) from ev where st = 'agreed') as agreed,
          (select count(*) from wa_outbox w where w.status = 'failed' and w.ref like 'dlv%' and w.created_at > p_now - interval '24 hours' and not exists (select 1 from dlv_case k where k.source = 'trial' and k.id = substring(w.ref from '^dlv:(\d+):')::bigint)) as failed)
  select '📋 ملخص الصبح ' || to_char(t.today, 'DD/MM') || ' – Chronic delivery' || E'\nمفتوح: ' || c.open || ' · وافق امبارح: ' || c.agreed || ' · اتسلم امبارح: ' || c.deliv
    || coalesce(E'\n\nمحتاج متابعة:' || nullif(concat(
         (select E'\n• صنف ناقص أو توصيل فشل: ' || count(*) from nd where rank in (1, 2) having count(*) > 0), (select E'\n• موافقات محتاجة مراجعة: ' || count(*) from nd where rank = 3 having count(*) > 0),
         (select E'\n• عدّى ميعادها: ' || count(*) from nd where rank = 4 having count(*) > 0), (select E'\n• عند الصيدلية أكتر من يومين: ' || count(*) from nd where rank = 5 having count(*) > 0),
         (select E'\n• مكالمات متابعة (مش محتاج): ' || count(*) from nd where code = 'followcall' having count(*) > 0),   -- (32b)
         case when c.failed > 0 then E'\n• رسايل ما وصلتش (24 ساعة): ' || c.failed end, case when c.nobody > 0 then E'\n• حالات من غير موظف: ' || c.nobody end), ''), E'\n\nمفيش مشاكل مفتوحة.')
    || coalesce(E'\n\nالموظفين:' || (select string_agg(E'\n• ' || a.agent || ' – مفتوح ' || a.n || '، محتاج خطوة ' || a.k, '' order by a.k desc, a.agent) from (select o.agent, count(*) as n, (select count(*) from nd where nd.agent = o.agent) as k from o where o.agent is not null group by o.agent order by 3 desc, 1 limit 15) a), '')
    || coalesce(incident_day_line(p_now), '')   -- (30a) yesterday's system problems
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need'
  from t, c
$$;
revoke all on function public.dlv_summary_text(timestamptz) from public, anon, authenticated;

create or replace function public.incident_retry(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; o incident; w wa_outbox; c dlv_case; st text; er text;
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
  update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by ' || coalesce(me, '?') || ': ' || left(coalesce(w.error, ''), 150) where id = w.id returning status, error into st, er;
  if st is distinct from 'queued' and er ~ 'asked for no more messages' then raise exception 'Not sent: the member asked for no more messages – close this problem'; end if;   -- (32b)
  if st is distinct from 'queued' then raise exception 'Not sent: the member got a newer offer of this month already – close this problem'; end if;
  update incident set closed_at = now(), closed_by = coalesce(me, 'a manager'), how = 'Sent again', taken_by = coalesce(taken_by, me) where id = p_id;
  update dlv_notice set seen_at = now(), seen_by = me where kind = 'incident' and seen_at is null and once_key like 'inc:' || p_id || ':%';
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.incident_retry(bigint) from public, anon;
grant execute on function public.incident_retry(bigint) to authenticated;

commit;
