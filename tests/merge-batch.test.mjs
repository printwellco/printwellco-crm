// Merge batch regression tests (2027-01-02): reviewer minor findings
// (Mark Done canonical phone, target_amount mirror, assignmentError
// fail-closed, activity carts error surfaced) + merged features present
// (dashboard naming, WhatsApp inbox, agent click). No network.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
delete process.env.AUTH_MODE;

const lib = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const auditHandler = (await import('../api/audit.js')).default;

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; console.log('PASS', m); };
function mockRes() {
  return { statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; } };
}
function cookieFor(user) {
  const r = mockRes(); assert.ok(lib.issueSession(r, user, {}));
  return r.headers['Set-Cookie'].split(';')[0];
}
const adminCookie = cookieFor({ id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin' });
const agentCookie = cookieFor({ id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent' });
let ipSeq = 0;
const req = (method, query, cookie, body) => ({ method, query,
  headers: { cookie, 'x-forwarded-for': '10.2.0.' + (++ipSeq) }, body });

let route = () => ({ ok: true, status: 200, body: [] });
let calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || 'GET',
    body: opts.body && String(opts.body).startsWith('{') ? JSON.parse(opts.body) : opts.body,
    headers: opts.headers || {} };
  calls.push(call);
  const r = route(call);
  return { ok: r.ok, status: r.status,
    text: async () => JSON.stringify(r.body ?? null),
    json: async () => r.body };
};

// 1) Mark Done: bare 10-digit and 0-prefixed recorded replies unlock
//    (fully canonical phone identity, reviewer minor 1).
{
  const fuRow = { id: 5, name: 'Cust A', phone: '+919999999999',
    agent: 'Mansi', note: 'call', done: false,
    created_at: '2027-01-01T10:00:00.000Z' };
  for (const phone of ['9999999999', '09999999999', '91 99999 99999']) {
    route = (c) => {
      if (c.url.includes('crm_followups') && c.method === 'GET')
        return { ok: true, status: 200, body: [fuRow] };
      if (c.url.includes('crm_messages') && c.method === 'GET')
        return { ok: true, status: 200, body: [{ id: 1, phone,
          sender: 'agent', agent: 'Mansi',
          created_at: '2027-01-01T11:00:00.000Z' }] };
      return { ok: true, status: 200, body: [{ id: 5, done: true }] };
    };
    calls = [];
    const r = mockRes();
    await dbHandler(req('PATCH', { table: 'crm_followups', id: '5' },
      agentCookie, { done: true }), r);
    ok(r.statusCode === 200,
      'Mark Done unlocks with recorded reply in format ' + phone);
  }
}

// 2) assignmentError fails closed when the team list cannot be read
//    (reviewer minor 3): admin assignment must not land unchecked.
{
  route = (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET')
      return { ok: false, status: 500, body: { message: 'boom' } };
    if (c.url.includes('crm_leads') && c.method === 'GET')
      return { ok: true, status: 200, body: [{ id: 7, agent: '', phone: '+919999999999' }] };
    return { ok: true, status: 200, body: [{ id: 7 }] };
  };
  calls = [];
  const r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '7' },
    adminCookie, { agent: 'Mansi' }), r);
  ok(r.statusCode === 400 && /verify the team list/.test(r.body.error || ''),
    'assignment refused (fail closed) when team list unreadable');
  ok(!calls.some(c => c.method === 'PATCH' && c.url.includes('crm_leads')),
    'no lead write landed on failed team-list read');
}

// 3) target_amount-only PATCH mirrors into rights.target and preserves
//    the agent's other saved rights (reviewer minor 2).
{
  const cur = { id: 2, name: 'Mansi', role: 'Agent',
    rights: JSON.stringify({ leads_edit: true,
      assign: { department: 'Hoodies', weight: 2, daily_cap: 20 } }) };
  route = (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET')
      return { ok: true, status: 200, body: [cur] };
    return { ok: true, status: 200, body: [{ id: 2 }] };
  };
  calls = [];
  const r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_users', id: '2' },
    adminCookie, { target_amount: 500000, target_matured_count: 40 }), r);
  const patch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_users'));
  ok(r.statusCode === 200 && patch, 'target-only PATCH succeeds');
  const rights = JSON.parse(patch.body.rights);
  ok(rights.target && rights.target.amount === 500000 &&
     rights.target.matured === 40,
    'target_amount mirrored into rights.target');
  ok(rights.leads_edit === true && rights.assign &&
     rights.assign.department === 'Hoodies',
    'existing rights preserved on target-only PATCH');
  ok(patch.body.target_amount === 500000,
    'target column kept in sync');
}

// 4) Activity timeline surfaces a carts fetch error (reviewer minor 5),
//    never silently degrades.
{
  route = (c) => {
    if (c.url.includes('crm_abandoned_carts'))
      return { ok: false, status: 500, body: { message: 'boom' } };
    return { ok: true, status: 200, body: [] };
  };
  calls = [];
  const r = mockRes();
  await auditHandler(req('GET', { activity: '1' }, adminCookie), r);
  ok(r.statusCode === 200 && r.body.partial === true &&
     (r.body.errors || []).includes('carts'),
    'activity carts error surfaced in errors + partial');
}

// 5) Merged features present in UI: naming, WhatsApp inbox, agent click.
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const needle of ['Business Dashboard', 'dashboardRoleTitle',
      'Admin Dashboard', 'function openAgentReport(name)',
      'click an agent for the full report']) {
    assert.ok(html.includes(needle), 'UI missing: ' + needle);
  }
  ok(true, 'merged naming + agent-click UI present');
  const vercel = readFileSync(new URL('../vercel.json', import.meta.url), 'utf8');
  ok(vercel.includes('/webhook') && vercel.includes('/api/webhook'),
    'vercel.json /webhook rewrite present');
}

console.log('\nAll ' + passed + ' merge-batch tests passed.');
