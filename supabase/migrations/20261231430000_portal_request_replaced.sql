-- 27 Dec 2026: a Pending that waits for the client closes the portal request; the papers come in a NEW request that joins the same ticket.
-- Until now a ticket could have one portal request only (unique ticket). The rule stays for the request that is being answered: an earlier request that
-- was closed for papers keeps its row and names the request that came after it (replaced_by), and only rows without that are unique per ticket.
-- One new empty column, one index instead of one constraint. No row is changed or deleted. Used only when the switch in Settings > Portal is on.
-- Undo (only while no row has replaced_by): drop index public.portal_links_ticket_live, public.portal_links_ticket_all;
--   alter table public.portal_links add constraint portal_links_ticket_key unique (ticket); alter table public.portal_links drop column replaced_by;
begin;
set local lock_timeout = '5s';
alter table public.portal_links add column if not exists replaced_by text;
create unique index if not exists portal_links_ticket_live on public.portal_links (ticket) where replaced_by is null;
create index if not exists portal_links_ticket_all on public.portal_links (ticket);
alter table public.portal_links drop constraint if exists portal_links_ticket_key;
commit;
