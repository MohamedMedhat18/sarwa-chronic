-- Chronic Delivery, phase 2c (13 Dec 2026): pharmacy portal passwords go out by WhatsApp automatically (the user approved:
-- "Yes, automate it"), from the same team number (the linked device on the Chronic PC), through the same queue (wa_outbox).
--   wa_outbox kind 'pharmacy', purpose 'portal_password': the queued text never holds the password (it shows •••• in its
--   place); the server makes the temporary password only when the Chronic PC takes the job and hands it over once.
--   dlv_portal_login temp_*: that temporary password is kept as a hash next to the current password, valid for 60 minutes, so
--   a "forgot password" from someone else never locks the pharmacy out; signing in with it makes it the password and asks the
--   pharmacy to choose its own.
-- Switch: Admin › Pharmacy portal › "Send passwords by WhatsApp" (settings dlvPortal.waSend) and Admin › WhatsApp & SMS (on).
-- Additive only: nothing existing changes.
alter table public.wa_outbox drop constraint if exists wa_outbox_kind_check;
alter table public.wa_outbox add constraint wa_outbox_kind_check check (kind in ('psp', 'test', 'member', 'ticket', 'pharmacy'));

alter table public.dlv_portal_login add column if not exists temp_hash  text;
alter table public.dlv_portal_login add column if not exists temp_salt  text;
alter table public.dlv_portal_login add column if not exists temp_iter  int;
alter table public.dlv_portal_login add column if not exists temp_until timestamptz;
alter table public.dlv_portal_login add column if not exists temp_by    text;       -- who asked: a team member, or the pharmacy itself
