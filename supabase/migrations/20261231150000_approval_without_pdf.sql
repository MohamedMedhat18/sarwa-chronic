-- 22c (21 Dec 2026): an approval that is withdrawn and confirmed in i-CARE counts as the approval, also without its PDF.
-- Found on the first real withdrawal: GlobeMed's firewall blocked the PDF page, so the case had no file, and the pharmacy would have been
-- refused at "dispensed" (Upload the approval first) although the approval is out. Only dlv_provider_step changes (one condition); no data changes.
-- Undo: run dlv_provider_step from 20261231130000_scheduled_pull.sql again.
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
  -- (19 Dec 2026) "dispensed" from the portal only with the i-CARE approval – or (22a) while our own real withdrawal is planned for it
  if p_to = 'dispensed' and c.approval_path is null and not exists (select 1 from icare_pull where case_id = c.id and not dry
     and (status in ('queued', 'preparing', 'waiting', 'approved')
          or (pharmacy_id = pv.id and ((status = 'done' and alert is null) or (status = 'skipped' and code = 'here'))))) then   -- (22c) withdrawn, PDF missing
     raise exception 'Upload the approval first'; end if;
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
