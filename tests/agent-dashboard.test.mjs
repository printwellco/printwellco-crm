// Agent-wise dashboard: metrics definitions, agent isolation, 30s refresh hook.
// Run: node tests/agent-dashboard.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dbSrc = readFileSync(new URL('../api/db.js', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

// Extract and evaluate the pure compute block exactly as shipped in index.html.
const start = html.indexOf('/*agent-dash-pure-start*/');
const end = html.indexOf('/*agent-dash-pure-end*/');
ok(start > 0 && end > start, 'pure compute block present in index.html');
const pure = html.slice(start, end);
const adCompute = new Function(pure + ';return adCompute;')();

const now = Date.parse('2027-01-02T10:00:00+05:30');
const users = [
  { name: 'Tarun', role: 'Admin' },
  { name: 'Jasmeet', role: 'Agent' },
  { name: 'Karan', role: 'Agent' },
];
const leads = [
  { id: 1, name: 'A', phone: '9811111111', agent: 'Jasmeet', status: 'New', requirement: 'Hoodies x10' },
  { id: 2, name: 'B', phone: '9822222222', agent: 'Jasmeet', status: '', requirement: 'T-shirts' },
  { id: 3, name: 'C', phone: '9833333333', agent: 'Jasmeet', status: 'In Conversation' },
  { id: 4, name: 'D', phone: '9844444444', agent: 'Jasmeet', status: 'Preview Sent' },
  { id: 5, name: 'E', phone: '9855555555', agent: 'Jasmeet', status: 'Order Confirmed' },
  { id: 6, name: 'F', phone: '9866666666', agent: 'Jasmeet', status: 'Delivered' },
  { id: 7, name: 'G', phone: '9877777777', agent: 'Jasmeet', status: 'Lost' },
  { id: 8, name: 'H', phone: '9888888888', agent: 'Karan', status: 'New' },
  { id: 9, name: 'I', phone: '9899999999', agent: '', status: 'New' },
];
const followups = [
  { id: 1, name: 'A (9811111111)', phone: '9811111111', agent: 'Jasmeet', time: '2027-01-02T09:00:00+05:30', note: 'Lead follow-up: Hoodies x10', done: false },
  { id: 2, name: 'C', phone: '9833333333', agent: 'Jasmeet', time: '2027-01-02T15:00:00+05:30', note: '', done: false },
  { id: 3, name: 'D', phone: '9844444444', agent: 'Jasmeet', time: '2027-01-03T10:00:00+05:30', note: '', done: false },
  { id: 4, name: 'E', phone: '9855555555', agent: 'Jasmeet', time: '2027-01-01T10:00:00+05:30', note: '', done: true },
  { id: 5, name: 'H', phone: '9888888888', agent: 'Karan', time: '2027-01-02T08:00:00+05:30', note: '', done: false },
];

// Admin: every agent, admin himself excluded, unassigned separate.
const admin = adCompute(leads, followups, users, 'Admin', 'Tarun', now);
ok(admin.rows.length === 2 && !admin.rows.some(r => r.agent === 'Tarun'),
  'admin view lists agents only, never the admin as an agent');
const j = admin.rows.find(r => r.agent === 'Jasmeet');
ok(j.total === 7 && j.unattended === 2 && j.inProgress === 2 && j.matured === 2 && j.lost === 1,
  'definitions: unattended=New/empty, inProgress=In Conversation+Preview Sent, matured=Order Confirmed+Delivered');
ok(j.followups === 3 && j.overdue === 1 && j.dueToday === 1,
  'follow-ups: pending only, overdue and due-today (IST) counted');
ok(j.conversion === 29, 'conversion = matured/total (2/7 = 29%)');
const k = admin.rows.find(r => r.agent === 'Karan');
ok(k.total === 1 && k.unattended === 1 && k.followups === 1 && k.overdue === 1,
  'second agent metrics independent');
ok(admin.unassigned && admin.unassigned.total === 1 && admin.unassigned.unattended === 1,
  'admin sees Unassigned leads separately');
ok(admin.totals.total === 9 && admin.totals.followups === 4 && admin.totals.overdue === 2,
  'team totals across all leads/follow-ups');

// Agent isolation (defence in depth; server scope asserted below):
// even if the payload somehow contained everyone, Jasmeet sees only herself.
const mine = adCompute(leads, followups, users, 'Agent', 'Jasmeet', now);
ok(mine.rows.length === 1 && mine.rows[0].agent === 'Jasmeet',
  'agent view contains exactly one row: their own');
ok(mine.totals.total === 7 && mine.pending.every(f => f.agent === 'Jasmeet'),
  'agent totals and follow-up list contain no other agent');
ok(mine.unassigned === null, 'agent never sees the Unassigned bucket');
const karan = adCompute(leads, followups, users, 'Agent', 'Karan', now);
ok(karan.rows.length === 1 && karan.rows[0].total === 1 &&
   karan.pending.length === 1 && karan.pending[0].customer === 'H',
  'Karan sees only Karan; Jasmeet data absent');

// Follow-up list content: earliest/overdue first, requirement, next action.
ok(mine.pending[0].customer === 'A' && mine.pending[0].overdue === true,
  'overdue follow-up first, phone suffix stripped from customer name');
ok(mine.pending[0].requirement === 'Hoodies x10',
  'requirement matched from the lead');
ok(/Call now/.test(mine.pending[0].nextAction), 'overdue next action: call now');
ok(/Confirm preview/.test(mine.pending.find(f => f.customer === 'D').nextAction),
  'Preview Sent next action: confirm preview and payment');
ok(mine.pending.every(f => Array.isArray(f.priority) && f.priority[1]),
  'every follow-up carries a labelled priority');

// Server enforcement is the real isolation (not UI hiding): api/db.js scopes
// agent GETs for leads/follow-ups to agent = session name and crm_users to
// the agent's own row.
ok(/crm_leads:\s*\{ agentScoped: true/.test(dbSrc), 'server: crm_leads agentScoped');
ok(/crm_followups: \{ agentScoped: true/.test(dbSrc), 'server: crm_followups agentScoped');
ok(dbSrc.includes("path = table + '?agent=eq.' + encodeURIComponent(session.name)"),
  'server: scoped GET filters agent = signed-in agent name');
ok(dbSrc.includes("crm_users?id=eq.' + encodeURIComponent(session.uid)"),
  'server: agent crm_users GET returns only their own row');

// UI wiring: scoped tables only, 30s autoSync30 chain, English labels.
for (const t of ['crm_leads', 'crm_followups', 'crm_users'])
  ok(html.includes("'" + t + "'"), 'dashboard reads ' + t);
ok(html.includes('autoSync30() -> refreshAll(true)'),
  'refresh hooked into existing autoSync30 chain');
ok(/refreshAll=function\(force\)\{_adRefresh\(force\);loadAgentDash\(false\);\}/.test(html),
  'refreshAll wrapper triggers dashboard reload');
ok(html.includes('setInterval(autoSync30,30000)'), 'existing 30s autoSync30 interval intact');
for (const s of ['Agent-wise Dashboard', 'My Dashboard', 'Unattended', 'In Progress',
                 'Matured / Converted', 'Follow-ups Pending', 'My Follow-up List',
                 'Next action', 'Auto-refreshes every 30 seconds'])
  ok(html.includes(s), 'English UI label: ' + s);
const block = html.slice(html.indexOf('builder-20270102 agent-dashboard'));
ok(!/\b\d{10}\b/.test(block.replace(/30000|20000|1800000|19800000/g, '')),
  'no personal/shared number in dashboard block');
ok((html.match(/class="logo"/g) || []).length === 1, 'exactly one logo block');

// Reviewer fix round: admin never an agent card; admin-held bucket.
const adm = adCompute(
  [{agent:'Tarun',status:'New',name:'A',phone:'9000000001'},
   {agent:'Jasmeet',status:'in conversation',name:'B',phone:'9000000002'}],
  [{agent:'Tarun',name:'A',phone:'9000000001',time:'2020-01-01T10:00',done:false},
   {agent:'Jasmeet',name:'B',phone:'9000000002',time:'',done:false}],
  [{name:'Tarun',role:'Admin'},{name:'Jasmeet',role:'Agent'}],
  'Admin','Tarun',Date.now());
ok(!adm.rows.some(r=>r.agent==='Tarun'),'admin never appears as agent card');
ok(adm.adminHeld && adm.adminHeld.total===1 && adm.adminHeld.followups===1,'admin-held bucket counts admin rows');
ok(adm.rows.find(r=>r.agent==='Jasmeet').inProgress===1,'status case-insensitive normalize');
const jasFu = adm.pending.find(f=>f.agent==='Jasmeet');
ok(jasFu.nextAction.includes('Set a follow-up time'),'invalid time next action');
const tarFu = adm.pending.find(f=>f.customer==='A');
ok(tarFu.agent==='Unassigned','admin-held follow-up shows Unassigned, never Tarun');
ok(tarFu.priority[1].includes('High'),'overdue follow-up is High priority');
ok(html.includes('latest 1000 records'),'1000-row cap note visible');
ok(html.includes('Could not refresh'),'stale/error label on refresh failure');

console.log('\nAll ' + n + ' agent-dashboard tests passed.');
