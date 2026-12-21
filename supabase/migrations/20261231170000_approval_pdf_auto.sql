-- 22e (21 Dec 2026): the approval PDF attaches by itself. A person presses Print in i-CARE and downloads; the Chronic PC finds the file and sends it.
-- The checks and the writing move, unchanged, from dlv_approval_attach (22d) into dlv_approval_put; the team's function and the PC both use it.
-- dlv_approval_put is for the server only. The pharmacy's group gets the PDF only when the agent ticks it, or (PC) when Admin switched it on.
-- Undo: rerun 20261231160000_attach_approval_pdf.sql, then: drop function dlv_approval_put(bigint, text, text, boolean, text);
create or replace function public.dlv_approval_put(p_case bigint, p_path text, p_ssnbr text, p_group boolean, p_by text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; r icare_pull; pv dlv_provider; me text := coalesce(nullif(btrim(p_by), ''), 'the team'); told text := ''; n int;
begin
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is not null then raise exception 'Case not found'; end if;
  if coalesce(p_ssnbr, '') !~ '^\d{5,14}$' then raise exception 'No approval number in this file'; end if;
  if coalesce(p_path, '') !~ ('^dlv-approval/' || c.id || '/[0-9]+-(team|pc)\.pdf$') then raise exception 'Not a file of this case'; end if;
  select * into r from icare_pull where case_id = c.id and not dry and p_ssnbr = any (string_to_array(coalesce(ssnbr, ''), ' '))
     and ((status = 'done' and alert is null) or (status = 'skipped' and code = 'here')) order by id desc limit 1 for update;
  if r.id is null then raise exception 'Approval % is not a confirmed withdrawal of this case', p_ssnbr; end if;
  if r.eob_path is not null then raise exception 'This approval already has its PDF'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'chronic' and name = p_path) then raise exception 'The file was not uploaded'; end if;
  update icare_pull set eob_path = p_path, error = case when status = 'done' then null else error end where id = r.id returning * into r;
  update dlv_case set approval_path = p_path, approval_at = now(), approval_by = me || ' · No. ' || p_ssnbr where id = c.id and approval_path is null returning * into c;
  if c.id is null then select * into c from dlv_case where id = p_case; end if;
  perform dlv_pull_event(c.id, 'approval PDF attached by ' || me || ' · No. ' || p_ssnbr);
  if p_group then
    select * into pv from dlv_provider where id = r.pharmacy_id;
    if c.pharmacy_id is distinct from r.pharmacy_id then told := 'not sent: the case is with another pharmacy';
    elsif pv.wa_group is null or not pv.active then told := 'not sent: the pharmacy has no WhatsApp group';
    else
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
      values ('pgroup', 'dlv_group_approval', 'dlv:' || c.id || ':group:pdf:' || r.id, pv.wa_group, coalesce(pv.wa_group_name, pv.name),
        '📎 ملف موافقة i-CARE – طلب #' || c.id || chr(10) || 'رقم الموافقة: ' || p_ssnbr || chr(10) || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—'),
        p_path, 'approval-' || c.id || '.pdf', me, true) on conflict do nothing;
      get diagnostics n = row_count; told := case when n > 0 then 'queued' else 'not sent: already sent before' end;
    end if;
    perform dlv_pull_event(c.id, 'approval PDF to the pharmacy group: ' || told);
  end if;
  return jsonb_build_object('path', c.approval_path, 'at', c.approval_at, 'by', c.approval_by, 'group', told);
end $$;
revoke all on function public.dlv_approval_put(bigint, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.dlv_approval_put(bigint, text, text, boolean, text) to service_role;

create or replace function public.dlv_approval_attach(p_case bigint, p_path text, p_ssnbr text, p_group boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  return dlv_approval_put(p_case, p_path, p_ssnbr, coalesce(p_group, false), (select name from profiles where id = auth.uid()));
end $$;
revoke all on function public.dlv_approval_attach(bigint, text, text, boolean) from public, anon;
grant execute on function public.dlv_approval_attach(bigint, text, text, boolean) to authenticated;
