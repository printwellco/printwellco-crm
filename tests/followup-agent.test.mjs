// Follow-up agent name regression (2 Jan 2027 screenshot): leads sat with
// Mansi/Gagan while every Follow-ups row still showed Tarun (admin).
// Rules under test: pending follow-up agent always follows the lead's
// current agent; admin is never assigned a follow-up; reassignment
// cascades in the same request; admin Follow-ups view self-heals stored
// rows; reminders go to the lead's agent, escalation to admin only;
// the 5s probe signature changes when a follow-up moves agent.
// Run: node tests/followup-agent.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-1234567890abcdef';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
process.env.CRON_SECRET = 'test-cron-secret-123456';
delete process.env.AUTH_MODE;

const { planUnassignedDistribution } = await import('../api/_lead.js');
const { issueSession } = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const remindersHandler = (await import('../api/reminders.js')).default;

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('PASS', msg); };
const A = (name) => ({ name, department: 'General', weight: 1, daily_cap: 0 });

// ---- Planner: linked follow-up syncs even from admin / another agent ----
{
  const plan = planUnassignedDistribution({
    agents: [A('Mansi'), A('Gagan')],
    leads: [
      { id: 1, agent: 'Mansi', status: 'New', phone: '+919000000001' },
      { id: 2, agent: 'Gagan', status: 'New', phone: '+919000000002' },
    ],
    anchors: [
      { id: 1, agent: 'Mansi', phone: '+919000000001' },
      { id: 2, agent: 'Gagan', phone: '+919000000002' },
      { id: 3, agent: '', phone: '+919000000003' },
    ],
    followups: [
      { id: 11, agent: 'Tarun', phone: '+919000000001', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 12, agent: 'Mansi', phone: '+919000000002', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 13, agent: 'Tarun', phone: '+919000000001', done: true, time: '2027-01-02T00:00:00Z' },
      { id: 14, agent: 'Gagan', phone: '+919000000009', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 15, agent: 'Tarun', phone: '+919000000008', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 16, agent: 'Mansi', phone: '+919000000001', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 17, agent: 'Mansi', phone: '+919000000003', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 18, agent: 'Tarun', phone: '+919000000003', done: false, time: '2027-01-02T00:00:00Z' },
      { id: 19, agent: '', phone: '+919000000003', done: false, time: '2027-01-02T00:00:00Z' },
    ],
    chats: [], carts: [], workload: {}, todayCounts: {} });
  const byId = Object.fromEntries(plan.followups.map(f => [f.id, f.agent]));
  assert.equal(byId[11], 'Mansi', 'admin-held follow-up syncs to lead agent');
  assert.equal(byId[12], 'Gagan', 'stale-agent follow-up syncs after lead reassignment');
  ok(!(13 in byId), 'done follow-up is history, never moves');
  ok(!(14 in byId), 'standalone follow-up with valid agent untouched');
  ok(['Mansi', 'Gagan'].includes(byId[15]), 'standalone admin-held follow-up assigned to an agent');
  ok(!(16 in byId), 'already-synced follow-up not rewritten');
  assert.equal(byId[17], '', 'unassigned lead follow-up syncs to Unassigned');
  assert.equal(byId[18], '', 'admin-held follow-up of unassigned lead is Unassigned, not standalone-assigned');
  ok(!(19 in byId), 'already-unassigned follow-up not rewritten');
  ok(true, 'unassigned lead follow-ups stay Unassigned');
}

// ---- Integration: fake PostgREST ----
const now = new Date().toISOString();
const tables = {
  crm_users: [
    { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin', rights: '{}', phone: '9811111111' },
    { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent', rights: '{}', phone: '9822222222' },
    { id: 3, name: 'Gagan', email: 'gagan@example.com', role: 'Agent', rights: '{}', phone: '9833333333' },
  ],
  crm_leads: [
    { id: 1, name: 'Krishan', phone: '+919000000001', agent: 'Mansi', status: 'New',
      source: 'Meta', source_lead_id: 'm1', created_by: 'meta', created_at: now },
  ],
  crm_followups: [
    { id: 11, name: 'Krishan (+919000000001)', phone: '+919000000001', agent: 'Tarun',
      done: false, time: now, note: 'call', created_at: now },
    { id: 12, name: 'Old done', phone: '+919000000001', agent: 'Tarun',
      done: true, time: now, note: 'done', created_at: now },
  ],
  crm_chats: [
    { id: 21, phone: '+919000000001', agent: 'Mansi', status: 'Open', last_message: 'hi', updated_at: now },
  ],
  crm_messages: [], crm_abandoned_carts: [], crm_audit_log: [], crm_settings: [],
};
let seq = 1000;
const waSent = [];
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
    if (opts.body) waSent.push(JSON.parse(opts.body));
    return reply(200, { messages: [{ id: 'wamid.test' }] });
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
const adminCookie = cookieFor({ id: 1, email: 'admin@example.com', name: 'Tarun', role: 'Admin' });
const gaganCookie = cookieFor({ id: 3, email: 'gagan@example.com', name: 'Gagan', role: 'Agent' });
const call = async (method, query, cookie, body) => {
  const r = mockRes();
  await dbHandler({ method, query, headers: { cookie }, body }, r);
  return r;
};

// Admin can never be assigned a follow-up (create or edit).
{
  let r = await call('POST', { table: 'crm_followups' }, adminCookie,
    { name: 'X', phone: '+919000000001', agent: 'Tarun', time: now, done: false });
  assert.equal(r.statusCode, 400, 'create follow-up for admin rejected');
  r = await call('PATCH', { table: 'crm_followups', id: '11' }, adminCookie,
    { agent: 'Tarun' });
  assert.equal(r.statusCode, 400, 'assign follow-up to admin rejected');
  ok(true, 'admin assignment blocked for follow-ups');
}

// Lead reassignment cascades to pending follow-up + chat; probe sees it.
{
  let r = await call('GET', { sync: 'probe' }, gaganCookie);
  assert.equal(r.statusCode, 200);
  const before = r.body.tables.followups;
  assert.equal(before.count, 0, 'Gagan has no follow-up before reassignment');
  r = await call('PATCH', { table: 'crm_leads', id: '1' }, adminCookie,
    { agent: 'Gagan' });
  assert.equal(r.statusCode, 200, 'lead reassigned to Gagan');
  assert.equal(tables.crm_followups.find(f => f.id === 11).agent, 'Gagan',
    'pending follow-up moved Tarun -> Gagan with the lead');
  assert.equal(tables.crm_followups.find(f => f.id === 12).agent, 'Tarun',
    'done follow-up history untouched');
  assert.equal(tables.crm_chats.find(c => c.id === 21).agent, 'Gagan',
    'chat thread follows the lead agent');
  r = await call('GET', { sync: 'probe' }, gaganCookie);
  const after = r.body.tables.followups;
  ok(after.count === 1 && after.sig !== before.sig,
    '5s probe signature changes when follow-up agent changes');
}

// Admin Follow-ups view self-heals a stored Tarun row to the lead agent.
{
  tables.crm_leads.push({ id: 2, name: 'Karan', phone: '+919000000002',
    agent: 'Mansi', status: 'New', source: 'Meta', source_lead_id: 'm2',
    created_by: 'meta', created_at: now });
  tables.crm_followups.push({ id: 13, name: 'Karan (+919000000002)',
    phone: '+919000000002', agent: 'Tarun', done: false, time: now,
    note: 'call', created_at: now });
  const r = await call('GET', { table: 'crm_followups' }, adminCookie);
  assert.equal(r.statusCode, 200);
  assert.equal(tables.crm_followups.find(f => f.id === 13).agent, 'Mansi',
    'stored Tarun follow-up healed to lead agent Mansi on admin view');
  ok(!r.body.some(f => !f.done && f.agent === 'Tarun'),
    'admin follow-up list never shows Tarun as agent');
}

// Reminders: stored Tarun name, lead with Mansi -> Mansi reminded,
// admin only escalated, stored row synced.
{
  const due = Date.parse('2027-01-02T06:30:00Z'); // 12:00 IST, daytime
  tables.crm_followups.forEach(f => { f.done = true; });
  tables.crm_followups.push({ id: 14, name: 'Karan', phone: '+919000000002',
    agent: 'Tarun', done: false, note: 'call back',
    time: new Date(due - 20 * 60000).toISOString(), created_at: now });
  waSent.length = 0;
  const r = mockRes();
  await remindersHandler({ headers: { 'x-cron-secret': 'test-cron-secret-123456' },
    query: {} }, r, due);
  assert.equal(r.statusCode, 200);
  assert.equal(tables.crm_followups.find(f => f.id === 14).agent, 'Mansi',
    'reminder tick syncs stored agent to lead agent');
  ok(waSent.some(m => m.to === '919822222222' &&
      /Follow-up Reminder/.test(m.text.body)),
    'agent reminder goes to Mansi, not Tarun');
  ok(waSent.some(m => m.to === '919811111111' &&
      /Admin Alert: Mansi missed/.test(m.text.body)),
    'missed escalation goes to admin naming the real agent');
  ok(!waSent.some(m => m.to === '919811111111' &&
      /Follow-up Reminder/.test(m.text.body)),
    'admin never receives the agent reminder');
}

// Removed agent: pending follow-up redistributes, never parks on admin.
{
  tables.crm_followups.push({ id: 15, name: 'Krishan', phone: '+919000000001',
    agent: 'Gagan', done: false, time: now, note: 'call', created_at: now });
  const r = await call('DELETE', { table: 'crm_users', id: '3' }, adminCookie);
  assert.equal(r.statusCode, 200);
  const f15 = tables.crm_followups.find(f => f.id === 15);
  ok(f15.agent === 'Mansi', 'removed agent follow-up redistributed to Mansi');
  ok(tables.crm_followups.every(f => f.done || f.agent !== 'Tarun'),
    'no pending follow-up parked on admin after removal');
}

// Reviewer edges: reminder for an unassigned lead goes to nobody;
// escalation names Unassigned; stored stale agent is cleared.
{
  const due = Date.parse('2027-01-02T06:30:00Z');
  tables.crm_leads.push({ id: 50, name: 'UnassignedLead', phone: '+919000000005',
    agent: '', status: 'New', source: 'Meta', source_lead_id: 'm50',
    created_by: 'meta', created_at: now });
  tables.crm_followups.push({ id: 51, name: 'UnassignedLead', phone: '+919000000005',
    agent: 'Mansi', done: false, note: 'call back',
    time: new Date(due - 20 * 60000).toISOString(), created_at: now });
  waSent.length = 0;
  const r = mockRes();
  await remindersHandler({ headers: { 'x-cron-secret': 'test-cron-secret-123456' },
    query: {} }, r, due);
  assert.equal(r.statusCode, 200);
  assert.equal(tables.crm_followups.find(f => f.id === 51).agent, '',
    'reminder tick clears stale agent for unassigned lead');
  ok(!waSent.some(m => /Follow-up Reminder/.test(m.text.body) &&
      m.text.body.includes('UnassignedLead')),
    'no agent reminder for unassigned lead follow-up');
  ok(waSent.some(m => m.to === '919811111111' &&
      /Admin Alert: Unassigned missed follow-up with UnassignedLead/.test(m.text.body)),
    'missed escalation names Unassigned');
}

// Reviewer edges: agent scope + Mark Done gate + unassign cascade +
// third-agent chat is never stolen.
{
  const mansiCookie = cookieFor({ id: 2, email: 'mansi@example.com', name: 'Mansi', role: 'Agent' });
  tables.crm_followups.push(
    { id: 61, name: 'ScopeMine', phone: '+919000000006', agent: 'Mansi',
      done: false, time: now, note: 'call', created_at: now },
    { id: 62, name: 'ScopeNone', phone: '+919000000007', agent: '',
      done: false, time: now, note: 'call', created_at: now });
  let r = await call('GET', { table: 'crm_followups' }, mansiCookie);
  assert.equal(r.statusCode, 200);
  ok(r.body.every(f => f.agent === 'Mansi'),
    'agent follow-up list is server-scoped to own name only');
  r = await call('PATCH', { table: 'crm_followups', id: '62' }, mansiCookie, { done: true });
  assert.equal(r.statusCode, 403, 'agent cannot touch unassigned/other follow-up');
  r = await call('PATCH', { table: 'crm_followups', id: '61' }, mansiCookie, { done: true });
  assert.equal(r.statusCode, 409, 'Mark Done gate intact without a customer reply');
  ok(true, 'agent scope and Mark Done gate intact');

  tables.crm_leads.push({ id: 63, name: 'Cascade', phone: '+919000000008',
    agent: 'Mansi', status: 'New', source: 'Meta', source_lead_id: 'm63',
    created_by: 'meta', created_at: now });
  tables.crm_followups.push({ id: 64, name: 'Cascade', phone: '+919000000008',
    agent: 'Mansi', done: false, time: now, note: 'call', created_at: now });
  tables.crm_chats.push({ id: 65, phone: '+919000000008', agent: 'ThirdAgent',
    status: 'Open', last_message: 'hi', updated_at: now });
  r = await call('PATCH', { table: 'crm_leads', id: '63' }, adminCookie, { agent: '' });
  assert.equal(r.statusCode, 200);
  assert.equal(tables.crm_followups.find(f => f.id === 64).agent, '',
    'lead unassign cascades follow-up to Unassigned');
  r = await call('PATCH', { table: 'crm_leads', id: '63' }, adminCookie, { agent: 'Mansi' });
  assert.equal(r.statusCode, 200);
  assert.equal(tables.crm_followups.find(f => f.id === 64).agent, 'Mansi',
    'lead reassign cascades follow-up back to agent');
  assert.equal(tables.crm_chats.find(c => c.id === 65).agent, 'ThirdAgent',
    'third agent chat never stolen by cascade');
  ok(true, 'unassign cascade and third-agent chat guard');
}

// UI guards: label helper, tab re-render on probe refresh, agent-only
// follow-up dropdown, probe hash includes follow-up agent.
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const dbSrc = readFileSync(new URL('../api/db.js', import.meta.url), 'utf8');
  ok(html.includes('function fuAgentLabel(f)'), 'UI follow-up agent label guard');
  ok(html.includes("esc(fuAgentLabel(f))"), 'Follow-ups tab uses guarded label');
  ok(/_fuPanel[\s\S]{0,200}renderFuTab\(\)/.test(html),
    'probe refresh re-renders visible Follow-ups tab');
  ok(!html.includes("if(!agents.length&&me)agents=[me]"),
    'follow-up dropdown never falls back to admin name');
  ok(dbSrc.includes("crm_followups?select=id,done,time,agent"),
    'probe hash includes follow-up agent');
}

console.log('\nAll ' + passed + ' followup-agent checks passed.');
