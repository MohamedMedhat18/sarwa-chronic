-- Chronic Delivery v2, step 2 (15 Dec 2026): the offer to the member and the member's own page (m.html).
-- A Supervisor / Senior / Admin presses "Send offers": the portal function makes a one-time link per case (only its SHA-256 is
-- stored here), moves the case to "offered" and queues ONE WhatsApp message (the Sarwa Life card + the branded PDF made on the
-- Chronic PC) – only while Admin › Delivery offers is on, and to the WhatsApp test numbers only while "test numbers only" is on.
-- The member opens the link and chooses: the items, delivery (day, time window, place, address / map pin, receiver) or "I collect
-- it myself" (with the reason). The answer is written by dlv_member_answer through the same checks as an agent's change
-- (allowed moves, required details) and the case history shows "Member (page)". A member can change the answer until the case
-- goes to the pharmacy. Nothing is written to i-CARE.

create table if not exists public.dlv_link (
  id              bigserial primary key,
  case_id         bigint not null references public.dlv_case(id),
  token_hash      text not null unique,             -- SHA-256 of the link token (the token itself is never stored)
  created_at      timestamptz not null default now(),
  created_by_name text,
  expires_at      timestamptz not null,
  first_open_at   timestamptz,
  last_open_at    timestamptz,
  opens           int not null default 0,
  answers         int not null default 0,
  answered_at     timestamptz,
  revoked_at      timestamptz
);
create unique index if not exists dlv_link_one_live on public.dlv_link (case_id) where revoked_at is null;
alter table public.dlv_link enable row level security;
drop policy if exists "members read dlv_link" on public.dlv_link;
create policy "members read dlv_link" on public.dlv_link for select to authenticated using (public.is_member());
revoke all on public.dlv_link from anon;
-- no insert / update / delete policy: only the server functions write links

alter table public.dlv_case add column if not exists chosen        jsonb not null default '[]'::jsonb;   -- the item numbers the member chose
alter table public.dlv_case add column if not exists answer_via    text;                                  -- page | agent
alter table public.dlv_case add column if not exists answer_at     timestamptz;
alter table public.dlv_case add column if not exists delivery_code text;                                  -- 4 digits, given to the courier
alter table public.dlv_case add column if not exists alt_phone     text;
alter table public.dlv_case add column if not exists offer_at      timestamptz;
alter table public.dlv_case add column if not exists offer_status  text;                                  -- queued | sent | failed: … | link only
-- a member may choose "other" as the place (not only home / work)
alter table public.dlv_case drop constraint if exists dlv_case_destination_check;
alter table public.dlv_case add constraint dlv_case_destination_check check (destination in ('home', 'work', 'other'));

-- one waiting WhatsApp message per delivery case (a second "Send" while one waits is refused)
create unique index if not exists wa_outbox_dlv_open on public.wa_outbox (ref) where status in ('queued', 'sending') and ref like 'dlv:%';
-- the data of the branded PDF (the Chronic PC makes the PDF from it when it sends)
alter table public.wa_outbox add column if not exists doc jsonb;

-- the case history already names dlv.actor when no one is signed in (dlv_case_log, 14 Dec): "Member (page)", the agent who sent the
-- offer, or "WhatsApp (team number)" below. Each function clears it again at its end.

-- a new link for a case (the old one stops working); "prepared" → "offered". Server only.
create or replace function public.dlv_offer_open(p_case bigint, p_hash text, p_until timestamptz, p_actor text, p_status text) returns text
language plpgsql security definer set search_path = public as $$
declare st text;
begin
  perform set_config('dlv.actor', coalesce(nullif(p_actor, ''), 'server'), true);
  select stage into st from dlv_case where id = p_case for update;
  if st is null then raise exception 'case not found'; end if;
  if st not in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed') then raise exception 'The case is already with the pharmacy (%)', st; end if;
  update dlv_link set revoked_at = now() where case_id = p_case and revoked_at is null;
  insert into dlv_link (case_id, token_hash, expires_at, created_by_name) values (p_case, p_hash, p_until, p_actor);
  update dlv_case set stage = case when stage = 'prepared' then 'offered' else stage end, offer_at = now(), offer_status = p_status where id = p_case;
  perform set_config('dlv.actor', '', true);
  return (select stage from dlv_case where id = p_case);
end $$;

-- the member's answer from the page (the server checked the link and the values first). Server only.
create or replace function public.dlv_member_answer(p_case bigint, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; code text;
begin
  perform set_config('dlv.actor', 'Member (page)', true);
  select * into c from dlv_case where id = p_case for update;
  if not found then raise exception 'case not found'; end if;
  if c.stage not in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed') then raise exception 'locked'; end if;
  if p->>'choice' = 'self' then
    update dlv_case set stage = 'not_needed', not_needed_reason = p->>'reason', not_needed_note = nullif(p->>'note', ''), chosen = '[]'::jsonb,
      answer_via = 'page', answer_at = now() where id = p_case;
  elsif p->>'choice' = 'delivery' then
    if c.stage not in ('agreed', 'details_confirmed') then update dlv_case set stage = 'agreed' where id = p_case; end if;
    code := coalesce(c.delivery_code, lpad(floor(random() * 10000)::int::text, 4, '0'));
    update dlv_case set destination = p->>'destination', address = nullif(p->>'address', ''), map_link = nullif(p->>'map_link', ''), area = nullif(p->>'area', ''),
      slot_date = (p->>'slot_date')::date, slot_window = p->>'slot_window', receiver = nullif(p->>'receiver', ''), receiver_phone = nullif(p->>'receiver_phone', ''),
      alt_phone = nullif(p->>'alt_phone', ''), chosen = coalesce(p->'items', '[]'::jsonb), delivery_code = code, answer_via = 'page', answer_at = now(),
      stage = 'details_confirmed' where id = p_case;
  else raise exception 'bad choice';
  end if;
  perform set_config('dlv.actor', '', true);
  return (select jsonb_build_object('stage', stage, 'code', delivery_code) from dlv_case where id = p_case);
end $$;
revoke all on function public.dlv_offer_open(bigint, text, timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.dlv_member_answer(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.dlv_offer_open(bigint, text, timestamptz, text, text) to service_role;
grant execute on function public.dlv_member_answer(bigint, jsonb) to service_role;

-- what happened to the WhatsApp offer (queued / sent / failed: …), written by the portal function; the history says "WhatsApp (team number)"
create or replace function public.dlv_offer_status(p_case bigint, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform set_config('dlv.actor', 'WhatsApp (team number)', true);
  update dlv_case set offer_status = left(p_status, 200) where id = p_case and offer_status is distinct from left(p_status, 200);
  perform set_config('dlv.actor', '', true);
end $$;
revoke all on function public.dlv_offer_status(bigint, text) from public, anon, authenticated;
grant execute on function public.dlv_offer_status(bigint, text) to service_role;
