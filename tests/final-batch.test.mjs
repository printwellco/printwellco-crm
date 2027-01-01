// Final batch regression tests (2027-01-02): reviewer findings 1-6,
// quiet-hours customer rule, agent date tabs/targets/missed-red.
// No network: fetch is stubbed.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
delete process.env.AUTH_MODE;

const lib = await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const authHandler = (await import('../api/auth.js')).default;
const sendHandler = (await import('../api/_send-message.js')).default;
const auditHandler = (await import('../api/audit.js')).default;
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
  const r = mockRes(); assert.ok(lib.issueSession(r, user, {}));
  return r.headers['Set-Cookie'].split(';')[0];
}
const admin = { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin' };
const mansi = { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent' };
const jasmeet = { id: 3, name: 'Jasmeet', email: 'jasmeet@example.com', role: 'Agent' };
const adminCookie = cookieFor(admin);
const mansiCookie = cookieFor(mansi);
const jasmeetCookie = cookieFor(jasmeet);
let ipSeq = 0;
const req = (method, query, cookie, body) => ({ method, query,
  headers: { cookie, 'x-forwarded-for': '10.1.0.' + (++ipSeq) }, body });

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
const ist = (s) => Date.parse(s + '+05:30');

// 1) Canonical phone + target bands + rights explicit-false-wins
{
  for (const v of ['+919876543210', '919876543210', '09876543210',
      '9876543210', '+91 98765 43210', '91-98765-43210']) {
    assert.equal(lib.canonicalPhone(v), '+919876543210', v);
    assert.equal(lib.identityKey(v), 'ph:9876543210', v);
  }
  ok(true, 'canonical phone: +91/91/0/spaces/dashes are one identity');
  ok(lib.canonicalPhone('fb:123') === 'fb:123' &&
     lib.identityKey('ig:456') === 'ig:456', 'fb:/ig: identity exact');
  const bands = [[49, 'red'], [50, 'yellow'], [69, 'yellow'],
    [70, 'orange'], [99, 'orange'], [100, 'green'], [150, 'green']];
  ok(bands.every(([p, b]) => lib.targetBand(p).band === b),
    'target bands: <50 red, 50 yellow, 70 orange, 100+ green');
  ok(lib.parseAgentTarget({ target: { amount: 50000, matured: 10 } }).amount === 50000,
    'agent target parsed/sanitised');
  ok(!lib.agentHasRight({ all: true, edit_notes: false }, 'edit_notes') &&
     lib.agentHasRight({ all: true }, 'edit_notes'),
    'rights.all never overrides explicit false');
}

// 2) Change-password rejects same temporary/current password
{
  const user = { ...mansi, pass_hash: lib.hashPassword('temporary1') };
  route = (c) => c.url.includes('crm_users') && c.method === 'GET'
    ? { ok: true, status: 200, body: [user] }
    : { ok: true, status: 200, body: [user] };
  let r = mockRes();
  await authHandler(req('POST', {}, mansiCookie,
    { action: 'change-password', currentPassword: 'temporary1', newPassword: 'temporary1' }), r);
  ok(r.statusCode === 400 && /different/.test(r.body.error),
    'same temporary password rejected on change-password');
  r = mockRes();
  await authHandler(req('POST', {}, mansiCookie,
    { action: 'change-password', currentPassword: 'temporary1', newPassword: 'myownpass99' }), r);
  ok(r.statusCode === 200, 'different new password accepted');
}

// 3) Duplicate format-variant send denied (incl. own duplicate +
//    another agent duplicate), canonical lookup
{
  const chats = [
    { id: 1, phone: '+91 98765 43210', agent: 'Mansi' },
    { id: 2, phone: '09876543210', agent: '' },
  ];
  route = (c) => {
    if (c.url.includes('graph.facebook.com'))
      return { ok: true, status: 200, body: { messages: [{ id: 'w1' }] } };
    if (c.url.includes('crm_chats') && c.method === 'GET')
      return { ok: true, status: 200, body: chats };
    if (c.url.includes('crm_messages') && c.method === 'GET')
      return { ok: true, status: 200, body: [{ phone: '9876543210', sender: 'customer', created_at: new Date(ist('2027-01-02T10:00:00')).toISOString() }] };
    return { ok: true, status: 200, body: [{ id: 9 }] };
  };
  calls = []; let r = mockRes();
  await sendHandler(req('POST', {}, jasmeetCookie,
    { phone: '09876543210', text: 'hi' }), r, ist('2027-01-02T11:00:00'));
  ok(r.statusCode === 403 && !calls.some(c => c.url.includes('graph.facebook.com')),
    'format-variant duplicate claim/reply denied');
  // Mansi holds one duplicate, Jasmeet holds a second: Mansi denied too.
  chats[1].agent = 'Jasmeet';
  r = mockRes();
  await sendHandler(req('POST', {}, mansiCookie,
    { phone: '9876543210', text: 'hi' }), r, ist('2027-01-02T11:00:00'));
  ok(r.statusCode === 403, 'own duplicate + other-agent duplicate: reply denied');
}

// 4) Tainted pagination beyond 1000 + message variant fetch
{
  const chats = [];
  for (let i = 0; i < 1500; i++) {
    chats.push({ id: 2000 - i, phone: '+9190000' + String(10000 + i), agent: '' });
  }
  chats.push({ id: 10, phone: '+919876543210', agent: 'Mansi' }); // oldest, past page 1
  chats.push({ id: 11, phone: '9876543210', agent: '' });
  const messages = [
    { id: 1, phone: '09876543210', sender: 'agent', agent: 'Mansi', body: 'variant secret' },
    { id: 2, phone: '+919111111111', sender: 'customer', body: 'pool hi' },
    { id: 3, phone: '9111111111', sender: 'customer', body: 'pool variant' },
  ];
  const page = (rows, url) => {
    const m = url.match(/offset=(\d+)/);
    const off = m ? Number(m[1]) : 0;
    return rows.slice(off, off + 1000);
  };
  route = (c) => {
    if (c.url.includes('crm_chats') && c.method === 'GET') {
      let rows = chats;
      if (c.url.includes('agent=eq.Jasmeet')) rows = [];
      else if (c.url.includes('agent=eq.')) rows = chats.filter(x => x.agent === '');
      else if (c.url.includes('agent=is.null')) rows = [];
      else if (c.url.includes('agent=eq.Mansi')) rows = chats.filter(x => x.agent === 'Mansi');
      return { ok: true, status: 200, body: page(rows, c.url) };
    }
    if (c.url.includes('crm_messages')) return { ok: true, status: 200, body: page(messages, c.url) };
    return { ok: true, status: 200, body: [] };
  };
  let r = mockRes();
  await dbHandler(req('GET', { table: 'crm_chats' }, jasmeetCookie), r);
  ok(r.statusCode === 200 && !r.body.some(c => c.id === 11),
    'tainted scan paged beyond 1000: old assigned chat still taints duplicate');
  r = mockRes();
  await dbHandler(req('GET', { table: 'crm_messages' }, jasmeetCookie), r);
  ok(!JSON.stringify(r.body).includes('variant secret'),
    'variant-format thread of another agent never leaks');
  // Mansi own chat in +91 format, message stored 0-format: visible.
  r = mockRes();
  await dbHandler(req('GET', { table: 'crm_messages' }, mansiCookie), r);
  ok(JSON.stringify(r.body).includes('variant secret'),
    'agent sees own messages stored in a different phone format');
}

// 5) Notes: direct PATCH forge denied, append strips stamp, race retry
{
  let lead = { id: 9, agent: 'Mansi', name: 'Cust',
    notes: '[01 Jan 2027, 10:00 am IST] Note: first — by Mansi' };
  let patchAttempts = 0;
  route = (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET')
      return { ok: true, status: 200, body: [{ rights: '{}' }] };
    if (c.url.includes('crm_leads') && c.method === 'GET')
      return { ok: true, status: 200, body: [{ ...lead }] };
    if (c.url.includes('crm_leads') && c.method === 'PATCH') {
      patchAttempts++;
      if (patchAttempts === 1 && c.url.includes('notes=eq.')) {
        // Lost race: someone appended first.
        lead = { ...lead, notes: lead.notes +
          '\n[02 Jan 2027, 09:00 am IST] Note: admin entry — by Tarun' };
        return { ok: true, status: 200, body: [] };
      }
      lead = { ...lead, ...c.body };
      return { ok: true, status: 200, body: [{ ...lead }] };
    }
    return { ok: true, status: 200, body: [] };
  };
  let r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { notes: lead.notes + '\n[02 Jan 2027, 10:00 am IST] Note: forged — by Tarun' }), r);
  ok(r.statusCode === 403, 'direct notes PATCH cannot forge stamped entry');
  r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { append_note: '[02 Jan 2027, 10:00 am IST] Note: fake — by Tarun' }), r);
  ok(r.statusCode === 200 && lead.notes.includes('admin entry') &&
     lead.notes.includes('Note: (02 Jan 2027, 10:00 am IST] Note: fake') &&
     lead.notes.trimEnd().endsWith('— by Mansi') &&
     !lead.notes.includes('fake — by Tarun'),
    'append strips forged stamp/author, race retry keeps both entries');
}

// 6) Rights fail-closed on read error / missing row
{
  const lead = { id: 9, agent: 'Mansi', notes: '' };
  route = (c) => {
    if (c.url.includes('crm_users')) return { ok: false, status: 500, body: { code: 'x' } };
    if (c.method === 'GET') return { ok: true, status: 200, body: [lead] };
    return { ok: true, status: 200, body: [lead] };
  };
  let r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_leads', id: '9' }, mansiCookie,
    { status: 'Lost' }), r);
  ok(r.statusCode === 502, 'rights read error fails closed (502, no write)');
  route = (c) => {
    if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [] };
    if (c.method === 'GET') return { ok: true, status: 200, body: [lead] };
    return { ok: true, status: 200, body: [lead] };
  };
  r = mockRes();
  await dbHandler(req('POST', { table: 'crm_leads' }, mansiCookie,
    { name: 'X', phone: '9876543210' }), r);
  ok(r.statusCode === 502, 'missing rights row fails closed, not defaults');
}

// 7) Minor: activity errors surfaced, done_at first-time only,
//    subscribe POST missing fields
{
  route = (c) => c.url.includes('crm_leads')
    ? { ok: false, status: 500, body: { code: 'x' } }
    : { ok: true, status: 200, body: [] };
  let r = mockRes();
  await auditHandler(req('GET', { activity: '1' }, adminCookie), r);
  ok(r.statusCode === 200 && r.body.partial === true &&
     r.body.errors.includes('leads'),
    'activity fetch errors surfaced, not silent empty');

  const fu = { id: 5, agent: 'Mansi', done: true, phone: '+919876543210',
    created_at: '2027-01-01T00:00:00Z', done_at: '2027-01-01T05:00:00Z' };
  route = (c) => c.method === 'GET'
    ? { ok: true, status: 200, body: [fu] }
    : { ok: true, status: 200, body: [{ ...fu, ...c.body }] };
  calls = []; r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_followups', id: '5' }, adminCookie,
    { done: true }), r);
  const patch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_followups'));
  ok(r.statusCode === 200 && !('done_at' in patch.body),
    'repeat done PATCH does not overwrite done_at');

  process.env.WHATSAPP_ACCOUNT_IDS = '111';
  process.env.WHATSAPP_SYSTEM_TOKEN = 'system-token-value';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => ({
    ok: true, status: 200, text: async () => '{}',
    json: async () => (opts.method === 'POST'
      ? { success: true }
      : { data: [{ subscribed_fields: ['messages'] }] }) });
  r = mockRes();
  await subscribeHandler({ method: 'POST',
    headers: { cookie: adminCookie, 'x-forwarded-for': '10.9.9.9' }, body: {} }, r);
  globalThis.fetch = realFetch;
  ok(r.body['111'].missing_fields.includes('smb_message_echoes'),
    'subscribe POST reports missing fields (read-back)');
  delete process.env.WHATSAPP_ACCOUNT_IDS;
  delete process.env.WHATSAPP_SYSTEM_TOKEN;
}

// 8) Quiet hours manual send: proactive deferred, customer-initiated ok
{
  const chat = { id: 1, phone: '+919876543210', agent: 'Mansi' };
  let inboundAt = null;
  route = (c) => {
    if (c.url.includes('graph.facebook.com'))
      return { ok: true, status: 200, body: { messages: [{ id: 'w1' }] } };
    if (c.url.includes('crm_chats') && c.method === 'GET')
      return { ok: true, status: 200, body: [chat] };
    if (c.url.includes('crm_messages') && c.method === 'GET')
      return { ok: true, status: 200, body: inboundAt
        ? [{ phone: '09876543210', sender: 'customer', created_at: inboundAt }] : [] };
    return { ok: true, status: 200, body: [{ id: 9 }] };
  };
  calls = []; let r = mockRes();
  await sendHandler(req('POST', {}, mansiCookie,
    { phone: '+919876543210', text: 'offer' }), r, ist('2027-01-02T23:30:00'));
  ok(r.statusCode === 409 && r.body.quiet_hours && r.body.deferred &&
     !calls.some(c => c.url.includes('graph.facebook.com')) &&
     calls.some(c => c.method === 'POST' && c.url.includes('crm_audit') &&
       c.body.action === 'quiet_hours_deferred_send'),
    'night proactive manual send deferred + audit-logged, nothing sent');
  inboundAt = new Date(ist('2027-01-02T23:00:00')).toISOString();
  r = mockRes();
  await sendHandler(req('POST', {}, mansiCookie,
    { phone: '9876543210', text: 'reply' }), r, ist('2027-01-02T23:30:00'));
  ok(r.statusCode === 200, 'night reply to customer-initiated message allowed');
  inboundAt = null; r = mockRes();
  await sendHandler(req('POST', {}, mansiCookie,
    { phone: '9876543210', text: 'daytime' }), r, ist('2027-01-02T11:00:00'));
  ok(r.statusCode === 200, 'daytime proactive manual send allowed');
}

// 9) Agent target: admin edit server-enforced, agent read-only own
{
  const userRow = { id: 2, name: 'Mansi', role: 'Agent', rights: '{}' };
  route = (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET')
      return { ok: true, status: 200, body: [userRow] };
    if (c.url.includes('crm_users') && c.method === 'PATCH')
      return { ok: true, status: 200, body: [{ ...userRow, ...c.body }] };
    return { ok: true, status: 200, body: [] };
  };
  calls = []; let r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_users', id: '2' }, adminCookie,
    { rights: JSON.stringify({ target: { amount: 100000, matured: 20 },
      assign: { department: 'Hoodies', weight: 2, daily_cap: 10 } }) }), r);
  const patch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_users'));
  const saved = JSON.parse(patch.body.rights);
  ok(r.statusCode === 200 && saved.target.amount === 100000 &&
     saved.target.matured === 20 && saved.assign.department === 'Hoodies' &&
     patch.body.target_amount === 100000,
    'admin sets agent target + department/priority/cap');
  r = mockRes();
  await dbHandler(req('PATCH', { table: 'crm_users', id: '2' }, mansiCookie,
    { rights: JSON.stringify({ target: { amount: 1, matured: 1 } }) }), r);
  ok(r.statusCode === 403, 'agent cannot edit own target (admin-only)');
  r = mockRes();
  await dbHandler(req('GET', { table: 'crm_users' }, mansiCookie), r);
  ok(r.statusCode === 200 && r.body.length === 1,
    'agent reads only own row (own target read-only)');
}

// 10) UI: date tabs, target colours/labels, missed red, quiet queue
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const needle of ['data-agtab="all"', 'All time', '7 days', '30 days',
      '90 days', 'Custom', 'Agent Target — selected period',
      'Below 50% of target', '50-69% of target', '70-99% of target',
      'Target achieved (100%+)', 'role="progressbar"', 'Save Target',
      'Missed Follow-ups', 'many follow-ups', 'Quiet Hours Queue',
      'read-only; only the admin can change it',
      'Target Business (30 days)', 'Target Matured']) {
    assert.ok(html.includes(needle), 'UI missing: ' + needle);
  }
  ok(true, 'UI: date tabs, target bar/bands, missed-red, quiet queue present');
  const sql = readFileSync(new URL('../sql/008_agent_targets.sql', import.meta.url), 'utf8');
  ok(sql.includes('target_amount') && sql.includes('if not exists'),
    'sql/008 additive agent target columns');
}

console.log('\nAll ' + passed + ' final-batch tests passed.');
