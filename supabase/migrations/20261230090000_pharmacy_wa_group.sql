-- 21g (20 Dec 2026): each pharmacy can have a WhatsApp group (the team number is in it), the user's decisions of 20 Dec:
--   1. "📤 Send to pharmacy" → one message in the pharmacy's group: the day, how many cases, each member's FIRST name and items,
--      the portal link. No card number, no mobile, no address (the pharmacy sees those on the portal from "Ready" on).
--   2. The i-CARE approval pulled (a real pull, not a dry run) → the approval PDF in the group, right after the pull
--      (queued by the portal function; the same PDF is on the case in the portal, so the pharmacy no longer uploads it).
-- Not sent: late reminders, taken back / removed notices. Off for a pharmacy with no group; the WhatsApp on/off switch and the
-- hourly limit apply; the PC checks again before sending that the group is still this pharmacy's and the pharmacy is active.
-- Undo: drop trigger dlv_batch_log_group on public.dlv_batch_log; drop function public.dlv_batch_log_group(), public.dlv_group_text(bigint);
--   alter table dlv_provider drop column wa_group, drop column wa_group_name; re-run the wa_outbox kind check of 20261223090000.

alter table public.dlv_provider add column if not exists wa_group text, add column if not exists wa_group_name text;
alter table public.dlv_provider drop constraint if exists dlv_provider_wa_group;
alter table public.dlv_provider add constraint dlv_provider_wa_group check (wa_group is null or wa_group ~ '^[0-9-]{6,40}@g\.us$');

alter table public.wa_outbox drop constraint if exists wa_outbox_kind_check;
alter table public.wa_outbox add constraint wa_outbox_kind_check check (kind in ('psp', 'test', 'member', 'ticket', 'pharmacy', 'team', 'pgroup'));

-- the "new cases" text of one send (Arabic, the pharmacy's language; first names + the items each member chose)
create or replace function public.dlv_group_text(p_log bigint) returns text language sql stable security definer set search_path = public as $$
  with l as (select g.*, b.day, b.provider_id from dlv_batch_log g join dlv_batch b on b.id = g.batch_id where g.id = p_log),
  c as (select row_number() over (order by c.id) n, c.id, nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), '') first,
          (select string_agg(i->>'medicine' || coalesce(' × ' || nullif(i->>'qty', '') || coalesce(' ' || nullif(i->>'qty_type', ''), ''), ''), ' + ' order by k)
             from jsonb_array_elements(c.items) with ordinality t(i, k)
            where jsonb_array_length(c.chosen) = 0 or c.chosen @> to_jsonb((k - 1)::int)) items
        from dlv_case c, l where c.id = any (l.cases))
  select '📦 طلبات جديدة من ثروة لايف للتأمين – ' || p.name || E'\n'
      || 'يوم التوصيل: ' || to_char(l.day, 'DD/MM/YYYY') || E'\n'
      || 'عدد الطلبات: ' || (select count(*) from c) || E'\n\n'
      || coalesce((select string_agg(n || ') ' || coalesce(first, 'عميل') || ' – ' || coalesce(items, '—'), E'\n' order by n) from c where n <= 30), '')
      || case when (select count(*) from c) > 30 then E'\n… و ' || ((select count(*) from c) - 30) || ' طلبات تانية على البوابة' else '' end
      || E'\n\nالتفاصيل على البوابة: https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
  from l join dlv_provider p on p.id = l.provider_id
$$;
revoke all on function public.dlv_group_text(bigint) from public, anon, authenticated;

-- after every "📤 Send to pharmacy": one message to the pharmacy's group (if it has one)
create or replace function public.dlv_batch_log_group() returns trigger language plpgsql security definer set search_path = public as $$
declare pv dlv_provider; t text;
begin
  if new.kind <> 'send' then return null; end if;
  select p.* into pv from dlv_batch b join dlv_provider p on p.id = b.provider_id where b.id = new.batch_id;
  if pv.id is null or not pv.active or pv.wa_group is null then return null; end if;
  t := left(public.dlv_group_text(new.id), 3900);
  if t is null then return null; end if;
  insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
  values ('pgroup', 'dlv_group_new', 'dlvg:send:' || new.id, pv.wa_group, coalesce(pv.wa_group_name, pv.name), t, coalesce(new.by_name, 'team') || ' (send to pharmacy)', true)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'pharmacy group message not queued for send %: %', new.id, sqlerrm;   -- never stops the send
  return null;
end $$;
drop trigger if exists dlv_batch_log_group on public.dlv_batch_log;
create trigger dlv_batch_log_group after insert on public.dlv_batch_log for each row execute function public.dlv_batch_log_group();
