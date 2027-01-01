-- Print Well Co. CRM — security migration step 1 (Supabase project rinnciixskplvracswar)
-- Run in Supabase SQL Editor AFTER a fresh verified backup.
-- Safe to re-run: every statement is idempotent. Drops are in 002/003.

-- 1) Auth columns: scrypt hash (legacy window), reset token, Supabase Auth link.
alter table public.crm_users add column if not exists pass_hash text;
alter table public.crm_users add column if not exists reset_token_hash text;
alter table public.crm_users add column if not exists reset_expires_at timestamptz;
alter table public.crm_users add column if not exists auth_user_id uuid;
create unique index if not exists crm_users_auth_user_id_key
  on public.crm_users (auth_user_id) where auth_user_id is not null;

-- 2) Meta lead dedupe key + server-set creator marker (echo-credit rule:
--    only Meta/admin-created leads may credit an agent; see api/webhook.js).
--    created_by is written server-side only ('meta' | 'admin' | 'agent'),
--    never accepted from the browser.
alter table public.crm_leads add column if not exists source_lead_id text;
alter table public.crm_leads add column if not exists created_by text;
-- NON-partial unique index: PostgREST on_conflict=source_lead_id generates
-- ON CONFLICT (source_lead_id) with no predicate, which Postgres cannot
-- infer from a partial index (42P10) — Meta lead import would fail.
-- NULLs are distinct in a unique index, so manual leads (null) still coexist.
-- Drop a previously created PARTIAL index of this name first, otherwise
-- "create index if not exists" would silently keep the broken one.
do $$
begin
  if exists (select 1 from pg_indexes
             where schemaname = 'public'
               and indexname = 'crm_leads_source_lead_id_key'
               and indexdef ilike '% where %') then
    drop index public.crm_leads_source_lead_id_key;
  end if;
end $$;
create unique index if not exists crm_leads_source_lead_id_key
  on public.crm_leads (source_lead_id);

-- 3) Audit log (admin reads via /api/audit; service-role writes only).
create table if not exists public.crm_audit_log (
  id bigint generated always as identity primary key,
  actor_email text,
  actor_role text,
  action text not null,
  table_name text,
  record_id text,
  detail jsonb not null default '{}'::jsonb,
  ip text,
  created_at timestamptz not null default now()
);
create index if not exists crm_audit_log_created_idx
  on public.crm_audit_log (created_at desc);

-- 4) Row Level Security lock: browser/anon key gets nothing on any CRM table.
--    The CRM server uses the service-role key (bypasses RLS) from Vercel env.
--    No anon/authenticated policies are created on purpose: the only path in
--    is the JWT-verified /api/* layer with agent row-scoping.
do $$
declare t text;
begin
  foreach t in array array[
    'crm_users','crm_leads','crm_followups','crm_orders',
    'crm_campaigns','crm_chats','crm_messages','crm_audit_log'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke all on public.%I from authenticated', t);
  end loop;
end $$;

-- Drop any old permissive anon/public policies if they exist.
do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('crm_users','crm_leads','crm_followups','crm_orders',
                        'crm_campaigns','crm_chats','crm_messages','crm_audit_log')
      and (roles::text like '%anon%' or roles::text like '%public%')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;
