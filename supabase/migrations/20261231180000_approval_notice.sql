-- 22f (21 Dec 2026): Sarwa Life's own approval notice (PDF) for the member, with the approval number; nothing depends on GlobeMed's PDF any more.
-- After a confirmed withdrawal the member's WhatsApp carries the notice; the pharmacy gets the number and prints the EOB from i-CARE itself.
-- The amount the member pays is not in it: only the EOB knows it. Switch: Admin › Pharmacy portal › "Sarwa Life approval notice" (icarePull.notice).
-- Undo: rerun icare_pull_member_text, icare_pull_group_text and icare_pull_say from 20261231130000, then
--       drop function dlv_notice_doc(bigint); drop function icare_pull_notice(dlv_case, icare_pull, text);

-- what the notice says; null = no notice (switched off, a dry run, an open question, no number)
create or replace function public.icare_pull_notice(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('kind', 'notice', 'case', c.id, 'no', btrim(r.ssnbr), 'name', c.member_name, 'card', '•••' || right(c.member, 4),
      'date', to_char(coalesce(r.done_at, now()) at time zone 'Africa/Cairo', 'YYYY-MM-DD'), 'pharmacy', p_pharmacy,
      'slot', case when c.slot_date is not null then to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') end,
      'stage', case when c.stage in ('delivered', 'rated', 'closed') then 'delivered' when c.stage in ('dispensed', 'out_for_delivery') then 'way' else 'prepare' end,
      'items', (select jsonb_agg(jsonb_build_object('medicine', g->>'medicine', 'qty', g->'qty', 'unit', g->>'unit',
          'signa', (select x->>'signa' from jsonb_array_elements(case when jsonb_typeof(r.rows) = 'array' then r.rows else '[]'::jsonb end) x where x->>'m' = 'agreed' and x->>'n' = g->>'n' limit 1)) order by o)
        from jsonb_array_elements(r.got) with ordinality t(g, o)),
      'missing', coalesce((select jsonb_agg(m->>'medicine') from jsonb_array_elements(coalesce(r.missing, '[]'::jsonb)) m), '[]'::jsonb),
      'contact', dlv_contact_line(c))
   where coalesce((icare_pull_cfg()->>'notice')::boolean, true) and not r.dry and r.alert is null and (r.status = 'done' or (r.status = 'skipped' and r.code = 'here'))
     and btrim(coalesce(r.ssnbr, '')) ~ '^\d{5,14}( \d{5,14})*$' and jsonb_array_length(coalesce(r.got, '[]'::jsonb)) > 0
$$;
revoke all on function public.icare_pull_notice(public.dlv_case, public.icare_pull, text) from public, anon, authenticated;

-- the same notice for the team's button on the case (the newest confirmed withdrawal); through the server only
create or replace function public.dlv_notice_doc(p_case bigint) returns jsonb language sql stable security definer set search_path = public as $$
  select icare_pull_notice(c, r, (select name from dlv_provider where id = r.pharmacy_id)) from dlv_case c join icare_pull r on r.case_id = c.id
   where c.id = p_case and c.removed_at is null and not r.dry and r.alert is null and (r.status = 'done' or (r.status = 'skipped' and r.code = 'here')) and nullif(btrim(r.ssnbr), '') is not null
   order by r.id desc limit 1
$$;
revoke all on function public.dlv_notice_doc(bigint) from public, anon, authenticated;
grant execute on function public.dlv_notice_doc(bigint) to service_role;

-- the three below are the 22a functions; only the lines about the PDF changed
create or replace function public.icare_pull_member_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select 'أهلاً' || coalesce(' ' || nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), '') || ' 🌿' || chr(10)
    || 'تم سحب موافقة علاجك الشهري على ' || coalesce(nullif(p_pharmacy, ''), 'الصيدلية') || ' ✅' || chr(10) || chr(10)
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then chr(10) || 'لسه موافقته ما اتسحبتش:' || chr(10) || '• ' || icare_pull_items_text(r.missing, chr(10) || '• ') || chr(10) || 'بنتابعه، وهنبلغك أول ما يتسحب.' || chr(10) else '' end
    || chr(10) || case when c.stage in ('delivered', 'rated', 'closed') then 'علاجك وصلك بالفعل، ومش محتاج تعمل أي حاجة.'
                       when c.stage in ('dispensed', 'out_for_delivery') then 'علاجك في الطريق ليك 🚚'
                       when c.slot_date is not null then 'الخطوة الجاية: الصيدلية بتجهّز طلبك، ومعاد التوصيل يوم ' || to_char(c.slot_date, 'FMDD/FMMM') || coalesce(' من ' || nullif(c.slot_window, ''), '') || ' 🚚'
                       else 'الخطوة الجاية: الصيدلية بتجهّز طلبك، وهنبلغك أول ما يكون جاهز.' end || chr(10)
    || case when icare_pull_notice(c, r, p_pharmacy) is not null then 'مرفق إشعار الموافقة PDF (رقم ' || replace(r.ssnbr, ' ', ' و') || ').' || chr(10) when r.eob_path is not null then 'مرفق صورة الموافقة.' || chr(10) else '' end
    || chr(10) || dlv_contact_line(c) || chr(10) || 'ثروة لايف للتأمين'
$$;
create or replace function public.icare_pull_group_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select '✅ موافقة i-CARE اتسحبت – ' || coalesce(p_pharmacy, '') || chr(10)
    || 'العميل: ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || ' (طلب #' || c.id || ')' || chr(10)
    || coalesce('رقم الموافقة: ' || nullif(r.ssnbr, '') || chr(10), '')
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then 'لسه من غير موافقة (ما تتصرفش دلوقتي):' || chr(10) || '• ' || icare_pull_items_text(r.missing, chr(10) || '• ') || chr(10) else '' end
    || case when c.slot_date is not null and c.stage not in ('delivered', 'rated', 'closed') then 'يوم التوصيل: ' || to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') || chr(10) else '' end
    || chr(10) || case when c.stage in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed') then 'الطلب ده اتصرف قبل كده – دي موافقته، مفيش حاجة مطلوبة.'
                       else 'المطلوب: جهّز الأصناف دي بس بالكميات دي، وسجّل "تم الصرف" على البوابة.' end
    || case when r.eob_path is not null then ' الموافقة مرفقة هنا وعلى البوابة، مش محتاج ترفعها.' when nullif(r.ssnbr, '') is not null then ' ولو محتاج ورقة الموافقة (EOB)، اطبعها من i-CARE برقم الموافقة.' else '' end || chr(10)
    || 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
$$;
revoke all on function public.icare_pull_member_text(public.dlv_case, public.icare_pull, text), public.icare_pull_group_text(public.dlv_case, public.icare_pull, text) from public, anon, authenticated;
create or replace function public.icare_pull_say(r public.icare_pull) returns void language plpgsql security definer set search_path = public as $$
declare c dlv_case; pv dlv_provider; cfg jsonb := icare_pull_cfg(); what text; lvl text := 'info'; ttl text; bd text; k text; told text[] := '{}'; x text; ok_done boolean; items_t text; part boolean; nt jsonb;
begin
  select * into c from dlv_case where id = r.case_id;
  select * into pv from dlv_provider where id = r.pharmacy_id;
  k := 'pull:' || r.id || ':' || r.status || coalesce(':' || r.alert, '');
  ok_done := r.status = 'done' and not r.dry and r.alert is null;
  part := jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0;
  items_t := coalesce(icare_pull_items_text(r.got, ' + '), '—');
  if r.dry and r.status not in ('skipped', 'failed') then return; end if;
  if r.status = 'waiting' then ttl := '🧾 Check the approval now'; bd := 'The PC waits 10 minutes on the medicines screen for your ✓'; lvl := 'warn'; k := k || ':' || jsonb_array_length(r.hist);
    what := '🧾 The i-CARE approval is ready for your check – open the case and press ✓ (it waits 10 minutes)';
  elsif r.alert = 'reversed' then return;
  elsif r.alert = 'wrong_pharmacy' then ttl := '⛔ The approval is on the wrong pharmacy'; lvl := 'bad';
    bd := 'It was withdrawn on ' || coalesce(pv.name, '?') || coalesce(' (No. ' || r.ssnbr || ')', '') || ', the case is with ' || coalesce((select name from dlv_provider where id = c.pharmacy_id), '?') || '. Cancel it in i-CARE, then press “Cancelled in i-CARE – withdraw again” on the case';
    what := ttl || ' – ' || bd;
  elsif r.alert = 'items_changed' then ttl := '⚠ The member’s items changed after the approval'; lvl := 'warn'; bd := 'Withdrawn: ' || items_t || '. Check with the member and the pharmacy'; what := ttl || ' – ' || bd;
  elsif r.alert = 'unconfirmed' then ttl := '⛔ Check i-CARE: ✓ was pressed but no approval was seen'; lvl := 'bad'; bd := coalesce(r.error || '. ', '') || 'Open the Snapshot, then answer on the case. Nobody else was told'; what := ttl;
  elsif ok_done then ttl := '✅ Approval withdrawn on ' || coalesce(pv.name, 'the pharmacy'); lvl := case when part then 'warn' else 'ok' end;
    bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), '') || case when part then ' · NOT withdrawn: ' || icare_pull_items_text(r.missing, ' + ') else '' end;
    if not dlv_pull_alive(c) then ttl := '⛔ An approval came out for a stopped case – cancel it in i-CARE'; lvl := 'bad'; end if;
    what := ttl || ' – ' || bd;
  elsif r.status = 'skipped' and r.dry then ttl := '🧪 Dry run finished – nothing approved'; bd := case when r.got is null then coalesce(r.error, '') else 'Would withdraw: ' || items_t || case when part then ' · not there: ' || icare_pull_items_text(r.missing, ' + ') else '' end end;
  elsif r.status = 'skipped' and r.code = 'elsewhere' then ttl := '✋ The member already dispensed these items elsewhere'; lvl := 'warn'; bd := coalesce(r.error, '') || ' – call the member, then close or change the case'; what := ttl || ' – nothing withdrawn, the pharmacy was told to stop';
  elsif r.status = 'skipped' and r.code = 'here' then ttl := '✅ The approval was already on the pharmacy – attached'; lvl := 'ok'; bd := items_t || coalesce(' · No. ' || nullif(r.ssnbr, ''), ''); what := ttl;
  elsif r.status in ('failed', 'skipped') then ttl := '⛔ The approval was NOT withdrawn – needs you'; lvl := 'bad'; bd := coalesce(r.error, '?') || case when jsonb_array_length(r.hist) > 0 then ' (after ' || (jsonb_array_length(r.hist) + 1) || ' tries)' else '' end; what := ttl || ': ' || left(bd, 160);
  elsif r.status = 'queued' and jsonb_array_length(r.hist) > 0 then ttl := '🔁 The withdrawal will be tried again'; bd := coalesce(r.error || ' – ', '') || 'next try ' || to_char(r.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI'); k := 'pull:' || r.id || ':retry:' || coalesce(r.code, '');
  elsif r.status = 'cancelled' and r.code in ('case_closed', 'taken_back', 'no_items') then ttl := 'The waiting withdrawal was stopped'; bd := coalesce(r.error, '');
  else return; end if;

  if dlv_notify('team', c.id, r.id, 'pull_' || coalesce(r.alert, r.status), lvl, ttl, bd, k) then told := told || 'agent in the app'::text; end if;
  if what is not null and not r.dry then
    x := dlv_agent_send(c, what, 'dlv:' || c.id || ':' || k, case when ok_done or r.code = 'here' then r.eob_path end);
    told := told || case when x = '' then 'agent WhatsApp' else 'agent WhatsApp no – ' || x end;
  end if;

  -- the pharmacy: only the one the case is with now
  if not r.dry and c.pharmacy_id = r.pharmacy_id and dlv_pull_alive(c) then
    if ok_done or r.code = 'here' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_ready', 'ok', 'الموافقة اتسحبت – طلب #' || c.id, items_t || case when part then ' · لسه من غير موافقة: ' || icare_pull_items_text(r.missing, ' + ') else '' end, k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, media_path, media_name, created_by_name, auto)
        values ('pgroup', 'dlv_group_approval', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), icare_pull_group_text(c, r, pv.name), r.eob_path, case when r.eob_path is not null then 'approval-' || c.id || '.pdf' end, 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      else told := told || 'pharmacy group no – no WhatsApp group'::text; end if;
    elsif r.status = 'skipped' and r.code = 'elsewhere' and c.stage not in ('delivered', 'rated', 'closed') then
      if dlv_notify('pharmacy', c.id, r.id, 'stop', 'bad', 'وقّف طلب #' || c.id, 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
      if pv.wa_group is not null and pv.active then
        insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, created_by_name, auto)
        values ('pgroup', 'dlv_group_stop', 'dlv:' || c.id || ':group:' || k, pv.wa_group, coalesce(pv.wa_group_name, pv.name), '✋ وقّف طلب #' || c.id || ' – ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || chr(10) || 'العميل صرف نفس الأصناف من مكان تاني. ما تصرفش الطلب لحد ما فريق ثروة لايف يكلمك.', 'i-CARE pull', true) on conflict do nothing;
        told := told || 'pharmacy group'::text;
      end if;
    elsif r.status = 'failed' then
      if dlv_notify('pharmacy', c.id, r.id, 'approval_late', 'warn', 'موافقة طلب #' || c.id || ' لسه ما اتسحبتش', 'فريق ثروة لايف بيتابعها. كمّل التجهيز عادي.', k || ':ph') then told := told || 'pharmacy portal'::text; end if;
    end if;
  end if;

  -- the member: only a real approval that was seen in i-CARE
  if (ok_done or (r.code = 'here' and r.status = 'skipped' and not r.dry)) and dlv_pull_alive(c) and coalesce((cfg->>'tellMember')::boolean, true) then
    x := dlv_member_to(c);
    if x like '!%' then told := told || ('member WhatsApp no – ' || substr(x, 2));
    else
      nt := icare_pull_notice(c, r, pv.name);   -- (22f) our own notice; the PDF is made when the message goes out
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, media_path, media_name, created_by_name, auto)
      values ('member', 'dlv_pulled', 'dlv:' || c.id || ':pulled:' || r.id, '20' || substr(x, 2) || '@c.us', 'member …' || right(x, 3), icare_pull_member_text(c, r, pv.name), nt, case when nt is null then r.eob_path end, case when nt is not null or r.eob_path is not null then 'Sarwa-Life-approval.pdf' end, 'i-CARE pull', true) on conflict do nothing;
      told := told || 'member WhatsApp'::text;
    end if;
  end if;
  if array_length(told, 1) > 0 and r.status <> 'queued' then perform dlv_pull_event(c.id, 'told: ' || array_to_string(told, ' · ')); end if;
exception when others then
  raise warning 'pull %: messages not queued: %', r.id, sqlerrm;
  begin perform dlv_notify('team', r.case_id, r.id, 'automation_error', 'bad', '⛔ Messages about an approval could not be made', sqlerrm, 'err:say:' || r.id || ':' || r.status); exception when others then null; end;
end $$;
revoke all on function public.icare_pull_say(public.icare_pull) from public, anon, authenticated;
