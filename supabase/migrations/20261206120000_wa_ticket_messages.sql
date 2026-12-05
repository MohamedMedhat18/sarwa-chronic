-- 6 Dec 2026 – every WhatsApp message of the ticketing system goes out from the same team number (the linked device on the Chronic PC)
--   wa_outbox  kind 'ticket': a WhatsApp message an agent sends to the member of a ticket (ticket › 💬 WhatsApp › Send). It is
--              queued by the server, sent by the Chronic PC from the team number, and its result is written back into the ticket.
--              ticket = the ticket number, ref = the id of the ticket's message event (one message per event – no double send).
-- Additive only: nothing existing changes.
alter table public.wa_outbox drop constraint if exists wa_outbox_kind_check;
alter table public.wa_outbox add constraint wa_outbox_kind_check check (kind in ('psp', 'test', 'member', 'ticket'));
alter table public.wa_outbox add column if not exists ticket text;
alter table public.wa_outbox add column if not exists ref    text;
create unique index if not exists wa_outbox_ref on public.wa_outbox (ref) where ref is not null;
create index if not exists wa_outbox_ticket on public.wa_outbox (ticket) where ticket is not null;
