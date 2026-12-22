-- 22h (22 Dec 2026): the team corrects a member's NAME, like the area and the mobile (21e); the name is kept for good
--   Found by the user before the live start: the GlobeMed file gives "." (or nothing) as the name of 547 members.
--   1. member_name_fix (one row per card) + member_fix_name(): anyone on the team, logged (who, when, old → new, why);
--      the open delivery cases of the member get the name too
--   2. the member list keeps it through every GlobeMed refresh (trigger chronic_member_fix): correction > GlobeMed name > i-CARE name
--      (the i-CARE name is used only when the file has no real name); a new i-CARE read fills a missing name by itself
--   3. All chronic: filter "Name missing"; the member card shows who corrected it
--   Only another correction changes it (also logged). The area and mobile corrections are unchanged.
-- Undo: drop trigger member_icare_name on member_icare; drop function member_icare_name(), member_fix_name(text, text, text);
--   re-run chronic_member_fix from 20261229090000, chronic_match / chronic_member_card from 20261231110000;
--   alter table member_fix_log: field check back to ('area', 'mobile'); drop table member_name_fix; alter table chronic_member drop column name_src.

-- a real name: at least two letters (Latin or Arabic) – "." / "-" / empty are not
create or replace function public.member_name_ok(p text) returns boolean language sql immutable set search_path = public as $$
  select coalesce(btrim(p), '') ~ '[A-Za-z\u0600-\u06FF]{2}'
$$;

create table if not exists public.member_name_fix (
  member   text primary key check (member ~ '^\d{4,12}$'),
  name     text not null check (length(btrim(name)) between 3 and 80),
  by_name  text,
  at       timestamptz not null default now()
);
alter table public.member_name_fix enable row level security;
revoke all on public.member_name_fix from public, anon, authenticated;
grant select on public.member_name_fix to authenticated;
drop policy if exists "members read member_name_fix" on public.member_name_fix;
create policy "members read member_name_fix" on public.member_name_fix for select to authenticated using (public.is_member());

alter table public.member_fix_log drop constraint if exists member_fix_log_field_check;
alter table public.member_fix_log add constraint member_fix_log_field_check check (field in ('area', 'mobile', 'name'));

-- where the name shown comes from: file (GlobeMed), icare, manual (the team)
alter table public.chronic_member add column if not exists name_src text;

-- the member list: the mobile as before (21e), and now the name
create or replace function public.chronic_member_fix() returns trigger language plpgsql security definer set search_path = public as $$
declare mf text; nf text; iname text;
begin
  select mobile into mf from member_mobile_fix where member = new.member;
  if mf is not null then new.has_mobile := true; new.mobile_src := 'manual'; new.mobile_masked := public.mask_mobile(mf); end if;
  select name into nf from member_name_fix where member = new.member;
  if nf is not null then
    new.member_name := nf; new.name_src := 'manual';
  elsif not public.member_name_ok(new.member_name) then
    select btrim(i.d->'admin'->>'name') into iname from member_icare i where i.member = new.member;
    if public.member_name_ok(iname) then new.member_name := iname; new.name_src := 'icare'; else new.name_src := 'file'; end if;
  elsif current_setting('chronic.name_src', true) = 'icare' then
    new.name_src := 'icare';
  elsif tg_op = 'INSERT' or new.member_name is distinct from old.member_name or old.name_src is null or old.name_src = 'manual' then
    new.name_src := 'file';
  end if;
  return new;
end $$;
drop trigger if exists chronic_member_fix on public.chronic_member;
create trigger chronic_member_fix before insert or update on public.chronic_member for each row execute function public.chronic_member_fix();

-- a new i-CARE read fills a missing name (never over a correction or a real GlobeMed name)
create or replace function public.member_icare_name() returns trigger language plpgsql security definer set search_path = public as $$
declare iname text := btrim(new.d->'admin'->>'name');
begin
  if not public.member_name_ok(iname) then return null; end if;
  perform set_config('chronic.name_src', 'icare', true);
  update chronic_member c set member_name = iname
   where c.member = new.member and c.member_name is distinct from iname
     and not exists (select 1 from member_name_fix f where f.member = c.member)
     and (not public.member_name_ok(c.member_name) or c.name_src = 'icare');
  perform set_config('chronic.name_src', '', true);
  return null;
exception when others then
  perform set_config('chronic.name_src', '', true);
  raise warning 'member name from i-CARE not set for %: %', new.member, sqlerrm;   -- never blocks the i-CARE read
  return null;
end $$;
drop trigger if exists member_icare_name on public.member_icare;
create trigger member_icare_name after insert or update of d on public.member_icare for each row execute function public.member_icare_name();

-- ✏️ name: p_name empty = back to the GlobeMed name (or the i-CARE name when the file has none)
create or replace function public.member_fix_name(p_member text, p_name text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); v text := nullif(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'), '');
        nm text; was text; now_name text; n int := 0;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  if v is not null and (length(v) not between 3 and 80 or not public.member_name_ok(v)) then raise exception 'The name: 3 to 80 letters'; end if;
  if not exists (select 1 from chronic_member where member = m) then raise exception 'This member is not in the newest GlobeMed file'; end if;
  select name into nm from profiles where id = auth.uid();
  select member_name into was from chronic_member where member = m;
  if v is null then delete from member_name_fix where member = m;
  else insert into member_name_fix (member, name, by_name) values (m, v, nm) on conflict (member) do update set name = excluded.name, by_name = excluded.by_name, at = now(); end if;
  -- the list at once (back = the GlobeMed name again; the trigger puts the correction or the i-CARE name over it)
  update chronic_member c set member_name = coalesce(v, (select l.member_name from member_meds l where l.member = m order by l.last_dist desc nulls last limit 1), c.member_name)
   where c.member = m;
  select member_name into now_name from chronic_member where member = m;
  -- the member's open delivery cases
  if public.member_name_ok(now_name) then
    perform set_config('dlv.actor', left(coalesce(nm, 'team'), 120), true);
    update dlv_case set member_name = now_name where member = m and removed_at is null and member_name is distinct from now_name
       and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed');
    get diagnostics n = row_count;
    perform set_config('dlv.actor', '', true);
  end if;
  insert into member_fix_log (who_name, member, field, old_value, new_value, reason, cases)
  values (nm, m, 'name', was, coalesce(v, '(back to GlobeMed / i-CARE) ' || coalesce(now_name, '—')), nullif(left(btrim(coalesce(p_reason, '')), 300), ''), n);
  return jsonb_build_object('ok', true, 'name', now_name, 'cases', n);
end $$;
revoke all on function public.member_fix_name(text, text, text) from public, anon;
grant execute on function public.member_fix_name(text, text, text) to authenticated;

-- as 20261231110000, plus the filter "name missing"
create or replace function public.chronic_match(f jsonb, p_cycle date) returns setof public.chronic_member
language sql stable security invoker set search_path = public as $$
  select m.* from chronic_member m left join public.chronic_cycle_days() cd on cd.contract = m.contract
  where m.risk_carrier = any((select public.dlv_carriers())::text[])
    and (coalesce(f->>'ended', '') = 'show' or m.contract_expiry is null or m.contract_expiry >= public.cycle_start_of(p_cycle, cd.day) - 1)
    and (coalesce(f->>'carrier', '') = '' or m.risk_carrier = f->>'carrier')
    and (coalesce(f->>'holder', '') = '' or m.policy_holder = f->>'holder')
    and (coalesce(f->>'contract', '') = '' or m.contract = f->>'contract')
    and (coalesce(btrim(f->>'provider'), '') = '' or m.provider ilike '%' || public.like_esc(btrim(f->>'provider')) || '%')
    and (coalesce(btrim(f->>'q'), '') = ''
         or m.member = regexp_replace(f->>'q', '\D', '', 'g') or m.contract = regexp_replace(f->>'q', '\D', '', 'g') or m.principal_id = btrim(f->>'q')
         or m.member_name ilike '%' || public.like_esc(btrim(f->>'q')) || '%' or m.policy_holder ilike '%' || public.like_esc(btrim(f->>'q')) || '%')
    and (coalesce(f->>'mobile', '') = '' or m.has_mobile = (f->>'mobile' = 'yes'))
    and (coalesce(f->>'items', '') = '' or (f->>'items' = 'ready' and m.ready + m.partial > 0) or (f->>'items' = 'dispensed' and m.ready + m.partial = 0))
    and (coalesce(btrim(f->>'medicine'), '') = '' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date and l.med_desc ilike '%' || public.like_esc(btrim(f->>'medicine')) || '%'))
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member and c.removed_at is null))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select af.member from member_area_fix af where af.area ilike '%' || public.like_esc(btrim(f->>'area')) || '%') or m.member in (select i.member from member_icare i
         cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
         where x->>'prov' ilike '%' || public.like_esc(btrim(f->>'area')) || '%'))
    -- (19 Dec 2026, 20c) GlobeMed's net when it is in, else the monthly medicine cost
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or coalesce(m.net, m.monthly_cost) >= (f->>'netMin')::numeric)
    -- (22h) the name is missing (a dot or empty in the GlobeMed file, and no i-CARE name or correction yet)
    and (coalesce(f->>'name', '') <> 'missing' or not public.member_name_ok(m.member_name))
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;

-- as 20261231110000, plus the name correction
create or replace function public.chronic_member_card(p_member text) returns jsonb
language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'm', (select to_jsonb(m) - 'mobile_masked' || jsonb_build_object('mobile', m.mobile_masked, 'area', public.member_area(m.member)) from chronic_member m where m.member = p_member),
    'meds', coalesce((select jsonb_agg(jsonb_build_object('m', l.med_desc, 's', l.status, 'q', l.qty, 't', l.qty_type, 'e', l.cov_end, 'd', l.last_dist,
                'mo', l.monthly, 'p', l.unit_price, 'n', l.net) order by l.last_dist desc nulls last, l.med_desc)
              from member_meds l where l.member = p_member
               and l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date - interval '2 months'), '[]'::jsonb),
    'icare', (select jsonb_build_object('d', i.d, 'read_at', i.read_at) from member_icare i where i.member = p_member limit 1),
    'wait', (select q.status from icare_queue q where q.member = p_member and q.ticket = '' and q.status in ('queued', 'taken') limit 1),
    'cases', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'cycle', c.cycle, 'stage', c.stage, 'stage_at', c.stage_at) order by c.cycle desc, c.id desc)
              from dlv_case c where c.member = p_member and c.removed_at is null), '[]'::jsonb),
    'optout', (select jsonb_build_object('reason', o.reason, 'at', o.added_at) from dlv_optout o where o.member = p_member and o.removed_at is null limit 1),
    -- (21e) the team's corrections and their history (mobiles masked)
    'name_fix', (select jsonb_build_object('name', f.name, 'by', f.by_name, 'at', f.at) from member_name_fix f where f.member = p_member),
    'area_fix', (select jsonb_build_object('area', f.area, 'by', f.by_name, 'at', f.at) from member_area_fix f where f.member = p_member),
    'fixes', coalesce((select jsonb_agg(jsonb_build_object('at', g.at, 'by', g.who_name, 'field', g.field, 'old', g.old_value, 'new', g.new_value, 'why', g.reason, 'cases', g.cases) order by g.at desc)
              from (select * from member_fix_log g where g.member = p_member order by g.at desc limit 20) g), '[]'::jsonb))
$$;

-- now: every member whose file name is "." or empty gets the i-CARE name if it was read (the rest show "Name missing")
update chronic_member set member_name = member_name where not public.member_name_ok(member_name) or name_src is null;

notify pgrst, 'reload schema';
