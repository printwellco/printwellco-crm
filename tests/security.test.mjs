// Acceptance tests — no network, fetch is stubbed and routed by URL.
// Run: node tests/security.test.mjs
import crypto from 'node:crypto';
import assert from 'node:assert';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.META_APP_SECRET = 'test-app-secret';
process.env.VERIFY_TOKEN = 'test-verify';
delete process.env.AUTH_MODE;

const { hashPassword, verifyPassword, issueSession, readSession, verifyJwt, sanitizeUser } =
  await import('../api/_lib.js');
const dbHandler = (await import('../api/db.js')).default;
const authHandler = (await import('../api/auth.js')).default;
const otpHandler = (await import('../api/otp.js')).default;
const leadgenHandler = (await import('../api/leadgen.js')).default;
const backfillHandler = (await import('../api/meta-backfill.js')).default;
const auditHandler = (await import('../api/audit.js')).default;
const { pickAgent, fetchGraphLead, sanitizeGraphError, graphErrorHint, clearPageTokenCache } =
  await import('../api/_lead.js');
const webhookHandler = (await import('../api/webhook.js')).default;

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
const adminCookie = cookieFor({ id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin' });
const agentCookie = cookieFor({ id: 2, email: 'jasmeet@example.com', name: 'Jasmeet', role: 'Agent' });

// Fetch router: records every call, answers from a per-test handler.
let calls = [];
let route = () => ({ ok: true, status: 200, body: [] });
globalThis.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || 'GET',
    headers: opts.headers || {},
    body: opts.body ? JSON.parse(opts.body) : null };
  calls.push(call);
  const r = route(call);
  return { ok: r.ok, status: r.status,
    text: async () => JSON.stringify(r.body), json: async () => r.body };
};
// Audit WRITES only: cap-ledger reads also hit crm_audit_log (GET, no body).
const auditCalls = () => calls.filter(c =>
  c.url.includes('crm_audit_log') && c.body && c.body.action);

// 1) Password hashing (legacy window)
const h = hashPassword('correct horse battery');
assert.ok(h.startsWith('scrypt$') && verifyPassword('correct horse battery', h));
assert.ok(!verifyPassword('wrong password', h) && !verifyPassword('correct horse battery', 'plain'));
console.log('PASS 1 password hash/verify, plain text rejected');

// 2) JWT session: round-trip, tamper, alg=none, expiry shape
const jwt = adminCookie.split('=')[1];
assert.equal(jwt.split('.').length, 3);
assert.equal(readSession({ headers: { cookie: adminCookie } }).role, 'Admin');
assert.equal(verifyJwt(jwt + 'x'), null);
const noneTok = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' +
  jwt.split('.')[1] + '.';
assert.equal(verifyJwt(noneTok), null);
assert.equal(readSession({ headers: {} }), null);
console.log('PASS 2 JWT issue/verify, tamper + alg=none rejected');

// 3) Sanitizer strips all password material
const safe = sanitizeUser({ id: 1, name: 'A', pass: 'x', pass_hash: 'y', otp: 'z',
  reset_token_hash: 'w', auth_user_id: 'u' });
assert.deepEqual(Object.keys(safe).sort(), ['id', 'name']);
console.log('PASS 3 sanitizeUser strips pass/pass_hash/otp/reset/auth id');

// 4) /api/db unauthenticated -> 401 (the old hole), unknown table -> 400
route = () => ({ ok: true, status: 200, body: [] });
let r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'crm_users' }, headers: {} }, r);
assert.equal(r.statusCode, 401);
r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'pg_catalog' }, headers: { cookie: adminCookie } }, r);
assert.equal(r.statusCode, 400);
console.log('PASS 4 unauthenticated /api/db 401, non-allowlisted table 400');

// 5) Agent: NEVER delete (any table), no user write, no orders/campaigns read
for (const table of ['crm_leads', 'crm_followups', 'crm_users', 'crm_chats']) {
  r = mockRes();
  await dbHandler({ method: 'DELETE', query: { table, id: '1' }, headers: { cookie: agentCookie } }, r);
  assert.equal(r.statusCode, 403, table);
}
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_users' }, headers: { cookie: agentCookie },
  body: { name: 'X', email: 'x@x.com', pass: 'password123', role: 'Admin' } }, r);
assert.equal(r.statusCode, 403);
// Shopify orders are read-only for agents (Tarun batch): GET allowed,
// every write still 403. Campaigns stay admin-only.
r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'crm_orders' }, headers: { cookie: agentCookie } }, r);
assert.equal(r.statusCode, 200, 'agent reads orders');
for (const method of ['POST', 'PATCH']) {
  r = mockRes();
  await dbHandler({ method, query: { table: 'crm_orders', id: '1' },
    headers: { cookie: agentCookie }, body: { total: 1 } }, r);
  assert.equal(r.statusCode, 403, 'agent order ' + method + ' blocked');
}
r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'crm_campaigns' }, headers: { cookie: agentCookie } }, r);
assert.equal(r.statusCode, 403, 'crm_campaigns');
console.log('PASS 5 agent delete always 403, no user-create, orders read-only, campaigns admin-only');

// 6) Agent sees ONLY assigned leads/followups; user list = own row only
calls = [];
await dbHandler({ method: 'GET', query: { table: 'crm_leads' }, headers: { cookie: agentCookie } }, mockRes());
assert.ok(calls[0].url.includes('crm_leads?agent=eq.Jasmeet'), calls[0].url);
calls = [];
await dbHandler({ method: 'GET', query: { table: 'crm_followups' }, headers: { cookie: agentCookie } }, mockRes());
assert.ok(calls[0].url.includes('agent=eq.Jasmeet'));
calls = [];
await dbHandler({ method: 'GET', query: { table: 'crm_users' }, headers: { cookie: agentCookie } }, mockRes());
assert.ok(calls[0].url.includes('crm_users?id=eq.2'));
calls = [];
await dbHandler({ method: 'GET', query: { table: 'crm_leads' }, headers: { cookie: adminCookie } }, mockRes());
assert.ok(!calls[0].url.includes('agent=eq.'), 'admin unscoped');
console.log('PASS 6 agent row-scope on leads/followups/users, admin unscoped');

// 7) Agent cannot PATCH another agent's lead; own lead PATCH strips reassign
route = (c) => c.method === 'GET'
  ? { ok: true, status: 200, body: [{ id: 9, agent: 'OtherAgent', name: 'Cust' }] }
  : { ok: true, status: 200, body: [{ id: 9 }] };
r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '9' },
  headers: { cookie: agentCookie }, body: { status: 'Called' } }, r);
assert.equal(r.statusCode, 403);
route = (c) => c.method === 'GET'
  ? { ok: true, status: 200, body: [{ id: 9, agent: 'Jasmeet', name: 'Cust' }] }
  : { ok: true, status: 200, body: [{ id: 9 }] };
calls = [];
r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '9' },
  headers: { cookie: agentCookie }, body: { status: 'Called', agent: 'OtherAgent' } }, r);
assert.equal(r.statusCode, 200);
const patchCall = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_leads'));
assert.ok(!('agent' in patchCall.body), 'agent field stripped');
assert.ok(auditCalls().some(c => c.body.action === 'update'), 'update audit-logged');
console.log('PASS 7 agent PATCH other lead 403, own lead ok + no reassign + audit');

// 8) Agent-created lead is forced to self even if body says someone else
route = () => ({ ok: true, status: 201, body: [{ id: 10 }] });
calls = [];
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_leads' },
  headers: { cookie: agentCookie }, body: { name: 'New', phone: '+919999999999', agent: 'OtherAgent' } }, r);
assert.equal(r.statusCode, 201);
assert.equal(calls.find(c => c.url.includes('crm_leads')).body.agent, 'Jasmeet');
console.log('PASS 8 agent POST lead forced to own name');

// 9) Legacy login: plain row rejected, hashed row accepted, hash never returned
let stored = { id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin', pass_hash: null, pass: 'secret123' };
calls = [];
route = (c) => c.method === 'PATCH' ? { ok: true, status: 200, body: [stored] } : { ok: true, status: 200, body: [stored] };
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.1' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'wrong123' } }, r);
assert.equal(r.statusCode, 401, 'wrong legacy plain password rejected');
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.1' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'secret123' } }, r);
assert.equal(r.statusCode, 200, 'existing password accepted once for hash migration');
const migPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_users'));
assert.ok(migPatch && migPatch.body.pass === null && verifyPassword('secret123', migPatch.body.pass_hash),
  'legacy plain password replaced by scrypt hash and cleared');
stored = { ...stored, pass_hash: hashPassword('secret123') };
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.1' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'secret123' } }, r);
assert.equal(r.statusCode, 200);
assert.ok(!('pass_hash' in r.body.user));
console.log('PASS 9 legacy password migrates to hash on first login / hashed accepted');

// 10) Login rate limit: 11th attempt from same IP+email in window -> 429
route = () => ({ ok: true, status: 200, body: [] });
let last;
for (let i = 0; i < 11; i++) {
  last = mockRes();
  await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.99' },
    body: { action: 'login', email: 'brute@example.com', password: 'guess' + i } }, last);
}
assert.equal(last.statusCode, 429);
console.log('PASS 10 login rate-limit 429 after 10 attempts');

// 11) Supabase Auth mode: login via GoTrue, role from crm_users, wrong link rejected
process.env.AUTH_MODE = 'supabase';
const crmUser = { id: 2, email: 'jasmeet@example.com', name: 'Jasmeet', role: 'Agent', auth_user_id: 'auth-uuid-2' };
route = (c) => {
  if (c.url.includes('/auth/v1/token')) return { ok: true, status: 200,
    body: { access_token: 'sb-token', user: { id: 'auth-uuid-2', email: 'jasmeet@example.com' } } };
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [crmUser] };
  return { ok: true, status: 200, body: [] };
};
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.2' },
  body: { action: 'login', email: 'jasmeet@example.com', password: 'whatever123' } }, r);
assert.equal(r.statusCode, 200);
assert.equal(r.body.user.role, 'Agent');
route = (c) => {
  if (c.url.includes('/auth/v1/token')) return { ok: true, status: 200,
    body: { access_token: 'sb-token', user: { id: 'SOMEONE-ELSE', email: 'jasmeet@example.com' } } };
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [crmUser] };
  return { ok: true, status: 200, body: [] };
};
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.3' },
  body: { action: 'login', email: 'jasmeet@example.com', password: 'whatever123' } }, r);
assert.equal(r.statusCode, 401);
console.log('PASS 11 Supabase Auth login + auth_user_id link enforced');

// 12) Supabase mode agent-create: Auth user first, no pass/pass_hash stored
route = (c) => {
  if (c.url.includes('/auth/v1/admin/users')) return { ok: true, status: 200, body: { id: 'auth-uuid-3' } };
  return { ok: true, status: 201, body: [{ id: 3, email: 'new@example.com' }] };
};
calls = [];
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_users' }, headers: { cookie: adminCookie },
  body: { name: 'New', email: 'new@example.com', pass: 'password123', role: 'Agent' } }, r);
assert.equal(r.statusCode, 201);
const insert = calls.find(c => c.url.includes('/rest/v1/crm_users') && c.method === 'POST');
assert.equal(insert.body.auth_user_id, 'auth-uuid-3');
assert.ok(!('pass' in insert.body) && !('pass_hash' in insert.body));
console.log('PASS 12 agent-create via Supabase Auth, no password column written');

// 13) OTP reset in Supabase mode: token owner checked, password set in Auth only
route = (c) => {
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [{ id: 2, email: 'jasmeet@example.com', role: 'Agent' }] };
  if (c.url.includes('/auth/v1/user') && c.method === 'GET')
    return { ok: true, status: 200, body: { email: 'jasmeet@example.com' } };
  if (c.url.includes('/auth/v1/user') && c.method === 'PUT')
    return { ok: true, status: 200, body: {} };
  return { ok: true, status: 200, body: [] };
};
calls = [];
r = mockRes();
await otpHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.4' },
  body: { action: 'reset', email: 'jasmeet@example.com', newpass: 'newpassword1', resetToken: 'sb-token' } }, r);
assert.equal(r.statusCode, 200);
assert.ok(calls.filter(c => c.method === 'PATCH' && c.url.includes('crm_users'))
  .every(c => c.body.must_change_password === false &&
    !('pass' in c.body) && !('pass_hash' in c.body)),
  'no crm_users password write in supabase mode (only flag clear)');
delete process.env.AUTH_MODE;
console.log('PASS 13 OTP reset sets password in Supabase Auth only');

// 14) Leadgen signature + backfill admin-only + audit endpoint admin-only
function leadgenReq(raw, sig) {
  const listeners = {};
  return { method: 'POST', query: {}, headers: { 'x-hub-signature-256': sig },
    on(ev, fn) { listeners[ev] = fn; if (ev === 'end') { listeners.data(Buffer.from(raw)); fn(); } } };
}
const payload = JSON.stringify({ entry: [] });
r = mockRes();
await leadgenHandler(leadgenReq(payload, 'sha256=deadbeef'), r);
assert.equal(r.statusCode, 401);
const goodSig = 'sha256=' + crypto.createHmac('sha256', 'test-app-secret').update(payload).digest('hex');
r = mockRes();
await leadgenHandler(leadgenReq(payload, goodSig), r);
assert.equal(r.statusCode, 200);
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: agentCookie }, body: { form_id: '123' } }, r);
assert.equal(r.statusCode, 403);
route = () => ({ ok: true, status: 200, body: [] });
r = mockRes();
await auditHandler({ method: 'GET', headers: { cookie: agentCookie } }, r);
assert.equal(r.statusCode, 403);
r = mockRes();
await auditHandler({ method: 'GET', headers: { cookie: adminCookie } }, r);
assert.equal(r.statusCode, 200);
console.log('PASS 14 leadgen signature, backfill + audit admin-only');

// 15) Mark Done bypass closed: agent chats/messages read-only (POST/PATCH 403
// + audit), agent GET still scoped, admin write still allowed
route = () => ({ ok: true, status: 201, body: [{ id: 1 }] });
for (const table of ['crm_chats', 'crm_messages']) {
  for (const method of ['POST', 'PATCH']) {
    calls = [];
    r = mockRes();
    await dbHandler({ method, query: { table, id: '1' }, headers: { cookie: agentCookie },
      body: { phone: '+919999999999', sender: 'agent', agent: 'Jasmeet' } }, r);
    assert.equal(r.statusCode, 403, table + ' ' + method);
    assert.ok(!calls.some(c => (c.method === 'POST' || c.method === 'PATCH') &&
      c.url.includes('/rest/v1/' + table)), 'no write reached DB: ' + table);
    assert.ok(auditCalls().some(c => c.body.action === 'write_denied_agent_readonly'),
      'denied write audit-logged: ' + table);
  }
}
calls = [];
await dbHandler({ method: 'GET', query: { table: 'crm_messages' }, headers: { cookie: agentCookie } }, mockRes());
assert.ok(calls.some(c => c.url.includes('crm_chats?select=phone&agent=eq.Jasmeet')) &&
  !calls.some(c => c.url.includes('crm_messages?select=*&agent=eq.Jasmeet')),
  'agent GET messages scoped to own+pool chat identities only; no own-outbound merge after reassignment');
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_messages' }, headers: { cookie: adminCookie },
  body: { phone: '+919999999999', sender: 'admin', agent: 'Jasmeet' } }, r);
assert.equal(r.statusCode, 201, 'admin can still write messages');
console.log('PASS 15 agent chats/messages read-only 403 + audit, admin write ok');

// 16) Admin password reset (no SMTP): agent denied, admin-target denied,
// legacy hash + Supabase Auth modes, audit, no plain password stored
delete process.env.AUTH_MODE;
const targetAgent = { id: 2, email: 'jasmeet@example.com', name: 'Jasmeet', role: 'Agent', auth_user_id: 'auth-uuid-2' };
route = (c) => {
  if (c.url.includes('crm_users?id=eq.2') && c.method === 'GET') return { ok: true, status: 200, body: [targetAgent] };
  if (c.url.includes('crm_users?id=eq.1') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin' }] };
  return { ok: true, status: 200, body: [{ id: 2 }] };
};
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: agentCookie, 'x-forwarded-for': '10.0.1.1' },
  body: { action: 'admin-reset-password', userId: 2, newPassword: 'temporary123' } }, r);
assert.equal(r.statusCode, 403, 'agent cannot admin-reset');
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.1.2' },
  body: { action: 'admin-reset-password', userId: 2, newPassword: 'temporary123' } }, r);
assert.equal(r.statusCode, 401, 'no session cannot admin-reset');
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: adminCookie, 'x-forwarded-for': '10.0.1.3' },
  body: { action: 'admin-reset-password', userId: 1, newPassword: 'temporary123' } }, r);
assert.equal(r.statusCode, 403, 'admin target cannot be reset here');
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: adminCookie, 'x-forwarded-for': '10.0.1.4' },
  body: { action: 'admin-reset-password', userId: 2, newPassword: 'short' } }, r);
assert.equal(r.statusCode, 400, 'short password rejected');
calls = [];
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: adminCookie, 'x-forwarded-for': '10.0.1.5' },
  body: { action: 'admin-reset-password', userId: 2, newPassword: 'temporary123' } }, r);
assert.equal(r.statusCode, 200, 'legacy admin reset ok');
const legacyPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_users'));
assert.ok(legacyPatch.body.pass_hash.startsWith('scrypt$') &&
  verifyPassword('temporary123', legacyPatch.body.pass_hash), 'legacy reset stores scrypt hash');
assert.ok(!JSON.stringify(legacyPatch.body).includes('temporary123'), 'no plain password stored');
assert.ok(auditCalls().some(c => c.body.action === 'admin_reset_password'), 'reset audit-logged');
process.env.AUTH_MODE = 'supabase';
calls = [];
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: adminCookie, 'x-forwarded-for': '10.0.1.6' },
  body: { action: 'admin-reset-password', userId: 2, newPassword: 'temporary456' } }, r);
assert.equal(r.statusCode, 200, 'supabase admin reset ok');
assert.ok(calls.some(c => c.method === 'PUT' && c.url.includes('/auth/v1/admin/users/auth-uuid-2') &&
  c.body.password === 'temporary456'), 'password set via Supabase Auth Admin API, no SMTP');
assert.ok(calls.filter(c => c.method === 'PATCH' && c.url.includes('crm_users'))
  .every(c => c.body.must_change_password === true &&
    !('pass' in c.body) && !('pass_hash' in c.body)),
  'supabase reset: only must_change_password flag written, no password column');
delete process.env.AUTH_MODE;
console.log('PASS 16 admin-reset-password admin-only, legacy + Supabase, audit');

// 17) Round-robin lead assignment instead of always the first agent
const team = [{ name: 'Tarun', role: 'Admin' }, { name: 'Jasmeet', role: 'Agent' },
  { name: 'SecondAgent', role: 'Agent' }];
async function assignedAfter(lastAgent) {
  route = (c) => {
    if (c.url.includes('crm_users')) return { ok: true, status: 200, body: team };
    if (c.url.includes('crm_leads')) return { ok: true, status: 200,
      body: lastAgent ? [{ agent: lastAgent, source: 'Meta', created_by: 'meta' }] : [] };
    return { ok: true, status: 200, body: [] };
  };
  return pickAgent();
}
assert.equal(await assignedAfter(null), 'Jasmeet', 'first lead -> first agent');
assert.equal(await assignedAfter('Jasmeet'), 'SecondAgent', 'next lead rotates');
assert.equal(await assignedAfter('SecondAgent'), 'Jasmeet', 'rotation wraps');
assert.equal(await assignedAfter('RemovedAgent'), 'Jasmeet', 'unknown last agent -> first');
route = (c) => c.url.includes('crm_users')
  ? { ok: true, status: 200, body: [team[0], team[1]] }
  : { ok: true, status: 200, body: [] };
assert.equal(await pickAgent(), 'Jasmeet', 'single agent still gets every lead');
console.log('PASS 17 round-robin assignment rotates across agents');

// 18) OTP existence leak: identical answers for known vs unknown email
function otpRoute(known, otpOk) {
  return (c) => {
    if (c.url.includes('crm_users') && c.method === 'GET')
      return { ok: true, status: 200, body: known ? [{ id: 2, email: 'jasmeet@example.com', role: 'Agent' }] : [] };
    if (c.url.includes('/auth/v1/otp') || c.url.includes('/auth/v1/verify'))
      return otpOk ? { ok: true, status: 200, body: { access_token: 'sb-token' } }
                   : { ok: false, status: 400, body: {} };
    return { ok: true, status: 200, body: [] };
  };
}
let ipN = 10;
async function otpCall(body) {
  const rr = mockRes();
  await otpHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.2.' + (ipN++) }, body }, rr);
  return rr;
}
route = otpRoute(false, false);
const sendUnknown = await otpCall({ action: 'send', email: 'nobody@example.com' });
route = otpRoute(true, false); // known account, OTP email delivery fails
const sendKnownFail = await otpCall({ action: 'send', email: 'jasmeet@example.com' });
assert.equal(sendUnknown.statusCode, 200);
assert.equal(sendKnownFail.statusCode, 200, 'send failure not revealed');
assert.deepEqual(Object.keys(sendKnownFail.body).sort(), Object.keys(sendUnknown.body).sort());
route = otpRoute(false, false);
const verifyUnknown = await otpCall({ action: 'verify', email: 'nobody@example.com', otp: '123456' });
route = otpRoute(true, false);
const verifyKnown = await otpCall({ action: 'verify', email: 'jasmeet@example.com', otp: '123456' });
assert.equal(verifyUnknown.statusCode, verifyKnown.statusCode);
assert.equal(verifyUnknown.body.error, verifyKnown.body.error);
route = otpRoute(false, false);
const resetUnknown = await otpCall({ action: 'reset', email: 'nobody@example.com', newpass: 'newpassword1', resetToken: 'x' });
route = otpRoute(true, false);
const resetKnownBad = await otpCall({ action: 'reset', email: 'jasmeet@example.com', newpass: 'newpassword1', resetToken: 'x' });
assert.equal(resetUnknown.statusCode, resetKnownBad.statusCode);
assert.equal(resetUnknown.body.error, resetKnownBad.body.error);
route = otpRoute(false, false);
const resetShortUnknown = await otpCall({ action: 'reset', email: 'nobody@example.com', newpass: 'short', resetToken: 'x' });
assert.equal(resetShortUnknown.body.error, 'Password must be at least 8 characters.');
console.log('PASS 18 OTP send/verify/reset do not reveal account existence');


// 19) Rename bypass closed: agent PATCH follow-up strips name/phone/agent,
// POST follow-up done:true forced false for agent AND admin, phone derived
const fuRow = { id: 5, name: 'Cust A (+919999999999)', phone: '+919999999999',
  agent: 'Jasmeet', note: 'call', done: false, created_at: '2027-01-01T10:00:00.000Z' };
route = (c) => c.method === 'GET' && c.url.includes('crm_followups')
  ? { ok: true, status: 200, body: [fuRow] }
  : { ok: true, status: 200, body: [{ id: 5 }] };
calls = [];
r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_followups', id: '5' },
  headers: { cookie: agentCookie },
  body: { name: 'Other (+918888888888)', phone: '+918888888888', agent: 'OtherAgent', note: 'called' } }, r);
assert.equal(r.statusCode, 200);
const fuPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_followups'));
assert.ok(!('name' in fuPatch.body) && !('phone' in fuPatch.body) && !('agent' in fuPatch.body),
  'agent cannot rename/re-phone/reassign a follow-up');
assert.equal(fuPatch.body.note, 'called', 'normal edit still works');
for (const cookie of [agentCookie, adminCookie]) {
  // assignmentError fails closed on an unreadable team list (merge batch),
  // so the stub must answer the crm_users read with a real team.
  route = (c) => c.method === 'GET' && c.url.includes('crm_users')
    ? { ok: true, status: 200, body: [
        { name: 'Tarun', role: 'Admin' }, { name: 'Jasmeet', role: 'Agent' }] }
    : { ok: true, status: 201, body: [{ id: 6 }] };
  calls = [];
  r = mockRes();
  await dbHandler({ method: 'POST', query: { table: 'crm_followups' }, headers: { cookie },
    body: { name: 'Cust B (+919999999999)', agent: 'Jasmeet', time: '2027-01-02T10:00:00Z', done: true } }, r);
  assert.equal(r.statusCode, 201);
  const ins = calls.find(c => c.method === 'POST' && c.url.includes('crm_followups'));
  assert.equal(ins.body.done, false, 'POST done:true forced false (agent and admin)');
  assert.equal(ins.body.phone, '+919999999999', 'phone derived server-side from name');
}
console.log('PASS 19 follow-up rename/phone/agent immutable for agent, POST done forced false');

// 20) Mark Done gate bound to this agent + after follow-up creation:
// historical / other-agent / Kiara / customer / wrong-phone replies -> 409,
// own reply after creation -> 200, admin override -> 200 + audit
function gateRoute(messages) {
  return (c) => {
    if (c.url.includes('crm_followups') && c.method === 'GET')
      return { ok: true, status: 200, body: [fuRow] };
    if (c.url.includes('crm_messages') && c.method === 'GET')
      return { ok: true, status: 200, body: messages };
    return { ok: true, status: 200, body: [{ id: 5, done: true }] };
  };
}
const msg = (over) => ({ id: 1, phone: '+919999999999', sender: 'agent', agent: 'Jasmeet',
  created_at: '2027-01-01T11:00:00.000Z', ...over });
async function markDone(cookie, messages) {
  route = gateRoute(messages); calls = [];
  const rr = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_followups', id: '5' },
    headers: { cookie }, body: { done: true } }, rr);
  return rr;
}
assert.equal((await markDone(agentCookie, [])).statusCode, 409, 'no reply -> 409');
assert.ok(auditCalls().some(c => c.body.action === 'mark_done_denied'), 'denied Mark Done audit-logged');
assert.equal((await markDone(agentCookie, [msg({ created_at: '2027-01-01T09:00:00.000Z' })])).statusCode,
  409, 'historical reply before follow-up creation -> 409');
assert.equal((await markDone(agentCookie, [msg({ agent: 'OtherAgent' })])).statusCode,
  409, "another agent's reply -> 409");
assert.equal((await markDone(agentCookie, [msg({ sender: 'kiara', agent: '' })])).statusCode,
  409, 'Kiara bot reply -> 409');
// Legacy bot rows (sender stored under the pre-rename name) never unlock either.
assert.equal((await markDone(agentCookie, [msg({ sender: 'priya', agent: '' })])).statusCode,
  409, 'legacy bot reply (old sender value) -> 409');
assert.equal((await markDone(agentCookie, [msg({ sender: 'customer' })])).statusCode,
  409, 'inbound customer message -> 409');
assert.equal((await markDone(agentCookie, [msg({ phone: '+918888888888' })])).statusCode,
  409, 'reply to a different customer -> 409');
r = await markDone(agentCookie, [msg({})]);
assert.equal(r.statusCode, 200, 'own reply after creation -> Mark Done allowed');
const gateQuery = calls.find(c => c.url.includes('crm_messages') && c.method === 'GET');
assert.ok(gateQuery.url.includes('agent=eq.Jasmeet') && gateQuery.url.includes('sender=eq.agent') &&
  gateQuery.url.includes('created_at=gte.'), 'gate query is agent/sender/time filtered, not last-500 scan');
r = await markDone(adminCookie, []);
assert.equal(r.statusCode, 200, 'admin override allowed');
assert.ok(auditCalls().some(c => c.body.action === 'mark_done_admin_override'), 'admin override audit-logged');
console.log('PASS 20 Mark Done gate: own-agent + after-creation only, admin override audited');

// 21) Webhook writer: inbound + Kiara outbound + agent echo recorded in
// crm_chats/crm_messages with dedupe id; DB failure never breaks Kiara;
// bad signature writes nothing
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
process.env.PHONE_NUMBER_ID = 'test-phone-id';
function webhookReq(payloadObj, secret) {
  const raw = JSON.stringify(payloadObj);
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const listeners = {};
  return { method: 'POST', query: {}, headers: { 'x-hub-signature-256': sig },
    on(ev, fn) { listeners[ev] = fn; if (ev === 'end') { listeners.data(Buffer.from(raw)); fn(); } } };
}
function webhookRoute(dbOk) {
  return (c) => {
    if (c.url.includes('printwellco.in')) return { ok: true, status: 200, body: { products: [] } };
    if (c.url.includes('graph.facebook.com'))
      return { ok: true, status: 200, body: { messages: [{ id: 'wamid.OUT1' }] } };
    if (!dbOk) return { ok: false, status: 500, body: { message: 'db down' } };
    if (c.url.includes('crm_leads')) return { ok: true, status: 200,
      body: [{ agent: 'Jasmeet', phone: '+919999999999', source: 'Meta',
        source_lead_id: 'lead-1', created_by: 'meta' }] };
    if (c.url.includes('crm_chats') && c.method === 'GET') return { ok: true, status: 200, body: [] };
    return { ok: true, status: 201, body: [{ id: 77 }] };
  };
}
const inboundPayload = { entry: [{ changes: [{ field: 'messages', value: {
  contacts: [{ profile: { name: 'Cust A' }, wa_id: '919999999999' }],
  messages: [{ from: '919999999999', id: 'wamid.IN1', timestamp: '1798761600',
    type: 'text', text: { body: 'hoodie price?' } }],
} }] }] };
route = webhookRoute(true); calls = [];
r = mockRes();
await webhookHandler(webhookReq(inboundPayload, 'test-wa-secret'), r);
assert.equal(r.statusCode, 200);
const msgInserts = () => calls.filter(c => c.method === 'POST' && c.url.includes('crm_messages'));
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_chats') &&
  c.body.phone === '+919999999999' && c.body.agent === 'Jasmeet'), 'chat created, assigned agent credited');
let ins = msgInserts();
assert.equal(ins.length, 2, 'inbound + Kiara outbound both recorded');
assert.equal(ins[0].body.sender, 'customer');
assert.equal(ins[0].body.wa_message_id, 'wamid.IN1');
assert.equal(ins[0].body.agent, 'Jasmeet', 'inbound visible to assigned agent');
assert.ok(ins[0].url.includes('on_conflict=wa_message_id'), 'dedupe on WhatsApp message id');
assert.equal(ins[1].body.sender, 'kiara', 'bot reply recorded as kiara, not agent');
assert.equal(ins[1].body.agent, '', 'Kiara reply credits no agent (cannot unlock Mark Done)');
assert.equal(ins[1].body.wa_message_id, 'wamid.OUT1');
assert.ok(calls.some(c => c.url.includes('graph.facebook.com')), 'Kiara reply still sent');
// Agent echo (shared-inbox reply) -> sender agent, assigned agent credited
const echoPayload = { entry: [{ changes: [{ field: 'smb_message_echoes', value: {
  message_echoes: [{ from: '910000000000', to: '919999999999', id: 'wamid.ECHO1',
    timestamp: '1798765200', type: 'text', text: { body: 'Ji, rate bhej diya hai' } }],
} }] }] };
route = webhookRoute(true); calls = [];
r = mockRes();
await webhookHandler(webhookReq(echoPayload, 'test-wa-secret'), r);
assert.equal(r.statusCode, 200);
ins = msgInserts();
assert.equal(ins.length, 1);
assert.equal(ins[0].body.sender, 'agent');
assert.equal(ins[0].body.agent, 'Jasmeet', 'echo credited to assigned agent (gate can unlock)');
assert.equal(ins[0].body.wa_message_id, 'wamid.ECHO1');
// DB down: Kiara reply still goes out, webhook still 200
route = webhookRoute(false); calls = [];
r = mockRes();
await webhookHandler(webhookReq(inboundPayload, 'test-wa-secret'), r);
assert.equal(r.statusCode, 200, 'DB failure does not fail the webhook');
assert.ok(calls.some(c => c.url.includes('graph.facebook.com')), 'Kiara reply sent despite DB failure');
// Bad signature: 401, nothing recorded, no reply
route = webhookRoute(true); calls = [];
r = mockRes();
await webhookHandler(webhookReq(inboundPayload, 'wrong-secret'), r);
assert.equal(r.statusCode, 401);
assert.equal(calls.length, 0, 'bad signature: no DB write, no WhatsApp send');
// Pre-004 schema (extended columns missing): falls back to core insert
route = (c) => {
  const base = webhookRoute(true)(c);
  if (c.url.includes('crm_messages') && c.url.includes('on_conflict'))
    return { ok: false, status: 400, body: { message: 'column does not exist' } };
  return base;
};
calls = [];
r = mockRes();
await webhookHandler(webhookReq(echoPayload, 'test-wa-secret'), r);
assert.equal(r.statusCode, 200);
ins = msgInserts();
assert.equal(ins.length, 2, 'extended insert failed -> core fallback insert');
assert.ok(!('wa_message_id' in ins[1].body) && ins[1].body.sender === 'agent',
  'core fallback still records the agent reply');
delete process.env.WHATSAPP_APP_SECRET;
console.log('PASS 21 webhook records inbound/Kiara/echo, dedupe id, DB failure safe, bad sig 401');

// 22) Partial unique indexes break PostgREST on_conflict (42P10): sql/001 +
// sql/004 must create NON-partial unique indexes on source_lead_id /
// wa_message_id and drop a previously created partial index of the same name
// (mock fetch cannot catch this, so assert on the SQL text itself)
for (const [file, index, column] of [
  ['../sql/001_security.sql', 'crm_leads_source_lead_id_key', 'source_lead_id'],
  ['../sql/004_mark_done_gate_and_messages.sql', 'crm_messages_wa_message_id_key', 'wa_message_id'],
]) {
  const sql = readFileSync(new URL(file, import.meta.url), 'utf8');
  const create = sql.match(new RegExp(
    'create unique index if not exists ' + index + '\\s+on [^;]+;', 'i'));
  assert.ok(create, file + ' creates unique index ' + index);
  assert.ok(create[0].includes('(' + column + ')'), index + ' is on ' + column);
  assert.ok(!/\bwhere\b/i.test(create[0]),
    index + ' must NOT be partial (on_conflict inference would fail)');
  assert.ok(sql.includes("indexname = '" + index + "'") &&
    sql.includes('drop index public.' + index),
    file + ' drops a previously created partial ' + index + ' (idempotent re-run)');
}
assert.ok(readFileSync(new URL('../sql/001_security.sql', import.meta.url), 'utf8')
  .includes('add column if not exists created_by'),
  'sql/001 adds server-set crm_leads.created_by');
console.log('PASS 22 non-partial unique indexes + partial-index drop in sql/001+004');

// 23) Gate type-juggling: PATCH done:"true"/1/"1"/"TRUE" must hit the same
// gate as done:true (PostgREST would cast them to boolean), and the value
// written to the DB is always a real boolean
async function markDoneValue(cookie, value, messages) {
  route = gateRoute(messages); calls = [];
  const rr = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_followups', id: '5' },
    headers: { cookie }, body: { done: value } }, rr);
  return rr;
}
for (const v of ['true', 1, '1', 'TRUE', ' true ', 't', 'yes', 'on']) {
  r = await markDoneValue(agentCookie, v, []);
  assert.equal(r.statusCode, 409, 'done=' + JSON.stringify(v) + ' without reply -> 409');
  assert.ok(!calls.some(c => c.method === 'PATCH' && c.url.includes('crm_followups')),
    'no DB write for gated done=' + JSON.stringify(v));
  assert.ok(auditCalls().some(c => c.body.action === 'mark_done_denied'),
    'denied type-juggled Mark Done audit-logged');
}
r = await markDoneValue(agentCookie, 'true', [msg({})]);
assert.equal(r.statusCode, 200, 'done:"true" with own reply -> allowed');
assert.equal(calls.find(c => c.method === 'PATCH' && c.url.includes('crm_followups')).body.done,
  true, 'string "true" normalized to boolean true before DB write');
for (const v of ['false', 0, '0', null, 'garbage', {}]) {
  r = await markDoneValue(agentCookie, v, []);
  assert.equal(r.statusCode, 200, 'done=' + JSON.stringify(v) + ' is not-done, no gate');
  assert.equal(calls.find(c => c.method === 'PATCH' && c.url.includes('crm_followups')).body.done,
    false, 'done=' + JSON.stringify(v) + ' normalized to boolean false');
}
r = await markDoneValue(adminCookie, 'true', []);
assert.equal(r.statusCode, 200, 'admin override also applies to done:"true"');
assert.ok(auditCalls().some(c => c.body.action === 'mark_done_admin_override'),
  'admin type-juggled override audit-logged');
console.log('PASS 23 Mark Done gate cannot be type-juggled (done normalized server-side)');

// 24) Echo-credit gaming via leads: agent POST cannot forge Meta identity,
// agent PATCH cannot repoint phone/source/source_lead_id, admin can (audited),
// and the webhook lead fallback credits only Meta/admin-created leads
route = () => ({ ok: true, status: 201, body: [{ id: 11 }] });
calls = [];
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_leads' },
  headers: { cookie: agentCookie },
  body: { name: 'Planted', phone: '+918888888888', source: 'Meta',
    source_lead_id: 'forged-1', created_by: 'admin', agent: 'OtherAgent' } }, r);
assert.equal(r.statusCode, 201);
let leadWrite = calls.find(c => c.method === 'POST' && c.url.includes('/rest/v1/crm_leads'));
assert.equal(leadWrite.body.agent, 'Jasmeet', 'agent lead forced to self');
assert.equal(leadWrite.body.source, 'Manual', 'agent cannot forge source=Meta');
assert.ok(!('source_lead_id' in leadWrite.body), 'agent source_lead_id stripped on POST');
assert.equal(leadWrite.body.created_by, 'agent', 'created_by server-set, body value ignored');
assert.equal(leadWrite.body.phone, '+918888888888', 'agent keeps phone they entered (callable)');
route = (c) => c.method === 'GET'
  ? { ok: true, status: 200, body: [{ id: 11, agent: 'Jasmeet', name: 'Planted' }] }
  : { ok: true, status: 200, body: [{ id: 11 }] };
calls = [];
r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '11' },
  headers: { cookie: agentCookie },
  body: { phone: '+917777777777', source: 'Meta', source_lead_id: 'forged-2',
    created_by: 'admin', status: 'Called' } }, r);
assert.equal(r.statusCode, 200);
leadWrite = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_leads'));
assert.ok(!('phone' in leadWrite.body) && !('source' in leadWrite.body) &&
  !('source_lead_id' in leadWrite.body) && !('created_by' in leadWrite.body),
  'agent PATCH strips phone/source/source_lead_id/created_by');
assert.equal(leadWrite.body.status, 'Called', 'normal lead edit still works');
// Admin identity edits allowed + audited (field names in audit detail)
route = () => ({ ok: true, status: 200, body: [{ id: 11 }] });
calls = [];
r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '11' },
  headers: { cookie: adminCookie },
  body: { phone: '+917777777777', source: 'Meta', source_lead_id: 'real-1' } }, r);
assert.equal(r.statusCode, 200);
leadWrite = calls.find(c => c.method === 'PATCH' && c.url.includes('crm_leads'));
assert.equal(leadWrite.body.phone, '+917777777777', 'admin may correct lead phone');
assert.equal(leadWrite.body.source_lead_id, 'real-1', 'admin may set source_lead_id');
assert.ok(auditCalls().some(c => c.body.action === 'update' &&
  ['phone', 'source', 'source_lead_id'].every(f => c.body.detail.fields.includes(f))),
  'admin identity edit audit-logged with field names');
route = (c) => c.method === 'GET' && c.url.includes('crm_users')
  ? { ok: true, status: 200, body: [
      { name: 'Tarun', role: 'Admin' }, { name: 'Jasmeet', role: 'Agent' }] }
  : { ok: true, status: 201, body: [{ id: 12 }] };
calls = [];
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_leads' },
  headers: { cookie: adminCookie },
  body: { name: 'AdminLead', phone: '+916666666666', source: 'Walk-in', agent: 'Jasmeet' } }, r);
assert.equal(r.statusCode, 201);
leadWrite = calls.find(c => c.method === 'POST' && c.url.includes('/rest/v1/crm_leads'));
assert.equal(leadWrite.body.created_by, 'admin', 'admin lead marked created_by=admin');
assert.ok(auditCalls().some(c => c.body.action === 'create' &&
  c.body.detail.fields.includes('phone')), 'admin lead create audit-logged with fields');
// Webhook fallback: only Meta/admin-created leads credit an agent
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
async function echoCredit(leads) {
  route = (c) => {
    if (c.url.includes('crm_leads') && c.method === 'GET')
      return { ok: true, status: 200, body: leads };
    if (c.url.includes('crm_chats') && c.method === 'GET')
      return { ok: true, status: 200, body: [] };
    return { ok: true, status: 201, body: [{ id: 88 }] };
  };
  calls = [];
  const rr = mockRes();
  await webhookHandler(webhookReq(echoPayload, 'test-wa-secret'), rr);
  assert.equal(rr.statusCode, 200);
  const m = calls.find(c => c.method === 'POST' && c.url.includes('crm_messages'));
  const chat = calls.find(c => c.method === 'POST' && c.url.includes('crm_chats'));
  return { msgAgent: m.body.agent, chatAgent: chat.body.agent };
}
const victim = { phone: '+919999999999' };
let credit = await echoCredit([{ ...victim, agent: 'Jasmeet', source: 'Manual', created_by: 'agent' }]);
assert.equal(credit.msgAgent, '', 'agent-planted lead gives NO echo credit');
assert.equal(credit.chatAgent, '', 'agent-planted lead gives NO chat visibility');
credit = await echoCredit([{ ...victim, agent: 'Jasmeet', source: 'Manual' }]);
assert.equal(credit.msgAgent, '', 'legacy manual lead (no creator marker) fails closed');
credit = await echoCredit([{ ...victim, agent: 'Jasmeet', source: 'Meta', source_lead_id: 'lead-9' }]);
assert.equal(credit.msgAgent, 'Jasmeet', 'legacy Meta lead (source+id) still credits');
credit = await echoCredit([{ ...victim, agent: 'Jasmeet', source: 'Walk-in', created_by: 'admin' }]);
assert.equal(credit.msgAgent, 'Jasmeet', 'admin-created lead credits its agent');
credit = await echoCredit([
  { ...victim, agent: 'Jasmeet', source: 'Manual', created_by: 'agent' }, // newer planted
  { ...victim, agent: 'OtherAgent', source: 'Meta', source_lead_id: 'lead-9', created_by: 'meta' },
]);
assert.equal(credit.msgAgent, 'OtherAgent',
  'newer planted lead cannot shadow the real Meta lead agent');
delete process.env.WHATSAPP_APP_SECRET;
console.log('PASS 24 echo credit only from Meta/admin leads; lead identity immutable for agents');


// 25) Temporary preview viewer login: preview-env + expiry only, read-only
delete process.env.AUTH_MODE;
process.env.VERCEL_ENV = 'preview';
process.env.PREVIEW_TEMP_PASSWORD = 'preview-test-password-123';
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 3600e3).toISOString();
stored = { id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin', pass_hash: null };
route = () => ({ ok: true, status: 200, body: [stored] });
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.25' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 200, 'preview temp login works before auth migration');
assert.equal(r.body.user.preview, true);
const previewCookie = r.headers['Set-Cookie'].split(';')[0];
assert.equal(readSession({ headers: { cookie: previewCookie } }).preview, true);
// Read allowed, every write blocked
route = () => ({ ok: true, status: 200, body: [] });
r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'crm_leads' }, headers: { cookie: previewCookie } }, r);
assert.equal(r.statusCode, 200, 'preview can read dashboard data');
for (const method of ['POST', 'PATCH', 'DELETE']) {
  r = mockRes();
  await dbHandler({ method, query: { table: 'crm_leads', id: '1' },
    headers: { cookie: previewCookie }, body: { name: 'X' } }, r);
  assert.equal(r.statusCode, 403, 'preview ' + method + ' blocked');
}
r = mockRes();
await authHandler({ method: 'POST', headers: { cookie: previewCookie },
  body: { action: 'change-password', currentPassword: 'preview-test-password-123', newPassword: 'newpassword123' } }, r);
assert.equal(r.statusCode, 403, 'preview cannot change password');
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: previewCookie }, body: { form_id: '1' } }, r);
assert.equal(r.statusCode, 403, 'preview cannot run admin backfill');
// Production env: same password must NOT work
process.env.VERCEL_ENV = 'production';
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.26' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 401, 'temp password dead in production');
// Expired window: must NOT work even in preview
process.env.VERCEL_ENV = 'preview';
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() - 1000).toISOString();
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.27' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 401, 'expired temp password rejected');
delete process.env.VERCEL_ENV;
delete process.env.PREVIEW_TEMP_PASSWORD;
delete process.env.PREVIEW_TEMP_LOGIN_UNTIL;
console.log('PASS 25 preview temp login preview-only + expiry + read-only');


// 25b) Reviewer P1 fixes: session env-bound, agent/far-future rejected, webhook preview fail-closed
process.env.VERCEL_ENV = 'preview';
process.env.PREVIEW_TEMP_PASSWORD = 'preview-test-password-123';
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 3600e3).toISOString();
stored = { id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin', pass_hash: null };
route = () => ({ ok: true, status: 200, body: [stored] });
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.28' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 200);
const pc2 = r.headers['Set-Cookie'].split(';')[0];
assert.ok(readSession({ headers: { cookie: pc2 } }), 'preview session valid inside window');
process.env.VERCEL_ENV = 'production';
assert.equal(readSession({ headers: { cookie: pc2 } }), null, 'preview cookie dead in production');
process.env.VERCEL_ENV = 'preview';
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() - 1000).toISOString();
assert.equal(readSession({ headers: { cookie: pc2 } }), null, 'preview session dies at expiry');
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 3600e3).toISOString();
delete process.env.PREVIEW_TEMP_PASSWORD;
assert.equal(readSession({ headers: { cookie: pc2 } }), null, 'removing env revokes preview session');
process.env.PREVIEW_TEMP_PASSWORD = 'preview-test-password-123';
// Agent row cannot use temp password
stored = { id: 2, email: 'jasmeet@example.com', name: 'Jasmeet', role: 'Agent', pass_hash: null };
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.29' },
  body: { action: 'login', email: 'jasmeet@example.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 401, 'agent cannot use preview temp password');
// Far-future UNTIL typo rejected (48h cap)
stored = { id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin', pass_hash: null };
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 30 * 24 * 3600e3).toISOString();
r = mockRes();
await authHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.30' },
  body: { action: 'login', email: 'printsubkuch@gmail.com', password: 'preview-test-password-123' } }, r);
assert.equal(r.statusCode, 401, 'far-future UNTIL rejected');
// Webhook unsigned in preview: fail closed, nothing recorded
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 3600e3).toISOString();
delete process.env.WHATSAPP_APP_SECRET;
delete process.env.META_APP_SECRET;
calls = [];
r = mockRes();
await webhookHandler(webhookReq({ entry: [{ changes: [{ value: { messages: [{ from: '919999999999', id: 'wamid.X', text: { body: 'hi' } }] } }] }] }, 'whatever'), r);
assert.equal(r.statusCode, 503, 'preview webhook fail-closed without secret');
assert.equal(calls.length, 0, 'nothing recorded from preview webhook');
process.env.META_APP_SECRET = 'test-meta-secret';
delete process.env.VERCEL_ENV;
delete process.env.PREVIEW_TEMP_PASSWORD;
delete process.env.PREVIEW_TEMP_LOGIN_UNTIL;
console.log('PASS 25b preview session env-bound + agent/far-future/webhook fail-closed');

// 26) Shopify sync token endpoint: CRON_SECRET only, orders-only, dedupe
const shopifySyncHandler = (await import('../api/_shopify-sync.js')).default;
process.env.CRON_SECRET = 'test-cron-secret-0123456789';
let orderRows = [{ order_no: '#SE1030' }];
route = (call) => {
  if (call.url.includes('crm_orders') && call.method === 'GET') return { ok: true, status: 200, body: orderRows };
  if (call.url.includes('crm_orders') && call.method === 'POST') {
    orderRows.push({ order_no: call.body.order_no });
    return { ok: true, status: 201, body: [{ id: 100 + orderRows.length, ...call.body }] };
  }
  return { ok: true, status: 201, body: [] }; // audit log
};
const syncAuth = { authorization: 'Bearer test-cron-secret-0123456789' };
r = mockRes(); calls = [];
await shopifySyncHandler({ method: 'GET', headers: {}, query: {} }, r);
assert.equal(r.statusCode, 401, 'sync GET without token rejected');
r = mockRes();
await shopifySyncHandler({ method: 'GET', headers: { authorization: 'Bearer wrong' }, query: {} }, r);
assert.equal(r.statusCode, 401, 'sync GET wrong token rejected');
r = mockRes();
await shopifySyncHandler({ method: 'GET', headers: syncAuth, query: {} }, r);
assert.equal(r.statusCode, 200, 'sync GET with token ok');
assert.deepEqual(r.body.orders, [{ order_no: '#SE1030' }], 'sync GET returns order numbers only');
r = mockRes(); calls = [];
await shopifySyncHandler({ method: 'POST', headers: syncAuth, query: {},
  body: { orders: [
    { order_no: '#SE1030', customer: 'Dup', total: 100 },
    { order_no: '#SE1031', customer: 'New', total: '499', evil: 'x', pass_hash: 'y' },
    { order_no: '#SE1031', customer: 'DupInBatch', total: 1 },
  ] } }, r);
assert.equal(r.statusCode, 200);
assert.equal(r.body.inserted, 1, 'only the new order inserted');
assert.equal(r.body.updated, 1, 'existing order updated in place (upsert)');
assert.equal(r.body.skipped, 1, 'in-batch duplicate skipped');
const insertedCall = calls.find(c => c.url.includes('crm_orders') && c.method === 'POST');
assert.ok(insertedCall && !('evil' in insertedCall.body) && !('pass_hash' in insertedCall.body),
  'field allowlist enforced');
assert.equal(insertedCall.body.total, 499, 'total coerced to number');
// Re-run inserts nothing (idempotent)
r = mockRes();
await shopifySyncHandler({ method: 'POST', headers: syncAuth, query: {},
  body: { orders: [{ order_no: '#SE1031', total: 499 }] } }, r);
assert.equal(r.body.inserted, 0, 're-run inserts nothing');
assert.equal(r.body.updated, 1, 're-run updates status instead of duplicating');
// Invalid order / oversized batch rejected, nothing written
r = mockRes(); calls = [];
await shopifySyncHandler({ method: 'POST', headers: syncAuth, query: {},
  body: { orders: [{ customer: 'No order no' }] } }, r);
assert.equal(r.statusCode, 400, 'order without order_no rejected');
r = mockRes();
await shopifySyncHandler({ method: 'POST', headers: syncAuth, query: {},
  body: { orders: Array.from({ length: 51 }, (_, i) => ({ order_no: '#X' + i })) } }, r);
assert.equal(r.statusCode, 400, 'batch over 50 rejected');
// Fail closed when secret unset; DELETE never allowed
delete process.env.CRON_SECRET;
r = mockRes();
await shopifySyncHandler({ method: 'GET', headers: syncAuth, query: {} }, r);
assert.equal(r.statusCode, 401, 'sync fails closed without CRON_SECRET');
process.env.CRON_SECRET = 'test-cron-secret-0123456789';
r = mockRes();
await shopifySyncHandler({ method: 'DELETE', headers: syncAuth, query: {} }, r);
assert.equal(r.statusCode, 405, 'sync endpoint has no delete');
delete process.env.CRON_SECRET;
console.log('PASS 26 shopify sync token endpoint: auth, dedupe, allowlist, fail-closed');


// 27) Facebook/Instagram + WhatsApp lead ingestion, CRM send, subscriptions
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
process.env.PAGE_ACCESS_TOKEN = 'test-page-token';
process.env.PHONE_NUMBER_ID = 'test-phone-id';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
route = (c) => {
  if (c.url.includes('printwellco.in')) return { ok: true, status: 200, body: { products: [] } };
  if (c.url.includes('graph.facebook.com') && c.url.includes('/messages'))
    return { ok: true, status: 200, body: { messages: [{ id: 'wamid.OUT2' }], message_id: 'mid.OUT2' } };
  if (c.url.includes('graph.facebook.com')) return { ok: true, status: 200, body: { name: 'FB Cust' } };
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [
    { id: 1, name: 'Tarun', role: 'Admin' }, { id: 2, name: 'Jasmeet', role: 'Agent' }] };
  if (c.url.includes('crm_chats') && c.method === 'GET') return { ok: true, status: 200, body: [] };
  if (c.url.includes('crm_leads') && c.method === 'GET') return { ok: true, status: 200, body: [] };
  return { ok: true, status: 201, body: [{ id: 88 }] };
};
// Facebook Messenger inbound -> chat + lead (fb: identity, dedupe key)
calls = []; r = mockRes();
await webhookHandler(webhookReq({ object: 'page', entry: [{ messaging: [{
  sender: { id: '111222333' }, recipient: { id: 'page1' }, timestamp: 1798761600000,
  message: { mid: 'mid.IN1', text: 'hoodie rate?' } }] }] }, 'test-wa-secret'), r);
assert.equal(r.statusCode, 200);
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_chats') &&
  c.body.phone === 'fb:111222333' && c.body.agent === 'Jasmeet'), 'FB chat created + assigned');
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_leads') &&
  c.body.source === 'Facebook' && c.body.source_lead_id === 'fb:111222333'),
  'FB lead created deduped by PSID');
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_messages') &&
  c.body.sender === 'customer' && c.body.wa_message_id === 'mid.IN1'), 'FB message recorded');
// Instagram postback -> lead; agent echo recorded as agent
calls = []; r = mockRes();
await webhookHandler(webhookReq({ object: 'instagram', entry: [{ messaging: [
  { sender: { id: '999888' }, recipient: { id: 'ig1' }, timestamp: 1798761600000,
    postback: { title: 'Get price', payload: 'PRICE', mid: 'mid.PB1' } },
  { sender: { id: 'ig1' }, recipient: { id: '999888' }, timestamp: 1798761700000,
    message: { mid: 'mid.ECHOIG', text: 'Rate bhej diya', is_echo: true } }] }] }, 'test-wa-secret'), r);
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_leads') &&
  c.body.source === 'Instagram' && c.body.source_lead_id === 'ig:999888'), 'IG lead created');
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_messages') &&
  c.body.sender === 'agent' && c.body.phone === 'ig:999888'), 'IG echo recorded as agent');
// WhatsApp first message from new customer -> lead created once (dedupe key wa:)
calls = []; r = mockRes();
await webhookHandler(webhookReq({ entry: [{ changes: [{ field: 'messages', value: {
  contacts: [{ profile: { name: 'New Cust' }, wa_id: '918888888888' }],
  messages: [{ from: '918888888888', id: 'wamid.NEW1', timestamp: '1798761600',
    type: 'text', text: { body: 'badge price?' } }] } }] }] }, 'test-wa-secret'), r);
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_leads') &&
  c.body.source === 'WhatsApp' && c.body.source_lead_id === 'wa:+918888888888' &&
  c.body.agent === 'Jasmeet'), 'WhatsApp lead created + assigned');
// CRM send: agent only own chat; recorded sender=agent after Meta accepts
const sendHandler = (await import('../api/_send-message.js')).default; // merged: Hobby 12-function cap
route = (c) => {
  if (c.url.includes('crm_chats') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ id: 5, phone: '+919999999999', agent: 'Other Agent' }] };
  if (c.url.includes('crm_messages') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ phone: '9999999999', sender: 'customer', created_at: new Date().toISOString() }] };
  if (c.url.includes('graph.facebook.com'))
    return { ok: true, status: 200, body: { messages: [{ id: 'wamid.SEND1' }] } };
  return { ok: true, status: 201, body: [{ id: 91 }] };
};
r = mockRes(); calls = [];
await sendHandler({ method: 'POST', headers: { cookie: agentCookie },
  body: { phone: '+919999999999', text: 'hi' } }, r);
assert.equal(r.statusCode, 403, 'agent cannot reply to another agent chat');
assert.ok(!calls.some(c => c.url.includes('graph.facebook.com')), 'nothing sent on scope denial');
route = (c) => {
  if (c.url.includes('crm_chats') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ id: 5, phone: '+919999999999', agent: 'Jasmeet' }] };
  if (c.url.includes('crm_messages') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ phone: '9999999999', sender: 'customer', created_at: new Date().toISOString() }] };
  if (c.url.includes('graph.facebook.com'))
    return { ok: true, status: 200, body: { messages: [{ id: 'wamid.SEND1' }] } };
  return { ok: true, status: 201, body: [{ id: 91 }] };
};
r = mockRes(); calls = [];
await sendHandler({ method: 'POST', headers: { cookie: agentCookie },
  body: { phone: '+919999999999', text: 'Ji, rate bhej diya' } }, r);
assert.equal(r.statusCode, 200, 'assigned agent can reply from CRM');
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_messages') &&
  c.body.sender === 'agent' && c.body.agent === 'Jasmeet' && c.body.wa_message_id === 'wamid.SEND1'),
  'CRM reply recorded as agent (Mark Done can unlock)');
r = mockRes();
await sendHandler({ method: 'POST', headers: {}, body: { phone: '+919999999999', text: 'hi' } }, r);
assert.equal(r.statusCode, 401, 'send requires login');
// subscribe-page covers leadgen + messages + postbacks (static: no live Meta)
const subSrc = readFileSync(new URL('../api/subscribe-page.js', import.meta.url), 'utf8');
assert.ok(subSrc.includes('leadgen,messages,messaging_postbacks'), 'page subscription fields complete');
assert.ok(subSrc.includes('META_IG_ID'), 'instagram subscription supported via env');
delete process.env.WHATSAPP_APP_SECRET;
console.log('PASS 27 FB/IG/WhatsApp lead ingestion, CRM send scope, subscription fields');


// 28) Reviewer round-2 regressions: function cap, FB/IG Mark Done, admin-send
// no-credit, agent sees Kiara, cross-channel round-robin, honest P2 fixes
const fnFiles = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
assert.ok(fnFiles.length <= 12, 'Vercel Hobby cap: non-underscore api/*.js <= 12, got ' + fnFiles.length);
assert.ok(!existsSync(new URL('../api/send-message.js', import.meta.url)), 'send-message is not its own function');
const vercelJson = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
assert.ok(vercelJson.rewrites.some(x => x.source === '/api/send-message' &&
  x.destination === '/api/db?send=message'), 'public /api/send-message route preserved via rewrite');
r = mockRes();
await dbHandler({ method: 'POST', query: { send: 'message' }, headers: {},
  body: { phone: '+919999999999', text: 'hi' } }, r);
assert.equal(r.statusCode, 401, 'db dispatch reaches send handler (auth first)');
// FB follow-up: exact channel identity unlocks, wrong id / Kiara do not
const fbFu = { id: 7, name: 'FB Cust (fb:111222333)', phone: 'fb:111222333',
  agent: 'Jasmeet', note: 'reply', done: false, created_at: '2027-01-01T10:00:00.000Z' };
async function markDoneFb(fu, messages) {
  route = (c) => {
    if (c.url.includes('crm_followups') && c.method === 'GET') return { ok: true, status: 200, body: [fu] };
    if (c.url.includes('crm_messages') && c.method === 'GET') return { ok: true, status: 200, body: messages };
    return { ok: true, status: 200, body: [{ id: fu.id, done: true }] };
  };
  calls = []; const rr = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_followups', id: String(fu.id) },
    headers: { cookie: agentCookie }, body: { done: true } }, rr);
  return rr;
}
const fbMsg = (over) => ({ id: 2, phone: 'fb:111222333', sender: 'agent', agent: 'Jasmeet',
  created_at: '2027-01-01T11:00:00.000Z', ...over });
assert.equal((await markDoneFb(fbFu, [])).statusCode, 409, 'FB: no reply -> 409');
assert.equal((await markDoneFb(fbFu, [fbMsg({ phone: 'fb:999000' })])).statusCode, 409, 'FB: reply to other PSID -> 409');
assert.equal((await markDoneFb(fbFu, [fbMsg({ sender: 'kiara', agent: '' })])).statusCode, 409, 'FB: Kiara -> 409');
assert.equal((await markDoneFb(fbFu, [fbMsg({ agent: 'Tarun' })])).statusCode, 409, 'FB: admin reply does not credit agent');
assert.equal((await markDoneFb(fbFu, [fbMsg({ created_at: '2027-01-01T09:00:00.000Z' })])).statusCode, 409, 'FB: reply before creation -> 409');
assert.equal((await markDoneFb(fbFu, [fbMsg({})])).statusCode, 200, 'FB: own exact-identity reply unlocks');
assert.equal((await markDoneFb({ ...fbFu, phone: undefined }, [fbMsg({})])).statusCode, 200,
  'FB legacy follow-up (identity only in name) unlocks');
// POST follow-up preserves fb: identity (never converted to +91)
route = () => ({ ok: true, status: 201, body: [{ id: 8 }] }); calls = [];
r = mockRes();
await dbHandler({ method: 'POST', query: { table: 'crm_followups' }, headers: { cookie: agentCookie },
  body: { name: 'FB Cust (fb:111222333)', phone: 'fb:111222333', time: '2027-01-02T10:00:00Z' } }, r);
assert.equal(calls.find(c => c.method === 'POST' && c.url.includes('crm_followups')).body.phone,
  'fb:111222333', 'follow-up POST keeps channel identity, no fake +91');
// Admin CRM send recorded under admin, agent FB send under agent
process.env.PAGE_ACCESS_TOKEN = 'test-page-token';
route = (c) => {
  if (c.url.includes('crm_chats') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ id: 5, phone: 'fb:111222333', agent: 'Jasmeet' }] };
  if (c.url.includes('crm_messages') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ phone: 'fb:111222333', sender: 'customer', created_at: new Date().toISOString() }] };
  if (c.url.includes('graph.facebook.com')) return { ok: true, status: 200, body: { message_id: 'mid.ADMIN1' } };
  return { ok: true, status: 201, body: [{ id: 92 }] };
};
calls = []; r = mockRes();
await sendHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { phone: 'fb:111222333', text: 'admin reply' } }, r);
assert.equal(r.statusCode, 200, 'admin can reply to agent chat');
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_messages') &&
  c.body.agent === 'Tarun' && c.body.sender === 'agent'),
  'admin send recorded as admin, never credits assigned agent');
calls = []; r = mockRes();
await sendHandler({ method: 'POST', headers: { cookie: agentCookie },
  body: { phone: 'fb:111222333', text: 'agent reply' } }, r);
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_messages') &&
  c.body.agent === 'Jasmeet' && c.body.phone === 'fb:111222333'), 'agent FB reply recorded for gate');
// Agent sees Kiara + customer + echo in own chats, nothing from other chats
route = (c) => {
  if (c.url.includes('crm_chats')) return { ok: true, status: 200,
    body: [{ phone: '+919999999999' }, { phone: 'fb:111222333' }] };
  if (c.url.includes('crm_messages')) return { ok: true, status: 200, body: [
    { id: 1, phone: '+919999999999', sender: 'customer', agent: 'Jasmeet', body: 'rate?' },
    { id: 2, phone: '+919999999999', sender: 'kiara', agent: '', body: 'Kiara reply' },
    { id: 3, phone: 'fb:111222333', sender: 'agent', agent: '', body: 'echo' }] };
  return { ok: true, status: 200, body: [] };
};
calls = []; r = mockRes();
await dbHandler({ method: 'GET', query: { table: 'crm_messages' }, headers: { cookie: agentCookie } }, r);
assert.equal(r.statusCode, 200);
assert.ok(r.body.some(m => m.sender === 'kiara'), 'agent sees Kiara replies in own chats');
assert.ok(r.body.some(m => m.body === 'echo'), 'agent sees echo rows with empty agent');
assert.ok(!calls.some(c => c.url.includes('8888888888')), 'no other customer queried');
// Round-robin rotates across WhatsApp -> Facebook -> Instagram
const rrLeads = [];
route = (c) => {
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: team };
  if (c.url.includes('crm_leads')) return { ok: true, status: 200, body: rrLeads.slice().reverse() };
  return { ok: true, status: 200, body: [] };
};
const rrSeq = [];
for (const source of ['WhatsApp', 'Facebook', 'Instagram', 'Meta']) {
  const a = await pickAgent(); rrSeq.push(a);
  rrLeads.push({ agent: a, source, created_by: 'meta' });
}
assert.deepEqual(rrSeq, ['Jasmeet', 'SecondAgent', 'Jasmeet', 'SecondAgent'],
  'round-robin rotates for WA/FB/IG/Meta leads');
// Webhook FB lead follow-up carries channel identity
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
route = (c) => {
  if (c.url.includes('graph.facebook.com')) return { ok: true, status: 200, body: { name: 'FB Cust' } };
  if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [
    { id: 1, name: 'Tarun', role: 'Admin' }, { id: 2, name: 'Jasmeet', role: 'Agent' }] };
  if (c.method === 'GET') return { ok: true, status: 200, body: [] };
  return { ok: true, status: 201, body: [{ id: 88 }] };
};
calls = []; r = mockRes();
await webhookHandler(webhookReq({ object: 'page', entry: [{ messaging: [{
  sender: { id: '555666777' }, recipient: { id: 'page1' }, timestamp: 1798761600000,
  message: { mid: 'mid.IN2', text: 'price?' } }] }] }, 'test-wa-secret'), r);
assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('crm_followups') &&
  c.body.phone === 'fb:555666777'), 'FB follow-up phone = channel identity');
delete process.env.WHATSAPP_APP_SECRET;
// P2: subscribe POST-only + env ids, reminders timing-safe, items valid JSON
const subscribeHandler = (await import('../api/subscribe.js')).default;
r = mockRes();
await subscribeHandler({ method: 'GET', headers: { cookie: adminCookie } }, r);
assert.equal(r.statusCode, 405, 'subscribe rejects non-POST');
const subWaSrc = readFileSync(new URL('../api/subscribe.js', import.meta.url), 'utf8');
assert.ok(!/WHATSAPP_ACCOUNT_IDS \|\| '\d/.test(subWaSrc), 'no hardcoded WABA id fallback');
const remSrc = readFileSync(new URL('../api/reminders.js', import.meta.url), 'utf8');
assert.ok(remSrc.includes('timingSafeEqual') && remSrc.includes('length < 16'),
  'reminders CRON_SECRET timing-safe + min length');
process.env.CRON_SECRET = syncAuth.authorization.slice(7);
orderRows = [];
route = (call) => {
  if (call.url.includes('crm_orders') && call.method === 'GET') return { ok: true, status: 200, body: orderRows };
  if (call.url.includes('crm_orders') && call.method === 'POST') {
    orderRows.push({ order_no: call.body.order_no });
    return { ok: true, status: 201, body: [{ id: 200, ...call.body }] };
  }
  return { ok: true, status: 201, body: [] };
};
const bigItems = Array.from({ length: 60 }, (_, i) => ({ title: 'Item ' + i + ' ' + 'x'.repeat(300), qty: 1 }));
r = mockRes(); calls = [];
await shopifySyncHandler({ method: 'POST', headers: syncAuth, query: {},
  body: { orders: [{ order_no: '#SE9999', items: bigItems, total: 100 }] } }, r);
const itemsIns = calls.find(c => c.method === 'POST' && c.url.includes('crm_orders'));
assert.ok(itemsIns && Array.isArray(JSON.parse(itemsIns.body.items)) &&
  itemsIns.body.items.length <= 8000, 'shopify items stored as valid fitted JSON');
delete process.env.CRON_SECRET;
console.log('PASS 28 function cap, FB/IG gate, admin no-credit, Kiara scope, cross-channel round-robin');

// 29) Reviewer P0s: CRM send env naming + admin-only Resume Assistant PATCH
// P0-1: only WHATSAPP_-prefixed names set -> agent CRM reply still sends.
const savedWaEnv = { t: process.env.WHATSAPP_TOKEN, p: process.env.PHONE_NUMBER_ID,
  wp: process.env.WHATSAPP_PHONE_NUMBER_ID, wa: process.env.WHATSAPP_ACCESS_TOKEN };
delete process.env.WHATSAPP_TOKEN; delete process.env.PHONE_NUMBER_ID;
process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-wa-phone-id';
process.env.WHATSAPP_ACCESS_TOKEN = 'test-wa-token';
route = (c) => {
  if (c.url.includes('crm_chats') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ id: 5, phone: '+919999999999', agent: 'Jasmeet' }] };
  if (c.url.includes('crm_messages') && c.method === 'GET')
    return { ok: true, status: 200, body: [{ phone: '9999999999', sender: 'customer', created_at: new Date().toISOString() }] };
  if (c.url.includes('graph.facebook.com'))
    return { ok: true, status: 200, body: { messages: [{ id: 'wamid.SEND2' }] } };
  return { ok: true, status: 201, body: [{ id: 93 }] };
};
calls = []; r = mockRes();
await sendHandler({ method: 'POST', headers: { cookie: agentCookie },
  body: { phone: '+919999999999', text: 'Ji, rate bhej diya' } }, r);
assert.equal(r.statusCode, 200,
  'CRM send works with WHATSAPP_PHONE_NUMBER_ID/WHATSAPP_ACCESS_TOKEN only');
assert.ok(calls.some(c => c.url.includes('graph.facebook.com/v21.0/test-wa-phone-id/messages')),
  'CRM send posts to WHATSAPP_PHONE_NUMBER_ID');
if (savedWaEnv.t === undefined) delete process.env.WHATSAPP_TOKEN;
else process.env.WHATSAPP_TOKEN = savedWaEnv.t;
if (savedWaEnv.p === undefined) delete process.env.PHONE_NUMBER_ID;
else process.env.PHONE_NUMBER_ID = savedWaEnv.p;
if (savedWaEnv.wp === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
else process.env.WHATSAPP_PHONE_NUMBER_ID = savedWaEnv.wp;
if (savedWaEnv.wa === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
else process.env.WHATSAPP_ACCESS_TOKEN = savedWaEnv.wa;
// P0-2: Resume Assistant = PATCH crm_chats status Open. Agent blocked
// server-side (no write reaches DB); admin allowed, status reaches DB.
route = () => ({ ok: true, status: 200, body: [{ id: 5, status: 'Open' }] });
calls = []; r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '5' },
  headers: { cookie: agentCookie }, body: { status: 'Open' } }, r);
assert.equal(r.statusCode, 403, 'agent cannot resume assistant (chat PATCH blocked)');
assert.ok(!calls.some(c => c.method === 'PATCH' && c.url.includes('/rest/v1/crm_chats')),
  'agent resume PATCH never reached DB');
calls = []; r = mockRes();
await dbHandler({ method: 'PATCH', query: { table: 'crm_chats', id: '5' },
  headers: { cookie: adminCookie }, body: { status: 'Open' } }, r);
assert.equal(r.statusCode, 200, 'admin can resume assistant');
assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes('crm_chats?id=eq.5') &&
  c.body.status === 'Open'), 'admin resume PATCH sets crm_chats.status=Open');
console.log('PASS 29 CRM send WHATSAPP_ env naming, admin-only resume PATCH');

// 30) Meta lead fetch: Page token resolved via /me/accounts (META_PAGE_ID
// match) is used for form leads + fetchGraphLead; raw token is the fallback.
const FAKE_PAGE = '61500000000001';
const fakeLead = (id) => ({ id, created_time: '2026-12-31T10:00:00+0530',
  campaign_name: 'Hoodies', form_id: '4270000000000001', platform: 'fb',
  field_data: [{ name: 'full_name', values: ['Test Cust'] },
    { name: 'phone_number', values: ['+919000000001'] }] });
const dbOkRoute = (c) => {
  if (c.url.includes('crm_users')) return { ok: true, status: 200,
    body: [{ name: 'Jasmeet', role: 'Agent' }] };
  if (c.url.includes('crm_leads') && c.method === 'POST')
    return { ok: true, status: 201, body: [{ id: 501 }] };
  return { ok: true, status: 201, body: [] };
};
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-AAA';
process.env.META_PAGE_ID = FAKE_PAGE;
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: '61500000000099', access_token: 'other-page-token' },
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('/leads?')) return { ok: true, status: 200,
    body: { data: [fakeLead('9001')] } };
  return dbOkRoute(c);
};
calls = []; r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 200, JSON.stringify(r.body));
assert.equal(r.body.inserted, 1);
assert.equal(r.body.token_source, 'page');
assert.equal(r.body.page_matched, true);
const formCall = calls.find(c => c.url.includes('/leads?'));
assert.equal(formCall.headers.Authorization, 'Bearer resolved-page-token',
  'form leads use resolved Page token, not raw');
assert.ok(!JSON.stringify(r.body).includes('resolved-page-token') &&
  !JSON.stringify(r.body).includes('raw-user-token-AAA'), 'no token in response');
// fetchGraphLead resolves the same way (fresh cache -> accounts lookup again)
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('graph.facebook.com')) return { ok: true, status: 200, body: fakeLead('9002') };
  return dbOkRoute(c);
};
calls = [];
const gotLead = await fetchGraphLead('9002');
assert.equal(gotLead.id, '9002');
assert.equal(calls.find(c => c.url.includes('/9002')).headers.Authorization,
  'Bearer resolved-page-token', 'fetchGraphLead uses resolved Page token');
// Fallback: Page not in token accounts -> raw token used, mismatch reported
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-BBB';
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: '61500000000099', access_token: 'other-page-token' }] } };
  if (c.url.includes('/leads?')) return { ok: true, status: 200, body: { data: [] } };
  return dbOkRoute(c);
};
calls = []; r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 200);
assert.equal(r.body.token_source, 'raw');
assert.equal(r.body.page_matched, false);
assert.equal(calls.find(c => c.url.includes('/leads?')).headers.Authorization,
  'Bearer raw-user-token-BBB', 'fallback uses raw token');
console.log('PASS 30 Page-token resolution for form leads + fetchGraphLead, raw fallback');

// 31) Graph HTTP 400 surfaces sanitized error + hint (no token/PII), hint map
const dirtyMsg = '(#200) Permissions error: leads_retrieval missing, token ' +
  'EAA' + 'x'.repeat(40) + ' raw-user-token-CCC call +91 90000 00001 or a@b.example.com';
const scrubbed = sanitizeGraphError({ error: { code: 200, error_subcode: 7,
  type: 'OAuthException', message: dirtyMsg, fbtrace_id: 'trace-secret' } }, 400,
  ['raw-user-token-CCC']);
assert.equal(scrubbed.code, 200); assert.equal(scrubbed.error_subcode, 7);
assert.ok(!/EAA|90000|a@b|raw-user-token|trace-secret/.test(JSON.stringify(scrubbed)),
  'sanitized error carries no token/PII/trace');
assert.ok(graphErrorHint({ code: 190 }).includes('expired'));
assert.ok(graphErrorHint({ code: 10 }).includes('Leads Access'));
assert.ok(graphErrorHint({ code: 200, message: 'x' }).includes('leads_retrieval'));
assert.ok(graphErrorHint({ code: 100, error_subcode: 33 }).includes('mismatch'));
assert.ok(graphErrorHint({}, { pageMatched: false }).includes('META_PAGE_ID'));
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-CCC';
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('/leads?')) return { ok: false, status: 400, body: { error: {
    code: 200, error_subcode: 7, type: 'OAuthException', message: dirtyMsg } } };
  return dbOkRoute(c);
};
calls = []; r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 502);
assert.equal(r.body.graph_error.code, 200);
assert.equal(r.body.graph_error.http_status, 400);
assert.ok(r.body.hint.includes('Leads Access') && r.body.hint.includes('leads_retrieval'));
assert.ok(!/EAA|90000|a@b|raw-user-token|resolved-page-token/.test(JSON.stringify(r.body)),
  '502 body carries no token/PII');
assert.ok(!calls.some(c => c.method === 'POST' && c.url.includes('/rest/v1/crm_leads')),
  'no import on Graph failure');
// leadgen_ids all failing (190) -> 502 with rotate hint, per-lead failures
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('graph.facebook.com')) return { ok: false, status: 400, body: { error: {
    code: 190, error_subcode: 463, type: 'OAuthException',
    message: 'Error validating access token: Session has expired' } } };
  return dbOkRoute(c);
};
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { leadgen_ids: ['90003'] } }, r);
assert.equal(r.statusCode, 502);
assert.equal(r.body.graph_error.code, 190);
assert.ok(r.body.hint.includes('rotate PAGE_ACCESS_TOKEN'));
assert.equal(r.body.fetch_failures.length, 1);
console.log('PASS 31 sanitized Graph error + hint mapping (200/190/10/100/mismatch)');

// 32) Admin diagnostic: debug_token type/scopes/expiry, Page match, form
// metadata; no secrets/user id, imports nothing. Without app credentials
// it falls back to /me + accounts + form result. Agent still 403.
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-DDD';
process.env.META_APP_ID = '1234567890';
process.env.META_APP_SECRET = 'test-app-secret';
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/debug_token')) return { ok: true, status: 200, body: { data: {
    type: 'USER', app_id: '1234567890', is_valid: true, expires_at: 1798761600,
    data_access_expires_at: 1798761600, scopes: ['pages_show_list'],
    user_id: '999888777' } } };
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('/leadgen_forms')) return { ok: true, status: 200, body: { data: [
    { id: '4270000000000001', name: 'Hoodie Form', status: 'ACTIVE' }] } };
  if (c.url.includes('/4270000000000001?')) return { ok: true, status: 200,
    body: { id: '4270000000000001', name: 'Hoodie Form', status: 'ACTIVE' } };
  return dbOkRoute(c);
};
calls = []; r = mockRes();
await backfillHandler({ method: 'POST', query: { diagnose: '1' },
  headers: { cookie: adminCookie }, body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 200, JSON.stringify(r.body));
const diag = r.body.diagnostic;
assert.equal(diag.page_matched, true);
assert.equal(diag.token_source, 'page');
assert.equal(diag.token_debug.configured_token.type, 'USER');
assert.deepEqual(diag.token_debug.configured_token.scopes, ['pages_show_list']);
assert.ok(diag.hint.includes('leads_retrieval'), 'missing scope flagged');
assert.equal(diag.form.metadata_ok, true);
assert.equal(diag.form.on_configured_page, true);
assert.ok(!/raw-user-token|resolved-page-token|test-app-secret|999888777/
  .test(JSON.stringify(r.body)), 'diagnostic carries no token/secret/user id');
assert.ok(!calls.some(c => c.method === 'POST' && c.url.includes('/rest/v1/crm_leads')),
  'diagnose imports nothing');
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: agentCookie },
  body: { diagnose: true, form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 403, 'diagnose is admin-only');
// No app id -> /me + accounts + form error, still 200 diagnostic (GET form)
delete process.env.META_APP_ID;
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-EEE';
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: false, status: 400, body: { error: {
    code: 100, type: 'GraphMethodException', message: 'Unsupported get request' } } };
  if (c.url.includes('/me?')) return { ok: true, status: 200, body: { id: FAKE_PAGE } };
  if (c.url.includes('/4270000000000001?')) return { ok: false, status: 400, body: { error: {
    code: 100, error_subcode: 33, type: 'GraphMethodException',
    message: 'Object does not exist' } } };
  if (c.url.includes('/leadgen_forms')) return { ok: false, status: 400, body: { error: {
    code: 200, type: 'OAuthException', message: 'Permissions error' } } };
  return dbOkRoute(c);
};
r = mockRes();
await backfillHandler({ method: 'GET', query: { diagnose: '1', form_id: '4270000000000001' },
  headers: { cookie: adminCookie } }, r);
assert.equal(r.statusCode, 200, JSON.stringify(r.body));
assert.equal(r.body.diagnostic.me.matches_meta_page_id, true,
  'raw token already is the Page token');
assert.equal(r.body.diagnostic.form.metadata_ok, false);
assert.equal(r.body.diagnostic.form.metadata_error.code, 100);
assert.ok(r.body.diagnostic.hint.includes('mismatch'));
assert.ok(!JSON.stringify(r.body).includes('raw-user-token-EEE'));
delete process.env.PAGE_ACCESS_TOKEN; delete process.env.META_PAGE_ID;
clearPageTokenCache();
console.log('PASS 32 admin diagnostic (debug_token + /me fallback), no secrets, no import');

// 33) Reviewer minor fixes: leadgen_ids validation, >500 truncation flagged,
// diagnose does not call a proven Page token a mismatch, import throw counted
process.env.PAGE_ACCESS_TOKEN = 'raw-user-token-FFF';
process.env.META_PAGE_ID = FAKE_PAGE;
delete process.env.META_APP_ID;
clearPageTokenCache();
route = (c) => dbOkRoute(c);
calls = []; r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { leadgen_ids: ['not-numeric'] } }, r);
assert.equal(r.statusCode, 400, 'non-numeric leadgen_id rejected');
assert.ok(!calls.some(c => c.url.includes('graph.facebook.com')), 'no Graph call for bad id');
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { leadgen_ids: Array.from({ length: 101 }, (_, i) => String(900000 + i)) } }, r);
assert.equal(r.statusCode, 400, 'leadgen_ids over 100 rejected, not silently sliced');
// Import DB throw -> failed count + 200 summary, not an unhandled 500
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('/leads?')) return { ok: true, status: 200, body: { data: [fakeLead('9010')] } };
  if (c.url.includes('crm_leads') && c.method === 'POST') throw new Error('db down');
  return dbOkRoute(c);
};
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 200, 'import throw still returns summary');
assert.equal(r.body.failed, 1);
// >500 leads: paging never ends -> incomplete flagged, never "complete"
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: true, status: 200, body: { data: [
    { id: FAKE_PAGE, access_token: 'resolved-page-token' }] } };
  if (c.url.includes('/leads?')) return { ok: true, status: 200, body: {
    data: Array.from({ length: 100 }, (_, i) => fakeLead(String(9100 + i))),
    paging: { cursors: { after: 'cursor-x' }, next: 'https://graph.example/next' } } };
  return dbOkRoute(c);
};
r = mockRes();
await backfillHandler({ method: 'POST', headers: { cookie: adminCookie },
  body: { form_id: '4270000000000001' } }, r);
assert.equal(r.statusCode, 200);
assert.equal(r.body.found, 500);
assert.equal(r.body.incomplete, true, 'truncated import flagged incomplete');
assert.ok(r.body.hint.includes('500'), 'truncation hint explains the cap');
// Diagnose: raw token already the Page token (accounts errors, /me = Page,
// form on Page) -> no false mismatch hint
clearPageTokenCache();
route = (c) => {
  if (c.url.includes('/me/accounts')) return { ok: false, status: 400, body: { error: {
    code: 100, type: 'GraphMethodException', message: 'Unsupported get request' } } };
  if (c.url.includes('/me?')) return { ok: true, status: 200, body: { id: FAKE_PAGE } };
  if (c.url.includes('/leadgen_forms')) return { ok: true, status: 200, body: { data: [
    { id: '4270000000000001', name: 'Hoodie Form', status: 'ACTIVE' }] } };
  if (c.url.includes('/4270000000000001?')) return { ok: true, status: 200,
    body: { id: '4270000000000001', name: 'Hoodie Form', status: 'ACTIVE' } };
  return dbOkRoute(c);
};
r = mockRes();
await backfillHandler({ method: 'GET', query: { diagnose: '1', form_id: '4270000000000001' },
  headers: { cookie: adminCookie } }, r);
assert.equal(r.statusCode, 200);
assert.equal(r.body.diagnostic.page_matched, false);
assert.equal(r.body.diagnostic.hint, null, 'proven Page token is not flagged as mismatch');
delete process.env.PAGE_ACCESS_TOKEN; delete process.env.META_PAGE_ID;
clearPageTokenCache();
console.log('PASS 33 leadgen_ids validation, truncation flag, diagnose Page-token hint, import throw');


// 34) Reports/Excel: admin any report; agent own-leads only after approval
// (reason required, one-time, 24h expiry, scoped range), audit fallback when
// sql/005 table is missing, formula-injection-safe real .xlsx.
const reportsHandler = (await import('../api/_reports.js')).default;
const { buildXlsx, resolveRange, sanitizeCellText } = await import('../api/_reports.js');
const otherCookie = cookieFor({ id: 3, email: 'other@example.com', name: 'OtherAgent', role: 'Agent' });
const istDay = (offsetDays) => new Date(Date.now() + 19800000 + offsetDays * 86400000)
  .toISOString().slice(0, 10);
const reportFixtures = {
  crm_leads: [
    { id: 1, lead_date: istDay(0), name: '=2+5 formula lead', phone: '+919876543210',
      email: 'a@example.com', source: 'Meta', platform: 'Facebook', campaign: 'C1',
      form: 'F1', requirement: 'Hoodies', status: 'New', agent: 'Jasmeet', value: 5000,
      address: 'Delhi', notes: 'note' },
    { id: 2, lead_date: istDay(0), name: 'Other Agent Lead', phone: '+919876543211',
      source: 'Meta', status: 'New', agent: 'OtherAgent', value: 9000 },
    { id: 3, lead_date: istDay(-100), name: 'Old Jasmeet Lead', phone: '+919876543212',
      source: 'Manual', status: 'Delivered', agent: 'Jasmeet', value: 7000 },
  ],
  crm_orders: [{ id: 1, order_no: '#SE1', order_date: istDay(0), customer: 'Cust',
    phone: '+919876543213', email: 'c@example.com', items: '[{"title":"Tee","qty":2}]',
    total: 1100, payment: 'PAID', fulfilment: 'FULFILLED', address: 'Delhi' }],
  crm_campaigns: [{ id: 1, name: 'Bakery Hoodies', start_date: istDay(-2), status: 'ACTIVE',
    views: 100, reach: 90, clicks: 10, result: '5', spent: 150, budget: 300 }],
  crm_followups: [{ id: 1, name: 'Cust', phone: '+919876543210', agent: 'Jasmeet',
    time: new Date().toISOString(), note: 'Call [reminded:1]', done: false,
    created_at: new Date().toISOString() }],
  crm_chats: [{ id: 1, name: 'Cust', phone: '+919876543210', agent: 'Jasmeet',
    status: 'Open', last_message: 'Hello', updated_at: new Date().toISOString() }],
  crm_messages: [{ id: 1, phone: '+919876543210', sender: 'customer', agent: 'Jasmeet',
    direction: 'inbound', body: 'Price please', text: '', created_at: new Date().toISOString() }],
  crm_users: [
    { id: 1, name: 'Tarun', email: 'printsubkuch@gmail.com', phone: '9000000001', role: 'Admin', pass_hash: 'hashvalue-admin' },
    { id: 2, name: 'Jasmeet', email: 'jasmeet@example.com', phone: '9000000002', role: 'Agent', pass_hash: 'hashvalue-agent' },
  ],
};
let exportRows = [], auditRows = [], exportSeq = 0, auditSeq = 0;
let exportTableMissing = false, auditTableMissing = false;
function reportsRoute(c) {
  const [path, qs] = c.url.split('?');
  const table = path.split('/rest/v1/')[1];
  const params = new URLSearchParams(qs || '');
  const missing = (t) => ({ ok: false, status: 404, body: { code: 'PGRST205',
    message: "Could not find the table 'public." + t + "' in the schema cache" } });
  if (table === 'crm_export_requests') {
    if (exportTableMissing) return missing(table);
    if (c.method === 'GET') return { ok: true, status: 200, body: exportRows.slice().reverse() };
    if (c.method === 'POST') {
      const row = { id: 'request-' + (++exportSeq), created_at: new Date().toISOString(), ...c.body };
      exportRows.push(row);
      return { ok: true, status: 201, body: [row] };
    }
    if (c.method === 'PATCH') {
      const matched = exportRows.filter(row =>
        (!params.get('id') || params.get('id') === 'eq.' + row.id) &&
        (!params.get('status') || params.get('status') === 'eq.' + row.status) &&
        (!params.get('downloaded_at') || !row.downloaded_at) &&
        (!params.get('expires_at') || String(row.expires_at) > params.get('expires_at').slice(3)));
      matched.forEach(row => Object.assign(row, c.body));
      return { ok: true, status: 200, body: matched };
    }
  }
  if (table === 'crm_audit_log') {
    if (auditTableMissing) return missing(table);
    if (c.method === 'POST') {
      const row = { id: ++auditSeq, created_at: new Date().toISOString(), ...c.body };
      auditRows.push(row);
      return { ok: true, status: 201, body: [row] };
    }
    let rows = auditRows.slice();
    const act = params.get('action');
    if (act && act.startsWith('in.(')) {
      const wanted = act.slice(4, -1).split(',');
      rows = rows.filter(x => wanted.includes(x.action));
    } else if (act) rows = rows.filter(x => 'eq.' + x.action === act);
    if (params.get('record_id')) rows = rows.filter(x => 'eq.' + x.record_id === params.get('record_id'));
    rows.sort((a, b) => params.get('order') === 'id.desc' ? b.id - a.id : a.id - b.id);
    const off = Number(params.get('offset') || 0), lim = Number(params.get('limit') || 1000);
    return { ok: true, status: 200, body: rows.slice(off, off + lim) };
  }
  if (reportFixtures[table] && c.method === 'GET') {
    let rows = reportFixtures[table].slice();
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
      if (v.startsWith('eq.')) rows = rows.filter(x => String(x[k] ?? '') === v.slice(3));
      else if (v.startsWith('gte.')) rows = rows.filter(x => String(x[k] ?? '') >= v.slice(4));
      else if (v.startsWith('lte.')) rows = rows.filter(x => String(x[k] ?? '') <= v.slice(4));
      else if (v.startsWith('lt.')) rows = rows.filter(x => String(x[k] ?? '') < v.slice(3));
    }
    const off = Number(params.get('offset') || 0), lim = Number(params.get('limit') || 1000);
    return { ok: true, status: 200, body: rows.slice(off, off + lim) };
  }
  return { ok: true, status: 200, body: [] };
}
route = reportsRoute;
const repCall = async (cookie, body) => {
  const res = mockRes();
  await reportsHandler({ method: body ? 'POST' : 'GET', query: { reports: '1' },
    headers: cookie ? { cookie } : {}, body }, res);
  return res;
};
// unauthenticated + preview viewer can never export
r = await repCall(null, null);
assert.equal(r.statusCode, 401, 'reports unauthenticated 401');
process.env.VERCEL_ENV = 'preview';
process.env.PREVIEW_TEMP_PASSWORD = 'preview-pass-123';
process.env.PREVIEW_TEMP_LOGIN_UNTIL = new Date(Date.now() + 3600000).toISOString();
const repPreviewRes34 = mockRes();
assert.ok(issueSession(repPreviewRes34, { id: 1, email: 'printsubkuch@gmail.com', name: 'Tarun', role: 'Admin' }, { preview: true }));
const repPreviewCookie34 = repPreviewRes34.headers['Set-Cookie'].split(';')[0];
r = await repCall(repPreviewCookie34, { action: 'download', reportType: 'leads', preset: 'all' });
assert.equal(r.statusCode, 403, 'preview session cannot export');
delete process.env.VERCEL_ENV; delete process.env.PREVIEW_TEMP_PASSWORD;
delete process.env.PREVIEW_TEMP_LOGIN_UNTIL;
// agent request: reason required, leads/campaigns only, range frozen
r = await repCall(agentCookie, { action: 'request', reportType: 'leads', preset: '7d', reason: '' });
assert.equal(r.statusCode, 400, 'reason required');
r = await repCall(agentCookie, { action: 'request', reportType: 'orders', preset: '7d', reason: 'need orders' });
assert.equal(r.statusCode, 403, 'agent cannot request orders');
r = await repCall(agentCookie, { action: 'request', reportType: 'leads', preset: '7d', reason: 'Weekly follow-up planning' });
assert.equal(r.statusCode, 201, 'agent request created');
const req1 = r.body.request;
assert.equal(req1.status, 'pending');
assert.equal(req1.to, istDay(0)); assert.equal(req1.from, istDay(-6));
assert.equal(r.body.storage, 'table');
// no download before approval; agent cannot approve own request
r = await repCall(agentCookie, { action: 'download', reportType: 'leads' });
assert.equal(r.statusCode, 403, 'download without approval denied');
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: req1.id });
assert.equal(r.statusCode, 403, 'pending request cannot download');
r = await repCall(agentCookie, { action: 'approve', id: req1.id });
assert.equal(r.statusCode, 403, 'agent cannot approve');
// list isolation: other agent request invisible to Jasmeet, admin sees both
r = await repCall(otherCookie, { action: 'request', reportType: 'leads', preset: '30d', reason: 'Month end review' });
assert.equal(r.statusCode, 201);
const req2 = r.body.request;
r = await repCall(agentCookie, null);
assert.equal(r.body.requests.length, 1, 'agent list = own requests only');
assert.deepEqual(r.body.types, ['leads', 'campaigns'], 'agent types: own leads + campaigns (approval-gated)');
r = await repCall(adminCookie, null);
assert.equal(r.body.requests.length, 2, 'admin sees all requests');
assert.ok(r.body.requests.some(x => x.reason === 'Weekly follow-up planning'), 'admin sees reason');
// approve, tampered type denied without consuming, then scoped download once
r = await repCall(adminCookie, { action: 'approve', id: req1.id, note: 'Ok for weekly planning' });
assert.equal(r.statusCode, 200); assert.equal(r.body.request.status, 'approved');
assert.ok(Date.parse(r.body.request.expiresAt) > Date.now(), 'approval has expiry');
r = await repCall(agentCookie, { action: 'download', reportType: 'orders', requestId: req1.id });
assert.equal(r.statusCode, 403, 'approved leads request cannot fetch orders');
calls = [];
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: req1.id,
  agent: 'OtherAgent', preset: 'all' });
assert.equal(r.statusCode, 200, 'approved download ok');
assert.ok(Buffer.isBuffer(r.body) && r.body.slice(0, 2).toString() === 'PK', 'real xlsx zip');
assert.match(r.headers['Content-Type'], /spreadsheetml/);
assert.match(r.headers['Content-Disposition'], /\.xlsx"/);
const sheetText = r.body.toString('latin1');
assert.ok(sheetText.includes('&apos;=2+5 formula lead'), 'formula cell escaped in xlsx');
assert.ok(!sheetText.includes('Other Agent Lead'), 'other agent lead never exported');
assert.ok(!sheetText.includes('Old Jasmeet Lead'), 'approved 7d range excludes old lead');
assert.ok(calls.some(c => c.url.includes('crm_leads?') && c.url.includes('agent=eq.Jasmeet')),
  'server forces agent=session.name, ignores client agent param');
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: req1.id });
assert.equal(r.statusCode, 403, 'one-time: second download denied');
// reject flow
r = await repCall(adminCookie, { action: 'reject', id: req2.id, note: 'Not needed' });
assert.equal(r.statusCode, 200); assert.equal(r.body.request.status, 'rejected');
r = await repCall(otherCookie, { action: 'download', reportType: 'leads', requestId: req2.id });
assert.equal(r.statusCode, 403, 'rejected request cannot download');
// expired approval
r = await repCall(agentCookie, { action: 'request', reportType: 'leads', preset: 'today', reason: 'Today calls list' });
const req3 = r.body.request;
await repCall(adminCookie, { action: 'approve', id: req3.id });
exportRows.find(x => x.id === req3.id).expires_at = new Date(Date.now() - 1000).toISOString();
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: req3.id });
assert.equal(r.statusCode, 403, 'expired approval cannot download');
// admin downloads every report type directly; users sheet has no password material
for (const type of ['leads', 'orders', 'campaigns', 'followups', 'agents', 'chats', 'messages', 'users']) {
  r = await repCall(adminCookie, { action: 'download', reportType: type, preset: '30d' });
  assert.equal(r.statusCode, 200, 'admin download ' + type);
  assert.ok(r.body.slice(0, 2).toString() === 'PK', type + ' xlsx');
  if (type === 'users') assert.ok(!r.body.toString('latin1').includes('hashvalue'), 'no password material in users export');
  if (type === 'agents') assert.ok(r.body.toString('latin1').includes('Conversion %'), 'agents summary sheet');
}
r = await repCall(adminCookie, { action: 'download', reportType: 'leads', preset: 'custom', from: istDay(0), to: istDay(-1) });
assert.equal(r.statusCode, 400, 'custom from>to rejected');
calls = [];
r = await repCall(adminCookie, { action: 'download', reportType: 'leads', preset: 'custom', from: istDay(-7), to: istDay(0) });
assert.equal(r.statusCode, 200);
const leadQuery = calls.find(c => c.url.includes('crm_leads?')).url;
// lead_date is a date/text column: bounds are plain IST calendar dates
// (a timestamp bound can error/mis-boundary against date/text in PostgREST).
assert.ok(leadQuery.includes('lead_date=gte.' + istDay(-7)),
  'custom range IST lower date bound sent to DB');
assert.ok(leadQuery.includes('lead_date=lte.' + istDay(0)),
  'custom range IST upper date bound sent to DB');
// audit: every step logged, no phone numbers in audit detail
const auditActions = auditRows.map(x => x.action);
for (const a of ['export_requested', 'export_approved', 'export_rejected', 'export_downloaded', 'export_denied'])
  assert.ok(auditActions.includes(a), 'audit has ' + a);
assert.ok(!JSON.stringify(auditRows).includes('987654321'), 'audit detail has no phone numbers');
// fallback storage: sql/005 table missing -> audit-log requests still work live
exportRows = []; auditRows = []; exportTableMissing = true;
r = await repCall(agentCookie, { action: 'request', reportType: 'leads', preset: '30d', reason: 'Fallback storage check' });
assert.equal(r.statusCode, 201, 'fallback request created without table');
assert.equal(r.body.storage, 'audit-fallback');
const reqF = r.body.request;
r = await repCall(adminCookie, null);
assert.ok(r.body.requests.some(x => x.id === reqF.id && x.status === 'pending'), 'admin sees fallback request');
r = await repCall(adminCookie, { action: 'approve', id: reqF.id });
assert.equal(r.statusCode, 200, 'fallback approve');
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: reqF.id });
assert.equal(r.statusCode, 200, 'fallback approved download');
r = await repCall(agentCookie, { action: 'download', reportType: 'leads', requestId: reqF.id });
assert.equal(r.statusCode, 403, 'fallback one-time enforced');
// both storages missing -> clear setup message, no silent failure
auditTableMissing = true;
r = await repCall(agentCookie, { action: 'request', reportType: 'leads', preset: '7d', reason: 'Setup check please' });
assert.equal(r.statusCode, 503); assert.equal(r.body.setupRequired, true);
assert.match(r.body.error, /005_reports_export/);
exportTableMissing = false; auditTableMissing = false;
// range + xlsx units
const fixedNow = Date.parse('2027-01-02T10:00:00+05:30');
assert.deepEqual([resolveRange({ preset: '7d' }, fixedNow).from, resolveRange({ preset: '7d' }, fixedNow).to],
  ['2026-12-27', '2027-01-02']);
assert.equal(resolveRange({ preset: '6m' }, fixedNow).from, '2026-07-03');
assert.equal(resolveRange({ preset: '1y' }, fixedNow).from, '2026-01-03');
assert.equal(resolveRange({ preset: 'all' }, fixedNow).from, null);
assert.ok(resolveRange({ preset: 'custom', from: '2027-02-30', to: '2027-03-01' }, fixedNow).error,
  'impossible custom date rejected');
assert.equal(sanitizeCellText('=cmd'), "'=cmd");
assert.equal(sanitizeCellText('@cmd'), "'@cmd");
assert.equal(sanitizeCellText('normal'), 'normal');
const unitXlsx = buildXlsx([{ name: 'T', headers: ['A'], rows: [['<b>&"x"'], [42]] }]);
assert.ok(unitXlsx.toString('latin1').includes('&lt;b&gt;&amp;&quot;x&quot;'), 'xml escaping');
assert.ok(unitXlsx.toString('latin1').includes('<v>42</v>'), 'numeric cell stays numeric');
// route wiring: rewrite, no extra function file
assert.ok(vercelJson.rewrites.some(x => x.source === '/api/reports' &&
  x.destination === '/api/audit?reports=1'), 'public /api/reports route via rewrite');
assert.ok(!existsSync(new URL('../api/reports.js', import.meta.url)), 'reports is not its own function');
assert.ok(existsSync(new URL('../api/_reports.js', import.meta.url)), '_reports.js present');
const sql005 = readFileSync(new URL('../sql/005_reports_export.sql', import.meta.url), 'utf8');
assert.ok(sql005.includes('crm_export_requests') && sql005.includes('force row level security') &&
  sql005.includes('revoke all') && sql005.includes('service_role'), 'sql/005 RLS locked');
// reviewer regressions: folded audit events need a legitimate actor, and an
// approval without expiry is expired (never eternal).
auditRows.push(
  { id: ++auditSeq, actor_email: 'jasmeet@example.com', actor_role: 'Agent',
    action: 'export_requested', record_id: 'tamper-req-1', created_at: new Date().toISOString(),
    detail: { request_id: 'tamper-req-1', agent_uid: '2', agent_email: 'jasmeet@example.com',
      agent_name: 'Jasmeet', preset: 'all', from: null, to: null, reason: 'tamper check reason' } },
  { id: ++auditSeq, actor_email: 'jasmeet@example.com', actor_role: 'Agent',
    action: 'export_approved', record_id: 'tamper-req-1', created_at: new Date().toISOString(),
    detail: { request_id: 'tamper-req-1', expires_at: new Date(Date.now() + 3600000).toISOString() } },
  { id: ++auditSeq, actor_email: 'jasmeet@example.com', actor_role: 'Agent',
    action: 'export_requested', record_id: 'noexpiry-req-1', created_at: new Date().toISOString(),
    detail: { request_id: 'noexpiry-req-1', agent_uid: '2', agent_email: 'jasmeet@example.com',
      agent_name: 'Jasmeet', preset: 'all', from: null, to: null, reason: 'no expiry check reason' } },
  { id: ++auditSeq, actor_email: 'printsubkuch@gmail.com', actor_role: 'Admin',
    action: 'export_approved', record_id: 'noexpiry-req-1', created_at: new Date().toISOString(),
    detail: { request_id: 'noexpiry-req-1' } });
r = await repCall(adminCookie, null);
assert.equal(r.body.requests.find(x => x.id === 'tamper-req-1').status, 'pending',
  'agent-forged approval event is ignored by the fold');
assert.equal(r.body.requests.find(x => x.id === 'noexpiry-req-1').status, 'expired',
  'approval without expiry fails closed as expired');
console.log('PASS 34 reports/excel approval flow, fallback, xlsx, ranges, audit');

// 35) CSV fallback import: machine auth (CRON_SECRET) works ONLY for
// csv_leads, never Graph/diagnose; rows allowlisted+validated before any
// write; import reuses dedupe/round-robin/15-min follow-up; phones masked.
{
  const csvSecret = 'test-cron-secret-0123456789';
  process.env.CRON_SECRET = csvSecret;
  delete process.env.PAGE_ACCESS_TOKEN; // CSV mode must not need Graph token
  const csvRow = (id, extra = {}) => ({
    id, created_time: '2026-12-31T10:00:00+05:30', full_name: 'Csv Cust ' + id,
    phone_number: '9000000011', platform: 'IG', campaign_name: 'Hoodies',
    form_name: 'Hoodie Form', business_type: 'Bakery', staff: '2-5 staff',
    need: 'Staff hoodies', area: 'Tilak Nagar', ...extra,
  });
  const insertedRows = []; const followups = []; const seenIds = new Set();
  let lastAgent = null;
  route = (c) => {
    if (c.url.includes('crm_users')) return { ok: true, status: 200, body: [
      { name: 'Jasmeet', role: 'Agent' }, { name: 'OtherAgent', role: 'Agent' }] };
    if (c.url.includes('crm_leads') && c.method === 'GET') return { ok: true, status: 200,
      body: lastAgent ? [{ agent: lastAgent, source: 'Meta', created_by: 'meta' }] : [] };
    if (c.url.includes('crm_leads') && c.method === 'POST') {
      if (seenIds.has(c.body.source_lead_id)) return { ok: true, status: 201, body: [] };
      seenIds.add(c.body.source_lead_id); insertedRows.push(c.body);
      lastAgent = c.body.agent;
      return { ok: true, status: 201, body: [{ id: 900 + insertedRows.length }] };
    }
    if (c.url.includes('crm_followups')) { followups.push(c.body);
      return { ok: true, status: 201, body: [] }; }
    return { ok: true, status: 201, body: [] };
  };
  const csvCall = async (headers, body, method = 'POST') => {
    const rr = mockRes();
    await backfillHandler({ method, headers, body }, rr);
    return rr;
  };
  calls = [];
  r = await csvCall({}, { csv_leads: [csvRow('700000000000001')] });
  assert.equal(r.statusCode, 401, 'csv import unauthenticated -> 401');
  r = await csvCall({ authorization: 'Bearer wrong-secret-value-123' },
    { csv_leads: [csvRow('700000000000001')] });
  assert.equal(r.statusCode, 401, 'csv import wrong secret -> 401');
  r = await csvCall({ authorization: 'Bearer ' + csvSecret },
    { form_id: '4274969532802667' });
  assert.equal(r.statusCode, 401, 'machine secret cannot run Graph backfill');
  r = await csvCall({ authorization: 'Bearer ' + csvSecret },
    { diagnose: true, form_id: '4274969532802667' });
  assert.equal(r.statusCode, 401, 'machine secret cannot run diagnose');
  r = await csvCall({ authorization: 'Bearer ' + csvSecret },
    { csv_leads: [csvRow('700000000000001')], form_id: '4274969532802667' });
  assert.equal(r.statusCode, 400, 'csv_leads mixed with form_id rejected');
  r = await csvCall({ cookie: agentCookie }, { csv_leads: [csvRow('700000000000001')] });
  assert.equal(r.statusCode, 403, 'agent session cannot csv-import');
  r = await csvCall({ authorization: 'Bearer ' + csvSecret },
    { csv_leads: [csvRow('700000000000001')] }, 'GET');
  assert.equal(r.statusCode, 405, 'csv import is POST only');
  assert.equal(insertedRows.length, 0, 'no writes from rejected csv calls');
  assert.ok(!calls.some(c => c.url.includes('graph.facebook.com')),
    'csv mode never calls Graph');
  // Validation: whole batch rejected, nothing written
  for (const [label, rows] of [
    ['over 100 rows', Array.from({ length: 101 }, (_, i) => csvRow(String(700000000000100 + i)))],
    ['empty array', []],
    ['non-numeric id', [csvRow('abc')]],
    ['short id', [csvRow('123')]],
    ['missing name', [csvRow('700000000000002', { full_name: '  ' })]],
    ['bad phone', [csvRow('700000000000002', { phone_number: '12345' })]],
    ['overlong field', [csvRow('700000000000002', { area: 'x'.repeat(121) })]],
    ['object field', [csvRow('700000000000002', { need: { evil: 1 } })]],
    ['bad created_time', [csvRow('700000000000002', { created_time: 'not-a-date' })]],
    ['one bad row in batch', [csvRow('700000000000003'), csvRow('bad')]],
  ]) {
    r = await csvCall({ authorization: 'Bearer ' + csvSecret }, { csv_leads: rows });
    assert.equal(r.statusCode, 400, 'csv validation: ' + label);
  }
  assert.equal(insertedRows.length, 0, 'invalid batches write nothing');
  // Machine import: 2 rows, Jasmeet first then round-robin, requirement
  // carries business/staff/need/area, phone normalized, arbitrary fields and
  // status/agent overrides dropped, masked response, audit without PII.
  calls = [];
  r = await csvCall({ authorization: 'Bearer ' + csvSecret }, { csv_leads: [
    csvRow('700000000000001', { status: 'Delivered', agent: 'Hacker', evil_field: 'x' }),
    csvRow('700000000000002', { phone_number: '+91 90000 00012' }),
  ] });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.found, r.body.inserted, r.body.duplicates, r.body.failed],
    [2, 2, 0, 0]);
  assert.equal(r.body.detail[0].agent, 'Jasmeet', 'first csv lead to Jasmeet');
  assert.equal(r.body.detail[1].agent, 'OtherAgent', 'second csv lead round-robin');
  assert.equal(r.body.detail[0].phone, '******0011', 'response phone masked');
  assert.ok(!JSON.stringify(r.body).includes('9000000011'), 'no full phone in response');
  const row0 = insertedRows[0];
  assert.equal(row0.phone, '+919000000011', '10-digit phone normalized to +91');
  assert.equal(row0.form, '4274969532802667');
  assert.equal(row0.source, 'Meta'); assert.equal(row0.status, 'New',
    'caller status override dropped');
  assert.equal(row0.agent, 'Jasmeet', 'caller agent override dropped');
  assert.ok(!('evil_field' in row0), 'arbitrary field never reaches DB');
  for (const part of ['business type: Bakery', 'staff: 2-5 staff',
      'need: Staff hoodies', 'area: Tilak Nagar'])
    assert.ok(row0.requirement.includes(part), 'requirement has ' + part);
  assert.equal(followups.length, 2, '15-min follow-up per inserted csv lead');
  const dueInMin = (Date.parse(followups[0].time) - Date.now()) / 60000;
  assert.ok(dueInMin > 13 && dueInMin < 16, 'follow-up due in ~15 minutes');
  const csvAudit = auditCalls().map(c => c.body).find(a => a.action === 'meta_csv_import');
  assert.ok(csvAudit && csvAudit.actor_role === 'System' &&
    csvAudit.detail.inserted === 2 && csvAudit.detail.auth === 'machine',
    'machine csv import audit-logged');
  assert.ok(!JSON.stringify(csvAudit).includes('9000000011'), 'audit has no phone');
  // Re-run: all duplicates, nothing new
  r = await csvCall({ 'x-cron-secret': csvSecret }, { csv_leads: [
    csvRow('700000000000001'), csvRow('700000000000002')] });
  assert.equal(r.statusCode, 200, 'x-cron-secret header accepted');
  assert.deepEqual([r.body.inserted, r.body.duplicates], [0, 2], 're-run dedupes');
  assert.equal(insertedRows.length, 2);
  // Admin session also works; rotation continues back to Jasmeet
  r = await csvCall({ cookie: adminCookie }, { csv_leads: [csvRow('700000000000004')] });
  assert.equal(r.statusCode, 200); assert.equal(r.body.inserted, 1);
  assert.equal(r.body.detail[0].agent, 'Jasmeet', 'rotation continues after OtherAgent');
  // Fail closed: unset or short CRON_SECRET rejects machine auth
  delete process.env.CRON_SECRET;
  r = await csvCall({ authorization: 'Bearer ' + csvSecret },
    { csv_leads: [csvRow('700000000000005')] });
  assert.equal(r.statusCode, 401, 'csv machine auth fails closed without CRON_SECRET');
  process.env.CRON_SECRET = 'short';
  r = await csvCall({ authorization: 'Bearer short' },
    { csv_leads: [csvRow('700000000000005')] });
  assert.equal(r.statusCode, 401, 'csv machine auth fails closed with short secret');
  delete process.env.CRON_SECRET;
  console.log('PASS 35 CSV fallback import (machine auth csv-only, validation, dedupe, round-robin)');
}

// 36) Sync repair: canonical order_no (old -index suffix), name summary,
//     Meta auto/status machine caller (CRON_SECRET, hoodie form only)
process.env.CRON_SECRET = 'test-cron-secret-0123456789';
const cronAuth = { authorization: 'Bearer test-cron-secret-0123456789' };
let syncRows = [{ order_no: '#SE1029-0', customer: '' }, { order_no: '#SE1030', customer: 'Sahil Ahmed' }];
route = (call) => {
  if (call.url.includes('crm_orders') && call.method === 'GET') return { ok: true, status: 200, body: syncRows };
  if (call.url.includes('crm_orders') && call.method === 'PATCH') {
    const stored = decodeURIComponent(call.url.split('order_no=eq.')[1]);
    const row = syncRows.find(o => o.order_no === stored);
    if (row) Object.assign(row, call.body);
    return { ok: true, status: 200, body: row ? [row] : [] };
  }
  if (call.url.includes('crm_orders') && call.method === 'POST') {
    syncRows.push({ ...call.body }); return { ok: true, status: 201, body: [{ id: 9, ...call.body }] };
  }
  if (call.url.includes('crm_leads') && call.method === 'GET') return { ok: true, status: 200, body: [
    { source_lead_id: '111', form: '4274969532802667', source: 'Meta' },
    { source_lead_id: '222', form: 'Print Well — Staff Hoodies — Higher Intent — Dec 2026', source: 'Meta' },
    { source_lead_id: 'wa:+919999999999', form: '', source: 'WhatsApp' }] };
  return { ok: true, status: 201, body: [] };
};
r = mockRes();
await shopifySyncHandler({ method: 'GET', headers: cronAuth, query: {} }, r);
assert.equal(r.body.count, 2); assert.equal(r.body.blank_customer, 1);
assert.equal(r.body.with_customer, 1); assert.equal(r.body.suffixed_order_no, 1);
// Plain Shopify number must UPDATE the suffixed row, never duplicate it,
// and rename it to the canonical number with the customer name filled.
r = mockRes();
await shopifySyncHandler({ method: 'POST', headers: cronAuth, query: {},
  body: { orders: [{ order_no: '#SE1029', customer: 'Smruti Sikha', total: 949 }] } }, r);
assert.equal(r.body.inserted, 0, 'suffixed row matched, no duplicate insert');
assert.equal(r.body.updated, 1);
assert.equal(syncRows.length, 2, 'order count unchanged');
assert.equal(syncRows[0].order_no, '#SE1029', 'suffix renamed to canonical');
assert.equal(syncRows[0].customer, 'Smruti Sikha', 'blank customer name repaired');
// Suffixed input from a buggy caller is canonicalised on insert too.
r = mockRes();
await shopifySyncHandler({ method: 'POST', headers: cronAuth, query: {},
  body: { orders: [{ order_no: '#SE1031-0', customer: 'New Buyer', total: 100 }] } }, r);
assert.equal(r.body.inserted, 1);
assert.ok(syncRows.some(o => o.order_no === '#SE1031'), 'insert stored canonical');
// Meta status: cron secret works, counts form-id + CSV form-name rows.
r = mockRes();
await backfillHandler({ method: 'POST', headers: cronAuth, query: {},
  body: { status: true, form_id: '4274969532802667' } }, r);
assert.equal(r.statusCode, 200, 'cron status ok');
assert.equal(r.body.crm_form_leads, 2, 'form-id and CSV form-name rows both counted');
assert.deepEqual(r.body.crm_form_lead_ids, ['111', '222']);
assert.equal(r.body.crm_meta_leads, 2);
// Cron secret must NOT unlock manual import / diagnose / other forms.
r = mockRes();
await backfillHandler({ method: 'POST', headers: cronAuth, query: {},
  body: { form_id: '4274969532802667' } }, r);
assert.equal(r.statusCode, 401, 'cron cannot manual-import');
r = mockRes();
await backfillHandler({ method: 'POST', headers: cronAuth, query: {},
  body: { auto: true, form_id: '9999999999999999' } }, r);
assert.equal(r.statusCode, 401, 'cron auto limited to hoodie form');
r = mockRes();
await backfillHandler({ method: 'POST', headers: { authorization: 'Bearer wrong-secret-0123456789' }, query: {},
  body: { status: true, form_id: '4274969532802667' } }, r);
assert.equal(r.statusCode, 401, 'wrong cron secret rejected');
delete process.env.CRON_SECRET;
console.log('PASS 36 sync repair: canonical order_no, name summary, Meta cron auto/status scope');


// 37) Bugfix round: removed-agent reassignment + assignment guard,
//     native GET Excel download for every report type/preset with
//     missing-optional-column fallback, date-only report bounds.
{
  // Stateful mini-DB: Jasmeet already removed from users, still assigned.
  const db37 = {
    crm_users: [
      { id: 1, name: 'Tarun', email: 'printsubkuch@gmail.com', role: 'Admin' },
      { id: 3, name: 'OtherAgent', email: 'other@example.com', role: 'Agent' }],
    crm_leads: [{ id: 11, name: 'L1', agent: 'Jasmeet' },
                { id: 12, name: 'L2', agent: 'OtherAgent' }],
    crm_chats: [{ id: 21, name: 'C1', phone: '+919876543210', agent: 'Jasmeet' }],
    crm_followups: [{ id: 31, name: 'F1', agent: 'Jasmeet', done: false },
                    { id: 32, name: 'F2', agent: 'Jasmeet', done: true }],
  };
  route = (c) => {
    const [path, qs] = c.url.split('?');
    const table = path.split('/rest/v1/')[1];
    const params = new URLSearchParams(qs || '');
    if (table === 'crm_audit_log') return { ok: true, status: 201, body: [{ id: 1 }] };
    const rows = db37[table] || [];
    const match = (row) => [...params].every(([k, v]) =>
      ['select', 'order', 'limit', 'offset'].includes(k) ||
      (v.startsWith('eq.') && String(row[k] ?? '') === v.slice(3)));
    if (c.method === 'GET') return { ok: true, status: 200, body: rows.filter(match) };
    if (c.method === 'PATCH') {
      const hit = rows.filter(match);
      hit.forEach(row => Object.assign(row, c.body));
      return { ok: true, status: 200, body: hit };
    }
    if (c.method === 'DELETE') {
      db37[table] = rows.filter(row => !match(row));
      return { ok: true, status: 200, body: [] };
    }
    if (c.method === 'POST') { rows.push({ id: 99, ...c.body }); return { ok: true, status: 201, body: [{ id: 99 }] }; }
    return { ok: true, status: 200, body: [] };
  };
  // Orphan self-heal on first admin user-list load (Jasmeet already gone).
  r = mockRes();
  await dbHandler({ method: 'GET', query: { table: 'crm_users' },
    headers: { cookie: adminCookie } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(db37.crm_leads[0].agent, '', 'orphan lead -> Unassigned');
  assert.equal(db37.crm_leads[1].agent, 'OtherAgent', 'active agent untouched');
  assert.equal(db37.crm_chats[0].agent, '', 'orphan chat -> Unassigned');
  assert.equal(db37.crm_followups[0].agent, '', 'pending follow-up -> Unassigned, never admin');
  assert.equal(db37.crm_followups[1].agent, 'Jasmeet', 'done follow-up is history');
  // Assignment guard: removed name rejected, active + Unassigned allowed.
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '11' },
    headers: { cookie: adminCookie }, body: { agent: 'Jasmeet' } }, r);
  assert.equal(r.statusCode, 400, 'assign to removed agent rejected');
  assert.match(r.body.error, /not a current team member/);
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_leads', id: '11' },
    headers: { cookie: adminCookie }, body: { agent: 'OtherAgent' } }, r);
  assert.equal(r.statusCode, 200, 'assign to active agent ok');
  r = mockRes();
  await dbHandler({ method: 'PATCH', query: { table: 'crm_followups', id: '31' },
    headers: { cookie: adminCookie }, body: { agent: 'Jasmeet' } }, r);
  assert.equal(r.statusCode, 400, 'follow-up assign to removed agent rejected');
  // Deleting an agent reassigns their work in the same call.
  db37.crm_leads[1].agent = 'OtherAgent';
  db37.crm_chats.push({ id: 22, name: 'C2', phone: '+919876543211', agent: 'OtherAgent' });
  db37.crm_followups.push({ id: 33, name: 'F3', agent: 'OtherAgent', done: false });
  r = mockRes();
  await dbHandler({ method: 'DELETE', query: { table: 'crm_users', id: '3' },
    headers: { cookie: adminCookie } }, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.reassigned, { leads: 2, chats: 1, followups: 1 });
  assert.ok(!db37.crm_users.some(u => u.name === 'OtherAgent'), 'user deleted');
  assert.ok(db37.crm_leads.every(l => l.agent === ''), 'all leads unassigned after removal');
  assert.equal(db37.crm_followups.find(f => f.id === 33).agent, '', 'removed agent follow-up -> Unassigned, never admin');

  // Native GET Excel download: every type, several presets, and a DB that
  // rejects optional columns (core-column fallback must still download).
  const optionalCols = ['platform', 'campaign', 'form', 'requirement', 'address',
    'notes', 'budget', 'result', 'views', 'reach', 'clicks', 'direction',
    'updated_at', 'created_at', 'phone'];
  route = (c) => {
    const [path, qs] = c.url.split('?');
    const table = path.split('/rest/v1/')[1];
    const params = new URLSearchParams(qs || '');
    if (table === 'crm_audit_log') {
      return c.method === 'POST'
        ? { ok: true, status: 201, body: [{ id: 1, created_at: new Date().toISOString() }] }
        : { ok: true, status: 200, body: [] };
    }
    if (table === 'crm_export_requests') {
      return { ok: false, status: 404, body: { code: 'PGRST205',
        message: "Could not find the table 'public.crm_export_requests' in the schema cache" } };
    }
    const select = params.get('select') || '';
    // users.phone / leads.phone etc are optional here; core selects avoid them
    // except leads/followups/chats/messages core keeps phone (real column).
    const bad = optionalCols.filter(col =>
      select.split(',').includes(col) &&
      !(col === 'phone' && ['crm_leads', 'crm_followups', 'crm_chats', 'crm_messages'].includes(table)));
    if (bad.length) return { ok: false, status: 400,
      body: { code: '42703', message: 'column ' + bad[0] + ' does not exist' } };
    return reportsRoute(c);
  };
  // All types x 30d/custom; leads+orders x every preset (download rate
  // limit is 60/10min per user and group 34 already used part of it).
  for (const type of ['leads', 'orders', 'campaigns', 'followups', 'agents',
                      'chats', 'messages', 'users']) {
    for (const preset of (type === 'leads' || type === 'orders'
      ? ['today', '7d', '30d', '6m', '1y', 'all'] : ['30d'])) {
      r = mockRes();
      await reportsHandler({ method: 'GET',
        query: { reports: '1', download: '1', type, preset },
        headers: { cookie: adminCookie } }, r);
      assert.equal(r.statusCode, 200, 'GET download ' + type + ' ' + preset);
      assert.ok(Buffer.isBuffer(r.body) && r.body.slice(0, 2).toString() === 'PK',
        'xlsx bytes ' + type + ' ' + preset);
      assert.match(r.headers['Content-Disposition'], /\.xlsx"/);
    }
    r = mockRes();
    await reportsHandler({ method: 'GET',
      query: { reports: '1', download: '1', type, preset: 'custom',
        from: istDay(-10), to: istDay(0) },
      headers: { cookie: adminCookie } }, r);
    assert.equal(r.statusCode, 200, 'GET download custom ' + type);
  }
  // Date-only bounds are plain IST dates, never timestamps.
  calls = [];
  r = mockRes();
  await reportsHandler({ method: 'GET',
    query: { reports: '1', download: '1', type: 'orders', preset: '30d' },
    headers: { cookie: adminCookie } }, r);
  assert.equal(r.statusCode, 200);
  const orderCall = calls.find(c => c.url.includes('crm_orders?'));
  assert.ok(orderCall.url.includes('order_date=gte.' + istDay(-29)), orderCall.url);
  assert.ok(orderCall.url.includes('order_date=lte.' + istDay(0)), orderCall.url);
  // Agent GET download without approval still denied; unauth 401.
  r = mockRes();
  await reportsHandler({ method: 'GET',
    query: { reports: '1', download: '1', type: 'leads', preset: 'all' },
    headers: { cookie: agentCookie } }, r);
  assert.equal(r.statusCode, 403, 'agent GET download needs approval');
  r = mockRes();
  await reportsHandler({ method: 'GET',
    query: { reports: '1', download: '1', type: 'leads', preset: 'all' },
    headers: {} }, r);
  assert.equal(r.statusCode, 401, 'unauth GET download 401');
  console.log('PASS 37 removed-agent reassign/guard + native Excel download all types/presets');
}


console.log('ALL ACCEPTANCE TESTS PASSED (37 groups)');
