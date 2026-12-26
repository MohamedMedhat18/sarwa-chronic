-- 26 Dec 2026 (23b, help desk audit step 2): a ticket must not close itself because of an email that never went out.
-- Two functions are replaced (same names, same arguments, same rights). No table, no event and no ticket is changed; both changes
-- only make fewer tickets close by themselves, except the WhatsApp rule in 2), which is only for tickets answered from 27 Dec on.
--
-- 1) events_close_guard (from 20261212150000_outbox_close_guards.sql; everything else in it is the same): a reminder counts only
--    when its email did not fail and was not cancelled, once per email, and only since the pending reason was last changed.
-- 2) answered_due (from 20261208100000_answered_means_answered.sql):
--    * a reply that failed or was cancelled is not a reply (every ticket),
--    * a ticket reopened by a merge (merge event with reopen = true), or by a client message on a ticket merged into it
--      (msg.in with mergeAware = true), is not Answered any more,
--    * only for tickets answered from 27 Dec 2026 on: a forward, a new email to somebody else, an email only to SMO / the Approval
--      team is not a reply to the client (it is the reply to a message the Approval team wrote); a WhatsApp / SMS that went out is, when the client wrote on WhatsApp (as in the app).
-- Undo: re-run the two functions from the two files named above.

create or replace function public.events_close_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  if new.type = 'update' and new.d->>'status' = 'Closed' and auth.uid() is not null
     and not exists (select 1 from profiles where id = auth.uid() and active and role in ('admin', 'supervisor')) then
    if not (new.d ? '_autoClosed') then
      raise exception 'Only a Supervisor or Admin can close a ticket – send the decision instead (it closes by itself)';
    end if;
    select count(distinct coalesce(r.d->>'outId', r.id)) into v_n from events r
     where r.t = new.t and r.type = 'msg.out' and coalesce(r.d->>'reminder', '') not in ('', 'false', '0')
       and r.ts >= coalesce((select max(u.ts) from events u where u.t = new.t and u.type = 'update' and u.d ? '_pendingSince'), '-infinity'::timestamptz)
       and (not exists (select 1 from events s where s.t = new.t and s.type = 'out.status' and s.d->>'outId' = r.d->>'outId' and s.d->>'status' in ('error', 'cancelled', 'dead'))
            or exists (select 1 from events s where s.t = new.t and s.type = 'out.status' and s.d->>'outId' = r.d->>'outId' and s.d->>'status' = 'sent'));
    if v_n < 2 then
      raise exception 'This ticket cannot close automatically (it did not get its 2 reminders) – a Supervisor or Admin can close it';
    end if;
  end if;
  return new;
end $$;

create or replace function public.answered_due(p_since timestamptz, p_days int default 3)
returns table (ticket text, answered_at timestamptz) language sql stable security definer set search_path = public as $$
  with recursive st as (select distinct on (t) t, ts, d->>'status' s from events where type in ('ticket.create', 'update') and d ? 'status' and ts >= p_since - interval '1 day' order by t, ts desc, id desc),
  mg as (select t, d->>'into' as i, ts, coalesce(d->>'reopen', '') = 'true' as reopen from events where type = 'merge'),
  fam as (   -- root = an Answered ticket, n = itself and every ticket merged into it, also through another merge
    select st.t as root, st.t as n from st where st.s = 'Resolved' and st.ts >= p_since
    union
    select fam.root, mg.t from fam join mg on mg.i = fam.n)
  select st.t, st.ts from st
  where st.s = 'Resolved' and st.ts >= p_since
    and not exists (select 1 from mg g where g.t = st.t)
    and not exists (select 1 from mg g join fam f on f.n = g.i where f.root = st.t and g.reopen and g.ts > st.ts)
    and not exists (select 1 from fam f join events m on m.t = f.n and m.type = 'msg.in' where f.root = st.t and f.n <> st.t and m.ts > st.ts and coalesce(m.d->>'mergeAware', '') = 'true'
          and exists (select 1 from mg g where g.t = f.n and g.ts < m.ts)
          and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'historical')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false))
    and not exists (select 1 from events c where c.t = st.t and c.type = 'ticket.create' and (c.d->>'source' = 'callcenter' or jsonb_typeof(c.d->'mcc') = 'object'))
    and not exists (select 1 from events m where m.t = st.t and m.type = 'msg.in' and m.ts > st.ts and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false))
    and (
      exists (select 1 from events c where c.t = st.t and ((c.type = 'ticket.create' and c.d->>'source' = 'portal') or c.type = 'portal.link'))
      or exists (select 1 from events u where u.t = st.t and u.type = 'update' and coalesce(u.d->>'_noReplyWhy', '') <> '')
      or not exists (
        select 1 from events m
        where m.t = st.t and m.type = 'msg.in'
          and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false) and not coalesce((m.d->>'historical')::boolean, false)
          and lower(coalesce(m.d->>'fromEmail', '')) <> 'chronic@sarwa.life' and lower(coalesce(m.d->>'fromEmail', '')) not like '%@healpath.care'
          and not exists (
            select 1 from events o
            where o.t = st.t and o.type = 'msg.out' and not coalesce((o.d->>'auto')::boolean, false)
              and (case when coalesce((o.d->>'outlook')::boolean, false) then coalesce(nullif(o.d->>'date', '')::timestamptz, o.ts) else o.ts end)
                  > coalesce(nullif(m.d->>'date', '')::timestamptz, m.ts)
              -- it did not fail ("sent" wins over an earlier error, as in the app)
              and (not exists (select 1 from events s where s.t = st.t and s.type = 'out.status' and s.d->>'outId' = o.d->>'outId' and s.d->>'status' in ('error', 'cancelled', 'dead'))
                   or exists (select 1 from events s where s.t = st.t and s.type = 'out.status' and s.d->>'outId' = o.d->>'outId' and s.d->>'status' = 'sent'))
              -- it went to the client (tickets answered from 27 Dec on)
              and (st.ts < '2026-12-27 00:00:00+02'::timestamptz or not (
                coalesce((o.d->>'forward')::boolean, false) or coalesce((o.d->>'newEmail')::boolean, false) or coalesce((o.d->>'exact')::boolean, false) or coalesce((o.d->>'docreq')::boolean, false)
                or (coalesce((o.d->>'outlook')::boolean, false) and coalesce(o.d->>'subject', '') ~* '^\s*(fw|fwd|tr|wg)\s*:')
                or ((coalesce(m.d->>'fromEmail', '') = '' or position(lower(m.d->>'fromEmail') in lower(coalesce(o.d->>'cc', ''))) = 0)   -- the client in Cc has the answer
                    and lower(coalesce(m.d->>'fromEmail', '')) not like '%approval@sarwa.life%'   -- to the Approval team: it answers what they wrote, never the client
                    and coalesce(o.d->>'to', '') ~ '[^;,\s]' and not exists (select 1 from regexp_split_to_table(lower(o.d->>'to'), '[;,]') x where trim(x) <> '' and x not like '%@healpath.care%' and x not like '%approval@sarwa.life%')))))
          and not exists (   -- answered by WhatsApp / SMS: it went out, and the client's last message before it came by WhatsApp
            select 1 from events w
            where st.ts >= '2026-12-27 00:00:00+02'::timestamptz and w.t = st.t and w.type = 'msg.sms' and not coalesce((w.d->>'bot')::boolean, false) and not coalesce((w.d->>'auto')::boolean, false)
              and w.ts > coalesce(nullif(m.d->>'date', '')::timestamptz, m.ts)
              and coalesce((select s.d->>'state' from events s where s.t = st.t and s.type = 'msg.sms.state' and s.d->>'ref' = w.id order by s.ts desc, s.id desc limit 1),
                           w.d->>'state', case when w.d->>'via' = 'direct' then 'sent' else '' end) ~* '^(sent|delivered|read)$'
              and (exists (select 1 from events c where c.t = st.t and c.type = 'ticket.create' and coalesce((c.d->>'waThread')::boolean, false))
                   or coalesce((select i.d->>'wa' from events i where i.t = st.t and i.type = 'msg.in' and coalesce(nullif(i.d->>'date', '')::timestamptz, i.ts) <= w.ts
                                order by coalesce(nullif(i.d->>'date', '')::timestamptz, i.ts) desc limit 1), '') = 'true')))
    )
    and (select count(*) from generate_series((st.ts at time zone 'Africa/Cairo')::date + 1, (now() at time zone 'Africa/Cairo')::date, interval '1 day') g(day)
         where extract(dow from g.day) not in (5, 6)) >= p_days
  order by st.ts limit 50
$$;
revoke all on function public.answered_due(timestamptz, int) from public, anon, authenticated;
