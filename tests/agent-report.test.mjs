// Agent dropdown (dashboard + Agents tab), agent report summary and
// date-filtered history. Run: node tests/agent-report.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

const start = html.indexOf('/*agent-dash-pure-start*/');
const end = html.indexOf('/*agent-dash-pure-end*/');
ok(start > 0 && end > start, 'pure compute block present');
const pure = html.slice(start, end);
const { adCompute, adSelOptions, adValidSel, adApplySelection, adHistory, adFuTime, adISTDay } =
  new Function(pure + ';return {adCompute,adSelOptions,adValidSel,adApplySelection,adHistory,adFuTime,adISTDay};')();

const now = Date.parse('2027-01-02T10:00:00+05:30');
const users = [
  { name: 'Tarun', role: 'Admin' },
  { name: 'Jasmeet', role: 'Agent' },
  { name: 'Karan', role: 'Agent' },
];
const leads = [
  { id: 1, name: 'A', phone: '9811111111', agent: 'Jasmeet', status: 'New', requirement: 'Hoodies x10', notes: 'Called once', lead_date: '2027-01-01' },
  { id: 2, name: 'B', phone: '9822222222', agent: 'Jasmeet', status: 'Order Confirmed', requirement: 'T-shirts', lead_date: '2027-01-02' },
  { id: 3, name: 'C', phone: '9833333333', agent: 'Jasmeet', status: 'Lost', lead_date: '2026-12-20' },
  { id: 4, name: 'D', phone: '9844444444', agent: 'Karan', status: 'In Conversation', lead_date: '2027-01-02' },
  { id: 5, name: 'E', phone: '9855555555', agent: '', status: 'New', lead_date: '2027-01-02' },
  { id: 6, name: 'F', phone: '9866666666', agent: 'Tarun', status: 'New', lead_date: '2027-01-02' },
];
const followups = [
  { id: 1, name: 'A', phone: '9811111111', agent: 'Jasmeet', time: '2027-01-02T09:00:00+05:30', note: 'Call A', done: false },
  { id: 2, name: 'B', phone: '9822222222', agent: 'Jasmeet', time: '2027-01-02T15:00:00+05:30', note: 'Confirm B', done: false },
  { id: 3, name: 'D', phone: '9844444444', agent: 'Karan', time: '2027-01-03T10:00:00+05:30', note: 'Call D', done: false },
  { id: 4, name: 'E', phone: '9855555555', agent: '', time: '2027-01-02T08:00:00+05:30', note: '', done: false },
  { id: 5, name: 'Old', phone: '9877777777', agent: 'Jasmeet', time: '2026-12-20T10:00:00+05:30', note: 'Done one', done: true },
];
const chats = [
  { id: 1, name: 'A', phone: '9811111111', agent: 'Jasmeet', status: 'Order confirm', need: 'Hoodies', day: '2027-01-02', msgs: [] },
  { id: 2, name: 'D', phone: '9844444444', agent: 'Karan', status: 'Open', need: 'Badges', day: '2027-01-02', msgs: [] },
  { id: 3, name: 'G', phone: '9888888888', agent: 'Jasmeet', status: 'Open', need: 'Mugs', day: '2026-12-15', msgs: [] },
  { id: 4, name: 'H', phone: '9899999999', agent: 'Jasmeet', status: 'Open', need: '', day: '', msgs: [] },
];

// Dropdown options: All Agents + each agent + Unassigned + Admin-held.
const admin = adCompute(leads, followups, users, 'Admin', 'Tarun', now);
const opts = adSelOptions(admin).map(o => o.value);
ok(JSON.stringify(opts) === JSON.stringify(['', 'Jasmeet', 'Karan', '__unassigned', '__adminheld']),
  'admin dropdown: All Agents, each agent, Unassigned, Admin-held');
ok(adValidSel(admin, 'Nobody') === '', 'unknown selection falls back to All Agents');
ok(adValidSel(admin, '__unassigned') === '__unassigned', 'Unassigned selection stays valid');

// Selecting one agent filters cards, totals badges and pending follow-ups.
const j = adApplySelection(admin, 'Jasmeet');
ok(j.cards.length === 1 && j.cards[0].agent === 'Jasmeet', 'one agent card when Jasmeet selected');
ok(j.totals.total === 3 && j.totals.matured === 1 && j.totals.lost === 1 &&
   j.totals.followups === 2 && j.totals.overdue === 1 && j.totals.dueToday === 1,
  'totals badges follow the selected agent');
ok(j.pending.length === 2 && j.pending.every(f => f.agent === 'Jasmeet'),
  'pending follow-ups filtered to selected agent');
const all = adApplySelection(admin, '');
ok(all.cards.length === 4 && all.totals.total === 6 && all.pending.length === 4,
  'All Agents shows every card and team totals');
const un = adApplySelection(admin, '__unassigned');
ok(un.cards.length === 1 && un.totals.total === 1 && un.pending.length === 1 &&
   un.pending[0].agent === 'Unassigned', 'Unassigned selection filters to unassigned work');
const held = adApplySelection(admin, '__adminheld');
ok(held.totals.total === 1 && held.pending.length === 0, 'Admin-held selection filters to admin-held leads');

// Non-admin: selection can never widen beyond their own row.
const mine = adCompute(leads, followups, users, 'Agent', 'Jasmeet', now);
const mineView = adApplySelection(mine, 'Karan');
ok(mineView.cards.length === 1 && mineView.cards[0].agent === 'Jasmeet' &&
   mineView.pending.every(f => f.agent === 'Jasmeet'),
  'agent cannot select another agent (own row only)');

// History: full timeline for one agent, all types, latest first.
const hist = adHistory(leads, followups, chats, 'Jasmeet', '', '', now, { Tarun: 1 });
ok(hist.leads.length === 3 && hist.followups.length === 3 && hist.chatCount === 3,
  'history includes leads, follow-ups (incl. done) and chats for the agent');
ok(hist.successful === 1, 'successful chats counted');
ok(hist.items.length === 9 && hist.items.every((it, i, a) => i === 0 || a[i - 1].sort >= it.sort),
  'timeline merged and sorted latest first');
ok(hist.items.some(it => it.type === 'lead' && it.lead.notes === 'Called once' && it.status === 'New'),
  'lead history carries status, requirement and notes');
ok(hist.items.some(it => it.type === 'followup' && it.note === 'Call A' && it.overdue),
  'follow-up history carries note, due and overdue state');

// Date range actually filters every type.
const ranged = adHistory(leads, followups, chats, 'Jasmeet', '2027-01-01', '2027-01-02', now, { Tarun: 1 });
ok(ranged.leads.length === 2 && ranged.followups.length === 2 && ranged.chatCount === 1,
  'agFrom/agTo range filters leads, follow-ups and chats');
ok(ranged.undatedChats === 1, 'undated chats hidden (and counted) while a range is set');
const oneDay = adHistory(leads, followups, chats, '', '2027-01-02', '2027-01-02', now, { Tarun: 1 });
ok(oneDay.leads.length === 4 && oneDay.chatCount === 2, 'All Agents history for a single day');
const unHist = adHistory(leads, followups, chats, '__unassigned', '', '', now, { Tarun: 1 });
ok(unHist.leads.length === 1 && unHist.followups.length === 1 && unHist.chatCount === 0,
  'Unassigned history only unassigned work');
const heldHist = adHistory(leads, followups, chats, '__adminheld', '', '', now, { Tarun: 1 });
ok(heldHist.leads.length === 1 && heldHist.leads[0].name === 'F', 'Admin-held history via admin names');
const karanHist = adHistory(leads, followups, chats, 'Karan', '', '', now, { Tarun: 1 });
ok(karanHist.items.every(it => (it.lead || it.followup || it.chat).agent === 'Karan'),
  'other agent history contains none of Jasmeet data');

// Report summary numbers come from the same filtered data as the timeline.
const repData = adCompute(ranged.leads, ranged.followups, users, 'Admin', 'Tarun', now);
const rep = adApplySelection(repData, 'Jasmeet');
ok(rep.totals.total === 2 && rep.totals.unattended === 1 && rep.totals.matured === 1 &&
   rep.totals.followups === 2 && rep.totals.overdue === 1 && rep.totals.dueToday === 1 &&
   rep.totals.conversion === 50, 'agent report summary matches date-filtered history');
// Empty range for Unassigned must report zeros, not fall back to All Agents.
const emptyUn = adHistory(leads, followups, chats, '__unassigned', '2026-01-01', '2026-01-31', now, { Tarun: 1 });
const emptyRep = adApplySelection(
  adCompute(emptyUn.leads, emptyUn.followups, users, 'Admin', 'Tarun', now), '__unassigned');
ok(emptyRep.totals.total === 0 && emptyRep.label === 'Unassigned',
  'empty Unassigned range reports zeros, not team totals');

// UI wiring: both dropdowns, synced persisted selection, escaping, labels.
for (const s of ['id="adAgentSel"', 'onchange="adPickAgent(this.value)"',
                 'id="agAgentSel"', 'onchange="agPickAgent(this.value)"',
                 "localStorage.getItem('pwc_ad_agent')",
                 "localStorage.setItem('pwc_ad_agent',_adSel)",
                 'window.adApplySel', 'renderAgentsView()',
                 'Agent Report', 'Chats / Customers', 'Successful',
                 'History — leads, follow-ups and chats, latest first',
                 'Open transcript', 'Showing: '])
  ok(html.includes(s), 'UI wiring: ' + s);
ok(html.includes("if(wrap)wrap.style.display=admin?'':'none'"),
  'non-admin agent gets no Agents-tab dropdown');
ok(html.includes('if(data.isAdmin){') && html.includes('picker='),
  'dashboard dropdown rendered for admin only');
ok((html.match(/class="logo"/g) || []).length === 1, 'exactly one logo block');
const agentsBlock = html.slice(html.indexOf('let selAgent=null'),
  html.indexOf("setTimeout(renderAgentsView,600)"));
ok(!/innerHTML=[^;]*\+(l\.name|c\.name|f\.name|sel|label)\b/.test(agentsBlock.replace(/esc\([^)]*\)/g, '')),
  'history rendering escapes user data (no raw name/label interpolation)');

// Reviewer fixes: IST parsing of date-only / space-separated naive times.
ok(adISTDay(adFuTime({ time: '2027-01-02' })) === '2027-01-02',
  'date-only time is IST midnight of that day');
ok(adFuTime({ time: '2027-01-02 00:30:00' }) === Date.parse('2027-01-02T00:30:00+05:30'),
  'space-separated naive time parsed as IST, not browser timezone');
ok(adISTDay(adFuTime({ time: '2027-01-01T19:00:00Z' })) === '2027-01-02',
  'UTC evening timestamp lands on next IST day');
// Transcript opener must exist (was deleted in ade9d53) with isolation guard.
ok(html.includes('function openTranscript(i)'), 'openTranscript defined for history chat click');
ok(html.includes("if(!agIsAdmin()&&String(c.agent||'').trim()&&String(c.agent).trim()!==me)return;"),
  'non-admin cannot open another agent transcript');
// Signed-out / empty user must never fall through to All Agents history.
ok(html.includes("if(!me){host.innerHTML='<p"), 'empty user shows sign-in message, not all-agent history');
// Stored selection is never cleared by a render before data loads.
ok(html.includes('_agLoaded&&selAgent') && html.includes('names.indexOf(selAgent)<0'),
  'stale selection reset only after data loads, persisted choice survives refresh');
ok(html.includes('The From date is after the To date'), 'inverted date range shows a clear message');

console.log('\nAll ' + n + ' agent-report tests passed.');
