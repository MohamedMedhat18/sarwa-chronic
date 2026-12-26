-- 26 Dec 2026 (help desk audit): "closed automatically" must rest on two reminder emails that really went out.
-- events_close_guard (from 20261231280100_failed_replies_do_not_close.sql; who may close is the same): a reminder counts only when its
-- email is in the outbox of this ticket with status 'sent' (written by the mail PC, not by the browser), and the newest of them went out at least 4 days
-- ago (the app waits 5 working days = at least 4 calendar days; PR_RULES close - remind2 – change both together).
-- It can only make fewer tickets close by themselves; a Supervisor / Admin closes as before. No data is changed.
-- Undo: re-run events_close_guard of 20261231280100_failed_replies_do_not_close.sql.
create or replace function public.events_close_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare v_n int; v_last timestamptz;
begin
  if new.type = 'update' and new.d->>'status' = 'Closed' and auth.uid() is not null
     and not exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor')) then
    if not (new.d ? '_autoClosed') then
      raise exception 'Only a Supervisor or Admin can close a ticket – send the decision instead (it closes by itself)';
    end if;
    select count(distinct o.id), max(coalesce(o.sent_at, o.created_at)) into v_n, v_last from events r
      join outbox o on o.id = r.d->>'outId' and o.ticket = r.t and o.status = 'sent'
     where r.t = new.t and r.type = 'msg.out' and coalesce(r.d->>'reminder', '') not in ('', 'false', '0')
       and r.ts >= coalesce((select max(u.ts) from events u where u.t = new.t and u.type = 'update' and u.d ? '_pendingSince'), '-infinity'::timestamptz);
    if v_n < 2 or v_last > now() - interval '4 days' then
      raise exception 'This ticket cannot close automatically (its 2 reminders did not go out, or the last one is too recent) – a Supervisor or Admin can close it';
    end if;
  end if;
  return new;
end $$;
