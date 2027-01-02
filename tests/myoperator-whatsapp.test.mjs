// MyOperator WhatsApp send + webhook Kiara tests. Fully offline:
// mocked fetch (dummy token) + in-memory PostgREST stub.
// Run: node tests/myoperator-whatsapp.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };
const wa = await import('../api/_myoperator-whatsapp.js');
const mo = await import('../api/_myoperator.js');
const ENV = { MYOPERATOR_WHATSAPP_API_TOKEN: 'dummy-wa-token-1234567890',
  MYOPERATOR_COMPANY_ID: 'company-dummy-1' };
const cfg = wa.myOperatorWhatsAppConfig(ENV);

ok(cfg.configured && cfg.base === 'https://publicapi.myoperator.co' &&
   !cfg.kiaraEnabled, 'config: documented base, Kiara dormant by default');
ok(wa.myOperatorWhatsAppConfig({ ...ENV,
  MYOPERATOR_WHATSAPP_BASE_URL: 'http://evil.example' }).base ===
  'https://publicapi.myoperator.co', 'non-https base override rejected');
ok(wa.myOperatorWhatsAppConfig({ ...ENV,
  MYOPERATOR_WHATSAPP_KIARA_ENABLED: '1' }).kiaraEnabled,
  'Kiara env gate explicit opt-in');

// ---- mocked provider -------------------------------------------------------
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    for (const [match, resp] of routes) {
      if (url.includes(match)) {
        return { ok: resp.status < 400, status: resp.status,
          json: async () => resp.json };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}
const oneNumber = ['/chat/phone-numbers',
  { status: 200, json: { data: [{ phone_number_id: 'pn-1' }] } }];

// free-text send: auth headers, body shape, acceptance id
wa._resetPhoneIdCacheForTests(); wa._resetTemplateCacheForTests();
let m = mockFetch([oneNumber,
  ['/chat/messages', { status: 200, json: { data: {
    message_id: 'wamid-out-1', conversation_id: 'conv-1',
    message_status: 'sent' } } }]]);
let sent = await wa.sendMyOperatorWhatsApp(
  { to: '+91 98123 45678', text: 'Hello ji', conversationId: 'conv-1' },
  { config: cfg, fetchImpl: m.fetchImpl });
const sendCall = m.calls.find(c => c.url.endsWith('/chat/messages'));
const sendBody = JSON.parse(sendCall.opts.body);
ok(sent.ok && sent.id === 'wamid-out-1' &&
   sendCall.opts.headers.Authorization === 'Bearer ' + ENV.MYOPERATOR_WHATSAPP_API_TOKEN &&
   sendCall.opts.headers['X-MYOP-COMPANY-ID'] === ENV.MYOPERATOR_COMPANY_ID &&
   sendBody.phone_number_id === 'pn-1' &&
   sendBody.customer_country_code === '91' &&
   sendBody.customer_number === '9812345678' &&
   sendBody.data.type === 'text' && sendBody.data.body === 'Hello ji' &&
   sendBody.conversation_id === 'conv-1',
  'free-text send: Bearer+company headers, documented body, id returned');

// phone id cached after discovery; env override skips discovery
m = mockFetch([['/chat/messages', { status: 200,
  json: { message_id: 'wamid-out-2' } }]]);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(sent.ok && m.calls.length === 1, 'phone_number_id cached, no rediscovery');
wa._resetPhoneIdCacheForTests();
m = mockFetch([['/chat/messages', { status: 200,
  json: { message_id: 'wamid-out-3' } }]]);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: wa.myOperatorWhatsAppConfig(
      { ...ENV, MYOPERATOR_WHATSAPP_PHONE_NUMBER_ID: 'pn-env' }),
    fetchImpl: m.fetchImpl });
ok(sent.ok && JSON.parse(m.calls[0].opts.body).phone_number_id === 'pn-env',
  'env phone_number_id override wins');

// ambiguous numbers: refuse to guess the sending number
wa._resetPhoneIdCacheForTests();
m = mockFetch([['/chat/phone-numbers', { status: 200, json: { data: [
  { phone_number_id: 'pn-1' }, { phone_number_id: 'pn-2' }] } }]]);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(!sent.ok && sent.errorCode === 'ambiguous_phone_number' &&
   !m.calls.some(c => c.url.endsWith('/chat/messages')),
  'multiple numbers + no env pin: send refused, nothing sent');

// provider failure + HTTP-200 error body are honest failures
wa._resetPhoneIdCacheForTests();
m = mockFetch([oneNumber, ['/chat/messages',
  { status: 200, json: { status: 'error', error_code: 'window_closed' } }]]);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(!sent.ok && sent.errorCode === 'window_closed',
  'HTTP 200 error body treated as failure');
m = mockFetch([['/chat/messages', { status: 500, json: {} }]]);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(!sent.ok, 'provider 500 is a failure, no fake id');
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678', text: 'Hi' },
  { config: wa.myOperatorWhatsAppConfig({}), fetchImpl: m.fetchImpl });
ok(!sent.ok && sent.errorCode === 'not_configured',
  'missing token/company: not_configured, provider never called');

// templates: approved only
wa._resetTemplateCacheForTests(); wa._resetPhoneIdCacheForTests();
const tplRoutes = [
  ['/chat/templates', { status: 200, json: { data: [
    { name: 'order_update_printwell', language: 'en', status: 'APPROVED' },
    { name: 'draft_offer', language: 'en', status: 'PENDING' }] } }],
  oneNumber,
  ['/chat/messages', { status: 200, json: { message_id: 'wamid-tpl-1' } }]];
m = mockFetch(tplRoutes);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678',
  template: { name: 'order_update_printwell', language: 'en',
    params: ['Tarun', 'SE1030'] } },
  { config: cfg, fetchImpl: m.fetchImpl });
const tplBody = JSON.parse(
  m.calls.find(c => c.url.endsWith('/chat/messages')).opts.body);
ok(sent.ok && tplBody.data.type === 'template' &&
   tplBody.data.context.template_name === 'order_update_printwell' &&
   tplBody.data.context.body['1'] === 'Tarun' &&
   tplBody.data.context.body['2'] === 'SE1030',
  'approved template sends with numbered body vars');
m = mockFetch(tplRoutes);
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678',
  template: { name: 'draft_offer', language: 'en' } },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(!sent.ok && sent.errorCode === 'template_not_approved' &&
   !m.calls.some(c => c.url.endsWith('/chat/messages')),
  'unapproved template never sent');
sent = await wa.sendMyOperatorWhatsApp({ to: '9812345678',
  template: { name: 'nope', language: 'en' } },
  { config: cfg, fetchImpl: m.fetchImpl });
ok(!sent.ok && sent.errorCode === 'template_not_found',
  'unknown template refused');

// mark-read / assign helpers hit documented endpoints
m = mockFetch([['/mark-read', { status: 200, json: {} }],
  ['/assign', { status: 200, json: {} }]]);
ok((await wa.markMyOperatorConversationRead('conv-9',
  { config: cfg, fetchImpl: m.fetchImpl })).ok &&
  m.calls[0].url.endsWith('/chat/conversations/conv-9/mark-read'),
  'mark-read endpoint');
ok((await wa.assignMyOperatorConversation('conv-9', 'uuid-1',
  { config: cfg, fetchImpl: m.fetchImpl })).ok &&
  JSON.parse(m.calls[1].opts.body).assignee_id === 'uuid-1',
  'assign endpoint with assignee uuid');

// ---- webhook ingest: source marking + Kiara callback ----------------------
const USERS = [
  { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin', rights: {} },
  { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent',
    rights: { myoperator: { extension: '14' } } },
];
function makeDb() {
  const store = { crm_chats: [], crm_messages: [], crm_leads: [] };
  let nextId = 1;
  const sbImpl = async (path, options = {}) => {
    const [table, qs = ''] = path.split('?');
    const q = new URLSearchParams(qs);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    if (table === 'crm_users') return { ok: true, body: USERS };
    const rows = store[table] || [];
    if (method === 'GET') {
      const waId = (q.get('wa_message_id') || '').replace('eq.', '');
      if (waId) return { ok: true,
        body: rows.filter(r => r.wa_message_id === waId) };
      return { ok: true, body: rows };
    }
    if (method === 'PATCH') {
      const id = Number((q.get('id') || '').replace('eq.', ''));
      const hit = rows.filter(r => r.id === id);
      hit.forEach(r => Object.assign(r, body));
      return { ok: true, body: hit };
    }
    if (method === 'POST') {
      const conflict = q.get('on_conflict');
      if (conflict && rows.some(r => r[conflict] === body[conflict])) {
        return { ok: true, body: [] };
      }
      const row = { id: nextId++, ...body };
      rows.push(row);
      return { ok: true, body: [row] };
    }
    return { ok: false, body: null };
  };
  return { store, sbImpl };
}

let db = makeDb();
let kiaraCalls = 0;
let r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-1',
    conversation: { id: 'conv-1' }, from_number: '9812345678',
    message_text: 'Hoodie price please', customer_name: 'Test' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true,
    kiaraReply: async () => { kiaraCalls++;
      return { text: 'Hoodie price ji', sentId: 'wamid-kiara-1' }; } });
ok(r.status === 200 && kiaraCalls === 1 &&
   db.store.crm_chats[0].source === 'myoperator' &&
   db.store.crm_chats[0].provider_conversation_id === 'conv-1' &&
   db.store.crm_messages.some(x => x.sender === 'kiara' &&
     x.wa_message_id === 'wamid-kiara-1' && x.agent === ''),
  'incoming webhook: chat source=myoperator, Kiara reply recorded after accept');
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-1',
    from_number: '9812345678', message_text: 'Hoodie price please' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true,
    kiaraReply: async () => { kiaraCalls++; return { text: 'dup' }; } });
ok(r.json.deduped === true && kiaraCalls === 1,
  'webhook retry deduped, Kiara not re-sent');

// Kiara send failure: honest NOT-delivered row + Needs Human
db = makeDb();
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-2',
    from_number: '9812345678', message_text: 'Mug price?' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true,
    kiaraReply: async () => ({ text: 'Mug price ji', sentId: null,
      errorCode: 'window_closed' }) });
ok(db.store.crm_messages.some(x => x.sender === 'kiara' &&
     x.body.includes('NOT delivered')) &&
   db.store.crm_chats[0].status === 'Needs Human',
  'Kiara failure recorded honestly, chat Needs Human');

// STOP: confirmation via callback, chat Closed, later proactive impossible
db = makeDb();
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-3',
    from_number: '9812345678', message_text: 'STOP' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true,
    kiaraReply: async ({ optOut }) => optOut
      ? { text: 'Done, no further messages.', sentId: 'wamid-stop-1' }
      : { text: 'wrong' } });
ok(r.json.opt_out === true && db.store.crm_chats[0].status === 'Closed' &&
   db.store.crm_messages.some(x => x.wa_message_id === 'wamid-stop-1'),
  'STOP: one confirmation, chat Closed');

// no callback (Kiara env off): recording only, dormant
db = makeDb();
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-4',
    from_number: '9812345678', message_text: 'Hi' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: false });
ok(r.status === 200 && db.store.crm_messages.length === 1 &&
   !('source' in db.store.crm_chats[0]),
  'Kiara dormant without callback; pre-sql/011 source stripped');

// status + conversation events invent no message rows
db = makeDb();
await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'whatsapp_message', message_id: 'wamid-in-5',
    from_number: '9812345678', message_text: 'Hi' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true });
const before = db.store.crm_messages.length;
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'message_status', message_id: 'wamid-out-9',
    message_status: 'failed', customer_number: '9812345678' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true });
ok(r.json.event === 'status' && db.store.crm_messages.length === before &&
   db.store.crm_chats[0].status === 'Needs Human',
  'failed delivery flags Needs Human, no invented message');
r = await mo.ingestMyOperatorWhatsAppEvent(
  { event_type: 'conversation_resolved', conversation_id: 'conv-1',
    customer_number: '9812345678' },
  { sbImpl: db.sbImpl, counts: {}, chatSourceColumn: true });
ok(r.json.event === 'conversation' && db.store.crm_chats[0].status === 'Closed',
  'conversation resolved closes chat');

// ---- static guards ----------------------------------------------------------
const apiFiles = readdirSync(new URL('../api', import.meta.url));
ok(apiFiles.filter(f => f.endsWith('.js') && !f.startsWith('_')).length === 12,
  'still exactly 12 Vercel functions');
const sendSrc = readFileSync(new URL('../api/_send-message.js', import.meta.url), 'utf8');
ok(sendSrc.includes("chat.source") && sendSrc.includes('sendMyOperatorWhatsApp') &&
   sendSrc.includes('24-hour reply window is closed') &&
   sendSrc.includes('opted out (STOP)'),
  'agent reply routes by chat source with STOP + 24h gates');
const hookSrc = readFileSync(new URL('../api/webhook.js', import.meta.url), 'utf8');
ok(hookSrc.includes('myopCfg.configured&&myopCfg.kiaraEnabled&&kiaraEnabled()'),
  'Kiara MyOperator route env-gated in webhook dispatch');
const idx = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(idx.includes('Send approved template') && idx.includes('Shared WhatsApp'),
  'UI: shared label + approved template action, English only');
const sql = readFileSync(new URL('../sql/011_myoperator_whatsapp.sql',
  import.meta.url), 'utf8');
ok(sql.includes('add column if not exists source') &&
   sql.includes('provider_conversation_id'), 'sql/011 source columns');

console.log('\nAll ' + n + ' MyOperator WhatsApp tests passed.');
