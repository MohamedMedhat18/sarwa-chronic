-- Which agreed item is it? (28 Dec 2026)
-- On the medicines screen a row whose i-CARE code is not the code of an agreed item was placed by the first word of its name, or not at all. So LIMITLESS
-- ALLZYME could be kept as the agreed LIMITLESS OMEGA 3 (never asked again), and a real substitute was asked a second time. Now the person who presses ✓ says it:
-- an agreed item, none of them (stays 0), or not sure (stays 0). The answer is kept on the row and in the history of the case.
-- Only this function changes: no table, no data. An old open page without the answer is refused for such a row and works as before for all others.
-- Undo: drop function public.icare_pull_decide(bigint, boolean, text, jsonb, jsonb); re-run icare_pull_decide with its grants from 20261231130000.
begin;
drop function if exists public.icare_pull_decide(bigint, boolean, text, jsonb);
create or replace function public.icare_pull_decide(p_id bigint, p_ok boolean, p_fp text, p_qty jsonb, p_pick jsonb default null) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text; c dlv_case; bad text; said text; w_row jsonb; w_pick jsonb; w_qty numeric; w_no int; nr jsonb;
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
    -- 28 Dec 2026: a row no code places: the person says which agreed item it is (its number), 'none' of them, or 'unsure'. Nothing is taken from the name
    if exists (select 1 from jsonb_array_elements(r.rows) y where y->>'m' = 'check' and jsonb_typeof(y->'n') is distinct from 'number') then
      if jsonb_typeof(p_pick) is distinct from 'array' or jsonb_array_length(p_pick) <> jsonb_array_length(r.rows) then raise exception 'Say which agreed item each “check” row is – refresh the page (F5) first'; end if;
      nr := '[]'::jsonb;
      for w_row, w_no in select y, o::int from jsonb_array_elements(r.rows) with ordinality t(y, o) order by o loop
        if w_row->>'m' = 'check' and jsonb_typeof(w_row->'n') is distinct from 'number' then
          w_pick := p_pick->(w_no - 1); w_qty := (p_qty->>(w_no - 1))::numeric;
          if jsonb_typeof(w_pick) = 'number' then
            if not exists (select 1 from jsonb_array_elements(r.items) i where i->'n' = w_pick) or (jsonb_typeof(w_row->'can') = 'array' and not w_row->'can' @> w_pick) then raise exception '“%”: this is not an agreed item that can be chosen here', left(w_row->>'name', 80); end if;
            if w_qty > 0 then w_row := w_row || jsonb_build_object('n', w_pick, 'pick', w_pick, 'pick_by', coalesce(me, '?'));
              said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '” is the agreed “' || (select left(i->>'medicine', 80) from jsonb_array_elements(r.items) i where i->'n' = w_pick limit 1) || '”');
            else raise exception '“%” is at 0: choose “none of them” or “not sure”, or write its quantity', left(w_row->>'name', 80); end if;
          elsif w_pick = '"none"'::jsonb or w_pick = '"unsure"'::jsonb then
            if w_qty > 0 then raise exception '“%”: only a medicine the member agreed to can be above 0', left(w_row->>'name', 80); end if;
            w_row := w_row || jsonb_build_object('pick', w_pick, 'pick_by', coalesce(me, '?'));
            if w_pick = '"none"'::jsonb then w_row := w_row || jsonb_build_object('m', 'other', 'want', 0, 'why', coalesce(me, '?') || ': none of the agreed items'); said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '” is none of the agreed items');
            else said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '”: not sure which agreed item it is, left at 0'); end if;
          else raise exception 'Say which agreed item “%” is, or none of them', left(w_row->>'name', 80); end if;
        end if;
        nr := nr || jsonb_build_array(w_row);
      end loop;
      -- one agreed item is not approved twice under two names
      select string_agg(distinct y->>'name', ' + ') into bad from jsonb_array_elements(nr) with ordinality t(y, o)
        where jsonb_typeof(y->'n') = 'number' and (p_qty->>(o::int - 1))::numeric > 0
          and exists (select 1 from jsonb_array_elements(nr) with ordinality t2(z, o2) where o2 <> o and z->'n' = y->'n' and (p_qty->>(o2::int - 1))::numeric > 0 and (y ? 'pick' or z ? 'pick'));
      if bad is not null then raise exception 'Two rows are the same agreed item: % – leave one at 0', left(bad, 200); end if;
      r.rows := nr;
    end if;
    update icare_pull set status = 'approved', decided_by = coalesce(me, '?'), decided_at = now(), qty = p_qty, rows = r.rows where id = r.id returning * into r;
  else
    update icare_pull set status = 'cancel', code = 'agent', decided_by = coalesce(me, '?'), decided_at = now() where id = r.id returning * into r;
  end if;
  perform dlv_pull_event(r.case_id, case when p_ok then '✓ approved by ' || coalesce(me, '?') || coalesce(' · ' || said, '') else 'cancelled by ' || coalesce(me, '?') end);
  return r;
end $$;
revoke all on function public.icare_pull_decide(bigint, boolean, text, jsonb, jsonb) from public, anon;
grant execute on function public.icare_pull_decide(bigint, boolean, text, jsonb, jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
