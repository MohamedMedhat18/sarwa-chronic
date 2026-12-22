-- 22k (22 Dec 2026): a new i-CARE read updates the member's mobile at once – the member list, the card and the open delivery cases.
-- Before: the list took the mobile only when the GlobeMed file was loaded, so a member read in i-CARE later still showed "No mobile"
-- and their open case had no number (case 160). Same order as everywhere: the team's correction > i-CARE > PSP > GlobeMed file.
-- A team correction is never overwritten. A message already sent is not sent again. The i-CARE read is never blocked.
--
-- Undo:
--   drop trigger if exists member_icare_mobile on public.member_icare;
--   drop function if exists public.member_icare_mobile();
--   drop function if exists public.member_mobile_sync(text, text);

-- the member's number now and where it comes from; writes the list and the open cases; returns how many open cases changed
create or replace function public.member_mobile_sync(p_member text, p_actor text default 'i-CARE read') returns int
language plpgsql security definer set search_path = public as $$
declare now_mob text; now_src text; pm text; rd timestamptz; n int := 0;
begin
  select public.eg_mobile(p.mobile) into pm from psp_plan p
   where p.member = p_member and p.status <> 'removed' and public.eg_mobile(p.mobile) is not null order by p.created_at desc limit 1;
  select coalesce(public.eg_mobile(f.mobile), public.eg_mobile(i.d->'admin'->>'mobile'), pm, public.eg_mobile(k.mobile)),
         case when public.eg_mobile(f.mobile) is not null then 'manual' when public.eg_mobile(i.d->'admin'->>'mobile') is not null then 'icare'
              when pm is not null then 'psp' when public.eg_mobile(k.mobile) is not null then 'file' end,
         i.read_at
    into now_mob, now_src, rd
    from (select p_member member) x left join member_mobile_fix f on f.member = x.member left join member_icare i on i.member = x.member
    left join member_contact k on k.member = x.member;
  update chronic_member set has_mobile = now_mob is not null, mobile_src = now_src, mobile_masked = public.mask_mobile(now_mob), icare_read_at = coalesce(rd, icare_read_at)
   where member = p_member and (has_mobile is distinct from (now_mob is not null) or mobile_src is distinct from now_src
     or mobile_masked is distinct from public.mask_mobile(now_mob) or icare_read_at is distinct from coalesce(rd, icare_read_at));
  if now_mob is not null then
    perform set_config('dlv.actor', left(coalesce(p_actor, 'i-CARE read'), 120), true);
    update dlv_case set mobile = now_mob where member = p_member and removed_at is null and mobile is distinct from now_mob
       and stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed');
    get diagnostics n = row_count;
    perform set_config('dlv.actor', '', true);
  end if;
  return n;
end $$;
revoke all on function public.member_mobile_sync(text, text) from public, anon, authenticated;

create or replace function public.member_icare_mobile() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.member_mobile_sync(new.member, 'i-CARE read');
  return null;
exception when others then
  perform set_config('dlv.actor', '', true);
  raise warning 'member mobile from i-CARE not set for %: %', new.member, sqlerrm;   -- never blocks the i-CARE read
  return null;
end $$;
drop trigger if exists member_icare_mobile on public.member_icare;
create trigger member_icare_mobile after insert or update of d, read_at on public.member_icare for each row execute function public.member_icare_mobile();

-- once: the members read in i-CARE after the last GlobeMed load, and their open cases
select public.member_mobile_sync(c.member, 'i-CARE read (22k catch-up)') from chronic_member c join member_icare i on i.member = c.member
 where c.icare_read_at is distinct from i.read_at
    or (c.mobile_src is distinct from 'manual' and public.eg_mobile(i.d->'admin'->>'mobile') is not null
        and c.mobile_masked is distinct from public.mask_mobile(public.eg_mobile(i.d->'admin'->>'mobile')))
    or exists (select 1 from dlv_case d where d.member = c.member and d.removed_at is null and d.mobile is null
               and d.stage not in ('closed', 'cancelled', 'delivered', 'rated', 'not_needed'));
