// Batch-local tests (2027-01-02): orders read-only, rights server
// enforcement, server note/call append, duplicate-phone leak,
// must_change_password, admin activity timeline, webhook rewrite,
// subscribe ids/token. No network: fetch is stubbed.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
delete process.env.AUTH_MODE;

const lib = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const auditHandler = (await import('../api/audit.js')).default;
const { buildTimeline, parseNoteEntries } = await import('../api/_activity.js');
const subscribeHandler = (await import('../api/subscribe.js')).default;

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; console.log('PASS', m); };
function mockRes() {
  return { statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; } };
}
function cookieFor(user) {
  const r = mockRes();
  assert.ok(lib.issueSession(r, user, {}));
  return r.headers['Set-Cookie'].split(';')[0];
}
const admin = { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin' };
const mansi = { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent' };
const jasmeet = { id: 3, name: 'Jasmeet', email: 'jasmeet@example.com', role: 'Agent' };
const adminCookie = cookieFor(admin);
const mansiCookie = cookieFor(mansi);
const jasmeetCookie = cookieFor(jasmeet);

let route = () => ({ ok: true, status: 200, body: [] });
let calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || 'GET',
    body: opts.body ? JSON.parse(opts.body) : null,
    headers: opts.headers || {} };
  calls.push(call);
  const r = route(call);
  return { ok: r.ok, status: r.status,
    text: async () => JSON.stringify(r.body ?? null),
    json: async () => r.body };
};
const req = (method, query, cookie, body) =>
  ({ method, query, headers: { cookie }, body });

// 1) vercel.json webhook rewrite + function cap
{
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  ok(v.rewrites.some(r => r.source === '/webhook' && r.destination === '/api/webhook'),
    '/webhook rewrites to /api/webhook');
}
// 2) Default rights: missing keys default on, explicit false kept
{
  const r = lib.withDefaultAgentRights(JSON.stringify({ edit_status: false }));
  ok(r.add_lead && r.edit_notes && r.edit_status === false &&
     r.assign_agent === false && r.assign.department === 'General',
    'default agent rights auto-setup, explicit false preserved');
  ok(lib.agentHasRight(null, 'edit_notes') &&
     !lib.agentHasRight({ edit_notes: false }, 'edit_notes'),
    'agentHasRight defaults + explicit deny');
}
// 3) Orders: agent GET ok, POST/PATCH/DELETE 403
{
  route = () => ({ ok: true, status: 200, body: [{ id: 1, order_no: '#SE1' }] });
  let r = mockRes();
  await dbHandler(req('GET', { table: 'crm_orders' }, mansiCookie), r);
  ok(r.statusCode === 200, 'agent reads Shopify orders');
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    r = mockRes();
    await dbHandler(req(method, { table: 'crm_orders', id: '1' }, mansiCookie, { total: 5 }), r);
    assert.equal(r.statusCode, 403, method);
  }
  ok(true, 'agent order writes/deletes blocked server-side');
}
// 4) Rights enforced: agent without edit_status cannot PATCH status;
//    append_note stamps author from session; notes rewrite denied.
{
  const lead = { id: 9, agent: 'Mansi', name: 'Cust', notes: '[old] Note: hi — by Mansi' };
  route = (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET') {
      return { ok: true, status: 200, body: [{ rights: JSON.stringify({ edit_status: false, edit_notes: true }) }] };
    }
    if (c.method === 'GET') return { ok: true, status: 200, body: [lead] };
    if (c.method === 'PATCH') return { ok: true, status: 200, body: [{ ...lead, ...c.body }] };
    return { ok: true, status: 200, body: [] };
  };
  let r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { status: 'Lost' }), r);
  ok(r.statusCode === 403, 'edit_status=false enforced server-side');
  calls = []; r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { append_call: { disposition: 'Connected — price quoted', summary: '50 hoodies, rate bheja' } }), r);
  const patch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_leads'));
  ok(r.statusCode === 200 && /Call: Connected — price quoted — Baat: 50 hoodies/.test(patch.body.notes) &&
     patch.body.notes.endsWith('— by Mansi') && patch.body.notes.startsWith(lead.notes),
    'call/baat server-appended with session author + IST stamp');
  r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { notes: 'rewritten history' }), r);
  ok(r.statusCode === 403, 'notes history rewrite denied (append-only)');
}
// 5) Duplicate-phone leak: Mansi chat + Unassigned duplicate same
//    customer -> Jasmeet sees neither chat nor messages, claim denied.
{
  const chats = [
    { id: 1, phone: '+919876543210', agent: 'Mansi', name: 'Cust', status: 'Open' },
    { id: 2, phone: '9876543210', agent: '', name: 'Cust', status: 'Open' },
    { id: 3, phone: '+919111111111', agent: '', name: 'Pool', status: 'Open' },
  ];
  const messages = [
    { id: 1, phone: '+919876543210', sender: 'agent', agent: 'Mansi', body: 'secret reply' },
    { id: 2, phone: '+919111111111', sender: 'customer', agent: '', body: 'pool hi' },
  ];
  route = (c) => {
    if (c.url.includes('crm_chats') && c.method === 'GET') {
      let rows = chats;
      if (c.url.includes('agent=eq.Jasmeet')) rows = [];
      else if (c.url.includes('agent=eq.')) rows = chats.filter(x => x.agent === '');
      else if (c.url.includes('agent=is.null')) rows = [];
      else if (c.url.includes('id=eq.2')) rows = [chats[1]];
      return { ok: true, status: 200, body: rows };
    }
    if (c.url.includes('crm_messages')) {
      const m = c.url.match(/phone=in\.\(([^)]*)\)/);
      const phones = m ? decodeURIComponent(m[1]).split(',') : [];
      return { ok: true, status: 200,
        body: messages.filter(x => phones.includes(x.phone)) };
    }
    return { ok: true, status: 200, body: [] };
  };
  let r = mockRes();
  await dbHandler(req('GET', { table: 'crm_chats' }, jasmeetCookie), r);
  ok(r.statusCode === 200 && r.body.length === 1 && r.body[0].id === 3,
    'duplicate unassigned chat hidden from other agent');
  r = mockRes();
  await dbHandler(req('GET', { table: 'crm_messages' }, jasmeetCookie), r);
  ok(r.statusCode === 200 && !JSON.stringify(r.body).includes('secret reply'),
    'duplicate-phone thread never leaks to other agent');
  r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_chats', id: '2' }, jasmeetCookie,
    { claim: true }), r);
  ok(r.statusCode === 409, 'claiming duplicate of another agent chat denied');
}
// 6) must_change_password session cannot write; create sets flag+rights
{
  const mcpCookie = cookieFor({ ...mansi, must_change_password: true });
  route = () => ({ ok: true, status: 200, body: [] });
  let r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '1' }, mcpCookie,
    { status: 'Lost' }), r);
  ok(r.statusCode === 403 && r.body.must_change_password,
    'temporary-password session blocked from CRM writes');
  calls = [];
  route = (c) => c.method === 'POST' && c.url.includes('crm_users')
    ? { ok: true, status: 201, body: [{ id: 7, ...c.body }] }
    : { ok: true, status: 200, body: [] };
  r = mockRes();
  await dbHandler(req('POST', { table: 'crm_users' }, adminCookie,
    { name: 'NewAgent', email: 'new@example.com', pass: 'temporary1', role: 'Agent' }), r);
  const ins = calls.find(c => c.method === 'POST' && c.url.includes('crm_users') &&
    !c.url.includes('crm_audit'));
  const rights = JSON.parse(ins.body.rights);
  ok(r.statusCode === 201 && ins.body.must_change_password === true &&
     rights.add_lead && rights.assign.department === 'General',
    'new agent auto rights + must_change_password on create');
}
// 7) Activity timeline merge + admin-only endpoint
{
  const items = buildTimeline({
    leads: [{ id: 1, name: 'Cust', phone: '+919876543210', agent: 'Mansi',
      notes: '[02 Jan 2027, 10:00 am IST] Note: rate bheja — by Mansi\n' +
             '[02 Jan 2027, 11:00 am IST] Call: Connected — Baat: 50 pcs — by Mansi' }],
    messages: [
      { id: 1, phone: '9876543210', sender: 'customer', body: 'price?', created_at: '2027-01-02T05:00:00Z' },
      { id: 2, phone: '+919876543210', sender: 'kiara', body: 'Hello', created_at: '2027-01-02T05:01:00Z' },
      { id: 3, phone: 'fb:123', sender: 'agent', agent: 'Mansi', body: 'fb reply', created_at: '2027-01-02T06:00:00Z' },
    ],
    chats: [{ id: 1, phone: '+919876543210', agent: 'Mansi', name: 'Cust' },
            { id: 2, phone: 'fb:123', agent: 'Mansi', name: 'FB Cust' }],
    followups: [{ id: 1, name: 'Cust', phone: '+919876543210', agent: 'Mansi',
      note: 'call karo [reminded:2027-01-02T04:55:00Z]', done: true,
      created_at: '2027-01-01T00:00:00Z', done_at: '2027-01-02T07:00:00Z',
      time: '2027-01-02T05:00:00Z' }],
    audit: [{ id: 1, action: 'kiara_test_chat', actor_role: 'Admin',
      created_at: '2027-01-02T08:00:00Z', detail: { preview: 'dummy' } }],
    carts: [],
  }, { agent: 'Mansi' });
  const kinds = items.map(i => i.kind);
  ok(kinds.includes('note') && kinds.includes('call') &&
     items.some(i => i.label.startsWith('Kiara')) &&
     items.some(i => i.channel === 'Facebook') &&
     items.some(i => i.label === 'Follow-up done') &&
     items.some(i => i.label === 'Follow-up reminded'),
    'timeline merges note/call/chat/Kiara/FB/follow-up history');
  ok(!JSON.stringify(items).includes('9876543210') &&
     !JSON.stringify(items).includes('fb:123'),
    'timeline masks phone and channel ids');
  const testItems = buildTimeline({ audit: [{ id: 1, action: 'kiara_test_chat',
    created_at: '2027-01-02T08:00:00Z', detail: { preview: 'dummy' } }] }, {});
  ok(testItems[0].test && /preview only/.test(testItems[0].label),
    'Kiara test chat labelled preview');
  ok(parseNoteEntries('[02 Jan 2027, 10:00 am IST] Note: x — by Mansi')[0].at ===
     '2027-01-02T04:30:00.000Z', 'IST note stamp parsed to UTC');
  route = () => ({ ok: true, status: 200, body: [] });
  let r = mockRes();
  await auditHandler(req('GET', { activity: '1' }, mansiCookie), r);
  ok(r.statusCode === 403, 'activity timeline admin-only server-side');
  r = mockRes();
  await auditHandler(req('POST', { activity: '1' }, adminCookie, { test: true }), r);
  ok(r.statusCode === 200 && r.body.sent === false && /preview only/.test(r.body.label),
    'Kiara test recorded as preview, nothing sent');
}
// 8) Subscribe: ids deduped/validated, system token preferred, no leak
{
  process.env.WHATSAPP_ACCOUNT_IDS = '111, 222,111,abc';
  process.env.WHATSAPP_SYSTEM_TOKEN = 'system-token-value';
  delete process.env.PAGE_ACCESS_TOKEN;
  ok(JSON.stringify(lib.whatsappAccountIds()) === '["111","222"]',
    'WHATSAPP_ACCOUNT_IDS parsed/deduped/validated');
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('graph.facebook.com')) seen.push({ url: String(url), auth: opts.headers.Authorization });
    return { ok: true, status: 200, text: async () => '[]',
      json: async () => ({ data: [{ subscribed_fields: ['messages'] }] }) };
  };
  const r = mockRes();
  await subscribeHandler({ method: 'POST', headers: { cookie: adminCookie },
    body: { check: true } }, r);
  globalThis.fetch = realFetch;
  ok(r.statusCode === 200 && seen.length === 2 &&
     seen.every(x => x.auth === 'Bearer system-token-value') &&
     r.body['111'].missing_fields.includes('smb_message_echoes') &&
     !JSON.stringify(r.body).includes('system-token-value'),
    'subscribe check uses system token, reports missing fields, no token leak');
  delete process.env.WHATSAPP_ACCOUNT_IDS;
  delete process.env.WHATSAPP_SYSTEM_TOKEN;
}
// 9) UI strings
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  ok(html.includes('id="mypassword"') && html.includes('id="mcpwin"') &&
     html.includes('Set Your Own Password') &&
     html.includes('Admin Activity Timeline') &&
     html.includes('Business Generated') &&
     html.includes('read-only for agents') &&
     html.includes('append_call') && html.includes('le_baat') &&
     html.includes('chatAgentFilter'),
    'UI: password, activity, revenue, orders, baat, inbox filter present');
}
console.log('\nAll ' + passed + ' batch-local tests passed.');
