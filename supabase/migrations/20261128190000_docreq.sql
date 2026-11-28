-- Requests without a card number or medical documents (28 Nov 2026): look for related emails before asking the client.
-- Small indexes so the background check stays fast (only the last 72 hours are searched).
create index if not exists events_type_ts on public.events (type, ts);
create index if not exists events_msgin_from on public.events (lower(d->>'fromEmail'), ts) where type = 'msg.in';
create index if not exists events_create_from on public.events (lower(d->'requester'->>'email'), ts) where type = 'ticket.create';
create index if not exists events_docreq_cand on public.events (ts) where type = 'ticket.create' and (d->'intake'->>'empty') = 'true';

-- tickets related to a sender since p_from: same address (any email in a ticket, or the ticket's requester), same sender name,
-- same company domain (not for free mail), or the same mobile (Portal / Info Desk). Read only; called by the server only.
create or replace function public.docreq_related(p_addr text, p_dom text, p_name text, p_from timestamptz, p_mobile text default '')
returns table (t text, why text) language sql stable security definer set search_path = public as $$
  select distinct e.t, 'address' from events e where e.type = 'msg.in' and lower(e.d->>'fromEmail') = p_addr and e.ts >= p_from and e.t is not null
  union
  select distinct e.t, 'address' from events e where e.type = 'ticket.create' and lower(e.d->'requester'->>'email') = p_addr and e.ts >= p_from
  union
  select distinct e.t, 'name' from events e where p_name <> '' and e.type = 'msg.in' and e.ts >= p_from and e.t is not null
    and lower(regexp_replace(regexp_replace(trim(coalesce(e.d->>'fromName', '')), '["'']', '', 'g'), '\s+', ' ', 'g')) = p_name
  union
  select distinct e.t, 'domain' from events e where p_dom <> '' and e.type = 'msg.in' and e.ts >= p_from and e.t is not null
    and lower(e.d->>'fromEmail') like '%@' || p_dom
  union
  select distinct e.t, 'mobile' from events e where p_mobile <> '' and e.type = 'ticket.create' and e.ts >= p_from and e.d->>'mobile' = p_mobile
$$;
revoke all on function public.docreq_related(text, text, text, timestamptz, text) from public, anon, authenticated;

-- "someone is writing a reply in this ticket": the app marks it every 30 s while the reply box has text; the automatic
-- request waits while a mark is younger than 5 minutes
create table if not exists public.ticket_typing (ticket text primary key, who text not null default '', at timestamptz not null default now());
alter table public.ticket_typing enable row level security;
drop policy if exists "members read ticket_typing" on public.ticket_typing;
create policy "members read ticket_typing" on public.ticket_typing for select to authenticated using (is_member());
drop policy if exists "members mark ticket_typing" on public.ticket_typing;
create policy "members mark ticket_typing" on public.ticket_typing for insert to authenticated with check (is_member() and ticket ~ '^CHR-\d{6}$');
drop policy if exists "members update ticket_typing" on public.ticket_typing;
create policy "members update ticket_typing" on public.ticket_typing for update to authenticated using (is_member()) with check (is_member() and ticket ~ '^CHR-\d{6}$');
