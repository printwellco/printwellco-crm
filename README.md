# Print Well Co CRM - WhatsApp shared inbox
 Bot v3.
 Bot v4.
 Bot v5.
 Bot v6.
 Bot v7.
 Bot v8.
 
Token update redeploy.

Supabase env redeploy.

## Reports / Excel export

- Route: `POST/GET /api/reports` (vercel.json rewrite to
  `/api/audit?reports=1`, handler `api/_reports.js` — no new Vercel function,
  Hobby 12-function cap unchanged).
- Admin downloads any report (leads, orders, campaigns, follow-ups, agent
  performance, chats summary, messages, team users) as a real `.xlsx` for
  today / 7 days / 30 days / 6 months / 1 year / custom / all time (IST).
- Agents request only their own leads export with a reason; admin
  approves/rejects in Reports; approved download is one-time, scoped to the
  approved range, and expires 24 hours after approval.
- Storage: `crm_export_requests` (`sql/005_reports_export.sql`, RLS locked).
  The feature also works before that SQL is run via verified
  `crm_audit_log` fallback events; running SQL 005 is still recommended for
  atomic one-time claims. Every request/approve/reject/download/denied
  attempt is audit-logged.
- Deploy: run `sql/005_reports_export.sql` in Supabase (after a verified
  backup; optional but recommended), then deploy as usual. No new env vars,
  no new dependencies.
