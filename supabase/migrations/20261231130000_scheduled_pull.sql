-- 21 Dec 2026 (release 22a): the approval withdrawal – only the agreed items, on the dispense date, with everyone told
--   * dlv_case.dispense_date: the day the approval may be withdrawn from (empty = by the member type: "dispensed" members on their cycle
--     day, the others now). The withdrawal waits for 00:01 Cairo of that day; preparing and delivering go on meanwhile.
--   * ONLY the items the member agreed to. Every i-CARE row is marked agreed / other / check; a quantity above 0 on an "other" row is refused here.
--   * retries with a growing pause, then a person; what i-CARE does not have yet is asked again (3 nights); one open withdrawal per case;
--     an item already approved is never asked again (this table + the i-CARE Snapshot read before every try).
--   * case removed / cancelled / not needed / items changed / pharmacy changed / day changed: the waiting withdrawal follows by itself.
--   * the pharmacy may mark "dispensed" and deliver while a real withdrawal is waiting; the approval is attached when it comes.
--   * told after a withdrawal: the member (WhatsApp + PDF), the pharmacy (group + PDF, and the portal), the agent (WhatsApp + in the app).
--   * dlv_notice: the in-app and portal notices. dlv_watch (every 2 min): timeouts, late ones, i-CARE not signed in before midnight,
--     WhatsApp that failed (once more, then a notice), delivered without an approval.
--   * the pilot rule stays: automatic ✓ only after 20 agent-approved ones AND the Admin switch. Still OFF until an Admin turns it on.
-- No existing row is changed. Undo: select cron.unschedule('dlv_watch'); drop trigger dlv_case_pull_sync, dlv_case_notice on dlv_case;
--   re-run icare_pull_request / icare_pull_wa from 20261226090000, icare_pull_decide from 20261227090000, dlv_provider_step from 20261222090000,
--   dlv_group_text from 20261230090000; the new columns and dlv_notice can stay.

-- ---- 1. columns ----
alter table public.dlv_case   add column if not exists dispense_date date;
alter table public.icare_pull add column if not exists plan_day date;                             -- the dispense date it was planned for
alter table public.icare_pull add column if not exists code     text;                             -- why it ended / waits (icare_down, not_posted, …)
alter table public.icare_pull add column if not exists rest     boolean not null default false;   -- the items i-CARE did not have in an earlier one
alter table public.icare_pull add column if not exists others   jsonb not null default '[]'::jsonb;   -- the case's items the member did NOT agree to
alter table public.icare_pull add column if not exists got      jsonb;                            -- withdrawn: [{ n, medicine, qty, unit }]
alter table public.icare_pull add column if not exists missing  jsonb;                            -- agreed, not withdrawn: [{ n, medicine, qty, unit, why }]
alter table public.icare_pull add column if not exists hist     jsonb not null default '[]'::jsonb;   -- earlier tries: [{ at, code, error, steps }]
alter table public.icare_pull add column if not exists alert    text;                             -- unconfirmed | wrong_pharmacy | items_changed | reversed
alter table public.icare_pull add column if not exists preview  jsonb;                            -- dry run: the messages that would go
alter table public.wa_outbox  add column if not exists resent   int not null default 0;
drop index if exists public.icare_pull_live;
create unique index if not exists icare_pull_open on public.icare_pull (case_id) where status in ('queued', 'preparing', 'waiting', 'approved', 'cancel');

create table if not exists public.dlv_notice (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  audience    text not null check (audience in ('team', 'pharmacy')),
  agent       text,                                          -- team: whose case (empty = nobody's, everyone sees it)
  pharmacy_id bigint references public.dlv_provider (id),
  case_id     bigint references public.dlv_case (id) on delete cascade,
  pull_id     bigint,
  kind        text not null,
  level       text not null default 'info' check (level in ('info', 'ok', 'warn', 'bad')),
  title       text not null,
  body        text,
  once_key    text unique,                                   -- the same thing is told once
  seen_at     timestamptz,
  seen_by     text
);
create index if not exists dlv_notice_at on public.dlv_notice (audience, at desc);
create index if not exists dlv_notice_case on public.dlv_notice (case_id);
alter table public.dlv_notice enable row level security;
revoke all on public.dlv_notice from public, anon, authenticated;
grant select on public.dlv_notice to authenticated;
drop policy if exists "team reads notices" on public.dlv_notice;
create policy "team reads notices" on public.dlv_notice for select using (public.is_member());

create or replace function public.dlv_notify(p_audience text, p_case bigint, p_pull bigint, p_kind text, p_level text, p_title text, p_body text, p_once text) returns boolean
language plpgsql security definer set search_path = public as $$
declare c dlv_case; got_n int;
begin
  if p_case is not null then select * into c from dlv_case where id = p_case; end if;
  if p_audience = 'pharmacy' and c.pharmacy_id is null then return false; end if;
  insert into dlv_notice (audience, agent, pharmacy_id, case_id, pull_id, kind, level, title, body, once_key)
  values (p_audience, case when p_audience = 'team' then c.agent end, case when p_audience = 'pharmacy' then c.pharmacy_id end, p_case, p_pull, p_kind, p_level, left(p_title, 200), left(p_body, 1000), p_once)
  on conflict (once_key) do nothing;
  get diagnostics got_n = row_count; return got_n > 0;
end $$;
revoke all on function public.dlv_notify(text, bigint, bigint, text, text, text, text, text) from public, anon, authenticated;

create or replace function public.dlv_notice_seen(p_ids bigint[]) returns int language plpgsql security definer set search_path = public as $$
declare me text; n int;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  update dlv_notice set seen_at = now(), seen_by = me where audience = 'team' and seen_at is null and id = any (coalesce(p_ids, '{}'));
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.dlv_notice_seen(bigint[]) from public, anon;
grant execute on function public.dlv_notice_seen(bigint[]) to authenticated;

-- ---- 2. small rules (tested) ----
-- 00:01 Cairo at the start of the dispense date, never in the past. No date = now.
create or replace function public.icare_pull_due(p_day date, p_now timestamptz default now()) returns timestamptz language sql stable set search_path = public as $$
  select case when p_day is null then p_now else greatest(p_now, (p_day::timestamp + interval '1 minute') at time zone 'Africa/Cairo') end
$$;
create or replace function public.dlv_dispense_day(c public.dlv_case) returns date language sql stable set search_path = public as $$
  select coalesce(c.dispense_date, case when coalesce(c.mtype, dlv_member_type(c.member)) = 'dispensed' then c.cycle_start end)
$$;
-- is the case still one we withdraw for? (delivered / rated / closed after a delivery: yes, the approval must still come)
create or replace function public.dlv_pull_alive(c public.dlv_case) returns boolean language sql immutable set search_path = public as $$
  select c.id is not null and c.removed_at is null and c.decision is not distinct from 'agreed' and c.stage not in ('cancelled', 'not_needed', 'prepared', 'offered', 'no_reply', 'call_list')
$$;
-- pulls the agents approved by hand and i-CARE confirmed (the pilot counts these)
create or replace function public.icare_pull_pilot_done() returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from icare_pull where status = 'done' and mode = 'assisted' and decided_by is not null and alert is null and not dry
$$;
-- when to try again: p_n = how many times this reason came now (1 = the first time); null = stop, a person takes it
create or replace function public.icare_pull_next_try(p_code text, p_n int, p_rest boolean, p_now timestamptz default now()) returns timestamptz language plpgsql stable set search_path = public as $$
declare hr int := extract(hour from p_now at time zone 'Africa/Cairo')::int; today date := (p_now at time zone 'Africa/Cairo')::date; w int[];
begin
  if p_code = 'not_posted' and p_rest then return case when p_n < 3 then icare_pull_due(today + 1, p_now) end; end if;   -- the rest: the next nights
  if p_code = 'no_answer' then   -- nobody pressed ✓ in 10 min: at night wait for the morning
    if p_n >= 3 then return null; end if;
    return case when hr < 9 then (today::timestamp + interval '9 hours') at time zone 'Africa/Cairo'
                when hr >= 20 then ((today + 1)::timestamp + interval '9 hours') at time zone 'Africa/Cairo' else p_now + interval '1 hour' end;
  end if;
  w := case p_code when 'not_posted' then array[15, 30, 60, 120, 240] when 'icare_down' then array[5, 10, 20, 40, 60, 120, 120, 120]
                   when 'pc_lost' then array[5, 15] when 'changed' then array[2, 5] else array[]::int[] end;
  return case when p_n between 1 and coalesce(array_length(w, 1), 0) then p_now + make_interval(mins => w[p_n]) end;
end $$;
-- the agreed items not withdrawn yet: [{ n (0-based), medicine, med_code, qty, qty_type }]; all of them for a dry run
create or replace function public.icare_pull_left(c public.dlv_case, p_dry boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('n', n - 1, 'medicine', i->>'medicine', 'med_code', i->>'med_code', 'qty', i->'qty', 'qty_type', i->>'qty_type') order by n), '[]'::jsonb)
    from jsonb_array_elements(c.items) with ordinality t(i, n)
   where (jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) = 0 or c.chosen @> to_jsonb((n - 1)::int))
     and (p_dry or not exists (select 1 from icare_pull p, jsonb_array_elements(coalesce(p.got, '[]'::jsonb)) g
          where p.case_id = c.id and not p.dry and p.status in ('done', 'skipped') and p.alert is distinct from 'reversed'
            and (g->>'n') = (n - 1)::text and g->>'medicine' is not distinct from i->>'medicine'))
$$;
create or replace function public.icare_pull_others(c public.dlv_case) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('n', n - 1, 'medicine', i->>'medicine', 'med_code', i->>'med_code')), '[]'::jsonb)
    from jsonb_array_elements(c.items) with ordinality t(i, n)
   where jsonb_array_length(coalesce(c.chosen, '[]'::jsonb)) > 0 and not c.chosen @> to_jsonb((n - 1)::int)
$$;
create or replace function public.icare_pull_items_text(p jsonb, p_sep text) returns text language sql immutable set search_path = public as $$
  select string_agg((x->>'medicine') || coalesce(' × ' || nullif(x->>'qty', '') || coalesce(' ' || nullif(coalesce(x->>'unit', x->>'qty_type'), ''), ''), ''), p_sep order by k)
    from jsonb_array_elements(coalesce(p, '[]'::jsonb)) with ordinality t(x, k)
$$;
create or replace function public.dlv_pull_event(p_case bigint, p_text text) returns void language sql security definer set search_path = public as $$
  insert into dlv_event (case_id, actor, actor_name, changes)
  values (p_case, auth.uid(), coalesce((select name from profiles where id = auth.uid()), nullif(current_setting('dlv.actor', true), ''), 'i-CARE pull'), jsonb_build_object('icare_pull', jsonb_build_array(null, left(p_text, 400))))
$$;
revoke all on function public.dlv_pull_event(bigint, text), public.icare_pull_left(public.dlv_case, boolean), public.icare_pull_others(public.dlv_case) from public, anon, authenticated;

-- ---- 3. the messages ----
create or replace function public.icare_pull_member_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select 'أهلاً' || coalesce(' ' || nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), '') || ' 🌿' || chr(10)
    || 'تم سحب موافقة علاجك الشهري على ' || coalesce(nullif(p_pharmacy, ''), 'الصيدلية') || ' ✅' || chr(10) || chr(10)
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then chr(10) || 'لسه موافقته ما اتسحبتش:' || chr(10) || '• ' || icare_pull_items_text(r.missing, chr(10) || '• ') || chr(10) || 'بنتابعه، وهنبلغك أول ما يتسحب.' || chr(10) else '' end
    || chr(10) || case when c.stage in ('delivered', 'rated', 'closed') then 'علاجك وصلك بالفعل، ومش محتاج تعمل أي حاجة.'
                       when c.stage in ('dispensed', 'out_for_delivery') then 'علاجك في الطريق ليك 🚚'
                       when c.slot_date is not null then 'الخطوة الجاية: الصيدلية بتجهّز طلبك، ومعاد التوصيل يوم ' || to_char(c.slot_date, 'FMDD/FMMM') || coalesce(' من ' || nullif(c.slot_window, ''), '') || ' 🚚'
                       else 'الخطوة الجاية: الصيدلية بتجهّز طلبك، وهنبلغك أول ما يكون جاهز.' end || chr(10)
    || case when r.eob_path is not null then 'مرفق صورة الموافقة.' || chr(10) else '' end
    || chr(10) || dlv_contact_line(c) || chr(10) || 'ثروة لايف للتأمين'
$$;
create or replace function public.icare_pull_group_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select '✅ موافقة i-CARE اتسحبت – ' || coalesce(p_pharmacy, '') || chr(10)
    || 'العميل: ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || ' (طلب #' || c.id || ')' || chr(10)
    || coalesce('رقم الموافقة: ' || nullif(r.ssnbr, '') || chr(10), '')
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then 'لسه من غير موافقة (ما تتصرفش دلوقتي):' || chr(10) || '• ' || icare_pull_items_text(r.missing, chr(10) || '• ') || chr(10) else '' end
    || case when c.slot_date is not null and c.stage not in ('delivered', 'rated', 'closed') then 'يوم التوصيل: ' || to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') || chr(10) else '' end
    || chr(10) || case when c.stage in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed') then 'الطلب ده اتصرف قبل كده – دي موافقته، مفيش حاجة مطلوبة.'
                       else 'المطلوب: جهّز الأصناف دي بس بالكميات دي، وسجّل "تم الصرف" على البوابة.' end
    || case when r.eob_path is not null then ' الموافقة مرفقة هنا وعلى البوابة، مش محتاج ترفعها.' else '' end || chr(10)
    || 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
$$;
revoke all on function public.icare_pull_member_text(public.dlv_case, public.icare_pull, text), public.icare_pull_group_text(public.dlv_case, public.icare_pull, text) from public, anon, authenticated;

-- the member's mobile when a delivery message may go now, else '!why' (the same switches as every delivery message)
create or replace function public.dlv_member_to(c public.dlv_case) returns text language plpgsql stable security definer set search_path = public as $$
declare wa jsonb; offer jsonb; d text;
begin
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return '!WhatsApp sending is off'; end if;
  if coalesce((wa->>'memberOn')::boolean, false) is not true then return '!member messages are off'; end if;
  d := regexp_replace(translate(coalesce(c.mobile, ''), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '\D', '', 'g');
  if d like '0020%' then d := substr(d, 5); elsif d like '20%' and length(d) = 12 then d := substr(d, 3); end if;
  if length(d) = 10 and d like '1%' then d := '0' || d; end if;
  if d !~ '^01[0125][0-9]{8}$' then return '!no valid mobile'; end if;
  select e.d->'value' into offer from events e where e.type = 'settings' and e.d->>'section' = 'dlvOffer' order by e.seq desc limit 1;
  if coalesce((offer->>'testOnly')::boolean, true) is not false
     and not exists (select 1 from jsonb_array_elements_text(coalesce(wa->'testNumbers', '[]'::jsonb)) t where t = d) then return '!not a WhatsApp test number'; end if;
  return d;
end $$;
revoke all on function public.dlv_member_to(public.dlv_case) from public, anon, authenticated;

-- one WhatsApp line to the case's agent; '' = queued, else why not
create or replace function public.dlv_agent_send(c public.dlv_case, p_what text, p_ref text, p_media text) returns text language plpgsql security definer set search_path = public as $$
declare cfg jsonb; wa jsonb; mob text; got_n int;
begin
  if c.agent is null then return 'no agent on the case'; end if;
  select e.d->'value' into cfg from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1;
  if coalesce((cfg->>'on')::boolean, true) is not true then return 'agent messages are off'; end if;
  select ps.value into wa from portal_state ps where ps.key = 'wa_config';
  if coalesce((wa->>'on')::boolean, false) is not true then return 'WhatsApp sending is off'; end if;
  select a.mobile into mob from profiles p join dlv_agent_phone a on a.profile_id = p.id where p.name = c.agent and p.active and a.on_wa limit 1;
  if mob is null then return 'no WhatsApp number for ' || c.agent; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
  values ('team', 'dlv_agent', p_ref, '20' || substr(mob, 2) || '@c.us', 'agent ' || c.agent, dlv_agent_text(c, p_what, 'i-CARE pull'), p_media, case when p_media is not null then 'approval-' || c.id || '.pdf' end, 'delivery (agent copy)', true)
  on conflict do nothing;
  get diagnostics got_n = row_count; return case when got_n > 0 then '' else 'already told' end;
end $$;
revoke all on function public.dlv_agent_send(public.dlv_case, text, text, text) from public, anon, authenticated;

-- everyone who must hear about this pull now. Never stops the pull; a problem here is shown to the team
create or replace function public.icare_pull_say(r public.icare_pull) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; cfg jsonb := icare_pull_cfg(); what text; lvl text := 'info'; ttl text; bd text; k text; told text[] := '{}'; x text; ok_done boolean; items_t text; part boolean;
begin
  select * into c from dlv_case where id = r.case_id;
  select * into pv from dlv_provider where id = r.pharmacy_id;
  k := 'pull:' || r.id || ':' || r.status || coalesce(':' || r.alert, '');
  ok_done := r.status = 'done' and not r.dry and r.alert is null;
  part := jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0;
  items_t := coalesce(icare_pull_items_text(r.got, ' + '), '—');
  if r.dry and r.status not in ('skipped', 'failed') then return; end if;
  if r.status = 'waiting' then ttl := '🧾 Check the approval now'; bd := 'The PC waits 10 minutes on the medicines screen for your ✓'; lvl := 'warn'; k := k || ':' || jsonb_array_length(r.hist);
    what := '🧾 The i-CARE approval is ready for your check – open the case and press ✓ (it waits 10 minutes)';
  elsif r.alert = 'reversed' then return;
  elsif r.alert = 'wrong_pharmacy' then ttl := '⛔ The approval is on the wrong pharmacy'; lvl := 'bad';
    bd := 'It was withdrawn on ' || coalesce(pv.name, '?') || coalesce(' (No. ' || r.ssnbr || ')', '') || ', the case is with ' || coalesce((select name from dlv_provider where id = c.pharmacy_id), '?') || '. Cancel it in i-CARE, then press “Cancelled in i-CARE – withdraw again” on the case';
    what := ttl || ' – ' || bd;
  elsif r.alert = 'items_changed' then ttl := '⚠ The member’s items changed after the approval'; lvl := 'warn'; bd := 'Withdrawn: ' || items_t || '. Check with the member and the pharmacy'; what := ttl || ' – ' || bd;
  elsif r.alert = 'unconfirmed' then ttl := '⛔ Check i-CARE: ✓ was pressed but no approval was seen'; lvl := 'bad'; bd := coalesce(r.error || '. ', '') || 'Open the Snapshot, then answer on the case. Nobody else was told'; what := ttl;
  elsif ok_done then ttl := '✅ Approval withdrawn on ' || coalesce(pv.name, 'the pharmacy'); lvl := case when part then 'warn' else 'ok' end;
    bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), '') || case when part then ' · NOT withdrawn: ' || icare_pull_items_text(r.missing, ' + ') else '' end;
    if not dlv_pull_alive(c) then ttl := '⛔ An approval came out for a stopped case – cancel it in i-CARE'; lvl := 'bad'; end if;
    what := ttl || ' – ' || bd;
  elsif r.status = 'skipped' and r.dry then ttl := '🧪 Dry run finished – nothing approved'; bd := case when r.got is null then coalesce(r.error, '') else 'Would withdraw: ' || items_t || case when part then ' · not there: ' || icare_pull_items_text(r.missing, ' + ') else '' end end;
  elsif r.status = 'skipped' and r.code = 'elsewhere' then ttl := '✋ The member already dispensed these items elsewhere'; lvl := 'warn'; bd := coalesce(r.error, '') || ' – call the member, then close or change the case'; what := ttl || ' – nothing withdrawn, the pharmacy was told to stop';
  elsif r.status = 'skipped' and r.code = 'here' then ttl := '✅ The approval was already on the pharmacy – attached'; lvl := 'ok'; bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), ''); what := ttl;
  elsif r.status in ('failed', 'skipped') then ttl := '⛔ The approval was NOT withdrawn – needs you'; lvl := 'bad'; bd := coalesce(r.error, '?') || case when jsonb_array_length(r.hist) > 0 then ' (after ' || (jsonb_array_length(r.hist) + 1) || ' tries)' else '' end; what := ttl || ': ' || left(bd, 160);
  elsif r.status = 'queued' and jsonb_array_length(r.hist) > 0 then ttl := '🔁 The withdrawal will be tried again'; bd := coalesce(r.error || ' – ', '') || 'next try ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI'); k := 'pull:' || r.id || ':retry:' || coalesce(r.code, '');
  elsif r.status = 'cancelled' and r.code in ('case_closed', 'taken_back', 'no_items') then ttl := 'The waiting withdrawal was stopped'; bd := coalesce(r.error, '');
  else return; end if;

  if dlv_notify('team', c.id, r.id, 'pull_' || coalesce(r.alert, r.status), lvl, ttl, bd, k) then told := told || 'agent in the app'::text; end if;
  if what is not null and not r.dry then
    x := dlv_agent_send(c, what, 'dlv:' || c.id || ':' || k, case when ok_done or r.code = 'here' then r.eob_path end);
    told := told || case when x = '' then 'agent WhatsApp' else 'agent WhatsApp no – ' || x end;
  end if;

  -- the pharmacy: only the one the case is with now
  if not r.dry and c.pharmacy_id = r.pharmacy_id and dlv_pull_alive(c) then
    if ok_done or r.code = 'here' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_ready', 'ok', 'الموافقة اتسحبت – طلب #' || c.id, items_t || case when part then ' · لسه من غير موافقة: ' || icare_pull_items_text(r.missing, ' + ') else '' end, k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
        values ('pgroup', 'dlv_group_approval', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), icare_pull_group_text(c, r, pv.name), r.eob_path, case when r.eob_path is not null then 'approval-' || c.id || '.pdf' end, 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      else told := told || 'pharmacy group no – no WhatsApp group'::text; end if;
    elsif r.status = 'skipped' and r.code = 'elsewhere' and c.stage not in ('delivered', 'rated', 'closed') then
      if dlv_notify('pharmacy', c.id, r.id, 'stop', 'bad', 'وقّف طلب #' || c.id, 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
        values ('pgroup', 'dlv_group_stop', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), '✋ وقّف طلب #' || c.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || chr(10) || 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      end if;
    elsif r.status = 'failed' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_late', 'warn', 'موافقة طلب #' || c.id || ' لسه ما اتسحبتش', 'فريق ثروة لايف بيتابعها. كمّل التجهيز عادي.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
    end if;
  end if;

  -- the member: only a real approval that was seen in i-CARE
  if (ok_done or (r.code = 'here' and r.status = 'skipped' and not r.dry)) and dlv_pull_alive(c) and coalesce((cfg->>'tellMember')::boolean, true) then
    x := dlv_member_to(c);
    if x like '!%' then told := told || ('member WhatsApp no – ' || substr(x, 2));
    else
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
      values ('member', 'dlv_pulled', 'dlv:' || c.id || ':pulled:' || r.id, '20' || substr(x, 2) || '@c.us', 'member …' || right(x, 3), icare_pull_member_text(c, r, pv.name), r.eob_path, case when r.eob_path is not null then 'Sarwa-Life-approval.pdf' end, 'i-CARE pull', true) on conflict do nothing;
      told := told || 'member WhatsApp'::text;
    end if;
  end if;
  if array_length(told, 1) > 0 and r.status <> 'queued' then perform dlv_pull_event(c.id, 'told: ' || array_to_string(told, ' · ')); end if;
exception when others then
  raise warning 'pull %: messages not queued: %', r.id, sqlerrm;
  begin perform dlv_notify('team', r.case_id, r.id, 'automation_error', 'bad', '⛔ Messages about an approval could not be made', sqlerrm, 'err:say:' || r.id || ':' || r.status); exception when others then null; end;
end $$;
revoke all on function public.icare_pull_say(public.icare_pull) from public, anon, authenticated;
create or replace function public.icare_pull_wa() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status or new.alert is distinct from old.alert then perform icare_pull_say(new); end if;
  return null;
end $$;
drop trigger if exists icare_pull_wa on public.icare_pull;
create trigger icare_pull_wa after update of status, alert on public.icare_pull for each row execute function public.icare_pull_wa();

-- ---- 4. ask for it ----
create or replace function public.icare_pull_request(p_case bigint) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; me text; cfg jsonb; r icare_pull; its jsonb; is_dry boolean; pday date; a text; sched boolean;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  cfg := icare_pull_cfg(); is_dry := coalesce((cfg->>'dry')::boolean, true) is not false;
  if coalesce((cfg->>'on')::boolean, false) is not true then raise exception 'The approval pull is switched off (Admin › Pharmacy portal)'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then raise exception 'Case not found'; end if;
  if not dlv_pull_alive(c) then raise exception 'Not at this stage (%)', case when c.removed_at is not null then 'removed' else c.stage end; end if;
  select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
  if pv.id is null then raise exception 'Choose the pharmacy first'; end if;
  if coalesce(pv.icare_code, '') = '' then raise exception 'Add the i-CARE provider code of % (Admin › Pharmacy portal)', pv.name; end if;
  if exists (select 1 from icare_pull where case_id = c.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel')) then raise exception 'A pull is already open for this case'; end if;
  select p.alert into a from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy') order by p.id desc limit 1;
  if a is not null then raise exception 'Answer the open question on the last approval first (%)', replace(a, '_', ' '); end if;
  its := icare_pull_left(c, is_dry);
  if jsonb_array_length(its) = 0 then raise exception 'The approval was already pulled for this case'; end if;
  if not is_dry and c.approval_path is not null and not exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.got is not null) then raise exception 'This case already has its approval'; end if;
  pday := dlv_dispense_day(c);
  insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, others, mtype, plan_day, due_at, requested_by, dry)
  values (c.id, c.member, pv.id, pv.icare_code, its, icare_pull_others(c), coalesce(c.mtype, dlv_member_type(c.member)), pday, icare_pull_due(pday), coalesce(me, 'the system'), is_dry)
  returning * into r;
  sched := r.due_at > now() + interval '1 minute';
  perform dlv_pull_event(c.id, case when is_dry then 'dry run ' else '' end || 'asked on ' || pv.name || ' for: ' || icare_pull_items_text(its, ' + ') || case when sched then ' – at ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') else '' end);
  if sched and not is_dry then
    perform dlv_notify('team', c.id, r.id, 'pull_scheduled', 'info', '📅 Approval planned for ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI'), pv.name || ' · ' || icare_pull_items_text(its, ' + '), 'pull:' || r.id || ':sched');
    perform dlv_notify('pharmacy', c.id, r.id, 'approval_scheduled', 'info', 'طلب #' || c.id || ': الموافقة هتتسحب يوم ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM'), 'جهّز الطلب ووصّله عادي في معاده. الموافقة هتتسحب لوحدها وهتوصلك هنا وعلى الواتساب.', 'pull:' || r.id || ':sched:ph');
  end if;
  return r;
end $$;
revoke all on function public.icare_pull_request(bigint) from public, anon;
grant execute on function public.icare_pull_request(bigint) to authenticated;

-- ---- 5. the Chronic PC (server only) ----
-- a try is over: decide "done", "again at …" or "a person"
create or replace function public.icare_pull_finish(p_id bigint, p_status text, p_code text, p_error text, p_ssnbr text, p_path text, p_qty jsonb, p_have jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; st text := p_status; cd text := nullif(btrim(coalesce(p_code, '')), ''); nt timestamptz; n int; g jsonb; ms jsonb; hv jsonb := coalesce(p_have, '[]'::jsonb);
        al text; q jsonb; has_check boolean; again_items jsonb; ph text; pv jsonb; err text := nullif(left(coalesce(p_error, ''), 300), ''); tomorrow date := (now() at time zone 'Africa/Cairo')::date + 1;
begin
  if st is null or st not in ('done', 'failed', 'skipped', 'cancelled') then return jsonb_build_object('error', 'bad status'); end if;
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;   -- the case first, then the pull (one order everywhere)
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then return jsonb_build_object('error', 'no pull'); end if;
  if r.status in ('done', 'failed', 'skipped', 'cancelled', 'queued') then return jsonb_build_object('ok', true, 'already', r.status); end if;
  if st = 'done' and (r.dry or r.status <> 'approved') then return jsonb_build_object('error', 'a ✓ without the agent’s ✓ – refused'); end if;
  if r.status = 'cancel' and r.code is not null then cd := r.code; end if;   -- why it was stopped is known here, not on the PC
  select name into ph from dlv_provider where id = r.pharmacy_id;

  if st = 'done' or (r.dry and st = 'skipped' and r.rows is not null) then
    q := case when r.dry then (select jsonb_agg(coalesce(x->'want', '0'::jsonb) order by k) from jsonb_array_elements(r.rows) with ordinality t(x, k)) else coalesce(p_qty, r.qty) end;
    select coalesce(jsonb_agg(jsonb_build_object('n', x->'n', 'medicine', coalesce((select i->>'medicine' from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' limit 1), x->>'name'), 'qty', q->(k::int - 1), 'unit', x->>'unit') order by k), '[]'::jsonb)
      into g from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) with ordinality t(x, k) where coalesce((q->>(k::int - 1))::numeric, 0) > 0;
    has_check := exists (select 1 from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) x where x->>'m' = 'check');
    select coalesce(jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', case
        when h.x is not null then 'already approved' || coalesce(' at ' || nullif(h.x->>'prov', ''), '')
        when w.x is not null and coalesce((w.x->>'want')::numeric, 0) > 0 then 'set to 0 by the agent' when has_check then 'checked by the agent' else 'not on i-CARE yet' end) order by (i->>'n')::int), '[]'::jsonb) into ms
      from jsonb_array_elements(r.items) i
      left join lateral (select y as x from jsonb_array_elements(hv) y where y->>'n' = i->>'n' limit 1) h on true
      left join lateral (select y as x from jsonb_array_elements(coalesce(r.rows, '[]'::jsonb)) y where y->>'n' = i->>'n' limit 1) w on true
     where not exists (select 1 from jsonb_array_elements(g) y where y->>'n' = i->>'n');
    if st = 'done' then al := case when coalesce(btrim(p_ssnbr), '') = '' then 'unconfirmed' when cd = 'wrong_pharmacy' or coalesce(c.pharmacy_id, c.pref_pharmacy, r.pharmacy_id) <> r.pharmacy_id then 'wrong_pharmacy' end; end if;
  elsif st = 'skipped' and cd = 'here' then
    select coalesce(jsonb_agg(jsonb_build_object('n', i->'n', 'medicine', i->>'medicine', 'qty', coalesce(y->'qty', i->'qty'), 'unit', i->>'qty_type')), '[]'::jsonb) into g
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and coalesce((y->>'here')::boolean, false);
    select jsonb_agg(i || jsonb_build_object('unit', i->>'qty_type', 'why', 'already approved' || coalesce(' at ' || nullif(y->>'prov', ''), ''))) into ms
      from jsonb_array_elements(r.items) i join jsonb_array_elements(hv) y on y->>'n' = i->>'n' and not coalesce((y->>'here')::boolean, false);
  end if;

  -- again later? (after ✓ was given only when the last question said no, so ✓ was not pressed)
  if st in ('failed', 'cancelled') and not r.dry and (r.status <> 'approved' or cd in ('changed', 'case_closed', 'taken_back')) then
    if not dlv_pull_alive(c) then st := 'cancelled'; cd := 'case_closed'; err := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
    elsif c.pharmacy_id is null and c.pref_pharmacy is null then st := 'cancelled'; cd := 'taken_back'; err := 'the case left the pharmacy';
    else
      n := 1 + (select count(*) from jsonb_array_elements(r.hist) h where h->>'code' = cd);
      nt := icare_pull_next_try(cd, n, r.rest);
    end if;
  end if;
  if nt is null and st = 'cancelled' and coalesce(cd, 'agent') not in ('agent', 'case_closed', 'taken_back', 'no_items') then st := 'failed'; end if;   -- tries used up: a person
  if nt is not null then
    update icare_pull set status = 'queued', due_at = nt, code = cd, error = err, hist = hist || jsonb_build_object('at', now(), 'code', cd, 'error', err, 'steps', steps), steps = '[]'::jsonb,
           rows = null, fp = null, qty = null, waiting_at = null, taken_at = null, decided_by = null, decided_at = null where id = r.id;
    perform dlv_pull_event(r.case_id, 'try ' || (jsonb_array_length(r.hist) + 1) || ' not done: ' || coalesce(err, cd, '?') || ' – again ' || to_char(nt at time zone 'Africa/Cairo', 'DD/MM HH24:MI'));
    return jsonb_build_object('ok', true, 'retry', nt, 'code', cd);
  end if;

  if (st = 'done' or cd = 'here') and p_path is not null and not r.dry then
    perform set_config('dlv.actor', 'i-CARE pull', true);
    update dlv_case set approval_path = p_path, approval_at = now(), approval_by = 'i-CARE pull' || case when r.decided_by = 'automatic' then ' (automatic)' when r.decided_by is not null then ' (✓ ' || r.decided_by || ')' else '' end || coalesce(' · No. ' || nullif(btrim(p_ssnbr), ''), '')
     where id = r.case_id and approval_path is null;
    perform set_config('dlv.actor', '', true);
    select * into c from dlv_case where id = r.case_id;
  end if;
  r.got := g; r.missing := ms; r.ssnbr := nullif(btrim(coalesce(p_ssnbr, '')), ''); r.eob_path := p_path;
  if r.dry and g is not null then
    pv := jsonb_build_object('member', icare_pull_member_text(c, r, ph), 'group', icare_pull_group_text(c, r, ph),
      'agent', dlv_agent_text(c, '✅ Approval withdrawn on ' || coalesce(ph, '?') || ' – ' || coalesce(icare_pull_items_text(g, ' + '), '—'), 'i-CARE pull'), 'member_to', case when dlv_member_to(c) like '!%' then 'no – ' || substr(dlv_member_to(c), 2) else 'yes' end);
  end if;
  -- written before the messages: the history reads in the order things happened
  perform dlv_pull_event(r.case_id, case when st = 'done' and al is null then '✓ withdrawn on ' || coalesce(ph, '?') || ': ' || coalesce(icare_pull_items_text(g, ' + '), '—') || coalesce(' · No. ' || r.ssnbr, '')
      when st = 'done' then '✓ pressed, to check: ' || replace(al, '_', ' ') when r.dry then 'dry run – nothing approved' || case when g is not null then '; would withdraw: ' || coalesce(icare_pull_items_text(g, ' + '), '—') else '' end else st || coalesce(' (' || cd || ')', '') end || coalesce(' · ' || err, '')
      || case when jsonb_array_length(coalesce(ms, '[]'::jsonb)) > 0 then ' · not withdrawn: ' || icare_pull_items_text(ms, ' + ') else '' end);
  update icare_pull set status = st, code = cd, alert = al, error = err, ssnbr = r.ssnbr, eob_path = p_path, got = g, missing = ms, preview = pv, done_at = now() where id = r.id returning * into r;
  -- what i-CARE does not have yet: its own withdrawal, the next nights
  if st = 'done' and al is null then
    select jsonb_agg(m - 'why' - 'unit') into again_items from jsonb_array_elements(coalesce(ms, '[]'::jsonb)) m where m->>'why' = 'not on i-CARE yet';
    if again_items is not null then
      insert into icare_pull (case_id, member, pharmacy_id, icare_code, items, others, mtype, plan_day, due_at, requested_by, dry, rest)
      values (r.case_id, r.member, r.pharmacy_id, r.icare_code, again_items, r.others, r.mtype, tomorrow, icare_pull_due(tomorrow), 'the system (the rest of #' || r.id || ')', false, true)
      on conflict do nothing;
      perform dlv_pull_event(r.case_id, 'the rest is asked again tomorrow 00:01: ' || icare_pull_items_text(again_items, ' + '));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'status', st, 'code', cd, 'alert', al, 'got', g, 'missing', ms);
end $$;

-- the PC (or an agent) went silent. Called by the PC's own question and every 2 minutes by dlv_watch
create or replace function public.icare_pull_timeouts() returns int language plpgsql security definer set search_path = public as $$
declare x record; n int := 0;
begin
  for x in select id, status from icare_pull where (status in ('preparing', 'cancel') and taken_at < now() - interval '20 minutes') or (status = 'approved' and taken_at < now() - interval '30 minutes') order by id limit 20 loop
    -- after ✓ the PC may have pressed it in i-CARE: never tried again by itself, a person looks at the Snapshot
    if x.status = 'approved' then perform icare_pull_finish(x.id, 'done', 'unconfirmed', 'the Chronic PC stopped after ✓ – check i-CARE (Snapshot)', null, null, null, null);
    else perform icare_pull_finish(x.id, 'failed', 'pc_lost', 'the Chronic PC did not finish (20 min)', null, null, null, null); end if;
    n := n + 1;
  end loop;
  update icare_pull set status = 'cancel', code = 'no_answer', decided_by = 'timeout (10 min)', decided_at = now() where status = 'waiting' and waiting_at < now() - interval '10 minutes';
  return n;
end $$;

-- the next one for the PC; every check is made again here, at the moment it starts
create or replace function public.icare_pull_take(p_pc text, p_v int) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); is_dry boolean := coalesce((cfg->>'dry')::boolean, true) is not false; x record; r icare_pull; c dlv_case; pv dlv_provider; its jsonb; md text; since date; done_today int;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return jsonb_build_object('ok', true, 'off', true, 'job', null); end if;
  perform icare_pull_timeouts();
  select count(*) into done_today from icare_pull where status = 'done' and done_at >= ((now() at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo';
  if done_today >= greatest(1, least(500, coalesce((cfg->>'cap')::int, 150))) then return jsonb_build_object('ok', true, 'capped', true, 'job', null); end if;
  if exists (select 1 from icare_pull where status in ('preparing', 'waiting', 'approved', 'cancel')) then return jsonb_build_object('ok', true, 'busy', true, 'job', null); end if;   -- one at a time
  for x in select id, case_id from icare_pull where status = 'queued' and due_at <= now() and (dry or not is_dry) order by dry, due_at, id limit 10 loop
    select * into c from dlv_case where id = x.case_id for update;
    select * into r from icare_pull where id = x.id for update;
    if r.status <> 'queued' then continue; end if;
    if not dlv_pull_alive(c) then
      update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end, done_at = now() where id = r.id; continue; end if;
    select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
    if pv.id is null then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case has no pharmacy', done_at = now() where id = r.id; continue; end if;
    if coalesce(pv.icare_code, '') = '' then update icare_pull set status = 'failed', code = 'no_code', error = pv.name || ' has no i-CARE code (Admin › Pharmacy portal)', done_at = now() where id = r.id; continue; end if;
    its := icare_pull_left(c, r.dry);
    if r.rest then select coalesce(jsonb_agg(i), '[]'::jsonb) into its from jsonb_array_elements(its) i where exists (select 1 from jsonb_array_elements(r.items) o where o->>'n' = i->>'n'); end if;
    if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = r.id; continue; end if;
    md := case when not r.dry and coalesce((cfg->>'auto')::boolean, false) and coalesce(p_v, 0) >= 22 and icare_pull_pilot_done() >= 20 then 'auto' else 'assisted' end;
    -- an approval since the day we prepared the case counts (they may dispense by themselves days before their day), at most 15 days back
    since := coalesce(c.cycle_start, c.cycle); since := greatest(since - 15, least(since, (c.created_at at time zone 'Africa/Cairo')::date));
    update icare_pull set status = 'preparing', taken_at = now(), tries = tries + 1, pc = left(p_pc, 40), mode = md, items = its, others = icare_pull_others(c), pharmacy_id = pv.id, icare_code = pv.icare_code, code = null, error = null where id = r.id returning * into r;
    perform dlv_pull_event(r.case_id, 'the PC started (try ' || (jsonb_array_length(r.hist) + 1) || ')' || case when r.dry then ' – dry run' when md = 'auto' then ' – automatic' else ' – the agent checks' end);
    return jsonb_build_object('ok', true, 'job', jsonb_build_object('id', r.id, 'member', r.member, 'code', r.icare_code, 'items', r.items, 'others', r.others, 'mtype', r.mtype, 'dry', r.dry, 'auto', md = 'auto', 'since', since, 'waitMin', 10));
  end loop;
  return jsonb_build_object('ok', true, 'job', null);
end $$;

-- the last question before ✓: is it still this case, this pharmacy, these items, this screen? Automatic: this is where ✓ is given
create or replace function public.icare_pull_gate(p_id bigint, p_fp text, p_qty jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; cfg jsonb := icare_pull_cfg(); bad text; its jsonb; w text; k_code text;
begin
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  its := case when c.id is not null then icare_pull_left(c, false) end;
  if r.id is null then k_code := 'changed'; w := 'no such pull';
  elsif r.dry then k_code := 'dry'; w := 'dry run';
  elsif coalesce((cfg->>'on')::boolean, false) is not true or coalesce((cfg->>'dry')::boolean, true) then k_code := 'agent'; w := 'the withdrawal was switched off';
  elsif not (r.status = 'approved' or (r.status = 'preparing' and r.mode = 'auto')) then k_code := coalesce(r.code, 'changed'); w := 'not approved (' || r.status || ')';
  elsif not dlv_pull_alive(c) then k_code := 'case_closed'; w := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
  elsif coalesce(c.pharmacy_id, c.pref_pharmacy) is distinct from r.pharmacy_id then k_code := 'changed'; w := 'the pharmacy changed';
  elsif exists (select 1 from jsonb_array_elements(r.items) i where not exists (select 1 from jsonb_array_elements(its) o where o->>'n' = i->>'n' and o->>'medicine' is not distinct from i->>'medicine')) then k_code := 'changed'; w := 'the member’s items changed';
  elsif p_fp is distinct from r.fp or jsonb_typeof(p_qty) is distinct from 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then k_code := 'changed'; w := 'the i-CARE screen changed';
  elsif r.status = 'approved' and p_qty is distinct from r.qty then k_code := 'changed'; w := 'not the approved quantities';
  else
    select string_agg(x->>'name', ', ') into bad from jsonb_array_elements(r.rows) with ordinality t(x, k)
      where (p_qty->>(k::int - 1))::numeric > 0 and (x->>'m' = 'other' or (r.mode = 'auto' and (x->>'m' is distinct from 'agreed' or (p_qty->>(k::int - 1))::numeric > coalesce((x->>'want')::numeric, 0))));
    if bad is not null then k_code := 'not_agreed'; w := 'not agreed by the member: ' || left(bad, 120); end if;
  end if;
  if k_code is not null then return jsonb_build_object('ok', false, 'code', k_code, 'why', w); end if;
  if r.status = 'preparing' then update icare_pull set status = 'approved', decided_by = 'automatic', decided_at = now(), qty = p_qty where id = r.id; end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb), public.icare_pull_timeouts(), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_finish(bigint, text, text, text, text, text, jsonb, jsonb), public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) to service_role;

-- ---- 6. the agent ----
create or replace function public.icare_pull_decide(p_id bigint, p_ok boolean, p_fp text, p_qty jsonb) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text; c dlv_case; bad text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if p_ok and c.removed_at is not null then raise exception 'This case was removed'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then
    raise exception 'Only the case’s agent (%) or a manager / admin answers this pull', coalesce(c.agent, 'none yet – assign one');
  end if;
  if r.status <> 'waiting' then raise exception 'This pull is not waiting for a check (%)', r.status; end if;
  if p_ok then
    if r.dry then raise exception 'Dry run: ✓ is never pressed in a dry run'; end if;
    if p_fp is distinct from r.fp then raise exception 'The i-CARE screen changed – open it again'; end if;
    if jsonb_typeof(p_qty) <> 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then raise exception 'One quantity per medicine'; end if;
    if exists (select 1 from jsonb_array_elements(p_qty) q where jsonb_typeof(q) <> 'number' or (q)::numeric < 0
               or (q)::numeric > 9999) then raise exception 'Quantities must be 0 or more'; end if;
    -- 22a: only what the member agreed to
    select string_agg(x->>'name', ', ') into bad from jsonb_array_elements(r.rows) with ordinality t(x, k) where x->>'m' = 'other' and (p_qty->>(k::int - 1))::numeric > 0;
    if bad is not null then raise exception 'The member did not agree to: % – leave it at 0', left(bad, 150); end if;
    update icare_pull set status = 'approved', decided_by = coalesce(me, '?'), decided_at = now(), qty = p_qty where id = r.id returning * into r;
  else
    update icare_pull set status = 'cancel', code = 'agent', decided_by = coalesce(me, '?'), decided_at = now() where id = r.id returning * into r;
  end if;
  perform dlv_pull_event(r.case_id, case when p_ok then '✓ approved by ' || coalesce(me, '?') else 'cancelled by ' || coalesce(me, '?') end);
  return r;
end $$;
revoke all on function public.icare_pull_decide(bigint, boolean, text, jsonb) from public, anon;
grant execute on function public.icare_pull_decide(bigint, boolean, text, jsonb) to authenticated;

-- the correction path: what a person saw in i-CARE
--   confirmed    the approval is there (its number) → everyone is told
--   not_in_icare nothing was approved → it can be asked again
--   reversed     the wrong approval was cancelled in i-CARE → detached here and asked again on the case's pharmacy
create or replace function public.icare_pull_resolve(p_id bigint, p_how text, p_no text default null) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; me text; num text := regexp_replace(coalesce(p_no, ''), '\D', '', 'g');
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin answers this', coalesce(c.agent, 'none yet – assign one'); end if;
  if r.status <> 'done' or r.alert is null or r.alert = 'reversed' then raise exception 'There is no open question on this approval'; end if;
  if p_how = 'confirmed' and r.alert = 'wrong_pharmacy' then raise exception 'The approval is on another pharmacy – cancel it in i-CARE first'; end if;
  if p_how = 'confirmed' and r.alert = 'unconfirmed' and length(num) < 5 then raise exception 'Write the approval number (SSNBR) from the Snapshot'; end if;
  perform dlv_pull_event(r.case_id, 'answered by ' || coalesce(me, '?') || ': ' || replace(coalesce(p_how, '?'), '_', ' ') || coalesce(' · No. ' || nullif(num, ''), ''));
  if p_how = 'confirmed' then
    update icare_pull set alert = null, ssnbr = coalesce(nullif(num, ''), ssnbr), error = null where id = r.id returning * into r;
  elsif p_how = 'not_in_icare' and r.alert = 'unconfirmed' then
    update icare_pull set status = 'failed', alert = null, got = null, code = 'not_in_icare', error = 'not in i-CARE – checked by ' || coalesce(me, '?') where id = r.id returning * into r;
  elsif p_how = 'reversed' then
    update icare_pull set alert = 'reversed', error = 'cancelled in i-CARE – ' || coalesce(me, '?') where id = r.id returning * into r;
    if r.eob_path is not null and c.approval_path = r.eob_path then update dlv_case set approval_path = null, approval_at = null, approval_by = null where id = c.id; end if;
    if coalesce((icare_pull_cfg()->>'on')::boolean, false) then perform icare_pull_request(r.case_id); end if;
  else raise exception 'Unknown answer'; end if;
  return r;
end $$;
revoke all on function public.icare_pull_resolve(bigint, text, text) from public, anon;
grant execute on function public.icare_pull_resolve(bigint, text, text) to authenticated;

-- ---- 7. the case changes → its waiting withdrawal follows ----
create or replace function public.dlv_case_pull_sync() returns trigger language plpgsql security definer set search_path = public as $$
declare p icare_pull; its jsonb; pv dlv_provider; items_ch boolean; pday date;
begin
  items_ch := new.chosen is distinct from old.chosen or new.items is distinct from old.items;
  select * into p from icare_pull where case_id = new.id and status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') for update;
  if p.id is not null then
    if not dlv_pull_alive(new) then
      if p.status = 'queued' then update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when new.removed_at is not null then 'removed' else new.stage end, done_at = now() where id = p.id;
      elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'case_closed', decided_by = 'the case was stopped', decided_at = now() where id = p.id; end if;
    elsif new.pharmacy_id is null and old.pharmacy_id is not null then
      if p.status = 'queued' then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case came back from the pharmacy – asked again at the next send', done_at = now() where id = p.id;
      elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'taken_back', decided_by = 'the case came back', decided_at = now() where id = p.id; end if;
    else
      if items_ch or new.pharmacy_id is distinct from old.pharmacy_id then
        its := icare_pull_left(new, p.dry);
        select * into pv from dlv_provider where id = coalesce(new.pharmacy_id, new.pref_pharmacy);
        if p.status = 'queued' then
          if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = p.id;
          else
            update icare_pull set items = case when rest then items else its end, others = icare_pull_others(new), pharmacy_id = coalesce(pv.id, pharmacy_id), icare_code = coalesce(nullif(pv.icare_code, ''), icare_code) where id = p.id;
            if items_ch then perform dlv_pull_event(new.id, 'the waiting withdrawal now asks for: ' || icare_pull_items_text(its, ' + ')); end if;
            if new.pharmacy_id is distinct from old.pharmacy_id and pv.id is distinct from p.pharmacy_id then perform dlv_pull_event(new.id, 'the waiting withdrawal moved to ' || pv.name); end if;
          end if;
        elsif p.status = 'waiting' then update icare_pull set status = 'cancel', code = 'changed', decided_by = 'the case changed', decided_at = now() where id = p.id; end if;   -- preparing / approved: icare_pull_gate stops it before ✓
      end if;
      pday := dlv_dispense_day(new);
      if pday is distinct from dlv_dispense_day(old) and p.status = 'queued' and not p.rest and jsonb_array_length(p.hist) = 0 then
        update icare_pull set plan_day = pday, due_at = icare_pull_due(pday) where id = p.id;
        perform dlv_pull_event(new.id, 'the withdrawal moved to ' || to_char(icare_pull_due(pday) at time zone 'Africa/Cairo', 'DD/MM HH24:MI'));
      end if;
    end if;
  end if;
  -- an approval that is already out
  if dlv_pull_alive(old) and not dlv_pull_alive(new) and exists (select 1 from icare_pull where case_id = new.id and not dry and status = 'done' and alert is distinct from 'reversed') then
    perform dlv_notify('team', new.id, null, 'approval_left', 'bad', '⛔ The case was stopped after its approval – cancel it in i-CARE',
      (select string_agg(coalesce('No. ' || ssnbr || ' · ', '') || coalesce(icare_pull_items_text(got, ' + '), '?'), ' | ') from icare_pull where case_id = new.id and not dry and status = 'done' and alert is distinct from 'reversed'), 'left:' || new.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'));
  end if;
  if new.removed_at is null and new.pharmacy_id is not null and new.pharmacy_id is distinct from old.pharmacy_id then
    update icare_pull set alert = 'wrong_pharmacy' where case_id = new.id and not dry and status = 'done' and alert is null and pharmacy_id <> new.pharmacy_id;
  end if;
  if items_ch and new.removed_at is null and jsonb_array_length(coalesce(new.chosen, '[]'::jsonb)) > 0 then
    update icare_pull x set alert = 'items_changed' where case_id = new.id and not dry and status = 'done' and alert is null
       and exists (select 1 from jsonb_array_elements(coalesce(x.got, '[]'::jsonb)) g where jsonb_typeof(g->'n') = 'number' and not new.chosen @> (g->'n'));
  end if;
  -- restored: a withdrawal that the removal stopped is asked again
  if old.removed_at is not null and new.removed_at is null and new.pharmacy_id is not null and dlv_pull_alive(new)
     and exists (select 1 from icare_pull where case_id = new.id and status = 'cancelled' and code = 'case_closed') and coalesce((icare_pull_cfg()->>'on')::boolean, false) then
    begin perform icare_pull_request(new.id); exception when others then perform dlv_pull_event(new.id, 'not asked again after the restore: ' || left(sqlerrm, 160)); end;
  end if;
  return null;
exception when others then   -- never blocks the case, but never silent either
  raise warning 'withdrawal of case % did not follow the change: %', new.id, sqlerrm;
  begin perform dlv_notify('team', new.id, null, 'automation_error', 'bad', '⛔ The waiting withdrawal did not follow a change of the case', sqlerrm, 'err:sync:' || new.id || ':' || to_char(now(), 'YYYYMMDD')); exception when others then null; end;
  return null;
end $$;
drop trigger if exists dlv_case_pull_sync on public.dlv_case;
create trigger dlv_case_pull_sync after update of stage, removed_at, chosen, items, pharmacy_id, dispense_date, cycle_start, decision on public.dlv_case for each row execute function public.dlv_case_pull_sync();

-- the steps an agent must see in the app (also agents without a WhatsApp number); not for their own changes
create or replace function public.dlv_case_notice() returns trigger language plpgsql security definer set search_path = public as $$
declare t text; lv text; who text;
begin
  if new.stage is not distinct from old.stage or new.removed_at is not null or coalesce(current_setting('dlv.remove', true), '') = '1' then return null; end if;
  select name into who from profiles where id = auth.uid();
  if who is not null and who = new.agent then return null; end if;
  select x.t, x.lv into t, lv from (values ('agreed', '✅ The member agreed', 'ok'), ('not_needed', '✖ The member does not need it this month', 'info'), ('item_missing', '⚠ Item missing at the pharmacy – call the member', 'bad'),
    ('delivery_failed', '⛔ Delivery failed – call the member', 'bad'), ('delivered', '🎉 Delivered', 'ok')) x(st, t, lv) where x.st = new.stage;
  if new.stage = 'rated' and new.rating <= 3 then t := '⭐ Rated ' || new.rating || ' / 5 – please call'; lv := 'bad'; end if;
  if t is null then return null; end if;
  perform dlv_notify('team', new.id, null, 'stage_' || new.stage, lv, t, coalesce(who, nullif(current_setting('dlv.actor', true), '')), 'stage:' || new.id || ':' || new.stage || ':' || extract(epoch from new.stage_at)::bigint);
  return null;
exception when others then raise warning 'notice not made for case %: %', new.id, sqlerrm; return null;
end $$;
drop trigger if exists dlv_case_notice on public.dlv_case;
create trigger dlv_case_notice after update of stage on public.dlv_case for each row execute function public.dlv_case_notice();

-- ---- 8. the pharmacy may dispense and deliver while a REAL withdrawal is waiting (20261222090000 + this) ----
create or replace function public.dlv_provider_step(p_case bigint, p_provider bigint, p_to text, p_missing jsonb, p_fail text, p_actor text)
returns public.dlv_case language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; allowed text[];
begin
  select * into pv from dlv_provider where id = p_provider and active;
  if pv.id is null then raise exception 'This pharmacy cannot use the portal now'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or not (case when c.pharmacy_id is not null then c.pharmacy_id = pv.id else dlv_prov_key(c.provider) = any (pv.match_keys) end) then
    raise exception 'Case not found';
  end if;
  allowed := case when pv.delivers then array['received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivered', 'delivery_failed']
                  else array['received', 'preparing', 'item_missing', 'ready', 'dispensed'] end;
  if not (p_to = any (allowed)) or c.stage not in ('at_provider', 'received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivery_failed') then
    raise exception 'Not allowed from the portal: % → %', c.stage, p_to;
  end if;
  if c.stage = 'delivery_failed' and p_to <> 'out_for_delivery' then raise exception 'Not allowed from the portal: % → %', c.stage, p_to; end if;
  if p_to = 'item_missing' and (p_missing is null or jsonb_typeof(p_missing) <> 'array' or jsonb_array_length(p_missing) = 0) then raise exception 'Choose the missing item'; end if;
  -- (19 Dec 2026) "dispensed" from the portal only with the i-CARE approval – or (22a) while our own real withdrawal is planned for it
  if p_to = 'dispensed' and c.approval_path is null and not exists (select 1 from icare_pull where case_id = c.id and not dry and status in ('queued', 'preparing', 'waiting', 'approved')) then raise exception 'Upload the approval first'; end if;
  perform set_config('dlv.actor', left(coalesce(p_actor, 'Pharmacy'), 120), true);
  update dlv_case set stage = p_to,
    missing = case when p_to = 'item_missing' then p_missing else missing end,
    fail_reason = case when p_to = 'delivery_failed' then left(p_fail, 300) else fail_reason end
  where id = p_case returning * into c;
  perform set_config('dlv.actor', '', true);
  return c;
end $$;
revoke all on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.dlv_provider_step(bigint, bigint, text, jsonb, text, text) to service_role;

-- the group's "new cases" (20261230090000) + "the approval comes on DD/MM, prepare it now"
create or replace function public.dlv_group_text(p_log bigint) returns text language sql stable security definer set search_path = public as $$
  with l as (select g.*, b.day, b.provider_id from dlv_batch_log g join dlv_batch b on b.id = g.batch_id where g.id = p_log),
  f as (select coalesce((x->>'on')::boolean, false) and not coalesce((x->>'dry')::boolean, true) as live from icare_pull_cfg() x),
  c as (select row_number() over (order by c.id) n, c.id, nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), '') first,
          case when f.live and dlv_dispense_day(c) > (now() at time zone 'Africa/Cairo')::date then ' (الموافقة هتتسحب ' || to_char(dlv_dispense_day(c), 'DD/MM') || ' – جهّز الطلب عادي)' else '' end plan,
          (select string_agg(i->>'medicine' || coalesce(' × ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'qty_type', ''), ''), ''), ' + ' order by k)
             from jsonb_array_elements(c.items) with ordinality t(i, k)
            where jsonb_array_length(c.chosen) = 0 or c.chosen @> to_jsonb((k - 1)::int)) items
        from dlv_case c, l, f where c.id = any (l.cases))
  select '📦 طلبات جديدة من ثروة لايف للتأمين – ' || p.name || E'\n'
      || 'يوم التوصيل: ' || to_char(l.day, 'DD/MM/YYYY') || E'\n'
      || 'عدد الطلبات: ' || (select count(*) from c) || E'\n\n'
      || coalesce((select string_agg(n || ') ' || coalesce(first, 'عميل') || ' – ' || coalesce(items, '—') || plan, E'\n' order by n) from c where n <= 30), '')
      || case when (select count(*) from c) > 30 then E'\n… و ' || ((select count(*) from c) - 30) || ' طلبات تانية على البوابة' else '' end
      || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
  from l join dlv_provider p on p.id = l.provider_id
$$;
revoke all on function public.dlv_group_text(bigint) from public, anon, authenticated;

-- ---- 9. the watch, every 2 minutes ----
create or replace function public.dlv_watch() returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); h jsonb; x record; c dlv_case; n_late int := 0; n_again int := 0; n_told int := 0; n_noap int := 0; tonight int; cai timestamp := now() at time zone 'Africa/Cairo'; t text;
begin
  perform icare_pull_timeouts();
  if coalesce((cfg->>'on')::boolean, false) then
    -- due 30 minutes ago and still not started (the PC is off, i-CARE is signed out, or the switch went to dry run)
    for x in select p.id, p.case_id, p.due_at from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < now() - interval '30 minutes' order by p.due_at limit 50 loop
      if dlv_notify('team', x.case_id, x.id, 'pull_late', 'bad', '⏰ The withdrawal did not start', 'Planned for ' || to_char(x.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || '. Check that the Chronic PC is on and i-CARE is signed in – it starts by itself then', 'late:' || x.id || ':' || to_char(cai, 'YYYYMMDD')) then
        n_late := n_late + 1; select * into c from dlv_case where id = x.case_id;
        if n_late <= 5 then perform dlv_agent_send(c, '⏰ The approval withdrawal did not start – check the Chronic PC and the i-CARE sign-in', 'dlv:' || c.id || ':late:' || x.id || ':' || to_char(cai, 'YYYYMMDD'), null); end if;
      end if;
    end loop;
    -- evening check: something waits for 00:01 and i-CARE is not signed in (the code stays a person's step)
    select count(*) into tonight from icare_pull p where p.status = 'queued' and not p.dry and p.due_at between now() and now() + interval '5 hours';
    if tonight > 0 and extract(hour from cai) >= 20 then
      select ps.value into h from portal_state ps where ps.key = 'icare_health';
      if h->>'state' is distinct from 'ok' or coalesce(nullif(h->>'at', '')::timestamptz, '-infinity') < now() - interval '15 minutes' then
        perform dlv_notify('team', null, null, 'icare_not_ready', 'bad', '🔑 Sign in to i-CARE before midnight', tonight || ' approval(s) are planned for 00:01 and i-CARE is not connected now', 'ready:' || to_char(cai, 'YYYYMMDD'));
      end if;
    end if;
    -- delivered, and no approval is on its way
    if not coalesce((cfg->>'dry')::boolean, true) then
      for x in select d.id from dlv_case d where d.stage in ('delivered', 'rated') and d.removed_at is null and d.approval_path is null and d.stage_at > now() - interval '7 days'
                 and not exists (select 1 from icare_pull p where p.case_id = d.id and not p.dry and (p.status in ('queued', 'preparing', 'waiting', 'approved', 'cancel') or (p.status = 'done' and p.alert is null))) limit 50 loop
        if dlv_notify('team', x.id, null, 'no_approval', 'bad', '⛔ Delivered without an approval', 'Withdraw it now from the case, or attach it by hand', 'noap:' || x.id) then n_noap := n_noap + 1; end if;
      end loop;
    end if;
  end if;
  -- WhatsApp that failed: once more after 10 minutes, then the agent hears it in the app (the pharmacy still has it on the portal)
  for x in select w.id, w.ref, w.purpose, w.error, w.resent, w.chat_name from wa_outbox w where w.status = 'failed' and w.ref like 'dlv:%' and w.created_at > now() - interval '24 hours' and coalesce(w.taken_at, w.created_at) < now() - interval '10 minutes'
             and not exists (select 1 from dlv_notice n where n.once_key = 'wa:' || w.id) order by w.id limit 50 loop
    -- the case was stopped meanwhile: an old message is not sent any more (only "stop" to the pharmacy still is)
    if x.purpose <> 'dlv_group_stop' and exists (select 1 from dlv_case d where d.id = substring(x.ref from '^dlv:(\d+)')::bigint and (d.removed_at is not null or d.stage in ('cancelled', 'not_needed'))) then continue; end if;
    if x.resent = 0 and coalesce(x.error, '') !~* '^(not sent|no answer from the PC|not a|group no longer)' then   -- "no answer" may have been delivered: never twice
      update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by itself: ' || left(coalesce(x.error, ''), 150) where id = x.id and status = 'failed'; n_again := n_again + 1;
    else
      t := substring(x.ref from '^dlv:(\d+)');
      if exists (select 1 from dlv_case where id = t::bigint) and dlv_notify('team', t::bigint, null, 'msg_failed', 'warn', '✉ A WhatsApp was not delivered', coalesce(x.chat_name, '') || ' (' || x.purpose || '): ' || left(coalesce(x.error, '?'), 200) || case when x.purpose like 'dlv_group%' then ' – the pharmacy sees it on the portal' else ' – please call' end, 'wa:' || x.id) then n_told := n_told + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('late', n_late, 'resent', n_again, 'told', n_told, 'no_approval', n_noap);
end $$;
revoke all on function public.dlv_watch() from public, anon, authenticated;
grant execute on function public.dlv_watch() to service_role;
do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('dlv_watch') where exists (select 1 from cron.job where jobname = 'dlv_watch');
    perform cron.schedule('dlv_watch', '*/2 * * * *', 'select public.dlv_watch();');
  end if;
end $do$;
notify pgrst, 'reload schema';
