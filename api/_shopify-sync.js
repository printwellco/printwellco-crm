// Shopify orders -> CRM sync handler (machine-to-machine, no user session).
// Underscore file = NOT a Vercel function (Hobby caps deployments at 12
// functions and the CRM already uses all 12). Routed as /api/shopify-sync
// via a vercel.json rewrite to /api/reminders?sync=shopify, which
// dispatches here. Adding it as its own api/*.js file broke the deploy
// (exceeded_serverless_functions_per_deployment, 2 Jan 2027).
// The hourly sync job used to read/write crm_orders through the old
// unauthenticated /api/db; since the security deploy /api/db requires a
// signed-in session, so the sync broke with 401. This endpoint restores it
// safely: it is authenticated with the same CRON_SECRET the reminders
// endpoint already uses (Authorization: Bearer <CRON_SECRET> or
// x-cron-secret header), fails closed when the secret is unset, and can
// touch ONLY crm_orders:
//  - GET  -> existing order numbers only (no customer data), for dedupe.
//  - POST -> { orders: [...] } upsert by exact order_no (new orders insert,
//    existing orders update payment/fulfilment/total so the CRM never shows
//    stale order status), field-allowlisted, max 50/request, every write
//    audit-logged. No delete, no other table. Hourly caller: external
//    scheduler POSTs Shopify orders with the CRON_SECRET header (see report).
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

// Canonical Shopify order number. The old hourly caller stored rows as
// '#SE1029-0', '#SE1028-1', ... (order name + batch index). Exact-match
// dedupe against plain '#SE1029' would then INSERT a duplicate of every
// order. Strip a trailing -<index> from a Shopify-style order name so the
// caller, the stored row and Shopify itself all agree on one order_no.
export function canonicalOrderNo(v) {
  const str = String(v || '').trim();
  const m = str.match(/^(#[A-Za-z]+\d+)-\d+$/);
  return m ? m[1] : str;
}
function nameFrom(v) {
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object') {
    return String(v.name || [v.first_name, v.last_name].filter(Boolean).join(' ') || '').trim();
  }
  return '';
}
function cleanOrder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Name mapping fix (Tarun 2 Jan: recent order showed, customer name blank):
  // sync callers may send the name as name/customer_name/billing/shipping or
  // a Shopify customer object instead of the CRM 'customer' field.
  raw = { ...raw };
  const custObj = raw.customer && typeof raw.customer === 'object' ? raw.customer : null;
  if (!raw.email && custObj && custObj.email) raw.email = custObj.email;
  if (!raw.phone && custObj && custObj.phone) raw.phone = custObj.phone;
  if (!raw.phone && raw.shipping_address && typeof raw.shipping_address === 'object') raw.phone = raw.shipping_address.phone;
  if (!raw.address && raw.shipping_address && typeof raw.shipping_address === 'object') {
    const a = raw.shipping_address;
    raw.address = [a.address1, a.address2, a.city, a.province, a.zip, a.country].filter(Boolean).join(', ');
  }
  if (!nameFrom(raw.customer)) {
    raw.customer = nameFrom(raw.customer_name) || nameFrom(raw.customerName) ||
      nameFrom(raw.billing_name) || nameFrom(raw.shipping_name) ||
      nameFrom(raw.billing_address) || nameFrom(raw.shipping_address) ||
      nameFrom(raw.customer) ||
      (typeof raw.name === 'string' && !/^#/.test(raw.name.trim()) ? raw.name.trim() : '');
  } else raw.customer = nameFrom(raw.customer);
  if (!raw.order_no && typeof raw.name === 'string' && /^#/.test(raw.name.trim())) raw.order_no = raw.name.trim();
  const out = {};
  for (const f of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, f)) continue;
    const v = raw[f];
    if (v === null || v === undefined) continue;
    if (f === 'total') {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return null;
      out.total = n;
    } else if (f === 'items' && Array.isArray(v)) {
      // Fit whole items within the cap; a sliced JSON string would be
      // invalid and the order detail would silently show no items.
      const fitted = [];
      for (const item of v) {
        if (JSON.stringify([...fitted, item]).length > 8000) break;
        fitted.push(item);
      }
      out.items = JSON.stringify(fitted);
    } else if (typeof v === 'string' || typeof v === 'number') {
      const str = String(v).slice(0, MAX_LEN);
      if (str.trim() !== '' || f === 'order_no') out[f] = str;
    } else {
      return null; // objects/arrays never reach the database
    }
  }
  if (!out.order_no || !String(out.order_no).trim()) return null;
  out.order_no = canonicalOrderNo(out.order_no).slice(0, 64);
  return out;
}

// PostgREST caps a response at ~1000 rows; page through so the dedupe set
// never silently truncates to the oldest orders as the table grows.
async function allOrders() {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const r = await sb('crm_orders?select=order_no,customer&order=id.asc&limit=1000&offset=' + offset);
    if (!r.ok || !Array.isArray(r.body)) return null;
    out.push(...r.body);
    if (r.body.length < 1000) return out;
  }
}

export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' });
  if (rateLimited(req, 'shopify-sync', 120, 60 * 1000)) return tooMany(res);

  try {
    if (req.method === 'GET') {
      const rows = await allOrders();
      if (!rows) return res.status(502).json({ error: 'database query failed' });
      // Additive summary (no customer data): lets the sync caller verify
      // Shopify-vs-CRM counts and that customer names actually landed.
      const blank = rows.filter(o => !String(o.customer || '').trim()).length;
      const suffixed = rows.filter(o => String(o.order_no) !== canonicalOrderNo(o.order_no)).length;
      return res.status(200).json({
        orders: rows.map(o => ({ order_no: String(o.order_no) })),
        count: rows.length,
        with_customer: rows.length - blank,
        blank_customer: blank,
        suffixed_order_no: suffixed,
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
      const rows = await allOrders();
      if (!rows) return res.status(502).json({ error: 'database query failed' });
      // Match by canonical number, but PATCH the row as stored (it may
      // still carry the old -index suffix); the patch renames it to the
      // canonical number so the CRM shows '#SE1029', never '#SE1029-0'.
      // If both plain and suffixed rows somehow exist, prefer the plain
      // one and leave the suffixed duplicate untouched (no delete here).
      const existing = new Map();
      for (const row of rows) {
        const stored = String(row.order_no);
        const canon = canonicalOrderNo(stored);
        if (!existing.has(canon) || stored === canon) existing.set(canon, stored);
      }
      const seen = new Set();
      let inserted = 0, updated = 0, skipped = 0;
      for (const o of cleaned) {
        if (seen.has(o.order_no)) { skipped++; continue; } // in-batch duplicate
        seen.add(o.order_no);
        if (existing.has(o.order_no)) {
          const stored = existing.get(o.order_no);
          const patch = { ...o };
          if (stored === o.order_no) delete patch.order_no; // else rename suffix -> canonical
          if (!Object.keys(patch).length) { skipped++; continue; }
          const r = await sb('crm_orders?order_no=eq.' + encodeURIComponent(stored),
            { method: 'PATCH', body: JSON.stringify(patch) });
          if (!r.ok) return res.status(502).json({ error: 'database update failed', inserted, updated, skipped });
          updated++;
          await audit(req, { email: 'shopify-sync', role: 'System' }, 'update', 'crm_orders',
            Array.isArray(r.body) && r.body[0] && r.body[0].id,
            { fields: Object.keys(patch), source: 'shopify-sync' });
        } else {
          const r = await sb('crm_orders', { method: 'POST', body: JSON.stringify(o) });
          if (!r.ok) return res.status(502).json({ error: 'database insert failed', inserted, updated, skipped });
          inserted++; existing.set(o.order_no, o.order_no);
          await audit(req, { email: 'shopify-sync', role: 'System' }, 'create', 'crm_orders',
            Array.isArray(r.body) && r.body[0] && r.body[0].id,
            { fields: Object.keys(o), source: 'shopify-sync' });
        }
      }
      return res.status(200).json({ inserted, updated, skipped, total: rows.length + inserted });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
