-- 5 Dec 2026 (3): the GlobeMed item code (Medicine CODE, med_catalog.med_code) of a PSP plan's medicine – filled by the app when the
-- medicine is picked from the GlobeMed list. Additive only (one nullable column); the existing audit trigger records changes to it.
alter table public.psp_plan add column if not exists item_code text;
