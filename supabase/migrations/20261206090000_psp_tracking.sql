-- 6 Dec 2026: PSP WhatsApp tracking (provider group → member), removal with a reason, approval PDF with the message.
-- Additive only: new nullable columns / wider checks; no row is changed or deleted.
--   psp_plan   status 'removed' (+ who / when / why) – a plan entered by mistake (a test, a duplicate …) leaves the register; the
--              row and every change stay in psp_audit, and it can be restored
--   psp_issue  the provider's answer chosen in the WhatsApp group (contacted / delivered / not reachable …), the automatic
--              follow-ups, the messages sent to the member and the member's rating; 'tracked' = false for history imported
--              from the working sheet (no follow-up is ever sent for those)
--   wa_outbox  'member' messages (to the plan's mobile – the admin decides whether only test numbers), the purpose of each message,
--              the approval PDF sent with it, polls (the provider's choices / the member's rating), automatic ones marked 'auto'

alter table public.psp_plan drop constraint if exists psp_plan_status_check;
alter table public.psp_plan add constraint psp_plan_status_check check (status in ('active', 'paused', 'stopped', 'ended', 'removed'));
alter table public.psp_plan add column if not exists removed_reason text;
alter table public.psp_plan add column if not exists removed_by     text;
alter table public.psp_plan add column if not exists removed_at     timestamptz;

alter table public.psp_issue add column if not exists tracked            boolean not null default true;
alter table public.psp_issue add column if not exists provider_status    text;
alter table public.psp_issue add column if not exists provider_status_at timestamptz;
alter table public.psp_issue add column if not exists provider_status_by text;
alter table public.psp_issue add column if not exists delivered_at       timestamptz;
alter table public.psp_issue add column if not exists followups          int not null default 0;
alter table public.psp_issue add column if not exists last_followup_at   timestamptz;
alter table public.psp_issue add column if not exists member_msgs        jsonb not null default '{}'::jsonb;   -- { approval | contacted | delivered: sent at }
alter table public.psp_issue add column if not exists feedback           text;
alter table public.psp_issue add column if not exists feedback_score     int;
alter table public.psp_issue add column if not exists feedback_at        timestamptz;
alter table public.psp_issue add column if not exists cancelled_by       text;
alter table public.psp_issue add column if not exists cancelled_at       timestamptz;
alter table public.psp_issue drop constraint if exists psp_issue_provider_status_check;
alter table public.psp_issue add constraint psp_issue_provider_status_check
  check (provider_status is null or provider_status in ('contacted', 'delivered', 'no_answer', 'postponed', 'unavailable', 'refused'));
alter table public.psp_issue drop constraint if exists psp_issue_feedback_score_check;
alter table public.psp_issue add constraint psp_issue_feedback_score_check check (feedback_score is null or feedback_score between 1 and 5);

alter table public.wa_outbox drop constraint if exists wa_outbox_kind_check;
alter table public.wa_outbox add constraint wa_outbox_kind_check check (kind in ('psp', 'test', 'member'));
alter table public.wa_outbox add column if not exists purpose    text not null default 'approval';
alter table public.wa_outbox add column if not exists media_path text;
alter table public.wa_outbox add column if not exists media_name text;
alter table public.wa_outbox add column if not exists poll       jsonb;              -- { q, options[] } – sent as a WhatsApp poll
alter table public.wa_outbox add column if not exists auto       boolean not null default false;
drop index if exists public.wa_outbox_issue_open;
create unique index if not exists wa_outbox_issue_open on public.wa_outbox (issue_id, purpose) where status in ('queued', 'sending');
create index if not exists wa_outbox_msg on public.wa_outbox (wa_msg_id) where wa_msg_id is not null;
create index if not exists psp_issue_track on public.psp_issue (status, tracked, provider_status) where status = 'issued';
