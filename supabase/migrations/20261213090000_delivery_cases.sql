-- Chronic Delivery, phase 1 (12 Dec 2026): one Monthly Case per member (and provider) per month.
-- The case moves through fixed stages; only the moves in dlv_moves are allowed (checked here, not only on the screen),
-- the required details of a stage are checked too, and every change is written to dlv_event with the person and the
-- time (the case timeline and every report – how long the provider took, delivered on time – come from it).
-- No delete: a case is cancelled (with a reason) or closed. Nothing here sends anything to a member or a provider.

create table if not exists public.dlv_case (
  id               bigserial primary key,
  created_at       timestamptz not null default now(),
  created_by       uuid default auth.uid(),
  updated_at       timestamptz not null default now(),
  updated_by       uuid default auth.uid(),
  cycle            date not null check (extract(day from cycle) = 1),   -- the month of the delivery (1st of the month)
  member           text not null,                                      -- Individual NBR (card)
  member_name      text,
  holder           text,
  mobile           text,
  provider         text not null default '',
  plan_ids         bigint[] not null default '{}',                     -- the PSP plans delivered in this case
  items            jsonb not null default '[]'::jsonb,                 -- [{ plan_id, medicine, qty, qty_type, due }] as prepared
  renewals         jsonb not null default '[]'::jsonb,                 -- [{ kind: approval|rx|labs|consult, medicine, by, done }]
  stage            text not null default 'prepared',
  stage_at         timestamptz not null default now(),
  agent            text,                                               -- the person working the case (name)
  decision         text check (decision in ('agreed', 'not_needed')),
  not_needed_reason text,
  not_needed_note  text,
  attempts         int not null default 0 check (attempts >= 0),       -- calls / messages without an answer
  last_attempt_at  timestamptz,
  next_call_at     timestamptz,
  destination      text check (destination in ('home', 'work')),
  address          text,
  map_link         text,
  area             text,
  slot_date        date,
  slot_window      text,                                               -- e.g. 10:00–14:00
  receiver         text,
  receiver_phone   text,
  missing          jsonb not null default '[]'::jsonb,                 -- [{ medicine, alternatives, choice, medical_ok_by }]
  fail_reason      text,
  cancel_reason    text,
  rating           int check (rating between 1 and 5),
  rating_note      text,
  ticket           text,                                               -- a linked ticket (CHR-…)
  note             text,
  constraint dlv_case_stage check (stage in ('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed',
    'at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivered', 'delivery_failed',
    'rated', 'closed', 'cancelled'))
);
create unique index if not exists dlv_case_one on public.dlv_case (cycle, member, lower(provider));
create index if not exists dlv_case_cycle on public.dlv_case (cycle, stage);

-- the allowed moves (from → to); anything else is refused
create table if not exists public.dlv_moves (
  from_stage text not null,
  to_stage   text not null,
  primary key (from_stage, to_stage)
);
insert into public.dlv_moves (from_stage, to_stage) values
  ('prepared', 'offered'), ('prepared', 'agreed'), ('prepared', 'not_needed'), ('prepared', 'no_reply'), ('prepared', 'cancelled'),
  ('offered', 'agreed'), ('offered', 'not_needed'), ('offered', 'no_reply'), ('offered', 'cancelled'),
  ('no_reply', 'agreed'), ('no_reply', 'not_needed'), ('no_reply', 'call_list'), ('no_reply', 'cancelled'),
  ('call_list', 'agreed'), ('call_list', 'not_needed'), ('call_list', 'cancelled'),
  ('agreed', 'details_confirmed'), ('agreed', 'not_needed'), ('agreed', 'cancelled'),
  ('not_needed', 'agreed'), ('not_needed', 'closed'),
  ('details_confirmed', 'at_provider'), ('details_confirmed', 'not_needed'), ('details_confirmed', 'cancelled'),
  ('at_provider', 'received'), ('at_provider', 'cancelled'),
  ('received', 'preparing'), ('received', 'item_missing'), ('received', 'ready'), ('received', 'cancelled'),
  ('preparing', 'ready'), ('preparing', 'item_missing'), ('preparing', 'cancelled'),
  ('item_missing', 'preparing'), ('item_missing', 'ready'), ('item_missing', 'cancelled'),
  ('ready', 'dispensed'), ('ready', 'cancelled'),
  ('dispensed', 'out_for_delivery'), ('dispensed', 'delivered'),
  ('out_for_delivery', 'delivered'), ('out_for_delivery', 'delivery_failed'),
  ('delivery_failed', 'details_confirmed'), ('delivery_failed', 'out_for_delivery'), ('delivery_failed', 'cancelled'),
  ('delivered', 'rated'), ('delivered', 'closed'),
  ('rated', 'closed')
on conflict do nothing;

-- the history: one row per change (stage moves and changed details, old → new)
create table if not exists public.dlv_event (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  case_id    bigint not null references public.dlv_case(id),
  actor      uuid,
  actor_name text,
  from_stage text,
  to_stage   text,
  changes    jsonb
);
create index if not exists dlv_event_case on public.dlv_event (case_id, at);
create index if not exists dlv_event_stage on public.dlv_event (to_stage, at) where to_stage is not null;

-- before a change: only allowed moves, the details a stage needs, the stage time, who changed it
create or replace function public.dlv_case_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'prepared' then raise exception 'A new case starts as prepared'; end if;
    new.stage_at := now(); new.attempts := 0;
    return new;
  end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  new.created_at := old.created_at; new.created_by := old.created_by; new.cycle := old.cycle; new.member := old.member;
  if old.stage in ('closed', 'cancelled') and (new.stage is distinct from old.stage or new.provider is distinct from old.provider) then
    raise exception 'This case is % – it cannot change any more', old.stage;
  end if;
  if new.stage is distinct from old.stage then
    if not exists (select 1 from dlv_moves where from_stage = old.stage and to_stage = new.stage) then
      raise exception 'Not allowed: % → %', old.stage, new.stage;
    end if;
    new.stage_at := now();
    if new.stage = 'agreed' then new.decision := 'agreed'; end if;
    if new.stage = 'not_needed' then
      new.decision := 'not_needed';
      if coalesce(trim(new.not_needed_reason), '') = '' then raise exception 'Choose the reason the member does not need it'; end if;
    end if;
    if new.stage = 'details_confirmed' and (new.destination is null or coalesce(trim(new.address), '') || coalesce(trim(new.map_link), '') = ''
        or new.slot_date is null or coalesce(trim(new.slot_window), '') = '') then
      raise exception 'Delivery details missing: home or work, the address or map link, the day and the time window';
    end if;
    if new.stage = 'delivery_failed' and coalesce(trim(new.fail_reason), '') = '' then raise exception 'Write why the delivery failed'; end if;
    if new.stage = 'cancelled' and coalesce(trim(new.cancel_reason), '') = '' then raise exception 'Write why the case is cancelled'; end if;
    if new.stage = 'rated' and new.rating is null then raise exception 'The rating (1–5) is missing'; end if;
    if new.stage = 'no_reply' then new.attempts := old.attempts + 1; new.last_attempt_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists dlv_case_guard on public.dlv_case;
create trigger dlv_case_guard before insert or update on public.dlv_case for each row execute function public.dlv_case_guard();

-- after a change: the history row (the person's name from their profile; "server" when no one is signed in)
create or replace function public.dlv_case_log() returns trigger language plpgsql security definer set search_path = public as $$
declare ch jsonb := '{}'::jsonb; k text; o jsonb; n jsonb; who text;
begin
  n := to_jsonb(new);
  if tg_op = 'UPDATE' then
    o := to_jsonb(old);
    for k in select jsonb_object_keys(n) loop
      if k not in ('updated_at', 'updated_by', 'stage_at') and (o->k) is distinct from (n->k) then ch := ch || jsonb_build_object(k, jsonb_build_array(o->k, n->k)); end if;
    end loop;
    if ch = '{}'::jsonb then return new; end if;
  end if;
  select name into who from profiles where id = auth.uid();
  insert into dlv_event (case_id, actor, actor_name, from_stage, to_stage, changes)
  values (new.id, auth.uid(), coalesce(who, case when auth.uid() is null then 'server' else '' end),
          case when tg_op = 'UPDATE' then old.stage end,
          case when tg_op = 'INSERT' or new.stage is distinct from old.stage then new.stage end,
          case when tg_op = 'INSERT' then jsonb_build_object('items', jsonb_array_length(new.items), 'renewals', jsonb_array_length(new.renewals)) else ch end);
  return new;
end $$;
drop trigger if exists dlv_case_log on public.dlv_case;
create trigger dlv_case_log after insert or update on public.dlv_case for each row execute function public.dlv_case_log();

alter table public.dlv_case  enable row level security;
alter table public.dlv_moves enable row level security;
alter table public.dlv_event enable row level security;
drop policy if exists "members read dlv_case" on public.dlv_case;
drop policy if exists "members add dlv_case" on public.dlv_case;
drop policy if exists "members change dlv_case" on public.dlv_case;
drop policy if exists "members read dlv_moves" on public.dlv_moves;
drop policy if exists "members read dlv_event" on public.dlv_event;
create policy "members read dlv_case"   on public.dlv_case  for select using (public.is_member());
create policy "members add dlv_case"    on public.dlv_case  for insert with check (public.is_member());
create policy "members change dlv_case" on public.dlv_case  for update using (public.is_member()) with check (public.is_member());
create policy "members read dlv_moves"  on public.dlv_moves for select using (public.is_member());
create policy "members read dlv_event"  on public.dlv_event for select using (public.is_member());
-- no delete policy on any of them; dlv_event is written only by the trigger; dlv_moves changes only by a migration
