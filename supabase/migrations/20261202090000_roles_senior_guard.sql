-- 2 Dec 2026: roles Agent / Senior / Supervisor / Admin (the old check allowed only admin, assessor, agent – a Supervisor could
-- not even be saved). And the database refuses what a role may not change, whatever the screen shows:
--   settings: team queues (folders) – Supervisor / Admin; sender groups, groups and every other section – Admin; the few
--   operational sections every member writes as part of the work (card numbers that are not cards, contract / holder days) – all
--   a ticket made from "Emails not turned into tickets" – Supervisor / Admin
-- The server and the bridges (no signed-in user) are not affected.
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('admin', 'supervisor', 'senior', 'assessor', 'agent'));

create or replace function public.events_role_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare r text; sec text;
begin
  if auth.uid() is null then return new; end if;
  select role into r from profiles where id = auth.uid() and active;
  r := coalesce(r, '');
  if new.type = 'settings' then
    sec := coalesce(new.d->>'section', '');
    if sec in ('cardIgnore', 'contractDays', 'contractDaysLog', 'holderDays') then return new; end if;
    if sec = 'folders' and r in ('admin', 'supervisor') then return new; end if;
    if r = 'admin' then return new; end if;
    raise exception 'Not allowed for your role (%): changing the % settings', r, sec;
  end if;
  if new.type = 'ticket.create' and coalesce(new.d->>'fromIgnored', '') = 'true' and r not in ('admin', 'supervisor') then
    raise exception 'Not allowed for your role (%): creating a ticket from "Emails not turned into tickets"', r;
  end if;
  return new;
end $$;
drop trigger if exists events_role_guard on public.events;
create trigger events_role_guard before insert on public.events for each row execute function public.events_role_guard();
