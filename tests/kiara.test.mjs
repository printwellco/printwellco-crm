// Kiara quality + human-handoff + WhatsApp env-name acceptance tests.
// Fully offline: catalog is passed in, fetch is stubbed, dummy numbers only.
// Run: node tests/kiara.test.mjs
import crypto from 'node:crypto';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

const { replyFor, understand, detectHandoff, resetKiaraSessions, HANDOFF_STATUS, kiaraEnabled, handoffExpired } =
  await import('../api/webhook.js');
const { whatsappEnv } = await import('../api/_lib.js');

const products = [
  { title: 'Magnetic Name Badge', price: 90, url: 'https://example.invalid/badge' },
  { title: 'Custom Mug', price: 299, url: 'https://example.invalid/mug' },
  { title: 'Black T-Shirt', price: 499, url: 'https://example.invalid/tshirt' },
  { title: 'Fridge Magnet', price: 149, url: 'https://example.invalid/fridge' },
];
let seq = 0;
const fresh = () => '9190000000' + String(++seq).padStart(2, '0'); // dummy customer
const say = (text, from) => replyFor(text, products, 'Test Customer', from || fresh());

// 1) Magnetic badge is a name badge, never a fridge magnet; per-piece + total
let r = say('I need 10 magnetic name badges, price please');
ok(/magnetic name badge/i.test(r.text) && !/fridge/i.test(r.text),
  'magnetic badge answered as name badge, not fridge magnet');
ok(r.text.includes('₹90 per piece') && r.text.includes('10 piece approx ₹900'),
  'badge price is per-piece + total');
ok(r.handoff === null, 'normal badge enquiry does not hand off');
r = say('magnetic badge chahiye, fridge magnet nahi, 10 piece');
ok(/magnetic name badge/i.test(r.text) && !/fridge magnet ban/i.test(r.text),
  '"fridge magnet nahi" still routes to magnetic badge');
r = say('fridge magnet chahiye 2 piece');
ok(/fridge magnet/i.test(r.text) && r.text.includes('₹149 per piece'),
  'explicit fridge magnet still answered as fridge magnet');

// 2) Price clarity on other products; a money amount is not a quantity
r = say('mug price, 2 piece');
ok(r.text.includes('₹299 per piece') && r.text.includes('2 piece approx ₹598'),
  'mug price is per-piece + total');
r = say('₹500 wala mug chahiye, 2 piece');
ok(r.handoff === null, '₹500 in the message is money, not bulk quantity 500');

// 3) Bulk 30+: one acknowledgement, then Kiara silent; cold start honoured
const bulkFrom = fresh();
r = say('50 piece tshirt chahiye', bulkFrom);
ok(r.handoff === 'bulk' && r.text.length > 0, 'bulk 30+ hands off with one acknowledgement');
ok(!/pakka|ready ho jayega/i.test(r.text), 'bulk reply promises no rate/date');
r = say('rate batao', bulkFrom);
ok(r.text === '' && r.handoff === 'bulk', 'after bulk handoff Kiara stays silent');
resetKiaraSessions(); // simulate cold start / new instance
r = replyFor('rate batao', products, 'Test Customer', bulkFrom, { handoff: true });
ok(r.text === '', 'persisted Needs Human status keeps Kiara silent after cold start');
const mugFrom = fresh();
say('mug price, 2 piece', mugFrom);
r = say('50', mugFrom);
ok(r.handoff === 'bulk' && r.text.includes('₹299 per piece') && r.text.includes('50 piece approx ₹14950'),
  'bare-number bulk quantity gives per-piece + total, then hands off');

// 4) Discount: price clarity, team check, never a discount promise
const discFrom = fresh();
say('mug price, 2 piece', discFrom);
r = say('discount milega kya?', discFrom);
ok(r.handoff === 'discount' && r.text.includes('₹299 per piece'),
  'discount ask hands off with price clarity first');
ok(!/discount (milega|pakka|de dungi)/i.test(r.text) && /team/i.test(r.text),
  'discount reply makes no discount promise, team decides');
ok(say('aur kam karo', discFrom).text === '', 'after discount handoff Kiara stays silent');

// 5) Urgent: answered with price where known, no date promise, then handoff
const urgFrom = fresh();
r = say('kal chahiye urgent, black tshirt 5 piece price', urgFrom);
ok(r.handoff === 'urgent' && r.text.includes('₹499 per piece'),
  'urgent order answered with price, then hands off');
ok(!/kal (pakka|ready|mil jayega)/i.test(r.text) && /confirm/i.test(r.text),
  'urgent reply promises no date, team confirms first');
ok(say('kab milega?', urgFrom).text === '', 'after urgent handoff Kiara stays silent');
r = say('urgent hai, kal tak delivery ho jayegi kya?');
ok(r.handoff === 'urgent' && !/ho jayegi/i.test(r.text),
  'urgent delivery question hands off without a date promise');

// 6) Complaint, design, unknown: handoff + silence afterwards
for (const [text, reason] of [
  ['mera mug toota hua aaya, refund chahiye', 'complaint'],
  ['logo design bana do mere liye', 'design'],
  ['do you repair cars?', 'unknown'],
]) {
  const from = fresh();
  r = say(text, from);
  ok(r.handoff === reason && r.text.length > 0, reason + ' trigger hands off with acknowledgement');
  ok(say('hello?', from).text === '', 'after ' + reason + ' handoff Kiara stays silent');
}
ok(detectHandoff(understand('30 piece hoodie', {}), {}) === 'bulk',
  'detectHandoff: exactly 30 is bulk');
ok(detectHandoff(understand('29 piece hoodie', {}), {}) === null,
  'detectHandoff: 29 is not bulk');

// 7) Language: English, Hinglish, Hindi (Devanagari incl. Hindi digits)
r = say('Hello, I need 10 magnetic name badges');
ok(/can be made/i.test(r.text) && !/ban jayega/i.test(r.text), 'English customer gets English reply');
r = say('mujhe 10 magnetic badge chahiye, price batao');
ok(/ban jayega/i.test(r.text) && r.text.includes('₹900'), 'Hinglish customer gets Hinglish reply');
r = say('मुझे १० मैग्नेटिक बैज चाहिए, कीमत बताइए');
ok(/बन जाएगा/.test(r.text) && r.text.includes('10 piece approx ₹900'),
  'Hindi customer gets Hindi reply, Devanagari digits parsed as quantity');
ok(understand('मुझे बैज चाहिए', {}).lang === 'hi' &&
   understand('mujhe badge chahiye', {}).lang === 'hinglish' &&
   understand('I need a badge', {}).lang === 'en', 'language detection hi/hinglish/en');

// 8) Thanks only as a closing; acknowledgements are not "unknown"
r = say('thanks');
ok(/thank you/i.test(r.text) && r.handoff === null, 'plain thanks gets a closing reply');
r = say('thanks, mug price batao 2 piece');
ok(r.text.includes('₹299 per piece') && !/thank you so much/i.test(r.text),
  'thanks with a question gets the question answered, not a goodbye');
r = say('ok ji');
ok(r.handoff === null && r.text.length > 0, '"ok ji" is an acknowledgement, not unknown handoff');

// 9) Repeat message: no repeat reply
const repFrom = fresh();
const first = say('mug price, 2 piece', repFrom);
r = say('mug price, 2 piece', repFrom);
ok(first.text.length > 0 && r.text.length > 0 && r.text !== first.text,
  'repeated question never gets the same reply verbatim');
r = say('mug price, 2 piece', repFrom);
ok(r.text === '', 'third identical question gets silence, not spam');

// 10) Env names: either naming works, WHATSAPP_* wins for WhatsApp
delete process.env.WHATSAPP_PHONE_NUMBER_ID; delete process.env.PHONE_NUMBER_ID;
delete process.env.WHATSAPP_VERIFY_TOKEN; delete process.env.VERIFY_TOKEN;
delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_ACCESS_TOKEN;
delete process.env.WHATSAPP_APP_SECRET; delete process.env.META_APP_SECRET;
process.env.PHONE_NUMBER_ID = 'old-phone-id'; process.env.VERIFY_TOKEN = 'old-verify';
ok(whatsappEnv().phoneNumberId === 'old-phone-id' && whatsappEnv().verifyToken === 'old-verify',
  'old env names PHONE_NUMBER_ID/VERIFY_TOKEN still work');
process.env.WHATSAPP_PHONE_NUMBER_ID = 'new-phone-id';
process.env.WHATSAPP_VERIFY_TOKEN = 'new-verify';
process.env.WHATSAPP_TOKEN = 'test-token';
ok(whatsappEnv().phoneNumberId === 'new-phone-id' && whatsappEnv().verifyToken === 'new-verify',
  'WHATSAPP_PHONE_NUMBER_ID/WHATSAPP_VERIFY_TOKEN work and take precedence');

// 11) Handler integration (stubbed fetch): verify fallback, handoff persisted
// in crm_chats.status, silence on next message even after a cold start.
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-wa-phone-id';
delete process.env.PHONE_NUMBER_ID;
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify';
delete process.env.VERIFY_TOKEN;
process.env.WHATSAPP_APP_SECRET = 'test-wa-secret';
delete process.env.META_APP_SECRET;

const chatsDb = []; const sentWa = []; const recordedMsgs = [];
let nextChatId = 1;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url); const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  const json = (b, status = 200) => ({ ok: status < 300, status,
    text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('printwellco.in')) return json({ products: [
    { title: 'Magnetic Name Badge', handle: 'badge', variants: [{ price: '90' }] }] });
  if (u.includes('graph.facebook.com')) { sentWa.push({ url: u, body }); return json({ messages: [{ id: 'wamid.OUT' }] }); }
  if (u.includes('crm_chats') && method === 'GET') return json(chatsDb);
  if (u.includes('crm_chats') && method === 'POST') {
    const row = { id: nextChatId++, ...body }; chatsDb.push(row); return json([row], 201); }
  if (u.includes('crm_chats') && method === 'PATCH') {
    const id = Number(u.split('id=eq.')[1]); const row = chatsDb.find(c => c.id === id);
    if (row) Object.assign(row, body); return json(row ? [row] : []); }
  if (u.includes('crm_users')) return json([{ name: 'Agent A', role: 'Agent' }]);
  if (u.includes('crm_leads') && method === 'GET') return json([]);
  if (u.includes('crm_messages')) { recordedMsgs.push(body); return json([{ id: 1 }], 201); }
  return json([{ id: 1 }], 201);
};
const webhookHandler = (await import('../api/webhook.js')).default;
const leadgenHandler = (await import('../api/leadgen.js')).default;
const mockRes = () => ({ statusCode: 0, body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } });
let res = mockRes();
await webhookHandler({ method: 'GET', headers: {}, query: {
  'hub.mode': 'subscribe', 'hub.verify_token': 'test-verify', 'hub.challenge': 'CH1' } }, res);
ok(res.statusCode === 200 && res.body === 'CH1',
  'webhook verify works with WHATSAPP_VERIFY_TOKEN only');
res = mockRes();
await webhookHandler({ method: 'GET', headers: {}, query: {
  'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'CH1' } }, res);
ok(res.statusCode === 403, 'webhook verify rejects a wrong token');
res = mockRes();
await leadgenHandler({ method: 'GET', headers: {}, query: {
  'hub.verify_token': 'test-verify', 'hub.challenge': 'CH2' } }, res);
ok(res.statusCode === 200 && res.body === 'CH2',
  'leadgen verify falls back to WHATSAPP_VERIFY_TOKEN');

function webhookReq(from, text, id) {
  const payload = { entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ profile: { name: 'Test Customer' }, wa_id: from }],
    messages: [{ from, id, timestamp: '1798761600', type: 'text', text: { body: text } }],
  } }] }] };
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-wa-secret').update(raw).digest('hex');
  const listeners = {};
  return { method: 'POST', query: {}, headers: { 'x-hub-signature-256': sig },
    on(ev, fn) { listeners[ev] = fn; if (ev === 'end') { listeners.data(Buffer.from(raw)); fn(); } } };
}
resetKiaraSessions();
res = mockRes();
await webhookHandler(webhookReq('919000000099', '50 piece tshirt chahiye', 'wamid.IN1'), res);
ok(res.statusCode === 200 && sentWa.length === 1, 'bulk message gets exactly one Kiara acknowledgement');
ok(sentWa[0].url.includes('/test-wa-phone-id/messages'),
  'send uses WHATSAPP_PHONE_NUMBER_ID when PHONE_NUMBER_ID is unset');
const bulkChat = chatsDb.find(c => c.phone === '+919000000099');
ok(bulkChat && bulkChat.status === HANDOFF_STATUS && bulkChat.agent === 'Agent A',
  'handoff persisted as crm_chats.status=Needs Human with assigned agent');
resetKiaraSessions(); // cold start: only the DB status can stop Kiara now
res = mockRes();
await webhookHandler(webhookReq('919000000099', 'rate batao', 'wamid.IN2'), res);
ok(sentWa.length === 1, 'no Kiara auto-reply after persisted handoff (cold start)');
ok(bulkChat.status === HANDOFF_STATUS, 'handoff status not flipped back to Open by inbound');
ok(recordedMsgs.some(m => m.sender === 'customer' && m.body === 'rate batao'),
  'customer message during handoff still recorded for the agent');
res = mockRes();
await webhookHandler(webhookReq('919000000098', '10 magnetic badge price', 'wamid.IN3'), res);
ok(sentWa.length === 2 && /magnetic name badge/i.test(sentWa[1].body.text.body),
  'normal customer still gets a Kiara reply');
ok(chatsDb.find(c => c.phone === '+919000000098').status === 'Open',
  'normal chat stays Open');

// 12) Reminders use the same env fallbacks (no live send: fetch stubbed)
process.env.CRON_SECRET = 'test-cron-secret-123456';
const reminderSent = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const json = b => ({ ok: true, status: 200, json: async () => b });
  if (u.includes('crm_users')) return json([{ id: 2, name: 'Agent A', role: 'Agent', phone: '9000000002' }]);
  if (u.includes('crm_followups') && (!opts.method || opts.method === 'GET'))
    return json([{ id: 11, name: 'Due', agent: 'Agent A', note: 'call',
      // Fixed daytime (12:00 IST): quiet hours gate reminders at night.
      time: new Date(Date.parse('2027-01-02T06:30:00Z') + 3 * 60000).toISOString(), done: false }]);
  if (u.includes('graph.facebook.com')) { reminderSent.push(u); return json({ messages: [{ id: 'wamid.R' }] }); }
  return json([]);
};
const remindersHandler = (await import('../api/reminders.js')).default;
res = mockRes();
await remindersHandler({ headers: { 'x-cron-secret': 'test-cron-secret-123456' }, query: {} }, res, Date.parse('2027-01-02T06:30:00Z'));
ok(res.statusCode === 200 &&
   reminderSent.filter(u => u.includes('/test-wa-phone-id/messages')).length === 1 &&
   res.body.kiara && res.body.kiara.enabled === true && res.body.kiara.token_valid === true,
  'reminders send via WHATSAPP_PHONE_NUMBER_ID fallback');

// 13) CRM inbox shows handoff + agent (English UI, amber badge)
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(html.includes("c.status==='Needs Human'") && html.includes('⚠ Needs Human') &&
   html.includes('#fef3c7'),
  'chat list/header show an amber Needs Human badge');
ok(html.includes("esc(c.agent||'Unassigned')") && html.includes("esc(c.status||'Open')"),
  'chat view shows agent and status');

// 14) 24h fail-safe: default ON, kill switch only, resume clears warm
// session, emoji/topic follow-ups never park the chat in Needs Human.
delete process.env.KIARA_ENABLED;
ok(kiaraEnabled() === true, 'Kiara default ON when KIARA_ENABLED unset');
process.env.KIARA_ENABLED = 'yes-please';
ok(kiaraEnabled() === true, 'Kiara stays ON for a typo env value (fail-safe)');
process.env.KIARA_ENABLED = 'false';
ok(kiaraEnabled() === false, 'explicit KIARA_ENABLED=false is the only off switch');
delete process.env.KIARA_ENABLED;
ok(handoffExpired(new Date(Date.now() - 7 * 3600000).toISOString()) === true,
  'handoff older than resume window (default 6h) is expired');
ok(handoffExpired(new Date(Date.now() - 3600000).toISOString()) === false,
  'recent handoff is not expired');
ok(handoffExpired(null) === false && handoffExpired('junk') === false,
  'missing/junk handoff timestamp never auto-resumes');
const resumeFrom = fresh();
r = say('50 piece tshirt chahiye', resumeFrom);
ok(r.handoff === 'bulk', 'resume test: bulk hands off first');
// Warm instance, admin pressed Resume (DB Open -> handoff:false):
r = replyFor('mug price 2 piece', products, 'Test Customer', resumeFrom, { handoff: false });
ok(r.text.length > 0 && r.handoff === null,
  'admin Resume clears in-memory handoff on a warm instance (Kiara answers again)');
r = say('👍');
ok(r.handoff === null && r.text.length > 0, 'emoji-only message is an ack, not unknown handoff');
const topicFrom = fresh();
say('hoodie chahiye', topicFrom);
r = say('wo wala design', topicFrom);
ok(r.handoff === null && r.text.length > 0,
  'short follow-up inside a known topic does not hand off + silence Kiara');

// 15) Handler: batched multi-customer webhook replies to EACH sender;
// voice note does not park the chat; failed send is recorded NOT delivered.
process.env.WHATSAPP_TOKEN = 'test-wa-token';
const sent2 = []; const chats2 = []; const msgs2 = []; let chatSeq = 100;
let graphFails = false;
r = say('STOP');
ok(r.handoff === 'optout' && /not receive further/i.test(r.text),
  'STOP opt-out confirmed once and parked for a human, no more auto-replies');
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url); const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  const json = (b, status = 200) => ({ ok: status < 300, status,
    text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('printwellco.in')) return json({ products: [
    { title: 'Custom Mug', handle: 'mug', variants: [{ price: '299' }] }] });
  if (u.includes('graph.facebook.com')) {
    if (graphFails) return json({ error: { code: 190, message: 'expired' } }, 401);
    sent2.push(body); return json({ messages: [{ id: 'wamid.OUT2' }] });
  }
  if (u.includes('crm_chats') && method === 'GET') return json(chats2);
  if (u.includes('crm_chats') && method === 'POST') {
    const row = { id: ++chatSeq, ...body }; chats2.push(row); return json([row], 201); }
  if (u.includes('crm_chats') && method === 'PATCH') {
    const id = Number(u.split('id=eq.')[1]); const row = chats2.find(c => c.id === id);
    if (row) Object.assign(row, body); return json(row ? [row] : []); }
  if (u.includes('crm_users')) return json([{ name: 'Agent A', role: 'Agent' }]);
  if (u.includes('crm_leads') && method === 'GET') return json([]);
  if (u.includes('crm_messages')) { if (method === 'POST') msgs2.push(body); return json([{ id: 1 }], 201); }
  return json([{ id: 1 }], 201);
};
function batchReq(messages) {
  const payload = { entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ profile: { name: 'Test Customer' } }], messages } }] }] };
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-wa-secret').update(raw).digest('hex');
  const listeners = {};
  return { method: 'POST', query: {}, headers: { 'x-hub-signature-256': sig },
    on(ev, fn) { listeners[ev] = fn; if (ev === 'end') { listeners.data(Buffer.from(raw)); fn(); } } };
}
resetKiaraSessions();
res = mockRes();
await webhookHandler(batchReq([
  { from: '919000000201', id: 'wamid.B1', timestamp: '1798761600', type: 'text', text: { body: 'mug price 2 piece' } },
  { from: '919000000202', id: 'wamid.B2', timestamp: '1798761600', type: 'text', text: { body: 'mug price 2 piece' } },
]), res);
ok(sent2.length === 2, 'batched webhook: Kiara replies to BOTH customers, not just the first');
res = mockRes();
await webhookHandler(batchReq([
  { from: '919000000203', id: 'wamid.B3', timestamp: '1798761600', type: 'audio', audio: { id: 'x' } },
]), res);
ok(sent2.length === 3 &&
   chats2.find(c => c.phone === '+919000000203').status !== HANDOFF_STATUS,
  'voice note gets a reply and does NOT park the chat in Needs Human');
graphFails = true;
res = mockRes();
await webhookHandler(batchReq([
  { from: '919000000204', id: 'wamid.B4', timestamp: '1798761600', type: 'text', text: { body: 'mug price 2 piece' } },
]), res);
ok(msgs2.some(m => m.sender === 'kiara' && /NOT delivered/.test(m.body) && /190/.test(m.body)),
  'expired-token send failure is recorded as NOT delivered with Graph code');
ok(chats2.find(c => c.phone === '+919000000204').status === HANDOFF_STATUS,
  'failed Kiara send flags the chat Needs Human for an agent');
graphFails = false;

console.log('ALL KIARA TESTS PASSED (' + n + ' checks)');
// Kiara rename guards
ok(/Kiara/.test(say('who are you').text),'greeting introduces Kiara');
ok(!/Priya|प्रिया/.test(say('hi').text),'greeting never contains old name');
ok(/sticker|Got it|Mil gaya/.test(say('sticker bheja hai').text)&&!say('sticker bheja hai').handoff,'sticker ack, no handoff trap');
