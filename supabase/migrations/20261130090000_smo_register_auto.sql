-- 30 Nov 2026: the SMO register filled from the emails (replaces the manual Excel). Every column of the old sheet has a field.
alter table public.smo_cases
  add column if not exists subject text,                       -- "Subject mail" of the register
  add column if not exists sub_status text not null default '', -- appointment / not_reachable / needs_info / update (HealPath's own wording)
  add column if not exists appointment_at date,
  add column if not exists last_smo_at timestamptz,             -- the last email from SMO (any kind)
  add column if not exists attachments jsonb not null default '[]',   -- [{name,size,at,dir,kind,path}] – signature banners left out
  add column if not exists smo_rec jsonb,                       -- the report read by the AI reader: {recommendation, diagnosis, summary, medicines, confidence, at, by, confirmed}
  add column if not exists field_conf jsonb not null default '{}',    -- per field: high / review / confirmed (who, when)
  add column if not exists our_decision text not null default '' check (our_decision in ('', 'Approved', 'Partially approved', 'Pending', 'Rejected')),
  add column if not exists our_decision_at timestamptz, add column if not exists our_decision_by text,
  add column if not exists client_replied_at timestamptz,
  add column if not exists fee_amount numeric,                  -- the SMO invoice (consultation fee) – a cost, taken off the saving
  add column if not exists reopened_at timestamptz, add column if not exists reopen_why text,
  add column if not exists manual_close_at timestamptz;         -- an Admin closed the case by hand
-- the new status "Decision recorded"
alter table public.smo_cases drop constraint if exists smo_cases_status_check;
alter table public.smo_cases add constraint smo_cases_status_check check (status in ('Draft', 'Sent to SMO', 'Waiting for SMO', 'SMO replied', 'Decision recorded', 'Closed'));

-- images SMO repeats in many emails = their signature banner (13 × "3.png" 165 KB on 29 Nov): sizes seen in 3+ SMO emails
create or replace function public.smo_banner_sizes() returns table (size bigint) language sql stable security definer set search_path = public as $$
  select (a->>'size')::bigint from events m, jsonb_array_elements(coalesce(m.d->'atts', '[]')) a
  where m.type = 'msg.in' and m.d->>'fromEmail' ilike '%@healpath.care' and coalesce(a->>'mime', '') like 'image/%' and (a->>'size') ~ '^\d+$'
  group by 1 having count(distinct m.id) >= 3
$$;
revoke all on function public.smo_banner_sizes() from public, anon, authenticated;
