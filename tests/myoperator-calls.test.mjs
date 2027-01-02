// MyOperator/Heyo calls + WhatsApp routing tests. Fully offline:
// in-memory sb stub, dummy names/numbers only.
// Run: node tests/myoperator-calls.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };
delete process.env.MYOPERATOR_WEBHOOK_SECRET;
const mo = await import('../api/_myoperator.js');
const SECRET = 'test-secret-value-123456';

// ---- Auth fail-closed ---------------------------------------------------
let a = mo.verifyMyOperatorSecret({ 'x-myoperator-secret': SECRET }, '');
ok(!a.ok && a.status === 503, 'missing env secret -> 503 fail closed');
a = mo.verifyMyOperatorSecret({}, SECRET);
ok(!a.ok && a.status === 401, 'missing header -> 401');
a = mo.verifyMyOperatorSecret({ 'x-myoperator-secret': 'wrong-secret-value' }, SECRET);
ok(!a.ok && a.status === 401, 'wrong secret -> 401');
a = mo.verifyMyOperatorSecret({ 'x-myoperator-secret': SECRET }, SECRET);
ok(a.ok, 'correct X-MyOperator-Secret header accepted');
a = mo.verifyMyOperatorSecret({ authorization: 'Bearer ' + SECRET }, SECRET);
ok(a.ok, 'Authorization Bearer secret accepted');
a = mo.verifyMyOperatorSecret({ 'x-myoperator-secret': SECRET }, 'short');
ok(!a.ok && a.status === 503, 'too-short env secret -> 503 fail closed');

// ---- Payload normalization variants --------------------------------------
let c = mo.normalizeMyOperatorCall({
  event_type: 'incall', call_id: 'call-1', direction: 'inbound',
  caller_number: '9812345678', agent_name: 'Mansi',
  start_time: '2027-01-02 15:00:00',
});
ok(c.provider_call_id === 'call-1' && c.direction === 'incoming' &&
   c.customer_phone === '+919812345678' && c.status === 'ringing',
  'incall variant normalized (direction, phone, ringing)');
ok(c.started_at === '2027-01-02T09:30:00.000Z',
  'naive provider time treated as IST');
c = mo.normalizeMyOperatorCall({ data: {
  uuid: 'uuid-2', call_direction: 'outbound', callee_number: '+91 98123 45678',
  executive_name: 'Gagan', executive_email: 'GAGAN@example.com',
  extension: '102', duration: '02:30', call_status: 'Answered',
  disposition: 'Interested', recording_url: 'https://example.com/rec.mp3',
  start_time: 1799999999,
} });
ok(c.provider_call_id === 'uuid-2' && c.direction === 'outgoing' &&
   c.duration_seconds === 150 && c.status === 'answered' &&
   c.agent_email === 'gagan@example.com' && c.agent_extension === '102' &&
   c.recording_url.startsWith('https://'),
  'nested after-call variant normalized (duration mm:ss, agent, recording)');
c = mo.normalizeMyOperatorCall({ call_id: 'x', caller: '9812345678',
  recording_url: 'http://insecure.example.com/r.mp3', duration: '1 min 5 sec' });
ok(c.recording_url === '' && c.duration_seconds === 65,
  'non-https recording dropped, "1 min 5 sec" parsed');
c = mo.normalizeMyOperatorCall({ caller_number: '9812345678',
  start_time: '2027-01-02T10:00:00+05:30', direction: 'incoming' });
const c2 = mo.normalizeMyOperatorCall({ caller_number: '9812345678',
  start_time: '2027-01-02T10:00:00+05:30', direction: 'incoming' });
ok(c.provider_call_id.startsWith('fallback-') &&
   c.provider_call_id === c2.provider_call_id,
  'missing call id gets deterministic fallback id (retry dedupe)');
ok(mo.normalizeMyOperatorCall({}) === null, 'empty payload rejected');
c = mo.normalizeMyOperatorCall({ call_id: 'm1', status: 'No Answer',
  caller_number: '9812345678' });
ok(c.status === 'missed', 'no-answer maps to missed');
// Architect High regression (webhook): ring 30s, explicit 0, leg missed.
c = mo.normalizeMyOperatorCall({ call_id: 'ring30', type: 1,
  caller_number: '9812345678', duration: 0, seconds: 0, status: 1,
  start_time: '2027-01-02 10:00:00', end_time: '2027-01-02 10:00:30',
  log_details: [{ received_by: '14', _did: '14', status: 'missed',
    duration: 0, action: 'ring' }] });
ok(c.status === 'missed' && c.duration_seconds === 0,
  'webhook ring-30s explicit-zero missed, duration stays 0');
c = mo.normalizeMyOperatorCall({ call_id: 'derive60',
  caller_number: '9812345678', status: 'answered',
  start_time: '2027-01-02 10:10:00', end_time: '2027-01-02 10:11:00' });
ok(c.duration_seconds === 60 && c.status === 'answered',
  'webhook absent duration still derives end-start');

// ---- Dedupe / merge -------------------------------------------------------
const incall = mo.normalizeMyOperatorCall({ event_type: 'incall',
  call_id: 'call-9', direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00' });
incall.agent = 'Mansi'; incall.routing_order = ['Mansi', 'Gagan'];
const after = mo.normalizeMyOperatorCall({ event_type: 'after_call',
  call_id: 'call-9', direction: 'incoming', caller_number: '9812345678',
  agent_name: 'Gagan', duration: 90, disposition: 'Callback',
  recording_url: 'https://example.com/a.mp3',
  end_time: '2027-01-02 15:02:00' });
after.agent = 'Gagan'; after.agent_locked = true;
let merged = mo.mergeCallUpdate(incall, after);
ok(merged.agent === 'Gagan' && merged.agent_locked &&
   merged.duration_seconds === 90 && merged.disposition === 'Callback' &&
   merged.routing_order.join() === 'Mansi,Gagan' &&
   merged.started_at === incall.started_at,
  'disposition/after-call updates same call, handler replaces prediction');
const retryIncall = { ...incall, agent: 'Mansi', agent_locked: false };
merged = mo.mergeCallUpdate(merged, retryIncall);
ok(merged.agent === 'Gagan' && merged.status === 'answered' &&
   merged.duration_seconds === 90,
  'out-of-order incall retry cannot steal or downgrade a locked call');

// ---- Routing priority -----------------------------------------------------
const users = [
  { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin',
    rights: { assign: { department: 'General', weight: 99, daily_cap: 0 } } },
  { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent',
    rights: { assign: { department: 'Hoodies', weight: 1, daily_cap: 0 },
      myoperator: { extension: '101' } } },
  { id: 3, name: 'Gagan', email: 'gagan@example.com', role: 'Agent',
    rights: { assign: { department: 'General', weight: 3, daily_cap: 0 } } },
  { id: 4, name: 'Simar', email: 'simar@example.com', role: 'Agent',
    rights: { assign: { department: 'General', weight: 1, daily_cap: 2 } } },
];
let order = mo.routingOrder(users, {}, 'General');
ok(order[0] === 'Gagan' && !order.includes('Tarun') && order.length === 3,
  'routing: highest priority weight first, admin never assigned');
order = mo.routingOrder(users, {}, 'Hoodies');
ok(order[0] === 'Mansi', 'routing: department match first');
order = mo.routingOrder(users, { Gagan: 30, Mansi: 0, Simar: 0 }, 'General');
ok(order[0] !== 'Gagan', 'routing: lowest load/weight wins when loaded');
order = mo.routingOrder(users, { Simar: 2 }, 'General', { Simar: 2 });
ok(!order.includes('Simar'), 'routing: daily cap agent skipped');
ok(mo.pickRoutedAgent(users, {}, 'Hoodies') === 'Mansi',
  'pickRoutedAgent = first in routing order');
ok(mo.mapProviderAgent({ agent_extension: '101' }, users) === 'Mansi' &&
   mo.mapProviderAgent({ agent_email: 'gagan@example.com' }, users) === 'Gagan' &&
   mo.mapProviderAgent({ agent_name: 'Tarun' }, users) === '',
  'provider agent mapping by extension/email, admin never mapped');

// ---- Agent scoping ---------------------------------------------------------
const rows = [
  { id: 1, agent: 'Mansi', agent_name: '', agent_email: '', agent_extension: '' },
  { id: 2, agent: 'Gagan', agent_name: '', agent_email: '', agent_extension: '' },
  { id: 3, agent: '', agent_name: '', agent_email: '', agent_extension: '' },
  { id: 4, agent: '', agent_name: 'Unknown Person', agent_email: '', agent_extension: '' },
  { id: 5, agent: '', agent_name: '', agent_email: '', agent_extension: '101' },
];
const mansiSession = { uid: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent' };
let scoped = mo.scopeCallsForSession(rows, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(scoped.map(r => r.id).join() === '1,2,3,5',
  'pool model: own + unlocked predicted + unassigned + mapped visible, unknown hidden');
ok(mo.scopeCallsForSession(rows, { name: 'Tarun', role: 'Admin' }).length === 5,
  'admin sees all calls');

// ---- Claim lock / admin reassign -------------------------------------------
let verdict = mo.claimCall({ id: 3, agent: '', agent_locked: false }, mansiSession);
ok(verdict.ok && verdict.row.agent === 'Mansi' && verdict.row.agent_locked,
  'first claim assigns and locks');
verdict = mo.claimCall(verdict.row,
  { uid: 3, name: 'Gagan', role: 'Agent' });
ok(!verdict.ok && verdict.status === 403, 'second agent cannot steal a claimed call (out of scope)');
verdict = mo.claimCall({ id: 3, agent: '', agent_locked: false },
  { name: 'Tarun', role: 'Admin' });
ok(!verdict.ok, 'admin cannot claim (never assigned)');
verdict = mo.reassignCall({ id: 1, agent: 'Mansi', agent_locked: true },
  { name: 'Tarun', role: 'Admin' }, 'Gagan', users);
ok(verdict.ok && verdict.row.agent === 'Gagan', 'admin can reassign anyone');
verdict = mo.reassignCall({ id: 1, agent: 'Mansi' },
  { name: 'Tarun', role: 'Admin' }, 'Tarun', users);
ok(!verdict.ok, 'admin cannot reassign a call to admin');
verdict = mo.reassignCall({ id: 1, agent: 'Mansi' }, mansiSession, 'Gagan', users);
ok(!verdict.ok && verdict.status === 403, 'agent cannot reassign');

// ---- WhatsApp normalization + Kiara gate -----------------------------------
let w = mo.normalizeMyOperatorWhatsApp({ event_type: 'whatsapp_message',
  message_id: 'wamid-1', from_number: '9812345678', message_text: 'Hoodie price?',
  customer_name: 'Test Customer' });
ok(w && w.direction === 'incoming' && w.customer_phone === '+919812345678' &&
   w.department === 'Hoodies', 'MyOperator WhatsApp message normalized + department');
ok(mo.normalizeMyOperatorWhatsApp({ event_type: 'incall', call_id: 'x' }) === null,
  'call event is not treated as WhatsApp');
ok(mo.isStopOptOut('STOP') && mo.isStopOptOut(' stop. ') &&
   !mo.isStopOptOut('stop by the shop'),
  'STOP opt-out detection is exact');
let gate = mo.kiaraGateForMyOperator({ text: 'STOP', customerInitiated: true });
ok(!gate.allowReply && gate.optOut, 'Kiara never replies after STOP');
gate = mo.kiaraGateForMyOperator({ text: 'price?', customerInitiated: true,
  now: Date.parse('2027-01-02T23:00:00+05:30') });
ok(gate.allowReply, 'Kiara may reply to customer-initiated message at night');
gate = mo.kiaraGateForMyOperator({ text: '', customerInitiated: false,
  now: Date.parse('2027-01-02T23:00:00+05:30') });
ok(!gate.allowReply && /Quiet hours/.test(gate.reason),
  'proactive send blocked in quiet hours 21:00-09:00 IST');

// ---- Ingestion with in-memory DB stub --------------------------------------
function makeDb() {
  const store = { crm_users: users.map(u => ({ ...u })), crm_calls: [],
    crm_chats: [], crm_messages: [], crm_leads: [] };
  let nextId = 100;
  const sbImpl = async (path, options = {}) => {
    const [table, qs = ''] = path.split('?');
    const q = new URLSearchParams(qs);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const rowsAll = store[table] || (store[table] = []);
    const match = (r) => {
      for (const [k, v] of q.entries()) {
        if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
        if (v.startsWith('eq.')) { if (String(r[k] ?? '') !== v.slice(3)) return false; }
        else if (v.startsWith('ilike.')) {
          const needle = v.slice(6).replace(/\*/g, '');
          if (!String(r[k] ?? '').includes(needle)) return false;
        } else if (v.startsWith('gte.')) {
          if (String(r[k] ?? '') < v.slice(4)) return false;
        }
      }
      return true;
    };
    if (method === 'GET') {
      return { ok: true, status: 200, body: rowsAll.filter(match) };
    }
    if (method === 'PATCH') {
      const hit = rowsAll.filter(match);
      hit.forEach(r => Object.assign(r, body));
      return { ok: true, status: 200, body: hit };
    }
    if (method === 'POST') {
      const conflict = q.get('on_conflict');
      if (conflict) {
        const existing = rowsAll.find(r => r[conflict] === body[conflict]);
        if (existing) {
          if ((options.headers || {}).Prefer?.includes('merge-duplicates')) {
            Object.assign(existing, body);
            return { ok: true, status: 200, body: [existing] };
          }
          return { ok: true, status: 200, body: [] }; // ignore-duplicates
        }
      }
      const row = { id: nextId++, ...body };
      rowsAll.push(row);
      return { ok: true, status: 201, body: [row] };
    }
    return { ok: false, status: 405, body: null };
  };
  return { store, sbImpl };
}
const db = makeDb();
let r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-100',
  direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00', notes: 'hoodie enquiry' },
  { sbImpl: db.sbImpl, counts: {} });
ok(r.status === 200 && db.store.crm_calls.length === 1 &&
   db.store.crm_calls[0].agent === 'Mansi' &&
   db.store.crm_calls[0].routing_order[0] === 'Mansi',
  'incall stored once, routed to department agent, order stored');
r = await mo.ingestMyOperatorCall({ event_type: 'disposition', call_id: 'c-100',
  direction: 'incoming', caller_number: '9812345678', agent_name: 'Gagan',
  duration: 120, disposition: 'Order placed',
  recording_url: 'https://example.com/rec.mp3' },
  { sbImpl: db.sbImpl, counts: {} });
ok(r.json.deduped === true && db.store.crm_calls.length === 1 &&
   db.store.crm_calls[0].agent === 'Gagan' &&
   db.store.crm_calls[0].agent_locked &&
   db.store.crm_calls[0].duration_seconds === 120,
  'disposition updates same row (dedupe), handler locked');
r = await mo.ingestMyOperatorWhatsApp({ event_type: 'whatsapp_message',
  message_id: 'wamid-100', from_number: '9812345678',
  message_text: 'Hoodie bulk price please', customer_name: 'Test Customer' },
  { sbImpl: db.sbImpl, counts: {} });
ok(r.status === 200 && db.store.crm_messages.length === 1 &&
   db.store.crm_chats.length === 1 && db.store.crm_chats[0].agent === 'Mansi' &&
   db.store.crm_leads.length === 1 && db.store.crm_leads[0].agent === 'Mansi' &&
   r.json.kiara_reply_allowed === true,
  'WhatsApp message creates chat+lead, priority-assigned, Kiara gate open');
r = await mo.ingestMyOperatorWhatsApp({ event_type: 'whatsapp_message',
  message_id: 'wamid-100', from_number: '9812345678',
  message_text: 'Hoodie bulk price please' },
  { sbImpl: db.sbImpl, counts: {} });
ok(r.json.deduped === true && db.store.crm_messages.length === 1,
  'WhatsApp retry deduped by message id');
r = await mo.ingestMyOperatorWhatsApp({ event_type: 'whatsapp_message',
  message_id: 'wamid-101', from_number: '9812345678', message_text: 'STOP' },
  { sbImpl: db.sbImpl, counts: {} });
ok(r.json.opt_out === true && r.json.kiara_reply_allowed === false &&
   db.store.crm_chats[0].status === 'Closed',
  'STOP recorded, chat Closed (opt-out), no Kiara reply');

// ---- Webhook handler auth + dispatch ----------------------------------------
function fakeRes() {
  return { statusCode: 0, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; } };
}
let res = fakeRes();
await mo.handleMyOperatorWebhook({ headers: {} }, res,
  JSON.stringify({ call_id: 'x' }), { sbImpl: db.sbImpl, secret: SECRET });
ok(res.statusCode === 401, 'webhook without secret header -> 401, nothing stored');
res = fakeRes();
await mo.handleMyOperatorWebhook(
  { headers: { 'x-myoperator-secret': SECRET } }, res,
  JSON.stringify({ event_type: 'incall', call_id: 'c-200',
    direction: 'incoming', caller_number: '9812345678' }),
  { sbImpl: db.sbImpl, secret: SECRET, counts: {} });
ok(res.statusCode === 200 && res.body.ok === true,
  'webhook with secret stores the call');
res = fakeRes();
await mo.handleMyOperatorWebhook(
  { headers: { 'x-myoperator-secret': SECRET } }, res, 'not json',
  { sbImpl: db.sbImpl, secret: SECRET });
ok(res.statusCode === 400, 'invalid JSON -> 400');


// ---- Reviewer fix round: scope lock, claim scope, webhook race ---------
// High 1: locked call visible ONLY to locked agent; provider identity
// of the previous handler must not override an admin reassign.
const lockedToGagan = { id: 10, agent: 'Gagan', agent_locked: true,
  agent_name: 'Mansi', agent_email: 'mansi@example.com',
  agent_extension: '101' };
scoped = mo.scopeCallsForSession([lockedToGagan], mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(scoped.length === 0,
  'High1: locked call hidden from previous handler despite provider match');
scoped = mo.scopeCallsForSession([lockedToGagan],
  { uid: 3, name: 'Gagan', email: 'gagan@example.com', role: 'Agent' },
  mo.agentMappingFor({ uid: 3, name: 'Gagan' }, users));
ok(scoped.length === 1, 'High1: locked call visible to locked agent');
ok(mo.scopeCallsForSession([lockedToGagan],
  { name: 'Tarun', role: 'Admin' }).length === 1,
  'High1: locked call visible to admin');
// Pool model: unlocked predicted call is claimable by another agent,
// first claim locks it exclusively.
const predicted = { id: 11, agent: 'Gagan', agent_locked: false,
  agent_name: '', agent_email: '', agent_extension: '' };
ok(mo.callVisibleToAgent(predicted,
  mo.agentMappingFor(mansiSession, users)),
  'pool: unlocked predicted call visible to other agents (primary + pool)');
verdict = mo.claimCall(predicted, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(verdict.ok && verdict.row.agent === 'Mansi' && verdict.row.agent_locked,
  'pool: first claim on predicted call locks it to claimer');
ok(!mo.callVisibleToAgent(verdict.row,
  mo.agentMappingFor({ uid: 3, name: 'Gagan' }, users)),
  'pool: after claim, call is exclusive to claimer');
// High 2: claim scope check — unknown provider agent + locked other
// are not claimable by guessing the id.
const unknownAgent = { id: 12, agent: '', agent_locked: false,
  agent_name: 'Unknown Person', agent_email: 'unknown@example.com',
  agent_extension: '999' };
verdict = mo.claimCall(unknownAgent, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(!verdict.ok && verdict.status === 403,
  'High2: unknown-provider-agent call not claimable by agent (403)');
verdict = mo.claimCall(lockedToGagan, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(!verdict.ok && verdict.status === 403,
  'High2: other agent locked call not claimable by id guessing (403)');
verdict = mo.claimCall({ id: 13, agent: '', agent_locked: false,
  agent_name: '', agent_email: '', agent_extension: '' },
  mansiSession, mo.agentMappingFor(mansiSession, users));
ok(verdict.ok, 'High2: true Unassigned pool call still claimable');
verdict = mo.claimCall({ id: 14, agent: '', agent_locked: false,
  agent_name: '', agent_email: '', agent_extension: '101' },
  mansiSession, mo.agentMappingFor(mansiSession, users));
ok(verdict.ok, 'High2: provider-mapped-to-me call claimable');

// High 3: webhook race — a claim lands between webhook read and write;
// guarded PATCH must miss, re-read/re-merge, and the lock must survive.
const raceDb = makeDb();
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-race',
  direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00' },
  { sbImpl: raceDb.sbImpl, counts: {} });
ok(r.status === 200 && raceDb.store.crm_calls.length === 1,
  'High3 setup: incall stored');
let raceInjected = false;
const racingSb = async (path, options = {}) => {
  if (!raceInjected && (options.method === 'PATCH') &&
      path.startsWith('crm_calls?id=eq.')) {
    raceInjected = true;
    // Agent claims the call after the webhook read, before its write.
    const row = raceDb.store.crm_calls[0];
    row.agent = 'Gagan'; row.agent_locked = true;
    row.updated_at = new Date(Date.parse(row.updated_at) + 5000)
      .toISOString();
  }
  return raceDb.sbImpl(path, options);
};
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-race',
  direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00' },
  { sbImpl: racingSb, counts: {} });
ok(raceInjected && r.status === 200 &&
   raceDb.store.crm_calls.length === 1 &&
   raceDb.store.crm_calls[0].agent === 'Gagan' &&
   raceDb.store.crm_calls[0].agent_locked === true,
  'High3: claim during webhook survives guarded re-merge (no steal)');
// Terminal disposition race: stale ringing retry after disposition
// must not downgrade status/disposition/duration.
r = await mo.ingestMyOperatorCall({ event_type: 'disposition',
  call_id: 'c-race', direction: 'incoming', caller_number: '9812345678',
  agent_name: 'Gagan', duration: 60, disposition: 'Interested' },
  { sbImpl: raceDb.sbImpl, counts: {} });
ok(r.status === 200 && raceDb.store.crm_calls[0].status === 'answered' &&
   raceDb.store.crm_calls[0].disposition === 'Interested',
  'High3: disposition stored on same row');
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-race',
  direction: 'incoming', caller_number: '9812345678' },
  { sbImpl: raceDb.sbImpl, counts: {} });
ok(raceDb.store.crm_calls.length === 1 &&
   raceDb.store.crm_calls[0].status === 'answered' &&
   raceDb.store.crm_calls[0].disposition === 'Interested' &&
   raceDb.store.crm_calls[0].duration_seconds === 60 &&
   raceDb.store.crm_calls[0].agent === 'Gagan',
  'High3: stale incall retry cannot downgrade terminal state');
// Concurrent first insert: ignore-duplicates empty -> merge loop, one row.
const dupDb = makeDb();
let dupInjected = false;
const dupSb = async (path, options = {}) => {
  if (!dupInjected && options.method === 'POST' &&
      path.startsWith('crm_calls?on_conflict')) {
    dupInjected = true;
    const body = JSON.parse(options.body);
    dupDb.store.crm_calls.push({ id: 555, ...body,
      agent: 'Gagan', agent_locked: true });
  }
  return dupDb.sbImpl(path, options);
};
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-dup',
  direction: 'incoming', caller_number: '9812345678' },
  { sbImpl: dupSb, counts: {} });
ok(r.status === 200 && dupDb.store.crm_calls.length === 1 &&
   dupDb.store.crm_calls[0].agent === 'Gagan' &&
   dupDb.store.crm_calls[0].agent_locked === true,
  'High3: concurrent insert dedupes to one row, lock preserved');

// ---- Wiring: function cap, rewrite, SQL, UI strings -------------------------
const root = new URL('..', import.meta.url).pathname;
const apiFiles = readdirSync(root + 'api').filter(f =>
  f.endsWith('.js') && !f.startsWith('_'));
ok(apiFiles.length <= 12, 'Vercel function count <= 12 (' + apiFiles.length + ')');
const vercel = JSON.parse(readFileSync(root + 'vercel.json', 'utf8'));
ok(vercel.rewrites.some(x => x.source === '/api/myoperator-webhook' &&
   x.destination === '/api/webhook?source=myoperator'),
  'rewrite /api/myoperator-webhook -> existing webhook handler');
const webhookSrc = readFileSync(root + 'api/webhook.js', 'utf8');
ok(webhookSrc.includes("req.query.source==='myoperator'") &&
   webhookSrc.includes('handleMyOperatorWebhook'),
  'webhook.js dispatches MyOperator before Meta flow');
const dbSrc = readFileSync(root + 'api/db.js', 'utf8');
ok(dbSrc.includes('crm_calls') && dbSrc.includes('scopeCallsForSession') &&
   dbSrc.includes('claimCall') && dbSrc.includes('reassignCall'),
  'db.js agent-scoped calls read + claim/reassign wired');
const sql = readFileSync(root + 'sql/009_myoperator_calls.sql', 'utf8');
ok(/create table if not exists public\.crm_calls/.test(sql) &&
   /unique index if not exists crm_calls_provider_call_id_key/.test(sql) &&
   /enable row level security/.test(sql) &&
   /force row level security/.test(sql) &&
   /revoke all on public\.crm_calls from anon/.test(sql) &&
   /revoke all on public\.crm_calls from authenticated/.test(sql) &&
   /grant all on public\.crm_calls to service_role/.test(sql),
  'SQL 009 table + unique dedupe + RLS lock + service_role grant');
const html = readFileSync(root + 'index.html', 'utf8');
for (const s of ['Calls — MyOperator / Heyo', 'callKpis', 'callGraph',
  'callSearch', 'callDir', 'callStatus', 'callFrom', 'callTo',
  'Play recording', 'noopener,noreferrer',
  'MyOperator API sync is not configured on the server yet',
  'https://printwellco-crm.vercel.app/api/myoperator-webhook',
  'MYOPERATOR_WEBHOOK_SECRET', 'X-MyOperator-Secret',
  'Incall, After Call and Disposition',
  'CRM assignment priority weight (not MyOperator ringing order)',
  'routing source: MyOperator', 'Ringing priority:']) {
  ok(html.includes(s), 'UI contains: ' + s.slice(0, 60));
}
for (const s2 of ['primary — claimable pool', 'shared claimable pool',
  'CRM assignment priority weight (not MyOperator ringing order — set ringing priority in MyOperator hunt group; live CRM assignment also depends on department, load, daily cap)',
  'MyOperator hunt-group priority is the source of truth for actual ringing',
  'Do not copy this CRM weight list into MyOperator as the ringing order',
  'MyOperator extension', 'agmyopext', 'agmyopemail', 'agmyopname',
  'Object.assign({},parseRights(u.rights)',
  'myoperator:_myop']) {
  ok(html.includes(s2), 'fix-round UI contains: ' + s2.slice(0, 60));
}
ok(!html.includes('Set the same order in the MyOperator dashboard hunt group'),
  'routing copy no longer tells admin to copy weight order blindly');
const dbSrc2 = readFileSync(root + 'api/db.js', 'utf8');
ok(dbSrc2.includes('agent_locked=eq.false') &&
   dbSrc2.includes('claimCall(cur, session, mapping)'),
  'db.js pool fetch + claim scope mapping wired');
ok(!html.includes('9891773857') && !/696[0-9]{7}/.test(html),
  'no personal/shared number anywhere in UI');
const myopSrc = readFileSync(root + 'api/_myoperator.js', 'utf8');
ok(!myopSrc.includes('9891773857') && !/696[0-9]{7}/.test(myopSrc) &&
   !myopSrc.includes(SECRET),
  'no personal/shared number or secret literal in MyOperator code');

// ---- Fixes round 2 (findings 1-6, stricter pass) -----------------------
// Finding 5: missed unlocked predicted call is pool-visible + claimable
// by another agent (never stuck invisible); second claim then fails.
const missedPredicted = { id: 20, agent: 'Gagan', agent_locked: false,
  status: 'missed', agent_name: '', agent_email: '', agent_extension: '' };
ok(mo.callVisibleToAgent(missedPredicted,
  mo.agentMappingFor(mansiSession, users)),
  'R2 pool: missed unlocked predicted call visible to other agents');
verdict = mo.claimCall(missedPredicted, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(verdict.ok && verdict.row.agent_locked,
  'R2 pool: missed predicted call claimable, first claim locks');
verdict = mo.claimCall(verdict.row, { uid: 3, name: 'Gagan', role: 'Agent' },
  mo.agentMappingFor({ uid: 3, name: 'Gagan' }, users));
ok(!verdict.ok && (verdict.status === 403 || verdict.status === 409),
  'R2 pool: second claim on locked call fails');
// Provider-mapped with agent empty: visible/claimable ONLY by mapped
// agent (not pool), even when locked with CRM agent still unset.
const mappedLocked = { id: 21, agent: '', agent_locked: true,
  agent_name: '', agent_email: '', agent_extension: '101' };
ok(mo.callVisibleToAgent(mappedLocked,
  mo.agentMappingFor(mansiSession, users)) &&
  !mo.callVisibleToAgent(mappedLocked,
    mo.agentMappingFor({ uid: 3, name: 'Gagan' }, users)),
  'R2 scope: provider-mapped agent-empty call only for mapped agent');
verdict = mo.claimCall(mappedLocked, mansiSession,
  mo.agentMappingFor(mansiSession, users));
ok(verdict.ok && verdict.row.agent === 'Mansi',
  'R2 claim: mapped handler can claim locked agent-empty call');
// Mapping email different from login email + provider name = CRM name.
const altUsers = users.map(u => u.name === 'Mansi'
  ? { ...u, rights: { ...u.rights,
      myoperator: { extension: '101', email: 'mansi.myop@example.com',
        name: 'Mansi S' } } } : u);
const altMapping = mo.agentMappingFor(mansiSession, altUsers);
ok(mo.providerIdentityMatches({ agent_email: 'mansi.myop@example.com' },
    altMapping) &&
  mo.providerIdentityMatches({ agent_email: 'mansi@example.com' },
    altMapping) &&
  mo.providerIdentityMatches({ agent_name: 'Mansi' }, altMapping) &&
  mo.providerIdentityMatches({ agent_name: 'mansi s' }, altMapping),
  'R2 mapping: login email, mapped email, CRM name, mapped name all match');
// Mapping precedence: extension match beats another agent's name match.
ok(mo.mapProviderAgent({ agent_extension: '101', agent_name: 'Gagan' },
    users) === 'Mansi',
  'R2 mapping: extension match beats name match across agents');
// Terminal merge: stale missed retry cannot downgrade answered call or
// overwrite disposition / locked handler identity.
merged = mo.mergeCallUpdate(
  { agent: 'Gagan', agent_locked: true, status: 'answered',
    disposition: 'Order placed', duration_seconds: 90,
    agent_name: 'Gagan', agent_email: 'gagan@example.com',
    agent_extension: '102', provider_call_id: 'c-x' },
  { agent: 'Mansi', agent_locked: false, status: 'missed',
    disposition: 'Stale', duration_seconds: 0, agent_name: 'Mansi',
    agent_email: 'mansi@example.com', agent_extension: '101' });
ok(merged.status === 'answered' && merged.disposition === 'Order placed' &&
   merged.agent === 'Gagan' && merged.agent_locked &&
   merged.agent_name === 'Gagan' && merged.duration_seconds === 90,
  'R2 merge: stale missed retry cannot downgrade terminal/locked row');
// Webhook race where the claim does NOT bump updated_at: the
// agent/agent_locked/status guard must still catch it.
const race2Db = makeDb();
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-race2',
  direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00' },
  { sbImpl: race2Db.sbImpl, counts: {} });
let race2Injected = false;
const racing2Sb = async (path, options = {}) => {
  if (!race2Injected && options.method === 'PATCH' &&
      path.startsWith('crm_calls?id=eq.')) {
    race2Injected = true;
    const row = race2Db.store.crm_calls[0];
    row.agent = 'Gagan'; row.agent_locked = true; // updated_at untouched
  }
  return race2Db.sbImpl(path, options);
};
r = await mo.ingestMyOperatorCall({ event_type: 'incall', call_id: 'c-race2',
  direction: 'incoming', caller_number: '9812345678',
  start_time: '2027-01-02 15:00:00' },
  { sbImpl: racing2Sb, counts: {} });
ok(race2Injected && r.status === 200 &&
   race2Db.store.crm_calls.length === 1 &&
   race2Db.store.crm_calls[0].agent === 'Gagan' &&
   race2Db.store.crm_calls[0].agent_locked === true,
  'R2 race: claim without updated_at bump still survives webhook write');
// Finding 6: rights merge preservation + mapping sanitize (pure helpers
// used by api/db.js; UI saves merge the same way).
let rightsMerged = mo.mergeRightsPreserving(
  { add_lead: true, edit_notes: false,
    assign: { department: 'Hoodies', weight: 2, daily_cap: 5 },
    myoperator: { extension: '101', email: 'm@example.com', name: 'Mansi' } },
  { target: { amount: 250000, matured: 3 } });
ok(rightsMerged.add_lead === true && rightsMerged.edit_notes === false &&
   rightsMerged.assign.weight === 2 &&
   rightsMerged.myoperator.extension === '101' &&
   rightsMerged.target.amount === 250000,
  'R2 rights: target save preserves checkboxes, assign, myoperator');
rightsMerged = mo.mergeRightsPreserving(rightsMerged,
  { myoperator: { extension: '109' } });
ok(rightsMerged.myoperator.extension === '109' &&
   rightsMerged.myoperator.email === 'm@example.com' &&
   rightsMerged.myoperator.name === 'Mansi',
  'R2 rights: partial mapping update preserves other mapping fields');
rightsMerged = mo.mergeRightsPreserving(rightsMerged,
  JSON.stringify({ assign: { department: 'General', weight: 1,
    daily_cap: 0 } }));
ok(rightsMerged.myoperator.extension === '109' &&
   rightsMerged.target.amount === 250000,
  'R2 rights: assignment save (string form) preserves myoperator+target');
const sanitized = mo.sanitizeMyOperatorMapping({
  extension: 'x'.repeat(80), email: 'NOT-AN-EMAIL', name: 'y'.repeat(200),
  extra: 'drop me' });
ok(sanitized.extension.length === 40 && !('email' in sanitized) &&
   sanitized.name.length === 120 && !('extra' in sanitized),
  'R2 rights: mapping sanitize caps lengths, drops invalid email/keys');
ok(mo.sanitizeMyOperatorMapping({ email: ' Agent@Example.com ' }).email ===
   'agent@example.com',
  'R2 rights: mapping email normalized');
// Static: priority copy honest, misleading copy absent, agent box hidden,
// mapping inputs capped, server admin-only mapping edit.
for (const bad of ['order agents by department first and priority weight',
  'In the MyOperator hunt group, order agents',
  'Routing priority (weight order)',
  'Priority weight order by department']) {
  ok(!html.includes(bad), 'R2 copy absent: ' + bad.slice(0, 50));
}
ok(html.includes("el.parentElement.style.display=isAdmin?'':'none'") &&
   html.includes("box.style.display=isAdmin?'':'none'"),
  'R2 UI: routing-order + MyOperator admin boxes hidden for agents');
ok(html.includes('maxlength="40"') && html.includes('maxlength="200"') &&
   html.includes('maxlength="120"') &&
   html.includes('MyOperator mapping (set by admin)'),
  'R2 UI: mapping inputs length-capped, agent sees read-only mapping');
ok(dbSrc.includes('crm_users:     { adminOnlyWrite: true') &&
   dbSrc.includes('TABLES[table].adminOnlyWrite && !isAdmin') &&
   dbSrc.includes('mergeRightsPreserving(cur.rights, row.rights)') &&
   dbSrc.includes('sanitizeMyOperatorMapping(rights.myoperator)'),
  'R2 server: agent cannot edit own mapping; rights merge+sanitize wired');
ok(sql.includes('crm_calls_touch_updated_at') &&
   sql.includes('source of truth for ringing') &&
   !sql.includes('same\n--   priority order must be set'),
  'R2 SQL: updated_at touch trigger + hunt-group truth comment');
ok(!myopSrc.includes('admin must set the') &&
   myopSrc.includes('SOURCE OF TRUTH for who'),
  'R2 code comment: hunt group is ringing source of truth');

console.log('\nAll ' + n + ' MyOperator calls tests passed.');
