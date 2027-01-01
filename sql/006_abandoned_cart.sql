-- Print Well Co. CRM — Abandoned Cart recovery (step 6)
-- Run in Supabase SQL Editor (idempotent). Code degrades gracefully until this runs: tab visible, no sends.
-- Run in Supabase SQL Editor AFTER a fresh verified backup, together with
-- 001_security.sql + 004_mark_done_gate_and_messages.sql and BEFORE
-- deploying the code that needs these tables.
-- Safe to re-run: every statement is idempotent and additive.
--
-- Flow (api/_abandoned-cart.js, routed via /api/reminders?cart=1):
--   Shopify abandoned checkout (Flow tag signal + sync caller POSTs the
--   checkout to /api/abandoned-cart?action=ingest with CRON_SECRET)
--   -> abandon + 30 min: Priya WhatsApp message with the item, ONLY under
--      the opt-in / 24-hour-window / approved-template rules in code
--   -> abandon + 35 min: round-robin agent assignment + alert + follow-up
--   -> order placed: cancelled/converted, nothing further is sent
-- Dedupe key is checkout_id (UNIQUE): one 30-minute message and one
-- 35-minute assignment per checkout, enforced by atomic claim updates.
--
-- Config lives in crm_settings key 'abandoned_cart' and is seeded
-- DISABLED with empty template/offer placeholders. Tarun sets the real
-- template name, message text and offers, then flips enabled/test_mode.
-- No offer or discount value is hard-coded anywhere in code or SQL.

-- 1) One row per abandoned Shopify checkout.
create table if not exists public.crm_abandoned_carts (
  id bigint generated always as identity primary key,
  checkout_id text not null,
  customer_name text not null default '',
  phone text not null default '',
  email text not null default '',
  items jsonb not null default '[]'::jsonb,
  item_summary text not null default '',
  cart_value numeric not null default 0,
  currency text not null default 'INR',
  checkout_url text not null default '',
  abandoned_at timestamptz not null,
  -- pending | message_sent | assigned | converted | cancelled | expired
  status text not null default 'pending',
  -- Explicit WhatsApp marketing opt-in captured at checkout. Default
  -- false: no opt-in + no 24h window = no message, template included.
  whatsapp_opt_in boolean not null default false,
  last_customer_message_at timestamptz,
  -- pending | claimed | sent | failed | skipped_no_optin |
  -- skipped_no_template | skipped_no_message_config | skipped_test_mode |
  -- skipped_optout | skipped_late | cancelled
  message_status text not null default 'pending',
  message_claimed_at timestamptz,
  message_sent_at timestamptz,
  message_wa_id text,
  -- Column is named "agent" (not assigned_agent) so the existing
  -- agent-scoping in api/db.js applies unchanged: agents see and edit
  -- only carts assigned to them; admin sees all.
  agent text,
  assigned_at timestamptz,
  agent_alert_status text not null default 'pending',
  lead_id bigint,
  followup_id bigint,
  -- pending | assigned | contacted | done | cancelled | failed | no_agent
  followup_status text not null default 'pending',
  agent_note text not null default '',
  -- disabled | pending | claimed | sent | failed | skipped_no_optin |
  -- skipped_no_template | skipped_test_mode | skipped_optout
  offer_status text not null default 'disabled',
  offer_id text,
  offer_sent_at timestamptz,
  converted_order_no text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- NON-partial unique index: PostgREST on_conflict=checkout_id generates
-- ON CONFLICT (checkout_id) with no predicate (see sql/001 note).
create unique index if not exists crm_abandoned_carts_checkout_id_key
  on public.crm_abandoned_carts (checkout_id);
-- Due-action scans in the every-minute tick.
create index if not exists crm_abandoned_carts_due_idx
  on public.crm_abandoned_carts (status, abandoned_at);
create index if not exists crm_abandoned_carts_agent_idx
  on public.crm_abandoned_carts (agent, abandoned_at desc);
create index if not exists crm_abandoned_carts_phone_idx
  on public.crm_abandoned_carts (phone);

-- 2) Server-side settings (admin-only through api/db.js allowlist).
--    Holds the abandoned_cart config: template name/language, free-form
--    message text, test-mode phone list and Priya offer definitions.
create table if not exists public.crm_settings (
  id bigint generated always as identity primary key,
  key text not null unique,
  value jsonb not null default '{}'::jsonb,
  updated_by text,
  updated_at timestamptz not null default now()
);

-- Seed the feature DISABLED with empty placeholders. Tarun fills these
-- in (template approved in Meta first, offers decided by him), tests on
-- test_phones with the shared/test number, and only then enables.
-- Placeholders in freeform_message / offer text: {name} {item} {value}
-- {checkout_url}. template_param_fields = body parameter order of the
-- approved template; adjust to match the approved template exactly.
insert into public.crm_settings (key, value)
values (
  'abandoned_cart',
  '{
    "enabled": false,
    "test_mode": true,
    "test_phones": [],
    "template_name": "",
    "template_language": "en",
    "template_param_fields": ["name", "item", "value", "checkout_url"],
    "freeform_message": "",
    "offers_enabled": false,
    "offer_template_name": "",
    "offers": []
  }'::jsonb
)
on conflict (key) do nothing;

-- 3) RLS lock, same as 001_security.sql: anon/authenticated get nothing;
--    the only path in is the JWT-verified /api layer (service-role key).
do $$
declare t text;
begin
  foreach t in array array['crm_abandoned_carts', 'crm_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke all on public.%I from authenticated', t);
  end loop;
end $$;

do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('crm_abandoned_carts', 'crm_settings')
      and (roles::text like '%anon%' or roles::text like '%public%')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;
