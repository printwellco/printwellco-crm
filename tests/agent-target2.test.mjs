// Agent Target Business (30 days): manual admin target + presets,
// auto-sync matured achieved (CRM leads + attributable Shopify orders,
// no double count), pro-rata period target, daily short/plus pace,
// achievement graph. Run: node tests/agent-target2.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dbjs = readFileSync(new URL('../api/db.js', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

const start = html.indexOf('/*agent-target2-pure-start*/');
const end = html.indexOf('/*agent-target2-pure-end*/');
ok(start > 0 && end > start, 'target2 pure block present');
const pure = html.slice(start, end);
const { agAchieved, agPeriodDays, agProRata, agDailyPace, agGraphSeries } =
  new Function(pure + ';return {agAchieved,agPeriodDays,agProRata,agDailyPace,agGraphSeries};')();

// --- Pro-rata: 7-day and 30-day wording values ---
ok(agProRata(300000, 7) === 70000, 'Rs 3 lakh / 30 days -> 7-day pro-rata Rs 70,000');
ok(agProRata(250000, 7) === 58333, 'Rs 2.5 lakh -> 7-day pro-rata Rs 58,333');
ok(agProRata(300000, 30) === 300000, '30-day period = full target');
ok(agProRata(300000, 90) === 900000, '90-day period = 3x target');
ok(agProRata(0, 7) === 0, 'no target -> pro-rata 0');
ok(agPeriodDays('2027-01-01', '2027-01-07', '2027-01-07', '') === 7, 'custom 7 days inclusive');
ok(agPeriodDays('', '', '2027-01-02', '2026-12-04') === 30, 'all time from earliest lead');
ok(agPeriodDays('', '', '2027-01-02', '2020-01-01') === 90, 'all time capped at 90 days');
ok(agPeriodDays('', '', '2027-01-02', '') === 30, 'all time no leads defaults 30');

// --- Attribution / no double count ---
const leads = [
  { id: 1, phone: '+91 98111 11111', email: 'a@x.in', agent: 'Mansi', status: 'Order Confirmed', value: 50000, lead_date: '2027-01-01' },
  { id: 2, phone: '9822222222', email: 'b@x.in', agent: 'Mansi', status: 'In Conversation', value: 0, lead_date: '2027-01-01' },
  { id: 3, phone: '9833333333', email: 'c@x.in', agent: 'Gagan', status: 'Delivered', value: 20000, lead_date: '2027-01-02' },
  { id: 4, phone: '9844444444', email: 'd@x.in', agent: 'Mansi', status: 'New', value: 99999, lead_date: '2027-01-02' },
];
const orders = [
  // Same business as matured lead 1 (same phone + amount): NOT counted again.
  { id: 11, order_no: '#1', phone: '9811111111', email: '', total: 50000, payment: 'PAID', fulfilment: 'FULFILLED', order_date: '2027-01-01' },
  // Matched to non-matured lead 2 by email: counts for Mansi.
  { id: 12, order_no: '#2', phone: '', email: 'B@x.in', total: 30000, payment: 'PAID', fulfilment: '', order_date: '2027-01-02' },
  // Unmatched: counts for nobody.
  { id: 13, order_no: '#3', phone: '9899999999', email: 'z@x.in', total: 77777, payment: 'PAID', fulfilment: '', order_date: '2027-01-02' },
  // Refunded matched order: excluded.
  { id: 14, order_no: '#4', phone: '9822222222', email: '', total: 11111, payment: 'REFUNDED', fulfilment: '', order_date: '2027-01-02' },
  // Duplicate row of order 12: counted once.
  { id: 12, order_no: '#2', phone: '', email: 'b@x.in', total: 30000, payment: 'PAID', fulfilment: '', order_date: '2027-01-02' },
  // Repeat/additional business for matured customer, different amount: counts.
  { id: 15, order_no: '#5', phone: '9811111111', email: '', total: 10000, payment: 'PAID', fulfilment: '', order_date: '2027-01-02' },
];
const m = agAchieved('Mansi', leads, orders, '2027-01-01', '2027-01-07');
ok(m.leadAmount === 50000 && m.leadCount === 1, 'CRM matured lead counted once');
ok(m.orderAmount === 40000 && m.orderCount === 2, 'Shopify matched orders counted, no double count, refund/unmatched/dupe excluded');
ok(m.amount === 90000 && m.count === 3, 'achieved total = leads + orders');
const g = agAchieved('Gagan', leads, orders, '2027-01-01', '2027-01-07');
ok(g.amount === 20000 && g.count === 1, 'other agent only own matured');
const day1 = agAchieved('Mansi', leads, orders, '2027-01-01', '2027-01-01');
ok(day1.amount === 50000 && day1.count === 1, 'date range filters achieved');

// --- Daily short / plus ---
const short = agDailyPace(310000, 50000, '2027-01-10');
ok(short.expected === 100000 && short.status === 'short' && short.diff === -50000,
  'daily: expected till today and Short by amount');
ok(short.remainingDays === 21 && short.remaining === 260000 &&
  short.pacePerDay === Math.ceil(260000 / 21), 'daily: remaining pace per day');
const plus = agDailyPace(310000, 150000, '2027-01-10');
ok(plus.status === 'plus' && plus.diff === 50000, 'daily: Plus amount');
ok(agDailyPace(0, 5000, '2027-01-10').status === 'none', 'daily: no target neutral');
const lastDay = agDailyPace(300000, 250000, '2027-01-31');
ok(lastDay.remainingDays === 0 && lastDay.pacePerDay === 50000,
  'daily: last day pace = full remaining');

// --- Graph series ---
const series = agGraphSeries('Mansi', leads, orders, '2027-01-01', '2027-01-07', '2027-01-07', 70000);
ok(series.length === 7, 'graph: one point per day');
ok(series[0].achieved === 50000 && series[6].achieved === 90000,
  'graph: cumulative achieved');
ok(series[6].expected === 70000 && series[0].expected === 10000,
  'graph: expected pace line ends at period target');

// --- UI wiring ---
for (const needle of [
  'Target Business (30 days)', '₹2.5 lakh', '₹3 lakh',
  'next 7 days target', '30-day target', 'Daily view — this month till today',
  'Short by', 'Plus ', 'required pace', 'per day',
  'Achieved breakdown (auto-synced)', 'Shopify orders',
  'never counted twice', 'Achievement graph', '% achieved',
  'agPresetTarget', "fetch('/api/db?table=crm_orders')",
  "'crm_orders'", 'AG_ORDERS',
  'read-only; only the admin can change it',
]) ok(html.includes(needle), 'UI wiring: ' + needle);
ok((html.match(/Target Business \(30 days\)/g) || []).length >= 4,
  'Target Business prominent in Settings create/edit, agent card and report');
ok(html.includes("document.getElementById('newagtarget').value=250000") &&
   html.includes("document.getElementById('newagtarget').value=300000"),
  'Settings create presets set manual entry field');
ok(html.includes('id="agTgtAmt"') && html.includes('agSaveTarget('),
  'Agents report manual entry + save end-to-end wiring');
// Admin-only server enforcement + 5s probe already cover users/orders/leads.
ok(/crm_users:\s*\{\s*adminOnlyWrite: true/.test(dbjs),
  'server: crm_users adminOnlyWrite (agent cannot edit own target)');
ok(dbjs.includes('sanitizeAssignRights') && dbjs.includes('target_amount'),
  'server: target sanitised and mirrored');
ok(dbjs.includes("sync=probe") || dbjs.includes('syncProbe'),
  'server: 5s sync probe present');
ok(dbjs.includes("crm_orders?select=id,order_no,payment,fulfilment,total"),
  'server: probe hashes orders so achieved refreshes within ~5s');

// Reviewer fixes: reversed custom range + Save Target preserves assign.
ok(agPeriodDays('2027-01-10', '2027-01-01', '2027-01-15', '') === 10,
  'reversed custom range counts the same 10 days');
ok(agAchieved('A', [{ agent: 'A', status: 'Delivered', value: 5000,
  lead_date: '2027-01-05' }], [], '2027-01-10', '2027-01-01').amount === 5000,
  'reversed custom range still counts achieved inside it');
ok(html.includes('_rights.assign=assignOf(_u)'),
  'Save Target preserves department/weight/daily cap (no rights wipe)');

console.log('ALL', n, 'agent-target2 checks passed');
