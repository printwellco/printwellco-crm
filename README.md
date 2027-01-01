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

## Real-time sync (2 Jan 2027)

- CRM screen: signed-in visible tab polls `GET /api/db?sync=probe`
  every ~5 seconds (tiny per-table signature, no customer data;
  agent-scoped, orders/campaigns admin-only). Full refresh runs only
  when a signature changes, so new leads/orders/chats/follow-ups show
  within ~5 seconds. Hidden tab pauses; errors/429 back off to 60s.
- Meta leads: leadgen webhook is primary (signature-verified, dedupe
  by `source_lead_id`, auto-assign). Fallback: 30-second auto-sync
  pulls the hoodie form from Graph (server throttle 25s, rate-limited)
  — Graph is deliberately NOT called every 5 seconds.
- Shopify orders: webhook receiver `POST /api/shopify-webhook`
  (rewrite to the raw-body leadgen function, no new Vercel function;
  HMAC-SHA256 verified, fail-closed, dedupe by canonical `order_no`).
  One-time registration: Shopify admin -> Settings -> Notifications
  -> Webhooks -> Create webhook for Order creation / Order updated /
  Order payment, JSON, URL
  `https://printwellco-crm.vercel.app/api/shopify-webhook`; copy the
  signing secret Shopify shows into Vercel env
  `SHOPIFY_WEBHOOK_SECRET` (Production) and redeploy. Until then the
  receiver returns 503 and orders arrive via the `/api/shopify-sync`
  caller (CRON_SECRET) — that caller must point at
  `/api/shopify-sync`, not the old `/api/db` (401 since security fix).
