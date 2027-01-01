// Abandoned Cart recovery acceptance checks — stubbed PostgREST + Graph.
// Run: node tests/abandoned-cart.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

process.env.CRON_SECRET = 'test-cron-secret-123456';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.WHATSAPP_PHONE_NUMBER_ID = 'shared-inbox-id';
process.env.WHATSAPP_TOKEN = 'test-wa-token';

// ---- In-memory fake PostgREST (eq/neq/is/gte/lte/ilike/in, order, limit)
const db = {
  crm_abandoned_carts: [], crm_settings: [], crm_users: [
    { id: 1, name: 'Admin', role: 'Admin', phone: '9000000001' },
    { id: 2, name: 'Agent A', role: 'Agent', phone: '9000000002' },
    { id: 3, name: 'Agent B', role: 'Agent', phone: '9000000003' },
  ],
  crm_leads: [], crm_followups: [], crm_orders: [], crm_chats: [],
  crm_messages: [], crm_audit_log: [],
};
let nextId = 100;
const graphSends = [];

function matchFilter(row, key, expr) {
  const dot = expr.indexOf('.');
  const op = expr.slice(0, dot), val = expr.slice(dot + 1);
  const cell = row[key];
  if (op === 'eq') return String(cell ?? '') === val;
  if (op === 'neq') return String(cell ?? '') !== val;
  if (op === 'is') return val === 'null' ? cell == null : String(cell) === val;
  if (op === 'gte') return String(cell ?? '') >= val;
  if (op === 'lte') return String(cell ?? '') <= val;
  if (op === 'ilike') {
    const pat = val.replace(/%/g, '.*').replace(/\*/g, '.*');
    return new RegExp('^' + pat + '$', 'i').test(String(cell ?? ''));
  }
  if (op === 'in') return val.replace(/^\(|\)$/g, '').split(',')
    .includes(String(cell ?? ''));
  return true;
}
function applyQuery(rows, params) {
  let out = rows.slice();
  for (const [k, v] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    out = out.filter(r => matchFilter(r, k, v));
  }
  const order = params.get('order');
  if (order) {
    const [col, dir] = order.split('.');
    out.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')) ||
      (a.id - b.id));
    if (dir === 'desc') out.reverse();
  }
  const limit = Number(params.get('limit'));
  if (limit) out = out.slice(0, limit);
  return out;
}
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const json = (body, status = 200) => ({ ok: status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body) });
  if (u.includes('graph.facebook.com')) {
    const body = JSON.parse(opts.body);
    graphSends.push(body);
    return json({ messages: [{ id: 'wamid.' + graphSends.length }] });
  }
  const m = u.match(/\/rest\/v1\/([a-z_]+)\??(.*)$/);
  assert.ok(m, 'unexpected fetch ' + u);
  const table = m[1], params = new URLSearchParams(m[2] || '');
  const method = opts.method || 'GET';
  const rows = db[table];
  assert.ok(rows, 'unknown table ' + table);
  if (method === 'GET') return json(applyQuery(rows, params).map(r => ({ ...r })));
  const payload = JSON.parse(opts.body || '{}');
  if (method === 'POST') {
    const conflict = params.get('on_conflict');
    if (conflict && payload[conflict] != null &&
        rows.some(r => String(r[conflict]) === String(payload[conflict])))
      return json([]); // ignore-duplicates
    const defaults = table === 'crm_abandoned_carts'
      ? { status: 'pending', message_status: 'pending', agent: null,
          followup_status: 'pending', offer_status: 'disabled', agent_note: '' }
      : {};
    const row = { id: nextId++, created_at: new Date().toISOString(), ...defaults, ...payload };
    rows.push(row);
    return json([{ ...row }], 201);
  }
  if (method === 'PATCH') {
    const hit = applyQuery(rows, params);
    for (const r of hit) Object.assign(r, payload);
    return json(hit.map(r => ({ ...r })));
  }
  return json([]);
};

const cart = await import('../api/_abandoned-cart.js');
const { issueSession } = await import('../api/_lib.js');
const T0 = Date.parse('2027-01-02T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
const res = () => ({ statusCode: 0, body: null, headers: {},
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
  setHeader(k, v) { this.headers[k] = v; } });
const cronReq = (action, body) => ({ method: 'POST', query: { action },
  headers: { 'x-cron-secret': process.env.CRON_SECRET }, body });

// ---- Pure decision rules
const cfgOn = { enabled: true, test_mode: false, test_phones: [] };
let d = cart.decideSend({ phone: '+919000000009', optIn: false,
  lastInboundMs: NaN, nowMs: T0, cfg: cfgOn, templateName: 'tpl',
  freeformConfigured: true, stopped: false });
ok(d.action === 'skip' && d.reason === 'skipped_no_optin',
  'no opt-in + no window = no message, template included');
d = cart.decideSend({ phone: '+919000000009', optIn: true,
  lastInboundMs: NaN, nowMs: T0, cfg: cfgOn, templateName: 'tpl',
  freeformConfigured: true, stopped: false });
ok(d.action === 'template', 'opt-in outside window = approved template only');
d = cart.decideSend({ phone: '+919000000009', optIn: false,
  lastInboundMs: T0 - 3600e3, nowMs: T0, cfg: cfgOn, templateName: '',
  freeformConfigured: true, stopped: false });
ok(d.action === 'freeform', 'inside 24h window = free-form allowed');
d = cart.decideSend({ phone: '+919000000009', optIn: true,
  lastInboundMs: T0 - 3600e3, nowMs: T0, cfg: cfgOn, templateName: 'tpl',
  freeformConfigured: true, stopped: true });
ok(d.action === 'skip' && d.reason === 'skipped_optout', 'STOP always wins');
d = cart.decideSend({ phone: '+919000000009', optIn: true,
  lastInboundMs: NaN, nowMs: T0,
  cfg: { ...cfgOn, test_mode: true, test_phones: ['9000000010'] },
  templateName: 'tpl', freeformConfigured: true, stopped: false });
ok(d.action === 'skip' && d.reason === 'skipped_test_mode',
  'test mode blocks non-test numbers');

// ---- Disabled by default: ingest works, tick sends nothing
db.crm_settings.push({ id: 1, key: 'abandoned_cart', value: {
  enabled: false, test_mode: true, test_phones: [], template_name: '',
  freeform_message: '', offers_enabled: false, offers: [] } });
let r = res();
await cart.default(cronReq('ingest', { checkouts: [{
  checkout_id: 'chk-1', customer_name: 'Rahul Sharma', phone: '9000000009',
  email: 'rahul@example.com', items: [{ title: 'Custom Hoodie', quantity: 2 }],
  cart_value: 1950, checkout_url: 'https://printwellco.in/checkout/1',
  abandoned_at: iso(T0), whatsapp_opt_in: true }] }), r);
ok(r.statusCode === 200 && r.body.inserted === 1, 'ingest inserts checkout');
let counts = await cart.runCartTick(T0 + 40 * 60e3);
ok(counts.skipped_reason === 'disabled' && graphSends.length === 0,
  'feature disabled = tick is a no-op, nothing sent');

// Re-ingest dedupes and never moves abandoned_at
r = res();
await cart.default(cronReq('ingest', { checkouts: [{
  checkout_id: 'chk-1', customer_name: 'Rahul Sharma', phone: '9000000009',
  items: [{ title: 'Custom Hoodie', quantity: 3 }], cart_value: 2925,
  abandoned_at: iso(T0 + 10 * 60e3), whatsapp_opt_in: true }] }), r);
ok(db.crm_abandoned_carts.length === 1 &&
   db.crm_abandoned_carts[0].abandoned_at === iso(T0) &&
   db.crm_abandoned_carts[0].cart_value === 2925,
  're-ingest dedupes by checkout_id, timers stay anchored');

// Auth: machine actions fail closed without CRON_SECRET
r = res();
await cart.default({ method: 'POST', query: { action: 'tick' },
  headers: {}, body: {} }, r);
ok(r.statusCode === 401, 'tick without CRON_SECRET is 401');

// ---- Enable with template config; +29 nothing, +30 template once
db.crm_settings[0].value = { enabled: true, test_mode: false, test_phones: [],
  template_name: 'abandoned_cart_reminder', template_language: 'en',
  template_param_fields: ['name', 'item', 'value', 'checkout_url'],
  freeform_message: 'Hi {name}, your {item} ({value}) is waiting: {checkout_url}',
  offers_enabled: false, offers: [] };
counts = await cart.runCartTick(T0 + 29 * 60e3);
ok(graphSends.length === 0 && counts.message_sent === 0,
  'nothing sent before abandon + 30 min');
counts = await cart.runCartTick(T0 + 30 * 60e3);
ok(counts.message_sent === 1 && graphSends.length === 1 &&
   graphSends[0].type === 'template' &&
   graphSends[0].template.name === 'abandoned_cart_reminder' &&
   graphSends[0].to === '919000000009',
  'at +30 Kiara sends approved template to opted-in customer');
const params = graphSends[0].template.components[0].parameters.map(p => p.text);
ok(params[0] === 'Rahul' && /Custom Hoodie/.test(params[1]),
  'template carries customer name and the item they left');
ok(db.crm_messages.some(m => m.sender === 'kiara' && m.agent === ''),
  'Kiara send recorded sender=kiara (never unlocks Mark Done)');
counts = await cart.runCartTick(T0 + 31 * 60e3);
ok(counts.message_sent === 0 && graphSends.length === 1,
  'second tick does not resend (idempotent claim)');

// ---- +35 assignment: round-robin, lead, follow-up, agent alert
await cart.ingestCheckouts([{ checkout_id: 'chk-2', customer_name: 'Anita Verma',
  phone: '9000000011', items: [{ title: 'Photo Mug', quantity: 1 }],
  cart_value: 499, abandoned_at: iso(T0), whatsapp_opt_in: false }]);
counts = await cart.runCartTick(T0 + 35 * 60e3);
const c1 = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-1');
const c2 = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-2');
ok(counts.assigned === 2 && c1.agent && c2.agent && c1.agent !== c2.agent,
  'at +35 both carts assigned round-robin to different agents');
ok(c2.message_status === 'skipped_no_optin',
  'non-opted-in customer got no Kiara message but still gets an agent');
ok(db.crm_followups.length === 2 &&
   db.crm_followups.every(f => f.done === false && /\[cart:chk-/.test(f.note)),
  'follow-up created per cart with checkout marker');
ok(db.crm_leads.length === 2 &&
   db.crm_leads.every(l => l.source === 'Abandoned Cart' && l.created_by === 'system'),
  'lead created per cart, server-set created_by=system');
const alerts = graphSends.filter(s => s.type === 'text' &&
  /Abandoned Cart Alert/.test(s.text.body));
ok(alerts.length === 2, 'both agents alerted on WhatsApp at assignment');
counts = await cart.runCartTick(T0 + 36 * 60e3);
ok(counts.assigned === 0 && db.crm_followups.length === 2,
  'assignment is idempotent: no duplicate follow-up');

// ---- Converted order cancels recovery
await cart.ingestCheckouts([{ checkout_id: 'chk-3', customer_name: 'Amit',
  phone: '9000000012', items: [{ title: 'T-Shirt', quantity: 5 }],
  cart_value: 2495, abandoned_at: iso(T0), whatsapp_opt_in: true }]);
db.crm_orders.push({ id: 500, order_no: '#SE2000', phone: '+919000000012',
  email: '', order_date: iso(T0 + 10 * 60e3) });
const sendsBefore = graphSends.length;
counts = await cart.runCartTick(T0 + 40 * 60e3);
const c3 = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-3');
ok(c3.status === 'converted' && c3.converted_order_no === '#SE2000' &&
   !c3.agent && graphSends.length === sendsBefore,
  'order placed = converted, no message, no assignment');

// ---- Cancel action (Flow tag removed)
await cart.ingestCheckouts([{ checkout_id: 'chk-4', customer_name: 'Neha',
  phone: '9000000013', items: [{ title: 'Diary', quantity: 1 }],
  cart_value: 299, abandoned_at: iso(T0), whatsapp_opt_in: true }]);
r = res();
await cart.default(cronReq('cancel', { checkout_ids: ['chk-4'] }), r);
ok(r.body.cancelled === 1 &&
   db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-4').status === 'cancelled',
  'cancel action stops recovery for that checkout');

// ---- 24h window free-form with the item
await cart.ingestCheckouts([{ checkout_id: 'chk-5', customer_name: 'Kiran',
  phone: '9000000014', items: [{ title: 'Magnetic Name Badge', quantity: 10 }],
  cart_value: 1490, abandoned_at: iso(T0), whatsapp_opt_in: false }]);
db.crm_messages.push({ id: 900, phone: '+919000000014', sender: 'customer',
  body: 'badge ka price?', created_at: iso(T0 - 3600e3) });
counts = await cart.runCartTick(T0 + 30 * 60e3);
const free = graphSends[graphSends.length - 1];
ok(counts.message_sent === 1 && free.type === 'text' &&
   /Magnetic Name Badge/.test(free.text.body) && /Kiran/.test(free.text.body),
  'inside 24h window Kiara sends free-form naming the item');

// ---- Offer stub: disabled saves note, sends nothing; enabled sends once
function sessionCookie(user) {
  const rr = res();
  issueSession(rr, user);
  return rr.headers['Set-Cookie'].split(';')[0];
}
const agentA = { id: 2, name: 'Agent A', email: 'a@example.com', role: 'Agent' };
const owner = c1.agent === 'Agent A' ? agentA
  : { id: 3, name: 'Agent B', email: 'b@example.com', role: 'Agent' };
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: { cookie: sessionCookie(owner) },
  body: { cart_id: c1.id, note: 'Customer asked for bulk rate on call' } }, r, T0 + 40 * 60e3);
ok(r.statusCode === 200 && r.body.sent === false &&
   r.body.reason === 'offers_disabled' &&
   db.crm_abandoned_carts.find(c => c.id === c1.id).agent_note.includes('bulk rate'),
  'offers disabled: agent note saved as Kiara context, nothing sent');
// Wrong agent cannot touch another agent's cart
const other = owner.name === 'Agent A'
  ? { id: 3, name: 'Agent B', email: 'b@example.com', role: 'Agent' } : agentA;
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: { cookie: sessionCookie(other) },
  body: { cart_id: c1.id, note: 'steal' } }, r, T0 + 40 * 60e3);
ok(r.statusCode === 403, 'agent cannot act on another agent\'s cart');
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: {}, body: { cart_id: c1.id } }, r, T0 + 40 * 60e3);
ok(r.statusCode === 401, 'offer without session is 401');
// Enable a config offer; customer in window -> Kiara sends it once
db.crm_settings[0].value.offers_enabled = true;
db.crm_settings[0].value.offers = [{ id: 'offer-1', label: 'Configured offer',
  text: 'Hi {name}, about your {item}: {checkout_url}' }];
db.crm_messages.push({ id: 901, phone: '+919000000009', sender: 'customer',
  body: 'hoodie chahiye', created_at: iso(T0 - 3600e3) });
const beforeOffer = graphSends.length;
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: { cookie: sessionCookie(owner) },
  body: { cart_id: c1.id, note: 'Send configured offer', offer_id: 'offer-1' } }, r, T0 + 40 * 60e3);
ok(r.body.sent === true && graphSends.length === beforeOffer + 1 &&
   /Custom Hoodie/.test(graphSends[graphSends.length - 1].text.body),
  'config offer sent by Kiara with item context');
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: { cookie: sessionCookie(owner) },
  body: { cart_id: c1.id, offer_id: 'offer-1' } }, r, T0 + 40 * 60e3);
ok(r.body.sent === false && graphSends.length === beforeOffer + 1,
  'offer is sent only once per cart');

// ---- No phone: message skipped cleanly, agent still assigned
await cart.ingestCheckouts([{ checkout_id: 'chk-6', customer_name: 'No Phone',
  phone: '', items: [{ title: 'Cap', quantity: 1 }], cart_value: 399,
  abandoned_at: iso(T0), whatsapp_opt_in: true }]);
await cart.runCartTick(T0 + 40 * 60e3);
const c6 = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-6');
ok(c6.message_status === 'skipped_no_phone' && !!c6.agent,
  'cart without phone: no message attempted, agent still assigned');

// ---- Reviewer fixes (2027-01-02): chat ownership, STOP persistence,
// assignment-crash repair, offer no-blind-retry
ok(db.crm_chats.some(c => c.phone === '+919000000011' && c.agent === c2.agent),
  'assigned agent owns the customer chat in CRM inbox (can reply, Mark Done reachable)');
await cart.ingestCheckouts([{ checkout_id: 'chk-stop', customer_name: 'Stop Test',
  phone: '9000000015', items: [{ title: 'Cap', quantity: 1 }],
  cart_value: 399, abandoned_at: iso(T0), whatsapp_opt_in: true }]);
db.crm_messages.push({ id: 902, phone: '+919000000015', sender: 'customer',
  body: 'STOP', created_at: iso(T0 + 5 * 60e3) });
db.crm_messages.push({ id: 903, phone: '+919000000015', sender: 'customer',
  body: 'hi', created_at: iso(T0 + 6 * 60e3) });
const sendsBeforeStop = graphSends.length;
await cart.runCartTick(T0 + 30 * 60e3);
const cStop = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-stop');
ok(cStop.message_status === 'skipped_optout' &&
   !graphSends.slice(sendsBeforeStop).some(s => s.to === '919000000015'),
  'STOP after abandon blocks Kiara even if customer messages again later');
// Crashed mid-assignment: assigned, followup pending, no lead/follow-up
db.crm_abandoned_carts.push({ id: 777, checkout_id: 'chk-repair',
  customer_name: 'Repair Test', phone: '+919000000016', email: '',
  item_summary: 'Hoodie', cart_value: 975, checkout_url: '',
  abandoned_at: iso(T0), status: 'assigned', message_status: 'sent',
  agent: 'Agent A', assigned_at: iso(T0 + 35 * 60e3),
  followup_status: 'pending', followup_id: null, lead_id: null,
  offer_status: 'disabled', agent_note: '' });
await cart.runCartTick(T0 + 60 * 60e3);
const cRepair = db.crm_abandoned_carts.find(c => c.checkout_id === 'chk-repair');
ok(!!cRepair.followup_id && !!cRepair.lead_id &&
   cRepair.followup_status === 'assigned',
  'repair pass recreates lead + follow-up after a crashed assignment');
// Failed offer is never resent blindly
db.crm_abandoned_carts.find(c => c.id === c1.id).offer_status = 'failed';
const beforeFailedOffer = graphSends.length;
r = res();
await cart.default({ method: 'POST', query: { action: 'offer' },
  headers: { cookie: sessionCookie(owner) },
  body: { cart_id: c1.id, offer_id: 'offer-1' } }, r, T0 + 40 * 60e3);
ok(r.body.sent === false && graphSends.length === beforeFailedOffer,
  'failed offer is not retried blindly (no duplicate offer risk)');

// ---- Static safety: routing, function cap, SQL, UI, no hard-coded numbers
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
ok(vercel.rewrites.some(x => x.source === '/api/abandoned-cart' &&
   x.destination === '/api/reminders?cart=1'),
  'abandoned-cart routed via reminders rewrite (no new function)');
const fnFiles = readdirSync(new URL('../api', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
ok(fnFiles.length === 12, 'still exactly 12 Vercel functions (Hobby cap)');
const sql = readFileSync(new URL('../sql/006_abandoned_cart.sql', import.meta.url), 'utf8');
ok(/unique index[\s\S]*crm_abandoned_carts \(checkout_id\)/.test(sql) &&
   sql.includes('force row level security') &&
   sql.includes('"enabled": false') && sql.includes('"offers": []'),
  'SQL: unique checkout dedupe, RLS forced, config seeded disabled/empty');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(html.includes('Abandoned Carts') && html.includes('Kiara Message (30 min)') &&
   html.includes('Agent (35 min)') && html.includes('loadAbandonedCarts') &&
   html.includes('data-view="abandonedcart"'),
  'CRM UI: Abandoned Carts view in nav + mobile nav with 30/35 columns');
const dbSrc = readFileSync(new URL('../api/db.js', import.meta.url), 'utf8');
ok(dbSrc.includes("!['assigned', 'contacted'].includes(row.followup_status)") &&
   dbSrc.includes('crm_abandoned_carts?followup_id=eq.'),
  'cart follow-up Done syncs only from gated Mark Done, never client-set');
const src = readFileSync(new URL('../api/_abandoned-cart.js', import.meta.url), 'utf8');
ok(!/\b\d{10}\b/.test(src.replace(/3600|1000/g, '')),
  'no hard-coded 10-digit number in abandoned-cart module');
ok(!/discount|% off|free shipping/i.test(
    src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')),
  'no hard-coded offer/discount promise in code');

console.log('ALL ABANDONED-CART TESTS PASSED (' + n + ' checks)');
