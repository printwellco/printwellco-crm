// Kiara coexistence (Embedded Signup) tests. Fully offline: fetch stubbed,
// dummy ids/numbers only. Run: node tests/coexistence.test.mjs
import crypto from 'node:crypto';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };
const ENV_KEYS = ['META_APP_ID', 'META_EMBEDDED_SIGNUP_CONFIG_ID',
  'META_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN',
  'WHATSAPP_ACCOUNT_IDS', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TOKEN',
  'WHATSAPP_SYSTEM_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
const clearEnv = () => ENV_KEYS.forEach(k => delete process.env[k]);
clearEnv();

const coex = await import('../api/_coexistence.js');

// 1) Fail-closed: no env -> config not ready, exchange 503 with env list
let cfg = coex.coexistenceConfig();
ok(cfg.json.ready === false && cfg.json.app_id === null &&
  cfg.json.missing_env.includes('META_EMBEDDED_SIGNUP_CONFIG_ID'),
  'config fail-closed without env, names missing vars');
let r = await coex.coexistenceExchange({ code: 'x' },
  { fetchImpl: async () => { throw new Error('must not be called'); } });
ok(r.status === 503 && r.json.ok === false && r.json.missing_env.length >= 3,
  'exchange 503 + missing_env list when unconfigured, no fake success');
r = await coex.coexistenceVerify({ fetchImpl: async () => { throw new Error('no'); } });
ok(r.status === 503 && r.json.missing_env.includes('WHATSAPP_ACCOUNT_IDS'),
  'verify 503 when account ids not configured');
ok(coex.COEXISTENCE_FIELDS.join(',') ===
  'messages,smb_message_echoes,smb_app_state_sync,history,account_update',
  'all five coexistence webhook fields');

// 2) Happy-path exchange: code -> token (never returned), discover phone,
//    subscribe 5 fields, request both syncs, masked status + env values
process.env.META_APP_ID = '111222333444555';
process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = '999888777666555';
process.env.META_APP_SECRET = 'test-app-secret';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify';
const seen = [];
const stub = async (url, init = {}) => {
  seen.push({ url: String(url), method: init.method || 'GET',
    body: init.body || '' });
  const reply = (body, status = 200) =>
    ({ ok: status < 300, status, json: async () => body });
  if (url.includes('/oauth/access_token'))
    return reply({ access_token: 'SECRET-TOKEN-VALUE', token_type: 'bearer' });
  if (url.includes('/phone_numbers'))
    return reply({ data: [{ id: '555000111222333',
      display_phone_number: '+91 11000 02892', is_on_biz_app: true,
      platform_type: 'CLOUD_API', verified_name: 'Print Well Co' }] });
  if (url.includes('/subscribed_apps') && init.method === 'POST')
    return reply({ success: true });
  if (url.includes('/subscribed_apps'))
    return reply({ data: [{ id: '111222333444555',
      subscribed_fields: [...coex.COEXISTENCE_FIELDS] }] });
  if (url.includes('/smb_app_data')) return reply({ success: true });
  return reply({ error: { code: 404 } }, 404);
};
r = await coex.coexistenceExchange(
  { code: 'auth-code-123', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
    waba_id: '444555666777888' }, { fetchImpl: stub });
ok(r.status === 200 && r.json.ok === true && r.json.is_on_biz_app === true,
  'exchange succeeds, coexistence confirmed');
ok(!JSON.stringify(r.json).includes('SECRET-TOKEN-VALUE') &&
  !JSON.stringify(r.json).includes('1100002892'),
  'token and full phone number never returned to browser');
ok(r.json.display_last4 === '2892' && r.json.waba_last4 === '7888' &&
  r.json.set_in_vercel.WHATSAPP_ACCOUNT_IDS === '444555666777888' &&
  r.json.set_in_vercel.WHATSAPP_PHONE_NUMBER_ID === '555000111222333',
  'masked tails + exact env values for Vercel');
const subPost = seen.find(c => c.url.includes('/subscribed_apps') &&
  c.method === 'POST');
ok(decodeURIComponent(subPost.body).includes(
  'messages,smb_message_echoes,smb_app_state_sync,history,account_update'),
  'subscribe POST carries all five fields');
ok(seen.filter(c => c.url.includes('/smb_app_data')).length === 2 &&
  r.json.syncs.smb_app_state_sync === 'requested' &&
  r.json.syncs.history === 'requested',
  'contact + history syncs requested inside the 24h window');

// 3) Cancelled / wrong event and bad code fail honestly
r = await coex.coexistenceExchange({ code: 'x', event: 'CANCEL' },
  { fetchImpl: stub });
ok(r.status === 400 && r.json.ok === false, 'CANCEL event rejected');
r = await coex.coexistenceExchange({ code: 'bad', waba_id: '444555666777888' },
  { fetchImpl: async () => ({ ok: false, status: 400,
      json: async () => ({ error: { code: 190 } }) }) });
ok(r.status === 502 && /190/.test(r.json.error),
  'rejected code -> 502 with Graph error, no fake success');

// 4) Verify: env token + ids, masked, is_on_biz_app gate
process.env.WHATSAPP_ACCOUNT_IDS = '444555666777888';
process.env.WHATSAPP_PHONE_NUMBER_ID = '555000111222333';
process.env.WHATSAPP_SYSTEM_TOKEN = 'test-system-token';
r = await coex.coexistenceVerify({ fetchImpl: async (url) => {
  const reply = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes('/subscribed_apps'))
    return reply({ data: [{ subscribed_fields: [...coex.COEXISTENCE_FIELDS] }] });
  return reply({ display_phone_number: '+91 11000 02892',
    is_on_biz_app: true, platform_type: 'CLOUD_API',
    verified_name: 'Print Well Co', quality_rating: 'GREEN' });
} });
ok(r.json.ok === true && r.json.display_last4 === '2892' &&
  !JSON.stringify(r.json).includes('test-system-token'),
  'verify ok, masked, token never returned');

// 5) Webhook: history/state-sync/account-update/echo never trigger Kiara
clearEnv();
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
process.env.SUPABASE_URL = 'https://db.example.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.WHATSAPP_TOKEN = 'test-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '555000111222333';
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: String(url), method: init.method || 'GET', body });
  const reply = (b, s = 200) => ({ ok: s < 300, status: s,
    json: async () => b, text: async () => JSON.stringify(b) });
  if (String(url).includes('graph.facebook.com'))
    return reply({ messages: [{ id: 'wamid.OUT' }] });
  if (String(url).includes('printwellco.in')) return reply({ products: [] });
  if (String(url).includes('crm_chats') && (init.method || 'GET') === 'GET')
    return reply([{ id: 9, phone: '+919999999999', agent: 'Jasmeet',
      status: 'Open' }]);
  if (String(url).includes('crm_users'))
    return reply([{ name: 'Jasmeet', role: 'Agent' }]);
  return reply([{ id: 77 }], 201);
};
const { default: webhookHandler } = await import('../api/webhook.js');
function webhookReq(payload) {
  const raw = Buffer.from(JSON.stringify(payload));
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-wa-secret')
    .update(raw).digest('hex');
  return { method: 'POST', query: {},
    headers: { 'x-hub-signature-256': sig },
    on(ev, cb) { if (ev === 'data') cb(raw); if (ev === 'end') cb(); } };
}
const mockRes = () => ({ statusCode: 0, body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } });
const graphSends = () => calls.filter(c =>
  c.url.includes('graph.facebook.com'));
const msgPosts = () => calls.filter(c => c.method === 'POST' &&
  c.url.includes('crm_messages'));

// history backfill: recorded deduped, no reply, no chat bump, no agent credit
calls.length = 0;
let res = mockRes();
await webhookHandler(webhookReq({ entry: [{ changes: [{ field: 'history',
  value: { history: [{ threads: [{ id: '919999999999', messages: [
    { from: '919999999999', id: 'wamid.H1', timestamp: '1798000000',
      type: 'text', text: { body: 'old customer msg' } },
    { from: '911100002892', to: '919999999999', id: 'wamid.H2',
      timestamp: '1798000060', type: 'text',
      text: { body: 'old app reply' } },
  ] }] }] } }] }] }), res);
ok(res.statusCode === 200 && graphSends().length === 0,
  'history sync: Kiara never replies to backfill');
ok(msgPosts().length === 2 &&
  msgPosts().every(c => c.url.includes('on_conflict=wa_message_id')),
  'history messages recorded with dedupe id');
ok(msgPosts()[1].body.sender === 'agent' && msgPosts()[1].body.agent === '',
  'history business message gets no agent credit (Mark Done safe)');
ok(!calls.some(c => c.method === 'PATCH' && c.url.includes('crm_chats')),
  'history does not bump chat last_message/updated_at');
ok(!calls.some(c => c.url.includes('crm_leads')),
  'history creates no lead');

// state sync + account update: log only, nothing recorded, no reply
for (const [field, value] of [
  ['smb_app_state_sync', { state_sync: [{ type: 'contact',
    contact: { full_name: 'Cust', phone_number: '919999999999',
      action: 'add' } }] }],
  ['account_update', { event: 'PARTNER_REMOVED' }],
]) {
  calls.length = 0; res = mockRes();
  await webhookHandler(webhookReq({ entry: [{ changes: [{ field, value }] }] }), res);
  ok(res.statusCode === 200 && graphSends().length === 0 &&
    msgPosts().length === 0, field + ': logged only, no reply/record');
}

// echo loop guard: app-sent reply recorded as agent, Kiara stays silent
calls.length = 0; res = mockRes();
await webhookHandler(webhookReq({ entry: [{ changes: [{
  field: 'smb_message_echoes', value: { message_echoes: [
    { from: '911100002892', to: '919999999999', id: 'wamid.E1',
      timestamp: '1798765200', type: 'text',
      text: { body: 'agent reply from app' } }] } }] }] }), res);
ok(res.statusCode === 200 && graphSends().length === 0 &&
  msgPosts().length === 1 && msgPosts()[0].body.sender === 'agent',
  'echo recorded as agent, Kiara does not reply to echoes (loop guard)');

// 6) UI + wiring guards (source-level)
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(html.includes('Connect Shared WhatsApp (Kiara Coexistence)') &&
  html.includes("featureType:'whatsapp_business_app_onboarding'") &&
  html.includes('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') &&
  html.includes('WA_EMBEDDED_SIGNUP'),
  'Settings coexistence UI + Embedded Signup launch present');
ok(/never use the standard "Add phone number" flow/i.test(html) &&
  /official number is not touched/i.test(html),
  'UI warns against standard add-number flow, official number untouched');
const sub = readFileSync(new URL('../api/subscribe.js', import.meta.url), 'utf8');
ok(sub.includes('coexistence_exchange') && sub.includes('COEXISTENCE_FIELDS'),
  'subscribe route dispatches coexistence actions (no new function)');
const { readdirSync } = await import('node:fs');
const fns = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
ok(fns.length <= 12, 'Vercel function count within 12 cap (' + fns.length + ')');

// 7) Reviewer fixes: wrong-number guard, honest ok, token-gate order
process.env.META_APP_ID = '111222333444555';
process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = '999888777666555';
process.env.META_APP_SECRET = 'test-app-secret';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token';
const stubWith = (phone, fields) => async (url, init = {}) => {
  const reply = (body, status = 200) =>
    ({ ok: status < 300, status, json: async () => body });
  if (url.includes('/oauth/access_token'))
    return reply({ access_token: 'SECRET-TOKEN-VALUE' });
  if (url.includes('/phone_numbers')) return reply({ data: [phone] });
  if (url.includes('/subscribed_apps') && init.method === 'POST')
    return reply({ success: true });
  if (url.includes('/subscribed_apps'))
    return reply({ data: [{ subscribed_fields: fields }] });
  if (url.includes('/smb_app_data')) return reply({ success: true });
  return reply({ error: { code: 404 } }, 404);
};
// Wrong number (not shared tail): 409, and subscribe/sync never called
{
  const calls2 = [];
  const base = stubWith({ id: '555000111222999',
    display_phone_number: '+91 90000 06460', is_on_biz_app: true },
    [...coex.COEXISTENCE_FIELDS]);
  r = await coex.coexistenceExchange(
    { code: 'c', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      waba_id: '444555666777888' },
    { fetchImpl: async (u, i) => { calls2.push(String(u)); return base(u, i); } });
  ok(r.status === 409 && r.json.ok === false &&
    !calls2.some(u => u.includes('subscribed_apps') || u.includes('smb_app_data')),
    'wrong number: 409 before any subscribe/sync (official/test protected)');
}
// Missing webhook field: ok=false but env values still returned
r = await coex.coexistenceExchange(
  { code: 'c', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
    waba_id: '444555666777888' },
  { fetchImpl: stubWith({ id: '555000111222333',
      display_phone_number: '+91 11000 02892', is_on_biz_app: true },
      ['messages']) });
ok(r.json.ok === false && r.json.missing_fields.length === 4 &&
  r.json.set_in_vercel.WHATSAPP_PHONE_NUMBER_ID === '555000111222333',
  'partial subscribe: honest ok=false, env values still shown');
// Not on biz app: ok=false, syncs not requested
{
  const calls3 = [];
  const base = stubWith({ id: '555000111222333',
    display_phone_number: '+91 11000 02892', is_on_biz_app: false },
    [...coex.COEXISTENCE_FIELDS]);
  r = await coex.coexistenceExchange(
    { code: 'c', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      waba_id: '444555666777888' },
    { fetchImpl: async (u, i) => { calls3.push(String(u)); return base(u, i); } });
  ok(r.json.ok === false &&
    !calls3.some(u => u.includes('smb_app_data')),
    'is_on_biz_app=false: ok=false and no sync request');
}
// Verify pointing at wrong number: ok=false with explicit note
process.env.WHATSAPP_ACCOUNT_IDS = '444555666777888';
process.env.WHATSAPP_PHONE_NUMBER_ID = '555000111222999';
process.env.WHATSAPP_SYSTEM_TOKEN = 'test-system-token';
r = await coex.coexistenceVerify({ fetchImpl: async (url) => {
  const reply = (b) => ({ ok: true, status: 200, json: async () => b });
  if (String(url).includes('/subscribed_apps'))
    return reply({ data: [{ subscribed_fields: [...coex.COEXISTENCE_FIELDS] }] });
  return reply({ display_phone_number: '+91 90000 06460',
    is_on_biz_app: true, platform_type: 'CLOUD_API' });
} });
ok(r.json.ok === false && /wrong number/.test(r.json.note),
  'verify: wrong configured number fails with explicit note');
// Subscribe route: coexistence dispatch before subscribe-token gate
ok(sub.indexOf("action.startsWith('coexistence_')") <
   sub.indexOf('whatsappSubscribeToken()'),
  'coexistence config/exchange not blocked by missing system token');
// Webhook: history never falls back to core insert; group threads skipped
{
  const wh = readFileSync(new URL('../api/webhook.js', import.meta.url), 'utf8');
  ok(wh.includes('(!ins||!ins.ok)&&!history') &&
    wh.includes("length>13)continue"),
    'history: no core-insert fallback, group thread ids skipped');
}
ok(html.includes('Linked devices / Business Platform'),
  'UI QR step includes Linked devices / platform prompt fallback');


clearEnv();
console.log('ALL ' + n + ' coexistence tests passed');
