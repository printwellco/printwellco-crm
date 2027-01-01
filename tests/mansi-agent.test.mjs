// New-agent (Mansi) fix tests — no network, fetch is an in-memory fake
// PostgREST. Run: node tests/mansi-agent.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
delete process.env.AUTH_MODE;

const { planUnassignedDistribution, chooseAgent } = await import('../api/_lead.js');
const { hashPassword, issueSession } = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const authHandler = (await import('../api/auth.js')).default;

const A = (name, department = 'General', weight = 1, daily_cap = 0) =>
  ({ name, department, weight, daily_cap });
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('PASS', msg); };

// ---- Pure planner ---------------------------------------------------------
// 181 unassigned leads, existing agent with workload, new agent Mansi at 0:
// everything distributes, Mansi gets her fair share, admin gets nothing.
{
  const leads = Array.from({ length: 181 }, (_, i) => ({
    id: i + 1, agent: '', status: 'New', phone: '+9190000' + String(10000 + i),
    campaign: 'Hoodies', requirement: 'staff hoodies' }));
  const plan = planUnassignedDistribution({
    agents: [A('Jasmeet'), A('Mansi')], leads, followups: [], chats: [], carts: [],
    workload: { Jasmeet: 20 }, todayCounts: {} });
  assert.equal(plan.leads.length, 181);
  const mansi = plan.leads.filter(l => l.agent === 'Mansi').length;
  // Balance open workload: Jasmeet 20 + x, Mansi 181 - x -> near equal totals.
  ok(mansi >= 95 && mansi <= 105, '181 backlog distributes, new agent balanced (' + mansi + ')');
  ok(plan.leads.every(l => ['Jasmeet', 'Mansi'].includes(l.agent)), 'admin never assigned');
  assert.equal(plan.remaining.leads, 0);
}
// Department first, then General, cap respected via capCounts (not workload).
{
  const plan = planUnassignedDistribution({
    agents: [A('Hood', 'Hoodies'), A('Gen'), A('Mansi', 'General', 1, 1)],
    leads: [
      { id: 1, agent: '', status: 'New', phone: '+919111111111', campaign: 'Hoodies' },
      { id: 2, agent: 'Tarun', status: 'New', phone: '+919222222222', campaign: 'General enquiry' },
      { id: 3, agent: 'RemovedAgent', status: 'New', phone: '+919333333333', campaign: 'General enquiry' },
      { id: 4, agent: '', status: 'New', phone: '+919444444444', campaign: 'General enquiry' },
    ],
    followups: [], chats: [], carts: [], workload: {}, todayCounts: {} });
  const byId = Object.fromEntries(plan.leads.map(l => [l.id, l.agent]));
  assert.equal(byId[1], 'Hood', 'hoodie lead to Hoodies agent');
  ok(byId[2] && byId[3], 'admin-held and orphan leads redistribute');
  const mansiCount = plan.leads.filter(l => l.agent === 'Mansi').length;
  ok(mansiCount <= 1, 'daily cap respected in backfill');
  // chooseAgent: workload high but cap-count low still eligible.
  assert.equal(chooseAgent([A('x', 'General', 1, 5)], { x: 99 }, 'General', { x: 0 }), 'x');
  assert.equal(chooseAgent([A('x', 'General', 1, 5)], { x: 0 }, 'General', { x: 5 }), '');
  console.log('PASS department/admin-held/orphan/capCounts');
  passed++;
}
// Linked follow-up + chat follow the lead agent; closed chat / done
// follow-up skipped; standalone follow-up + cart go through the engine.
{
  const plan = planUnassignedDistribution({
    agents: [A('Mansi')],
    leads: [{ id: 1, agent: '', status: 'New', phone: '+919876543210', campaign: 'Hoodies' }],
    followups: [
      { id: 11, agent: '', phone: '+919876543210', name: 'Cust', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 12, agent: 'Tarun', phone: '+919999999999', name: 'Other', done: false, time: '2027-01-01T00:00:00Z' },
      { id: 13, agent: '', phone: '+919876543210', name: 'Cust', done: true, time: '2027-01-01T00:00:00Z' },
    ],
    chats: [
      { id: 21, agent: '', phone: '+919876543210', status: 'Needs Human', last_message: 'price?' },
      { id: 22, agent: '', phone: '+918888888888', status: 'Closed', last_message: 'STOP' },
      { id: 23, agent: null, phone: '+917777777777', status: 'Open', last_message: 'hi' },
    ],
    carts: [{ id: 31, agent: null, status: 'pending', followup_status: 'no_agent',
      phone: '+916666666666', item_summary: 'Hoodie' }],
    workload: {}, todayCounts: {} });
  assert.deepEqual(plan.followups.map(f => f.id).sort(), [11, 12]);
  ok(plan.followups.every(f => f.agent === 'Mansi'), 'follow-ups assigned incl. admin-held');
  assert.deepEqual(plan.chats.map(c => c.id).sort(), [21, 23]);
  ok(plan.chats.every(c => c.agent === 'Mansi'), 'open unassigned chats assigned, Closed skipped');
  assert.equal(plan.carts.length, 1);
  assert.equal(plan.carts[0].from, null);
  console.log('PASS linked followup/chat, cart, closed/done skipped');
  passed++;
}
// Cap-limited run: open newest first, Lost never eats cap ahead of open work.
{
  const plan = planUnassignedDistribution({
    agents: [A('Mansi', 'General', 1, 2)],
    leads: [
      { id: 1, agent: '', status: 'Lost', phone: '+919111111111' },
      { id: 2, agent: '', status: 'New', phone: '+919222222222' },
      { id: 3, agent: '', status: 'New', phone: '+919333333333' },
    ],
    followups: [], chats: [], carts: [], workload: {}, todayCounts: {} });
  assert.deepEqual(plan.leads.map(l => l.id).sort(), [2, 3]);
  assert.equal(plan.remaining.leads, 1);
  console.log('PASS cap run prioritises open newest leads');
  passed++;
}
// No agents: nothing assigned, remaining reported.
{
  const plan = planUnassignedDistribution({ agents: [],
    leads: [{ id: 1, agent: '' }], followups: [], chats: [], carts: [] });
  assert.equal(plan.leads.length, 0);
  assert.equal(plan.remaining.leads, 1);
  console.log('PASS no agents -> no assignment');
  passed++;
}

// Reviewer fixes: eligible anchors only, duplicate chats one agent,
// NULL agent preserved in plan (PostgREST eq. never matches NULL).
{
  const chat = [{ id: 41, agent: '', phone: '+919876543210', status: 'Open', last_message: 'hi' }];
  // Planted agent lead excluded from anchors: chat goes by workload
  // (tie -> first agent), NOT to the planter.
  let plan = planUnassignedDistribution({
    agents: [A('Other'), A('Planter')], leads: [], anchors: [],
    followups: [], chats: chat, carts: [], workload: {}, todayCounts: {} });
  assert.equal(plan.chats[0].agent, 'Other', 'planted lead cannot pull chat');
  plan = planUnassignedDistribution({
    agents: [A('Other'), A('Planter')], leads: [],
    anchors: [{ phone: '+919876543210', agent: 'Planter' }],
    followups: [], chats: chat, carts: [], workload: {}, todayCounts: {} });
  assert.equal(plan.chats[0].agent, 'Planter', 'eligible anchor pulls chat');
  plan = planUnassignedDistribution({
    agents: [A('A1'), A('A2')], leads: [], followups: [], carts: [],
    chats: [
      { id: 42, agent: '', phone: '+919876543210', status: 'Open', last_message: 'hi' },
      { id: 43, agent: null, phone: '919876543210', status: 'Open', last_message: 'hi again' },
    ], workload: {}, todayCounts: {} });
  assert.equal(plan.chats.length, 2);
  assert.equal(plan.chats[0].agent, plan.chats[1].agent,
    'duplicate chats same customer -> one agent');
  assert.equal(plan.chats[1].from, null, 'NULL agent preserved as from=null');
  plan = planUnassignedDistribution({
    agents: [A('Mansi')],
    leads: [{ id: 44, agent: null, status: 'New', phone: '+919111111111' }],
    followups: [{ id: 45, agent: null, phone: '+919222222222', done: false, time: '2027-01-02T00:00:00Z' }],
    chats: [], carts: [], workload: {}, todayCounts: {} });
  assert.equal(plan.leads[0].from, null, 'NULL lead from=null');
  assert.equal(plan.followups[0].from, null, 'NULL follow-up from=null');
  console.log('PASS reviewer: anchors / duplicate chats / NULL from');
  passed++;
}

// ---- Integration: in-memory fake PostgREST --------------------------------
const now = new Date().toISOString();
const tables = {
  crm_users: [
    { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin', rights: '{}' },
    { id: 2, name: 'Jasmeet', email: 'jasmeet@example.com', role: 'Agent', rights: '{}' },
    { id: 3, name: 'Mansi', email: 'mansi@example.com', role: 'Agent', rights: '{}',
      pass_hash: hashPassword('mansi-pass-123') },
  ],
  crm_leads: Array.from({ length: 10 }, (_, i) => ({
    id: i + 1, name: 'Lead ' + (i + 1), phone: '+9190000000' + String(10 + i),
    agent: '', status: 'New', campaign: 'Hoodies', requirement: 'hoodies',
    created_at: now, source: 'Meta' })),
  crm_followups: [
    { id: 1, name: 'Lead 1 (+919000000010)', phone: '+919000000010', agent: '',
      done: false, time: now, note: 'New Meta lead', created_at: now },
    { id: 2, name: 'Admin held', phone: '+919555555555', agent: 'Tarun',
      done: false, time: now, note: 'call', created_at: now },
  ],
  crm_chats: [
    { id: 1, name: 'Mine', phone: '+919111111111', agent: 'Mansi', status: 'Open', last_message: 'hi', updated_at: now },
    { id: 2, name: 'Pool', phone: '+919222222222', agent: '', status: 'Needs Human', last_message: 'price?', updated_at: now },
    { id: 3, name: 'Other', phone: '+919333333333', agent: 'Jasmeet', status: 'Open', last_message: 'secret', updated_at: now },
    { id: 4, name: 'PoolNull', phone: '+919444444444', agent: null, status: 'Open', last_message: 'hello', updated_at: now },
  ],
  crm_messages: [
    { id: 1, phone: '+919222222222', sender: 'customer', agent: '', body: 'price?', created_at: now },
    { id: 2, phone: '+919333333333', sender: 'customer', agent: 'Jasmeet', body: 'other secret', created_at: now },
  ],
  crm_abandoned_carts: [
    { id: 1, checkout_id: 'chk1', customer_name: 'Cart Cust', phone: '+919666666666',
      email: '', item_summary: 'Hoodie', cart_value: 975, agent: null,
      status: 'pending', followup_status: 'no_agent', followup_id: null,
      abandoned_at: new Date(Date.now() - 60 * 60000).toISOString() },
  ],
  crm_audit_log: [],
};
let seq = 1000;
function match(row, params) {
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    const val = row[k];
    if (v === 'is.null') { if (val !== null && val !== undefined) return false; }
    else if (v.startsWith('eq.')) { if (String(val ?? '') !== v.slice(3)) return false; }
    else if (v.startsWith('in.(')) {
      if (!v.slice(4, -1).split(',').includes(String(val))) return false;
    } else if (v.startsWith('ilike.')) {
      const needle = v.slice(6).replace(/\*/g, '').toLowerCase();
      if (!String(val ?? '').toLowerCase().includes(needle)) return false;
    } else if (v.startsWith('gte.')) { if (String(val ?? '') < v.slice(4)) return false; }
    else if (v.startsWith('lte.')) { if (String(val ?? '') > v.slice(4)) return false; }
  }
  return true;
}
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const reply = (status, body) => ({ ok: status < 300, status,
    text: async () => JSON.stringify(body), json: async () => body });
  if (u.includes('graph.facebook.com')) {
    return reply(200, { messages: [{ id: 'wamid.test1' }] });
  }
  const [path, qs] = u.split('?');
  const table = path.split('/rest/v1/')[1];
  const params = new URLSearchParams(qs || '');
  const rows = tables[table] || (tables[table] = []);
  const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  if (method === 'GET') {
    let out = rows.filter(r => match(r, params));
    if (params.get('order') === 'id.desc') out = out.slice().sort((a, b) => b.id - a.id);
    return reply(200, out.slice(0, Number(params.get('limit') || 1000)));
  }
  if (method === 'POST') {
    if (params.get('on_conflict') === 'source_lead_id' &&
        rows.some(r => r.source_lead_id === body.source_lead_id)) {
      return reply(201, []);
    }
    const row = { id: ++seq, created_at: now, ...body };
    rows.push(row);
    return reply(201, [row]);
  }
  if (method === 'PATCH') {
    const hit = rows.filter(r => match(r, params));
    hit.forEach(r => Object.assign(r, body));
    return reply(200, hit);
  }
  if (method === 'DELETE') {
    tables[table] = rows.filter(r => !match(r, params));
    return reply(200, []);
  }
  return reply(405, {});
};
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
const mansiCookie = cookieFor({ id: 3, email: 'mansi@example.com', name: 'Mansi', role: 'Agent' });
const adminCookie = cookieFor({ id: 1, email: 'admin@example.com', name: 'Tarun', role: 'Admin' });

// Agent inbox scope BEFORE distribution: own + unassigned, never Jasmeet's.
{
  const r = mockRes();
  await dbHandler({ method: 'GET', query: { table: 'crm_chats' },
    headers: { cookie: mansiCookie } }, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.map(c => c.id).sort(), [1, 2, 4],
    'agent sees own + unassigned chats only');
  const m = mockRes();
  await dbHandler({ method: 'GET', query: { table: 'crm_messages' },
    headers: { cookie: mansiCookie } }, m);
  ok(!m.body.some(x => x.body === 'other secret'),
    'other agent messages never leak to agent');
  ok(m.body.some(x => x.body === 'price?'), 'unassigned chat thread visible');
}
// Claim: unassigned wins, other agent's chat 409, non-claim write still 403.
{
  let r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '2' },
    headers: { cookie: mansiCookie }, body: { claim: true } }, r);
  assert.equal(r.statusCode, 200, 'claim unassigned chat');
  assert.equal(tables.crm_chats.find(c => c.id === 2).agent, 'Mansi');
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '3' },
    headers: { cookie: mansiCookie }, body: { claim: true } }, r);
  assert.equal(r.statusCode, 409, 'cannot claim another agent chat');
  assert.equal(tables.crm_chats.find(c => c.id === 3).agent, 'Jasmeet');
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '1' },
    headers: { cookie: mansiCookie }, body: { status: 'Closed' } }, r);
  assert.equal(r.statusCode, 403, 'agent chat write (non-claim) still 403');
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '4' },
    headers: { cookie: mansiCookie }, body: { claim: true, agent: 'Jasmeet' } }, r);
  assert.equal(r.statusCode, 403, 'claim with extra fields rejected');
  // Whitespace-agent chat is unassigned and claimable (exact-value guard).
  tables.crm_chats.push({ id: 5, name: 'Space', phone: '+919000000005',
    agent: '  ', status: 'Open', last_message: 'hi', updated_at: now });
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '5' },
    headers: { cookie: mansiCookie }, body: { claim: true } }, r);
  assert.equal(r.statusCode, 200, 'claim whitespace-agent chat');
  console.log('PASS claim guard: win / 409 steal / 403 fake write');
  passed++;
}
// Login distribution: Mansi sign-in distributes backlog (leads split with
// Jasmeet, follow-ups, remaining pool chat, stuck cart + lead + follow-up).
{
  const r = mockRes();
  await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.9.9.9' },
    body: { action: 'login', email: 'mansi@example.com', password: 'mansi-pass-123' } }, r);
  assert.equal(r.statusCode, 200, 'Mansi login');
  ok(r.body.distribution && r.body.distribution.leads >= 10,
    'login distributed leads: ' + JSON.stringify(r.body.distribution));
  const mansiLeads = tables.crm_leads.filter(l => l.agent === 'Mansi');
  ok(mansiLeads.length >= 4, 'Mansi has leads after login (' + mansiLeads.length + ')');
  ok(tables.crm_leads.every(l => l.agent && l.agent !== 'Tarun'),
    'no lead left unassigned or with admin');
  ok(tables.crm_followups.filter(f => !f.done).every(f => f.agent),
    'pending follow-ups all assigned');
  const cart = tables.crm_abandoned_carts[0];
  ok(cart.agent && cart.status === 'assigned' && cart.followup_id && cart.lead_id,
    'stuck cart assigned with lead + follow-up');
  assert.equal(tables.crm_chats.find(c => c.id === 3).agent, 'Jasmeet',
    'other agent chat untouched by distribution');
  // Agent-scoped dashboard data now non-empty for Mansi.
  const lr = mockRes();
  await dbHandler({ method: 'GET', query: { table: 'crm_leads' },
    headers: { cookie: mansiCookie } }, lr);
  ok(lr.body.length >= 4 && lr.body.every(l => l.agent === 'Mansi'),
    'Mansi lead list scoped to her assigned leads');
  const cr = mockRes();
  await dbHandler({ method: 'GET', query: { table: 'crm_abandoned_carts' },
    headers: { cookie: mansiCookie } }, cr);
  ok(Array.isArray(cr.body), 'carts endpoint returns array for agent');
}
// Idempotent: second login moves nothing.
{
  const before = JSON.stringify(tables.crm_leads.map(l => [l.id, l.agent]));
  const r = mockRes();
  await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.9.9.10' },
    body: { action: 'login', email: 'mansi@example.com', password: 'mansi-pass-123' } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(JSON.stringify(tables.crm_leads.map(l => [l.id, l.agent])), before);
  console.log('PASS distribution idempotent on re-login');
  passed++;
}
// Send-message auto-claim: unassigned chat reply claims; other agent denied.
{
  tables.crm_chats.push({ id: 50, name: 'Pool2', phone: '+919777777777',
    agent: '', status: 'Open', last_message: 'hi', updated_at: now });
  // Customer-initiated inbound within 24h: manual reply is allowed
  // even during quiet hours (proactive night sends are deferred).
  tables.crm_messages.push({ id: 500, phone: '9777777777', sender: 'customer',
    agent: '', body: 'hi', created_at: new Date().toISOString() });
  let r = mockRes();
  await dbHandler({ method: 'POST', query: { send: 'message' },
    headers: { cookie: mansiCookie },
    body: { phone: '+919777777777', text: 'Hello, how can I help?' } }, r);
  assert.equal(r.statusCode, 200, 'reply to unassigned chat sends: ' + JSON.stringify(r.body));
  assert.equal(tables.crm_chats.find(c => c.id === 50).agent, 'Mansi',
    'reply auto-claimed the chat');
  r = mockRes();
  await dbHandler({ method: 'POST', query: { send: 'message' },
    headers: { cookie: mansiCookie },
    body: { phone: '+919333333333', text: 'steal attempt' } }, r);
  assert.equal(r.statusCode, 403, 'reply to other agent chat denied');
  console.log('PASS send auto-claim + other-agent deny');
  passed++;
}
// Sync probe for agent includes unassigned pool without leaking others.
{
  tables.crm_chats.push({ id: 51, name: 'Pool3', phone: '+919888888888',
    agent: '', status: 'Open', last_message: 'hi', updated_at: now });
  const r = mockRes();
  await dbHandler({ method: 'GET', query: { sync: 'probe' },
    headers: { cookie: mansiCookie } }, r);
  assert.equal(r.statusCode, 200);
  ok(r.body.tables.chats.count >= 2, 'probe counts own + unassigned chats');
  assert.ok(r.body.tables.orders, 'probe orders readable by agents (read-only)');
}
// UI static checks: claim button, unassigned filter, empty states, English.
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const needle of ['Claim Chat', 'data-chatfilter="unassigned"',
      'No chats are assigned to you yet',
      'No abandoned carts are assigned to you yet',
      'No leads or follow-ups are assigned to you yet',
      'distributed to agents automatically']) {
    ok(html.includes(needle), 'UI contains: ' + needle);
  }
  const logos = (html.match(/logo/gi) || []).length;
  ok(logos > 0, 'logo present (unchanged single-logo UI)');
}
// Reviewer fix: daily cap cannot be bypassed by re-login. Backlog leads
// created before today, assigned this morning, must count against cap on
// the next login (cap ledger), not hand out another cap-full batch.
{
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  ist.setUTCHours(0, 0, 0, 0);
  const dayStart = new Date(ist.getTime() - 5.5 * 3600 * 1000).toISOString();
  for (const name of ['Jasmeet', 'Mansi']) {
    const todayCount = tables.crm_leads.filter(l =>
      l.agent === name && String(l.created_at || '') >= dayStart).length;
    const u = tables.crm_users.find(x => x.name === name);
    u.rights = JSON.stringify({ assign: { department: 'General', weight: 1,
      daily_cap: todayCount + 1 } });
  }
  for (let i = 0; i < 10; i++) {
    tables.crm_leads.push({ id: 500 + i, name: 'Old ' + i,
      phone: '+9193000000' + String(10 + i), agent: '', status: 'New',
      campaign: 'General enquiry', requirement: 'general',
      created_at: '2026-12-20T00:00:00.000Z', source: 'Meta',
      created_by: 'meta', source_lead_id: 'old' + i });
  }
  const login = async (ip) => {
    const r = mockRes();
    await authHandler({ method: 'POST', headers: { 'x-forwarded-for': ip },
      body: { action: 'login', email: 'mansi@example.com',
        password: 'mansi-pass-123' } }, r);
    assert.equal(r.statusCode, 200);
    return r;
  };
  await login('10.9.9.11');
  const afterFirst = tables.crm_leads.filter(l => l.id >= 500 && l.agent).length;
  assert.equal(afterFirst, 2, 'cap allows 1 backlog lead per agent, got ' + afterFirst);
  await login('10.9.9.12');
  const afterSecond = tables.crm_leads.filter(l => l.id >= 500 && l.agent).length;
  assert.equal(afterSecond, 2,
    're-login same day must not exceed daily cap, got ' + afterSecond);
  ok(tables.crm_audit_log.some(r => r.action === 'distribute_cap_ledger'),
    'cap ledger recorded');
}
console.log('\nmansi-agent tests PASS (' + passed + ' checks)');
