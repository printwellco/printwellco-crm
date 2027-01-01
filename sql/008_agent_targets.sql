-- 008_agent_targets.sql — additive + idempotent.
-- Run in Supabase SQL editor before/with the batch deploy.
-- Agent targets are admin-set per agent (Business Generated rupees
-- and/or matured-lead count for the selected report period).
-- Code is tolerant before this runs: the canonical value is stored in
-- crm_users.rights.target and mirrored to these columns when present
-- (writes retry without the columns pre-008).
alter table public.crm_users
  add column if not exists target_amount numeric not null default 0;
alter table public.crm_users
  add column if not exists target_matured_count integer not null default 0;
