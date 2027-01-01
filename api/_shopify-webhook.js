// Shopify orders webhook receiver (real-time order sync, 2 Jan 2027).
// Underscore file = NOT a Vercel function (Hobby 12-function cap).
// Routed as /api/shopify-webhook via vercel.json rewrite to
// /api/leadgen?source=shopify, because leadgen is the function with
// bodyParser disabled — Shopify HMAC must be verified on the RAW body.
//
// Security: X-Shopify-Hmac-Sha256 (base64 HMAC-SHA256 of raw body) is
// verified timing-safe against SHOPIFY_WEBHOOK_SECRET. Fail closed:
// secret unset/short -> 503, nothing written. Bad signature -> 401.
// Dedupe/upsert by canonical order_no via _shopify-sync upsertOrders,
// so Shopify retries and orders/create + orders/updated for the same
// order never duplicate a CRM row. Every write is audit-logged.
//
// Registration (one-time, Shopify admin — cannot be done from code
// without store admin access): Shopify admin -> Settings ->
// Notifications -> Webhooks -> Create webhook: Event "Order creation"
// (repeat for "Order updated" and "Order payment"), Format JSON,
// URL https://printwellco-crm.vercel.app/api/shopify-webhook.
// Shopify then shows a signing secret on that page; set it in Vercel
// as SHOPIFY_WEBHOOK_SECRET (Production) and redeploy. Until that is
// done this receiver safely rejects everything (503) and orders keep
// arriving through the /api/shopify-sync caller.
import crypto from 'node:crypto';
import { dbConfig, rateLimited, tooMany } from './_lib.js';
import { cleanOrder, upsertOrders } from './_shopify-sync.js';

export function verifyShopifyHmac(raw, header, secret) {
  if (!header || !secret || String(secret).length < 16) return false;
  const expected = crypto.createHmac('sha256', String(secret)).update(raw).digest();
  let given;
  try { given = Buffer.from(String(header), 'base64'); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// Map a Shopify order webhook payload onto the CRM order shape.
// cleanOrder() then applies the allowlist, customer-name mapping
// (customer object / billing / shipping) and canonical order_no.
export function mapShopifyOrder(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const items = Array.isArray(p.line_items)
    ? p.line_items.map(li => ({
        title: String((li && (li.title || li.name)) || '').slice(0, 300),
        quantity: Number(li && li.quantity) || 1,
        price: Number(li && li.price) || 0,
        variant: String((li && li.variant_title) || '').slice(0, 200),
      }))
    : undefined;
  return cleanOrder({
    order_no: typeof p.name === 'string' ? p.name : undefined,
    customer: p.customer,
    email: p.email || p.contact_email,
    phone: p.phone,
    shipping_address: p.shipping_address,
    billing_address: p.billing_address,
    items,
    total: p.total_price !== undefined ? p.total_price : p.current_total_price,
    payment: p.financial_status || '',
    fulfilment: p.fulfillment_status || 'unfulfilled',
    order_date: p.created_at || '',
  });
}

export default async function shopifyWebhookHandler(req, res, raw) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET || '';
  if (secret.length < 16) {
    // Fail closed until the webhook is registered in Shopify and its
    // signing secret is set in Vercel. Never accept unsigned orders.
    return res.status(503).json({ error: 'Shopify webhook not configured.' });
  }
  if (rateLimited(req, 'shopify-webhook', 240, 60 * 1000)) return tooMany(res);
  if (!verifyShopifyHmac(raw, req.headers['x-shopify-hmac-sha256'], secret)) {
    return res.status(401).json({ error: 'bad signature' });
  }
  const topic = String(req.headers['x-shopify-topic'] || '');
  if (topic && !topic.startsWith('orders/')) {
    return res.status(200).json({ ok: true, ignored: topic });
  }
  let payload = null;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { payload = null; }
  const order = payload ? mapShopifyOrder(payload) : null;
  if (!order) {
    // Valid signature but unusable payload: ack so Shopify does not
    // retry-storm; the order still arrives via the sync caller.
    console.error('shopify-webhook: unusable payload, topic', topic || 'unknown');
    return res.status(200).json({ ok: false, error: 'unusable order payload' });
  }
  const result = await upsertOrders(req, [order], 'shopify-webhook');
  if (result.error) {
    // 502 so Shopify retries a genuine database failure.
    return res.status(502).json({ ok: false, ...result });
  }
  return res.status(200).json({ ok: true, order_no: order.order_no, ...result });
}
