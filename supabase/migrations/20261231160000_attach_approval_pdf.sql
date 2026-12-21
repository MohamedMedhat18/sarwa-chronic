-- 22d (21 Dec 2026): the team attaches the approval PDF of a withdrawal that came out without it.
-- GlobeMed's firewall blocks the PDF for the PC's browser, a person's "Print" in the Snapshot opens it. The agent drops that PDF on the case:
-- the app reads its number and card, this function checks the number against the withdrawal, stores it, and logs who did it.
-- The pharmacy's WhatsApp group gets it only when the agent asks (once per withdrawal). Nobody else is messaged here.
-- Undo: drop function dlv_approval_attach(bigint, text, text, boolean);
create or replace function public.dlv_approval_attach(p_case bigint, p_path text, p_ssnbr text, p_group boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c dlv_case; r icare_pull; pv dlv_provider; me text; told text := ''; n int;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = p_case for update;
  if c.id is null or c.removed_at is not null then raise exception 'Case not found'; end if;
  if coalesce(p_ssnbr, '') !~ '^\d{5,14}$' then raise exception 'No approval number in this file'; end if;
  if coalesce(p_path, '') !~ ('^dlv-approval/' || c.id || '/[0-9]+-team\.pdf$') then raise exception 'Not a file of this case'; end if;
  select * into r from icare_pull where case_id = c.id and not dry and p_ssnbr = any (string_to_array(coalesce(ssnbr, ''), ' '))
     and ((status = 'done' and alert is null) or (status = 'skipped' and code = 'here')) order by id desc limit 1 for update;
  if r.id is null then raise exception 'Approval % is not a confirmed withdrawal of this case', p_ssnbr; end if;
  if r.eob_path is not null then raise exception 'This approval already has its PDF'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'chronic' and name = p_path) then raise exception 'The file was not uploaded'; end if;
  update icare_pull set eob_path = p_path, error = case when status = 'done' then null else error end where id = r.id returning * into r;
  update dlv_case set approval_path = p_path, approval_at = now(), approval_by = coalesce(me, 'the team') || ' · No. ' || p_ssnbr where id = c.id and approval_path is null returning * into c;
  if c.id is null then select * into c from dlv_case where id = p_case; end if;
  perform dlv_pull_event(c.id, 'approval PDF attached by ' || coalesce(me, 'the team') || ' · No. ' || p_ssnbr);
  if p_group then
    select * into pv from dlv_provider where id = r.pharmacy_id;
    if c.pharmacy_id is distinct from r.pharmacy_id then told := 'not sent: the case is with another pharmacy';
    elsif pv.wa_group is null or not pv.active then told := 'not sent: the pharmacy has no WhatsApp group';
    else
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
      values ('pgroup', 'dlv_group_approval', 'dlv:' || c.id || ':group:pdf:' || r.id, pv.wa_group, coalesce(pv.wa_group_name, pv.name),
        '📎 ملف موافقة i-CARE – طلب #' || c.id || chr(10) || 'رقم الموافقة: ' || p_ssnbr || chr(10) || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—'),
        p_path, 'approval-' || c.id || '.pdf', coalesce(me, 'the team'), true) on conflict do nothing;
      get diagnostics n = row_count; told := case when n > 0 then 'queued' else 'not sent: already sent before' end;
    end if;
    perform dlv_pull_event(c.id, 'approval PDF to the pharmacy group: ' || told);
  end if;
  return jsonb_build_object('path', c.approval_path, 'at', c.approval_at, 'by', c.approval_by, 'group', told);
end $$;
revoke all on function public.dlv_approval_attach(bigint, text, text, boolean) from public, anon;
grant execute on function public.dlv_approval_attach(bigint, text, text, boolean) to authenticated;
