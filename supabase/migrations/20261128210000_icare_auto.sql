-- i-CARE reader every 10 minutes without anyone opening the app (28 Nov 2026).
-- The open tickets whose member should be read now: a usable card (in the GlobeMed files, confirmed by a person, from the Portal,
-- read from the claim form, or found with high confidence) that was never read or was read more than 24 hours ago.
-- Not asked again: a job already waiting; read / not found in the last 24 h; a failure is retried after 1, 2, 4 h and then left
-- alone (3 failures in 3 days – the ticket shows the reason). Read only; called by the server only.
create or replace function public.icare_due(p_limit int default 40)
returns table (ticket text, member text, why text, basis text) language sql stable security definer set search_path = public as $$
  with tk as (select t, coalesce(d->>'source', 'email') src from events where type = 'ticket.create' and ts > now() - interval '120 days'
              and not coalesce((d->>'historical')::boolean, false) and coalesce(d->>'source', '') <> 'callcenter'),
  mem as (select distinct on (e.t) e.t, coalesce(e.d->>'member', '') m, e.type, coalesce(e.d->>'_memberWhy', e.d->>'memberWhy', '') why,
            coalesce((e.d->>'_memberAuto')::boolean, e.type = 'ticket.create') auto
          from events e join tk on tk.t = e.t where e.type in ('ticket.create', 'update') and e.d ? 'member' order by e.t, e.ts desc, e.id desc),
  st as (select distinct on (e.t) e.t, coalesce(e.d->>'status', 'Open') s from events e join tk on tk.t = e.t
         where e.type in ('ticket.create', 'update') and e.d ? 'status' order by e.t, e.ts desc, e.id desc),
  cf as (select distinct on (e.t) e.t, e.d->'_memberConfirm'->>'no' c from events e join tk on tk.t = e.t
         where e.type = 'update' and e.d ? '_memberConfirm' order by e.t, e.ts desc, e.id desc),
  ic as (select distinct on (e.t) e.t, e.ts, e.d->'admin'->>'individual' ind from events e join tk on tk.t = e.t where e.type = 'icare.check' order by e.t, e.ts desc),
  c as (
    select tk.t, mem.m, case when ic.ts is null then 'never read' else 'read more than 24 h ago' end why,
      case when coalesce(cf.c = mem.m, false) then 'confirmed by a person'
           when exists (select 1 from member_meds mm where mm.member = mem.m) then 'in the GlobeMed files'
           when mem.type = 'update' and not mem.auto then 'set by a person'
           when tk.src = 'portal' then 'from the Portal'
           when mem.why ~* 'form \(AI|high confidence' then 'form / high confidence'
           else '' end basis, coalesce(ic.ts, 'epoch'::timestamptz) last_read
    from tk join mem on mem.t = tk.t join st on st.t = tk.t left join cf on cf.t = tk.t left join ic on ic.t = tk.t
    where st.s not in ('Closed', 'Resolved') and mem.m ~ '^\d{6,10}$' and mem.m !~ '^0+$'
      and not exists (select 1 from events g where g.type = 'merge' and g.t = tk.t)
      and not coalesce(ic.ind = mem.m and ic.ts > now() - interval '24 hours', false)
      and not exists (select 1 from contract_info ci where ci.contract = mem.m or ci.policy_no = mem.m))
  select c.t, c.m, c.why, c.basis from c
  where c.basis <> ''
    and not exists (select 1 from icare_queue q where q.ticket = c.t and q.member = c.m and (q.status in ('queued', 'taken')
                    or (q.status in ('done', 'notfound') and q.requested_at > now() - interval '24 hours')))
    and (select count(*) from icare_queue q where q.ticket = c.t and q.member = c.m and q.status = 'error' and q.requested_at > now() - interval '3 days') < 3
    and not exists (select 1 from icare_queue q where q.ticket = c.t and q.member = c.m and q.status = 'error'
                    and q.done_at > now() - make_interval(hours => (1 << least(2, greatest(0, (select count(*)::int - 1 from icare_queue q2 where q2.ticket = c.t and q2.member = c.m and q2.status = 'error' and q2.requested_at > now() - interval '3 days'))))))
  order by c.last_read, c.t
  limit greatest(1, least(p_limit, 100))
$$;
revoke all on function public.icare_due(int) from public, anon, authenticated;
