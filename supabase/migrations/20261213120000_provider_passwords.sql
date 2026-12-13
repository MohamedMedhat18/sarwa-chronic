-- Chronic Delivery, phase 2b (13 Dec 2026): the pharmacy portal signs in with the mobile number and a password (no more
-- one-time codes). One sign-in account per mobile number of a pharmacy, so the history still names the person's number.
-- A Supervisor / Senior / Admin sets a temporary password in Admin › Pharmacy portal and sends it by hand; the pharmacy must
-- choose its own password at the first sign-in. Passwords are stored as PBKDF2-SHA-256 (salted, 100 000 rounds) only.
-- 5 wrong passwords lock the number for 15 minutes. "Forgot password" on the portal only records a request for the team
-- (dlv_portal_code rows without a code). Read and written by the server function 'provider' (service role) only.

create table if not exists public.dlv_portal_login (
  id            bigserial primary key,
  phone         text not null unique check (phone ~ '^01[0125][0-9]{8}$'),
  provider_id   bigint not null references public.dlv_provider(id),
  pass_hash     text not null,
  salt          text not null,
  iter          int  not null,
  must_change   boolean not null default true,     -- a temporary password from the team: the pharmacy chooses its own first
  set_by        text,                              -- the team member who set the last temporary password
  set_at        timestamptz not null default now(),
  changed_at    timestamptz,                       -- when the pharmacy chose its own password
  fails         int not null default 0,
  locked_until  timestamptz,
  last_login_at timestamptz
);
alter table public.dlv_portal_login enable row level security;
-- no policy at all: only the server function (service role) reads or writes it. No delete anywhere.
