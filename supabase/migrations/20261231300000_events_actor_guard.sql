-- 26 Dec 2026 (help desk audit): the name on an event came from the browser. From now on the database writes who really saved it:
--   * by_uid = the signed-in account (new column, empty on old events and on events of the server),
--   * actor = the name of that account. "System" stays only on the automatic kinds the app itself marks so (an imported email, an
--     ignored email, a ticket made from an email, an automatic assignment, an automatic message),
--   * inserted_at = the server's time. ts (the time of the browser, corrected to the server clock) is not refused or changed: it orders the events.
-- Nothing is refused and no old event is changed. Events written by the server, by cron and inside database functions keep their
-- actor (the function runs as the caller: only a direct insert of a signed-in browser has current_user = 'authenticated').
-- Undo: drop trigger events_actor_guard on public.events;   (the column can stay)
alter table public.events add column if not exists by_uid uuid;

create or replace function public.events_actor_guard() returns trigger language plpgsql security invoker set search_path = public as $$
declare v_name text;
begin
  new.by_uid := auth.uid();
  if auth.uid() is null or current_user <> 'authenticated' then return new; end if;
  new.inserted_at := now();
  if new.actor = 'System' and (new.type in ('msg.in', 'email.ignored') or (new.type = 'ticket.create' and coalesce(new.d->>'source', '') = 'email')
       or (new.type = 'update' and new.d ? '_qAssign')
       or (new.type = 'msg.out' and coalesce(new.d->>'auto', '') not in ('', 'false', '0'))) then return new; end if;
  select case when coalesce(name, '') = '' then email else name end into v_name from profiles where id = auth.uid();   -- the same rule as me() in the app
  if v_name is not null then new.actor := v_name; end if;
  return new;
end $$;
drop trigger if exists events_actor_guard on public.events;
create trigger events_actor_guard before insert on public.events for each row execute function public.events_actor_guard();
