-- Print Well Co. CRM — Reports / Excel export approval storage (step 5)
-- Run in Supabase SQL Editor AFTER a fresh verified backup.
-- Safe to re-run: every statement is idempotent and additive.
--
-- The Reports feature (api/_reports.js) works WITHOUT this migration by
-- storing agent export requests/decisions/download claims as verified
-- crm_audit_log events. Running this SQL is still recommended: it gives
-- atomic one-time download claims (conditional UPDATE) and indexed queries.
-- Requests created via the audit fallback stay visible after this runs
-- (the API merges both sources; table rows win on id).
--
-- Rules enforced by the API on top of this table:
--   * Agents request ONLY their own leads export, with a reason.
--   * Admin approves/rejects; approval expires 24h after approval.
--   * Download is one-time and scoped to the approved date range.
--   * Every request/approve/reject/download/denied attempt is audit-logged.

create table if not exists public.crm_export_requests (
  id uuid primary key default gen_random_uuid(),
  -- crm_users.id type is not assumed; uid is stored as text, no FK.
  agent_uid text,
  agent_email text not null,
  agent_name text,
  report_type text not null default 'leads'
    check (report_type = 'leads'),
  range_preset text not null
    check (range_preset in ('today','7d','30d','6m','1y','custom','all')),
  range_from date,
  range_to date,
  reason text not null check (char_length(reason) between 5 and 500),
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','downloaded')),
  decided_by_email text,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  expires_at timestamptz,
  downloaded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((range_from is null and range_to is null) or range_from <= range_to)
);

create index if not exists crm_export_requests_status_created_idx
  on public.crm_export_requests (status, created_at desc);
create index if not exists crm_export_requests_agent_idx
  on public.crm_export_requests (agent_email, created_at desc);

-- Row Level Security lock, same as sql/001_security.sql: browser/anon key
-- gets nothing. The CRM server uses the service-role key (bypasses RLS)
-- from Vercel env, behind the JWT-verified /api/reports layer.
alter table public.crm_export_requests enable row level security;
alter table public.crm_export_requests force row level security;
revoke all on public.crm_export_requests from anon;
revoke all on public.crm_export_requests from authenticated;
grant all on public.crm_export_requests to service_role;

-- Drop any old permissive anon/public policies if they exist.
do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename = 'crm_export_requests'
      and (roles::text like '%anon%' or roles::text like '%public%')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- The audit-fallback fold filters crm_audit_log by action on every Reports
-- load; index it (guarded: no-op if sql/001 has not created the log yet).
do $$
begin
  if to_regclass('public.crm_audit_log') is not null then
    execute 'create index if not exists crm_audit_log_action_id_idx '
      || 'on public.crm_audit_log (action, id)';
  end if;
end $$;
