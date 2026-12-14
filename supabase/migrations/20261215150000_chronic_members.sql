-- Chronic Delivery v3, A-1 (15 Dec 2026): the data the 🚚 Chronic delivery page is built on.
--  1. contract_info keeps the Risk Carrier (one carrier per contract in the GlobeMed files: 1,543 contracts, 34 carriers,
--     never two) – sent with the contract dates, so the 227,000 medicine lines are NOT sent again.
--  2. member_contact: each member's mobile from the GlobeMed file (decided 14 Dec 2026: "Upload, restricted"). Nobody reads
--     the table: the page shows a masked number (010•••••327); a full number comes only from member_mobile() (one member,
--     a reason, audited, rate-limited) or dlv_mobiles() (Supervisor / Senior / Admin, the members of a cycle check, audited).
--     i-CARE and the PSP register still win when they have a valid mobile.
--  3. chronic_member: one row per member of the newest GlobeMed file (carrier, holder, contract, provider, items ready /
--     dispensed, coverage, contract end, masked mobile + where it came from). Rebuilt inside the database after the sync
--     (and every night as a backstop) – only rows that changed are written.
--  4. dlv_optout: members who asked not to be contacted. Checked by the cycle check and by the server before every
--     offer is queued and again before it is sent. Any team member adds; only a Supervisor / Senior / Admin removes,
--     with a note; nothing is deleted.
-- Nothing here sends anything, and nothing is written to i-CARE.
-- Undo: select cron.unschedule('chronic_member_refresh'); drop function public.chronic_member_refresh_if_due(),
--   public.chronic_member_refresh(), public.member_mobile(text, text), public.dlv_mobiles(text[]),
--   public.dlv_optout_add(text, text, text, text), public.dlv_optout_remove(bigint, text), public.eg_mobile(text),
--   public.mask_mobile(text); drop table public.chronic_member, public.chronic_member_state, public.member_contact_view,
--   public.member_contact, public.dlv_optout; alter table public.contract_info drop column risk_carrier, drop column risk_carrier_name;
--   then re-create public.contracts_merge from 20261128100000_contract_days_from_sync.sql.

-- ---------- helpers ----------
-- any Egyptian mobile written as 01xxxxxxxxx / 1xxxxxxxxx / 201xxxxxxxxx / +20 1xx… → 01xxxxxxxxx; anything else → null
create or replace function public.eg_mobile(t text) returns text language sql immutable as $$
  select case when d ~ '^01[0125]\d{8}$' then d when d ~ '^1[0125]\d{8}$' then '0' || d end
  from (select regexp_replace(regexp_replace(coalesce(t, ''), '\D', '', 'g'), '^(00)?20(?=1[0125]\d{8}$)', '') d) x
$$;
create or replace function public.mask_mobile(m text) returns text language sql immutable as $$
  select case when m is null or length(m) < 7 then null else left(m, 3) || '•••••' || right(m, 3) end
$$;

-- ---------- 1. Risk Carrier on the contract ----------
alter table public.contract_info add column if not exists risk_carrier text;
alter table public.contract_info add column if not exists risk_carrier_name text;
create or replace function public.contracts_merge(rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into public.contract_info as c (contract, policy_holder, policy_no, effective, expiry, seen, start_day, day_share, members, second_day, risk_carrier, risk_carrier_name, updated_at)
  select r->>'contract', nullif(r->>'policy_holder', ''), nullif(r->>'policy_no', ''), (nullif(r->>'effective', ''))::date, (nullif(r->>'expiry', ''))::date, (nullif(r->>'seen', ''))::date,
    (nullif(r->>'start_day', ''))::int, (nullif(r->>'day_share', ''))::numeric, (nullif(r->>'members', ''))::int, (nullif(r->>'second_day', ''))::int,
    nullif(left(regexp_replace(coalesce(r->>'risk_carrier', ''), '\D', '', 'g'), 12), ''), nullif(left(btrim(coalesce(r->>'risk_carrier_name', '')), 120), ''), now()
  from jsonb_array_elements(rows) r where coalesce(r->>'contract', '') ~ '^\d{4,12}$'
  on conflict (contract) do update set policy_holder = coalesce(excluded.policy_holder, c.policy_holder), policy_no = coalesce(excluded.policy_no, c.policy_no),
    effective = excluded.effective, expiry = excluded.expiry, seen = excluded.seen,
    start_day = coalesce(excluded.start_day, c.start_day), day_share = coalesce(excluded.day_share, c.day_share), members = coalesce(excluded.members, c.members),
    second_day = case when excluded.start_day is not null then excluded.second_day else c.second_day end,
    risk_carrier = coalesce(excluded.risk_carrier, c.risk_carrier), risk_carrier_name = coalesce(excluded.risk_carrier_name, c.risk_carrier_name), updated_at = now()
  where c.seen is null or excluded.seen is null or excluded.seen >= c.seen;
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.contracts_merge(jsonb) from public, anon, authenticated;

-- ---------- 2. mobiles from the GlobeMed file (restricted) ----------
create table if not exists public.member_contact (
  member      text primary key check (member ~ '^\d{4,12}$'),
  mobile      text not null check (mobile ~ '^01[0125]\d{8}$'),
  src         text not null default 'globemed' check (src in ('globemed')),
  seen        date,                                    -- the newest file line the number came from
  updated_at  timestamptz not null default now()
);
alter table public.member_contact enable row level security;
revoke all on public.member_contact from public, anon, authenticated;   -- no policy: only the server functions below read it

create table if not exists public.member_contact_view (   -- every time a full number leaves member_contact
  id        bigserial primary key,
  at        timestamptz not null default now(),
  who       uuid default auth.uid(),
  who_name  text,
  member    text,                                         -- one member (member_mobile) or null (a cycle check)
  n         int not null default 1,                       -- how many numbers were given
  why       text not null
);
create index if not exists member_contact_view_who on public.member_contact_view (who, at desc);
alter table public.member_contact_view enable row level security;
revoke all on public.member_contact_view from public, anon, authenticated;
grant select on public.member_contact_view to authenticated;
drop policy if exists "managers read contact views" on public.member_contact_view;
create policy "managers read contact views" on public.member_contact_view for select to authenticated using (public.is_psp_mgr());

-- one member's full number, for a call or a case (any team member; a reason is required; at most 60 an hour per person)
create or replace function public.member_mobile(p_member text, p_why text) returns text
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); w text := left(btrim(coalesce(p_why, '')), 200); nm text; mob text;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  if length(w) < 3 then raise exception 'Write why you need the number'; end if;
  if (select count(*) from member_contact_view where who = auth.uid() and at > now() - interval '1 hour') >= 60 then
    raise exception 'Too many numbers opened in the last hour – ask a Supervisor'; end if;
  select coalesce(public.eg_mobile(i.d->'admin'->>'mobile'), (select public.eg_mobile(p.mobile) from psp_plan p where p.member = m and p.status <> 'removed' and public.eg_mobile(p.mobile) is not null order by p.created_at desc limit 1), k.mobile)
    into mob from (select m member) x left join member_icare i on i.member = x.member left join member_contact k on k.member = x.member;
  select name into nm from profiles where id = auth.uid();
  insert into member_contact_view (who_name, member, n, why) values (nm, m, case when mob is null then 0 else 1 end, w);
  return mob;
end $$;
revoke all on function public.member_mobile(text, text) from public, anon;
grant execute on function public.member_mobile(text, text) to authenticated;

-- the file mobiles of the members of a cycle check (Supervisor / Senior / Admin; at most 500 a call; one audit row a call)
create or replace function public.dlv_mobiles(p_members text[]) returns table (member text, mobile text)
language plpgsql security definer set search_path = public as $$
declare nm text; n int;
begin
  if not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin checks a cycle'; end if;
  if coalesce(array_length(p_members, 1), 0) > 500 then raise exception 'At most 500 members a call'; end if;
  return query select k.member, k.mobile from member_contact k where k.member = any (coalesce(p_members, '{}'));
  get diagnostics n = row_count;
  select name into nm from profiles where id = auth.uid();
  insert into member_contact_view (who_name, member, n, why) values (nm, null, n, 'Delivery cycle check');
end $$;
revoke all on function public.dlv_mobiles(text[]) from public, anon;
grant execute on function public.dlv_mobiles(text[]) to authenticated;

-- ---------- 4. opt-out list ----------
create table if not exists public.dlv_optout (
  id               bigserial primary key,
  member           text not null check (member ~ '^\d{4,12}$'),
  reason           text not null check (reason in ('member_asked', 'wrong_number', 'deceased', 'complaint', 'other')),
  channel          text not null default 'other' check (channel in ('call', 'whatsapp', 'page', 'email', 'ticket', 'other')),
  note             text,
  added_at         timestamptz not null default now(),
  added_by         uuid default auth.uid(),
  added_by_name    text,
  removed_at       timestamptz,
  removed_by       uuid,
  removed_by_name  text,
  remove_note      text
);
create unique index if not exists dlv_optout_active on public.dlv_optout (member) where removed_at is null;
alter table public.dlv_optout enable row level security;
revoke all on public.dlv_optout from public, anon, authenticated;
grant select on public.dlv_optout to authenticated;
drop policy if exists "members read dlv_optout" on public.dlv_optout;
create policy "members read dlv_optout" on public.dlv_optout for select to authenticated using (public.is_member());
-- no insert / update / delete policy: only the two functions below change it

create or replace function public.dlv_optout_add(p_member text, p_reason text, p_channel text, p_note text) returns bigint
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); nm text; v bigint;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  select id into v from dlv_optout where member = m and removed_at is null;
  if v is not null then return v; end if;                                   -- already on the list: nothing changes
  select name into nm from profiles where id = auth.uid();
  insert into dlv_optout (member, reason, channel, note, added_by_name)
  values (m, coalesce(nullif(p_reason, ''), 'member_asked'), coalesce(nullif(p_channel, ''), 'other'), nullif(left(btrim(coalesce(p_note, '')), 500), ''), nm)
  returning id into v;
  return v;
end $$;
revoke all on function public.dlv_optout_add(text, text, text, text) from public, anon;
grant execute on function public.dlv_optout_add(text, text, text, text) to authenticated;

create or replace function public.dlv_optout_remove(p_id bigint, p_note text) returns boolean
language plpgsql security definer set search_path = public as $$
declare nm text; w text := left(btrim(coalesce(p_note, '')), 500);
begin
  if not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin takes a member off the list'; end if;
  if length(w) < 3 then raise exception 'Write why the member may be contacted again'; end if;
  select name into nm from profiles where id = auth.uid();
  update dlv_optout set removed_at = now(), removed_by = auth.uid(), removed_by_name = nm, remove_note = w where id = p_id and removed_at is null;
  return found;
end $$;
revoke all on function public.dlv_optout_remove(bigint, text) from public, anon;
grant execute on function public.dlv_optout_remove(bigint, text) to authenticated;

-- ---------- 3. chronic_member (rebuilt from member_meds) ----------
create table if not exists public.chronic_member (
  member             text primary key,
  export_month       text not null,              -- YYYY-MM of the newest GlobeMed file
  member_name        text,
  principal_id       text,
  relation           text,
  gender             text,
  age                int,
  contract           text,
  policy_holder      text,
  risk_carrier       text,
  risk_carrier_name  text,
  provider           text,                       -- the provider of the member's newest line
  lines              int not null default 0,     -- medicine lines in the newest file
  ready              int not null default 0,     -- "Ready to be dispensed"
  dispensed          int not null default 0,     -- "Totally dispensed"
  partial            int not null default 0,     -- "Partially dispensed"
  monthly_cost       numeric,                    -- member_cost (counted every night from all the history)
  cov_end_min        date,
  cov_end_max        date,
  contract_expiry    date,
  has_mobile         boolean not null default false,
  mobile_src         text check (mobile_src in ('icare', 'psp', 'file')),
  mobile_masked      text,
  icare_read_at      timestamptz,
  refreshed_at       timestamptz not null default now()
);
create index if not exists chronic_member_carrier on public.chronic_member (risk_carrier, policy_holder);
create index if not exists chronic_member_holder on public.chronic_member (policy_holder);
create index if not exists chronic_member_contract on public.chronic_member (contract);
create index if not exists chronic_member_provider on public.chronic_member (provider);
alter table public.chronic_member enable row level security;
revoke all on public.chronic_member from public, anon, authenticated;
grant select on public.chronic_member to authenticated;
drop policy if exists "members read chronic_member" on public.chronic_member;
create policy "members read chronic_member" on public.chronic_member for select to authenticated using (public.is_member());

create table if not exists public.chronic_member_state (
  id         int primary key default 1 check (id = 1),
  due_at     timestamptz,                         -- the sync sent something: rebuild once it has been quiet 10 minutes
  last_at    timestamptz,
  last_ms    int,
  last       jsonb not null default '{}'::jsonb   -- { month, members, written, removed, mobile: { icare, psp, file, none } }
);
insert into public.chronic_member_state (id) values (1) on conflict do nothing;
alter table public.chronic_member_state enable row level security;
revoke all on public.chronic_member_state from public, anon, authenticated;
grant select on public.chronic_member_state to authenticated;
drop policy if exists "members read chronic_member_state" on public.chronic_member_state;
create policy "members read chronic_member_state" on public.chronic_member_state for select to authenticated using (public.is_member());

create or replace function public.chronic_member_refresh() returns jsonb
language plpgsql security definer set search_path = public as $$
declare E text; t0 timestamptz := clock_timestamp(); nw int; nd int; res jsonb;
begin
  select to_char(max(last_dist), 'YYYY-MM') into E from member_meds;
  if E is null then return jsonb_build_object('ok', false, 'why', 'no GlobeMed lines'); end if;
  drop table if exists _cm;
  create temp table _cm on commit drop as
  with l as (select * from member_meds where last_dist >= (E || '-01')::date),
  top as (select distinct on (member) member, member_name, principal_id, relation, gender, age, contract, policy_holder, provider
          from l order by member, last_dist desc, med_code),
  cnt as (select member, count(*)::int lines,
            count(*) filter (where status ilike 'ready%')::int ready,
            count(*) filter (where status ilike 'totally%')::int dispensed,
            count(*) filter (where status ilike 'partial%')::int partial,
            min(cov_end) cov_end_min, max(cov_end) cov_end_max
          from l group by member),
  pm as (select distinct on (member) member, public.eg_mobile(mobile) mob from psp_plan
         where status <> 'removed' and public.eg_mobile(mobile) is not null order by member, created_at desc)
  select t.member, E export_month, t.member_name, t.principal_id, t.relation, t.gender, t.age, t.contract, t.policy_holder,
    ci.risk_carrier, ci.risk_carrier_name, t.provider, c.lines, c.ready, c.dispensed, c.partial, mc.monthly_cost, c.cov_end_min, c.cov_end_max, ci.expiry contract_expiry,
    x.mob is not null has_mobile, x.src mobile_src, public.mask_mobile(x.mob) mobile_masked, i.read_at icare_read_at
  from top t join cnt c using (member)
  left join contract_info ci on ci.contract = t.contract
  left join member_cost mc on mc.member = t.member
  left join member_icare i on i.member = t.member
  left join pm on pm.member = t.member
  left join member_contact k on k.member = t.member
  cross join lateral (select coalesce(public.eg_mobile(i.d->'admin'->>'mobile'), pm.mob, k.mobile) mob,
    case when public.eg_mobile(i.d->'admin'->>'mobile') is not null then 'icare' when pm.mob is not null then 'psp' when k.mobile is not null then 'file' end src) x;

  insert into chronic_member as m (member, export_month, member_name, principal_id, relation, gender, age, contract, policy_holder, risk_carrier, risk_carrier_name, provider,
    lines, ready, dispensed, partial, monthly_cost, cov_end_min, cov_end_max, contract_expiry, has_mobile, mobile_src, mobile_masked, icare_read_at, refreshed_at)
  select *, now() from _cm
  on conflict (member) do update set export_month = excluded.export_month, member_name = excluded.member_name, principal_id = excluded.principal_id,
    relation = excluded.relation, gender = excluded.gender, age = excluded.age, contract = excluded.contract, policy_holder = excluded.policy_holder,
    risk_carrier = excluded.risk_carrier, risk_carrier_name = excluded.risk_carrier_name, provider = excluded.provider, lines = excluded.lines,
    ready = excluded.ready, dispensed = excluded.dispensed, partial = excluded.partial, monthly_cost = excluded.monthly_cost,
    cov_end_min = excluded.cov_end_min, cov_end_max = excluded.cov_end_max, contract_expiry = excluded.contract_expiry, has_mobile = excluded.has_mobile,
    mobile_src = excluded.mobile_src, mobile_masked = excluded.mobile_masked, icare_read_at = excluded.icare_read_at, refreshed_at = now()
  where (m.export_month, m.member_name, m.principal_id, m.relation, m.gender, m.age, m.contract, m.policy_holder, m.risk_carrier, m.risk_carrier_name, m.provider,
         m.lines, m.ready, m.dispensed, m.partial, m.monthly_cost, m.cov_end_min, m.cov_end_max, m.contract_expiry, m.has_mobile, m.mobile_src, m.mobile_masked, m.icare_read_at)
    is distinct from
        (excluded.export_month, excluded.member_name, excluded.principal_id, excluded.relation, excluded.gender, excluded.age, excluded.contract, excluded.policy_holder,
         excluded.risk_carrier, excluded.risk_carrier_name, excluded.provider, excluded.lines, excluded.ready, excluded.dispensed, excluded.partial, excluded.monthly_cost,
         excluded.cov_end_min, excluded.cov_end_max, excluded.contract_expiry, excluded.has_mobile, excluded.mobile_src, excluded.mobile_masked, excluded.icare_read_at);
  get diagnostics nw = row_count;
  delete from chronic_member m where not exists (select 1 from _cm c where c.member = m.member);   -- no longer in the newest file
  get diagnostics nd = row_count;
  res := jsonb_build_object('ok', true, 'month', E, 'members', (select count(*) from _cm), 'written', nw, 'removed', nd,
    'mobile', jsonb_build_object('icare', (select count(*) from _cm where mobile_src = 'icare'), 'psp', (select count(*) from _cm where mobile_src = 'psp'),
      'file', (select count(*) from _cm where mobile_src = 'file'), 'none', (select count(*) from _cm where not has_mobile)),
    'carrier_missing', (select count(*) from _cm where risk_carrier is null));
  update chronic_member_state set due_at = null, last_at = now(), last_ms = (extract(epoch from clock_timestamp() - t0) * 1000)::int, last = res where id = 1;
  return res;
end $$;
revoke all on function public.chronic_member_refresh() from public, anon, authenticated;

-- every 15 minutes: rebuild when the sync sent something and has been quiet for 10 minutes, or when the last rebuild is a day old
create or replace function public.chronic_member_refresh_if_due() returns jsonb
language plpgsql security definer set search_path = public as $$
declare s record;
begin
  select * into s from chronic_member_state where id = 1;
  if (s.due_at is not null and s.due_at < now() - interval '10 minutes') or s.last_at is null or s.last_at < now() - interval '23 hours' then
    return public.chronic_member_refresh();
  end if;
  return jsonb_build_object('ok', true, 'skipped', true);
end $$;
revoke all on function public.chronic_member_refresh_if_due() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('chronic_member_refresh', '7,22,37,52 * * * *', $c$set statement_timeout = '5min'; select public.chronic_member_refresh_if_due();$c$);
  end if;
end $$;
