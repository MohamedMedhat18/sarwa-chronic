-- 30 Dec 2026 (30g) – the pharmacy group's "approval withdrawn" message carries the member's card number (ID) and mobile (asked by the owner).
-- Before: the first name and the case number only (20 Dec: no card or mobile in the group). The "new cases" list stays without them.
-- Only the function icare_pull_group_text (from 20261231180000) changes. No table, no data changes; messages already sent stay as they are.
-- Back: run icare_pull_group_text from 20261231180000_approval_notice.sql.
begin;
create or replace function public.icare_pull_group_text(c public.dlv_case, r public.icare_pull, p_pharmacy text) returns text language sql stable security definer set search_path = public as $$
  select '✅ موافقة i-CARE اتسحبت – ' || coalesce(p_pharmacy, '') || chr(10)
    || 'العميل: ' || coalesce(nullif(split_part(btrim(coalesce(c.member_name, '')), ' ', 1), ''), 'عميل') || ' (طلب #' || c.id || ')' || chr(10)
    || 'رقم الكارت (ID): ' || coalesce(nullif(btrim(c.member), ''), 'مش مسجّل') || chr(10)
    || 'موبايل العميل: ' || coalesce(nullif(btrim(c.mobile), ''), 'مش مسجّل – كلّم فريق ثروة لايف') || chr(10)
    || coalesce('رقم الموافقة: ' || nullif(r.ssnbr, '') || chr(10), '')
    || 'الأصناف:' || chr(10) || '• ' || coalesce(icare_pull_items_text(r.got, chr(10) || '• '), '—') || chr(10)
    || case when jsonb_array_length(coalesce(r.missing, '[]'::jsonb)) > 0 then 'لسه من غير موافقة (ما تتصرفش دلوقتي):' || chr(10) || '• ' || icare_pull_items_text(r.missing, chr(10) || '• ') || chr(10) else '' end
    || case when c.slot_date is not null and c.stage not in ('delivered', 'rated', 'closed') then 'يوم التوصيل: ' || to_char(c.slot_date, 'DD/MM/YYYY') || coalesce(' · ' || nullif(c.slot_window, ''), '') || chr(10) else '' end
    || chr(10) || case when c.stage in ('dispensed', 'out_for_delivery', 'delivered', 'rated', 'closed') then 'الطلب ده اتصرف قبل كده – دي موافقته، مفيش حاجة مطلوبة.'
                       else 'المطلوب: جهّز الأصناف دي بس بالكميات دي، وسجّل "تم الصرف" على البوابة.' end
    || case when r.eob_path is not null then ' الموافقة مرفقة هنا وعلى البوابة، مش محتاج ترفعها.' when nullif(r.ssnbr, '') is not null then ' ولو محتاج ورقة الموافقة (EOB)، اطبعها من i-CARE برقم الموافقة.' else '' end || chr(10)
    || 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html'
$$;
revoke all on function public.icare_pull_group_text(public.dlv_case, public.icare_pull, text) from public, anon, authenticated;
commit;
