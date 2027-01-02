// UI + reminders acceptance checks — static file checks + stubbed-fetch handler test.
// Run: node tests/ui.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const remindersSrc = readFileSync(new URL('../api/reminders.js', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

// Colour system: legend + labelled badges for every stage/state (not colour-only)
ok(html.includes('Colour guide:'), 'colour legend present');
for (const s of ['● New', '◐ In Conversation', '◑ Preview Sent', '✓ Order Confirmed', '✓✓ Delivered', '✕ Lost'])
  ok(html.includes(s), 'status badge label: ' + s);
for (const s of ['⚠ Overdue', '⏰ Due in', '▲ High', '⚠ Unassigned', 'SLA breach'])
  ok(html.includes(s), 'state badge: ' + s);
ok(html.includes('statusBadge') && html.includes('sourceBadge') && html.includes('agentBadge') && html.includes('priBadge'),
  'status/source/agent/priority badge helpers present');

// Phone: normalised tel: + wa.me, call log + disposition, duplicate warning
ok(html.includes("'+91'+d") && html.includes('tel:') && html.includes('https://wa.me/'),
  'phone normalised to +91 for tel: and wa.me');
ok(html.includes('logCall') && html.includes('Save Call Log') && html.includes('Not answered'),
  'call log with disposition outcomes present');
ok(html.includes('Duplicate warning'), 'duplicate lead warning present');
ok(html.includes('does not unlock Mark Done'), 'call log cannot bypass Mark Done gate (copy)');
ok(html.includes('Reply to the customer first (WhatsApp, Facebook or Instagram)'), 'Mark Done gate copy intact (all channels)');

// Reminders client: repeats every 2 min, due-now + escalation, sound respects mute
ok(html.includes('REPEAT=120000') && html.includes('Repeats every 2 minutes until Mark Done'),
  'client reminder repeats every 2 minutes');
ok(html.includes('Admin Alert:') && html.includes('missed follow-up'), 'client admin escalation present');
ok(html.includes("alertsOn()"), 'alert sound respects admin mute toggle');

// E-commerce essentials: filters/sort, extra KPIs, pivots/bars
for (const s of ['allStatus', 'allAgent', 'allSource', 'allSort', 'kpiOverdue', 'kpiUnass', 'kpiConv', 'kpiAov'])
  ok(html.includes(s), 'UI element: ' + s);
for (const s of ['Leads by stage (pipeline pivot)', 'Leads by source', 'Agent performance',
                 'Shopify orders by payment', 'Follow-up health', 'bar-fill'])
  ok(html.includes(s), 'report pivot: ' + s);

// Safety invariants: English UI, agents never delete, no hard-coded personal/shared numbers in new code
ok(html.includes("localStorage.getItem('pwc_role')==='Admin'"), 'delete stays admin-only in UI');
const block = html.slice(html.indexOf('builder-20270101 UI'));
ok(!/\b\d{10}\b/.test(block.replace(/120000/g, '')), 'no hard-coded 10-digit number in new UI block');

// reminders.js: fail-closed + escalation + repeat dedupe
ok(remindersSrc.includes('CRON_SECRET not configured'), 'reminders fail closed without CRON_SECRET');
ok(remindersSrc.includes('ESCALATE_AFTER_MS') && remindersSrc.includes('Admin Alert:'),
  'server escalates missed follow-ups to admin');
ok(remindersSrc.includes('REPEAT_MS = 110000'), 'server repeat dedupe ~2 minutes');

// reminders handler behaviour with stubbed fetch
process.env.CRON_SECRET = 'test-cron-secret-123456';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.PHONE_NUMBER_ID = '123';
process.env.WHATSAPP_TOKEN = 'test-token';
const sentTo = [];
// Fixed daytime clock (12:00 IST): reminders are quiet-hours gated
// 21:00-09:00 IST, so this suite must not depend on the wall clock.
const now = Date.parse('2027-01-02T06:30:00Z');
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const json = body => ({ ok: true, status: 200, json: async () => body });
  if (u.includes('crm_users')) return json([
    { id: 1, name: 'Admin', role: 'Admin', phone: '9000000001' },
    { id: 2, name: 'Agent A', role: 'Agent', phone: '9000000002' }]);
  if (u.includes('crm_followups') && (!opts.method || opts.method === 'GET')) return json([
    { id: 11, name: 'Due Soon', agent: 'Agent A', note: 'call', time: new Date(now + 3 * 60000).toISOString(), done: false },
    { id: 12, name: 'Missed', agent: 'Agent A', note: 'call', time: new Date(now - 20 * 60000).toISOString(), done: false },
    { id: 13, name: 'Future', agent: 'Agent A', note: 'call', time: new Date(now + 60 * 60000).toISOString(), done: false }]);
  if (u.includes('graph.facebook.com')) { sentTo.push(JSON.parse(opts.body)); return json({}); }
  if (u.includes('crm_followups')) return json([]);
  return json([]);
};
const handler = (await import('../api/reminders.js')).default;
const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
await handler({ headers: { 'x-cron-secret': 'test-cron-secret-123456' } }, res, now);
ok(res.statusCode === 200 && res.body.sent === 2, 'agent reminded for due-soon + missed only (not future)');
ok(res.body.escalated === 1, 'admin escalated once for the missed follow-up');
ok(sentTo.some(m => m.to === '919000000002') && sentTo.some(m => m.to === '919000000001'),
  'reminder to agent number, escalation to admin number');
ok(sentTo.every(m => !/\[reminded:|\[escalated:/.test(m.text.body)), 'internal markers never sent to customers/team');


// ---- Round 2: stored-XSS escaping, empty msgs, IST timezone, cron, KPI deltas, green semantics ----
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
// Hobby plan allows cron at most once/day; '* * * * *' fails the whole deployment.
// Daily 05:30 UTC (11:00 IST) is only a safety net — the real 2-minute cadence is
// an external scheduler calling /api/reminders with the CRON_SECRET header.
ok(vercel.crons && vercel.crons.length === 1 && vercel.crons[0].path === '/api/reminders'
   && vercel.crons[0].schedule === '30 5 * * *', 'vercel.json cron Hobby-safe daily safety net for /api/reminders');
ok(remindersSrc.includes("bearer.startsWith('Bearer ')") && remindersSrc.includes('timingSafeEqual'),
   'reminders accept Vercel cron Authorization Bearer, timing-safe');

// helpers extracted from index.html and exercised directly
const helpersSrc = html.slice(html.indexOf('/*crm-helpers-start*/'), html.indexOf('/*crm-helpers-end*/'));
const H = new Function(helpersSrc + ';return {esc,safeColor,parseFuTime,fuLocalToISO,fuISTDay,fuLocalInput};')();
const payload = '<img src=x onerror="alert(1)">';
ok(H.esc(payload) === '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;', 'esc() neutralises img onerror payload');
ok(H.esc("a'b\"c") === 'a&#39;b&quot;c', 'esc() covers single and double quotes (attribute context)');
ok(H.safeColor('#5b21b6') === '#5b21b6' && H.safeColor('red;}</style><script>') === '#5b21b6',
   'safeColor whitelists hex, rejects style injection');

// IST timezone: naive datetime-local is IST wall time, stored as UTC ISO
ok(H.fuLocalToISO('2027-01-02T10:00') === '2027-01-02T04:30:00.000Z', '10:00 IST stored as 04:30 UTC');
ok(H.parseFuTime('2027-01-02T10:00') === Date.parse('2027-01-02T04:30:00Z'), 'legacy naive follow-up parsed as IST, not UTC');
ok(H.parseFuTime('2027-01-02T04:30:00.000Z') === Date.parse('2027-01-02T04:30:00Z'), 'UTC ISO follow-up unchanged');
ok(H.fuLocalInput('2027-01-02T04:30:00.000Z') === '2027-01-02T10:00', 'stored UTC shown back as 10:00 IST for editing');
ok(H.fuISTDay('2027-01-01T19:00:00Z') === '2027-01-02', 'follow-up day boundary uses IST date');
ok(html.includes('time:fuLocalToISO(document.getElementById(\'fuTime\').value)')
   && html.includes('time:fuLocalToISO(dt)') && html.includes('time:fuLocalToISO(time)'),
   'all follow-up create/edit paths store IST-converted ISO');
ok(!/new Date\([xf]\.time\)\.getTime\(\)/.test(html), 'no follow-up comparison parses time in local/UTC directly');

// no raw customer-controlled interpolation left in the flagged renderers
for (const raw of ['${c.name}', '${c.phone}', '${c.agent}', '${c.status}', '${m[3]}', '${c.color}',
                   "'+o.name+'</td>", "'+o.customer+'</td>", "'+o.pay+'</td>", "'<b>'+u.name+'</b>'",
                   "'+u.email+' | '", "'<b>'+x.name+'</b>'", "'+x.note+'<div", "'+c.name+'</td>",
                   "'+l.date+'", "'+(l.lead_date", "selAgent=\\''"])
  ok(!html.includes(raw), 'no raw innerHTML interpolation: ' + raw);
for (const safe of ['esc(c.name)', 'esc(m[3])', 'esc(o.customer)', 'esc(u.name)', 'esc(x.name)',
                    'esc(c.result||', 'esc(l.date)', 'pickAgent(', 'safeColor(c.color)'])
  ok(html.includes(safe), 'escaped rendering present: ' + safe);

// empty-msgs chat renders safely (functional, stubbed DOM)
const chatSrc = html.slice(html.indexOf('const chats=[];'),
  html.indexOf('renderList();if(chats.length)openChat(0);') + 'renderList();if(chats.length)openChat(0);'.length);
const els = {};
const docStub = { getElementById: id => (els[id] ||= { innerHTML: '', value: '' }) };
const chat = new Function('document', helpersSrc + chatSrc + ';return {chats,renderList,openChat};')(docStub);
chat.chats.push({ name: payload, phone: '9000000003', agent: payload, status: 'Open', color: 'x;}</style>', msgs: [] });
chat.renderList();
ok(els.chatlist.innerHTML.includes('&lt;img') && !els.chatlist.innerHTML.includes('<img src=x'),
   'chat list escapes malicious profile name, empty msgs does not throw');
ok(els.chatlist.innerHTML.includes('No messages yet'), 'empty msgs shows placeholder in chat list');
chat.openChat(0);
ok(els.chathead.innerHTML.includes('&lt;img') && els.custinfo.innerHTML.includes('&lt;img')
   && els.chatbody.innerHTML.includes('No messages yet'), 'chat header/body/customer panel escape + empty guard');
chat.chats[0].msgs.push(['c', payload, 'Now', payload]);
chat.openChat(0);
ok(els.chatbody.innerHTML.includes('&lt;img') && !els.chatbody.innerHTML.includes('<img src=x'),
   'message body and sender name escaped in chat body');

// KPI deltas are real numbers now, slogans gone
for (const slogan of ['Assistant replies instantly', 'No lead left unattended', 'From Meta and WhatsApp',
                      'Confirmed orders total', 'Call these customers first', 'Assign an agent now',
                      'Shopify orders in CRM'])
  ok(!html.includes(slogan), 'fake KPI delta removed: ' + slogan);
for (const id of ['deltaLeads', 'deltaChats', 'deltaFu', 'deltaOrders', 'deltaOverdue', 'deltaUnass', 'deltaConv', 'deltaAov'])
  ok(html.includes('id="' + id + '"'), 'real KPI delta element: ' + id);
ok(html.includes("' total leads in CRM'") && html.includes("' overdue right now'")
   && html.includes("' won of '") && html.includes("' closed chats'"), 'KPI deltas computed from live data');

// green means confirmed/done only; New is blue everywhere
ok(html.includes('.b-new{background:#dbeafe') && html.includes('.b-conf{background:#dcfce7'),
   'badge colours: New blue, Order Confirmed green');
ok(html.includes("'New':'#2563eb'") && html.includes("'Order Confirmed':'#16a34a'"),
   'analytics/pipeline colours: New blue, Order Confirmed green');
ok(!html.includes('green is new') && html.includes('blue is new, green is confirmed'),
   'dashboard copy matches colour semantics');

// reminders handler: Vercel Bearer auth + naive IST time fires on time
const sent2 = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const json = body => ({ ok: true, status: 200, json: async () => body });
  if (u.includes('crm_users')) return json([
    { id: 1, name: 'Admin', role: 'Admin', phone: '9000000001' },
    { id: 2, name: 'Agent A', role: 'Agent', phone: '9000000002' }]);
  if (u.includes('crm_followups') && (!opts.method || opts.method === 'GET')) {
    // naive IST wall time 3 minutes from now (no offset stored)
    const naiveIST = new Date(now + 19800000 + 3 * 60000).toISOString().slice(0, 16);
    return json([{ id: 21, name: 'Naive IST', agent: 'Agent A', note: 'call', time: naiveIST, done: false }]);
  }
  if (u.includes('graph.facebook.com')) { sent2.push(JSON.parse(opts.body)); return json({}); }
  return json([]);
};
const res2 = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
await handler({ headers: { authorization: 'Bearer test-cron-secret-123456' } }, res2, now);
ok(res2.statusCode === 200 && res2.body.sent === 1, 'Bearer CRON_SECRET accepted; naive IST follow-up reminded on time (not 5.5h late)');
ok(sent2.length === 1 && / IST/.test(sent2[0].text.body), 'reminder message shows follow-up time in IST');
const res3 = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
await handler({ headers: { authorization: 'Bearer wrong-secret' } }, res3, now);
ok(res3.statusCode === 401, 'wrong Bearer secret rejected with 401');

// PostgREST error object (not an array) must not crash the handler:
// 2 Jan 2027 live crash was "(fus || []) is not iterable" -> 500, no reminders.
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('crm_users')) return { ok: true, status: 200, json: async () => [] };
  return { ok: false, status: 400, json: async () => ({ code: '42703', message: 'column does not exist' }) };
};
const res4 = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
await handler({ headers: { authorization: 'Bearer test-cron-secret-123456' } }, res4, now);
ok(res4.statusCode === 502 && res4.body.code === '42703',
   'database error object returns 502 with code, never crashes');


// builder-20270102: tab sync, dashboard defaults, real inbox, admin sync tools
for (const v of ['dashboard','inbox','calls','shopify','agents','metaleads','reports','settings'])
  ok(html.includes('data-view="' + v + '"'), 'nav tab data-view: ' + v);
ok(html.includes("a.dataset.view===v"), 'active tab synced desktop+mobile+programmatic');
ok(!html.includes("querySelector('.side a')"), 'initial active-tab selector bug fixed');
ok(html.includes("['crmLegend','kpiExtra']"), 'legend + extra KPIs dashboard-only (not on every tab)');
ok(html.includes('refreshAll(true)'), 'login refreshes dashboard/inbox/reports immediately');
ok(html.includes("v==='inbox'") && html.includes("v==='reports'") && html.includes("v==='dashboard'"),
  'per-view refresh on tab click (no stale tabs)');
ok(html.includes('var AN={days:0,'), 'analytics defaults to All time (30-day empty graphs fixed)');
ok(html.includes('leads in All time'), 'empty-range analytics explains where the data is');
ok(html.includes('campaign spend is cumulative'), 'campaign pivot not hidden by date range');
ok(html.includes("l.lead_date||l.created_at"), 'analytics date fallback to created_at');
ok(html.includes("table=crm_messages") && html.includes('byPhone'),
  'inbox loads real messages grouped by chat');
ok(html.includes('/api/send-message'), 'inbox reply sends through official API endpoint');
ok(!html.includes('Coming soon — real customer chats'), 'inbox coming-soon copy removed');
ok(html.includes('adminBackfill') && html.includes('4274969532802667'),
  'admin one-click Meta form backfill in Settings');
ok(html.includes('adminSubscribe') && html.includes('/api/subscribe-page'),
  'admin webhook subscription button in Settings');
ok(html.includes('paintMetaSub'), 'all six Meta sub-tabs show active state');
ok(!html.includes('<option>Agent 1</option>'), 'no demo agent options in follow-up form');
ok(!html.includes('31 campaigns | Total spent'), 'hardcoded campaign totals removed');
ok(html.includes('setChatFilter') && html.includes('chatSearch'), 'inbox search + filters wired');

// builder round 2: reviewer NO-GO regressions
ok(html.includes("function isChannelId(p)") && html.includes("if(isChannelId(p))return '';"),
  'fb:/ig: identity never normalised to a dialable +91 number');
ok(html.includes('not a phone number') && html.includes('reply in this chat'),
  'channel identity shown as non-dialable in chat panel');
ok(!html.includes('Simulate Incoming Call') && !html.includes('testCall'),
  'Calls tab has no demo simulation');
ok(html.includes('Calls — MyOperator / Heyo') &&
  html.includes('webhook is not yet configured in the MyOperator dashboard'),
  'Calls tab honest not-configured copy (MyOperator)');
ok(!html.includes('>Confirm Order</button>'), 'dead Confirm Order button removed');
ok(html.includes('Photo/video sending is not available in the CRM yet') &&
  !html.includes("chats[cur].msgs.push(['a',chats[cur].agent,'Now','📎 '"),
  'attach disabled honestly, no fake local bubble');
ok(!html.includes('<b>Tarun (Admin)</b>'), 'no hardcoded admin row in Sales Team');
ok(html.includes("u.role==='Admin'?'All leads and reports'"), 'Sales Team rendered from real users');
ok(html.includes('New leads per month (all time)') && html.includes('byMonth'),
  'All-time trend buckets by month, not flat last-30-days');
ok(html.includes('recorded===false') && html.includes('Do not send it again'),
  'sent-but-not-recorded warning surfaced');
ok(html.includes("String(m.phone||'').trim()===idn"), 'UI fuReplied exact channel identity (matches server gate)');

// Tarun 2027-01-02: Lead Trend / Leads by Source / Revenue Trend graphs on top
const _ord=['id="analytics"','<h4>Leads Trend</h4>','<h4>Leads by Source</h4>','<h4>Revenue Trend</h4>','id="anKpis"','<h4>Lead Pipeline</h4>','Pivot — Agent','class="kpis"','Recent Leads'];
ok(_ord.every((x,i)=>i===0||html.indexOf(_ord[i-1])<html.indexOf(x)),
  'dashboard order: top graphs, then KPIs, remaining graphs, pivots, main KPIs, tables');
ok(html.includes('an-topgrid') && html.includes('@media(max-width:700px){.an-topgrid{grid-template-columns:1fr}'),
  'top graphs responsive: 3-col desktop, stacked mobile');
ok(html.includes('an-top-source') && html.includes('an-top-revenue'),
  'top graphs colour-coded (purple trend, amber source, green revenue)');

ok(html.includes('.an-bar{flex:1;min-width:0') && html.includes('.an-x span{flex:1;min-width:0'),
  '30-day bars shrink to card width (no overflow in 3-col top grid)');
ok(html.indexOf('.an-box{border:')<html.indexOf('.an-box.an-top{border-top:5px'),
  'top graph accent borders win CSS cascade over .an-box');
ok(html.indexOf('.an-hbar{display:grid')<html.indexOf('@media(max-width:700px){.an-hbar{'),
  'mobile hbar override after base rule (not dead code)');
ok(html.includes("classList.add('no-revenue')") && html.includes('.an-topgrid.no-revenue{grid-template-columns:1fr 1fr}'),
  'agent view (revenue hidden) top grid collapses to 2 columns, no blank track');

// Reports/Excel UI + date presets everywhere (2027-01-02)
ok(html.includes('id="reportExport"') && html.includes('id="reportRequests"'),
  'reports export + approval requests containers present');
ok(html.includes('Download Excel') && html.includes('Request Excel Export') &&
   html.includes('repReason') && html.includes('Reason for this export (required'),
  'admin download + agent reason-required request UI');
ok(html.includes('decideReport') && html.includes('Export Approval Requests') &&
   html.includes('My Export Requests') && html.includes('Download Excel (one-time)'),
  'admin approve/reject list + agent one-time download UI');
ok(html.includes("fetch('/api/reports'") && html.includes("action:'request'") &&
   html.includes("download:'1'") && html.includes("'/api/reports?'"),
  'reports UI: request via POST, download via native GET link (mobile-safe)');
ok(!html.includes('/Settings|Reports|Agents|Shopify/'),
  'agents see Reports nav (server scopes export to own leads)');
for (const id of ['repRange','repFrom','repTo','leadRange','nlRange','nlFrom','nlTo',
                  'allRange','allFrom','allTo','metaRange','anFrom','anTo'])
  ok(html.includes('id="'+id+'"') || html.includes("id=\\'"+id+"\\'") || html.includes('id="'+id+'"'),
     'date filter control: '+id);
for (const label of ['Last 7 days','Last 30 days','Last 6 months','Last 1 year','Custom dates'])
  ok(html.includes(label), 'date preset label: '+label);
ok(html.includes('data-days="182"') && html.includes('data-days="365"') &&
   html.includes('anSetCustom') && html.includes('days===-1'),
  'dashboard analytics 6 months / 1 year / custom range');
ok(html.includes("value=\"6m\"") && html.includes("value=\"1y\"") &&
   html.includes("r==='6m'") && html.includes("r==='1y'"),
  'shopify orders 6 months / 1 year presets wired');
ok(html.includes('datePresetChange') && html.includes('presetDates'),
  'shared IST date preset helper for leads/campaigns/reports');
ok(html.indexOf('id="reportExport"')<html.indexOf('id="reportBox"'),
  'reports export controls above summary pivots');
const repBlock=html.slice(html.indexOf('Reports / Excel export'));
ok(!/\b\d{10}\b/.test(repBlock), 'no hard-coded 10-digit number in reports UI block');
ok(repBlock.includes('esc(r.reason') && repBlock.includes('esc(r.agentName'),
  'approval list escapes agent name and reason (stored XSS)');

ok(html.includes('Latest order') && html.includes('shopFilter(true)') &&
   html.includes('numeric:true'), 'shopify newest-first sort + latest order label + page kept on refresh');
ok(html.includes('will become Unassigned') && html.includes('j.reassigned') &&
   html.includes('names.indexOf(selAgent)<0'),
  'removed agent: reassignment message + stale agent card reset');
ok(html.includes('le_agent'), 'lead edit agent is a current-team select, not free text');
console.log('ALL UI TESTS PASSED (' + n + ' checks)');

// Meta campaign ROAS/CPC/performance graphs (2027-01-02)
ok(html.includes('ROAS by Campaign') && html.includes('CPC by Campaign') && html.includes('Performance by Campaign'), 'campaign ROAS CPC performance graphs present');
ok(html.includes('metaRevenueByCampaign') && html.includes("Order Confirmed") && html.includes('roas:spent>0?revenue/spent:null'), 'ROAS from converted lead revenue / spent, honest null');
ok(html.includes('cpc:clicks>0?spent/clicks:null'), 'CPC spent/clicks honest null');
ok(html.includes('Auto-sync every 30 seconds') && html.includes('metaSyncLabel'), '30s auto-sync label');
ok(html.includes('Highest ROAS') && html.includes('Lowest CPC'), 'ROAS CPC sort options');
// Functional renderMeta: one campaign must not crash, ROAS/CPC computed
{
  const start=html.indexOf('function metaRevenueByCampaign()');
  const end=html.indexOf('\nfunction metaDetail',start);
  const code=html.slice(start,end);
  const els={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows'].forEach(id=>els[id]={value:id==='metaSort'?'roas':'',innerHTML:'',textContent:''});
  const fn=new Function('document','META_CAMPAIGNS','ALL_LEADS','esc','els',code+';renderMeta();return els;');
  const out=fn({getElementById:id=>els[id]},
    [{name:'Hoodies',date:'2026-12-31',status:'ACTIVE',views:100,reach:80,clicks:10,spent:400,result:16},
     {name:'Zero',date:'2027-01-01',status:'PAUSED',views:0,reach:0,clicks:0,spent:0,result:0}],
    [{campaign:'Hoodies',status:'Order Confirmed',value:2000},{campaign:'Hoodies',status:'New',value:9999}],
    x=>String(x==null?'':x),els);
  ok(out.metaGraphs.innerHTML.includes('5.00x'),'functional ROAS 2000/400=5x');
  ok(out.metaGraphs.innerHTML.includes('₹40.00'),'functional CPC 400/10=40');
  ok(out.metaRows.innerHTML.includes('Hoodies'),'functional campaign table renders');
}
ok(html.includes('cpr:(res>0&&spent>0)?(spent/res)'),'cost/result recomputed from max(stored, lead count)');
ok(html.includes('Revenue (all time)'),'revenue all-time label');
ok(html.includes('Object.create(null)'),'proto-safe campaign maps');

// Hoodie campaign visibility (2027-01-02): recent low-spend campaign must
// not be buried by old high-spend campaigns in table, graphs or pivot.
ok(html.includes('<option value="date" selected>Newest Date</option>'),
  'campaign sort defaults to Newest Date');
ok(html.includes('metaPinRecent') && html.includes('metaLeadCounts'),
  'recent campaign pinned into graphs + lead-only campaigns synthesised');
ok(html.includes("String(b.start_date||b.date||'').localeCompare(String(a.start_date||a.date||''))"),
  'campaign pivot sorts recent first, not by spend');
{
  const start=html.indexOf('function metaRevenueByCampaign()');
  const end=html.indexOf('\nfunction metaDetail',start);
  const code=html.slice(start,end);
  const els={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows']
    .forEach(id=>els[id]={value:id==='metaSort'?'date':'',innerHTML:'',textContent:''});
  const old=Array.from({length:12},(_,i)=>({name:'Old Campaign '+(i+1),date:'2026-0'+((i%9)+1)+'-15',
    status:'PAUSED',views:9000,reach:8000,clicks:500,spent:5000+i,result:50}));
  const hoodie={name:'Print Well — Local Staff Hoodies — Lead Form',date:'2026-12-31',
    status:'PAUSED',views:0,reach:0,clicks:0,spent:403.85,result:16};
  const leads=Array.from({length:16},()=>({campaign:hoodie.name,lead_date:'2027-01-01',status:'New',value:0}));
  const fn=new Function('document','META_CAMPAIGNS','ALL_LEADS','esc','els',code+';renderMeta();return els;');
  const out=fn({getElementById:id=>els[id]},[...old,hoodie],leads,x=>String(x==null?'':x),els);
  ok(out.metaRows.innerHTML.indexOf('Local Staff Hoodies')<out.metaRows.innerHTML.indexOf('Old Campaign'),
    'hoodie campaign first in table (newest date)');
  ok(out.metaRows.innerHTML.includes('403.85'),'hoodie spend 403.85 in table');
  const graphHits=(out.metaGraphs.innerHTML.match(/Local Staff Hoodies/g)||[]).length;
  ok(graphHits>=3,'hoodie pinned into ROAS+CPC+Performance graphs ('+graphHits+' hits)');
  // Lead-only campaign (no crm_campaigns row yet) still appears.
  const els2={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows']
    .forEach(id=>els2[id]={value:id==='metaSort'?'date':'',innerHTML:'',textContent:''});
  const out2=fn({getElementById:id=>els2[id]},old,leads,x=>String(x==null?'':x),els2);
  ok(out2.metaRows.innerHTML.includes('Local Staff Hoodies')&&out2.metaRows.innerHTML.includes('Leads synced'),
    'lead-only hoodie campaign synthesised before campaign row syncs');
}

// Meta campaigns fix (2027-01-02): seeded verified impressions/reach,
// clicks unknown, Excel button, WhatsApp status, avg CPC/revenue/ROAS.
ok(html.includes('id="metaExcelBtn"') && html.includes('downloadMetaExcel') &&
   html.includes("type=campaigns") && html.includes("reportType:'campaigns'"),
  'Meta Campaigns visible Download Excel: admin direct, agent approval request');
ok((html.match(/WhatsApp Integrate \/ Status/g)||[]).length>=2 &&
   html.includes('Test Kiara (Preview Chat)') && html.includes('kiaraPreviewTest') &&
   html.includes('/api/health?whatsapp=1'),
  'WhatsApp Integrate/Status + Kiara preview visible in Settings and Inbox');
ok(html.includes('Test Kiara (Preview Chat)') && html.includes('With Kiara') &&
   html.includes('Resume Kiara') && html.includes('🤖 Kiara') &&
   html.includes("m.sender==='kiara'||m.sender==='priya'"),
  'Kiara labels in inbox; legacy bot sender rows still render as Kiara');
ok(html.includes('impressions 605 and reach 531 are the verified 31 Dec check') &&
   html.includes('clicks were not recorded'),
  'hoodie seed labelled verified 31 Dec, clicks unknown not invented');
{
  const start=html.indexOf('function metaRevenueByCampaign()');
  const end=html.indexOf('\nfunction metaDetail',start);
  const code=html.slice(start,end);
  const els={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows']
    .forEach(id=>els[id]={value:id==='metaSort'?'date':'',innerHTML:'',textContent:''});
  const fn=new Function('document','META_CAMPAIGNS','ALL_LEADS','esc','els',code+';renderMeta();return els;');
  const hoodie={name:'Print Well — Local Staff Hoodies — Lead Form',date:'2026-12-31',
    status:'PAUSED',views:605,reach:531,clicks:0,spent:403.85,result:16};
  const out=fn({getElementById:id=>els[id]},[hoodie],
    [{campaign:hoodie.name,status:'Delivered',value:807.7}],x=>String(x==null?'':x),els);
  ok(out.metaRows.innerHTML.includes('605')&&out.metaRows.innerHTML.includes('531'),
    'seeded impressions 605 reach 531 in table');
  ok(out.metaTotals.innerHTML.includes('Avg CPC')&&out.metaTotals.innerHTML.includes('—'),
    'avg CPC honest dash when clicks unknown');
  ok(out.metaTotals.innerHTML.includes('Revenue (all time)')&&out.metaGraphs.innerHTML.includes('2.00x'),
    'revenue/ROAS: 807.70/403.85 = 2.00x');
  ok(out.metaGraphs.innerHTML.includes('CPC by Campaign'),'CPC graph present with unknown clicks');
  // With real clicks, avg CPC = spent/clicks.
  const els2={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows']
    .forEach(id=>els2[id]={value:id==='metaSort'?'date':'',innerHTML:'',textContent:''});
  const out2=fn({getElementById:id=>els2[id]},
    [{...hoodie,clicks:20,spent:400}],[],x=>String(x==null?'':x),els2);
  ok(out2.metaTotals.innerHTML.includes('₹20.00'),'avg CPC spent/clicks 400/20=20');
}
ok(html.includes('id="inboxGrid"') && html.includes('#inboxGrid{display:flex') &&
   !html.includes('#inbox>div:nth-of-type(2)'),
  'mobile inbox grid selector survives WhatsApp buttons/status divs');
ok(html.includes('_metaInsightsError'),
  'insights error persists across loadDBAll sync-label refresh');
// Every inline script block must parse (a missing paren once killed a whole block).
{
  const { Script } = await import('node:vm');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  let parseErr = null;
  for (const b of blocks) { try { new Script(b); } catch (e) { parseErr = e; break; } }
  ok(blocks.length > 0 && !parseErr, 'all ' + blocks.length + ' inline script blocks parse' + (parseErr ? ': ' + parseErr.message : ''));
}
console.log('META CAMPAIGNS FIX UI CHECKS PASSED');

// Campaign rows clickable (2027-01-02): dashboard Pivot Campaign
// Performance rows, Meta Campaigns rows and ROAS/CPC/Performance graph
// bars all open the existing metaDetail modal; keyboard + hover too.
ok(html.includes('onclick="metaPivotDetailRow(\'+idx+\')"') &&
   html.includes('globalThis._anCampaignRows=rows'),
  'pivot campaign rows wired to metaDetail modal via metaPivotDetailRow');
ok(html.includes('<tr class="tot"><td>All Campaigns</td>') &&
   !html.includes('<tr class="tot camp-clickable"') &&
   !/class="tot"[^>]*onclick/.test(html),
  'pivot All Campaigns total row stays a plain non-clickable row');
ok(html.includes('.camp-clickable{cursor:pointer}') &&
   html.includes('tr.camp-clickable:hover td') &&
   html.includes('div.camp-clickable:hover') &&
   html.includes('.camp-clickable:focus-visible'),
  'clickable campaign rows/bars have cursor, hover and focus styles');
{
  const start=html.indexOf('function metaRevenueByCampaign()');
  const end=html.indexOf("document.addEventListener('DOMContentLoaded',renderMeta);",start);
  const code=html.slice(start,end);
  const els={};['metaSearch','metaStatus','metaSort','metaFrom','metaTo','metaTotals','metaGraphs','metaRows','metaModal','metaModalBody']
    .forEach(id=>els[id]={value:id==='metaSort'?'date':'',innerHTML:'',textContent:'',style:{}});
  globalThis._metaGraphRows=[];globalThis._anCampaignRows=[];
  const fn=new Function('document','META_CAMPAIGNS','ALL_LEADS','esc','els',
    code+';renderMeta();return {els:els,metaGraphDetail:metaGraphDetail,metaPivotDetailRow:metaPivotDetailRow,metaDetailRow:metaDetailRow};');
  const escFn=x=>String(x==null?'':x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
  const out=fn({getElementById:id=>els[id]},
    [{name:'Hoodies Lead Form',date:'2026-12-31',status:'PAUSED',views:605,reach:531,clicks:0,spent:403.85,result:16,budget:300},
     {name:'Older Campaign',date:'2026-11-01',status:'ACTIVE',views:900,reach:800,clicks:50,spent:1000,result:20,budget:500}],
    [],escFn,els);
  const key="onkeydown=\"if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}\"";
  ok(out.els.metaRows.innerHTML.includes('class="camp-clickable" tabindex="0" role="button"') &&
     out.els.metaRows.innerHTML.includes('onclick="metaDetailRow(0)"') &&
     out.els.metaRows.innerHTML.includes(key),
    'Meta Campaigns rows clickable + Enter/Space keyboard');
  ok(out.els.metaGraphs.innerHTML.includes('class="camp-clickable" tabindex="0" role="button"') &&
     out.els.metaGraphs.innerHTML.includes('onclick="metaGraphDetail(0)"') &&
     out.els.metaGraphs.innerHTML.includes(key),
    'ROAS/CPC/Performance graph bars clickable + Enter/Space keyboard');
  ok(globalThis._metaGraphRows.length>=3 &&
     globalThis._metaGraphRows.every(c=>c&&c.name),
    'graph bar registry maps every bar to its own campaign');
  out.metaGraphDetail(0);
  ok(out.els.metaModal.style.display==='flex' &&
     out.els.metaModalBody.innerHTML.includes(globalThis._metaGraphRows[0].name),
    'graph bar click opens metaDetail modal for that campaign');
  // Pivot row with real crm_campaigns fields maps start_date/budget/views.
  globalThis._anCampaignRows=[
    {name:'Hoodies Lead Form',start_date:'2026-12-31T00:00:00',status:'PAUSED',views:605,reach:531,clicks:null,spent:403.85,result:16,budget:300},
    {name:'Lead Only Campaign',start_date:'2027-01-01',status:'Leads synced',views:null,reach:null,clicks:null,spent:null,result:7,budget:null}];
  out.metaPivotDetailRow(0);
  ok(out.els.metaModalBody.innerHTML.includes('Hoodies Lead Form') &&
     out.els.metaModalBody.innerHTML.includes('2026-12-31') &&
     out.els.metaModalBody.innerHTML.includes('Budget 300') &&
     out.els.metaModalBody.innerHTML.includes('605') &&
     out.els.metaModalBody.innerHTML.includes('531'),
    'pivot click maps start_date, budget, views, reach into modal');
  // Lead-only pivot row: unknown metrics show —, never fake zeros.
  out.metaPivotDetailRow(1);
  const body=out.els.metaModalBody.innerHTML;
  ok(body.includes('Lead Only Campaign') && body.includes('Budget —') &&
     (body.match(/<b>—<\/b>/g)||[]).length>=3 &&
     body.includes('not recorded yet') && !body.includes('₹0</b><div style="color:#6b7280;font-size:12px">Spent'),
    'lead-only pivot click shows — for unknown views/reach/spent/budget');
  out.metaPivotDetailRow(99);
  ok(out.els.metaModalBody.innerHTML===body,'out-of-range pivot index is a safe no-op');
}
{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  ok(html.includes('Full lead detail')&&html.includes('Form Answers / Requirement'),'lead click shows full form detail');
  ok(html.includes('Add Agent Note')&&html.includes('addLeadNote'),'agent can add a note on lead detail');
  ok(html.includes("leadEdit(l.id);return;"),'Meta lead click opens full detail with notes');
  ok(html.includes('Kiara: ')&&html.includes('token_valid'),'health UI shows Kiara on/off and token validity');
}
console.log('CAMPAIGN CLICKABLE CHECKS PASSED');
