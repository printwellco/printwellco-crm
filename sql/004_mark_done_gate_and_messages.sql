-- Print Well Co. CRM — Mark Done gate + WhatsApp message ingestion (step 4)
-- Run in Supabase SQL Editor AFTER a fresh verified backup, together with
-- 001_security.sql and BEFORE deploying the code that needs these columns.
-- Safe to re-run: every statement is idempotent and additive.
-- Exact schema the gate/writer rely on (columns may already exist — the
-- "if not exists" guards make this a no-op for those):
--   crm_followups.phone       text        customer phone (gate identity)
--   crm_followups.created_at  timestamptz gate time bound (reply must be after)
--   crm_messages.wa_message_id text       WhatsApp message id (dedupe key)
--   crm_messages.direction    text        'inbound' | 'outbound'
--   crm_messages.created_at   timestamptz message time (gate compares this)
--   crm_chats.updated_at      timestamptz last activity
-- Existing assumed columns (from api/db.js allowlists): crm_followups
-- (name, note, agent, time, done), crm_chats (name, phone, agent, status,
-- last_message), crm_messages (chat_id, phone, sender, body, text, agent).
-- sender values written by api/webhook.js: 'customer' | 'kiara' | 'agent'
-- (legacy bot rows written before the Kiara rename carry sender='priya';
-- readers accept both, new writes use 'kiara' only).

-- 1) Follow-up identity + creation time for the Mark Done gate.
alter table public.crm_followups add column if not exists phone text;
alter table public.crm_followups
  add column if not exists created_at timestamptz not null default now();
-- Backfill phone from the legacy "Name (+91...)" label where possible.
update public.crm_followups
set phone = '+91' || right(regexp_replace(coalesce(name, ''), '\D', '', 'g'), 10)
where phone is null
  and length(regexp_replace(coalesce(name, ''), '\D', '', 'g')) >= 10;
-- Note: rows that existed before this migration get created_at = migration
-- time, so the agent must reply once after migration to unlock Mark Done
-- (admin override exists and is audit-logged). This is intentional:
-- historical replies must not unlock a follow-up.

-- 2) Message dedupe + direction + timestamp.
alter table public.crm_messages add column if not exists wa_message_id text;
alter table public.crm_messages add column if not exists direction text;
alter table public.crm_messages
  add column if not exists created_at timestamptz not null default now();
-- NON-partial unique index: PostgREST on_conflict=wa_message_id generates
-- ON CONFLICT (wa_message_id) with no predicate, which Postgres cannot infer
-- from a partial index (42P10) — every extended webhook insert would fail
-- into the no-dedupe core fallback. NULLs are distinct, so rows without a
-- WhatsApp id still coexist. Drop a previously created PARTIAL index of
-- this name first ("if not exists" would otherwise keep the broken one).
do $$
begin
  if exists (select 1 from pg_indexes
             where schemaname = 'public'
               and indexname = 'crm_messages_wa_message_id_key'
               and indexdef ilike '% where %') then
    drop index public.crm_messages_wa_message_id_key;
  end if;
end $$;
create unique index if not exists crm_messages_wa_message_id_key
  on public.crm_messages (wa_message_id);
create index if not exists crm_messages_gate_idx
  on public.crm_messages (agent, sender, created_at desc);

-- 3) Chat activity timestamp + phone lookup index (no unique constraint:
--    duplicate chats may already exist; the writer reuses the first match).
alter table public.crm_chats
  add column if not exists updated_at timestamptz not null default now();
create index if not exists crm_chats_phone_idx
  on public.crm_chats (phone);
create index if not exists crm_leads_phone_idx
  on public.crm_leads (phone);

-- RLS stays as locked by 001_security.sql (service-role writes only).
