-- 28 Dec 2026 (release 5): saved views of the Chronic delivery page, and the search in every month.
-- A view keeps a name and the place on the page (stage, filters, list / board) – never a search text, a member or a case.
create table if not exists public.dlv_view (
  id         bigserial primary key,
  name       text not null check (name = btrim(name) and char_length(name) between 1 and 40),
  place      text not null check (char_length(place) between 1 and 600 and place ~ '^tab=(board|calls)(&(g|sub|tag|v|mine|ph|day|pr|ag|area)=[A-Za-z0-9%._+*-]+)*$'),
  shared     boolean not null default false,
  owner      uuid not null default auth.uid(),
  created_at timestamptz not null default now()
);
create unique index if not exists dlv_view_mine_name   on public.dlv_view (owner, lower(name)) where not shared;
create unique index if not exists dlv_view_shared_name on public.dlv_view (lower(name)) where shared;

alter table public.dlv_view enable row level security;
revoke all on public.dlv_view from anon;
revoke update on public.dlv_view from authenticated;   -- a view is saved or deleted, never changed
drop policy if exists "members read dlv_view" on public.dlv_view;
create policy "members read dlv_view" on public.dlv_view for select using (public.is_member() and (shared or owner = auth.uid()));
drop policy if exists "members add dlv_view" on public.dlv_view;
create policy "members add dlv_view" on public.dlv_view for insert with check (public.is_member() and owner = auth.uid() and (not shared or public.is_psp_mgr()));
drop policy if exists "own or shared view deleted" on public.dlv_view;
create policy "own or shared view deleted" on public.dlv_view for delete using (public.is_member() and (owner = auth.uid() or (shared and public.is_psp_mgr())));

-- at most 30 views a person; a team view added or deleted is written to the admin log
create or replace function public.dlv_view_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare who text; v record;
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtext('dlv_view:' || new.owner::text));
    if (select count(*) from dlv_view where owner = new.owner) >= 30 then raise exception 'You have 30 saved views – delete one first'; end if;
    v := new;
  else v := old; end if;
  if v.shared then
    select name into who from profiles where id = auth.uid();
    insert into dlv_admin_log (actor, actor_name, what, ref, changes)
      values (auth.uid(), coalesce(who, 'server'), case when tg_op = 'INSERT' then 'team view added' else 'team view deleted' end, null, jsonb_build_object('view', v.id, 'name', v.name, 'place', v.place));
  end if;
  return v;
end $$;
revoke all on function public.dlv_view_guard() from public, anon, authenticated;
drop trigger if exists dlv_view_guard on public.dlv_view;
create trigger dlv_view_guard before insert or delete on public.dlv_view for each row execute function public.dlv_view_guard();

-- a case of any month by card, name, mobile or case number; the caller's own access rules apply
create or replace function public.dlv_case_search(p_q text) returns table (
  id bigint, cycle date, stage text, member text, member_name text, agent text, slot_date date, offer_status text, offer_sent_at timestamptz, offer_at timestamptz, reminders int, answer_at timestamptz, decision text, rating int
) language sql stable security invoker set search_path = public as $$
  with q as (select btrim(coalesce(p_q, '')) t)
  select c.id, c.cycle, c.stage, c.member, c.member_name, c.agent, c.slot_date, c.offer_status, c.offer_sent_at, c.offer_at, c.reminders::int, c.answer_at, c.decision, c.rating
  from dlv_case c, q
  where public.is_member() and c.removed_at is null
    and (c.id = case when q.t ~ '^#?[0-9]{1,15}$' then ltrim(q.t, '#')::bigint end
      or (char_length(q.t) >= 3 and (c.member ilike '%' || public.like_esc(q.t) || '%' or c.member_name ilike '%' || public.like_esc(q.t) || '%' or c.mobile ilike '%' || public.like_esc(q.t) || '%')))
  order by (c.id = case when q.t ~ '^#?[0-9]{1,15}$' then ltrim(q.t, '#')::bigint end) desc nulls last, c.cycle desc, c.id desc limit 30
$$;
revoke all on function public.dlv_case_search(text) from public, anon;
grant execute on function public.dlv_case_search(text) to authenticated;
