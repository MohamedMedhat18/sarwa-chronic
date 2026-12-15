-- Chronic Delivery v3, A-4 (17 Dec 2026): "📤 Send to pharmacy" in batches, with the 40 / 48 h rule.
-- A batch = one pharmacy + one delivery day. An agent picks the cases ("Details confirmed") and presses Send; the app suggests the
-- pharmacy and day, and THIS function decides – so two agents at once, an old browser tab or a direct call cannot break the rule:
--   * the pharmacy is active on the portal, works that weekday and is not on holiday that day;
--   * its daily capacity (if set) is not passed;
--   * a batch of more than 40 cases must reach the pharmacy at least 48 h before the day starts (00:00 Cairo),
--     a smaller batch at least 24 h before (Admin › Pharmacy portal › Batches; audited like every setting).
-- Nothing is sent to a pharmacy automatically: the cases only appear on the pharmacy's own portal after the agent's Send.
-- A case sent to a pharmacy keeps its PSP provider name; dlv_case.pharmacy_id says which portal pharmacy has it (that pharmacy
-- only). "↩ Take back" (before the pharmacy received it) returns it to "Details confirmed" with the reason.
-- Undo: drop function public.dlv_send_pharmacy(bigint[], bigint, date, boolean); drop function public.dlv_take_back(bigint[], text);
--   drop function public.dlv_batch_cfg(); re-run dlv_case_guard from 20261213090000 and dlv_provider_step from 20261214090000;
--   delete from public.dlv_moves where from_stage = 'at_provider' and to_stage = 'details_confirmed';
--   alter table public.dlv_case drop column pharmacy_id, drop column batch_id, drop column back_reason;
--   drop table public.dlv_batch_log; drop table public.dlv_batch;
--   alter table public.dlv_provider drop column areas, drop column work_days, drop column holidays, drop column daily_cap;

-- the pharmacy's days and size (Admin › Pharmacy portal › the pharmacy)
alter table public.dlv_provider add column if not exists areas     text[]     not null default '{}';               -- areas it serves (empty = all); a hint for the suggestion
alter table public.dlv_provider add column if not exists work_days smallint[] not null default '{0,1,2,3,4,6}';   -- 0 = Sunday … 6 = Saturday (Friday off by default)
alter table public.dlv_provider add column if not exists holidays  date[]     not null default '{}';
alter table public.dlv_provider add column if not exists daily_cap int;                                           -- cases a day; empty = no limit
alter table public.dlv_provider drop constraint if exists dlv_provider_daily_cap;
alter table public.dlv_provider add constraint dlv_provider_daily_cap check (daily_cap is null or daily_cap between 1 and 2000);

-- one batch per pharmacy and day; n = the cases it has now (sent minus taken back)
create table if not exists public.dlv_batch (
  id            bigserial primary key,
  provider_id   bigint not null references public.dlv_provider(id),
  day           date not null,
  created_at    timestamptz not null default now(),
  n             int not null default 0 check (n >= 0),
  first_sent_at timestamptz,
  last_sent_at  timestamptz,
  unique (provider_id, day)
);
create index if not exists dlv_batch_day on public.dlv_batch (day);

-- every send / take-back: who, when, how many, and the rule that was checked
create table if not exists public.dlv_batch_log (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  batch_id  bigint not null references public.dlv_batch(id),
  kind      text not null check (kind in ('send', 'back')),
  by_user   uuid default auth.uid(),
  by_name   text,
  cases     bigint[] not null,
  n_before  int not null,
  n_after   int not null,
  lead_h    numeric,          -- hours left before the day started (00:00 Cairo) at the send
  need_h    numeric,          -- hours the rule asked for
  new_day   boolean not null default false,   -- the agent moved the cases to another day (the member was told)
  reason    text
);
create index if not exists dlv_batch_log_at on public.dlv_batch_log (at);

alter table public.dlv_case add column if not exists pharmacy_id bigint references public.dlv_provider(id);
alter table public.dlv_case add column if not exists batch_id    bigint references public.dlv_batch(id);
alter table public.dlv_case add column if not exists back_reason text;
create index if not exists dlv_case_batch on public.dlv_case (batch_id) where batch_id is not null;

-- "↩ Take back" (the pharmacy rejected it / is closed / is full) – only through dlv_take_back below
insert into public.dlv_moves (from_stage, to_stage) values ('at_provider', 'details_confirmed') on conflict do nothing;

alter table public.dlv_batch     enable row level security;
alter table public.dlv_batch_log enable row level security;
drop policy if exists "members read dlv_batch" on public.dlv_batch;
drop policy if exists "members read dlv_batch_log" on public.dlv_batch_log;
create policy "members read dlv_batch"     on public.dlv_batch     for select using (public.is_member());
create policy "members read dlv_batch_log" on public.dlv_batch_log for select using (public.is_member());
-- no insert / update / delete policy: only the two functions below write them

-- the rule settings (Admin › Pharmacy portal › Batches), with the defaults; read inside the functions only
create or replace function public.dlv_batch_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('big', 40, 'bigLeadH', 48, 'smallLeadH', 24)
    || coalesce((select e.d->'value' from events e where e.type = 'settings' and e.d->>'section' = 'dlvBatch' order by e.seq desc limit 1), '{}'::jsonb)
$$;
revoke all on function public.dlv_batch_cfg() from public, anon, authenticated;

-- the case guard (from 20261213090000) + two checks: a case reaches a portal pharmacy only through dlv_send_pharmacy (the rule),
-- and pharmacy_id / batch_id change only through the two functions
create or replace function public.dlv_case_guard() returns trigger language plpgsql set search_path = public as $$
declare via_batch boolean := coalesce(current_setting('dlv.batch', true), '') = '1';
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'prepared' then raise exception 'A new case starts as prepared'; end if;
    if new.pharmacy_id is not null or new.batch_id is not null then raise exception 'A new case has no pharmacy batch yet'; end if;
    new.stage_at := now(); new.attempts := 0;
    return new;
  end if;
  new.updated_at := now(); new.updated_by := auth.uid();
  new.created_at := old.created_at; new.created_by := old.created_by; new.cycle := old.cycle; new.member := old.member;
  if old.stage in ('closed', 'cancelled') and (new.stage is distinct from old.stage or new.provider is distinct from old.provider) then
    raise exception 'This case is % – it cannot change any more', old.stage;
  end if;
  if not via_batch and (new.pharmacy_id is distinct from old.pharmacy_id or new.batch_id is distinct from old.batch_id) then
    raise exception 'The pharmacy batch changes only with “📤 Send to pharmacy” / “↩ Take back”';
  end if;
  if not via_batch and old.stage = 'at_provider' and old.batch_id is not null and new.slot_date is distinct from old.slot_date then
    raise exception 'The case is in the pharmacy’s batch for %: “↩ Take back” first, then send it for the new day', to_char(old.slot_date, 'DD/MM');
  end if;
  if new.stage is distinct from old.stage then
    if not exists (select 1 from dlv_moves where from_stage = old.stage and to_stage = new.stage) then
      raise exception 'Not allowed: % → %', old.stage, new.stage;
    end if;
    if old.stage = 'at_provider' and new.stage = 'details_confirmed' and not via_batch then
      raise exception 'Use “↩ Take back” (it needs the reason)';
    end if;
    if new.stage = 'at_provider' and not via_batch and exists (select 1 from dlv_provider p where p.active and dlv_prov_key(new.provider) = any (p.match_keys)) then
      raise exception 'This pharmacy is on the portal – use “📤 Send to pharmacy” (it checks the day, the capacity and the 40 / 48 h rule)';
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

-- 📤 Send to pharmacy: p_cases (all "Details confirmed") → pharmacy p_provider for day p_day.
-- p_new_day = the agent moved the cases to p_day and told the member(s); otherwise every case must already be for p_day.
create or replace function public.dlv_send_pharmacy(p_cases bigint[], p_provider bigint, p_day date, p_new_day boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; b dlv_batch; cfg jsonb := dlv_batch_cfg(); big int; big_h numeric; small_h numeric;
        ids bigint[]; n_add int; n_after int; lead numeric; need numeric; bad text; who text;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  ids := array(select distinct x from unnest(coalesce(p_cases, '{}')) x where x is not null);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if;
  if cardinality(ids) > 500 then raise exception 'At most 500 cases at once'; end if;
  big := greatest(1, least(500, coalesce((cfg->>'big')::int, 40)));
  big_h := greatest(0, least(168, coalesce((cfg->>'bigLeadH')::numeric, 48)));
  small_h := greatest(0, least(168, coalesce((cfg->>'smallLeadH')::numeric, 24)));
  select * into pv from dlv_provider where id = p_provider;
  if pv.id is null or not pv.active then raise exception 'This pharmacy is not active on the portal'; end if;
  if p_day is null or p_day < (now() at time zone 'Africa/Cairo')::date then raise exception 'That day has passed'; end if;
  if not (extract(dow from p_day)::smallint = any (pv.work_days)) then raise exception '% does not work on % %', pv.name, trim(to_char(p_day, 'Day')), to_char(p_day, 'DD/MM'); end if;
  if p_day = any (pv.holidays) then raise exception '% is closed on % (holiday)', pv.name, to_char(p_day, 'DD/MM/YYYY'); end if;

  -- one send at a time per pharmacy (two agents at once cannot both pass the 40)
  perform pg_advisory_xact_lock(734001, p_provider::int);
  insert into dlv_batch (provider_id, day) values (p_provider, p_day) on conflict (provider_id, day) do nothing;
  select * into b from dlv_batch where provider_id = p_provider and day = p_day for update;

  perform 1 from dlv_case where id = any (ids) for update;
  select count(*) into n_add from dlv_case where id = any (ids);
  if n_add <> cardinality(ids) then raise exception 'Some cases were not found'; end if;
  select string_agg('#' || id || ' is ' || stage, ', ') into bad from (select id, stage from dlv_case where id = any (ids) and stage <> 'details_confirmed' order by id limit 5) s;
  if bad is not null then raise exception 'Only cases with confirmed details go to the pharmacy: %', bad; end if;
  if not p_new_day then
    select string_agg('#' || id || ' is for ' || coalesce(to_char(slot_date, 'DD/MM'), 'no day'), ', ') into bad
      from (select id, slot_date from dlv_case where id = any (ids) and slot_date is distinct from p_day order by id limit 5) s;
    if bad is not null then raise exception 'Not the member’s day: % – choose that day, or tick that the member agreed to the new day', bad; end if;
  end if;

  n_after := b.n + n_add;
  if pv.daily_cap is not null and n_after > pv.daily_cap then
    raise exception '% is full on %: % of % already – % more do not fit', pv.name, to_char(p_day, 'DD/MM'), b.n, pv.daily_cap, n_add;
  end if;
  lead := round((extract(epoch from ((p_day::timestamp at time zone 'Africa/Cairo') - now())) / 3600)::numeric, 1);
  need := case when n_after > big then big_h else small_h end;
  if lead < need then
    raise exception 'Too late for % at %: % case(s) that day must reach the pharmacy % h before the day (only % h left)', to_char(p_day, 'DD/MM'), pv.name, n_after, need, lead;
  end if;

  perform set_config('dlv.batch', '1', true);
  update dlv_case set pharmacy_id = p_provider, batch_id = b.id, slot_date = p_day, back_reason = null, stage = 'at_provider' where id = any (ids);
  perform set_config('dlv.batch', '', true);
  update dlv_batch set n = n_after, first_sent_at = coalesce(first_sent_at, now()), last_sent_at = now() where id = b.id;
  select name into who from profiles where id = auth.uid();
  insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, lead_h, need_h, new_day)
    values (b.id, 'send', who, ids, b.n, n_after, lead, need, coalesce(p_new_day, false));
  return jsonb_build_object('batch', b.id, 'pharmacy', pv.name, 'day', p_day, 'sent', n_add, 'n', n_after, 'lead_h', lead, 'need_h', need);
end $$;
revoke all on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) from public, anon;
grant execute on function public.dlv_send_pharmacy(bigint[], bigint, date, boolean) to authenticated;

-- ↩ Take back: cases the pharmacy has not received yet → "Details confirmed" again, with the reason (rejected / closed / full …)
create or replace function public.dlv_take_back(p_cases bigint[], p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids bigint[]; bad text; r record; who text; n int := 0;
begin
  if not public.is_member() then raise exception 'Sign in as a team member'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'Write why the case comes back from the pharmacy'; end if;
  ids := array(select distinct x from unnest(coalesce(p_cases, '{}')) x where x is not null);
  if cardinality(ids) = 0 then raise exception 'Choose the cases'; end if;
  perform 1 from dlv_case where id = any (ids) for update;
  select string_agg('#' || id || ' is ' || stage, ', ') into bad from (select id, stage from dlv_case where id = any (ids) and (stage <> 'at_provider' or batch_id is null) order by id limit 5) s;
  if bad is not null then raise exception 'Only cases sent with “📤 Send to pharmacy” and not yet received can come back: %', bad; end if;
  if (select count(*) from dlv_case where id = any (ids)) <> cardinality(ids) then raise exception 'Some cases were not found'; end if;
  select name into who from profiles where id = auth.uid();
  for r in select c.batch_id, array_agg(c.id order by c.id) as cs from dlv_case c where c.id = any (ids) group by c.batch_id loop
    perform 1 from dlv_batch where id = r.batch_id for update;
    insert into dlv_batch_log (batch_id, kind, by_name, cases, n_before, n_after, reason)
      select r.batch_id, 'back', who, r.cs, b.n, greatest(0, b.n - cardinality(r.cs)), left(trim(p_reason), 300) from dlv_batch b where b.id = r.batch_id;
    update dlv_batch set n = greatest(0, n - cardinality(r.cs)) where id = r.batch_id;
    n := n + cardinality(r.cs);
  end loop;
  perform set_config('dlv.batch', '1', true);
  update dlv_case set stage = 'details_confirmed', pharmacy_id = null, batch_id = null, back_reason = left(trim(p_reason), 300) where id = any (ids);
  perform set_config('dlv.batch', '', true);
  return jsonb_build_object('back', n);
end $$;
revoke all on function public.dlv_take_back(bigint[], text) from public, anon;
grant execute on function public.dlv_take_back(bigint[], text) to authenticated;

-- a pharmacy step (from 20261214090000): a case sent with a batch belongs to THAT pharmacy only; older cases still by the PSP name
create or replace function public.dlv_provider_step(p_case bigint, p_provider bigint, p_to text, p_missing jsonb, p_fail text, p_actor text)
returns public.dlv_case language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; allowed text[];
begin
  select * into pv from dlv_provider where id = p_provider and active;
  if pv.id is null then raise exception 'This pharmacy cannot use the portal now'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or not (case when c.pharmacy_id is not null then c.pharmacy_id = pv.id else dlv_prov_key(c.provider) = any (pv.match_keys) end) then
    raise exception 'Case not found';
  end if;
  allowed := case when pv.delivers then array['received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivered', 'delivery_failed']
                  else array['received', 'preparing', 'item_missing', 'ready', 'dispensed'] end;
  if not (p_to = any (allowed)) or c.stage not in ('at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivery_failed') then
    raise exception 'Not allowed from the portal: % → %', c.stage, p_to;
  end if;
  if c.stage = 'delivery_failed' and p_to <> 'out_for_delivery' then raise exception 'Not allowed from the portal: % → %', c.stage, p_to; end if;
  if p_to = 'item_missing' and (p_missing is null or jsonb_typeof(p_missing) <> 'array' or jsonb_array_length(p_missing) = 0) then raise exception 'Choose the missing item'; end if;
  perform set_config('dlv.actor', left(coalesce(p_actor, 'Pharmacy'), 120), true);
  update dlv_case set stage = p_to,
    missing = case when p_to = 'item_missing' then p_missing else missing end,
    fail_reason = case when p_to = 'delivery_failed' then left(p_fail, 300) else fail_reason end
  where id = p_case returning * into c;
  perform set_config('dlv.actor', '', true);
  return c;
end $$;
revoke all on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) to service_role;
