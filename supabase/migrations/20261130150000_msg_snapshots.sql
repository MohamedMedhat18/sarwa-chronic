-- 30 Nov 2026: a snapshot (PNG) of every email as Outlook shows it, made once in the background by a signed-in app and kept
-- with the ticket (the file itself is in the ticket's storage folder). One row per email (the event id of the message).
create table if not exists public.msg_snap (
  msg text primary key, ticket text not null,
  state text not null default 'making' check (state in ('making', 'done', 'failed')),
  path text, w int, h int, size bigint, error text, tries int not null default 1,
  by text not null default '', at timestamptz not null default now()
);
create index if not exists msg_snap_ticket on public.msg_snap (ticket);
create index if not exists msg_snap_state on public.msg_snap (state, at);
alter table public.msg_snap enable row level security;
drop policy if exists "members read msg_snap" on public.msg_snap;
create policy "members read msg_snap" on public.msg_snap for select to authenticated using (is_member());
drop policy if exists "members claim msg_snap" on public.msg_snap;
create policy "members claim msg_snap" on public.msg_snap for insert to authenticated with check (is_member() and ticket ~ '^CHR-\d{6}$');
drop policy if exists "members write msg_snap" on public.msg_snap;
create policy "members write msg_snap" on public.msg_snap for update to authenticated using (is_member()) with check (is_member());
