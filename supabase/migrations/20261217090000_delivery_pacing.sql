-- Chronic Delivery v3, A-3 (16 Dec 2026): member offers at a safe pace, two reminders, then "No reply".
-- The portal function now hands the Chronic PC member offers / reminders only inside the sending hours, under a daily limit and
-- with a random pause between two (Admin › Pharmacy portal › Member offers); every other WhatsApp message goes first.
-- Here: when the offer and each reminder were really sent (the 24 h / 48 h / 72 h are counted from those times), and one server
-- function that writes them – and, after two reminders without an answer, moves the case "offered" → "no_reply" for the team to call.
-- Undo: drop function public.dlv_offer_mark(bigint, text, text); drop index public.dlv_case_offer_wait;
--   alter table public.dlv_case drop column offer_sent_at, drop column reminders, drop column reminded_at;

alter table public.dlv_case add column if not exists offer_sent_at timestamptz;              -- the WhatsApp offer reached WhatsApp
alter table public.dlv_case add column if not exists reminders     smallint not null default 0; -- reminders sent (or given up) since that offer
alter table public.dlv_case add column if not exists reminded_at   timestamptz;

-- the cases still waiting for the member's answer (read by the reminders every 10 minutes)
create index if not exists dlv_case_offer_wait on public.dlv_case (offer_sent_at) where stage = 'offered' and answer_at is null;

-- p_kind: 'offer' = the offer was sent (the reminders start again from 0) · 'remind' = a reminder was sent, or given up after it
-- failed · 'no_reply' = no answer after the reminders: "offered" → "no_reply" (counts one attempt; the case shows in "To contact").
-- The case history names "WhatsApp (team number)" or "Reminders (no answer)". Server only.
create or replace function public.dlv_offer_mark(p_case bigint, p_kind text, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_kind = 'offer' then
    perform set_config('dlv.actor', 'WhatsApp (team number)', true);
    update dlv_case set offer_sent_at = now(), reminders = 0, reminded_at = null, offer_status = left(p_status, 200) where id = p_case;
  elsif p_kind = 'remind' then
    perform set_config('dlv.actor', 'WhatsApp (team number)', true);
    update dlv_case set reminders = least(reminders + 1, 9), reminded_at = now(), offer_status = left(p_status, 200) where id = p_case;
  elsif p_kind = 'no_reply' then
    perform set_config('dlv.actor', 'Reminders (no answer)', true);
    update dlv_case set stage = 'no_reply', offer_status = left(p_status, 200) where id = p_case and stage = 'offered' and answer_at is null;
  else
    raise exception 'unknown kind %', p_kind;
  end if;
  perform set_config('dlv.actor', '', true);
end $$;
revoke all on function public.dlv_offer_mark(bigint, text, text) from public, anon, authenticated;
grant execute on function public.dlv_offer_mark(bigint, text, text) to service_role;
