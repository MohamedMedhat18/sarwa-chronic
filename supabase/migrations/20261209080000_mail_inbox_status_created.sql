-- 9 Dec 2026: lighter database load.
-- Every open helpdesk tab asks every 2 minutes for the emails of the last two days by status and *creation* time
-- (the "not turned into tickets" warning). The only index was (status, received_at), so each ask read the whole status range:
-- about 25 000 asks, 132 ms each, the 4th-heaviest query. This index answers it directly.
-- Adds an index only: no data is changed. The table is small, so building it takes a moment.
create index if not exists mail_inbox_status_created on public.mail_inbox (status, created_at);
