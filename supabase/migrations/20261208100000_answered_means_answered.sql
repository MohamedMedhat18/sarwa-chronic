-- 8 Dec 2026: "Answered" must mean answered.
-- In 14 days 23 email tickets got a decision (status Resolved = "Answered") with no reply email ever sent, and then closed by
-- themselves after 3 working days. From now on an Answered ticket closes by itself only when
--   * a reply (from the helpdesk or from Outlook) follows the last non-automatic email on the ticket, or
--   * somebody recorded why no reply email was needed (update field _noReplyWhy, asked by the app), or
--   * it is a portal request (answered through the portal).
-- Any other Answered ticket stays Answered and shows in the app's list "Finished without a reply" until a person decides.
-- Nothing is changed on existing tickets; this only narrows which tickets the automatic close takes.
create or replace function public.answered_due(p_since timestamptz, p_days int default 3)
returns table (ticket text, answered_at timestamptz) language sql stable security definer set search_path = public as $$
  with st as (select distinct on (t) t, ts, d->>'status' s from events where type in ('ticket.create', 'update') and d ? 'status' and ts >= p_since - interval '1 day' order by t, ts desc, id desc)
  select st.t, st.ts from st
  where st.s = 'Resolved' and st.ts >= p_since
    and not exists (select 1 from events g where g.t = st.t and g.type = 'merge')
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
                  > coalesce(nullif(m.d->>'date', '')::timestamptz, m.ts)))
    )
    and (select count(*) from generate_series((st.ts at time zone 'Africa/Cairo')::date + 1, (now() at time zone 'Africa/Cairo')::date, interval '1 day') g(day)
         where extract(dow from g.day) not in (5, 6)) >= p_days
  order by st.ts limit 50
$$;
revoke all on function public.answered_due(timestamptz, int) from public, anon, authenticated;
