-- SMO (18 Dec 2026, CHR-002215): one SMO request = one SMO case.
-- CHR-002309 was merged into CHR-002215 on 9 Dec; the SMO request was then sent from CHR-002309 (case #31). The SMO sync
-- always works on the ticket a merge leads to (CHR-002215), did not see case #31 as that ticket's case and opened a second
-- one (#32) for HealPath's replies. The team saw no reply on #31 and sent the same request again (13 Dec, 18 Dec).
-- Fixed in the portal function (a case on a merged ticket moves to the ticket it was merged into). Here:
--  1. joined_into: a case joined into another one is kept as history only (nothing is deleted); every list, count and
--     report skips it.
--  2. case #32 is joined into #31, and #31 moves to CHR-002215 (CHR-002309 stays linked) with the facts only #32 had
--     (HealPath's report date, report files, seen date). Guarded: runs only if both rows are still as found on 18 Dec.
-- Undo: update public.smo_cases set ticket = 'CHR-002309', linked_tickets = '{CHR-002215}' where id = 31;
--       update public.smo_cases set ticket = 'CHR-002215', joined_into = null where id = 32;
--       alter table public.smo_cases drop column joined_into;   (only after the portal function no longer reads it)

alter table public.smo_cases add column if not exists joined_into bigint references public.smo_cases(id);
create index if not exists smo_cases_joined on public.smo_cases (joined_into) where joined_into is not null;

do $$
declare a public.smo_cases; b public.smo_cases;
begin
  select * into a from public.smo_cases where id = 31;
  select * into b from public.smo_cases where id = 32;
  if a.id is null or b.id is null or a.member <> '52593647' or b.member <> '52593647' or a.ticket <> 'CHR-002309' or b.ticket <> 'CHR-002215'
     or b.joined_into is not null then
    raise notice 'SMO cases 31 / 32 are not as found on 18 Dec – nothing joined';
    return;
  end if;
  -- #32 first: it frees CHR-002215 (one case per ticket) and becomes history
  update public.smo_cases set joined_into = 31, ticket = null, updated_by = 'SMO fix 18 Dec (joined into case 31)' where id = 32;
  update public.smo_cases set
    ticket = 'CHR-002215',
    linked_tickets = array(select distinct x from unnest(coalesce(a.linked_tickets, '{}') || array['CHR-002309']) x where x <> 'CHR-002215'),
    replied_at = coalesce(a.replied_at, b.replied_at),
    last_smo_at = greatest(a.last_smo_at, b.last_smo_at),
    sub_status = coalesce(nullif(a.sub_status, ''), b.sub_status, ''),
    seen_at = coalesce(a.seen_at, b.seen_at),
    attachments = case when jsonb_array_length(coalesce(a.attachments, '[]'::jsonb)) > 0 then a.attachments else coalesce(b.attachments, '[]'::jsonb) end,
    updated_by = 'SMO fix 18 Dec (case 32 joined in)'
  where id = 31;
end $$;
