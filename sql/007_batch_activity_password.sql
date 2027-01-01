-- 007_batch_activity_password.sql — additive + idempotent.
-- Run in Supabase SQL editor before/with the batch deploy.
-- Code is tolerant if this has not run yet (must_change_password /
-- done_at writes retry without the column), but first-login password
-- change and follow-up completion times only persist after this runs.
alter table public.crm_users
  add column if not exists must_change_password boolean not null default false;
alter table public.crm_followups
  add column if not exists done_at timestamptz;
-- Existing agents keep their current password (default false above);
-- only newly created / admin-reset logins are forced to change.
create index if not exists crm_followups_done_at_idx
  on public.crm_followups (done_at);
create index if not exists crm_messages_phone_created_idx
  on public.crm_messages (phone, created_at);
create index if not exists crm_audit_log_created_idx
  on public.crm_audit_log (created_at);
