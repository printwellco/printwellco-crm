// Real-time sync tests (2 Jan 2027): Shopify webhook HMAC + dedupe,
// /api/db?sync=probe scoping/signatures, 5s client poll guards/backoff.
// No network: fetch is stubbed with a stateful fake Supabase.
// Run: node tests/realtime-sync.test.mjs
import crypto from 'node:crypto';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
delete process.env.AUTH_MODE;
delete process.env.SHOPIFY_WEBHOOK_SECRET;

const { issueSession } = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const leadgenHandler = (await import('../api/leadgen.js')).default;
const { verifyShopifyHmac, mapShopifyOrder } =
  await import('../api/_shopify-webhook.js');

function mockRes() {
  return { headers: {}, statusCode: 0, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; } };
}
function cookieFor(user) {
  const r = mockRes(); assert.ok(issueSession(r, user));
  return r.headers['Set-Cookie'].split(';')[0];
}
const adminCookie = cookieFor({ id: 1, email: 'admin@example.com', name: 'Tarun', role: 'Admin' });
const agentCookie = cookieFor({ id: 2, email: 'jasmeet@example.com', name: 'Jasmeet', role: 'Agent' });

// Stateful fake Supabase: crm_orders rows + probe tables.
let orders = [{ id: 1, order_no: '#SE1030', customer: 'Old Customer' }];
let leads = [{ id: 1, status: 'New', agent: 'Jasmeet', value: 0 }];
let calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url); const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ url: u, method, body });
  const reply = (status, b) => ({ ok: status < 300, status,
    text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('crm_audit_log')) return reply(201, []);
  if (u.includes('crm_orders') && method === 'GET') {
    if (u.includes('select=order_no,customer')) return reply(200, orders.map(o => ({ order_no: o.order_no, customer: o.customer })));
    return reply(200, orders.map(o => ({ id: o.id, order_no: o.order_no, payment: o.payment, fulfilment: o.fulfilment, total: o.total })));
  }
  if (u.includes('crm_orders') && method === 'POST') {
    const row = { id: orders.length + 1, ...body }; orders.push(row); return reply(201, [row]);
  }
  if (u.includes('crm_orders') && method === 'PATCH') {
    const no = decodeURIComponent(u.split('order_no=eq.')[1]);
    const row = orders.find(o => o.order_no === no); Object.assign(row, body);
    return reply(200, [row]);
  }
  if (u.includes('crm_leads')) return reply(200, leads);
  if (u.includes('crm_followups')) return reply(200, []);
  if (u.includes('crm_chats')) return reply(200, []);
  if (u.includes('crm_campaigns')) return reply(200, [{ id: 1, views: 605, clicks: 0, spent: 112, result: '16' }]);
  return reply(200, []);
};

let n = 0; const ok = (c, m) => { assert.ok(c, m); console.log('PASS', ++n, m); };

// 1) HMAC verify: valid passes, tampered/short-secret fail closed.
const secret = 'shopify-test-secret-0123456789';
const raw = Buffer.from(JSON.stringify({ name: '#SE1031' }));
const good = crypto.createHmac('sha256', secret).update(raw).digest('base64');
ok(verifyShopifyHmac(raw, good, secret), 'shopify HMAC valid signature accepted');
ok(!verifyShopifyHmac(Buffer.from('{"name":"#SE9999"}'), good, secret), 'shopify HMAC tampered body rejected');
ok(!verifyShopifyHmac(raw, good, ''), 'shopify HMAC unset secret fails closed');
ok(!verifyShopifyHmac(raw, 'AAAA', secret), 'shopify HMAC garbage header rejected');

// 2) Order mapping: name/customer/items/total/payment from Shopify payload.
const mapped = mapShopifyOrder({
  name: '#SE1031', email: 'buyer@example.com', total_price: '975.00',
  financial_status: 'paid', fulfillment_status: null,
  created_at: '2027-01-02T03:00:00+05:30',
  customer: { first_name: 'Asha', last_name: 'Verma', phone: '+919999999999' },
  shipping_address: { name: 'Asha Verma', address1: '1 Test Street', city: 'Delhi', zip: '110018', country: 'India' },
  line_items: [{ title: 'Custom Hoodie', quantity: 2, price: '487.50', variant_title: 'Black / L' }],
});
ok(mapped.order_no === '#SE1031' && mapped.customer === 'Asha Verma' &&
   mapped.total === 975 && mapped.payment === 'paid' &&
   mapped.fulfilment === 'unfulfilled' &&
   JSON.parse(mapped.items)[0].quantity === 2,
  'shopify order mapping: number, customer name, items, total, payment');
ok(mapShopifyOrder({ total_price: '10' }) === null, 'shopify order without number rejected');

// 3) Webhook end-to-end via leadgen dispatch: fail-closed, then insert,
//    then retry/update dedupes (no second row).
function webhookReq(payload, sig, topic = 'orders/create') {
  const buf = Buffer.from(JSON.stringify(payload));
  return { method: 'POST', query: { source: 'shopify' },
    headers: { 'x-shopify-hmac-sha256': sig, 'x-shopify-topic': topic },
    on(ev, cb) { if (ev === 'data') cb(buf); if (ev === 'end') cb(); } };
}
const payload = { name: '#SE1031', total_price: '975.00', financial_status: 'paid',
  customer: { first_name: 'Asha', last_name: 'Verma' }, line_items: [] };
const payloadRaw = Buffer.from(JSON.stringify(payload));
const payloadSig = crypto.createHmac('sha256', secret).update(payloadRaw).digest('base64');
let r = mockRes();
await leadgenHandler(webhookReq(payload, payloadSig), r);
ok(r.statusCode === 503 && orders.length === 1,
  'webhook fail-closed 503 until SHOPIFY_WEBHOOK_SECRET is set');
process.env.SHOPIFY_WEBHOOK_SECRET = secret;
r = mockRes();
await leadgenHandler(webhookReq(payload, 'AAAA'), r);
ok(r.statusCode === 401 && orders.length === 1, 'webhook bad signature 401, nothing written');
r = mockRes();
await leadgenHandler(webhookReq(payload, payloadSig), r);
ok(r.statusCode === 200 && r.body.inserted === 1 && orders.length === 2 &&
   orders[1].customer === 'Asha Verma', 'webhook orders/create inserts once with customer name');
r = mockRes();
await leadgenHandler(webhookReq(payload, payloadSig, 'orders/updated'), r);
ok(r.statusCode === 200 && r.body.updated === 1 && orders.length === 2,
  'webhook retry/orders-updated dedupes by order_no (update, no duplicate)');

// 4) Sync probe: auth required, admin sees all tables, agent scoped +
//    orders/campaigns null, signature changes when a lead changes.
r = mockRes();
await dbHandler({ method: 'GET', query: { sync: 'probe' }, headers: {} }, r);
ok(r.statusCode === 401, 'probe requires signed-in session');
r = mockRes(); calls = [];
await dbHandler({ method: 'GET', query: { sync: 'probe' }, headers: { cookie: adminCookie } }, r);
ok(r.statusCode === 200 && r.body.tables.leads.count === 1 &&
   r.body.tables.orders.count === 2 && r.body.tables.campaigns.sig,
  'probe admin: leads/orders/campaigns signatures + counts');
const sigBefore = r.body.tables.leads.sig;
leads = [{ id: 1, status: 'Contacted', agent: 'Jasmeet', value: 0 },
         { id: 2, status: 'New', agent: 'Jasmeet', value: 0 }];
r = mockRes();
await dbHandler({ method: 'GET', query: { sync: 'probe' }, headers: { cookie: adminCookie } }, r);
ok(r.body.tables.leads.count === 2 && r.body.tables.leads.sig !== sigBefore,
  'probe signature changes when a new lead arrives');
r = mockRes(); calls = [];
await dbHandler({ method: 'GET', query: { sync: 'probe' }, headers: { cookie: agentCookie } }, r);
ok(r.statusCode === 200 && r.body.tables.orders === null &&
   r.body.tables.campaigns === null &&
   calls.every(c => !c.url.includes('crm_orders') && !c.url.includes('crm_campaigns')) &&
   calls.some(c => c.url.includes('crm_leads') && c.url.includes('agent=eq.Jasmeet')),
  'probe agent: own rows only, orders/campaigns never queried');
ok(!JSON.stringify(r.body).includes('Asha'), 'probe returns no customer data');

// 5) Client poll wiring + backoff math + function cap.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(html.includes("fetch('/api/db?sync=probe')") && html.includes('rtDelay') &&
   html.includes('document.hidden') && html.includes('_rtBusy') &&
   html.includes('visibilitychange') && html.includes('rtTyping'),
  'client 5s probe poll: visibility, in-flight and typing guards');
ok(html.includes('setInterval(autoSync30,30000)'),
  'Meta Graph auto-sync stays 30s (not hammered every 5s)');
const delaySrc = html.match(/function rtDelay\(fails\)\{[^}]+\}/)[0];
const rtDelay = eval('(' + delaySrc.replace('function rtDelay', 'function') + ')');
const d0 = rtDelay(0), d4 = rtDelay(4);
ok(d0 >= 4000 && d0 <= 6000, 'poll delay ~5s when healthy (' + Math.round(d0) + 'ms)');
ok(d4 >= 48000 && d4 <= 72000, 'poll backoff capped ~60s on repeated errors (' + Math.round(d4) + 'ms)');
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
ok(vercel.rewrites.some(x => x.source === '/api/shopify-webhook' &&
   x.destination === '/api/leadgen?source=shopify'),
  'shopify-webhook rewrite to raw-body leadgen function');
const fns = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
ok(fns.length === 12, 'Vercel function count unchanged at 12 (Hobby cap)');

console.log('ALL REALTIME-SYNC TESTS PASSED (' + n + ' checks)');
