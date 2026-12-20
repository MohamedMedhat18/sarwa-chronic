-- 20 Dec 2026: how fresh the GlobeMed chronic data is in the helpdesk (shown in the app).
-- The Chronic PC's sync writes, after every run: the newest month's file, when it was saved, how many lines went up,
-- how many still wait for the night, and a sample check (lines of the file compared with the helpdesk).
-- Undo: alter table public.chronic_member_state drop column file;
alter table public.chronic_member_state add column if not exists file jsonb not null default '{}'::jsonb;
-- { name, saved_at, at, kind: day|full, uploaded, waiting, check_n, check_bad }
