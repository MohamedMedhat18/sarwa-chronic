-- 34a (1 Jan 2027): the pharmacy group's "new cases" message carries, per member, the full name, card number, mobile, items, approval,
-- delivery day + time + place + area, request number and priority (asked by the owner; before: the first name and the items only).
-- A list that does not fit one WhatsApp message goes out in parts, never cut; each part knows its own cases (a failed part is sent again alone).
-- The street address stays on the portal only. Nothing here sends a message: only the next "Send to pharmacy" uses it. No table, no row is changed. It can run twice.
-- Back: dlv_group_text from 20261231130000_scheduled_pull.sql, dlv_batch_log_group from 20261231440000_agent_summary.sql, dlv_case_purge from 20261231100000_dlv_case_purge.sql, then drop function
--   public.dlv_group_texts(bigint[], bigint, date), public.dlv_group_case(public.dlv_case, date), public.dlv_group_approval(public.dlv_case), public.dlv_group_got(public.dlv_case);
begin;

-- what our withdrawals on this pharmacy approved for the case, from ALL of them (the rest of an approval is a second withdrawal):
-- { ok: an approval is out, nos: its numbers, sure: every approved row is known, lack: the agreed items with no approval, q: the approved quantity where it is not the agreed one } – the same rules as pullSum on the portal
create or replace function public.dlv_group_got(c public.dlv_case) returns jsonb language sql stable security definer set search_path = public as $$
  with v as (select * from icare_pull p where p.case_id = c.id and not p.dry and p.alert is distinct from 'reversed' and p.pharmacy_id is not distinct from coalesce(c.pharmacy_id, p.pharmacy_id)
               and ((p.status = 'done' and p.alert is null) or (p.status = 'skipped' and p.code = 'here'))),
  g as (select y->>'n' as n, y->>'medicine' as med, y->>'qty' as qty, y->>'unit' as unit from v, jsonb_array_elements(case when jsonb_typeof(v.got) = 'array' then v.got else '[]'::jsonb end) y
        union all select case when (y->>'here')::boolean then y->>'n' end, y->>'medicine', coalesce(y->>'here_qty', y->>'qty'), y->>'unit' from v, jsonb_array_elements(case when jsonb_typeof(v.missing) = 'array' then v.missing else '[]'::jsonb end) y
         where y->>'why' like 'already approved%' and (y->>'here')::boolean is distinct from false),
  -- Boxes = Box, Tablet = Tab (as on the portal)
  gu as (select g.*, regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(upper(coalesce(g.unit, '')), '[^A-Z]', '', 'g'), 'XES$', 'X'), 'S$', ''), '^TABLET$', 'TAB'), '^CAPSULE$', 'CAP') as u, g.qty ~ '^\d+(\.\d+)?$' as num from g where g.n is not null),
  aq as (select gu.n, gu.med, bool_and(coalesce(gu.num, false)) and count(distinct gu.u) = 1 as one, sum(case when gu.num then gu.qty::numeric end) as total, min(gu.unit) as unit, min(gu.u) as u, string_agg(btrim(coalesce(gu.qty, '?') || ' ' || coalesce(gu.unit, '')), ' + ') as txt from gu group by gu.n, gu.med),
  it as (select (k - 1)::text as n, i->>'medicine' as med, i->>'qty' as qty, regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(upper(coalesce(i->>'qty_type', '')), '[^A-Z]', '', 'g'), 'XES$', 'X'), 'S$', ''), '^TABLET$', 'TAB'), '^CAPSULE$', 'CAP') as u from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality t(i, k)),
  z as (select exists (select 1 from v) as ok, exists (select 1 from g) and not exists (select 1 from g where n is null)
          and (c.approval_path is null or coalesce(c.approval_by, '') ~ '^i-CARE pull| · No\. \d') as sure)
  select jsonb_build_object('ok', z.ok, 'sure', z.sure, 'nos', (select string_agg(distinct nullif(btrim(v.ssnbr), ''), ' + ') from v),
    'q', coalesce((select jsonb_object_agg(it.n, case when aq.one then btrim(trim_scale(aq.total)::text || ' ' || coalesce(aq.unit, '')) else aq.txt end) from it join aq on aq.n = it.n and aq.med is not distinct from it.med
       where not (aq.one and it.qty ~ '^\d+(\.\d+)?$' and aq.total = it.qty::numeric and aq.u = it.u)), '{}'::jsonb),
    'lack', case when z.sure then coalesce((select jsonb_agg(k - 1 order by k) from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality t(i, k)
       where (jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((k - 1)::int)) and not exists (select 1 from g where g.n = (k - 1)::text and g.med is not distinct from i->>'medicine')), '[]'::jsonb) else '[]'::jsonb end)
  from z
$$;

-- what the pharmacy may know about the approval, in a few words (the same rules as the portal page: an open question comes first)
create or replace function public.dlv_group_approval(c public.dlv_case) returns text language plpgsql stable security definer set search_path = public as $$
declare r icare_pull; x jsonb; d date; today date := (now() at time zone 'Africa/Cairo')::date; live boolean;
begin
  -- a question of our team on an approval stays until a clean approval follows it
  if exists (select 1 from icare_pull q where q.case_id = c.id and not q.dry and q.status = 'done' and q.alert is distinct from 'reversed' and (q.alert is not null or q.pharmacy_id is distinct from coalesce(c.pharmacy_id, q.pharmacy_id))
       and not exists (select 1 from icare_pull n where n.case_id = c.id and not n.dry and n.id > q.id and n.pharmacy_id is not distinct from coalesce(c.pharmacy_id, n.pharmacy_id) and ((n.status = 'done' and n.alert is null) or (n.status = 'skipped' and n.code = 'here' and n.alert is distinct from 'reversed')))) then
    return 'فريق ثروة لايف بيراجعها – ما تصرفش لحد ما نأكد';
  end if;
  x := dlv_group_got(c);
  if (x->>'ok')::boolean then
    return 'اتسحبت ✓' || coalesce(' رقم ' || (x->>'nos'), '') || case when jsonb_array_length(x->'lack') > 0 then ' – ما عدا الأصناف اللي عليها ⛔' when not (x->>'sure')::boolean then ' – راجع الأصناف على البوابة قبل الصرف' else '' end;
  end if;
  if c.approval_path is not null then return 'موجودة على البوابة ✓'; end if;
  select * into r from icare_pull where case_id = c.id and not dry and status <> 'cancelled' and alert is distinct from 'reversed' order by id desc limit 1;
  if r.status = 'skipped' and r.code = 'elsewhere' then return 'العميل صرف نفس الأصناف من مكان تاني – ما تصرفش لحد ما نكلمكم'; end if;
  if r.status = 'failed' then return 'لسه ما اتسحبتش – هنبلّغكم أول ما تجهز'; end if;
  select coalesce((y->>'on')::boolean, false) and not coalesce((y->>'dry')::boolean, true) into live from icare_pull_cfg() y;
  if r.status in ('queued', 'preparing', 'waiting', 'approved') then d := coalesce(r.plan_day, (r.due_at at time zone 'Africa/Cairo')::date); elsif live then d := dlv_dispense_day(c); end if;
  if d > today then return 'هتتسحب ' || to_char(d, 'DD/MM') || ' – جهّز الطلب عادي'; end if;
  if r.status in ('queued', 'preparing', 'waiting', 'approved') then return 'هتتسحب النهارده – جهّز الطلب عادي'; end if;
  return 'التفاصيل على البوابة';
end $$;

-- one member of the list
create or replace function public.dlv_group_case(c public.dlv_case, p_day date) returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(regexp_replace(btrim(coalesce(c.member_name, '')), '\s+', ' ', 'g'), ''), 'عميل') || E'\n'
      || 'رقم العضو: ' || coalesce(nullif(btrim(c.member), ''), 'مش مسجّل') || ' · موبايل: ' || coalesce(nullif(btrim(c.mobile), ''), 'مش مسجّل – كلّم فريق ثروة لايف') || E'\n'
      || coalesce((select string_agg('• ' || (i->>'medicine') || coalesce(' × ' || (l.q->>(k - 1)::text) || ' (الكمية المعتمدة' || coalesce(' – المتفق عليه ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'qty_type', ''), ''), '') || ')', ' × ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'qty_type', ''), ''), '') || case when l.j @> to_jsonb((k - 1)::int) then ' – ⛔ لسه من غير موافقة، ما يتصرفش دلوقتي' else '' end, E'\n' order by k)
           from jsonb_array_elements(coalesce(c.items, '[]'::jsonb)) with ordinality t(i, k)
          where jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((k - 1)::int)), '• —') || E'\n'
      || 'الموافقة: ' || coalesce(dlv_group_approval(c), 'التفاصيل على البوابة') || E'\n'
      || 'التوصيل: ' || concat_ws(' · ', to_char(coalesce(p_day, c.slot_date), 'DD/MM/YYYY'), nullif(btrim(c.slot_window), ''),
           nullif(concat_ws(' – ', case c.destination when 'home' then 'البيت' when 'work' then 'الشغل' when 'other' then 'مكان تاني' end, nullif(btrim(split_part(coalesce(c.area, ''), '|', 1)), '')), '')) || E'\n'
      || 'طلب رقم: #' || c.id || coalesce(' · ' || nullif(btrim(c.ticket), ''), '') || ' · ' || case when c.urgent then '🔴 عاجل' else 'عادي' end
  from (select case when (g->>'ok')::boolean then g->'lack' else '[]'::jsonb end as j, case when (g->>'ok')::boolean then g->'q' else '{}'::jsonb end as q from dlv_group_got(c) g) l
$$;

-- the message(s) of one send: urgent first, then by number. Only reads, so the team can look at the text before anything is sent
create or replace function public.dlv_group_texts(p_cases bigint[], p_provider bigint, p_day date) returns table (part int, parts int, cases bigint[], txt text)
language plpgsql stable security definer set search_path = public as $$
declare c dlv_case; pname text; n int := 0; tot int; one text; body text[] := '{}'; ids jsonb[] := '{}'; cur text := ''; cids bigint[] := '{}'; k int; max_len constant int := 3300;
begin
  select name into pname from dlv_provider where id = p_provider;
  select count(*) into tot from dlv_case where id = any (p_cases);
  if pname is null or tot = 0 then return; end if;
  for c in select * from dlv_case where id = any (p_cases) order by urgent is true desc, id loop
    n := n + 1; one := n || '. ' || dlv_group_case(c, p_day);
    if length(one) > max_len then one := left(one, max_len - 60) || E'…\nالباقي على البوابة – طلب رقم: #' || c.id; end if;
    if cur <> '' and length(cur) + length(one) + 2 > max_len then body := body || cur; ids := ids || to_jsonb(cids); cur := ''; cids := '{}'; end if;
    cur := cur || case when cur = '' then '' else E'\n\n' end || one; cids := cids || c.id;
  end loop;
  body := body || cur; ids := ids || to_jsonb(cids);
  for k in 1 .. cardinality(body) loop
    part := k; parts := cardinality(body); cases := array(select x::bigint from jsonb_array_elements_text(ids[k]) x);
    txt := '📦 طلبات جديدة من ثروة لايف للتأمين – ' || pname || case when parts > 1 then ' (رسالة ' || k || ' من ' || parts || ')' else '' end || E'\n'
        || 'يوم التوصيل: ' || to_char(p_day, 'DD/MM/YYYY') || ' · عدد الطلبات: ' || tot || E'\n\n' || body[k]
        || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html';
    return next;
  end loop;
end $$;

-- the first (mostly the only) message of a send, by the number of its log line, as before
create or replace function public.dlv_group_text(p_log bigint) returns text language sql stable security definer set search_path = public as $$
  select x.txt from dlv_batch_log g join dlv_batch b on b.id = g.batch_id cross join lateral dlv_group_texts(g.cases, b.provider_id, b.day) x where g.id = p_log and x.part = 1
$$;

create or replace function public.dlv_batch_log_group() returns trigger language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; d date; x record;
begin
  if new.kind <> 'send' then return null; end if;
  select p.* into pv from dlv_batch b join dlv_provider p on p.id = b.provider_id where b.id = new.batch_id;
  if pv.id is null or not pv.active or pv.wa_group is null then return null; end if;
  select day into d from dlv_batch where id = new.batch_id;
  for x in select * from dlv_group_texts(new.cases, pv.id, d) order by part loop
    insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto)
    values ('pgroup', 'dlv_group_new', 'dlvg:send:' || new.id || case when x.part > 1 then ':' || x.part else '' end, pv.wa_group, coalesce(pv.wa_group_name, pv.name), left(x.txt, 3900), jsonb_build_object('cases', to_jsonb(x.cases)), coalesce(new.by_name, 'team') || ' (send to pharmacy)', true)
    on conflict do nothing;
  end loop;
  return null;
exception when others then
  raise warning 'pharmacy group message not queued for send %: %', new.id, sqlerrm;   -- never stops the send
  begin   -- and never silent: the team is told (34a)
    insert into dlv_notice (audience, kind, level, title, body, once_key) values ('team', 'msg_failed', 'bad', '✉ The pharmacy group did not get its new cases', left('The message could not be made (' || sqlerrm || ') – the pharmacy sees them on the portal; please tell them', 1000), 'grp:' || new.id) on conflict (once_key) do nothing;
  exception when others then null; end;
  return null;
end $$;

create or replace function public.dlv_case_purge(p_case bigint, p_reason text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; me text; why text := left(btrim(coalesce(p_reason, '')), 300); paths text[]; n_ev int; n_ln int; n_pl int; n_wa int; n_g int;
begin
  select name into me from profiles where id = p_actor and active and role = 'admin';
  if me is null then raise exception 'Only an admin deletes a case forever'; end if;
  if length(why) < 3 then raise exception 'Write why the case is deleted'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if c.removed_at is null then raise exception 'Remove the case first – only a removed case can be deleted forever'; end if;
  select array_agg(distinct p) filter (where p is not null and p <> '') into paths from (
    select c.approval_path p union all select eob_path from icare_pull where case_id = c.id
    union all select media_path from wa_outbox where ref like 'dlv:' || c.id || ':%') x;
  delete from wa_outbox where ref like 'dlv:' || c.id || ':%'; get diagnostics n_wa = row_count;
  -- (34a) the pharmacy group's message of this case: a list of its own goes, a shared list loses its text (its case numbers stay, so it is never sent again)
  delete from wa_outbox where ref like 'dlvg:%' and doc->'cases' = jsonb_build_array(c.id); get diagnostics n_g = row_count; n_wa := n_wa + n_g;
  update wa_outbox set text = '(a list with a case that was deleted forever)' where ref like 'dlvg:%' and doc->'cases' @> to_jsonb(c.id) and status not in ('queued', 'sending');
  delete from icare_pull where case_id = c.id; get diagnostics n_pl = row_count;
  delete from dlv_link where case_id = c.id; get diagnostics n_ln = row_count;
  delete from dlv_event where case_id = c.id; get diagnostics n_ev = row_count;
  update dlv_batch_log set cases = array_remove(cases, c.id) where c.id = any (cases);
  delete from dlv_case where id = c.id;
  insert into dlv_admin_log (actor, actor_name, what, ref, changes)
  values (p_actor, me, 'delivery case deleted forever', c.id, jsonb_build_object('reason', why, 'cycle', c.cycle, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'files', coalesce(array_length(paths, 1), 0)));
  return jsonb_build_object('case', c.id, 'history', n_ev, 'links', n_ln, 'pulls', n_pl, 'whatsapp', n_wa, 'paths', coalesce(to_jsonb(paths), '[]'::jsonb));
end $$;
revoke all on function public.dlv_case_purge(bigint, text, uuid) from public, anon, authenticated;
grant execute on function public.dlv_case_purge(bigint, text, uuid) to service_role;
revoke all on function public.dlv_group_got(public.dlv_case) from public, anon, authenticated;
revoke all on function public.dlv_group_approval(public.dlv_case) from public, anon, authenticated;
revoke all on function public.dlv_group_case(public.dlv_case, date) from public, anon, authenticated;
revoke all on function public.dlv_group_texts(bigint[], bigint, date) from public, anon, authenticated;
revoke all on function public.dlv_group_text(bigint) from public, anon, authenticated;
commit;
