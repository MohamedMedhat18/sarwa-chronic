-- 12 Dec 2026: two server-side checks that the app already does, so a changed or broken app copy cannot get around them.
-- Nothing existing is changed or deleted; the app's own jobs and closes pass exactly as before.
--
-- 1) portal_outbox (a reply / decision for the portal or the Call Center): a signed-in person may only queue a job
--    * for the request that is linked to that ticket (portal_links / mcc_links), or to a ticket merged into it (the link
--      stays on the merged ticket: 14 real replies of 21 Nov – 7 Dec were sent that way),
--    * with files from that job's own upload folder (hd/portal/<job id>/…) – never another ticket's documents,
--    * under their own name: created_by, job.agent and job.agentEmail are set from their profile (the audit cannot be forged).
--    The server (no signed-in user) is not checked. Dry run and the live-requests list stay checked by the server (bridgeJobs).
-- 2) the "closed automatically" marker (_autoClosed) let anyone close: from now on a person who is not a Supervisor / Admin
--    may use it only on a ticket that really got its 2 reminders (the app's automatic close needs them anyway; a customer
--    message is not checked here, because out-of-office and other automatic mail must not block it). A close the server
--    writes (no signed-in user) is not checked.
-- Undo: drop trigger portal_outbox_guard on public.portal_outbox;  (ticket_is_or_merged_into can stay)
--       and re-run the events_close_guard of 20261129090000_close_smo_savings.sql.
-- Checked before release (12 Dec): replaying the 1,277 jobs people queued in the last 30 days, only one would be refused –
-- a cancelled job for test request 990002 that has no link.

-- is p_from the ticket p_to itself, or merged into it (directly or through up to 5 merges)?
create or replace function public.ticket_is_or_merged_into(p_from text, p_to text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v text := p_from;
begin
  for i in 1..6 loop
    if v = p_to then return true; end if;
    select d->>'into' into v from events where type = 'merge' and t = v order by ts desc limit 1;
    exit when v is null;
  end loop;
  return false;
end $$;
revoke all on function public.ticket_is_or_merged_into(text, text) from public, anon, authenticated;

create or replace function public.portal_outbox_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare p record; v_att jsonb; v_mcc boolean;
begin
  if auth.uid() is null then return new; end if;   -- the server
  select id, coalesce(nullif(trim(name), ''), email) as name, email into p from profiles where id = auth.uid() and active;
  if p.id is null then raise exception 'Only an active team member can send to the portal'; end if;
  if jsonb_typeof(new.job) is distinct from 'object' then raise exception 'Not queued: the reply is empty'; end if;
  v_mcc := coalesce(new.job->>'kind', '') = 'mcc';   -- a portal job has no kind: never NULL here, or both checks are skipped
  if v_mcc and not exists (select 1 from mcc_links where request_no = new.request_id and ticket_is_or_merged_into(ticket, new.ticket)) then
    raise exception 'Not queued: Call Center request % is not linked to %', new.request_id, new.ticket;
  elsif not v_mcc and not exists (select 1 from portal_links where request_id = new.request_id and ticket_is_or_merged_into(ticket, new.ticket)) then
    raise exception 'Not queued: portal request % is not linked to %', new.request_id, new.ticket;
  end if;
  v_att := coalesce(new.job->'attachments', '[]'::jsonb);
  if jsonb_typeof(v_att) <> 'array' or exists (select 1 from jsonb_array_elements(v_att) a
       where jsonb_typeof(a) <> 'string' or a #>> '{}' not like 'hd/portal/' || new.id || '/%' or a #>> '{}' like '%..%') then
    raise exception 'Not queued: a file is not from this reply';
  end if;
  new.created_by := auth.uid();
  new.job := new.job || jsonb_build_object('agent', p.name, 'agentEmail', coalesce(p.email, ''));
  return new;
end $$;
drop trigger if exists portal_outbox_guard on public.portal_outbox;
create trigger portal_outbox_guard before insert on public.portal_outbox for each row execute function public.portal_outbox_guard();

create or replace function public.events_close_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  if new.type = 'update' and new.d->>'status' = 'Closed' and auth.uid() is not null
     and not exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor')) then
    if not (new.d ? '_autoClosed') then
      raise exception 'Only a Supervisor or Admin can close a ticket – send the decision instead (it closes by itself)';
    end if;
    select count(*) into v_n from events where t = new.t and type = 'msg.out' and coalesce(d->>'reminder', '') not in ('', 'false', '0');
    if v_n < 2 then
      raise exception 'This ticket cannot close automatically (it did not get its 2 reminders) – a Supervisor or Admin can close it';
    end if;
  end if;
  return new;
end $$;
