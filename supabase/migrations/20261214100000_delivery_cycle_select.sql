-- Chronic Delivery v2, step 1 (14 Dec 2026): "New cycle" from the GlobeMed files (member_meds, synced from the monthly
-- "All chronic Sarwa" exports by the Chronic PC). A Supervisor / Senior / Admin picks members (cards, contract, policy holder,
-- provider or medicine); the app checks each one (limits from the latest i-CARE read, contract dates, already dispensed,
-- existing case, mobile) and shows who will be contacted, who is excluded and why, and who needs a person. One confirmation
-- creates the cases (stage "prepared"). Every run is kept in dlv_run (who, when, the selection, the counts, every exclusion
-- with its reason). Nothing here sends anything to a member or a provider, and nothing is written to i-CARE.

create table if not exists public.dlv_run (
  id              bigserial primary key,
  created_at      timestamptz not null default now(),
  created_by      uuid default auth.uid(),
  created_by_name text,
  cycle           date not null check (extract(day from cycle) = 1),
  export_month    text,                                   -- the newest GlobeMed file the check used (YYYY-MM)
  scope           jsonb not null default '{}'::jsonb,     -- { by: cards|contract|holder|provider|medicine, values: [...] }
  counts          jsonb not null default '{}'::jsonb,     -- { go, out, person, created, items }
  excluded        jsonb not null default '[]'::jsonb      -- [{ member, bucket: out|person, reasons: [...] }]
);
create index if not exists dlv_run_cycle on public.dlv_run (cycle, created_at desc);
alter table public.dlv_run enable row level security;
drop policy if exists "members read dlv_run" on public.dlv_run;
drop policy if exists "managers add dlv_run" on public.dlv_run;
create policy "members read dlv_run"  on public.dlv_run for select to authenticated using (public.is_member());
create policy "managers add dlv_run"  on public.dlv_run for insert to authenticated with check (public.is_psp_mgr() and created_by = auth.uid());
revoke all on public.dlv_run from anon;
-- no update / delete policy: a run is a record

alter table public.dlv_case add column if not exists source text not null default 'psp';
alter table public.dlv_case add column if not exists run_id bigint references public.dlv_run(id);
alter table public.dlv_case add column if not exists checks jsonb not null default '{}'::jsonb;   -- the eligibility snapshot at selection
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'dlv_case_source') then
    alter table public.dlv_case add constraint dlv_case_source check (source in ('psp', 'globemed'));
  end if;
end $$;

-- the selection reads member_meds by contract and by the newest file month
create index if not exists member_meds_contract on public.member_meds (contract);
create index if not exists member_meds_last_dist on public.member_meds (last_dist);

-- "Read these members in i-CARE tonight": night reads (no ticket) for the members whose limits are missing or old.
-- The reader takes them only 20:00–07:00 Cairo (the account stays free in the day); one waiting job per member.
create or replace function public.dlv_icare_ask(p_members text[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int; who text;
begin
  if not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin asks for i-CARE reads'; end if;
  select name into who from profiles where id = auth.uid();
  insert into icare_queue (ticket, member, requested_by)
  select '', m, 'Delivery cycle – ' || coalesce(who, '')
  from (select distinct trim(x) m from unnest(coalesce(p_members, '{}')) x) s
  where m ~ '^\d{6,10}$' and m !~ '^0+$'
  limit 500
  on conflict do nothing;
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.dlv_icare_ask(text[]) from public, anon;
grant execute on function public.dlv_icare_ask(text[]) to authenticated;
