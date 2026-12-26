-- 26 Dec 2026 (CHR-003700 step 6): splitting a ticket that holds two people. This file only adds the tools – it splits nothing.
--   * split_ticket(): copies the second person's rows to a new ticket (same time, same person who did it; id = old id + "s") and writes a
--     "split" event on the old ticket with the ids that are not shown there any more. No event is changed or deleted, nothing is sent.
--     It refuses when anything is not exactly as planned (another sender among the rows, a reply still on its way, a Portal ticket…).
--   * split_ticket_undo(): the old rows show again, the copies do not, and the new ticket is merged into the old one.
--   * split_skip(): the ids that do not count on their ticket. The app has the same rule (splitParts in index.html).
--     An undo is final: that ticket cannot be split again by this function (a trial belongs in begin … rollback, never in an undo).
--   * answered_due, cost_avoided, mail_sender_level, mail_join_report, icare_due and img_lib_learn are the same functions with that one rule added.
--     Without a split they give the same result as before.
-- Undo of this file: drop trigger events_split_guard on public.events; and re-run the six functions of the earlier files.

create index if not exists events_split on public.events (type, t) where type in ('split', 'split.undo');

create or replace function public.split_skip(p_tickets text[] default null) returns table (t text, id text)
language sql stable security invoker set search_path = public as $$
  with s as (select e.id, e.t, e.d, exists (select 1 from events u where u.type = 'split.undo' and u.d->>'ref' = e.id) as undone
               from events e where e.type = 'split' and (p_tickets is null or e.t = any (p_tickets) or e.d->>'to' = any (p_tickets)))
  select s.t, x.id from s cross join lateral jsonb_array_elements_text(coalesce(s.d->'ids', '[]')) x(id) where not s.undone
  union select s.t, x.id from s cross join lateral jsonb_array_elements_text(coalesce(s.d->'blank', '[]')) x(id) where s.undone
  union select c.t, c.id from s join events c on c.t = s.d->>'to' and c.d->>'split' = s.id and c.d ? 'splitOf' where s.undone
$$;
revoke all on function public.split_skip(text[]) from public, anon;
grant execute on function public.split_skip(text[]) to authenticated, service_role;

-- a browser never writes these rows
create or replace function public.events_split_guard() returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if current_user = 'authenticated' then raise exception 'A ticket can only be split in the database'; end if;
  return new;
end $$;
drop trigger if exists events_split_guard on public.events;
create trigger events_split_guard before insert on public.events for each row
  when (new.type in ('split', 'split.undo') or new.d ? 'splitOf') execute function public.events_split_guard();

-- p_move: shown on the new ticket only · p_both: on both · p_hide: on neither (kept in the database) · p_count: the events of the ticket when it was planned
create or replace function public.split_ticket(p_from text, p_move text[], p_both text[], p_hide text[], p_count int, p_why text, p_by text, p_close boolean default false, p_blank boolean default false)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare v_all text[] := p_move || coalesce(p_both, '{}') || coalesce(p_hide, '{}'); v_copy text[] := p_move || coalesce(p_both, '{}');
  v_old jsonb; v_first events; v_no text; v_seq bigint; v_who text; v_n int; v_split text; v_blank text; v_at timestamptz := clock_timestamp();
  c_id constant text := 'YYYYMMDDHH24MISSMS';
begin
  perform pg_advisory_xact_lock(hashtext('split ' || p_from));
  lock table events in share row exclusive mode;   -- nothing may arrive between the check and the copy
  if coalesce(array_length(p_move, 1), 0) = 0 or coalesce(p_why, '') = '' or coalesce(p_by, '') = '' then raise exception 'split: rows, reason and name are needed'; end if;
  if (select count(distinct x) from unnest(v_all) x) <> array_length(v_all, 1) then raise exception 'split: a row is named twice'; end if;
  select count(*) into v_n from events where t = p_from and type <> 'view';
  if v_n <> p_count then raise exception 'split: % has % rows now, the plan was made with %', p_from, v_n, p_count; end if;
  select count(*) into v_n from events where t = p_from and id = any (v_all);
  if v_n <> array_length(v_all, 1) then raise exception 'split: % of % rows are on %', v_n, array_length(v_all, 1), p_from; end if;
  if exists (select 1 from events where id = any (v_all) and (id !~ '^[0-9]{6,20}_[a-z0-9]{3,11}$' or type not in ('msg.in', 'msg.out', 'out.status', 'msg.recips', 'update', 'att.add', 'att.fix', 'att.check', 'att.cloud', 'ai.read'))) then raise exception 'split: a row of a kind that cannot be moved'; end if;
  if exists (select 1 from events u where u.type = 'split.undo' and u.t = p_from) then raise exception 'split: this ticket was split and undone before – it cannot be split again'; end if;
  if exists (select 1 from events where id = any (select x || 's' from unnest(v_all) x)) or exists (select 1 from split_skip(array[p_from]) k where k.id = any (v_all)) then raise exception 'split: already split'; end if;
  select d into v_old from events where t = p_from and type = 'ticket.create';
  if v_old is null or coalesce(v_old->>'source', 'email') <> 'email' or exists (select 1 from events where t = p_from and type in ('portal.link', 'merge')) or exists (select 1 from events where type = 'merge' and d->>'into' = p_from)
     or exists (select 1 from portal_links where ticket = p_from) then raise exception 'split: only a plain email ticket, not merged'; end if;
  -- one person moves, and none of their emails stays
  select * into v_first from events where id = any (p_move) and type = 'msg.in' order by ts, id limit 1;
  v_who := lower(btrim(coalesce(v_first.d->>'fromEmail', '')));
  if v_who !~ '^[^@[:space:]]+@[^@[:space:]]+$' or v_who = lower(btrim(coalesce(v_old->'requester'->>'email', ''))) then raise exception 'split: the first moved email must come from the other person'; end if;
  if exists (select 1 from events where t = p_from and type = 'msg.in' and (lower(btrim(coalesce(d->>'fromEmail', ''))) = v_who) <> (id = any (p_move))) then raise exception 'split: the moved emails are not exactly the emails of one person'; end if;
  if exists (select 1 from events where id = any (coalesce(p_both, '{}') || coalesce(p_hide, '{}')) and type = 'msg.in') then raise exception 'split: an email belongs to one ticket'; end if;
  if exists (select 1 from events where id = any (p_move) and type = 'msg.out' and position(v_who in lower(coalesce(d->>'to', ''))) = 0
     -- an old reply from Outlook holds only the name in "To": then the name must be theirs and the quoted email below must be theirs
     and not (position('@' in coalesce(d->>'to', '')) = 0 and btrim(coalesce(v_first.d->>'fromName', '')) <> '' and position(lower(btrim(v_first.d->>'fromName')) in lower(d->>'to')) > 0
              and position(v_who in lower(coalesce(d->>'text', ''))) > 0)) then raise exception 'split: a moved reply was not sent to that person'; end if;
  if exists (select 1 from events e where e.t = p_from and e.type = 'msg.out' and position(v_who in lower(concat_ws(' ', e.d->>'to', e.d->>'cc', e.d->>'bcc', (e.d->'recips')::text))) > 0 and e.id <> all (v_all)) then raise exception 'split: a reply to that person would stay behind'; end if;
  if exists (select 1 from events e where e.id = any (coalesce(p_both, '{}')) and e.type = 'msg.out' and (position(v_who in lower(concat_ws(' ', e.d->>'to', e.d->>'cc'))) = 0 or position(lower(btrim(coalesce(v_old->'requester'->>'email', '-'))) in lower(concat_ws(' ', e.d->>'to', e.d->>'cc'))) = 0)) then raise exception 'split: a reply on both tickets must have gone to both people'; end if;
  if exists (select 1 from events e where e.id = any (p_move) and e.type = 'msg.out' and exists (select 1 from outbox o where o.id = e.d->>'outId' and o.status <> 'sent')) then raise exception 'split: a moved reply is not sent yet'; end if;
  if exists (select 1 from events e where e.t = p_from and e.type = 'out.status' and ((e.id = any (p_move)) <> exists (select 1 from events o where o.id = any (p_move) and o.type = 'msg.out' and o.d->>'outId' = e.d->>'outId') or (e.id = any (coalesce(p_both, '{}'))) <> exists (select 1 from events o where o.id = any (coalesce(p_both, '{}')) and o.type = 'msg.out' and o.d->>'outId' = e.d->>'outId'))) then raise exception 'split: a reply and its sending result must stay together'; end if;
  -- rows that follow an email: its files (by d.msg, else by its Message-ID) and its corrected To / Cc (by Message-ID or key)
  if exists (select 1 from events e where e.t = p_from and e.type in ('att.add', 'att.fix', 'att.check', 'att.cloud', 'msg.recips')
       and (e.id = any (p_move)) <> exists (select 1 from events m where m.t = p_from and m.type = 'msg.in' and m.id = any (p_move)
         and (m.id = e.d->>'msg' or (not exists (select 1 from events y where y.t = p_from and y.id = e.d->>'msg')
              and ((coalesce(e.d->>'mid', '') <> '' and lower(btrim(e.d->>'mid', ' <>')) = lower(btrim(coalesce(m.d->>'mid', ''), ' <>'))) or (e.type = 'msg.recips' and coalesce(e.d->>'key', '') <> '' and e.d->>'key' = m.d->>'key')))))) then raise exception 'split: a file and its email must stay together'; end if;

  v_seq := nextval('public.ticket_seq'); v_no := 'CHR-' || lpad(v_seq::text, 6, '0');
  v_split := to_char(v_at at time zone 'UTC', c_id) || '_' || substr(md5(random()::text), 1, 6);
  insert into events (id, ts, actor, pc, type, t, d) values (to_char((v_first.ts - interval '1 second') at time zone 'UTC', c_id) || '_' || substr(md5(random()::text), 1, 6), v_first.ts - interval '1 second', p_by, 'split', 'ticket.create', v_no,
    jsonb_strip_nulls(jsonb_build_object('no', v_no, 'seq', v_seq, 'source', 'email', 'subject', v_first.d->>'subject', 'requester', jsonb_build_object('name', coalesce(v_first.d->>'fromName', ''), 'email', v_first.d->>'fromEmail'),
      'status', 'Open', 'priority', v_old->>'priority', 'type', v_old->>'type', 'group', v_old->>'group', 'lang', v_old->>'lang', 'createdAt', coalesce(nullif(v_first.d->>'date', ''), to_char(v_first.ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      'fromKey', v_first.d->>'key', 'splitFrom', p_from, 'split', v_split)));
  insert into events (id, ts, actor, pc, type, t, d)
    select e.id || 's', e.ts, e.actor, e.pc, e.type, v_no,
      (case when e.type = 'msg.in' then e.d - 'senderNew' else e.d end) || jsonb_build_object('split', v_split, 'splitOf', e.id)
      || case when e.id = v_first.id then '{"initial": true}'::jsonb else '{}'::jsonb end
      || case when e.d->>'msg' = any (v_copy) then jsonb_build_object('msg', (e.d->>'msg') || 's') else '{}'::jsonb end
    from events e where e.id = any (v_copy) order by e.ts, e.id;
  get diagnostics v_n = row_count;
  if p_blank then
    v_blank := to_char(v_at at time zone 'UTC', c_id) || '_' || substr(md5(random()::text), 1, 6);
    insert into events (id, ts, actor, pc, type, t, d) values (v_blank, v_at, p_by, 'split', 'update', p_from, '{"member": "", "memberName": "", "mobile": ""}');
  end if;
  insert into events (id, ts, actor, pc, type, t, d) values (v_split, v_at + interval '1 millisecond', p_by, 'split', 'split', p_from,
    jsonb_build_object('to', v_no, 'ids', to_jsonb(p_move || coalesce(p_hide, '{}')), 'both', to_jsonb(coalesce(p_both, '{}')), 'blank', case when v_blank is null then '[]'::jsonb else jsonb_build_array(v_blank) end, 'why', p_why));
  if p_close then
    insert into events (id, ts, actor, pc, type, t, d) values (to_char(v_at at time zone 'UTC', c_id) || '_' || substr(md5(random()::text), 1, 6), v_at, p_by, 'split', 'update', v_no, '{"status": "Closed"}');
  end if;
  insert into events (id, ts, actor, pc, type, t, d)
    select to_char(v_at at time zone 'UTC', c_id) || '_' || substr(md5(random()::text), 1, 6), v_at + interval '2 milliseconds', p_by, 'split', 'note', x.t, jsonb_build_object('auto', true, 'html', x.h)
    from (values (p_from, 'Another person''s emails were in this ticket. They are now in ' || v_no || '. Nothing was deleted and nothing was sent.'),
                 (v_no, 'This ticket was split from ' || p_from || ': these emails belong to another person. Times and files are the original ones; nothing was sent.')) x(t, h);
  return jsonb_build_object('ticket', v_no, 'split', v_split, 'copied', v_n);
end $$;
revoke all on function public.split_ticket(text, text[], text[], text[], int, text, text, boolean, boolean) from public, anon, authenticated, service_role;

create or replace function public.split_ticket_undo(p_split text, p_why text, p_by text) returns text language plpgsql security invoker set search_path = public as $$
declare v events; v_to text; v_open boolean; v_at timestamptz := clock_timestamp(); v_id text := to_char(clock_timestamp() at time zone 'UTC', 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text), 1, 5);
begin
  select * into v from events where id = p_split and type = 'split' for update;
  if v.id is null then raise exception 'split undo: no such split'; end if;
  if exists (select 1 from events where type = 'split.undo' and d->>'ref' = p_split) then raise exception 'split undo: already undone'; end if;
  if exists (select 1 from events where type = 'merge' and t in (v.t, v.d->>'to')) then raise exception 'split undo: one of the tickets was merged since then'; end if;
  -- an email that came to the new ticket after the split and nobody answered: the old ticket opens again with it
  v_to := v.d->>'to';
  select exists (select 1 from events m where m.t = v_to and m.type = 'msg.in' and not m.d ? 'splitOf' and coalesce(m.d->>'automated', '') <> 'true' and coalesce(m.d->>'historical', '') <> 'true' and coalesce(m.d->>'noReopen', '') <> 'true'
      and lower(coalesce(m.d->>'fromEmail', '')) !~ '^chronic@sarwa\.life$|@healpath\.care$'
      and not exists (select 1 from events o where o.t = v_to and not o.d ? 'splitOf' and o.ts > m.ts
        and ((o.type = 'update' and (o.d->>'status' in ('Resolved', 'Closed') or coalesce(o.d->>'_noReplyWhy', '') <> ''))
          or (o.type = 'msg.out' and coalesce(o.d->>'auto', '') <> 'true' and coalesce(o.d->>'forward', '') <> 'true'
              and exists (select 1 from events s where s.t = v_to and s.type = 'out.status' and s.d->>'outId' = o.d->>'outId' and s.d->>'status' = 'sent'))
          or (o.type = 'msg.out' and coalesce(o.d->>'outlook', '') = 'true')))) into v_open;
  insert into events (id, ts, actor, pc, type, t, d) values
    (v_id || 'a', v_at, p_by, 'split', 'split.undo', v.t, jsonb_build_object('ref', p_split, 'why', coalesce(p_why, ''))),
    (v_id || 'b', v_at + interval '1 millisecond', p_by, 'split', 'merge', v.d->>'to', jsonb_build_object('into', v.t) || case when v_open then '{"reopen": true}'::jsonb else '{}'::jsonb end);
  return v.t;
end $$;
revoke all on function public.split_ticket_undo(text, text, text) from public, anon, authenticated, service_role;

-- ---- the same functions, with the rows of the other ticket left out ----
create or replace function public.answered_due(p_since timestamptz, p_days int default 3)
returns table (ticket text, answered_at timestamptz) language sql stable security definer set search_path = public as $$
  with recursive
  hol as materialized (   -- the public holidays of Admin › SLA & hours as they are now (the last saved list)
    select jsonb_array_elements_text(case when jsonb_typeof(x.h) = 'array' then x.h else '[]'::jsonb end) d
    from (select d->'value'->'holidays' h from events where type = 'settings' and d->>'section' = 'hours' order by ts desc, id desc limit 1) x
  ),
  sk as materialized (select coalesce(array_agg(k.id), '{}') as ids from split_skip() k),   -- rows that belong to the other ticket of a split
  ev as not materialized (select e.* from events e where e.id <> all (coalesce((select ids from sk), '{}'))), st as (select distinct on (t) t, ts, d->>'status' s from ev where type in ('ticket.create', 'update') and d ? 'status' and ts >= p_since - interval '1 day' order by t, ts desc, id desc),
  mg as (select t, d->>'into' as i, ts, coalesce(d->>'reopen', '') = 'true' as reopen from ev where type = 'merge'),
  fam as (   -- root = an Answered ticket, n = itself and every ticket merged into it, also through another merge
    select st.t as root, st.t as n from st where st.s = 'Resolved' and st.ts >= p_since
    union
    select fam.root, mg.t from fam join mg on mg.i = fam.n)
  select st.t, st.ts from st
  where st.s = 'Resolved' and st.ts >= p_since
    and not exists (select 1 from mg g where g.t = st.t)
    and not exists (select 1 from mg g join fam f on f.n = g.i where f.root = st.t and g.reopen and g.ts > st.ts)
    and not exists (select 1 from fam f join ev m on m.t = f.n and m.type = 'msg.in' where f.root = st.t and f.n <> st.t and m.ts > st.ts and coalesce(m.d->>'mergeAware', '') = 'true'
          and exists (select 1 from mg g where g.t = f.n and g.ts < m.ts)
          and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'historical')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false))
    and not exists (select 1 from ev c where c.t = st.t and c.type = 'ticket.create' and (c.d->>'source' = 'callcenter' or jsonb_typeof(c.d->'mcc') = 'object'))
    and not exists (select 1 from ev m where m.t = st.t and m.type = 'msg.in' and m.ts > st.ts and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false))
    and (
      exists (select 1 from ev c where c.t = st.t and ((c.type = 'ticket.create' and c.d->>'source' = 'portal') or c.type = 'portal.link'))
      or exists (select 1 from ev u where u.t = st.t and u.type = 'update' and coalesce(u.d->>'_noReplyWhy', '') <> '')
      or not exists (
        select 1 from ev m
        where m.t = st.t and m.type = 'msg.in'
          and not coalesce((m.d->>'automated')::boolean, false) and not coalesce((m.d->>'noReopen')::boolean, false) and not coalesce((m.d->>'historical')::boolean, false)
          and lower(coalesce(m.d->>'fromEmail', '')) <> 'chronic@sarwa.life' and lower(coalesce(m.d->>'fromEmail', '')) not like '%@healpath.care'
          and not exists (
            select 1 from ev o
            where o.t = st.t and o.type = 'msg.out' and not coalesce((o.d->>'auto')::boolean, false)
              and (case when coalesce((o.d->>'outlook')::boolean, false) then coalesce(nullif(o.d->>'date', '')::timestamptz, o.ts) else o.ts end)
                  > coalesce(nullif(m.d->>'date', '')::timestamptz, m.ts)
              -- it did not fail ("sent" wins over an earlier error, as in the app)
              and (not exists (select 1 from ev s where s.t = st.t and s.type = 'out.status' and s.d->>'outId' = o.d->>'outId' and s.d->>'status' in ('error', 'cancelled', 'dead'))
                   or exists (select 1 from ev s where s.t = st.t and s.type = 'out.status' and s.d->>'outId' = o.d->>'outId' and s.d->>'status' = 'sent'))
              -- it went to the client (tickets answered from 27 Dec on)
              and (st.ts < '2026-12-27 00:00:00+02'::timestamptz or not (
                coalesce((o.d->>'forward')::boolean, false) or coalesce((o.d->>'newEmail')::boolean, false) or coalesce((o.d->>'exact')::boolean, false) or coalesce((o.d->>'docreq')::boolean, false)
                or (coalesce((o.d->>'outlook')::boolean, false) and coalesce(o.d->>'subject', '') ~* '^\s*(fw|fwd|tr|wg)\s*:')
                or ((coalesce(m.d->>'fromEmail', '') = '' or position(lower(m.d->>'fromEmail') in lower(coalesce(o.d->>'cc', ''))) = 0)   -- the client in Cc has the answer
                    and lower(coalesce(m.d->>'fromEmail', '')) not like '%approval@sarwa.life%'   -- to the Approval team: it answers what they wrote, never the client
                    and coalesce(o.d->>'to', '') ~ '[^;,\s]' and not exists (select 1 from regexp_split_to_table(lower(o.d->>'to'), '[;,]') x where trim(x) <> '' and x not like '%@healpath.care%' and x not like '%approval@sarwa.life%')))))
          and not exists (   -- answered by WhatsApp / SMS: it went out, and the client's last message before it came by WhatsApp
            select 1 from ev w
            where st.ts >= '2026-12-27 00:00:00+02'::timestamptz and w.t = st.t and w.type = 'msg.sms' and not coalesce((w.d->>'bot')::boolean, false) and not coalesce((w.d->>'auto')::boolean, false)
              and w.ts > coalesce(nullif(m.d->>'date', '')::timestamptz, m.ts)
              and coalesce((select s.d->>'state' from ev s where s.t = st.t and s.type = 'msg.sms.state' and s.d->>'ref' = w.id order by s.ts desc, s.id desc limit 1),
                           w.d->>'state', case when w.d->>'via' = 'direct' then 'sent' else '' end) ~* '^(sent|delivered|read)$'
              and (exists (select 1 from ev c where c.t = st.t and c.type = 'ticket.create' and coalesce((c.d->>'waThread')::boolean, false))
                   or coalesce((select i.d->>'wa' from ev i where i.t = st.t and i.type = 'msg.in' and coalesce(nullif(i.d->>'date', '')::timestamptz, i.ts) <= w.ts
                                order by coalesce(nullif(i.d->>'date', '')::timestamptz, i.ts) desc limit 1), '') = 'true')))
    )
    and (select count(*) from generate_series((st.ts at time zone 'Africa/Cairo')::date + 1, (now() at time zone 'Africa/Cairo')::date, interval '1 day') g(day)
         where extract(dow from g.day) not in (5, 6) and to_char(g.day, 'YYYY-MM-DD') not in (select d from hol)) >= p_days
  order by st.ts limit 50
$$;
revoke all on function public.answered_due(timestamptz, int) from public, anon, authenticated;

create or replace function public.cost_avoided(p_from timestamptz, p_to timestamptz)
returns table (ticket text, decided_at timestamptz, decision text, member text, holder text, code text, item text, final text, months int, monthly_cost numeric, amount numeric)
language sql stable security definer set search_path = public as $$
  with dec as (select distinct on (t) t, ts, d->>'decision' decision from events where type = 'update' and d ? 'decision' and id <> all (array(select k.id from split_skip() k)) order by t, ts desc),
  v as (select distinct on (t) t, d from events where type = 'validation' and id <> all (array(select k.id from split_skip() k)) order by t, ts desc),
  it as (
    select v.t, dec.ts decided_at, dec.decision, coalesce(nullif(v.d->>'member', ''), v.t) member, coalesce(v.d->>'holder', '') holder,
      nullif(r->>'code', '') code, coalesce(r->>'name', '') item, r->>'final' final,
      least(12, greatest(1, coalesce(case when r->>'months' ~ '^\d+$' then (r->>'months')::int end, case when v.d->>'months' ~ '^\d+$' then (v.d->>'months')::int end, 1))) months
    from dec join v on v.t = dec.t cross join lateral jsonb_array_elements(coalesce(v.d->'result', '[]')) r
    where dec.decision in ('Approved', 'Partially approved', 'Rejected') and dec.ts >= p_from and dec.ts < p_to
      and r->>'final' in ('NOT_COVERED', 'NOT_COVERED_DX', 'NOT_JUSTIFIED')
      and not exists (select 1 from events g where g.t = v.t and g.type = 'merge')),
  dd as (select distinct on (member, coalesce(code, lower(item)), extract(year from decided_at)) * from it order by member, coalesce(code, lower(item)), extract(year from decided_at), decided_at desc)
  select dd.t, dd.decided_at, dd.decision, dd.member, dd.holder, dd.code, dd.item, dd.final, dd.months, mc.monthly_cost, round(mc.monthly_cost * dd.months, 2)
  from dd left join med_cost mc on mc.med_code = dd.code
$$;

create or replace function public.mail_sender_level(p_ticket text, p_from text, p_key text default '', p_before timestamptz default null)
returns text language plpgsql stable security invoker set search_path = public as $$
declare v_from text := mail_addr(p_from); v_dom text := split_part(v_from, '@', 2); v_known boolean; v_company boolean;
begin
  with recursive up(no) as (
      select p_ticket union select m.d->>'into' from events m join up on m.t = up.no where m.type = 'merge' and m.d->>'into' is not null),
    fam(no) as (select no from up union select m.t from events m join fam on m.d->>'into' = fam.no where m.type = 'merge'),
    seen as (
      select concat_ws(' ', e.d->'requester'->>'email', e.d->>'fromEmail', e.d->>'to', e.d->>'cc', e.d->>'bcc', (e.d->'recips')::text) as txt,
             mail_addr(e.d->'requester'->>'email') as r, mail_addr(e.d->>'fromEmail') as f
        from events e where e.t in (select no from fam) and e.id <> all (array(select k.id from split_skip(array(select no from fam)) k)) and e.type in ('ticket.create', 'msg.in', 'msg.out', 'out.status', 'msg.recips')
         and (p_before is null or e.ts < p_before)
         and not (e.type = 'msg.in' and (coalesce(e.d->>'key', '') = p_key and p_key <> ''
                  or coalesce(e.d->>'automated', '') = 'true'
                  or (coalesce(e.d->>'senderNew', '') = 'true' or (coalesce(e.d->>'threadBy', '') = 'Outlook conversation' and not (e.d ? 'join')))
                       and not exists (select 1 from events k where k.t = e.t and k.type = 'sender.check'
                       and coalesce(k.d->>'ok', '') = 'true' and mail_addr(k.d->>'email') = mail_addr(e.d->>'fromEmail'))))
         and not (e.type = 'msg.out' and coalesce(e.d->>'outlook', '') = 'true'
                  and coalesce(e.d->>'threadBy', '') in ('Outlook conversation', 'quoted ticket number', 'same subject'))),
    addr as (
      select mail_addr(x[1]) as a from seen, regexp_matches(lower(txt), '[a-z0-9_.+''%-]+@[a-z0-9_-]+(?:\.[a-z0-9_-]+)+', 'g') as x
      union select r from seen where r like '%@%' union select f from seen where f like '%@%')
  select coalesce(bool_or(a = v_from), false), coalesce(bool_or(split_part(a, '@', 2) = v_dom), false) into v_known, v_company from addr;
  if v_known then return 'known'; end if;
  if v_from ~ '@(sarwa\.(life|insurance)|globemedegypt\.com|healpath\.care)$' then return 'ours'; end if;
  if v_company and v_dom !~ '^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail)\.[a-z.]+$'
     and v_dom !~ '^((rocketmail|yandex|gmx|zoho|zohomail|tutanota)\.[a-z.]+|(mail|mac|pm|hey|qq|163|naver|link|menanet)\.(com|net|me|ru)|(tedata|internetegypt|soficom)\.(net|com)(\.eg)?)$' then return 'company'; end if;
  return 'new';
end $$;

create or replace function public.mail_join_report(p_since timestamptz) returns jsonb
language sql stable security definer set search_path = public as $$
  with m as (select t, ts, d, coalesce(d->'join'->>'how', case when coalesce(d->>'initial', '') = 'true' then 'new' else nullif(d->>'threadBy', '') end, 'ticket number') as how
               from events where type = 'msg.in' and ts >= p_since and not (d ? 'splitOf') and id <> all (array(select k.id from split_skip() k)) and coalesce(d->>'fromEmail', '') like '%@%'
                and coalesce(d->>'portal', '') in ('', 'false') and coalesce(d->>'historical', '') <> 'true'),
    j as (select * from m where how <> 'new' and coalesce(d->>'initial', '') <> 'true' 
           and (coalesce(d->>'automated', '') <> 'true' or (coalesce(d->>'subject', '') ~* '^\s*(delivery status\y(?!\s*notification)|undelivered\y(?!\s*((e-?)?mail|message))|delivery failure\s+(of|for|in)\y)'
                and coalesce(d->>'fromEmail', '') !~* '^\s*(no-?reply|do-?not-?reply|mailer-daemon|postmaster|microsoftexchange[0-9a-f]+)@')))
  select jsonb_build_object(
    'joined', (select coalesce(jsonb_object_agg(how, n), '{}'::jsonb) from (select how, count(*) as n from j group by how) x),
    'apart', (select count(*) from m where d->'join' ? 'near'),
    'waiting', (select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from j where coalesce(d->>'senderNew', '') = 'true'
                 and not exists (select 1 from events k where k.t = j.t and k.type = 'sender.check' and lower(k.d->>'email') = lower(j.d->>'fromEmail'))),
    'strangers', (select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from
                 (select t, how, mail_sender_level(t, d->>'fromEmail', coalesce(d->>'key', ''), ts) as lv from j where coalesce(d->>'senderNew', '') <> 'true') x
                 where lv = 'new' or (how in ('Outlook conversation', 'same subject') and lv <> 'known')),
    'failed', (select count(*) from m where d->>'joinCheck' = 'failed'))
$$;

create or replace function public.img_lib_learn() returns int language plpgsql security definer set search_path = public, storage as $$
declare n int;
begin
  with a as (
    select replace(o.metadata->>'eTag', '"', '') etag, (x->>'size')::bigint size, x->>'name' name, m.t,
           coalesce(nullif(c.d->>'member', ''), lower(c.d->'requester'->>'email'), m.t) who
    from events m cross join lateral jsonb_array_elements(coalesce(m.d->'atts', '[]')) x
    join storage.objects o on o.bucket_id = 'chronic' and o.name = x->>'path'
    left join events c on c.t = m.t and c.type = 'ticket.create'
    where m.type in ('msg.in', 'msg.out') and not (m.d ? 'splitOf') and m.ts > now() - interval '120 days' and coalesce(x->>'mime', '') like 'image/%'
      and coalesce((x->>'size')::bigint, 0) between 1 and 400000),
  g as (select etag, max(size) size, min(name) name, count(distinct t) tickets, count(distinct who) members from a group by etag having count(distinct t) >= 3 and count(distinct who) >= 3)
  insert into img_lib (etag, kind, source, size, name, tickets, members, by)
  select etag, 'signature', 'auto', size, name, tickets, members, 'auto (repeated in ' || tickets || ' tickets)' from g
  on conflict (etag) do update set tickets = excluded.tickets, members = excluded.members, at = now()
    where img_lib.source = 'auto';   -- a person's mark is never changed
  get diagnostics n = row_count; return n;
end $$;

create or replace function public.icare_due(p_limit int default 40)
returns table (ticket text, member text, why text, basis text) language sql stable security definer set search_path = public as $$
  with tk as (select t, coalesce(d->>'source', 'email') src from events where type = 'ticket.create' and ts > now() - interval '120 days'
              and not coalesce((d->>'historical')::boolean, false) and coalesce(d->>'source', '') <> 'callcenter'),
  mem as (select distinct on (e.t) e.t, coalesce(e.d->>'member', '') m, e.type, coalesce(e.d->>'_memberWhy', e.d->>'memberWhy', '') why,
            coalesce((e.d->>'_memberAuto')::boolean, e.type = 'ticket.create') auto
          from events e join tk on tk.t = e.t and e.id <> all (array(select k.id from split_skip() k)) where e.type in ('ticket.create', 'update') and e.d ? 'member' order by e.t, e.ts desc, e.id desc),
  st as (select distinct on (e.t) e.t, coalesce(e.d->>'status', 'Open') s from events e join tk on tk.t = e.t and e.id <> all (array(select k.id from split_skip() k))
         where e.type in ('ticket.create', 'update') and e.d ? 'status' order by e.t, e.ts desc, e.id desc),
  cf as (select distinct on (e.t) e.t, e.d->'_memberConfirm'->>'no' c from events e join tk on tk.t = e.t and e.id <> all (array(select k.id from split_skip() k))
         where e.type = 'update' and e.d ? '_memberConfirm' order by e.t, e.ts desc, e.id desc),
  ic as (select distinct on (e.t) e.t, e.ts, e.d->'admin'->>'individual' ind from events e join tk on tk.t = e.t and e.id <> all (array(select k.id from split_skip() k)) where e.type = 'icare.check' order by e.t, e.ts desc),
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
