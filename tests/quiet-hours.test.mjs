// Quiet hours 21:00-09:00 IST acceptance checks (Tarun, 2027-01-02).
// No proactive WhatsApp at night: follow-up reminders, admin
// escalation, abandoned-cart +30 message / +35 assignment + agent
// alert, and the Kiara offer all wait until 09:00 IST. Customer-
// initiated Kiara replies (webhook) stay 24x7. Also covered: mid-tick
// 21:00 IST crossing (internal writes stop too), browser-tab alerts,
// the offer route forced-password-change gate, and manual agent send
// night behaviour (proactive deferred, customer-initiated allowed).
// Run: node tests/quiet-hours.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

process.env.CRON_SECRET = 'test-cron-secret-123456';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.WHATSAPP_PHONE_NUMBER_ID = 'shared-inbox-id';
process.env.WHATSAPP_TOKEN = 'test-wa-token';

// IST wall time -> epoch ms (IST = UTC+05:30, no DST).
const ist = (s) => Date.parse(s + '+05:30');
const iso = (ms) => new Date(ms).toISOString();

// ---- 1) Helper boundaries, incl. exact UTC conversion
const { isQuietHoursIST, issueSession } = await import('../api/_lib.js');
ok(isQuietHoursIST(ist('2027-01-02T20:59:00')) === false, '20:59 IST allowed');
ok(isQuietHoursIST(ist('2027-01-02T21:00:00')) === true, '21:00 IST blocked (start inclusive)');
ok(isQuietHoursIST(ist('2027-01-02T03:34:00')) === true, '03:34 IST blocked');
ok(isQuietHoursIST(ist('2027-01-02T08:59:00')) === true, '08:59 IST blocked');
ok(isQuietHoursIST(ist('2027-01-02T09:00:00')) === false, '09:00 IST allowed (resume)');
ok(isQuietHoursIST(Date.parse('2027-01-02T15:29:00Z')) === false, '15:29 UTC = 20:59 IST allowed');
ok(isQuietHoursIST(Date.parse('2027-01-02T15:30:00Z')) === true, '15:30 UTC = 21:00 IST blocked');
ok(isQuietHoursIST(Date.parse('2027-01-01T22:04:00Z')) === true, '22:04 UTC = 03:34 IST blocked');
ok(isQuietHoursIST(Date.parse('2027-01-02T03:29:00Z')) === true, '03:29 UTC = 08:59 IST blocked');
ok(isQuietHoursIST(Date.parse('2027-01-02T03:30:00Z')) === false, '03:30 UTC = 09:00 IST allowed');
ok(isQuietHoursIST(new Date(ist('2027-01-02T23:00:00'))) === true, 'Date input accepted');
ok(isQuietHoursIST('2027-01-02T12:00:00+05:30') === false, 'ISO string input accepted');
ok(isQuietHoursIST('junk') === true && isQuietHoursIST(NaN) === true,
  'unparseable time fails closed (quiet)');

// ---- Fake PostgREST + Graph (same shape as abandoned-cart.test.mjs)
const db = {
  crm_abandoned_carts: [], crm_settings: [], crm_users: [
    { id: 1, name: 'Admin', role: 'Admin', phone: '9000000001' },
    { id: 2, name: 'Agent A', role: 'Agent', phone: '9000000002' },
  ],
  crm_leads: [], crm_followups: [], crm_orders: [], crm_chats: [],
  crm_messages: [], crm_audit_log: [],
};
let nextId = 100, fetchCalls = 0;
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
  if (op === 'lt') return String(cell ?? '') < val;
  if (op === 'ilike') {
    const pat = val.split('').map(ch => (ch === '%' || ch === '*') ? '.*'
      : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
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
    if (k === 'or') continue; // repair-pass filter: rows already scoped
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
  fetchCalls++;
  const u = String(url);
  const json = (body, status = 200) => ({ ok: status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body) });
  if (u.includes('graph.facebook.com')) {
    if (opts.body) graphSends.push(JSON.parse(opts.body));
    return json({ messages: [{ id: 'wamid.' + graphSends.length }] });
  }
  const m = u.match(/\/rest\/v1\/([a-z_]+)\??(.*)$/);
  assert.ok(m, 'unexpected fetch ' + u);
  const table = m[1], params = new URLSearchParams(m[2] || '');
  const method = opts.method || 'GET';
  const rows = db[table] || (db[table] = []);
  if (method === 'GET') return json(applyQuery(rows, params).map(r => ({ ...r })));
  const payload = JSON.parse(opts.body || '{}');
  if (method === 'POST') {
    const conflict = params.get('on_conflict');
    if (conflict && payload[conflict] != null &&
        rows.some(r => String(r[conflict]) === String(payload[conflict])))
      return json([]);
    const defaults = table === 'crm_abandoned_carts'
      ? { status: 'pending', message_status: 'pending', agent: null,
          followup_status: 'pending', offer_status: 'disabled', agent_note: '' }
      : {};
    const row = { id: nextId++, created_at: new Date().toISOString(),
      ...defaults, ...payload };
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
const res = () => ({ statusCode: 0, body: null, headers: {},
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
  setHeader(k, v) { this.headers[k] = v; } });

// ---- 2) Reminders: quiet tick touches nothing at all
const reminders = (await import('../api/reminders.js')).default;
const cronReq = { headers: { 'x-cron-secret': process.env.CRON_SECRET }, query: {} };
db.crm_followups.push({ id: 11, name: 'Due Customer', agent: 'Agent A',
  note: 'call back', time: iso(ist('2027-01-02T03:30:00')), done: false });
for (const t of ['2027-01-02T21:00:00', '2027-01-02T03:34:00', '2027-01-02T08:59:00']) {
  const before = fetchCalls, sendsBefore = graphSends.length;
  const r = res();
  await reminders(cronReq, r, ist(t));
  ok(r.statusCode === 200 && r.body.quiet_hours === true &&
     r.body.sent === 0 && r.body.escalated === 0,
    'reminders at ' + t.slice(11, 16) + ' IST: quiet_hours true, sent 0, escalated 0');
  ok(fetchCalls === before && graphSends.length === sendsBefore,
    'reminders at ' + t.slice(11, 16) + ' IST: zero DB/Graph calls (markers + CRM untouched)');
}
ok(db.crm_followups[0].note === 'call back', 'no [reminded:]/[escalated:] marker written at night');
// Auth still enforced at night (quiet response is not an auth bypass).
{
  const r = res();
  await reminders({ headers: {}, query: {} }, r, ist('2027-01-02T03:34:00'));
  ok(r.statusCode === 401, 'unauthenticated quiet-hours call still 401');
}
// Daytime boundaries resume: 20:59 and 09:00 both send the reminder.
for (const t of ['2027-01-02T20:59:00', '2027-01-03T09:00:00']) {
  db.crm_followups[0].time = iso(ist(t));
  db.crm_followups[0].note = 'call back';
  const sendsBefore = graphSends.length;
  const r = res();
  await reminders(cronReq, r, ist(t));
  ok(r.statusCode === 200 && r.body.quiet_hours === false && r.body.sent === 1 &&
     graphSends.length === sendsBefore + 1,
    'reminders at ' + t.slice(11, 16) + ' IST: reminder sent (allowed)');
}

// ---- 3) Abandoned cart tick: night no-op, morning grace decides
const cart = await import('../api/_abandoned-cart.js');
db.crm_settings.push({ id: 1, key: 'abandoned_cart', value: {
  enabled: true, test_mode: false, test_phones: [],
  template_name: 'abandoned_cart_reminder', template_language: 'en',
  freeform_message: 'Hi {name}, your {item} is waiting: {checkout_url}',
  offers_enabled: true,
  offers: [{ id: 'offer-1', label: 'Configured offer',
    text: 'Hi {name}, about your {item}: {checkout_url}' }] } });
// Cart abandoned 20:40 IST: +30 due 21:10 (quiet), +35 due 21:15 (quiet).
await cart.ingestCheckouts([{ checkout_id: 'chk-night', customer_name: 'Night Cust',
  phone: '9000000009', items: [{ title: 'Custom Hoodie', quantity: 1 }],
  cart_value: 975, checkout_url: 'https://printwellco.in/checkout/9',
  abandoned_at: iso(ist('2027-01-02T20:40:00')), whatsapp_opt_in: true }]);
{
  const before = fetchCalls, sendsBefore = graphSends.length;
  const counts = await cart.runCartTick(ist('2027-01-02T21:15:00'));
  ok(counts.quiet_hours === true && counts.skipped_reason === 'quiet_hours' &&
     counts.message_sent === 0 && counts.assigned === 0,
    'cart tick at 21:15 IST: quiet_hours, nothing sent or assigned');
  ok(fetchCalls === before && graphSends.length === sendsBefore,
    'cart tick at night: zero DB/Graph calls');
  const c = db.crm_abandoned_carts.find(x => x.checkout_id === 'chk-night');
  ok(c.status === 'pending' && c.message_status === 'pending' && !c.agent &&
     db.crm_leads.length === 0 && db.crm_followups.length === 1,
    'night cart untouched: pending, unassigned, no lead/follow-up created');
  const counts2 = await cart.runCartTick(ist('2027-01-03T03:34:00'));
  ok(counts2.quiet_hours === true && graphSends.length === sendsBefore,
    'cart tick at 03:34 IST: still quiet, zero sends');
}
// Morning 09:00: age 12h20m > 30m+6h grace -> message skipped_late
// (no wrong late message), but assignment + agent alert now happen.
{
  const sendsBefore = graphSends.length;
  const counts = await cart.runCartTick(ist('2027-01-03T09:00:00'));
  const c = db.crm_abandoned_carts.find(x => x.checkout_id === 'chk-night');
  ok(c.message_status === 'skipped_late' && counts.message_sent === 0,
    'morning tick: stale night cart message skipped_late, not sent late');
  ok(counts.assigned === 1 && c.agent === 'Agent A' &&
     db.crm_leads.some(l => l.source === 'Abandoned Cart'),
    'morning tick: deferred assignment + lead created after 09:00 IST');
  const morning = graphSends.slice(sendsBefore);
  ok(morning.length === 1 && morning[0].to === '919000000002' &&
     /Abandoned Cart Alert/.test(morning[0].text.body),
    'morning tick: only the agent alert sent, customer not messaged');
}
// Cart abandoned 03:00 IST: due 03:30 (quiet), at 09:00 age 6h is
// inside the existing 6h grace, so the +30 message sends at 09:00.
await cart.ingestCheckouts([{ checkout_id: 'chk-early', customer_name: 'Early Cust',
  phone: '9000000010', items: [{ title: 'Photo Mug', quantity: 1 }],
  cart_value: 499, checkout_url: 'https://printwellco.in/checkout/10',
  abandoned_at: iso(ist('2027-01-03T03:00:00')), whatsapp_opt_in: true }]);
{
  const sendsBefore = graphSends.length;
  const quiet = await cart.runCartTick(ist('2027-01-03T03:34:00'));
  ok(quiet.quiet_hours === true && graphSends.length === sendsBefore,
    '03:00 IST cart: no +30 message at 03:34 IST');
  const counts = await cart.runCartTick(ist('2027-01-03T09:00:00'));
  const c = db.crm_abandoned_carts.find(x => x.checkout_id === 'chk-early');
  ok(counts.message_sent === 1 && c.message_status === 'sent' &&
     graphSends.slice(sendsBefore).some(s => s.to === '919000000010'),
    '03:00 IST cart: +30 message sent at 09:00 IST inside existing grace');
}

// ---- 4) Offer: night note saved, send blocked, morning retry works
{
  const c = db.crm_abandoned_carts.find(x => x.checkout_id === 'chk-night');
  const session = { uid: 2, name: 'Agent A', email: 'a@example.com', role: 'Agent' };
  const sendsBefore = graphSends.length;
  const night = await cart.sendOffer({ cartId: c.id, note: 'Called, wants offer',
    offerId: 'offer-1', session, nowMs: ist('2027-01-03T22:00:00') });
  ok(night.body.sent === false && night.body.reason === 'quiet_hours' &&
     graphSends.length === sendsBefore,
    'offer at 22:00 IST: not sent, reason quiet_hours');
  ok(c.agent_note === 'Called, wants offer' && c.offer_status === 'disabled',
    'offer at night: agent note saved, offer_status unclaimed for retry');
  db.crm_messages.push({ id: 900, phone: '+919000000009', sender: 'customer',
    body: 'hoodie chahiye', created_at: iso(ist('2027-01-04T08:00:00')) });
  const morning = await cart.sendOffer({ cartId: c.id, note: '',
    offerId: 'offer-1', session, nowMs: ist('2027-01-04T09:00:00') });
  ok(morning.body.sent === true &&
     graphSends.slice(sendsBefore).some(s => s.to === '919000000009'),
    'offer retry at 09:00 IST: sent');
}

// ---- 5) Audit invariants: Kiara inbound + manual reply not gated,
// no env bypass for quiet hours anywhere in api/
const read = (f) => readFileSync(new URL('../api/' + f, import.meta.url), 'utf8');
ok(!read('webhook.js').includes('isQuietHoursIST'),
  'webhook Kiara customer-initiated reply is NOT quiet-hours gated (24x7)');
ok(read('_send-message.js').includes('isQuietHoursIST') &&
   read('_send-message.js').includes('quiet_hours_deferred_send'),
  'manual send quiet-gated: proactive night send deferred + audit-logged, customer-initiated reply allowed');
ok(read('reminders.js').includes('isQuietHoursIST') &&
   read('_abandoned-cart.js').includes('isQuietHoursIST'),
  'scheduled/proactive paths (reminders + cart) are quiet-hours gated');
ok(read('reminders.js').includes('Internal reminders ONLY'),
  'follow-up reminders are internal-only (agent/admin numbers, never customer)');
const apiFiles = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js')).sort();
ok(['audit.js', 'auth.js', 'health.js', 'meta-backfill.js',
    'serviceability.js', 'subscribe.js', 'subscribe-page.js']
    .every(f => apiFiles.includes(f)),
  'env-bypass audit list is complete: all ' + apiFiles.length + ' api files');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(apiFiles.every(f => !/process\.env\.[A-Z_]*QUIET/.test(read(f))) &&
   !/process\.env\.[A-Z_]*QUIET/.test(html),
  'no env-var bypass can disable quiet hours (api/ + index.html)');


// ---- 6) Mid-tick 21:00 IST crossing: zero sends AND internal
// assignment / lead / follow-up / repair writes stop at the next
// step boundary; the morning tick completes them exactly once.
// The clock flips to 21:00 IST when a chosen fetch fires, simulating
// crossing during that await.
let crossed = false, flipOn = null;
const baseFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  if (flipOn && String(url).includes(flipOn)) crossed = true;
  return baseFetch(url, opts);
};
const crossingClock = (day, night) => () => crossed ? ist(night) : ist(day);
const armCrossing = (substr) => { crossed = false; flipOn = substr; };
const disarm = () => { crossed = false; flipOn = null; };
const cartRow = (row) => { db.crm_abandoned_carts.push({
  email: '', items: [{ title: 'Custom Hoodie', quantity: 1 }],
  item_summary: 'Custom Hoodie', cart_value: 975,
  checkout_url: 'https://printwellco.in/checkout/x',
  whatsapp_opt_in: true, offer_status: 'disabled', agent_note: '',
  lead_id: null, followup_id: null, ...row });
  return db.crm_abandoned_carts[db.crm_abandoned_carts.length - 1]; };
const leadFor = (id) => db.crm_leads.find(l => l.source_lead_id === 'cart:' + id);
const fuFor = (id) => db.crm_followups.find(f => (f.note || '').includes('[cart:' + id + ']'));

// 6a) Assignment crossing: flip during the converted-order lookup,
// before the assignment claim. Nothing internal is written at night.
{
  const c = cartRow({ id: 501, checkout_id: 'chk-cross-assign',
    customer_name: 'Cross Assign', phone: '+919000000011',
    abandoned_at: iso(ist('2027-01-05T20:20:00')),
    status: 'message_sent', message_status: 'sent', agent: null,
    followup_status: 'pending' });
  const sendsBefore = graphSends.length;
  armCrossing('crm_orders');
  const counts = await cart.runCartTick(
    crossingClock('2027-01-05T20:59:00', '2027-01-05T21:00:00'));
  disarm();
  ok(counts.assigned === 0 && counts.quiet_hours === true &&
     graphSends.length === sendsBefore,
    'crossing assignment tick: zero sends, quiet_hours reported');
  ok(!c.agent && c.status === 'message_sent' &&
     !leadFor('chk-cross-assign') && !fuFor('chk-cross-assign'),
    'crossing assignment: no agent/lead/follow-up written at night');
  const morning = await cart.runCartTick(ist('2027-01-06T09:00:00'));
  ok(morning.assigned === 1 && c.agent && leadFor('chk-cross-assign') &&
     fuFor('chk-cross-assign') &&
     graphSends.slice(sendsBefore).some(x => /Abandoned Cart Alert/.test(x.text.body)),
    'crossing assignment: completed once at 09:00 IST with agent alert');
}
// 6b) Stale-message crossing: skipped_late patch must not land at
// night; morning tick writes it (still no customer message).
{
  const c = cartRow({ id: 502, checkout_id: 'chk-cross-stale',
    customer_name: 'Cross Stale', phone: '+919000000012',
    abandoned_at: iso(ist('2027-01-06T13:00:00')),
    status: 'pending', message_status: 'pending', agent: 'Agent A',
    followup_status: 'assigned' });
  const sendsBefore = graphSends.length;
  armCrossing('crm_orders');
  await cart.runCartTick(
    crossingClock('2027-01-06T20:59:00', '2027-01-06T21:00:00'));
  disarm();
  ok(c.message_status === 'pending' && graphSends.length === sendsBefore,
    'crossing stale cart: no skipped_late write and no send at night');
  await cart.runCartTick(ist('2027-01-07T09:00:00'));
  ok(c.message_status === 'skipped_late' &&
     graphSends.length === sendsBefore,
    'crossing stale cart: skipped_late written at 09:00 IST, never sent');
}
// 6c) Repair crossing: flip on the broken-carts read; lead/follow-up
// recreation stops, morning repair completes it.
{
  const c = cartRow({ id: 503, checkout_id: 'chk-cross-repair',
    customer_name: 'Cross Repair', phone: '+919000000013',
    abandoned_at: iso(ist('2027-01-07T19:55:00')),
    assigned_at: iso(ist('2027-01-07T20:30:00')),
    status: 'assigned', message_status: 'sent', agent: 'Agent A',
    followup_status: 'pending' });
  const sendsBefore = graphSends.length;
  armCrossing('status=eq.assigned');
  const counts = await cart.runCartTick(
    crossingClock('2027-01-07T20:59:00', '2027-01-07T21:00:00'));
  disarm();
  ok(counts.quiet_hours === true && !leadFor('chk-cross-repair') &&
     !fuFor('chk-cross-repair') && graphSends.length === sendsBefore,
    'crossing repair: no lead/follow-up recreated at night');
  await cart.runCartTick(ist('2027-01-08T09:00:00'));
  ok(leadFor('chk-cross-repair') && fuFor('chk-cross-repair') &&
     c.lead_id && c.followup_id && c.followup_status === 'assigned',
    'crossing repair: lead + follow-up recreated at 09:00 IST');
}
// 6d) Claim crossing: claim taken before 21:00, flip during the
// inbound-context read; claim released to pending, zero sends.
{
  const c = cartRow({ id: 504, checkout_id: 'chk-cross-claim',
    customer_name: 'Cross Claim', phone: '+919000000014',
    abandoned_at: iso(ist('2027-01-08T20:25:00')),
    status: 'pending', message_status: 'pending', agent: 'Agent A',
    followup_status: 'assigned' });
  const sendsBefore = graphSends.length;
  armCrossing('crm_messages');
  await cart.runCartTick(
    crossingClock('2027-01-08T20:59:00', '2027-01-08T21:00:00'));
  disarm();
  ok(c.message_status === 'pending' && graphSends.length === sendsBefore,
    'crossing claim: released back to pending, zero sends at night');
}
// 6e) Reminders crossing: first send leaves before 21:00, second is
// withheld with no marker; response reports quiet_hours.
{
  for (const f of db.crm_followups) f.done = true;
  db.crm_followups.push(
    { id: 801, name: 'Cross One', agent: 'Agent A', note: 'first',
      time: iso(ist('2027-01-09T20:59:00')), done: false },
    { id: 802, name: 'Cross Two', agent: 'Agent A', note: 'second',
      time: iso(ist('2027-01-09T20:59:00')), done: false });
  const sendsBefore = graphSends.length;
  armCrossing('graph.facebook.com');
  const r = res();
  await reminders(cronReq, r,
    crossingClock('2027-01-09T20:59:00', '2027-01-09T21:00:00'));
  disarm();
  ok(r.body.sent === 1 && r.body.quiet_hours === true &&
     graphSends.length === sendsBefore + 1,
    'crossing reminders: one pre-21:00 send, then quiet, zero night sends');
  ok(/\[reminded:/.test(db.crm_followups.find(f => f.id === 801).note) &&
     db.crm_followups.find(f => f.id === 802).note === 'second',
    'crossing reminders: marker only for the sent one, withheld untouched');
}

// ---- 7) Offer route forced-password-change gate (F2) + manual
// agent send night behaviour as landed by the concurrent builder
// (Tarun 03:35 IST: proactive manual send at night is deferred and
// audit-logged; a reply to a customer message within 24h is allowed).
const cookieFor = (user) => { const r = res();
  assert.ok(issueSession(r, user, {}));
  return r.headers['Set-Cookie'].split(';')[0]; };
{
  const c = db.crm_abandoned_carts.find(x => x.checkout_id === 'chk-night');
  const noteBefore = c.agent_note, sendsBefore = graphSends.length;
  const cookie = cookieFor({ id: 2, name: 'Agent A',
    email: 'a@example.com', role: 'Agent', must_change_password: true });
  const r = res();
  await cart.default({ method: 'POST', query: { action: 'offer' },
    headers: { cookie },
    body: { cart_id: c.id, note: 'mcp note must not save', offer_id: 'offer-1' } },
    r, ist('2027-01-09T12:00:00'));
  ok(r.statusCode === 403 && r.body.must_change_password === true &&
     /set your own password first/.test(r.body.error),
    'offer route: must-change-password session gets 403 (db/_send-message pattern)');
  ok(c.agent_note === noteBefore && graphSends.length === sendsBefore,
    'offer route mcp gate: note not saved, nothing sent');
}
{
  db.crm_chats.push({ id: 601, phone: '+919000000020', agent: 'Agent A',
    status: 'Open', name: 'Night Manual' });
  const sendHandler = (await import('../api/_send-message.js')).default;
  const cookie = cookieFor({ id: 2, name: 'Agent A',
    email: 'a@example.com', role: 'Agent' });
  const sendReq = (text) => ({ method: 'POST', query: {},
    headers: { cookie }, body: { phone: '+919000000020', text } });
  // Proactive at night (customer has not messaged): deferred, no send.
  let sendsBefore = graphSends.length;
  let r = res();
  await sendHandler(sendReq('Proactive night pitch'), r,
    ist('2027-01-09T22:30:00'));
  ok(r.statusCode === 409 && r.body.quiet_hours === true &&
     r.body.deferred === true && graphSends.length === sendsBefore &&
     !db.crm_messages.some(m => m.body === 'Proactive night pitch'),
    'manual proactive send at 22:30 IST: deferred, nothing sent or recorded');
  ok(db.crm_audit_log.some(a => a.action === 'quiet_hours_deferred_send'),
    'manual proactive night send: deferral audit-logged for admin');
  // Customer-initiated within 24h: reply at night is allowed.
  db.crm_messages.push({ id: 950, phone: '+919000000020',
    sender: 'customer', body: 'price batao',
    created_at: iso(ist('2027-01-09T21:00:00')) });
  sendsBefore = graphSends.length;
  r = res();
  await sendHandler(sendReq('Manual night reply'), r,
    ist('2027-01-09T22:30:00'));
  ok(r.statusCode === 200 && r.body.ok === true &&
     graphSends.slice(sendsBefore).some(x => x.to === '919000000020' &&
       x.text.body === 'Manual night reply'),
    'manual reply at 22:30 IST to customer message within 24h: sent');
  ok(db.crm_messages.some(m => m.sender === 'agent' &&
     m.body === 'Manual night reply'),
    'manual night reply recorded as agent message (Mark Done gate unchanged)');
}

// ---- 8) Browser-tab alerts (F1): extract the real index.html code
// and run it in a vm with stubbed DOM/storage/clock.
{
  ok(html.includes('function alertSound(){if(isQuietHoursIST())return;'),
    'browser: alertSound (sound+vibration, new-lead calls) is quiet-gated');
  ok((html.match(/alertSound\(\)/g) || []).length >= 3,
    'browser: autoSync30/rtPoll new-lead sounds go through gated alertSound');
  const seg = (start, end) => { const a = html.indexOf(start);
    assert.ok(a >= 0, 'segment start ' + start);
    const b = html.indexOf(end, a); assert.ok(b > a, 'segment end ' + end);
    return html.slice(a, b); };
  let fakeNow = ist('2027-01-09T22:00:00');
  class FakeDate extends Date { static now() { return fakeNow; } }
  const store = new Map([['pwc_user', 'Agent A'], ['pwc_role', 'Agent']]);
  const alertbar = { style: {}, textContent: '' };
  let notif = 0, vibrate = 0, osc = 0, rendered = 0;
  const fus = [{ id: 71, name: 'Night FU', agent: 'Agent A',
    time: iso(ist('2027-01-09T21:55:00')), done: false }];
  const sandbox = { console, setTimeout: () => 0, Date: FakeDate,
    localStorage: { getItem: k => store.has(k) ? store.get(k) : null,
      setItem: (k, v) => store.set(k, String(v)) },
    navigator: { vibrate: () => { vibrate++; } },
    document: { getElementById: () => alertbar },
    fuData: () => fus, parseFuTime: v => Date.parse(v),
    renderFu: () => { rendered++; } };
  sandbox.window = sandbox;
  sandbox.Notification = class { constructor() { notif++; } };
  sandbox.Notification.permission = 'granted';
  sandbox.AudioContext = class {
    constructor() { this.destination = {}; }
    createOscillator() { return { connect() {}, frequency: {},
      start() { osc++; }, stop() {} }; }
    createGain() { return { connect() {}, gain: {} }; }
  };
  vm.createContext(sandbox);
  vm.runInContext(seg('function isQuietHoursIST', 'document.addEventListener'), sandbox);
  vm.runInContext(seg('function alertsOn()', 'document.addEventListener'), sandbox);
  vm.runInContext(seg('function alertSound()', 'async function editFuTab'), sandbox);
  vm.runInContext(seg('checkFu=function(){', '/* sound/vibration only'), sandbox);
  vm.runInContext(seg('var _showAlertBase', '/* ---------- duplicate'), sandbox);
  ok(sandbox.isQuietHoursIST(ist('2027-01-09T20:59:00')) === false &&
     sandbox.isQuietHoursIST(ist('2027-01-09T21:00:00')) === true &&
     sandbox.isQuietHoursIST(ist('2027-01-10T08:59:00')) === true &&
     sandbox.isQuietHoursIST(ist('2027-01-10T09:00:00')) === false,
    'browser helper boundaries 20:59/21:00/08:59/09:00 IST match server');
  sandbox.checkFu(); // 22:00 IST, follow-up overdue
  ok(notif === 0 && vibrate === 0 && osc === 0,
    'browser checkFu at 22:00 IST: no Notification, vibration or sound');
  ok(!store.has('pwc_fu_alerted') && rendered >= 1,
    'browser checkFu at night: no alerted marker set, silent refresh runs');
  sandbox.alertSound(); // new-lead path (autoSync30 / rtPoll)
  ok(vibrate === 0 && osc === 0,
    'browser new-lead alertSound at night: silent');
  sandbox.showAlert('Night test');
  ok(alertbar.style.display === 'block' && notif === 0 && osc === 0,
    'browser showAlert at night: silent in-page bar only, no Notification/sound');
  fakeNow = ist('2027-01-10T09:00:00');
  sandbox.checkFu(); // first check at/after 09:00 IST must fire
  const alerted = JSON.parse(store.get('pwc_fu_alerted') || '{}');
  ok(notif >= 1 && vibrate >= 1 && osc >= 1 && alerted.id71 && alerted.id71.esc,
    'browser checkFu at 09:00 IST: overdue alert fires with sound+Notification, marker set');
}

console.log('ALL QUIET-HOURS TESTS PASSED (' + n + ' checks)');
