-- 5 Dec 2026 (2): ICD-10 dictionary + WhatsApp send queue. Additive only: no existing table, function or policy is changed.
--
-- icd_ref    one row per ICD-10 code, so typing "E14.9" shows "Diabetes Mellitus – مرض السكري":
--              list_name / ar / chronic / critical : GlobeMed's "Chronic Diseases List التشخيصات المزمنة" (modified 31 Dec 2023)
--              who                                  : the ICD-10 (WHO) description as written in the GlobeMed claim files
--                                                     (member_meds.diseases – the codes the members really have)
--              note                                 : where the GlobeMed list and ICD-10 disagree (e.g. G58.7 / G35)
--            No member data: codes and their names only. Every team member reads it; nobody changes it from the app.
-- wa_outbox  every WhatsApp message the app asks the team number's linked device (the Chronic PC) to send: who asked, to which
--            group, the text, and what WhatsApp answered. Written only by the server (portal function, service role) after its
--            checks (kill switch, allowed groups / test numbers, hourly limit, one open send per approval); read by the team.

create table if not exists public.icd_ref (
  code       text primary key,
  list_name  text,                 -- name on the GlobeMed chronic list
  ar         text,                 -- Arabic name
  who        text,                 -- ICD-10 (WHO) description
  chronic    boolean not null default false,   -- on the GlobeMed chronic list
  critical   boolean not null default false,   -- marked "critical" on that list
  note       text,
  members    int,                  -- members with this code in the claim files (when loaded)
  src        text not null default 'list',
  updated_at timestamptz not null default now()
);
alter table public.icd_ref enable row level security;
create policy "members read icd_ref" on public.icd_ref for select using (public.is_member());

insert into public.icd_ref (code, list_name, ar, who, chronic, critical, note, src) values
 ('B18.1',  'HBV (Hepatitis B)', 'فيروس B', 'Chronic viral hepatitis B without delta-agent', true, true, null, 'list'),
 ('B18.2',  'HCV (Hepatitis C)', 'فيروس C', 'Chronic viral hepatitis C', true, true, null, 'list'),
 ('C90.0',  'Multiple Myeloma', 'الورم النخاعي المتعدد', 'Multiple myeloma', true, true, null, 'list'),
 ('C95.9',  'Leukemia', 'سرطان الدم', 'Leukaemia, unspecified', true, true, null, 'list'),
 ('E03.9',  'Hypothyroidism, Unspecified', 'قصور الغدة الدرقية', 'Hypothyroidism, unspecified', true, false, null, 'list'),
 ('E05.9',  'Thyrotoxicosis, Unspecified', 'التسمم الدرقي (الانسمام الدرقي)', 'Thyrotoxicosis, unspecified', true, false, null, 'list'),
 ('E14.9',  'Diabetes Mellitus (unspecified, without complications)', 'مرض السكري', 'Unspecified diabetes mellitus without complications', true, false, null, 'list'),
 ('E78.5',  'Hyperlipidemia', 'ارتفاع الدهون في الدم', 'Hyperlipidaemia, unspecified', true, false, null, 'list'),
 ('G58.7',  'Multiple Sclerosis / chronic neuritis, Bell''s palsy', 'التصلب المتعدد / التهاب أعصاب مزمن', 'Mononeuritis multiplex', true, false, 'The GlobeMed list uses G58.7 for Multiple Sclerosis and for chronic neuritis (Bell''s palsy …). In ICD-10 G58.7 is mononeuritis multiplex; Multiple Sclerosis is G35.', 'list'),
 ('G40.9',  'Epilepsy', 'الصرع', 'Epilepsy, unspecified', true, false, null, 'list'),
 ('H10.4',  'Dry Eye – Keratitis', 'جفاف العين', 'Chronic conjunctivitis', true, false, 'The GlobeMed list uses H10.4 for dry eye; in ICD-10 H10.4 is chronic conjunctivitis (dry eye syndrome is H04.1).', 'list'),
 ('H40.9',  'Glaucoma', 'المياه الزرقاء (الجلوكوما)', 'Glaucoma, unspecified', true, false, null, 'list'),
 ('I10',    'Essential (Primary) Hypertension', 'ارتفاع ضغط الدم', 'Essential (primary) hypertension', true, false, null, 'list'),
 ('I20.9',  'Angina', 'الذبحة الصدرية', 'Angina pectoris, unspecified', true, true, null, 'list'),
 ('I25.9',  'Ischaemic Heart Disease', 'قصور الشريان التاجي', 'Chronic ischaemic heart disease, unspecified', true, true, null, 'list'),
 ('I74.9',  'Thrombosis', 'تجلط', 'Embolism and thrombosis of unspecified artery', true, false, 'ICD-10 I74.9 is arterial; a venous thrombosis is I82.9.', 'list'),
 ('I87.2',  'Varicosis', 'الدوالي', 'Venous insufficiency (chronic)(peripheral)', true, false, 'Varicose veins of the legs are I83.9 in ICD-10.', 'list'),
 ('J32.9',  'Chronic Sinusitis, Unspecified', 'التهاب الجيوب الأنفية المزمن', 'Chronic sinusitis, unspecified', true, false, null, 'list'),
 ('J45.9',  'Asthma', 'حساسية صدر مزمنة (ربو)', 'Asthma, unspecified', true, false, null, 'list'),
 ('K29.5',  'Chronic Gastritis', 'التهاب المعدة المزمن', 'Chronic gastritis, unspecified', true, false, null, 'list'),
 ('K51.9',  'Ulcerative Colitis', 'القولون التقرحي', 'Ulcerative colitis, unspecified', true, false, null, 'list'),
 ('K58.9',  'IBS (Irritable Bowel Syndrome)', 'القولون العصبي', 'Irritable bowel syndrome without diarrhoea', true, false, null, 'list'),
 ('K60.1',  'Chronic Anal Fissure, Unspecified', 'بواسير وشرخ شرجي', 'Chronic anal fissure', true, false, null, 'list'),
 ('K76.1',  'Fatty Liver', 'دهون على الكبد', 'Chronic passive congestion of liver', true, false, 'The GlobeMed list uses K76.1 for fatty liver; in ICD-10 K76.1 is chronic passive congestion of the liver and fatty liver is K76.0.', 'list'),
 ('K81.1',  'Cholecystitis, Unspecified', 'التهاب المرارة', 'Chronic cholecystitis', true, false, null, 'list'),
 ('M06.99', 'Rheumatoid Arthritis', 'روماتويد مفصلي', 'Rheumatoid arthritis, unspecified, site unspecified', true, false, null, 'list'),
 ('M10.99', 'Gout', 'النقرس وزيادة أملاح الجسم', 'Gout, unspecified, site unspecified', true, false, null, 'list'),
 ('M50.9',  'Cervical Disc', 'ديسك الفقرات العنقية', 'Cervical disc disorder, unspecified', true, false, null, 'list'),
 ('M51.9',  'Lumbar Disc', 'ديسك الفقرات القطنية', 'Intervertebral disc disorder, unspecified', true, false, null, 'list'),
 ('M81.99', 'Osteoporosis', 'هشاشة العظام', 'Unspecified osteoporosis, site unspecified', true, false, null, 'list'),
 ('N18',    'Chronic Renal Failure', 'الفشل الكلوي المزمن', 'Chronic kidney disease', true, true, 'N18 is the category; the claim files mostly use N18.9 (unspecified).', 'list'),
 ('N30.2',  'Urinary Calculus', 'حصوات مجرى البول', 'Other chronic cystitis', true, false, 'The GlobeMed list uses N30.2 for urinary stones; in ICD-10 N30.2 is chronic cystitis and urinary calculus is N20.9.', 'list'),
 ('N40',    'Hyperplasia of Prostate', 'تضخم البروستاتا', 'Hyperplasia of prostate', true, false, null, 'list'),
 ('N41.1',  'Inflammatory Disease of Prostate, Unspecified', 'التهاب البروستاتا', 'Chronic prostatitis', true, false, null, 'list'),
 ('L53.3',  'Systemic Lupus Erythematosus (SLE)', 'الذئبة الحمراء', 'Other chronic figurate erythema', true, false, 'The GlobeMed list uses L53.3 for SLE; in ICD-10 SLE is M32.9 (L53.3 is chronic figurate erythema).', 'list'),
 ('L40.9',  'Psoriasis', 'الصدفية', 'Psoriasis, unspecified', true, false, null, 'list'),
 ('M45.09', 'Ankylosing Spondylitis', 'التهاب الفقار اللاصق', 'Ankylosing spondylitis, site unspecified', true, false, null, 'list'),
 ('M13.90', 'Osteo-arthritis', 'التهاب وخشونة المفاصل', 'Arthritis, unspecified, multiple sites', true, false, 'Osteoarthritis itself is M15–M19 in ICD-10 (e.g. M17.9 knee).', 'list'),
 ('J31.0',  'Chronic Allergic Rhinitis, Unspecified', 'التهاب الأنف المزمن (حساسية الأنف)', 'Chronic rhinitis', true, false, 'Allergic rhinitis is J30.4 in ICD-10.', 'list'),
 ('N39.4',  'Urinary Incontinence', 'التبول اللاإرادي', 'Other specified urinary incontinence', true, false, null, 'list'),
 ('L58.1',  'Chronic Dermatitis', 'حساسية جلدية مزمنة', 'Chronic radiodermatitis', true, false, 'The GlobeMed list uses L58.1 for chronic dermatitis; in ICD-10 L58.1 is chronic radiodermatitis (dermatitis, unspecified is L30.9).', 'list'),
 ('L41.1',  'Chronic Fungal Infection', 'التهابات فطرية مزمنة', 'Pityriasis lichenoides chronica', true, false, 'The GlobeMed list uses L41.1 for chronic fungal infection; in ICD-10 L41.1 is pityriasis lichenoides chronica (skin fungal infections are B35–B36).', 'list'),
 ('D63.8',  'Chronic Anaemia', 'أنيميا مزمنة', 'Anaemia in other chronic diseases classified elsewhere', true, false, null, 'list'),
 ('G43.9',  'Migraine', 'الصداع النصفي', 'Migraine, unspecified', true, false, null, 'list'),
 ('K72.1',  'Hepatic Failure', 'فشل كبدي', 'Chronic hepatic failure', true, true, null, 'list')
on conflict (code) do update set list_name = excluded.list_name, ar = excluded.ar, chronic = excluded.chronic, critical = excluded.critical, note = excluded.note, src = 'list', updated_at = now();

-- common codes that are NOT on the GlobeMed list (the claim files and the PSP working sheet use them): Arabic name + ICD-10 name
insert into public.icd_ref (code, ar, who, note, src) values
 ('G35',   'التصلب المتعدد', 'Multiple sclerosis', 'Multiple Sclerosis in ICD-10. The GlobeMed chronic list writes it as G58.7.', 'who'),
 ('E11.9', 'السكري من النوع الثاني', 'Non-insulin-dependent diabetes mellitus without complications', 'The GlobeMed chronic list writes diabetes as E14.9.', 'who'),
 ('E10.9', 'السكري من النوع الأول', 'Insulin-dependent diabetes mellitus without complications', 'The GlobeMed chronic list writes diabetes as E14.9.', 'who'),
 ('M32.9', 'الذئبة الحمراء', 'Systemic lupus erythematosus, unspecified', 'SLE in ICD-10. The GlobeMed chronic list writes it as L53.3.', 'who'),
 ('K76.0', 'دهون على الكبد', 'Fatty (change of) liver, not elsewhere classified', 'Fatty liver in ICD-10. The GlobeMed chronic list writes it as K76.1.', 'who'),
 ('N20.9', 'حصوات مجرى البول', 'Urinary calculus, unspecified', 'Urinary stones in ICD-10. The GlobeMed chronic list writes them as N30.2.', 'who'),
 ('N18.9', 'الفشل الكلوي المزمن', 'Chronic renal failure, unspecified', 'On the GlobeMed chronic list as N18 (critical).', 'who'),
 ('E55.9', 'نقص فيتامين د', 'Vitamin D deficiency, unspecified', null, 'who'),
 ('E78.2', 'ارتفاع الدهون المختلط', 'Mixed hyperlipidaemia', null, 'who'),
 ('M17.9', 'خشونة الركبة', 'Gonarthrosis, unspecified', null, 'who'),
 ('K21.9', 'ارتجاع المريء', 'Gastro-oesophageal reflux disease without oesophagitis', null, 'who'),
 ('D50.9', 'أنيميا نقص الحديد', 'Iron deficiency anaemia, unspecified', null, 'who'),
 ('I64',   'سكتة دماغية', 'Stroke, not specified as haemorrhage or infarction', null, 'who'),
 ('I48',   'الرجفان الأذيني', 'Atrial fibrillation and flutter', null, 'who'),
 ('I50.9', 'فشل عضلة القلب', 'Heart failure, unspecified', null, 'who'),
 ('J44.9', 'الانسداد الرئوي المزمن', 'Chronic obstructive pulmonary disease, unspecified', null, 'who'),
 ('G20',   'الشلل الرعاش (باركنسون)', 'Parkinson''s disease', null, 'who'),
 ('C50.9', 'سرطان الثدي', 'Malignant neoplasm of breast, unspecified', null, 'who'),
 ('C61',   'سرطان البروستاتا', 'Malignant neoplasm of prostate', null, 'who'),
 ('C73',   'سرطان الغدة الدرقية', 'Malignant neoplasm of thyroid gland', null, 'who'),
 ('C91.1', 'سرطان الدم الليمفاوي المزمن', 'Chronic lymphocytic leukaemia', null, 'who'),
 ('C92.1', 'سرطان الدم النخاعي المزمن', 'Chronic myeloid leukaemia', null, 'who'),
 ('C93.1', 'سرطان الدم النخاعي الأحادي المزمن', 'Chronic myelomonocytic leukaemia', null, 'who'),
 ('K50.9', 'مرض كرون', 'Crohn''s disease, unspecified', null, 'who'),
 ('L50.9', 'الأرتيكاريا (الحساسية الجلدية)', 'Urticaria, unspecified', null, 'who'),
 ('M05.99','روماتويد مفصلي (إيجابي المصل)', 'Seropositive rheumatoid arthritis, unspecified, site unspecified', null, 'who'),
 ('M06.09','روماتويد مفصلي (سلبي المصل)', 'Seronegative rheumatoid arthritis, site unspecified', null, 'who'),
 ('M46.1', 'التهاب المفصل العجزي الحرقفي', 'Sacroiliitis, not elsewhere classified', null, 'who'),
 ('M35.2', 'مرض بهجت', 'Behçet''s disease', null, 'who'),
 ('G70.0', 'الوهن العضلي الوبيل', 'Myasthenia gravis', null, 'who'),
 ('H04.1', 'جفاف العين', 'Other disorders of lacrimal gland', 'Dry eye syndrome in ICD-10. The GlobeMed chronic list writes dry eye as H10.4.', 'who'),
 ('J30.4', 'حساسية الأنف', 'Allergic rhinitis, unspecified', null, 'who'),
 ('L30.9', 'التهاب جلدي', 'Dermatitis, unspecified', null, 'who'),
 ('I82.9', 'تجلط وريدي', 'Embolism and thrombosis of unspecified vein', null, 'who'),
 ('I83.9', 'دوالي الساقين', 'Varicose veins of lower extremities without ulcer or inflammation', null, 'who')
on conflict (code) do nothing;

-- the ICD-10 names the claim files carry for every code the members have (most common wording per code), and how many members
with d as (select upper(trim(e->>'code')) code, nullif(trim(e->>'desc'), '') descr
           from public.member_meds m, jsonb_array_elements(case when jsonb_typeof(m.diseases) = 'array' then m.diseases else '[]'::jsonb end) e),
     w as (select code, descr, count(*) n from d where descr is not null and code ~ '^[A-Z][0-9]{2}(\.[0-9]{1,2})?$' group by code, descr)
insert into public.icd_ref (code, who, src)
select code, (array_agg(descr order by n desc))[1], 'claims' from w group by code
on conflict (code) do update set who = coalesce(public.icd_ref.who, excluded.who), updated_at = now();
with mm as (select upper(trim(e->>'code')) code, count(distinct m.member) members
            from public.member_meds m, jsonb_array_elements(case when jsonb_typeof(m.diseases) = 'array' then m.diseases else '[]'::jsonb end) e group by 1)
update public.icd_ref r set members = mm.members from mm where mm.code = r.code;

-- ---------------------------------------------------------------- WhatsApp send queue (linked device on the Chronic PC)
create table if not exists public.wa_outbox (
  id             bigserial primary key,
  created_at     timestamptz not null default now(),
  created_by     uuid,
  created_by_name text,
  kind           text not null check (kind in ('psp', 'test')),
  issue_id       bigint references public.psp_issue(id),
  chat_id        text not null,                  -- WhatsApp chat id of the group (…@g.us) or test number (…@c.us)
  chat_name      text,
  text           text not null check (length(text) between 1 and 4000),
  status         text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed', 'cancelled')),
  tries          int not null default 0,
  taken_at       timestamptz,
  sent_at        timestamptz,
  wa_msg_id      text,
  error          text
);
create index if not exists wa_outbox_status on public.wa_outbox (status, created_at);
create unique index if not exists wa_outbox_issue_open on public.wa_outbox (issue_id) where status in ('queued', 'sending');
alter table public.wa_outbox enable row level security;
create policy "members read wa_outbox" on public.wa_outbox for select using (public.is_member());
-- no insert / update / delete policy: only the server writes it (after its checks)
