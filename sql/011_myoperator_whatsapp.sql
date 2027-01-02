-- Print Well Co. CRM — MyOperator WhatsApp chat source (sql/011)
-- Run in Supabase SQL Editor for project rinnciixskplvracswar AFTER a
-- verified backup. Code is tolerant before this runs: source fields are
-- stripped and agent replies keep the Meta route.
-- source='myoperator' marks shared-inbox chats whose replies must go
-- through the MyOperator WhatsApp API (never Meta coexistence sending
-- on the same number). provider_conversation_id links mark-read/assign.
alter table public.crm_chats
  add column if not exists source text,
  add column if not exists provider_conversation_id text;
create index if not exists crm_chats_source_idx
  on public.crm_chats (source);
-- RLS stays as locked by 001_security.sql (service-role writes only).
