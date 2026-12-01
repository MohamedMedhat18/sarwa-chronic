-- 1 Dec 2026: one SMO register for every channel. Only new columns (nothing removed or renamed); the status values stay the
-- same – the 7 stages the team sees (New → Sent to second party → Booking confirmed → Seen by doctor → Report received →
-- Decision recorded → Closed) are worked out from the status + the dates below. Every change is already kept in "history".
alter table public.smo_cases
  add column if not exists channel text not null default 'Email'
    check (channel in ('Email', 'Portal', 'WhatsApp', 'Phone', 'Client (NASCO)', 'Register')),
  add column if not exists urgent boolean not null default false,
  add column if not exists linked_tickets text[] not null default '{}',   -- separate emails / tickets of the same case
  add column if not exists booking_confirmed_at date,                     -- the second party confirmed the booking
  add column if not exists seen_at date,                                  -- the member saw the doctor
  add column if not exists estimate_amount numeric,                        -- the whole case (EGP), suggested from the medicines, confirmed by a person
  add column if not exists approved_part numeric,                          -- Partial: the part we approved (EGP)
  add column if not exists provider_ref text;                              -- the second party's own reference (optional)

-- the register rows imported from the old sheet are "Register"; the cases opened by hand keep "Email" unless the team chose one
update public.smo_cases set channel = 'Register' where source = 'register' and channel = 'Email';

create index if not exists smo_cases_member on public.smo_cases (member);
create index if not exists smo_cases_linked on public.smo_cases using gin (linked_tickets);

-- the saving of a case (pure SQL, the same rule as the app and the server):
--   our decision Rejected → the estimate · Partial → estimate − approved part · Approved / Pending → 0;
--   no decision of ours yet on an imported row → the SMO outcome stands for it. Minus the SMO fee when there is one.
create or replace function public.smo_saving(c public.smo_cases) returns numeric language sql immutable as $$
  select case
    when coalesce(c.estimate_amount, 0) <= 0 then 0
    when coalesce(nullif(c.our_decision, ''), case c.outcome when 'Rejected after SMO' then 'Rejected' when 'Accepted after SMO' then 'Approved' else '' end) = 'Rejected' then c.estimate_amount
    when c.our_decision = 'Partially approved' and c.approved_part is not null then greatest(0, c.estimate_amount - c.approved_part)
    else 0 end
$$;
