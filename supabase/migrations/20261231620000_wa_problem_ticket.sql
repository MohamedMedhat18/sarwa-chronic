-- 31c (31 Dec 2026): a member's WhatsApp about a problem reaches the team at once, also without a delivery case.
-- Until now the bell and the agent's WhatsApp came only when the message belonged to a delivery case, once a day per case.
--  1. dlv_notice.ticket: the ticket a notice is about (empty on every earlier notice), so the bell opens it.
--  2. wa_inbox_problem: a case as before (same texts, same key) + the ticket; no case → one notice for the ticket (the page shows it
--     to the ticket's agent, or to everybody while it has none) and a WhatsApp to the ticket's agent, without member details.
--     Told once a day; again the same day only after the team answered on WhatsApp and the member wrote about a problem again.
-- Nothing goes to a member. Undo: run the function of 20261231440000 again; the column can stay.
alter table public.dlv_notice add column if not exists ticket text;

create or replace function public.wa_inbox_problem() returns trigger language plpgsql security definer set search_path = public as $$
declare c dlv_case; d text := to_char(now() at time zone 'Africa/Cairo', 'YYYYMMDD'); k text; r bigint; ag text; mob text; cfg jsonb; wa jsonb; got_n int;
begin
  if not coalesce(new.problem, false) or (new.case_id is null and new.ticket is null) then return null; end if;
  if new.ticket is not null then
    select max(w.id) into r from wa_outbox w where w.ticket = new.ticket and w.purpose = 'wa_reply' and w.status = 'sent' and w.created_at >= (date_trunc('day', now() at time zone 'Africa/Cairo') at time zone 'Africa/Cairo');
  end if;
  k := d || coalesce(':r' || r, '');
  if new.case_id is not null then select * into c from dlv_case where id = new.case_id; end if;
  if c.id is not null and c.removed_at is null and dlv_digest_on(c.member) then
    if dlv_notify('team', c.id, null, 'complaint', 'bad', '💬 The member wrote about a problem', 'Answer on ticket ' || coalesce(new.ticket, '?'), 'complaint:' || c.id || ':' || k) then
      update dlv_notice set ticket = new.ticket where once_key = 'complaint:' || c.id || ':' || k;
      perform dlv_agent_send(c, '💬 The member wrote about a problem – answer on ticket ' || coalesce(new.ticket, '?'), 'dlv:' || c.id || ':complaint:' || k, null);
    end if;
    return null;
  end if;
  if new.ticket is null then return null; end if;
  -- no agent on the notice: the page looks at who has the ticket now
  insert into dlv_notice (audience, kind, level, title, body, once_key, ticket)
  values ('team', 'complaint', 'bad', '💬 A member wrote about a problem', 'Answer on ticket ' || new.ticket, 'complaint:' || new.ticket || ':' || k, new.ticket) on conflict (once_key) do nothing;
  get diagnostics got_n = row_count;
  if got_n = 0 or dlv_test_card(new.member) or (c.id is not null and c.removed_at is null) then return null; end if;
  select e.d->>'agent' into ag from events e where e.t = new.ticket and e.type in ('ticket.create', 'update') and e.d ? 'agent' order by e.ts desc, e.seq desc limit 1;
  if coalesce(ag, '') = '' then return null; end if;
  select e.d->'value' into cfg from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1;
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((cfg->>'on')::boolean, true) is not true or coalesce((wa->>'on')::boolean, false) is not true then return null; end if;
  select a.mobile into mob from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = ag and p.active and a.on_wa limit 1;
  if mob is null then return null; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
  values ('team', 'dlv_agent_now', 'wat:' || new.ticket || ':complaint:' || k, '20' || substr(mob, 2) || '@c.us', 'agent ' || ag,
    '💬 Sarwa Life · WhatsApp' || E'\nA member wrote about a problem – answer on ticket ' || new.ticket || E'\nOpen: https://mohamedmedhat18.github.io/sarwa-chronic/#/t/' || new.ticket,
    jsonb_build_object('agent', ag, 'what', 'complaint'), 'WhatsApp (member problem)', true) on conflict do nothing;
  return null;
exception when others then raise warning 'problem notice not made: %', sqlerrm; return null;   -- never blocks the member's message
end $$;
