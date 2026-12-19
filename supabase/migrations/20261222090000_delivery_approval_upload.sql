-- 19 Dec 2026 (delivery feedback 3): like the PSP – the pharmacy pulls the approval in i-CARE and UPLOADS it on the pharmacy portal;
-- the upload marks the case "dispensed" and the member gets a WhatsApp (dispensed, on the way, the approval attached). "Delivered"
-- sends a WhatsApp too, with the same rating poll as the PSP; the member's vote is saved on the case. The 4-digit delivery code is
-- no longer shown to the member (the column stays, nothing is removed).
-- Undo: re-run dlv_provider_step from 20261218090000; the new columns and dlv_member_rate can stay (unused = harmless).
alter table public.dlv_case add column if not exists approval_path text, add column if not exists approval_at timestamptz, add column if not exists approval_by text;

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
  -- (19 Dec 2026) "dispensed" from the portal only with the i-CARE approval uploaded
  if p_to = 'dispensed' and c.approval_path is null then raise exception 'Upload the approval first'; end if;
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

-- the member's vote on the WhatsApp rating poll (server function only): delivered → rated, once; a later vote changes nothing
create or replace function public.dlv_member_rate(p_case bigint, p_score int, p_note text)
returns text language plpgsql security definer set search_path = public as $$
declare c dlv_case;
begin
  if p_score is null or p_score not between 1 and 5 then return 'bad score'; end if;
  select * into c from dlv_case where id = p_case for update;
  if c.id is null then return 'no case'; end if;
  if c.rating is not null then return 'already rated'; end if;
  if c.stage <> 'delivered' then return 'stage ' || c.stage; end if;
  perform set_config('dlv.actor', 'Member (WhatsApp poll)', true);
  update dlv_case set stage = 'rated', rating = p_score, rating_note = left(p_note, 200) where id = p_case;
  perform set_config('dlv.actor', '', true);
  return 'rated';
end $$;
revoke all on function public.dlv_member_rate(bigint, int, text) from public, anon, authenticated;
grant execute on function public.dlv_member_rate(bigint, int, text) to service_role;
