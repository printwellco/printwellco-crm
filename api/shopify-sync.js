// Shopify orders -> CRM sync endpoint (machine-to-machine, no user session).
// The hourly sync job used to read/write crm_orders through the old
// unauthenticated /api/db; since the security deploy /api/db requires a
// signed-in session, so the sync broke with 401. This endpoint restores it
// safely: it is authenticated with the same CRON_SECRET the reminders
// endpoint already uses (Authorization: Bearer <CRON_SECRET> or
// x-cron-secret header), fails closed when the secret is unset, and can
// touch ONLY crm_orders:
//  - GET  -> existing order numbers only (no customer data), for dedupe.
//  - POST -> { orders: [...] } insert-only, field-allowlisted, deduped by
//    exact order_no server-side (re-runs insert nothing), max 50/request,
//    every insert audit-logged. No update, no delete, no other table.
import crypto from 'node:crypto';
import { sb, dbConfig, audit, rateLimited, tooMany } from './_lib.js';

const FIELDS = ['order_no', 'customer', 'email', 'phone', 'address',
  'items', 'total', 'payment', 'fulfilment', 'order_date'];
const MAX_ORDERS = 50;
const MAX_LEN = 2000;

function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function authorized(req) {
  const expected = process.env.CRON_SECRET || '';
  if (expected.length < 16) return false; // fail closed: unset/short secret
  const bearer = String((req.headers && req.headers.authorization) || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  return secretMatches(token, expected) ||
    secretMatches(req.headers && req.headers['x-cron-secret'], expected);
}

function cleanOrder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const f of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, f)) continue;
    const v = raw[f];
    if (v === null || v === undefined) continue;
    if (f === 'total') {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return null;
      out.total = n;
    } else if (typeof v === 'string' || typeof v === 'number') {
      out[f] = String(v).slice(0, MAX_LEN);
    } else {
      return null; // objects/arrays never reach the database
    }
  }
  if (!out.order_no || !String(out.order_no).trim()) return null;
  out.order_no = String(out.order_no).trim().slice(0, 64);
  return out;
}

// PostgREST caps a response at ~1000 rows; page through so the dedupe set
// never silently truncates to the oldest orders as the table grows.
async function allOrderNos() {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const r = await sb('crm_orders?select=order_no&order=id.asc&limit=1000&offset=' + offset);
    if (!r.ok || !Array.isArray(r.body)) return null;
    out.push(...r.body.map(o => String(o.order_no)));
    if (r.body.length < 1000) return out;
  }
}

export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' });
  if (rateLimited(req, 'shopify-sync', 120, 60 * 1000)) return tooMany(res);

  try {
    if (req.method === 'GET') {
      const nos = await allOrderNos();
      if (!nos) return res.status(502).json({ error: 'database query failed' });
      return res.status(200).json({
        orders: nos.map(order_no => ({ order_no })),
        count: nos.length,
      });
    }

    if (req.method === 'POST') {
      const list = req.body && Array.isArray(req.body.orders) ? req.body.orders : null;
      if (!list) return res.status(400).json({ error: 'orders array is required.' });
      if (list.length > MAX_ORDERS) {
        return res.status(400).json({ error: 'Too many orders in one request (max ' + MAX_ORDERS + ').' });
      }
      const cleaned = [];
      for (const raw of list) {
        const o = cleanOrder(raw);
        if (!o) return res.status(400).json({ error: 'Invalid order in request.' });
        cleaned.push(o);
      }
      const nos = await allOrderNos();
      if (!nos) return res.status(502).json({ error: 'database query failed' });
      const existing = new Set(nos);
      const seen = new Set();
      const fresh = [];
      let skipped = 0;
      for (const o of cleaned) {
        if (existing.has(o.order_no) || seen.has(o.order_no)) { skipped++; continue; }
        seen.add(o.order_no);
        fresh.push(o);
      }
      let inserted = 0;
      for (const o of fresh) {
        const r = await sb('crm_orders', { method: 'POST', body: JSON.stringify(o) });
        if (!r.ok) return res.status(502).json({ error: 'database insert failed', inserted, skipped });
        inserted++;
        await audit(req, { email: 'shopify-sync', role: 'System' }, 'create', 'crm_orders',
          Array.isArray(r.body) && r.body[0] && r.body[0].id,
          { fields: Object.keys(o), source: 'shopify-sync' });
      }
      return res.status(200).json({ inserted, skipped, total: existing.size + inserted });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
