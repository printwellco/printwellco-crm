-- Print Well Co. CRM — MyOperator Calling API polling (step 10)
-- Run in Supabase SQL Editor AFTER a fresh verified backup, together
-- with the polling code deploy. Safe to re-run: idempotent.
-- Local builder batch only — this file was NOT run on the live DB.
--
-- Why: MyOperator Calling Webhooks are greyed out until support
-- enables them, so api/_myoperator-poll.js pulls call history from
-- POST https://developers.myoperator.co/search (server-only env
-- MYOPERATOR_API_TOKEN) into the SAME public.crm_calls table from
-- sql/009. Dedupe/merge/scope rules are unchanged
-- (provider_call_id UNIQUE, first-claim lock, claimable pool, admin
-- never assigned). Poll state (last attempt/success/backoff) lives in
-- the existing public.crm_settings key 'myoperator_poll' — no new
-- table, and no token/secret is ever stored in the DB.
--
-- recording_filename: the provider file name from the search API.
-- recording_url holds only a TEMPORARY https link fetched from
-- GET /recordings/link; when it expires the CRM refreshes it on
-- demand from this filename (authenticated + agent-scope checked).
-- Until this file is run, the code probes for the column and strips
-- the field, so webhook/polling ingestion keeps working either way.

alter table public.crm_calls
  add column if not exists recording_filename text not null default '';

-- RLS/grants for crm_calls are already locked down by sql/009
-- (service-role only); a new column inherits that. Nothing else to do.
