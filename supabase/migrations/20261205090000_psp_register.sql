-- 5 Dec 2026: PSP medications register (Patient Support Programme – medicines with a direct discount or an offer such as
-- "buy one, get one free"). Additive only: no existing table, function or policy is changed.
--   psp_plan        one monthly treatment (member + medicine): quantity, how long one approval lasts, provider, status
--   psp_issue       one approval issued (the EOB): approval no., date, quantity, provider, files, WhatsApp tracking code,
--                   sent to the provider group / provider confirmed ("تم التواصل")
--   psp_issue_money the money of one approval: original price (Drug Eye), total claimed after the offer, net (risk net) → saving
--   psp_price       the price list: Drug Eye price and the current offer per medicine (changes monthly – history kept)
--   psp_audit       who changed what and when (every insert / update on the PSP tables)
-- Who sees what (enforced here, whatever the screen shows):
--   every team member: plans and approvals (agents issue approvals, record them and follow up)
--   Senior / Supervisor / Admin only: prices, offers, money and saving; the audit log
--   an agent may write the amounts printed on the EOB with a new approval, but can never read them back
-- No delete: a plan is stopped / ended, an approval is cancelled.

create or replace function public.is_psp_mgr() returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.profiles where id = auth.uid() and active and role in ('admin', 'supervisor', 'senior'))
$$;

create table if not exists public.psp_plan (
  id               bigserial primary key,
  created_at       timestamptz not null default now(),
  created_by       uuid default auth.uid(),
  updated_at       timestamptz not null default now(),
  updated_by       uuid default auth.uid(),
  ticket           text,                                   -- the request that started it (CHR-…)
  member           text not null,                          -- Individual NBR (card)
  member_name      text,
  holder           text,                                   -- Policy Holder Name
  mobile           text,
  disease          text,                                   -- ICD-10 code (M06.99 …)
  medicine         text not null,                          -- Medicine Description
  qty              numeric not null default 1 check (qty > 0),
  qty_type         text not null default 'Box',
  days_per_issue   int not null default 30 check (days_per_issue between 1 and 366),   -- how long one approval's quantity lasts
  approval_mode    text not null default 'monthly' check (approval_mode in ('monthly', 'period')),
  months_per_approval int not null default 1 check (months_per_approval between 1 and 12),
  start_date       date,
  end_date         date,                                   -- approved until (renewal / end of the period)
  rx_until         date,                                   -- prescription valid until – a new Rx is needed after it
  provider         text,
  wa_group         text,                                   -- the provider's WhatsApp group (name)
  status           text not null default 'active' check (status in ('active', 'paused', 'stopped', 'ended')),
  note             text
);
create unique index if not exists psp_plan_open on public.psp_plan (member, lower(medicine)) where status in ('active', 'paused');
create index if not exists psp_plan_member on public.psp_plan (member);

create table if not exists public.psp_issue (
  id               bigserial primary key,
  created_at       timestamptz not null default now(),
  created_by       uuid default auth.uid(),
  plan_id          bigint not null references public.psp_plan(id),
  ticket           text,
  approval_no      text not null,                          -- PSP Approved / SSNBR on the EOB
  issue_date       date not null,
  qty              numeric,
  qty_type         text,
  months           int not null default 1 check (months between 1 and 12),
  next_due         date,                                   -- when the next approval is needed (set from the plan; can be corrected)
  provider         text,
  eob_path         text,
  eob_file         text,
  files            jsonb not null default '[]'::jsonb,      -- [{ path, name }] the request's files the approval was based on
  wa_code          text generated always as ('PSP-' || lpad(id::text, 6, '0')) stored,
  wa_sent_at       timestamptz,
  wa_sent_by       text,
  communicated_at  timestamptz,                            -- the provider confirmed contact with the member ("تم التواصل")
  communicated_by  text,
  communicated_note text,
  status           text not null default 'issued' check (status in ('issued', 'cancelled')),
  cancel_reason    text
);
create unique index if not exists psp_issue_approval on public.psp_issue (approval_no) where status = 'issued';
create index if not exists psp_issue_plan on public.psp_issue (plan_id, issue_date desc);

create table if not exists public.psp_issue_money (
  issue_id         bigint primary key references public.psp_issue(id),
  original_price   numeric,                                -- Drug Eye price of the quantity (before the offer)
  total_claimed    numeric,                                -- after the offer / discount
  net              numeric,                                -- risk net (what Sarwa pays)
  offer            text,
  saving           numeric generated always as (original_price - net) stored,
  updated_at       timestamptz not null default now(),
  updated_by       uuid default auth.uid()
);

create table if not exists public.psp_price (
  id               bigserial primary key,
  created_at       timestamptz not null default now(),
  created_by       uuid default auth.uid(),
  medicine         text not null,
  unit_price       numeric not null check (unit_price >= 0),   -- Drug Eye price of one unit (box / vial …)
  unit             text not null default 'Box',
  offer_kind       text not null default 'none' check (offer_kind in ('none', 'discount', 'free_units')),
  discount_pct     numeric check (discount_pct is null or (discount_pct >= 0 and discount_pct <= 100)),
  buy_qty          int check (buy_qty is null or buy_qty > 0),
  free_qty         int check (free_qty is null or free_qty > 0),
  valid_from       date not null default current_date,
  valid_to         date,
  note             text
);
create index if not exists psp_price_med on public.psp_price (lower(medicine), valid_from desc);

create table if not exists public.psp_audit (
  id               bigserial primary key,
  at               timestamptz not null default now(),
  actor            uuid,
  actor_name       text,
  tbl              text not null,
  row_id           text,
  action           text not null,
  changes          jsonb
);

-- audit: the changed columns (old → new) of every insert / update, with the person
create or replace function public.psp_audit_fn() returns trigger language plpgsql security definer set search_path = public as $$
declare ch jsonb := '{}'::jsonb; k text; o jsonb; n jsonb; who text; rid text;
begin
  n := to_jsonb(new);
  if tg_op = 'UPDATE' then
    o := to_jsonb(old);
    for k in select jsonb_object_keys(n) loop
      if k not in ('updated_at', 'updated_by') and (o->k) is distinct from (n->k) then ch := ch || jsonb_build_object(k, jsonb_build_array(o->k, n->k)); end if;
    end loop;
    if ch = '{}'::jsonb then return new; end if;
  else
    ch := n;
  end if;
  select name into who from profiles where id = auth.uid();
  rid := coalesce(n->>'id', n->>'issue_id');
  insert into psp_audit (actor, actor_name, tbl, row_id, action, changes) values (auth.uid(), coalesce(who, case when auth.uid() is null then 'server' else '' end), tg_table_name, rid, lower(tg_op), ch);
  return new;
end $$;

create or replace function public.psp_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := auth.uid(); return new; end $$;

drop trigger if exists psp_plan_touch on public.psp_plan;
create trigger psp_plan_touch before update on public.psp_plan for each row execute function public.psp_touch();
drop trigger if exists psp_money_touch on public.psp_issue_money;
create trigger psp_money_touch before update on public.psp_issue_money for each row execute function public.psp_touch();
drop trigger if exists psp_plan_audit on public.psp_plan;
create trigger psp_plan_audit after insert or update on public.psp_plan for each row execute function public.psp_audit_fn();
drop trigger if exists psp_issue_audit on public.psp_issue;
create trigger psp_issue_audit after insert or update on public.psp_issue for each row execute function public.psp_audit_fn();
drop trigger if exists psp_money_audit on public.psp_issue_money;
create trigger psp_money_audit after insert or update on public.psp_issue_money for each row execute function public.psp_audit_fn();
drop trigger if exists psp_price_audit on public.psp_price;
create trigger psp_price_audit after insert or update on public.psp_price for each row execute function public.psp_audit_fn();

alter table public.psp_plan        enable row level security;
alter table public.psp_issue       enable row level security;
alter table public.psp_issue_money enable row level security;
alter table public.psp_price       enable row level security;
alter table public.psp_audit       enable row level security;

create policy "members read psp_plan"    on public.psp_plan  for select using (public.is_member());
create policy "members add psp_plan"     on public.psp_plan  for insert with check (public.is_member());
create policy "members change psp_plan"  on public.psp_plan  for update using (public.is_member()) with check (public.is_member());
create policy "members read psp_issue"   on public.psp_issue for select using (public.is_member());
create policy "members add psp_issue"    on public.psp_issue for insert with check (public.is_member());
create policy "members change psp_issue" on public.psp_issue for update using (public.is_member()) with check (public.is_member());
-- money: an agent writes the EOB amounts with a new approval (no read back); Senior / Supervisor / Admin read and correct
create policy "members add psp money"    on public.psp_issue_money for insert with check (public.is_member());
create policy "mgr read psp money"       on public.psp_issue_money for select using (public.is_psp_mgr());
create policy "mgr change psp money"     on public.psp_issue_money for update using (public.is_psp_mgr()) with check (public.is_psp_mgr());
create policy "mgr read psp_price"       on public.psp_price for select using (public.is_psp_mgr());
create policy "mgr add psp_price"        on public.psp_price for insert with check (public.is_psp_mgr());
create policy "mgr change psp_price"     on public.psp_price for update using (public.is_psp_mgr()) with check (public.is_psp_mgr());
create policy "mgr read psp_audit"       on public.psp_audit for select using (public.is_psp_mgr());
-- no delete policy on any PSP table (stop / end / cancel instead); psp_audit is written only by the trigger
