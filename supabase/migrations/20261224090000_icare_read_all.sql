-- 19 Dec 2026 (release 20b): i-CARE reads every chronic member (approved by the owner on 19 Dec 2026).
-- Read-only, as before: the Administrative Info (limits), the cover and the Snapshot (what was approved lately and at which
-- pharmacy). Never Enter Claim, never a submit.
--   • a priority on the queue: 3 = a delivery case the member agreed to (fresh limits before the pharmacy), 2 = a member with
--     items ready to dispense this month, 1 = every other chronic member; ticket and PSP jobs still go first (portal icare_next)
--   • dlv_icare_refill(): keeps the queue filled with the chronic members not read for 30 days (each member once a month)
--   • when a case is agreed and its read is older than 3 days, a read is asked (or the waiting one moved to the front)

alter table public.icare_queue add column if not exists prio int not null default 0;
create index if not exists icare_queue_pick on public.icare_queue (prio desc, requested_at) where status in ('queued', 'taken') and ticket = '';

-- the reads already waiting (the 18 Dec delivery batch): members with items ready first
update public.icare_queue q set prio = case when exists (select 1 from chronic_member m where m.member = q.member and m.ready + m.partial > 0) then 2 else 1 end
where q.status = 'queued' and q.ticket = '' and q.prio = 0;

create or replace function public.dlv_icare_refill(p_limit int default 500) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with c as (
    select m.member, case when m.ready + m.partial > 0 then 2 else 1 end prio
    from chronic_member m left join member_icare i on i.member = m.member
    where m.risk_carrier = any((select public.dlv_carriers())::text[])
      and m.member ~ '^\d{6,10}$'
      and (m.contract_expiry is null or m.contract_expiry >= current_date)
      and (i.read_at is null or i.read_at < now() - interval '30 days')
      and not exists (select 1 from icare_queue q where q.member = m.member and q.ticket = ''
                      and (q.status in ('queued', 'taken') or (q.status in ('done', 'notfound') and q.requested_at > now() - interval '30 days')))
      and (select count(*) from icare_queue q where q.member = m.member and q.ticket = '' and q.status = 'error' and q.requested_at > now() - interval '7 days') < 3
    order by 2 desc, i.read_at nulls first, m.member
    limit greatest(1, least(coalesce(p_limit, 500), 2000)))
  insert into icare_queue (ticket, member, requested_by, prio)
  select '', c.member, 'i-CARE read – all chronic (monthly)', c.prio from c
  on conflict do nothing;
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.dlv_icare_refill(int) from public, anon, authenticated;

-- a case the member agreed to: fresh limits and the dispensing pharmacy before it goes to the pharmacy
create or replace function public.dlv_case_icare_read() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.stage is not distinct from old.stage or new.stage not in ('agreed', 'details_confirmed') then return null; end if;
  if exists (select 1 from member_icare i where i.member = new.member and i.read_at > now() - interval '3 days') then return null; end if;
  update icare_queue set prio = 3 where member = new.member and ticket = '' and status = 'queued' and prio < 3;
  if not found then
    insert into icare_queue (ticket, member, requested_by, prio) values ('', new.member, 'delivery case #' || new.id || ' agreed – fresh limits', 3)
    on conflict do nothing;
  end if;
  return null;
exception when others then
  raise warning 'i-CARE read not asked for case %: %', new.id, sqlerrm;
  return null;
end $$;
drop trigger if exists dlv_case_icare_read on public.dlv_case;
create trigger dlv_case_icare_read after update of stage on public.dlv_case for each row execute function public.dlv_case_icare_read();

-- a read a person asks for (Delivery cycle "Read in i-CARE", the case window "Read now") goes to the front of the chronic reads
create or replace function public.dlv_icare_ask(p_members text[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int; who text; up int;
begin
  if not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin asks for i-CARE reads'; end if;
  select name into who from profiles where id = auth.uid();
  update icare_queue set prio = 3 where ticket = '' and status = 'queued' and prio < 3
    and member in (select distinct trim(x) from unnest(coalesce(p_members, '{}')) x);
  get diagnostics up = row_count;
  insert into icare_queue (ticket, member, requested_by, prio)
  select '', m, 'Delivery cycle – ' || coalesce(who, ''), 3
  from (select distinct trim(x) m from unnest(coalesce(p_members, '{}')) x) s
  where m ~ '^\d{6,10}$' and m !~ '^0+$'
  limit 500
  on conflict do nothing;
  get diagnostics n = row_count; return n + up;
end $$;
revoke all on function public.dlv_icare_ask(text[]) from public, anon;
grant execute on function public.dlv_icare_ask(text[]) to authenticated;
