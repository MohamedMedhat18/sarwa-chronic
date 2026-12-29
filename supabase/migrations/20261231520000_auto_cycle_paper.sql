-- Part B, step 2 (28 Dec 2026): the monthly cycle by itself – ON PAPER ONLY.
-- Every evening it asks, for the pilot, the members with a standing consent and the members with an open case: would this cycle go by itself
-- tomorrow, and if not, why? It writes the answer in its own two tables. It cannot withdraw, send, or change a case:
--   1. what writes is owned by the role refill_dry, which has rights on refill_run and refill_log and on no other table;
--   2. what reads (refill_facts, refill_people, …) is STABLE: the database refuses a write in it;
--   3. a row with dry = false cannot be stored; 4. there is no "live" value: anything but the word paper is off;
--   5. this file checks 1 at the end and undoes itself when it is not true.
-- refill_judge holds every rule, in one place, and reads nothing: facts in, answer out. A fact that is not known is a stop, never a pass.
-- Medicines are compared by the exact code only.
-- Undo: select cron.unschedule('refill_tick'); drop table refill_log, refill_run, refill_consent, refill_words; drop the functions refill_* of this file (not refill_copy);
--       revoke usage on schema public from refill_dry; drop role refill_dry;
begin;
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'refill_dry') then create role refill_dry nologin noinherit; end if;
end $$;
grant refill_dry to postgres with inherit true, set true;

-- ───────────── the consent: rows are added and ended, never changed or deleted ─────────────
create table if not exists public.refill_words (   -- the text the member agrees to; usable only after an admin approved it
  ver text primary key, body text not null check (length(body) >= 60), made_at timestamptz not null default now(),
  approved_at timestamptz, approved_by uuid, approved_by_name text);
create table if not exists public.refill_consent (
  id bigserial primary key, member text not null check (member ~ '^\d{4,12}$'),
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 40),   -- [{code, desc, qty, unit, daily}] copied from GlobeMed by the server
  pharmacy_id bigint not null references public.dlv_provider(id),
  address text not null check (length(btrim(address)) >= 10), area text not null check (length(btrim(area)) >= 2),
  days smallint[] not null check (cardinality(days) between 1 and 7 and days <@ '{0,1,2,3,4,5,6}'::smallint[]),   -- 0 = Sunday
  slot text not null check (slot ~ '^\d\d:\d\d–\d\d:\d\d$'), within_days int not null check (within_days between 0 and 14),
  channel text not null check (channel in ('whatsapp', 'call')),
  words text not null, words_ver text not null references public.refill_words(ver),
  source text not null check (source in ('member_whatsapp', 'member_call', 'member_email', 'member_in_person')),
  evidence text not null check (length(btrim(evidence)) >= 5),
  given_at timestamptz not null, valid_from date not null, valid_until date not null, check (valid_until > valid_from and valid_until <= valid_from + 366),
  replaces bigint references public.refill_consent(id),
  added_at timestamptz not null default now(), added_by uuid not null, added_by_name text not null,
  ended_at timestamptz, ended_how text check (ended_how in ('revoked', 'replaced')), ended_source text, ended_note text, ended_by uuid, ended_by_name text,
  check ((ended_at is null) = (ended_how is null)), check (lower(btrim(address)) <> lower(btrim(area))));
create unique index if not exists refill_consent_active on public.refill_consent (member) where ended_at is null;

-- ───────────── the paper run ─────────────
create table if not exists public.refill_run (
  id bigserial primary key, member text not null, cycle date not null check (extract(day from cycle) = 1),
  unique (member, cycle),                              -- one row for a member and a month, however often it is asked
  dry boolean not null default true check (dry), rule_set text not null, pilot boolean not null default false,
  case_id bigint, consent_id bigint, pharmacy_id bigint, day date, done_by date,
  verdict text not null check (verdict in ('pass', 'stop')), reasons text[] not null default '{}', check ((verdict = 'pass') = (cardinality(reasons) = 0)),
  checks jsonb not null default '[]', plan jsonb not null default '[]', items jsonb not null default '[]',
  evals int not null default 1, first_at timestamptz not null default now(), last_at timestamptz not null default now(),
  decided_at timestamptz,                              -- the evening before the day: frozen from here
  settle text check (settle in ('complete', 'approved_only', 'differs', 'other_pharmacy', 'day_changed', 'not_seen', 'not_measured')), settle_at timestamptz,
  revoked_at timestamptz, closed_at timestamptz);
create index if not exists refill_run_cycle on public.refill_run (cycle, id);
create table if not exists public.refill_log (         -- add only; codes and rules, no name, address or balance
  id bigserial primary key, at timestamptz not null default now(), run_id bigint, member text not null, cycle date,
  dry boolean not null default true check (dry),
  kind text not null check (kind in ('evaluated', 'changed', 'decided', 'would_do', 'settled', 'revoked', 'missed', 'consent', 'error', 'tick')),
  step text, rule text not null, consent_id bigint, detail jsonb not null default '{}', once_key text unique);
create index if not exists refill_log_run on public.refill_log (run_id, id);
create or replace function public.refill_log_keep() returns trigger language plpgsql set search_path = public as $$ begin raise exception 'refill_log can only be added to'; end $$;
drop trigger if exists refill_log_keep on public.refill_log;
create trigger refill_log_keep before update or delete on public.refill_log for each row execute function public.refill_log_keep();
drop trigger if exists refill_log_keep_all on public.refill_log;
create trigger refill_log_keep_all before truncate on public.refill_log for each statement execute function public.refill_log_keep();

do $$ declare t text; begin
  foreach t in array array['refill_words', 'refill_consent', 'refill_run', 'refill_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists %I on public.%I', 'members read ' || t, t);
    execute format('create policy %I on public.%I for select to authenticated using ((select public.is_member()))', 'members read ' || t, t);
  end loop;
end $$;
revoke all on sequence public.refill_consent_id_seq, public.refill_run_id_seq, public.refill_log_id_seq from public, anon, authenticated, service_role;
drop policy if exists "paper run writes refill_run" on public.refill_run;
create policy "paper run writes refill_run" on public.refill_run for all to refill_dry using (true) with check (true);
drop policy if exists "paper run reads refill_log" on public.refill_log;
create policy "paper run reads refill_log" on public.refill_log for select to refill_dry using (true);
drop policy if exists "paper run adds refill_log" on public.refill_log;
create policy "paper run adds refill_log" on public.refill_log for insert to refill_dry with check (true);
grant usage on schema public to refill_dry;
grant select, insert, update on public.refill_run to refill_dry;
grant select, insert on public.refill_log to refill_dry;
grant usage on sequence public.refill_run_id_seq, public.refill_log_id_seq to refill_dry;

-- ───────────── reading (STABLE: no write is possible in them) ─────────────
create or replace function public.refill_date(p text) returns date language plpgsql immutable set search_path = public as $$
declare g text[];
begin
  g := regexp_match(btrim(coalesce(p, '')), '^(\d{1,2})/(\d{1,2})/(\d{4})'); if g is not null then return make_date(g[3]::int, g[2]::int, g[1]::int); end if;
  g := regexp_match(btrim(coalesce(p, '')), '^(\d{4})-(\d{2})-(\d{2})'); if g is not null then return make_date(g[1]::int, g[2]::int, g[3]::int); end if;
  return null;
exception when others then return null;
end $$;

create or replace function public.refill_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  with s as (select e.d->'value' v from events e where e.type = 'settings' and e.d->>'section' = 'refillDry' order by e.seq desc limit 1)
  select jsonb_build_object('paper', coalesce((select v->>'mode' = 'paper' from s), false),
    'margin', least(200, coalesce((select case when v->>'limitMarginPct' ~ '^\d{1,3}$' then (v->>'limitMarginPct')::int end from s), 25)),
    'tol', least(50, coalesce((select case when v->>'priceTolPct' ~ '^\d{1,2}(\.\d)?$' then (v->>'priceTolPct')::numeric end from s), 0)),
    'pilot', coalesce((select jsonb_agg(distinct x) from s, jsonb_array_elements_text(case when jsonb_typeof(v->'pilot') = 'array' then v->'pilot' else '[]'::jsonb end) x where x ~ '^\d{4,12}$'), '[]'::jsonb))
$$;

-- who is asked about, with the first day of the member's cycle, of the one before and of the next one
create or replace function public.refill_people(p_cycle date) returns table (member text, pilot boolean, nd date, pv date, nx date, start_known boolean)
language sql stable security definer set search_path = public as $$
  with p as (select x as member, true as pilot from jsonb_array_elements_text(refill_cfg()->'pilot') x
             union all select c.member, false from refill_consent c where c.ended_at is null
             union all select c.member, false from dlv_case c where c.cycle = p_cycle and c.removed_at is null and c.source = 'globemed'),
  q as (select p.member, bool_or(p.pilot) pilot from p group by p.member), cd as materialized (select * from chronic_cycle_days())
  select q.member, q.pilot, cycle_start_of(p_cycle, cd.day), cycle_start_of((p_cycle - interval '1 month')::date, cd.day), cycle_start_of((p_cycle + interval '1 month')::date, cd.day),
         exists (select 1 from contract_info i where i.contract = m.contract and i.start_day is not null) or exists (select 1 from holder_days h where h.policy_holder = m.policy_holder and h.start_day is not null)
      or exists (select 1 from (select distinct on (e.d->>'section') e.d->>'section' sec, e.d->'value' v from events e where e.type = 'settings' and e.d->>'section' in ('contractDays', 'holderDays') order by e.d->>'section', e.seq desc) s
                  where (s.sec = 'contractDays' and s.v ? coalesce(m.contract, '')) or (s.sec = 'holderDays' and s.v ? coalesce(m.policy_holder, '')))
    from q left join chronic_member m on m.member = q.member left join cd on cd.contract = m.contract
$$;

-- the dispense day of a member's cycle: the case's own, else the member's usual day
create or replace function public.refill_day(p_member text, p_cycle date, p_nd date) returns date language plpgsql stable security definer set search_path = public as $$
declare c dlv_case; em date; k jsonb;
begin
  select * into c from dlv_case where member = p_member and cycle = p_cycle and removed_at is null order by (source = 'globemed') desc, id limit 1;
  if c.id is not null and c.source = 'globemed' then return dlv_dispense_day(c); end if;
  select (max(export_month) || '-01')::date into em from chronic_member;
  select items into k from refill_consent where member = p_member and ended_at is null;
  return (select cycle_day_in(p_nd, max(l.last_dist)) from member_meds l where l.member = p_member and l.last_dist >= em and (k is null or upper(btrim(l.med_code)) in (select x->>'code' from jsonb_array_elements(k) x)));
end $$;
create index if not exists events_create_member on public.events ((d->>'member')) where type = 'ticket.create';   -- the open tickets of one member

-- everything the rules need to know about one member and one cycle, as it is now
create or replace function public.refill_facts(p_member text, p_cycle date, p_nd date, p_pv date, p_nx date, p_start_known boolean, p_now timestamptz) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f jsonb; cfg jsonb := refill_cfg(); tod date := (p_now at time zone 'Africa/Cairo')::date; em date; k refill_consent; c dlv_case; pr dlv_provider; ic record; m chronic_member; st chronic_member_state; vday date; lim jsonb; cov date;
begin
  select (max(export_month) || '-01')::date into em from chronic_member;
  select * into st from chronic_member_state limit 1;
  select * into m from chronic_member where member = p_member limit 1;
  select * into k from refill_consent where member = p_member and ended_at is null;
  select d, read_at into ic from member_icare where member = p_member limit 1;
  select * into c from dlv_case where member = p_member and cycle = p_cycle and removed_at is null order by (source = 'globemed') desc, id limit 1;
  select * into pr from dlv_provider where id = coalesce(k.pharmacy_id, c.pharmacy_id, c.pref_pharmacy);
  vday := refill_day(p_member, p_cycle, p_nd);
  -- the same limit lines as icare_pull_flags, but every one of them, and one without a balance is kept as unknown
  select coalesce(jsonb_agg(jsonb_build_object('k', z.k, 'bal', z.bal, 'curr', z.curr)), '[]') into lim from (
    select case when l->>'level' ~* '^AML' or l->>'desc' ~* 'annual maximum' then 'aml' when l->>'level' ~* 'disease' and l->>'desc' ~* 'chronic|مزمن' then 'chronic'
                when coalesce(l->>'level', '') !~* 'disease' and l->>'desc' ~* 'prescription\s*medicine' then case when l->>'desc' ~* 'acute' then 'acute' else 'prescription' end end k,
           case when l->>'balance' ~ '^\s*-?\d+(\.\d+)?\s*$' then (l->>'balance')::numeric end bal, upper(btrim(coalesce(l->>'curr', ''))) curr
      from jsonb_array_elements(case when jsonb_typeof(ic.d->'limits') = 'array' then ic.d->'limits' else '[]'::jsonb end) l) z where z.k is not null;
  cov := refill_date(coalesce(nullif(ic.d#>>'{cover,expiry}', ''), ic.d#>>'{admin,expiry}'));
  f := jsonb_build_object('member', p_member, 'today', tod, 'cycle', p_cycle, 'nd', p_nd, 'pv', p_pv, 'nx', p_nx, 'start_known', coalesce(p_start_known, false), 'day', vday, 'margin', cfg->'margin', 'tol', cfg->'tol',
    'consent', case when k.id is not null then jsonb_build_object('id', k.id, 'from', k.valid_from, 'until', k.valid_until, 'items', k.items, 'pharmacy', k.pharmacy_id, 'address', k.address, 'days', to_jsonb(k.days), 'slot', k.slot, 'within', k.within_days, 'channel', k.channel) end,
    'optout', exists (select 1 from dlv_optout o where o.member = p_member and o.removed_at is null), 'mobile', coalesce(m.has_mobile, false),
    'read_h', round(extract(epoch from p_now - ic.read_at) / 3600.0, 1), 'meds_n', case when jsonb_typeof(ic.d->'meds') = 'array' then jsonb_array_length(ic.d->'meds') end,
    'file_ok', coalesce(st.file->>'waiting' = '0' and st.file->>'check_bad' = '0' and (st.file->>'check_n') ~ '^[1-9]\d*$' and st.due_at is null and (st.file->>'uploaded' = '0' or st.last_at >= (st.file->>'at')::timestamptz), false),
    'file_month', em,
    'cover_icare', cov, 'cover_contract', (select i.expiry from contract_info i where i.contract = m.contract), 'limits', lim,
    'black', case when jsonb_typeof(ic.d->'admin') is distinct from 'object' or not (ic.d->'admin' ? 'blacklistDate') then 'unknown' when coalesce(ic.d#>>'{admin,blacklistDate}', '') <> '' then 'yes' else 'no' end,
    'pharmacy', case when pr.id is not null then jsonb_build_object('id', pr.id, 'active', coalesce(pr.active, false), 'code', coalesce(btrim(pr.icare_code), ''), 'icare_name', coalesce(icare_name_key(pr.icare_name), '')) end);
  f := f || jsonb_build_object(
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('code', y.code, 'desc', btrim(l.med_desc), 'qty', l.qty, 'unit', btrim(l.qty_type), 'daily', l.daily, 'price', l.unit_price, 'cs', l.cov_start, 'ce', l.cov_end, 'last', l.last_dist,
                 'cost', greatest(nullif(l.net, 0), med_month_cost(l.qty, l.unit_price, l.monthly)), 'priced', med_month_cost(l.qty, l.unit_price, l.monthly) is not null,
                 'state', med_next_state(l.cov_start, l.cov_end, l.last_dist, em, vday, p_nx, tod),
                 'was', (select coalesce(jsonb_agg(distinct jsonb_build_object('qty', r.qty, 'unit', r.qty_type, 'daily', r.daily, 'price', r.unit_price, 'desc', r.med_desc)), '[]') from refill_line r where r.member = p_member and r.med_code = y.code
                           and r.last_dist >= p_pv and r.last_dist < p_nd)) order by y.code), '[]')
               from member_meds l cross join lateral (select upper(btrim(l.med_code)) code) y where l.member = p_member and l.last_dist >= (em - interval '2 months')::date),
    'snap', (select coalesce(jsonb_agg(jsonb_build_object('code', upper(btrim(x->>'code')), 'date', x->>'date')), '[]') from jsonb_array_elements(case when jsonb_typeof(ic.d->'meds') = 'array' then ic.d->'meds' else '[]'::jsonb end) x where x->>'date' ~ '^\d{4}-\d\d-\d\d$'),
    -- every case of this cycle, the stopped ones too
    'cases', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'live', o.removed_at is null and o.stage not in ('cancelled', 'not_needed'), 'approved', o.approval_path is not null, 'source', o.source, 'stage', o.stage, 'decision', o.decision, 'pharmacy', coalesce(o.pharmacy_id, o.pref_pharmacy),
                 'address', nullif(btrim(coalesce(o.address, '')), ''), 'slot_date', o.slot_date, 'slot', nullif(btrim(coalesce(o.slot_window, '')), ''),
                 'codes', (select coalesce(jsonb_agg(upper(btrim(coalesce(i->>'med_code', ''))) order by upper(btrim(coalesce(i->>'med_code', '')))), '[]') from jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end) with ordinality t(i, n)
                            where jsonb_typeof(o.chosen) is distinct from 'array' or o.chosen = '[]'::jsonb or o.chosen @> to_jsonb((n - 1)::int))) order by o.id), '[]') from dlv_case o where o.member = p_member and o.cycle = p_cycle),
    'case_id', case when c.source = 'globemed' then c.id end,
    -- the withdrawals asked this cycle. The case's own plan for this very day and pharmacy, not touched yet, is what the paper run stands for: it is not counted
    'pulls', (select count(*) from icare_pull p join dlv_case o on o.id = p.case_id where o.member = p_member and o.cycle = p_cycle and not p.dry and p.status <> 'cancelled'
               and not coalesce(p.case_id = c.id and p.status = 'queued' and p.tries = 0 and not p.rest and p.plan_day = vday and p.pharmacy_id = pr.id, false)),
    'questions', (select count(*) from icare_pull p where p.member = p_member and not p.dry and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed')),
    'twins', case when c.id is null then 0 else (select count(*) from jsonb_array_elements(dlv_case_twins(c)) w where (w->>'hard')::boolean) end,
    'not_on_icare', (select count(*) from member_meds l left join member_med_live v on v.member = l.member and v.med_code = l.med_code where l.member = p_member and l.last_dist >= em and med_not_on_icare(ic.d, ic.read_at, l.med_code, l.status, v.live, l.last_dist)),
    'tickets', json_array_length(portal_member_context(p_member, '', '')->'open_tickets'),
    'before', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'delivered', exists (select 1 from dlv_event e where e.case_id = o.id and e.to_stage = 'delivered'), 'missing', case when jsonb_typeof(o.missing) = 'array' then jsonb_array_length(o.missing) else 0 end,
                 'rating', case when exists (select 1 from dlv_event e where e.case_id = o.id and e.to_stage = 'rated' and e.actor_name = 'Member (WhatsApp poll)') then o.rating end,
                 'got', refill_got(o.id)) order by o.id), '[]') from dlv_case o where o.member = p_member and o.cycle = (p_cycle - interval '1 month')::date and o.removed_at is null and o.source = 'globemed' and o.stage not in ('not_needed')));
  return f;
end $$;

-- what our own finished withdrawals of a case really got, per code and unit; null = an entry without a code, a number or a unit, so nothing is proven
create or replace function public.refill_got(p_case bigint) returns jsonb language sql stable security definer set search_path = public as $$
  -- an entry holds the number of the item (n): its code is the one of i-CARE's own row, else of the item that was asked – the same order as gotCode in the portal function
  with g as (select upper(btrim(coalesce(nullif(x->>'code', ''),
                      (select y->>'code' from jsonb_array_elements(case when jsonb_typeof(p.rows) = 'array' then p.rows else '[]'::jsonb end) y where x ? 'n' and y->'n' = x->'n' and coalesce(y->>'code', '') <> '' limit 1),
                      (select y->>'med_code' from jsonb_array_elements(case when jsonb_typeof(p.items) = 'array' then p.items else '[]'::jsonb end) y where x ? 'n' and y->'n' = x->'n' limit 1), ''))) code, upper(btrim(coalesce(x->>'unit', ''))) unit, case when x->>'qty' ~ '^\d+(\.\d+)?$' then (x->>'qty')::numeric end qty
               from icare_pull p cross join lateral jsonb_array_elements(case when jsonb_typeof(p.got) = 'array' then p.got else '[]'::jsonb end) x where p.case_id = p_case and not p.dry and p.status = 'done' and p.alert is null)
  select case when exists (select 1 from g where code = '' or unit = '' or qty is null) then null
              else coalesce((select jsonb_agg(jsonb_build_object('code', s.code, 'unit', s.unit, 'qty', s.qty) order by s.code, s.unit) from (select code, unit, sum(qty) qty from g group by 1, 2) s), '[]'::jsonb) end
$$;

-- ───────────── THE RULES ─────────────
-- f = refill_facts. Every rule is looked at, also after the first stop. ok: true holds · false stops · null does not apply / cannot be known before the day
create or replace function public.refill_judge(f jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare
  o jsonb := '[]'; k jsonb := nullif(f->'consent', 'null'::jsonb); ph jsonb := nullif(f->'pharmacy', 'null'::jsonb); c jsonb; b jsonb; i jsonb; l jsonb; w jsonb; x jsonb; its jsonb := '[]'; got jsonb;
  tod date := (f->>'today')::date; vd date := (f->>'day')::date; nd date := (f->>'nd')::date; pv date := (f->>'pv')::date; nx date := (f->>'nx')::date; done date; within int; e date; cost numeric := 0; need numeric; tol numeric := coalesce((f->>'tol')::numeric, 0); n int; bad text; pct numeric; cc text; why text[]; plan jsonb := '[]'; auth text;
begin
  if tod is null or nd is null or pv is null or nx is null then return jsonb_build_object('verdict', 'stop', 'reasons', '["day_unknown"]'::jsonb, 'checks', jsonb_build_array(refill_c('day', 'day_unknown')), 'plan', plan, 'items', its); end if;
  within := coalesce((k->>'within')::int, 5);
  select z into c from jsonb_array_elements(f->'cases') z where (z->>'live')::boolean order by (z->>'source' = 'globemed') desc, (z->>'id')::bigint limit 1;
  done := greatest(vd + within, (c->>'slot_date')::date);

  -- 1 consent
  bad := case when k is null then 'no_consent' when vd < (k->>'from')::date then 'consent_not_started' when (k->>'until')::date < done then 'consent_ends_first' when (k->>'until')::date is null or (k->>'from')::date is null then 'no_consent' end;
  o := o || refill_c('consent', bad, null, k->>'from' || ' → ' || (k->>'until'), done::text);
  -- 2 contact
  if (f->>'optout')::boolean is distinct from false then o := o || refill_c('contact', 'do_not_contact');
  elsif coalesce(k->>'channel', 'whatsapp') = 'whatsapp' and (f->>'mobile')::boolean is distinct from true then o := o || refill_c('contact', 'no_mobile');
  else o := o || refill_c('contact', null); end if;
  -- 3 the day
  bad := case when vd is null then 'day_unknown' when vd <= tod then 'day_passed' when vd < nd or vd >= nx then 'day_outside' when (f->>'start_known')::boolean is distinct from true then 'start_day_unknown' end;
  o := o || refill_c('day', bad, null, vd::text, null);
  -- 4 the data is fresh and whole
  if f->>'read_h' is null then o := o || refill_c('data', 'icare_missing'); elsif (f->>'read_h')::numeric > 24 or (f->>'read_h')::numeric < 0 then o := o || refill_c('data', 'icare_old', null, f->>'read_h', '24'); end if;
  if f->>'meds_n' is null then o := o || refill_c('data', 'snapshot_missing'); elsif (f->>'meds_n')::int = 0 or (f->>'meds_n')::int >= 80 then o := o || refill_c('data', 'snapshot_incomplete', null, f->>'meds_n', null); end if;
  if (f->>'file_ok')::boolean is distinct from true then o := o || refill_c('data', 'file_incomplete'); end if;
  if not exists (select 1 from jsonb_array_elements(o) z where z->>'r' = 'data') then o := o || refill_c('data', null); end if;

  -- the medicines: what the member agreed to; without a consent the active ones, so the other rules can still be measured
  if k is not null then its := k->'items';
  else select coalesce(jsonb_agg(jsonb_build_object('code', z->>'code', 'desc', z->>'desc', 'qty', z->'qty', 'unit', z->>'unit', 'daily', z->'daily') order by z->>'code'), '[]') into its from jsonb_array_elements(f->'lines') z where z->>'state' = 'active'; end if;
  if jsonb_array_length(its) = 0 then o := o || refill_c('regimen', 'no_medicine'); end if;
  if k is not null then for l in select z from jsonb_array_elements(f->'lines') z where z->>'state' in ('active', 'renewal', 'later') and not exists (select 1 from jsonb_array_elements(its) y where y->>'code' = z->>'code') loop
    o := o || refill_c('regimen', 'new_medicine', l->>'code'); end loop; end if;
  for i in select z from jsonb_array_elements(its) z loop
    cc := i->>'code'; l := null; select z into l from jsonb_array_elements(f->'lines') z where z->>'code' = cc limit 1;
    -- 5 exactly the same medicine: code, and the text that holds pack and form
    if coalesce(cc, '') !~ '^[A-Z0-9]+$' then o := o || refill_c('regimen', 'code_form', cc); end if;
    if l is null then o := o || refill_c('regimen', 'code_not_found', cc); continue; end if;
    if l->>'desc' is distinct from i->>'desc' or l->>'desc' is null then o := o || refill_c('regimen', 'description_changed', cc, l->>'desc', i->>'desc'); end if;
    if l->>'unit' is distinct from i->>'unit' or coalesce(l->>'unit', '') = '' then o := o || refill_c('regimen', 'unit_changed', cc, l->>'unit', i->>'unit'); end if;
    -- 6 its approval holds on the dispense day
    bad := case l->>'state' when 'expired' then 'approval_expired' when 'stopped' then 'approval_stopped' when 'renewal' then 'approval_renewal' when 'later' then 'approval_later' when 'active' then null else 'approval_dates_unknown' end;
    if bad is null then bad := case when l->>'cs' is null or l->>'ce' is null then 'approval_dates_unknown' when (l->>'cs')::date > vd then 'approval_later' when (l->>'ce')::date < vd then 'approval_renewal' end; end if;
    o := o || refill_c('approval', bad, cc, (l->>'cs') || ' → ' || (l->>'ce'), vd::text);
    -- 7 not approved already: no approval of this code (any service, any pharmacy) in this cycle, nor in the 20 days before the day
    if vd is not null then
      select max(z->>'date') into bad from jsonb_array_elements(f->'snap') z where z->>'code' = cc and (z->>'date')::date > least(vd - 20, nd - 1);
      o := o || refill_c('free', case when bad is not null then 'approved_recently' end, cc, bad, least(vd - 20, nd - 1)::text);
    end if;
    -- 8–10 quantity, dose and price as in the last cycle. The line must be the new one: December's line is not compared with itself
    w := l->'was';
    if (l->>'last')::date is null or (l->>'last')::date < nd then
      o := o || refill_c('quantity', 'not_in_new_file', cc, l->>'last', nd::text) || refill_c('dose', 'not_in_new_file', cc) || refill_c('price', 'not_in_new_file', cc);
    elsif jsonb_typeof(w) is distinct from 'array' or jsonb_array_length(w) = 0 then
      o := o || refill_c('quantity', 'history_missing', cc) || refill_c('dose', 'history_missing', cc) || refill_c('price', 'history_missing', cc);
    elsif jsonb_array_length(w) > 1 then
      o := o || refill_c('quantity', 'history_changed', cc) || refill_c('dose', 'history_changed', cc) || refill_c('price', 'history_changed', cc);
    else
      w := w->0;
      bad := case when not coalesce((l->>'qty')::numeric > 0 and (w->>'qty')::numeric > 0, false) then 'quantity_unknown' when (l->>'qty')::numeric <> (w->>'qty')::numeric or l->>'unit' is distinct from w->>'unit' or l->>'desc' is distinct from w->>'desc' then 'quantity_changed'
                  when (i->>'qty')::numeric is distinct from (l->>'qty')::numeric then 'quantity_not_consented' end;
      o := o || refill_c('quantity', bad, cc, (l->>'qty') || ' ' || (l->>'unit'), (w->>'qty') || ' ' || (w->>'unit'));
      bad := case when not coalesce((l->>'daily')::numeric > 0 and (w->>'daily')::numeric > 0, false) then 'dose_unknown' when (l->>'daily')::numeric <> (w->>'daily')::numeric or (i->>'daily')::numeric is distinct from (l->>'daily')::numeric then 'dose_changed' end;
      o := o || refill_c('dose', bad, cc, l->>'daily', w->>'daily');
      pct := case when (w->>'price')::numeric > 0 and (l->>'price')::numeric > 0 then round(abs((l->>'price')::numeric - (w->>'price')::numeric) * 100 / (w->>'price')::numeric, 2) end;
      o := o || refill_c('price', case when pct is null then 'price_unknown' when abs((l->>'price')::numeric - (w->>'price')::numeric) * 100 > tol * (w->>'price')::numeric then 'price_changed' end, cc, l->>'price', w->>'price');
    end if;
    if (l->>'priced')::boolean is distinct from true or l->>'cost' is null then cost := null; else cost := cost + (l->>'cost')::numeric; end if;
  end loop;
  if not exists (select 1 from jsonb_array_elements(o) z where z->>'r' = 'regimen') then o := o || refill_c('regimen', null); end if;

  -- 11 the pharmacy
  why := '{}';
  if ph is null then why := why || 'pharmacy_unknown'::text; else
    if (ph->>'active')::boolean is distinct from true then why := why || 'pharmacy_off'::text; end if;
    if coalesce(ph->>'code', '') = '' then why := why || 'pharmacy_code_missing'::text; end if;
    if coalesce(ph->>'icare_name', '') = '' or ph->>'icare_name' like '%MASTER PROVIDER%' then why := why || 'pharmacy_name_unconfirmed'::text; end if;
    if k is not null and c->>'pharmacy' is not null and c->>'pharmacy' is distinct from k->>'pharmacy' then why := why || 'other_pharmacy'::text; end if;
  end if;
  if cardinality(why) = 0 then o := o || refill_c('pharmacy', null); else foreach bad in array why loop o := o || refill_c('pharmacy', bad); end loop; end if;
  o := o || jsonb_build_object('r', 'at_pharmacy', 'ok', null);   -- the approval at the pharmacy is made by the withdrawal itself: known only on the day
  -- 12 the cover, to the last possible day
  e := least((f->>'cover_icare')::date, (f->>'cover_contract')::date);
  o := o || refill_c('cover', case when f->>'cover_icare' is null then 'cover_unknown' when f->>'cover_contract' is null then 'contract_end_unknown' when done is null or e < done then 'cover_ends_first' end, null, e::text, done::text);
  -- 13 the limits, with room to spare
  need := round(cost * (1 + coalesce((f->>'margin')::numeric, 25) / 100), 2); why := '{}'; bad := null;
  if cost is null or cost <= 0 then why := why || 'cost_unknown'::text; end if;
  if not exists (select 1 from jsonb_array_elements(f->'limits') z where z->>'k' = 'aml') then why := why || 'limit_unknown'::text; end if;
  for x in select z from jsonb_array_elements(f->'limits') z loop
    if x->>'bal' is null or x->>'curr' is distinct from 'EGP' then why := why || 'limit_unknown'::text;
    elsif (x->>'k' = 'acute' and (x->>'bal')::numeric <= 0) or (x->>'k' <> 'acute' and (x->>'bal')::numeric < need) then why := why || ('limit_' || (x->>'k')); bad := x->>'bal'; end if;
  end loop;
  if cardinality(why) = 0 then o := o || refill_c('limit', null, null, (select min((z->>'bal')::numeric)::text from jsonb_array_elements(f->'limits') z where z->>'k' <> 'acute'), need::text);
  else foreach cc in array (select array_agg(distinct z) from unnest(why) z) loop o := o || refill_c('limit', cc, null, case when cc in ('limit_unknown', 'cost_unknown') then null else bad end, need::text); end loop; end if;
  -- 14 the delivery is the agreed one
  if k is null then o := o || jsonb_build_object('r', 'delivery', 'ok', null); else
    why := '{}';
    if vd is null or not exists (select 1 from generate_series(0, within) d where k->'days' @> to_jsonb(extract(dow from vd + d)::int)) then why := why || 'no_delivery_day'::text; end if;
    if c->>'address' is not null and c->>'address' is distinct from btrim(k->>'address') then why := why || 'address_differs'::text; end if;
    if c->>'slot' is not null and c->>'slot' is distinct from k->>'slot' then why := why || 'window_differs'::text; end if;
    if c->>'slot_date' is not null and (not k->'days' @> to_jsonb(extract(dow from (c->>'slot_date')::date)::int) or (c->>'slot_date')::date > vd + within or (c->>'slot_date')::date < vd) then why := why || 'date_outside'::text; end if;
    if cardinality(why) = 0 then o := o || refill_c('delivery', null); else foreach bad in array why loop o := o || refill_c('delivery', bad); end loop; end if;
  end if;
  -- 15 this month's case
  why := '{}';
  if exists (select 1 from jsonb_array_elements(f->'cases') z where not (z->>'live')::boolean or z->>'decision' = 'not_needed') then why := why || 'case_stopped'::text; end if;
  if (select count(*) from jsonb_array_elements(f->'cases') z where (z->>'live')::boolean) > 1 or c->>'source' is distinct from 'globemed' and c is not null then why := why || 'other_case'::text; end if;
  if c is not null and c->'codes' is distinct from (select jsonb_agg(z->>'code' order by z->>'code') from jsonb_array_elements(its) z) then why := why || 'answer_differs'::text; end if;
  if exists (select 1 from jsonb_array_elements(f->'cases') z where (z->>'approved')::boolean or z->>'stage' in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed')) then why := why || 'approved_recently'::text; end if;   -- the pharmacy uploaded an approval, or gave the medicines already
  if c->>'stage' in ('item_missing', 'delivery_failed') then why := why || 'case_problem'::text; end if;
  if coalesce((f->>'pulls')::int, 1) > 0 then why := why || 'pull_exists'::text; end if;
  if cardinality(why) = 0 then o := o || refill_c('case', null); else foreach bad in array why loop o := o || refill_c('case', bad); end loop; end if;
  -- 16 nothing open on the member
  why := '{}';
  if f->>'black' is distinct from 'no' then why := why || case when f->>'black' = 'yes' then 'blacklisted' else 'blacklist_unknown' end::text; end if;
  if coalesce((f->>'questions')::int, 1) > 0 then why := why || 'open_question'::text; end if;
  if coalesce((f->>'twins')::int, 1) > 0 then why := why || 'same_medicine_twice'::text; end if;
  if coalesce((f->>'not_on_icare')::int, 1) > 0 then why := why || 'not_on_icare'::text; end if;
  if coalesce((f->>'tickets')::int, 1) > 0 then why := why || 'open_ticket'::text; end if;
  if cardinality(why) = 0 then o := o || refill_c('alerts', null); else foreach bad in array why loop o := o || refill_c('alerts', bad); end loop; end if;
  -- 17 the last cycle was finished and the member confirmed it
  why := '{}'; n := jsonb_array_length(coalesce(f->'before', '[]'));
  if n <> 1 then why := why || case when n = 0 then 'previous_none' else 'previous_many' end::text; else
    b := f->'before'->0; got := nullif(b->'got', 'null'::jsonb);
    if (b->>'delivered')::boolean is distinct from true then why := why || 'previous_not_delivered'::text; end if;
    if coalesce((b->>'missing')::int, 1) > 0 then why := why || 'previous_items_missing'::text; end if;
    if got is null or got = '[]'::jsonb then why := why || 'previous_unproven'::text;
    elsif got is distinct from (select jsonb_agg(jsonb_build_object('code', z->>'code', 'unit', upper(z->>'unit'), 'qty', z->'qty') order by z->>'code', upper(z->>'unit')) from jsonb_array_elements(its) z) then why := why || 'previous_differs'::text; end if;
    if b->>'rating' is null then why := why || 'previous_not_confirmed'::text; elsif (b->>'rating')::int < 4 then why := why || 'previous_low_rating'::text; end if;
  end if;
  if exists (select 1 from jsonb_array_elements(its) z where not exists (select 1 from jsonb_array_elements(f->'snap') s where s->>'code' = z->>'code' and (s->>'date')::date >= pv and (s->>'date')::date < nd)) then why := why || 'previous_not_in_icare'::text; end if;
  if cardinality(why) = 0 then o := o || refill_c('previous', null); else foreach bad in array why loop o := o || refill_c('previous', bad); end loop; end if;

  select array_agg(z order by z) into why from (select distinct z->>'c' z from jsonb_array_elements(o) z where z->'ok' = 'false'::jsonb) q;
  if why is null then
    auth := 'consent #' || (k->>'id');
    plan := case when c is null then jsonb_build_array(jsonb_build_object('step', 'make_case', 'at', vd - 1, 'rule', auth)) else '[]'::jsonb end
      || jsonb_build_array(jsonb_build_object('step', 'withdraw', 'at', to_char(vd, 'YYYY-MM-DD') || ' 00:01', 'rule', auth), jsonb_build_object('step', 'send_pharmacy', 'at', vd, 'rule', auth),
           jsonb_build_object('step', case when k->>'channel' = 'whatsapp' then 'tell_member' else 'person_calls' end, 'at', to_char(vd, 'YYYY-MM-DD') || ' 10:00', 'rule', auth));
  end if;
  return jsonb_build_object('verdict', case when why is null then 'pass' else 'stop' end, 'reasons', to_jsonb(coalesce(why, '{}')), 'checks', o, 'plan', plan, 'done_by', done,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('code', z->>'code', 'qty', z->'qty', 'unit', z->>'unit')), '[]') from jsonb_array_elements(its) z));
end $$;
create or replace function public.refill_c(p_rule text, p_code text, p_med text default null, p_seen text default null, p_need text default null) returns jsonb language sql immutable set search_path = public as $$
  select jsonb_strip_nulls(jsonb_build_object('r', p_rule, 'c', p_code, 'm', p_med, 'seen', left(p_seen, 160), 'need', left(p_need, 160))) || jsonb_build_object('ok', p_code is null)
$$;

-- ───────────── after the day: what really happened ─────────────
create or replace function public.refill_after(p_run bigint, p_now timestamptz) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r refill_run; c dlv_case; ic record;
begin
  select * into r from refill_run where id = p_run;
  select * into c from dlv_case where member = r.member and cycle = r.cycle and removed_at is null and source = 'globemed' order by id limit 1;
  select d, read_at into ic from member_icare where member = r.member limit 1;
  return jsonb_build_object('today', (p_now at time zone 'Africa/Cairo')::date, 'day', r.day, 'items', r.items, 'pharmacy', r.pharmacy_id,
    'case', case when c.id is not null then jsonb_build_object('day', dlv_dispense_day(c), 'pharmacy', c.pharmacy_id, 'got', refill_got(c.id), 'pulled', exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.status = 'done'),
       'asked', exists (select 1 from icare_pull p where p.case_id = c.id and not p.dry and p.alert is not null),
       'delivered', exists (select 1 from dlv_event e where e.case_id = c.id and e.to_stage = 'delivered'), 'trouble', c.stage in ('cancelled', 'not_needed') or exists (select 1 from dlv_event e where e.case_id = c.id and e.to_stage in ('item_missing', 'delivery_failed', 'cancelled'))) end,
    'read', coalesce((ic.read_at at time zone 'Africa/Cairo')::date > r.day and jsonb_typeof(ic.d->'meds') = 'array', false),
    'snap', (select coalesce(jsonb_agg(distinct upper(btrim(x->>'code'))), '[]') from jsonb_array_elements(case when jsonb_typeof(ic.d->'meds') = 'array' then ic.d->'meds' else '[]'::jsonb end) x where x->>'date' >= r.day::text));
end $$;
-- complete = the exact withdrawal by our own reader at the same pharmacy, and delivered with no trouble. Everything less is said as less
create or replace function public.refill_settle_of(f jsonb) returns text language plpgsql immutable set search_path = public as $$
declare c jsonb := nullif(f->'case', 'null'::jsonb); want jsonb; vd date := (f->>'day')::date; tod date := (f->>'today')::date;
begin
  if tod <= vd then return null; end if;
  if c is not null and c->>'day' is distinct from f->>'day' then return 'day_changed'; end if;
  if (c->>'pulled')::boolean then
    if c->>'pharmacy' is distinct from f->>'pharmacy' then return 'other_pharmacy'; end if;
    select jsonb_agg(jsonb_build_object('code', z->>'code', 'unit', upper(z->>'unit'), 'qty', z->'qty') order by z->>'code', upper(z->>'unit')) into want from jsonb_array_elements(f->'items') z;
    if (c->>'asked')::boolean or c->'got' is distinct from want then return 'differs'; end if;
    return case when (c->>'delivered')::boolean and not (c->>'trouble')::boolean then 'complete' else 'approved_only' end;
  end if;
  if (f->>'read')::boolean and not exists (select 1 from jsonb_array_elements(f->'items') z where not f->'snap' ? (z->>'code')) then return 'approved_only'; end if;
  if tod < vd + 7 then return null; end if;
  return case when (f->>'read')::boolean then 'not_seen' else 'not_measured' end;
end $$;
create or replace function public.refill_stopped() returns table (run_id bigint) language sql stable security definer set search_path = public as $$
  select r.id from refill_run r where r.closed_at is null and r.revoked_at is null and (r.day is null or r.day >= (now() at time zone 'Africa/Cairo')::date) and (exists (select 1 from dlv_optout o where o.member = r.member and o.removed_at is null)
    or exists (select 1 from refill_consent c where c.id = r.consent_id and c.ended_how = 'revoked'))
$$;

create or replace function public.refill_replaced() returns table (run_id bigint) language sql stable security definer set search_path = public as $$
  select r.id from refill_run r join refill_consent c on c.id = r.consent_id where c.ended_how = 'replaced' and r.closed_at is null
$$;

-- ───────────── writing: owned by refill_dry, its two tables only ─────────────
create or replace function public.refill_one(p_member text, p_cycle date, p_nd date, p_pv date, p_nx date, p_known boolean, p_pilot boolean, p_now timestamptz) returns bigint
language plpgsql security definer set search_path = public as $$
declare f jsonb; j jsonb; r refill_run; vday date; tod date := (p_now at time zone 'Africa/Cairo')::date; why text[]; was text; s jsonb; tries boolean; rs constant text := 'r1';
begin
  f := refill_facts(p_member, p_cycle, p_nd, p_pv, p_nx, p_known, p_now); vday := (f->>'day')::date;
  if vday is not null and (vday <= tod or vday > tod + 6) then return null; end if;   -- not now
  tries := extract(minute from p_now) < 50;
  j := refill_judge(f); why := array(select jsonb_array_elements_text(j->'reasons'));
  insert into refill_run (member, cycle, rule_set, pilot, verdict, reasons, evals, first_at, last_at) values (p_member, p_cycle, rs, p_pilot, 'stop', '{new}', 0, p_now, p_now) on conflict (member, cycle) do nothing;
  select * into r from refill_run where member = p_member and cycle = p_cycle for update;
  if r.decided_at is not null or r.revoked_at is not null or r.closed_at is not null then return r.id; end if;
  was := r.verdict || ' ' || array_to_string(r.reasons, ',') || ' ' || coalesce(r.day::text, '-');
  update refill_run set rule_set = rs, pilot = p_pilot, case_id = (f->>'case_id')::bigint, consent_id = (f#>>'{consent,id}')::bigint, pharmacy_id = (f#>>'{pharmacy,id}')::bigint, day = vday, done_by = (j->>'done_by')::date,
         verdict = j->>'verdict', reasons = why, checks = j->'checks', plan = j->'plan', items = j->'items', evals = evals + 1, last_at = p_now, 
         decided_at = case when vday = tod + 1 and not (tries and 'file_incomplete' = any(why)) then p_now end   -- a file that is still loading is asked again until the last try of the evening
   where id = r.id returning * into r;
  if r.evals = 1 or was is distinct from r.verdict || ' ' || array_to_string(r.reasons, ',') || ' ' || coalesce(r.day::text, '-') then
    insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id, detail) values (p_now, r.id, r.member, r.cycle, case when r.evals = 1 then 'evaluated' else 'changed' end, rs, r.consent_id, jsonb_build_object('verdict', r.verdict, 'reasons', to_jsonb(r.reasons), 'day', r.day));
  end if;
  if r.decided_at is not null then
    insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id, detail, once_key) values (p_now, r.id, r.member, r.cycle, 'decided', rs, r.consent_id, jsonb_build_object('verdict', r.verdict, 'reasons', to_jsonb(r.reasons)), r.id || ':decided:' || coalesce(r.consent_id, 0)) on conflict (once_key) do nothing;
    for s in select x from jsonb_array_elements(r.plan) x loop
      insert into refill_log (at, run_id, member, cycle, kind, step, rule, consent_id, detail, once_key) values (p_now, r.id, r.member, r.cycle, 'would_do', s->>'step', rs || ' · ' || (s->>'rule'), r.consent_id, jsonb_build_object('at', s->'at'), r.id || ':' || (s->>'step') || ':' || coalesce(r.consent_id, 0)) on conflict (once_key) do nothing;
    end loop;
  end if;
  return r.id;
end $$;

-- stopped by the member: at once out of the count. The tick does it first and last, so a stop that came while it was running counts too
create or replace function public.refill_sweep(p_now timestamptz) returns int language plpgsql security definer set search_path = public as $$
declare r refill_run; n int := 0;
begin
  for r in select x.* from refill_run x join refill_stopped() g on g.run_id = x.id loop
    update refill_run set revoked_at = p_now where id = r.id;
    insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id, once_key) values (p_now, r.id, r.member, r.cycle, 'revoked', 'the member stopped it', r.consent_id, r.id || ':revoked') on conflict (once_key) do nothing;
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.refill_tick_at(p_now timestamptz) returns jsonb language plpgsql security definer set search_path = public as $$
declare tod date := (p_now at time zone 'Africa/Cairo')::date; t0 timestamptz := clock_timestamp(); cy date; p record; r refill_run; s text; n int := 0; bad int := 0; late int := 0; done int := 0; gone int := 0; cut boolean := false;
begin
  if (refill_cfg()->'paper') is distinct from 'true'::jsonb then return jsonb_build_object('off', true); end if;
  if not pg_try_advisory_xact_lock(hashtext('refill_tick')) then return jsonb_build_object('busy', true); end if;
  gone := refill_sweep(p_now);
  update refill_run set decided_at = null, last_at = p_now - interval '1 day' where decided_at is not null and closed_at is null and revoked_at is null and day > tod and id in (select run_id from refill_replaced());   -- answered on a consent that another one replaced
  for cy in select distinct x from unnest(array[(date_trunc('month', tod) - interval '1 month')::date, date_trunc('month', tod)::date, date_trunc('month', tod + 6)::date]) x order by 1 loop
    for p in select q.*, w.d from refill_people(cy) q cross join lateral (select refill_day(q.member, cy, q.nd) d) w where q.nd <= tod + 6 and q.nx > tod + 1 order by w.d nulls last, q.member loop
      if clock_timestamp() > t0 + interval '100 seconds' then cut := true; exit; end if;
      if n % 50 = 49 and (refill_cfg()->'paper') is distinct from 'true'::jsonb then perform refill_sweep(p_now); return jsonb_build_object('off', true, 'asked', n); end if;   -- switched off meanwhile
      if exists (select 1 from refill_run x where x.member = p.member and x.cycle = cy and (x.decided_at is not null or x.revoked_at is not null or x.closed_at is not null or (x.last_at > p_now - interval '3 hours' and not 'file_incomplete' = any(x.reasons)))) then continue; end if;
      if p.d is not null and (p.d <= tod or p.d > tod + 6) then   -- not now; a row made for another day follows the day
        update refill_run set day = p.d where member = p.member and cycle = cy and p.d > tod and day is distinct from p.d returning * into r;
        if found then insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id, detail) values (p_now, r.id, r.member, r.cycle, 'changed', 'r1', r.consent_id, jsonb_build_object('day', p.d)); end if;
        continue;
      end if;
      begin
        perform refill_one(p.member, cy, p.nd, p.pv, p.nx, p.start_known, p.pilot, p_now); n := n + 1;
      exception when others then bad := bad + 1;
        insert into refill_log (at, member, cycle, kind, rule, detail) values (p_now, p.member, cy, 'error', 'r1', jsonb_build_object('state', sqlstate));
      end;
    end loop;
  end loop;
  if not cut then
    -- the day came and nobody decided: that is a stop, never decided afterwards
    for r in select * from refill_run where decided_at is null and revoked_at is null and closed_at is null and day <= tod loop
      update refill_run set verdict = 'stop', reasons = '{day_passed}', plan = '[]', closed_at = p_now where id = r.id;
      insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id) values (p_now, r.id, r.member, r.cycle, 'missed', 'r1', r.consent_id); late := late + 1;
    end loop;
    -- a month that ended without a day
    update refill_run set closed_at = p_now where decided_at is null and revoked_at is null and closed_at is null and day is null and cycle < (date_trunc('month', tod) - interval '1 month')::date;
  end if;
  -- what happened after the day, looked at again until it is closed
  for r in select * from refill_run where decided_at is not null and closed_at is null and day < tod loop
    s := refill_settle_of(refill_after(r.id, p_now));
    if s is distinct from r.settle then
      update refill_run set settle = s, settle_at = p_now where id = r.id;
      insert into refill_log (at, run_id, member, cycle, kind, rule, consent_id, detail) values (p_now, r.id, r.member, r.cycle, 'settled', 'r1', r.consent_id, jsonb_build_object('was', r.settle, 'is', s)); done := done + 1;
    end if;
    if s is not null and tod > greatest(r.done_by, r.day + 7) then update refill_run set closed_at = p_now where id = r.id; end if;
  end loop;
  if cut then insert into refill_log (at, member, cycle, kind, rule, detail) values (p_now, '-', null, 'error', 'r1', '{"state": "not finished in time"}'); end if;
  gone := gone + refill_sweep(p_now);
  insert into refill_log (at, member, kind, rule, detail) values (p_now, '-', 'tick', 'r1', jsonb_build_object('asked', n, 'errors', bad, 'late', late, 'settled', done, 'revoked', gone, 'cut', cut));   -- it ran, also when there was nobody to ask
  return jsonb_build_object('asked', n, 'errors', bad, 'late', late, 'settled', done, 'revoked', gone, 'cut', cut);
end $$;
create or replace function public.refill_tick() returns jsonb language sql security definer set search_path = public as $$ select refill_tick_at(now()) $$;

-- ───────────── people: record a consent, stop it, approve the text ─────────────
create or replace function public.refill_words_approve(p_ver text) returns boolean language plpgsql security definer set search_path = public as $$
declare me text;
begin
  if not dlv_is_admin() then raise exception 'Only an admin approves the text of the consent'; end if;
  select name into me from profiles where id = auth.uid();
  update refill_words set approved_at = now(), approved_by = auth.uid(), approved_by_name = me where ver = p_ver and approved_at is null;
  return found;
end $$;
-- p_scope: {pharmacy, address, area, days: [0–6], slot, within, channel, sent: the day the member gets the text, shown: that text}. p_save = false: only the text to read to
-- the member, nothing is kept. What is saved is the text that was shown, word for word: when it would be another one now, it is refused
create or replace function public.refill_consent_add(p_member text, p_codes text[], p_scope jsonb, p_ver text, p_source text, p_evidence text, p_given_at timestamptz, p_months int, p_save boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text; w refill_words; pv dlv_provider; its jsonb; em date; tod date := (now() at time zone 'Africa/Cairo')::date; until date; sent date; txt text; old refill_consent; r refill_consent; ds smallint[]; cs text[]; nm text[] := '{الأحد,الاثنين,الثلاثاء,الأربعاء,الخميس,الجمعة,السبت}';
begin
  if not is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into w from refill_words where ver = p_ver;
  if w.ver is null then raise exception 'Unknown text of the consent'; end if;
  if p_save and w.approved_at is null then raise exception 'The text of the consent is not approved yet – an admin approves it in Admin › Pharmacy portal'; end if;
  if coalesce(p_months, 0) not between 1 and 12 then raise exception 'Choose 1 to 12 months'; end if;
  if exists (select 1 from dlv_optout where member = p_member and removed_at is null) then raise exception 'This member asked not to be contacted'; end if;
  select * into pv from dlv_provider where id = (p_scope->>'pharmacy')::bigint;
  if pv.id is null or pv.active is distinct from true then raise exception 'Choose an active pharmacy'; end if;
  cs := array(select distinct upper(btrim(x)) from unnest(p_codes) x where btrim(coalesce(x, '')) <> ''); ds := array(select distinct x::smallint from jsonb_array_elements_text(p_scope->'days') x order by 1);
  if cardinality(cs) = 0 then raise exception 'Choose the medicines'; end if;
  if cardinality(ds) = 0 then raise exception 'Choose the delivery days'; end if;
  if length(btrim(coalesce(p_scope->>'address', ''))) < 10 or lower(btrim(p_scope->>'address')) = lower(btrim(coalesce(p_scope->>'area', ''))) then raise exception 'Write the full address, not only the area'; end if;
  if length(btrim(coalesce(p_scope->>'area', ''))) < 2 then raise exception 'Write the area'; end if;
  select (max(export_month) || '-01')::date into em from chronic_member;
  -- the medicines come from GlobeMed as they are: nobody types a name, a quantity or a dose
  select jsonb_agg(jsonb_build_object('code', upper(btrim(l.med_code)), 'desc', btrim(l.med_desc), 'qty', l.qty, 'unit', btrim(l.qty_type), 'daily', l.daily) order by upper(btrim(l.med_code))) into its
    from member_meds l where l.member = p_member and upper(btrim(l.med_code)) = any(cs) and l.last_dist >= em and l.cov_end >= tod and l.qty > 0 and coalesce(btrim(l.qty_type), '') <> '';
  if coalesce(jsonb_array_length(its), 0) <> cardinality(cs) then raise exception 'A chosen medicine is not active in the newest GlobeMed file'; end if;
  sent := coalesce((p_scope->>'sent')::date, tod);
  if sent > tod or sent < tod - 30 then raise exception 'The day the member got the text: not in the future, and not more than 30 days ago'; end if;
  until := (sent + make_interval(months => p_months))::date;
  if until <= tod then raise exception 'This agreement would be over already – choose more months, or send the text again'; end if;
  txt := w.body;
  txt := replace(txt, '{pharmacy}', pv.name); txt := replace(txt, '{address}', btrim(p_scope->>'address')); txt := replace(txt, '{window}', coalesce(p_scope->>'slot', '')); txt := replace(txt, '{until}', to_char(until, 'DD/MM/YYYY'));
  txt := replace(txt, '{days}', (select string_agg(nm[d + 1], ' و' order by d) from unnest(ds) d));
  txt := replace(txt, '{items}', (select string_agg((x->>'desc') || ' × ' || trim_scale((x->>'qty')::numeric) || ' ' || (x->>'unit'), ' + ') from jsonb_array_elements(its) x));
  if not coalesce(p_save, false) then return jsonb_build_object('words', txt, 'approved', w.approved_at is not null, 'until', until); end if;
  if p_given_at is null or p_given_at > now() + interval '5 minutes' or p_given_at < now() - interval '30 days' then raise exception 'When did the member agree? Not in the future, and not more than 30 days ago'; end if;
  if (p_given_at at time zone 'Africa/Cairo')::date < sent then raise exception 'The member cannot agree before getting the text'; end if;
  if p_scope->>'shown' is distinct from txt then raise exception 'The text changed meanwhile – go back, show it again and ask the member again'; end if;
  if exists (select 1 from refill_consent where member = p_member and ended_how = 'revoked' and p_given_at < date_trunc('minute', ended_at)) then raise exception 'The member stopped the consent after that – a new agreement is needed'; end if;
  select * into old from refill_consent where member = p_member and ended_at is null for update;
  if old.id is not null then update refill_consent set ended_at = now(), ended_how = 'replaced', ended_by = auth.uid(), ended_by_name = coalesce(me, '?') where id = old.id; end if;
  insert into refill_consent (member, items, pharmacy_id, address, area, days, slot, within_days, channel, words, words_ver, source, evidence, given_at, valid_from, valid_until, replaces, added_by, added_by_name)
  values (p_member, its, pv.id, btrim(p_scope->>'address'), btrim(p_scope->>'area'), ds, p_scope->>'slot', coalesce((p_scope->>'within')::int, 5), p_scope->>'channel', txt, w.ver, p_source, btrim(p_evidence), p_given_at, tod, until, old.id, auth.uid(), coalesce(me, '?')) returning * into r;
  -- an answer given on the old consent for a day still to come is asked again; when no try is left it is a stop
  if old.id is not null then update refill_run set decided_at = null, last_at = now() - interval '1 day' where id in (select id from refill_run where member = p_member and closed_at is null and revoked_at is null and day > tod for update skip locked); end if;
  insert into refill_log (member, kind, step, rule, consent_id, detail) values (p_member, 'consent', case when old.id is null then 'given' else 'replaced #' || old.id end, 'text ' || w.ver, r.id, jsonb_build_object('source', p_source, 'until', until));
  return jsonb_build_object('id', r.id, 'words', txt, 'until', until);
end $$;
-- one step, any team member, no approval: stopping never waits. It covers the next cycles and the one that is running; an open case is still a person's
create or replace function public.refill_consent_end(p_id bigint, p_source text, p_note text) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; r refill_consent; n int; cs jsonb;
begin
  if not is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  update refill_consent set ended_at = now(), ended_how = 'revoked', ended_source = left(p_source, 60), ended_note = left(p_note, 300), ended_by = auth.uid(), ended_by_name = coalesce(me, '?') where id = p_id and ended_at is null returning * into r;
  if r.id is null then raise exception 'This consent has ended already'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'stage', c.stage) order by c.id), '[]') into cs from dlv_case c where c.member = r.member and c.removed_at is null and c.source = 'globemed' and c.stage not in ('prepared', 'cancelled', 'not_needed', 'delivered', 'rated', 'closed');
  -- a row the evening run is writing now is left to it (it sweeps last): the stop itself never waits. A day that has passed stays in the report
  with u as (update refill_run set revoked_at = now() where id in (select x.id from refill_run x where x.member = r.member and x.closed_at is null and x.revoked_at is null and (x.day is null or x.day >= (now() at time zone 'Africa/Cairo')::date) for update skip locked) returning id, cycle)
  insert into refill_log (run_id, member, cycle, kind, rule, consent_id, detail, once_key) select u.id, r.member, u.cycle, 'revoked', 'the member stopped it', r.id, jsonb_build_object('cases', cs), u.id || ':revoked' from u on conflict (once_key) do nothing;
  get diagnostics n = row_count;
  insert into refill_log (member, kind, step, rule, consent_id, detail) values (r.member, 'consent', 'stopped', 'the member stopped it', r.id, jsonb_build_object('source', left(p_source, 60), 'cases', cs));
  return jsonb_build_object('runs', n, 'cases', cs);
end $$;

-- one line of the daily health report
create or replace function public.refill_health() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('on', refill_cfg()->'paper', 'last_at', (select max(at) from refill_log where kind = 'tick'), 'set_at', (select max(e.ts) from events e where e.type = 'settings' and e.d->>'section' = 'refillDry'), 'asked', (select count(*) from refill_run where last_at > now() - interval '24 hours'),
    'pass', (select count(*) from refill_run where decided_at > now() - interval '24 hours' and verdict = 'pass'), 'stop', (select count(*) from refill_run where decided_at > now() - interval '24 hours' and verdict = 'stop'),
    'errors', (select count(*) from refill_log where kind = 'error' and at > now() - interval '24 hours'), 'copy_at', (select at from refill_copy_run), 'lines', (select count(*) from refill_line))
$$;

insert into public.refill_words (ver, body) values ('v1', 'أوافق إن علاجي الشهري ({items}) يتصرف كل شهر من {pharmacy} ويتوصل على {address}، أيام {days} من {window}، من غير ما أأكد كل شهر، لحد {until}. لو أي حاجة اتغيرت (الدوا أو الكمية أو الصيدلية أو العنوان) هتكلموني الأول. وأقدر أوقف ده في أي وقت برسالة أو مكالمة.') on conflict (ver) do nothing;

-- ───────────── rights ─────────────
do $$ declare fn regprocedure; begin
  for fn in select p.oid::regprocedure from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname in ('refill_log_keep', 'refill_date', 'refill_cfg', 'refill_people', 'refill_day', 'refill_sweep', 'refill_facts', 'refill_got', 'refill_judge', 'refill_c', 'refill_after', 'refill_settle_of', 'refill_stopped', 'refill_replaced', 'refill_one', 'refill_tick_at', 'refill_tick', 'refill_words_approve', 'refill_consent_add', 'refill_consent_end', 'refill_health') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', fn);
  end loop;
end $$;
grant execute on function public.refill_words_approve(text), public.refill_consent_add(text, text[], jsonb, text, text, text, timestamptz, int, boolean), public.refill_consent_end(bigint, text, text) to authenticated;
grant execute on function public.refill_health() to service_role;
grant execute on function public.refill_cfg(), public.refill_people(date), public.refill_day(text, date, date), public.refill_facts(text, date, date, date, date, boolean, timestamptz), public.refill_judge(jsonb), public.refill_c(text, text, text, text, text), public.refill_after(bigint, timestamptz), public.refill_settle_of(jsonb), public.refill_stopped(), public.refill_replaced() to refill_dry;
grant create on schema public to refill_dry;   -- only for the three lines below
alter function public.refill_one(text, date, date, date, date, boolean, boolean, timestamptz) owner to refill_dry;
alter function public.refill_tick_at(timestamptz) owner to refill_dry;
alter function public.refill_sweep(timestamptz) owner to refill_dry;
alter function public.refill_tick() owner to refill_dry;
revoke create on schema public from refill_dry;

-- the proof, or this file undoes itself: the role that writes can write these two tables and nothing else, and can call nothing that writes elsewhere
do $$ declare bad text; begin
  select string_agg(c.oid::regclass::text, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\_t%' and has_schema_privilege('refill_dry', n.oid, 'usage')
     and not (n.nspname = 'public' and c.relname in ('refill_run', 'refill_log')) and (has_table_privilege('refill_dry', c.oid, 'insert') or has_table_privilege('refill_dry', c.oid, 'update') or has_table_privilege('refill_dry', c.oid, 'delete') or has_table_privilege('refill_dry', c.oid, 'truncate'));
  if bad is not null then raise exception 'the paper run could write: %', bad; end if;
  select string_agg(p.oid::regprocedure::text, ', ') into bad from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname not in ('pg_catalog', 'information_schema') and p.prosecdef and p.provolatile = 'v' and p.prorettype <> 'trigger'::regtype and p.prorettype <> 'event_trigger'::regtype
     and not (n.nspname = 'public' and p.proname in ('refill_one', 'refill_sweep', 'refill_tick_at', 'refill_tick')) and has_schema_privilege('refill_dry', n.oid, 'usage') and has_function_privilege('refill_dry', p.oid, 'execute');
  if bad is not null then raise exception 'the paper run could call: %', bad; end if;
  if has_schema_privilege('refill_dry', 'public', 'create') or exists (select 1 from pg_auth_members where member = 'refill_dry'::regrole) or (select rolbypassrls or rolsuper or rolcanlogin from pg_roles where rolname = 'refill_dry') then raise exception 'the role of the paper run has too many rights'; end if;
  select string_agg(n.nspname, ', ') into bad from pg_namespace n where n.nspname in ('net', 'cron', 'vault') and has_schema_privilege('refill_dry', n.oid, 'usage');
  if bad is not null then raise notice 'refill_dry may look into: %', bad; end if;
  select string_agg(r || ' ' || p.proname, ', ') into bad from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon', 'authenticated', 'service_role']) r
   where n.nspname = 'public' and p.proname like 'refill\_%' and has_function_privilege(r, p.oid, 'execute') and not (r = 'authenticated' and p.proname in ('refill_words_approve', 'refill_consent_add', 'refill_consent_end')) and not (r = 'service_role' and p.proname = 'refill_health');
  if bad is not null then raise exception 'open to users: %', bad; end if;
end $$;

-- in the evening, always before midnight in Cairo (22:30–22:54 in winter, 23:30–23:54 in summer): four short tries, each goes on where the last one stopped
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'refill_tick') then perform cron.unschedule('refill_tick'); end if;
    perform cron.schedule('refill_tick', '30,38,46,54 20 * * *', $c$set statement_timeout = '4min'; select public.refill_tick();$c$);
  end if;
end $$;
notify pgrst, 'reload schema';
commit;
