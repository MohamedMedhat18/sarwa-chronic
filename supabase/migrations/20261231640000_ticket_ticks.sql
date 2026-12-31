-- (31e, 31 Dec 2026) delivered / read of the WhatsApp replies sent from a ticket (kind 'ticket'). Additive: three empty columns, one index,
-- two functions. The offers' ticks (dlv_offer_receipt, dlv_offer_unread) are not touched. No text and no number is read or returned.
-- Undo: first the portal function of before 31e, then: drop function wa_ticket_receipt(jsonb); drop function wa_ticket_unread();
--   drop index wa_outbox_ticket_tail; (the three columns can stay)
alter table public.wa_outbox add column if not exists delivered_at timestamptz, add column if not exists read_at timestamptz, add column if not exists looked_at timestamptz;   -- looked_at: when the PC was last asked to look this one up
create index if not exists wa_outbox_ticket_tail on public.wa_outbox (public.wa_msg_tail(wa_msg_id)) where kind = 'ticket' and wa_msg_id is not null;

-- p_list: [{id, ack, at, seen}] of the Chronic PC (seen = looked up later, so "at" is not the real time). known = the ids that are a ticket's
-- message and are kept. Each step (delivered, read) is kept once, together with its event on the ticket: both or none, and then the PC says it again
create or replace function public.wa_ticket_receipt(p_list jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare x record; w record; ts timestamptz; evt timestamptz; known jsonb := '[]'::jsonb;
begin
  for x in select e->>'id' as id, least((e->>'ack')::int, 3) as ack, e->>'at' as said, coalesce((e->>'seen') = 'true', false) as seen from jsonb_array_elements(coalesce(p_list, '[]'::jsonb)) with ordinality q(e, n) where e->>'ack' ~ '^[1-4]$' order by n limit 200 loop
    if wa_msg_tail(x.id) is null then continue; end if;
    select o.id, o.ref, o.ticket, o.sent_at, o.delivered_at, o.read_at into w from wa_outbox o where o.kind = 'ticket' and o.wa_msg_id is not null and wa_msg_tail(o.wa_msg_id) = wa_msg_tail(x.id) order by o.id desc limit 1 for update;
    if not found then continue; end if;
    if x.ack < 2 or w.read_at is not null or (x.ack = 2 and w.delivered_at is not null) then known := known || to_jsonb(x.id); continue; end if;
    begin ts := x.said::timestamptz; exception when others then ts := now(); end;
    ts := least(now(), greatest(coalesce(ts, now()), coalesce(w.sent_at, now())));
    begin
      update wa_outbox o set delivered_at = coalesce(o.delivered_at, ts), read_at = case when x.ack = 3 then ts else o.read_at end where o.id = w.id;
      if w.ref is not null and w.ticket is not null then evt := clock_timestamp();
        insert into events (id, ts, actor, pc, type, t, d) values (to_char(evt at time zone 'UTC', 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text), 1, 6), date_trunc('milliseconds', evt), 'Team WhatsApp', 'portal-sync', 'msg.sms.ack', w.ticket,
          jsonb_build_object('ref', w.ref, 'ack', x.ack, 'at', to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) || case when x.seen then '{"late": true}'::jsonb else '{}'::jsonb end);
      end if;
      known := known || to_jsonb(x.id);
    exception when others then raise warning 'wa_ticket_receipt %: %', w.id, sqlerrm; end;
  end loop;
  return jsonb_build_object('known', known);
end $$;
revoke all on function public.wa_ticket_receipt(jsonb) from public, anon, authenticated;
grant execute on function public.wa_ticket_receipt(jsonb) to service_role;

-- the replies of the last 2 days without "read": the PC looks their ticks up again after a start and every half hour (it may have been off when they were read).
-- 30 each time, those not asked for the longest first: a member without read receipts does not keep the others out
create or replace function public.wa_ticket_unread() returns jsonb language sql volatile security definer set search_path = public as $$
  with n as (select w.id from wa_outbox w where w.kind = 'ticket' and w.status = 'sent' and w.read_at is null and coalesce(w.wa_msg_id, '') <> '' and w.sent_at > now() - interval '2 days' order by w.looked_at nulls first, w.sent_at desc limit 30),
    u as (update wa_outbox o set looked_at = now() from n where o.id = n.id returning o.wa_msg_id as m)
  select coalesce(jsonb_agg(u.m), '[]'::jsonb) from u
$$;
revoke all on function public.wa_ticket_unread() from public, anon, authenticated;
grant execute on function public.wa_ticket_unread() to service_role;
