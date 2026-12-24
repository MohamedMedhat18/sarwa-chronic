-- 22x (24 Dec 2026): a member's WhatsApp message to the team number becomes a ticket.
--  1. wa_inbox: one row per WhatsApp message the Chronic PC handed over (msg id = primary key, so a message read twice – a retry,
--     the catch-up after a restart – never makes a second ticket line). The text itself is only in the ticket.
--  2. wa_thread: the member's number → the ticket of the conversation (a new ticket after Admin's "reuse days").
--     Both hold mobiles: no policy, so only the server (portal function) reads them – the pages never see a full number.
--  3. dlv_case_wa: "💬 the member wrote" on the delivery case (ticket, last message, count, a problem word) – no mobile in it,
--     read by the team's pages. Kept apart from dlv_case so its triggers (log, guard, messages) are not touched.
-- Nothing here sends anything.
-- Undo: drop table public.dlv_case_wa, public.wa_thread, public.wa_inbox;
create table if not exists public.wa_inbox (
  msg_id      text primary key,
  at          timestamptz not null default now(),     -- when the member sent it
  received_at timestamptz not null default now(),
  phone       text,
  member      text,
  case_id     bigint,
  ticket      text,
  kind        text,                                    -- text | picture | voice note | file | …
  chars       int,
  media       text,
  problem     boolean not null default false
);
create index if not exists wa_inbox_received on public.wa_inbox (received_at);
alter table public.wa_inbox enable row level security;

create table if not exists public.wa_thread (
  phone      text primary key,                         -- 01xxxxxxxxx (or chat:<id> when WhatsApp hides the number)
  ticket     text not null,
  member     text,
  last_at    timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists wa_thread_ticket on public.wa_thread (ticket);
alter table public.wa_thread enable row level security;

create table if not exists public.dlv_case_wa (
  case_id    bigint primary key references public.dlv_case (id) on delete cascade,
  ticket     text not null,
  last_in_at timestamptz not null,
  n          int not null default 1,
  problem    boolean not null default false
);
alter table public.dlv_case_wa enable row level security;
drop policy if exists dlv_case_wa_read on public.dlv_case_wa;
create policy dlv_case_wa_read on public.dlv_case_wa for select to authenticated using (true);
grant select on public.dlv_case_wa to authenticated;
