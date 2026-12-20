-- 21e (20 Dec 2026): the team corrects a member's AREA and MOBILE from the member window (All chronic), the user's decisions of 20 Dec:
--   anyone on the team may correct (every change logged: who, when, old → new, reason; mobiles masked in the log);
--   a corrected mobile wins over i-CARE / PSP / the GlobeMed file everywhere and also goes to the member's open delivery case;
--   the area is picked from a list (or a new one typed) and wins over the area read from the i-CARE approvals.
-- The full number stays restricted: no page reads it; member_mobile() (one member, a reason, logged) and dlv_mobiles() return it.
-- Undo: drop function public.member_fix_area(text, text, text), public.member_fix_mobile(text, text, text), public.member_fix_info(text);
--   drop trigger chronic_member_fix on public.chronic_member; drop function public.chronic_member_fix();
--   re-run member_area / chronic_areas / chronic_match / chronic_member_card from 20261225090000, member_mobile / dlv_mobiles from 20261215150000;
--   drop table public.member_fix_log, public.member_mobile_fix, public.member_area_fix.

create table if not exists public.member_area_fix (
  member   text primary key check (member ~ '^\d{4,12}$'),
  area     text not null check (length(btrim(area)) between 2 and 60),
  by_name  text,
  at       timestamptz not null default now()
);
alter table public.member_area_fix enable row level security;
revoke all on public.member_area_fix from public, anon, authenticated;
grant select on public.member_area_fix to authenticated;
drop policy if exists "members read member_area_fix" on public.member_area_fix;
create policy "members read member_area_fix" on public.member_area_fix for select to authenticated using (public.is_member());

create table if not exists public.member_mobile_fix (   -- restricted like member_contact: no policy, only the functions below read it
  member   text primary key check (member ~ '^\d{4,12}$'),
  mobile   text not null check (mobile ~ '^01[0125]\d{8}$'),
  by_name  text,
  at       timestamptz not null default now()
);
alter table public.member_mobile_fix enable row level security;
revoke all on public.member_mobile_fix from public, anon, authenticated;

create table if not exists public.member_fix_log (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  who       uuid default auth.uid(),
  who_name  text,
  member    text not null,
  field     text not null check (field in ('area', 'mobile')),
  old_value text,          -- a mobile only masked (010•••••905)
  new_value text,
  reason    text,
  cases     int not null default 0   -- open delivery cases that got the new mobile
);
create index if not exists member_fix_log_member on public.member_fix_log (member, at desc);
create index if not exists member_fix_log_at on public.member_fix_log (at desc);
alter table public.member_fix_log enable row level security;
revoke all on public.member_fix_log from public, anon, authenticated;
grant select on public.member_fix_log to authenticated;
drop policy if exists "members read member_fix_log" on public.member_fix_log;
create policy "members read member_fix_log" on public.member_fix_log for select to authenticated using (public.is_member());

-- the member list shows a corrected mobile (masked) with the source "manual" – kept through every rebuild by this trigger
alter table public.chronic_member drop constraint if exists chronic_member_mobile_src_check;
alter table public.chronic_member add constraint chronic_member_mobile_src_check check (mobile_src in ('icare', 'psp', 'file', 'manual'));
create or replace function public.chronic_member_fix() returns trigger language plpgsql security definer set search_path = public as $$
declare mf text;
begin
  select mobile into mf from member_mobile_fix where member = new.member;
  if mf is not null then new.has_mobile := true; new.mobile_src := 'manual'; new.mobile_masked := public.mask_mobile(mf); end if;
  return new;
end $$;
drop trigger if exists chronic_member_fix on public.chronic_member;
create trigger chronic_member_fix before insert or update on public.chronic_member for each row execute function public.chronic_member_fix();

-- ✏️ area: p_area empty = back to the area read from i-CARE
create or replace function public.member_fix_area(p_member text, p_area text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); a text := nullif(regexp_replace(btrim(coalesce(p_area, '')), '\s+', ' ', 'g'), '');
        nm text; was text;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  if a is not null and length(a) not between 2 and 60 then raise exception 'The area: 2 to 60 letters'; end if;
  select name into nm from profiles where id = auth.uid();
  was := public.member_area(m);
  if a is null then delete from member_area_fix where member = m;
  else insert into member_area_fix (member, area, by_name) values (m, a, nm) on conflict (member) do update set area = excluded.area, by_name = excluded.by_name, at = now(); end if;
  insert into member_fix_log (who_name, member, field, old_value, new_value, reason) values (nm, m, 'area', was, coalesce(a, '(back to i-CARE) ' || coalesce(public.member_area(m), '—')), nullif(left(btrim(coalesce(p_reason, '')), 300), ''));
  return jsonb_build_object('ok', true, 'area', public.member_area(m));
end $$;
revoke all on function public.member_fix_area(text, text, text) from public, anon;
grant execute on function public.member_fix_area(text, text, text) to authenticated;

-- ✏️ mobile (a reason is required): p_mobile empty = back to i-CARE / PSP / file. The member's open delivery cases get the number too.
create or replace function public.member_fix_mobile(p_member text, p_mobile text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); w text := left(btrim(coalesce(p_reason, '')), 300);
        v_new text; nm text; was text; now_mob text; now_src text; n int := 0; pm text;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  if length(w) < 3 then raise exception 'Write why the number changes'; end if;
  v_new := nullif(btrim(coalesce(p_mobile, '')), '');
  if v_new is not null then v_new := public.eg_mobile(v_new); if v_new is null then raise exception 'Not a valid Egyptian mobile (01xxxxxxxxx)'; end if; end if;
  select name into nm from profiles where id = auth.uid();
  select mobile_masked into was from chronic_member where member = m;
  if v_new is null then delete from member_mobile_fix where member = m;
  else insert into member_mobile_fix (member, mobile, by_name) values (m, v_new, nm) on conflict (member) do update set mobile = excluded.mobile, by_name = excluded.by_name, at = now(); end if;
  -- the number the member has now (manual, else i-CARE, PSP, file)
  select public.eg_mobile(p.mobile) into pm from psp_plan p where p.member = m and p.status <> 'removed' and public.eg_mobile(p.mobile) is not null order by p.created_at desc limit 1;
  select coalesce(v_new, public.eg_mobile(i.d->'admin'->>'mobile'), pm, k.mobile),
         case when v_new is not null then 'manual' when public.eg_mobile(i.d->'admin'->>'mobile') is not null then 'icare' when pm is not null then 'psp' when k.mobile is not null then 'file' end
    into now_mob, now_src from (select m member) x left join member_icare i on i.member = x.member left join member_contact k on k.member = x.member;
  -- the member list (masked) at once; the rebuild keeps it (trigger chronic_member_fix)
  update chronic_member set has_mobile = now_mob is not null, mobile_src = now_src, mobile_masked = public.mask_mobile(now_mob) where member = m;
  -- the member's open delivery cases (not removed, not finished)
  if now_mob is not null then
    perform set_config('dlv.actor', left(coalesce(nm, 'team'), 120), true);
    update dlv_case set mobile = now_mob where member = m and removed_at is null and mobile is distinct from now_mob
       and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed');
    get diagnostics n = row_count;
    perform set_config('dlv.actor', '', true);
  end if;
  insert into member_fix_log (who_name, member, field, old_value, new_value, reason, cases)
  values (nm, m, 'mobile', was, coalesce(public.mask_mobile(v_new), '(back to i-CARE / file) ' || coalesce(public.mask_mobile(now_mob), '—')), w, n);
  return jsonb_build_object('ok', true, 'mobile', public.mask_mobile(now_mob), 'cases', n);
end $$;
revoke all on function public.member_fix_mobile(text, text, text) from public, anon;
grant execute on function public.member_fix_mobile(text, text, text) to authenticated;

-- the area: the team's correction first, else the newest i-CARE approval that names one
create or replace function public.member_area(p_member text) returns text
language sql stable security invoker set search_path = public as $$
  select coalesce((select f.area from member_area_fix f where f.member = p_member),
    (select public.pharm_area(x->>'prov') from member_icare i
      cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
     where i.member = p_member and public.pharm_area(x->>'prov') is not null order by x->>'date' desc limit 1))
$$;
revoke all on function public.member_area(text) from public, anon;
grant execute on function public.member_area(text) to authenticated;

-- the Area box: the areas seen in i-CARE + the ones the team typed, with how many members each
create or replace function public.chronic_areas() returns jsonb
language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_array(a, n) order by n desc, a), '[]'::jsonb) from (
    select a, count(distinct member) n from (
      select public.pharm_area(x->>'prov') a, i.member from member_icare i
        cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
       where public.pharm_area(x->>'prov') is not null
      union all select f.area, f.member from member_area_fix f) s
    group by a order by 2 desc limit 300) t
$$;
revoke all on function public.chronic_areas() from public, anon;
grant execute on function public.chronic_areas() to authenticated;

-- the full number (📞 Show, one member, a reason, logged): the team's correction first
create or replace function public.member_mobile(p_member text, p_why text) returns text
language plpgsql security definer set search_path = public as $$
declare m text := regexp_replace(coalesce(p_member, ''), '\D', '', 'g'); w text := left(btrim(coalesce(p_why, '')), 200); nm text; mob text;
begin
  if auth.uid() is null or not public.is_member() then raise exception 'Sign in first'; end if;
  if m !~ '^\d{4,12}$' then raise exception 'Card number?'; end if;
  if length(w) < 3 then raise exception 'Write why you need the number'; end if;
  if (select count(*) from member_contact_view where who = auth.uid() and at > now() - interval '1 hour') >= 60 then
    raise exception 'Too many numbers opened in the last hour – ask a Supervisor'; end if;
  select coalesce((select f.mobile from member_mobile_fix f where f.member = m), public.eg_mobile(i.d->'admin'->>'mobile'), (select public.eg_mobile(p.mobile) from psp_plan p where p.member = m and p.status <> 'removed' and public.eg_mobile(p.mobile) is not null order by p.created_at desc limit 1), k.mobile)
    into mob from (select m member) x left join member_icare i on i.member = x.member left join member_contact k on k.member = x.member;
  select name into nm from profiles where id = auth.uid();
  insert into member_contact_view (who_name, member, n, why) values (nm, m, case when mob is null then 0 else 1 end, w);
  return mob;
end $$;
revoke all on function public.member_mobile(text, text) from public, anon;
grant execute on function public.member_mobile(text, text) to authenticated;

-- the cycle check's mobiles: the team's correction first (src 'manual' – it wins over i-CARE in the app), else the file
drop function if exists public.dlv_mobiles(text[]);
create or replace function public.dlv_mobiles(p_members text[]) returns table (member text, mobile text, src text)
language plpgsql security definer set search_path = public as $$
declare nm text; n int;
begin
  if not public.is_psp_mgr() then raise exception 'Only a Supervisor / Senior / Admin checks a cycle'; end if;
  if coalesce(array_length(p_members, 1), 0) > 500 then raise exception 'At most 500 members a call'; end if;
  return query select u.m, coalesce(f.mobile, k.mobile), case when f.mobile is not null then 'manual' else 'file' end
    from unnest(coalesce(p_members, '{}')) u(m) left join member_mobile_fix f on f.member = u.m left join member_contact k on k.member = u.m
   where coalesce(f.mobile, k.mobile) is not null;
  get diagnostics n = row_count;
  select name into nm from profiles where id = auth.uid();
  insert into member_contact_view (who_name, member, n, why) values (nm, null, n, 'Delivery cycle check');
end $$;
revoke all on function public.dlv_mobiles(text[]) from public, anon;
grant execute on function public.dlv_mobiles(text[]) to authenticated;

-- the area filter of All chronic also finds the team's corrected areas (20261225090000 + one line)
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
    and (coalesce(f->>'cycle', '') = '' or (f->>'cycle' = 'in') = exists (select 1 from dlv_case c where c.cycle = p_cycle and c.member = m.member))
    and (coalesce(f->>'optout', '') = '' or (f->>'optout' = 'yes') = exists (select 1 from dlv_optout o where o.member = m.member and o.removed_at is null))
    and (coalesce(f->>'dayFrom', '') !~ '^\d{1,2}$' and coalesce(f->>'dayTo', '') !~ '^\d{1,2}$' or m.member in (select l.member from member_meds l
         where l.last_dist >= ((select max(x.export_month) from chronic_member x) || '-01')::date
           and extract(day from l.last_dist)::int between (case when f->>'dayFrom' ~ '^\d{1,2}$' then (f->>'dayFrom')::int else 1 end) and (case when f->>'dayTo' ~ '^\d{1,2}$' then (f->>'dayTo')::int else 31 end)))
    and (coalesce(btrim(f->>'area'), '') = '' or m.member in (select af.member from member_area_fix af where af.area ilike '%' || public.like_esc(btrim(f->>'area')) || '%') or m.member in (select i.member from member_icare i
         cross join lateral jsonb_array_elements(case when jsonb_typeof(i.d->'meds') = 'array' then i.d->'meds' else '[]'::jsonb end) x
         where x->>'prov' ilike '%' || public.like_esc(btrim(f->>'area')) || '%'))
    -- (19 Dec 2026, 20c) GlobeMed's net when it is in, else the monthly medicine cost
    and (coalesce(f->>'netMin', '') !~ '^\d{1,7}$' or coalesce(m.net, m.monthly_cost) >= (f->>'netMin')::numeric)
    and (coalesce(btrim(f->>'staff'), '') = '' or upper(btrim(m.staff)) = any(array(select upper(btrim(s)) from regexp_split_to_table(f->>'staff', '[\s,;]+') s where btrim(s) <> '')))
$$;

-- the member card + the corrections (20261225090000 + area_fix, fixes)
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
              from dlv_case c where c.member = p_member), '[]'::jsonb),
    'optout', (select jsonb_build_object('reason', o.reason, 'at', o.added_at) from dlv_optout o where o.member = p_member and o.removed_at is null limit 1),
    -- (21e) the team's corrections and their history (mobiles masked)
    'area_fix', (select jsonb_build_object('area', f.area, 'by', f.by_name, 'at', f.at) from member_area_fix f where f.member = p_member),
    'fixes', coalesce((select jsonb_agg(jsonb_build_object('at', g.at, 'by', g.who_name, 'field', g.field, 'old', g.old_value, 'new', g.new_value, 'why', g.reason, 'cases', g.cases) order by g.at desc)
              from (select * from member_fix_log g where g.member = p_member order by g.at desc limit 20) g), '[]'::jsonb))
$$;
revoke all on function public.chronic_member_card(text) from public, anon;
grant execute on function public.chronic_member_card(text) to authenticated;
