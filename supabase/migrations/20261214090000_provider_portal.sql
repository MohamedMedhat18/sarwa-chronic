-- Chronic Delivery, phase 2 (12 Dec 2026): the pharmacy portal (provider.html), a separate page and login on the same database.
-- A pharmacy signs in with its phone number and a one-time code and sees ONLY its own cases (checked by the server function
-- `provider` with the service role – the pharmacy never gets a database login, so it cannot read any table directly).
-- Phase 2 sends nothing automatically: the pharmacy asks for a code on the portal, a Supervisor / Senior / Admin creates it in
-- Sarwa Chronic (Admin › Pharmacy portal) and sends it by hand. Codes and sessions are stored as SHA-256 only.
-- Every step a pharmacy takes goes through dlv_provider_step(): only the pharmacy steps, only its own case, and the history
-- (dlv_event) names the pharmacy and the phone. Nothing is deleted.

-- the pharmacies that may use the portal
create table if not exists public.dlv_provider (
  id             bigserial primary key,
  created_at     timestamptz not null default now(),
  created_by     uuid default auth.uid(),
  updated_at     timestamptz not null default now(),
  updated_by     uuid default auth.uid(),
  name           text not null,                                   -- shown on the portal
  match_keys     text[] not null default '{}',                    -- the provider names in the PSP register (normalised)
  phones         text[] not null default '{}',                    -- 01xxxxxxxxx – the numbers allowed to sign in
  delivers       boolean not null default true,                   -- the pharmacy delivers (address shown from "Ready")
  active         boolean not null default false,                  -- off = no sign-in, open sessions stop at once
  last_login_at  timestamptz,
  note           text
);
create unique index if not exists dlv_provider_name on public.dlv_provider (lower(name));

-- the same normalising as pspProvKey() in the app: lower case, anything but letters / digits → one space
create or replace function public.dlv_prov_key(t text) returns text language sql immutable as $$
  select trim(regexp_replace(lower(coalesce(t, '')), '[^a-z0-9؀-ۿ]+', ' ', 'g'))
$$;

-- one row per code request and per code (hash only); requests without a code wait for the team
create table if not exists public.dlv_portal_code (
  id           bigserial primary key,
  requested_at timestamptz not null default now(),
  phone        text not null,
  provider_id  bigint references public.dlv_provider(id),
  code_hash    text,                                              -- set when the team creates the code
  created_by   text,                                              -- the team member who created it
  created_at   timestamptz,
  expires_at   timestamptz,
  tries        int not null default 0,
  used_at      timestamptz,
  closed       boolean not null default false
);
create index if not exists dlv_portal_code_phone on public.dlv_portal_code (phone, requested_at desc);

-- signed-in devices (token hash only)
create table if not exists public.dlv_portal_session (
  id           bigserial primary key,
  token_hash   text not null unique,
  provider_id  bigint not null references public.dlv_provider(id),
  phone        text not null,
  created_at   timestamptz not null default now(),
  last_at      timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  revoked_by   text,
  agent        text                                               -- the browser (shortened)
);
create index if not exists dlv_portal_session_prov on public.dlv_portal_session (provider_id, revoked_at);

-- the admin log of the portal: pharmacy changes, codes created, devices signed out, portal on / off
create table if not exists public.dlv_admin_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  actor      uuid,
  actor_name text,
  what       text not null,
  ref        bigint,
  changes    jsonb
);
create index if not exists dlv_admin_log_at on public.dlv_admin_log (at desc);

create or replace function public.dlv_provider_audit() returns trigger language plpgsql security definer set search_path = public as $$
declare ch jsonb := '{}'::jsonb; k text; o jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else '{}'::jsonb end; n jsonb := to_jsonb(new); who text;
begin
  if tg_op = 'UPDATE' then new.created_at := old.created_at; new.created_by := old.created_by; n := to_jsonb(new); end if;
  new.match_keys := array(select distinct public.dlv_prov_key(x) from unnest(new.match_keys) x where public.dlv_prov_key(x) <> '');
  new.phones := array(select distinct x from unnest(new.phones) x where x ~ '^01[0125][0-9]{8}$');
  if cardinality(new.match_keys) = 0 then raise exception 'Choose at least one provider name from the PSP register'; end if;
  n := to_jsonb(new);
  for k in select jsonb_object_keys(n) loop
    if k not in ('updated_at', 'updated_by', 'created_at', 'created_by', 'last_login_at') and (o->k) is distinct from (n->k) then ch := ch || jsonb_build_object(k, jsonb_build_array(o->k, n->k)); end if;
  end loop;
  if ch = '{}'::jsonb then return new; end if;   -- only the sign-in time changed: not an edit
  if tg_op = 'UPDATE' then new.updated_at := now(); new.updated_by := auth.uid(); end if;
  select name into who from profiles where id = auth.uid();
  insert into dlv_admin_log (actor, actor_name, what, ref, changes) values (auth.uid(), coalesce(who, 'server'), case when tg_op = 'INSERT' then 'pharmacy added' else 'pharmacy changed' end, new.id, ch);
  return new;
end $$;
drop trigger if exists dlv_provider_audit on public.dlv_provider;
create trigger dlv_provider_audit before insert or update on public.dlv_provider for each row execute function public.dlv_provider_audit();

-- the history names the pharmacy when the step comes from the portal (dlv.actor, set only inside dlv_provider_step)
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
  if who is null and auth.uid() is null then who := nullif(current_setting('dlv.actor', true), ''); end if;
  insert into dlv_event (case_id, actor, actor_name, from_stage, to_stage, changes)
  values (new.id, auth.uid(), coalesce(who, case when auth.uid() is null then 'server' else '' end),
          case when tg_op = 'UPDATE' then old.stage end,
          case when tg_op = 'INSERT' or new.stage is distinct from old.stage then new.stage end,
          case when tg_op = 'INSERT' then jsonb_build_object('items', jsonb_array_length(new.items), 'renewals', jsonb_array_length(new.renewals)) else ch end);
  return new;
end $$;

-- a pharmacy step: only its own case, only the pharmacy moves, only these fields. Called by the server function only.
create or replace function public.dlv_provider_step(p_case bigint, p_provider bigint, p_to text, p_missing jsonb, p_fail text, p_actor text)
returns public.dlv_case language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; allowed text[];
begin
  select * into pv from dlv_provider where id = p_provider and active;
  if pv.id is null then raise exception 'This pharmacy cannot use the portal now'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or not (dlv_prov_key(c.provider) = any (pv.match_keys)) then raise exception 'Case not found'; end if;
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

alter table public.dlv_provider       enable row level security;
alter table public.dlv_portal_code    enable row level security;
alter table public.dlv_portal_session enable row level security;
alter table public.dlv_admin_log      enable row level security;
drop policy if exists "members read dlv_provider" on public.dlv_provider;
drop policy if exists "managers add dlv_provider" on public.dlv_provider;
drop policy if exists "managers change dlv_provider" on public.dlv_provider;
drop policy if exists "members read dlv_admin_log" on public.dlv_admin_log;
create policy "members read dlv_provider"    on public.dlv_provider  for select using (public.is_member());
create policy "managers add dlv_provider"    on public.dlv_provider  for insert with check (public.is_psp_mgr());
create policy "managers change dlv_provider" on public.dlv_provider  for update using (public.is_psp_mgr()) with check (public.is_psp_mgr());
create policy "members read dlv_admin_log"   on public.dlv_admin_log for select using (public.is_member());
-- dlv_portal_code / dlv_portal_session: no policy at all – only the server function (service role) reads or writes them.
-- dlv_admin_log is written by the trigger and the server function only. No delete policy anywhere.
