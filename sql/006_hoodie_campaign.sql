-- Print Well Co. CRM — hoodie lead-form campaign row (006)
-- Run in Supabase SQL Editor (project rinnciixskplvracswar) AFTER a fresh
-- verified backup. Safe to re-run: idempotent, dedupes by campaign name.
--
-- Why: "Print Well — Local Staff Hoodies — Lead Form" (31 Dec 2026,
-- paused 1 Jan 2027) delivered 16 leads into crm_leads (form
-- 4274969532802667) for Rs 403.85 spend, but no crm_campaigns row was
-- ever created, so the Campaign Performance pivot and the Meta
-- ROAS/CPC/Performance graphs hid it behind old high-spend campaigns.
-- Cost per result = 403.85 / 16 = Rs 25.24 (computed in the UI).
-- Views/reach/clicks at pause were not recorded, so they are left
-- untouched (0 on first insert) rather than invented.
-- After this, api/meta-backfill.js keeps result synced on every hoodie
-- lead import (CSV / manual / 30s auto-sync), deduped the same way.

-- 1) Update the row if it already exists (exact name, case-insensitive,
--    or the shorter name without "— Lead Form"): raise spend/results to
--    the known floor only, never lower them, never touch views/clicks.
update public.crm_campaigns
set name = 'Print Well — Local Staff Hoodies — Lead Form',
    status = 'PAUSED',
    start_date = coalesce(start_date, '2026-12-31'),
    spent = greatest(coalesce(spent, 0), 403.85),
    result = greatest(
      coalesce(nullif(result::text, '')::numeric, 0), 16)::text
where lower(trim(name)) in (
  lower('Print Well — Local Staff Hoodies — Lead Form'),
  lower('Print Well — Local Staff Hoodies')
);

-- 2) Insert only when no such row exists (re-running inserts nothing).
insert into public.crm_campaigns
  (name, status, start_date, views, reach, clicks, spent, budget, result)
select 'Print Well — Local Staff Hoodies — Lead Form',
       'PAUSED', '2026-12-31', 0, 0, 0, 403.85, 300, '16'
where not exists (
  select 1 from public.crm_campaigns
  where lower(trim(name)) in (
    lower('Print Well — Local Staff Hoodies — Lead Form'),
    lower('Print Well — Local Staff Hoodies')
  )
);

-- Verify (expect exactly 1 row: PAUSED, 2026-12-31, spent 403.85,
-- result 16, cost per result 25.24):
-- select name, status, start_date, spent, result,
--        round(spent / nullif(result::numeric, 0), 2) as cost_per_result
-- from public.crm_campaigns
-- where lower(trim(name)) = lower('Print Well — Local Staff Hoodies — Lead Form');
