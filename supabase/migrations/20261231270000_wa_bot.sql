-- 22y (24 Dec 2026): the WhatsApp bot's place in the member's conversation (wa_thread is server-only: RLS on, no policy)
--   bot_step   '' / 'menu' (menu sent, waiting for 1–4) / 'ask_item' / 'ask_card' / 'done'
--   menu_at    the last menu or card question (one per 12 h)
--   card_tries how many times an unknown number was asked for the card number
-- Undo: alter table public.wa_thread drop column bot_step, drop column menu_at, drop column card_tries, drop column bot_at;
alter table public.wa_thread add column if not exists bot_step text;
alter table public.wa_thread add column if not exists menu_at timestamptz;
alter table public.wa_thread add column if not exists card_tries int not null default 0;
alter table public.wa_thread add column if not exists bot_at timestamptz;
