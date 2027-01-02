-- Print Well Co. CRM — MyOperator / Heyo calls (step 9)
-- Run in Supabase SQL Editor AFTER a fresh verified backup, BEFORE the
-- MyOperator webhook is pointed at the CRM. Safe to re-run: idempotent.
-- Local builder batch only — this file was NOT run on the live DB.
--
-- Flow (api/_myoperator.js, routed /api/myoperator-webhook ->
-- /api/webhook?source=myoperator, no new Vercel function):
--   MyOperator Calling Webhooks (Incall / After Call / Disposition,
--   shared-secret header, provider retries) -> one row per call here.
--   Dedupe key is provider_call_id (UNIQUE): retries and the later
--   disposition/after-call events UPDATE the same row, never duplicate.
--   agent = CRM agent name (provider mapping or priority routing;
--   admin is never assigned). routing_order = CRM assignment order
--   computed by the CRM engine (department -> load/weight -> daily
--   cap); it is NOT ringing order. Actual ringing happens in
--   MyOperator/Heyo and the MyOperator hunt-group priority is the
--   source of truth for ringing — CRM priority weight must not be
--   copied into MyOperator as a ringing list.
--   MyOperator WhatsApp messages reuse crm_chats/crm_messages/crm_leads
--   (dedupe crm_messages.wa_message_id) — no new table for those.
-- No phone number is seeded here and no secret belongs in SQL.

create table if not exists public.crm_calls (
  id bigint generated always as identity primary key,
  provider text not null default 'myoperator',
  provider_call_id text not null,
  event_type text not null default '',
  -- incoming | outgoing | unknown
  direction text not null default 'unknown',
  customer_phone text not null default '',
  customer_name text not null default '',
  -- CRM agent name ('' = Unassigned claimable pool; admin never assigned).
  -- Column is named "agent" so the agent-scoping in api/db.js applies:
  -- agents see own + unassigned calls only; admin sees all.
  agent text not null default '',
  -- Provider-side identity as sent by MyOperator (mapping to a CRM agent
  -- via crm_users.rights.myoperator {extension,email,name}, or name/email).
  agent_name text not null default '',
  agent_email text not null default '',
  agent_extension text not null default '',
  -- First claim / actual handler locks the call; later webhooks and
  -- other agents cannot steal it. Admin can reassign anyone.
  agent_locked boolean not null default false,
  -- ringing | answered | completed | missed | busy | failed | unknown
  status text not null default 'unknown',
  disposition text not null default '',
  started_at timestamptz,
  ended_at timestamptz,
  duration_seconds integer not null default 0,
  -- https only (enforced in api/_myoperator.js before insert).
  recording_url text not null default '',
  routing_source text not null default 'MyOperator',
  routing_order jsonb not null default '[]'::jsonb,
  department text not null default 'General',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- NON-partial unique index: PostgREST on_conflict=provider_call_id
-- generates ON CONFLICT (provider_call_id) with no predicate, which
-- Postgres cannot infer from a partial index (see sql/001 note).
create unique index if not exists crm_calls_provider_call_id_key
  on public.crm_calls (provider_call_id);
create index if not exists crm_calls_phone_idx
  on public.crm_calls (customer_phone);
create index if not exists crm_calls_agent_idx
  on public.crm_calls (agent, started_at desc);
create index if not exists crm_calls_started_idx
  on public.crm_calls (started_at desc);
create index if not exists crm_calls_agent_email_idx
  on public.crm_calls (agent_email);
create index if not exists crm_calls_agent_extension_idx
  on public.crm_calls (agent_extension);

-- updated_at touch trigger: the webhook ingestion guard
-- (api/_myoperator.js) PATCHes guarded on the updated_at it read, so
-- EVERY update (claim, reassign, disposition, webhook) must move
-- updated_at. This trigger guarantees it even if a future writer
-- forgets to set it. Idempotent (create or replace + drop/create).
create or replace function public.crm_calls_touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.crm_calls_touch_updated_at() from public;
revoke all on function public.crm_calls_touch_updated_at() from anon;
revoke all on function public.crm_calls_touch_updated_at() from authenticated;
drop trigger if exists crm_calls_touch_updated_at on public.crm_calls;
create trigger crm_calls_touch_updated_at
  before update on public.crm_calls
  for each row execute function public.crm_calls_touch_updated_at();

-- RLS lock, same as 001_security.sql / 006_abandoned_cart.sql:
-- anon/authenticated get nothing; the only path in is the JWT-verified
-- /api layer with the service-role key (which bypasses RLS).
alter table public.crm_calls enable row level security;
alter table public.crm_calls force row level security;
revoke all on public.crm_calls from anon;
revoke all on public.crm_calls from authenticated;
grant all on public.crm_calls to service_role;

do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename = 'crm_calls'
      and (roles::text like '%anon%' or roles::text like '%public%')
  loop
    execute format('drop policy if exists %I on public.%I',
      p.policyname, p.tablename);
  end loop;
end $$;
