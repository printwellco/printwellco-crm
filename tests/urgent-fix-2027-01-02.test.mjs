// Urgent fix 2027-01-02 regression tests (Tarun 04:08 IST report):
// 1) Agent dashboard leads repeating -> dedupe exact duplicates in
//    adCompute/adHistory + one pending follow-up per customer, and
//    importMetaLead refuses the same submission via CSV + Graph.
// 2) Mansi clicks her leads, none appear -> agents were forced to the
//    New Leads panel, which excludes source='Meta'. metaSub2('all')
//    for an Agent must open All Leads.
// 3) Kiara silent / website 'Hi' not in inbox -> webhook records
//    inbound even on phone_number_id mismatch (flagged Needs Human,
//    no reply from the wrong number), replies normally on match, and
//    signed-in admin health diagnoses subscription/callback exactly.
// Fully offline: fetch stubbed, dummy numbers only.
import crypto from 'node:crypto';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log('PASS', n, m); };

// ---------- 1) Pure dedupe (agent dashboard) ----------
const start = html.indexOf('/*agent-dash-pure-start*/');
const end = html.indexOf('/*agent-dash-pure-end*/');
const pure = html.slice(start, end);
const { adDedupeLeads, adCompute, adHistory } = new Function(
  pure + ';return {adDedupeLeads, adCompute, adHistory};')();

const dupLeads = [
  { id: 1, name: 'Cust A', phone: '+919000000001', agent: 'Mansi', status: 'New',
    source: 'Meta', form: 'f1', lead_date: '2027-01-01', requirement: 'Hoodies: 10', source_lead_id: '111' },
  // Same submission via CSV import: different source_lead_id, same
  // phone/date/name, requirement formatting differs only.
  { id: 2, name: 'Cust A', phone: '9000000001', agent: 'Mansi', status: 'New',
    source: 'Meta', form: 'f1', lead_date: '2027-01-01', requirement: 'hoodies 10', source_lead_id: '222' },
  // Same row merged twice by the refresh chain.
  { id: 1, name: 'Cust A', phone: '+919000000001', agent: 'Mansi', status: 'New',
    source: 'Meta', lead_date: '2027-01-01', requirement: 'Hoodies: 10', source_lead_id: '111' },
  // Genuine repeat enquiry another day: must stay.
  { id: 3, name: 'Cust A', phone: '+919000000001', agent: 'Mansi', status: 'New',
    source: 'WhatsApp', lead_date: '2027-01-02', requirement: 'Mugs 5' },
  // Same day, different requirement: must stay.
  { id: 4, name: 'Cust A', phone: '+919000000001', agent: 'Mansi', status: 'New',
    source: 'Manual', lead_date: '2027-01-01', requirement: 'T-shirts 20' },
];
const deduped = adDedupeLeads(dupLeads);
ok(deduped.length === 3, 'duplicate leads collapse (sid/id/CSV-vs-Graph), genuine repeats stay');

const now = Date.parse('2027-01-02T10:00:00+05:30');
const dash = adCompute(dupLeads, [
  { id: 11, name: 'Cust A (+919000000001)', phone: '+919000000001', agent: 'Mansi',
    time: '2027-01-02T09:00:00+05:30', note: 'New Meta lead', done: false },
  { id: 12, name: 'Cust A', phone: '09000000001', agent: 'Mansi',
    time: '2027-01-02T11:00:00+05:30', note: 'Manual reminder', done: false },
], [{ name: 'Mansi', role: 'Agent' }], 'Agent', 'Mansi', now);
ok(dash.totals.total === 3, 'agent dashboard total counts deduped leads');
ok(dash.pending.length === 1 && dash.rows[0].followups === 1,
  'one pending follow-up row per customer on the dashboard work list');
ok(dash.pending[0].overdue === true, 'earliest (overdue) follow-up is the one kept');

const hist = adHistory(dupLeads, [], [
  { id: 21, name: 'Cust A', phone: '+919000000001', agent: 'Mansi', status: 'Open', day: '2027-01-02' },
  { id: 22, name: 'Cust A', phone: '9000000001', agent: 'Mansi', status: 'Open', day: '2027-01-02' },
], 'Mansi', '', '', now, {});
ok(hist.leads.length === 3 && hist.chatCount === 1,
  'agent history dedupes leads and duplicate chat rows');

// ---------- 2) Mansi click: agent All Leads panel ----------
ok(!html.includes("['leads','campaigns','all','old'].indexOf(which)>=0)which='new'"),
  'agent no longer forced from All/Meta/Old leads to New Leads');
ok(html.includes("if(which==='campaigns')which='all'"),
  'only Campaigns (admin-only) redirects for agents');
const metaSub2Src = html.slice(html.indexOf('function metaSub2(which){'),
  html.indexOf('metaSub=metaSub2;'));
{
  const panels = {};
  const rendered = [];
  const sandbox = {
    localStorage: { getItem: (k) => (k === 'pwc_role' ? 'Agent' : '') },
    document: { getElementById: (id) => (panels[id] ||= { style: {} }) },
    renderAllLeads: () => rendered.push('all'),
    renderNewLeads: () => rendered.push('new'),
  };
  vm.createContext(sandbox);
  vm.runInContext(metaSub2Src + ';metaSub2("all");', sandbox);
  ok(panels.metaAllPanel.style.display === '' && rendered.includes('all'),
    "Mansi (Agent) clicking All Leads opens All Leads, Meta leads included");
  ok(panels.subAll.style.display === '' && panels.subCampaigns.style.display === 'none',
    'agent sees Leads/All buttons, Campaigns stays hidden');
}

// ---------- Shared fetch stub for API tests ----------
const realFetch = globalThis.fetch;
function jsonRes(body, status = 200) {
  return { ok: status < 400, status, json: async () => body,
    text: async () => JSON.stringify(body) };
}
process.env.SUPABASE_URL = 'https://db.example.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
process.env.META_APP_SECRET = 'test-app-secret';
process.env.META_APP_ID = '1191997236955467';
process.env.WHATSAPP_TOKEN = 'test-wa-token';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1524099714124551';
process.env.WHATSAPP_ACCOUNT_IDS = '1815943886129889';

// ---------- 1b) importMetaLead CSV-vs-Graph duplicate ----------
{
  const posts = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('crm_leads?select=id,phone,form,lead_date,source')) {
      return jsonRes([{ id: 9, phone: '+919000000001', form: 'f1',
        lead_date: '2027-01-01', source: 'Meta' }]);
    }
    if ((opts.method || 'GET') === 'POST') posts.push(u);
    return jsonRes([]);
  };
  const { importMetaLead } = await import('../api/_lead.js');
  const r = await importMetaLead({ id: '999888777', form_id: 'f1',
    created_time: '2027-01-01T10:00:00+0000', platform: 'facebook',
    campaign_name: 'Hoodies', field_data: [
      { name: 'full_name', values: ['Cust A'] },
      { name: 'phone_number', values: ['+919000000001'] }] });
  ok(r.duplicate === true && r.inserted === false && posts.length === 0,
    'same Meta submission via second route imports nothing, no duplicate follow-up');
}

// ---------- 3) Webhook inbound: mismatch recorded, match replies ----------
const webhook = (await import('../api/webhook.js')).default;
const { resetKiaraSessions } = await import('../api/webhook.js');
async function runWebhook(metaPhoneId) {
  resetKiaraSessions();
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET',
      body: opts.body ? JSON.parse(opts.body) : null });
    if (u.includes('printwellco.in/products.json')) return jsonRes({ products: [] });
    if (u.includes('graph.facebook.com')) return jsonRes({ messages: [{ id: 'wamid.out1' }] });
    if (u.includes('crm_users')) return jsonRes([{ name: 'Mansi', role: 'Agent', rights: '{}' }]);
    if ((opts.method || 'GET') === 'GET') return jsonRes([]);
    return jsonRes([{ id: 1 }]);
  };
  const payload = JSON.stringify({ object: 'whatsapp_business_account',
    entry: [{ id: '1815943886129889', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: metaPhoneId },
      contacts: [{ wa_id: '919000000001', profile: { name: 'Cust A' } }],
      messages: [{ from: '919000000001', id: 'wamid.in1',
        timestamp: '1767225600', type: 'text', text: { body: 'Hi' } }],
    } }] }] });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-app-secret')
    .update(payload).digest('hex');
  const req = { method: 'POST', query: {},
    headers: { 'x-hub-signature-256': sig },
    on(ev, cb) { if (ev === 'data') cb(Buffer.from(payload)); if (ev === 'end') cb(); } };
  let status = 0;
  const res = { status(c) { status = c; return this; },
    json() { return this; }, send() { return this; } };
  await webhook(req, res);
  return { status, calls };
}
{
  const { status, calls } = await runWebhook('9999999999999999');
  const msgInsert = calls.find(c => c.url.includes('crm_messages') && c.method === 'POST');
  const chatInsert = calls.find(c => c.url.includes('crm_chats') && c.method === 'POST');
  ok(status === 200 && msgInsert && msgInsert.body.sender === 'customer',
    'phone_number_id mismatch: inbound Hi still recorded in CRM inbox');
  ok(chatInsert && chatInsert.body.status === 'Needs Human',
    'mismatch chat flagged Needs Human for the agent');
  ok(!calls.some(c => c.url.includes('graph.facebook.com')),
    'mismatch: Kiara does not reply from the wrong number');
}
{
  const { status, calls } = await runWebhook('1524099714124551');
  ok(status === 200 && calls.some(c => c.url.includes('graph.facebook.com') &&
      c.url.includes('/messages')),
    'matching phone_number_id: Kiara replies to customer-initiated Hi (quiet hours allow replies)');
  ok(calls.some(c => c.url.includes('crm_messages') && c.method === 'POST' &&
      c.body.sender === 'kiara'),
    'matching number: Kiara reply recorded in inbox');
}

// ---------- 3b) Admin health diagnosis ----------
{
  const { issueSession } = await import('../api/_lib.js');
  let cookie = '';
  issueSession({ setHeader: (k, v) => { cookie = v.split(';')[0]; } },
    { id: 1, email: 'admin@example.invalid', name: 'Admin', role: 'Admin' });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/1524099714124551?fields=')) return jsonRes({
      quality_rating: 'GREEN', verified_name: 'Print Well Co',
      display_phone_number: '+1 555-675-8072' });
    if (u.includes('/1815943886129889/subscribed_apps')) return jsonRes({
      data: [{ id: '1191997236955467', subscribed_fields: ['smb_message_echoes'] }] });
    if (u.includes('/1191997236955467/subscriptions')) return jsonRes({
      data: [{ object: 'whatsapp_business_account', active: true,
        callback_url: 'https://printwellco-crm.vercel.app/webhook',
        fields: [{ name: 'messages' }] }] });
    return jsonRes([]);
  };
  const health = (await import('../api/health.js')).default;
  let body = null;
  await health({ query: { whatsapp: '1' }, headers: { cookie } },
    { status() { return this; }, json(b) { body = b; return this; } });
  const w = body.whatsapp;
  ok(w.display_last4 === '8072' && !JSON.stringify(w).includes('5556758072') &&
     !JSON.stringify(w).includes('test-wa-token'),
    'health shows sending number last-4 only, never full number/token');
  ok(w.subscription.ok === false &&
     w.subscription.missing_fields.includes('messages'),
    'health pinpoints missing WABA messages field');
  ok(w.app_webhook.callback_is_crm_webhook === true &&
     w.app_webhook.messages_field === true,
    'health verifies app callback URL + messages field');
  ok(w.kiara_24h === false &&
     w.diagnosis.some(d => d.includes('missing webhook field')),
    'kiara_24h honestly false with exact fix in diagnosis');
  // Agent session never receives admin diagnosis.
  let agentCookie = '';
  issueSession({ setHeader: (k, v) => { agentCookie = v.split(';')[0]; } },
    { id: 2, email: 'mansi@example.invalid', name: 'Mansi', role: 'Agent' });
  let agentBody = null;
  await health({ query: { whatsapp: '1' }, headers: { cookie: agentCookie } },
    { status() { return this; }, json(b) { agentBody = b; return this; } });
  ok(!('diagnosis' in agentBody.whatsapp) && !('display_last4' in agentBody.whatsapp),
    'agent health response carries no admin diagnosis/number detail');
}


// ---------- Reviewer hardening regressions ----------
{
  // Empty-requirement copy must not swallow a later distinct lead.
  const chain = adDedupeLeads([
    { id: 31, name: 'Cust B', phone: '+919000000002', agent: 'Mansi', status: 'In Conversation',
      lead_date: '2027-01-01', requirement: 'Hoodies 10' },
    { id: 32, name: 'Cust B', phone: '+919000000002', agent: 'Mansi', status: 'Delivered',
      lead_date: '2027-01-01', requirement: '' },
    { id: 33, name: 'Cust B', phone: '+919000000002', agent: 'Mansi', status: 'New',
      lead_date: '2027-01-01', requirement: 'Mugs 50' },
    { id: 34, name: 'Cust B', phone: '+919000000002', agent: 'Mansi', status: 'New',
      lead_date: '2027-01-01', requirement: 'mugs-50' },
  ]);
  ok(chain.length === 2, 'reviewer: empty-req copy collapses, distinct same-day requirement stays (and its copy collapses)');
  // Cross-agent duplicate must not swallow Mansi's own copy.
  const cross = [
    { id: 41, name: 'Cust C', phone: '+919000000003', agent: 'Gagan', status: 'Delivered',
      lead_date: '2027-01-01', requirement: 'Hoodies 10', source_lead_id: '777' },
    { id: 42, name: 'Cust C', phone: '+919000000003', agent: 'Mansi', status: 'New',
      lead_date: '2027-01-01', requirement: 'Hoodies 10', source_lead_id: '777' },
  ];
  const mDash = adCompute(cross, [], [{ name: 'Mansi', role: 'Agent' }], 'Agent', 'Mansi', now);
  ok(mDash.totals.total === 1, 'reviewer: agent scope before dedupe, Mansi copy not swallowed by Gagan copy');
  const mHist = adHistory(cross, [], [
    { id: 51, name: 'Cust C', phone: '+919000000003', agent: 'Gagan', day: '2027-01-02' },
    { id: 52, name: 'Cust C', phone: '9000000003', agent: 'Mansi', day: '2027-01-02' },
  ], 'Mansi', '', '', now, {});
  ok(mHist.leads.length === 1 && mHist.chatCount === 1,
    'reviewer: history scope before dedupe for leads and chats');
}
{
  // Same phone/form/day, different answers = genuine second submission.
  const posts = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('crm_leads?select=id,phone,form,lead_date,source')) {
      return jsonRes([{ id: 9, phone: '+919000000001', form: 'f1',
        lead_date: '2027-01-01', source: 'Meta', requirement: 'staff count: 5' }]);
    }
    if ((opts.method || 'GET') === 'POST') { posts.push(u); return jsonRes([{ id: 10 }]); }
    return jsonRes([]);
  };
  const { importMetaLead } = await import('../api/_lead.js');
  const r = await importMetaLead({ id: '999888778', form_id: 'f1',
    created_time: '2027-01-01T12:00:00+0000', platform: 'facebook',
    campaign_name: 'Hoodies', field_data: [
      { name: 'full_name', values: ['Cust A'] },
      { name: 'phone_number', values: ['+919000000001'] },
      { name: 'staff_count', values: ['50'] }] });
  ok(r.inserted === true && posts.length >= 1,
    'reviewer: same-day second submission with different answers still imports');
}
{
  // Health: union across accounts must not mask a missing field;
  // callback on another host is not the CRM webhook; unauth = 401.
  const { issueSession } = await import('../api/_lib.js');
  let cookie = '';
  issueSession({ setHeader: (k, v) => { cookie = v.split(';')[0]; } },
    { id: 1, email: 'admin@example.invalid', name: 'Admin', role: 'Admin' });
  process.env.WHATSAPP_ACCOUNT_IDS = '1815943886129889,2222222222222222';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/1524099714124551?fields=')) return jsonRes({
      quality_rating: 'GREEN', verified_name: 'Print Well Co',
      display_phone_number: '+1 555-675-8072' });
    if (u.includes('/1815943886129889/subscribed_apps')) return jsonRes({
      data: [{ id: '1191997236955467',
        subscribed_fields: ['messages', 'smb_message_echoes'] }] });
    if (u.includes('/2222222222222222/subscribed_apps')) return jsonRes({
      data: [{ id: '1191997236955467', subscribed_fields: ['smb_message_echoes'] }] });
    if (u.includes('/1191997236955467/subscriptions')) return jsonRes({
      data: [{ object: 'whatsapp_business_account', active: true,
        callback_url: 'https://example.invalid/webhook',
        fields: [{ name: 'messages' }] }] });
    return jsonRes([]);
  };
  const health = (await import('../api/health.js')).default;
  let body = null;
  await health({ query: { whatsapp: '1' }, headers: { cookie } },
    { status() { return this; }, json(b) { body = b; return this; } });
  ok(body.whatsapp.subscription.ok === false &&
     body.whatsapp.subscription.missing_fields.includes('messages'),
    'reviewer: per-account subscription check, union does not mask missing messages');
  ok(body.whatsapp.app_webhook.callback_is_crm_webhook === false &&
     body.whatsapp.kiara_24h === false,
    'reviewer: callback on another host is not accepted as CRM webhook');
  let unauthStatus = 0;
  await health({ query: { whatsapp: '1' }, headers: {} },
    { status(c) { unauthStatus = c; return this; }, json() { return this; } });
  ok(unauthStatus === 401, 'reviewer: unauthenticated whatsapp health is 401, no diagnosis leak');
  process.env.WHATSAPP_ACCOUNT_IDS = '1815943886129889';
}

globalThis.fetch = realFetch;
console.log('\nAll ' + n + ' urgent-fix tests passed.');
