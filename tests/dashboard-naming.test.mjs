// Dashboard naming (Tarun, 2027-01-02): topmost heading is always
// "Business Dashboard"; the analytics card below is role-based —
// admin "Admin Dashboard", agent "<own name> Dashboard", signed-out
// neutral "My Dashboard" (no other name leaks).
// Run: node tests/dashboard-naming.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };

// --- Top heading: Business Dashboard for everyone ---
ok(html.includes('<div class="top"><div><h1>Business Dashboard</h1>'),
  'initial top heading is Business Dashboard');
ok(html.includes("titles={dashboard:'Business Dashboard'"),
  'showView dashboard title is Business Dashboard (not plain Dashboard)');
ok(!html.includes("dashboard:'Dashboard'"), 'plain Dashboard view title gone');
ok(!html.includes('Welcome, Tarun') && !html.includes("'Welcome, '+"),
  'login/session no longer overwrites top heading with a Welcome name');
ok((html.match(/h1\.textContent='Business Dashboard'/g) || []).length >= 2,
  'login and session-restore both set top heading to Business Dashboard');

// --- Analytics card: role-based heading, neutral signed-out default ---
ok(html.includes('<div class="card" id="analytics"><h3 id="dashboardRoleTitle">My Dashboard</h3>'),
  'analytics card heading has role-title id with neutral My Dashboard default');
ok(!html.includes('<h3>Business Dashboard</h3>'),
  'analytics card no longer titled Business Dashboard');
ok(html.indexOf('<h1>Business Dashboard</h1>') < html.indexOf('id="dashboardRoleTitle"'),
  'Business Dashboard heading sits above the role dashboard card');

// --- Role title logic, exercised directly from the helpers block ---
const helpersSrc = html.slice(html.indexOf('/*crm-helpers-start*/'),
  html.indexOf('/*crm-helpers-end*/'));
const H = new Function(helpersSrc + ';return {esc,dashboardRoleTitle,paintDashboardTitles};')();

ok(H.dashboardRoleTitle('Admin', 'Tarun') === 'Admin Dashboard',
  'admin sees Admin Dashboard');
ok(H.dashboardRoleTitle('Admin', '') === 'Admin Dashboard',
  'admin label does not depend on a name');
ok(H.dashboardRoleTitle('Agent', 'Mansi') === 'Mansi Dashboard',
  'agent Mansi sees Mansi Dashboard');
ok(H.dashboardRoleTitle('Agent', 'Gagan') === 'Gagan Dashboard',
  'agent Gagan sees Gagan Dashboard');
ok(!H.dashboardRoleTitle('Agent', 'Mansi').includes('Gagan') &&
   !H.dashboardRoleTitle('Agent', 'Gagan').includes('Mansi'),
  "an agent never sees another agent's name in the title");
ok(H.dashboardRoleTitle('Agent', '  Mansi  ') === 'Mansi Dashboard',
  'agent name is trimmed');
ok(H.dashboardRoleTitle('', '') === 'My Dashboard' &&
   H.dashboardRoleTitle(null, null) === 'My Dashboard' &&
   H.dashboardRoleTitle(undefined, 'Mansi') === 'My Dashboard',
  'signed-out/unknown session gets neutral My Dashboard, no name leak');
ok(H.dashboardRoleTitle('Agent', '') === 'My Dashboard',
  'agent with no session name gets neutral label');
ok(H.dashboardRoleTitle('SomethingElse', 'Mansi') === 'My Dashboard',
  'unknown role gets neutral label, no name leak');
const payload = '<img src=x onerror="alert(1)">';
ok(H.dashboardRoleTitle('Agent', payload) ===
   '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; Dashboard',
  'agent name is esc()-escaped (stored XSS cannot break out)');
ok(!H.dashboardRoleTitle('Agent', payload).includes('<img'),
  'no raw markup from agent name reaches the heading');

// --- Painter wiring: session user only, never hard-coded names ---
ok(helpersSrc.includes("localStorage.getItem('pwc_role')") &&
   helpersSrc.includes("localStorage.getItem('pwc_user')"),
  'painter reads role/name from the signed-in session user');
ok(helpersSrc.includes("card.innerHTML=dashboardRoleTitle(role,name)"),
  'painter writes the escaped role title into the card heading');
ok(!html.includes('Mansi') && !html.includes('Gagan'),
  'no agent name hard-coded anywhere in index.html');
ok(html.includes("localStorage.removeItem('pwc_user')") &&
   html.includes("localStorage.removeItem('pwc_role')"),
  'confirmed signed-out session clears stale identity before painting');
ok((html.match(/paintDashboardTitles\(\)/g) || []).length >= 4,
  'painter wired into login, session restore, signed-out and showView');
ok(html.indexOf('window._crmView=v;') <
   html.indexOf('paintDashboardTitles();', html.indexOf('window._crmView=v;')),
  'showView paints after _crmView updates (other tab titles not overwritten)');

// --- Painter behaviour with a stubbed DOM/localStorage ---
function paintWith(role, name, view) {
  const card = { innerHTML: '' };
  const h1 = { textContent: '' };
  const store = { pwc_role: role, pwc_user: name };
  const fn = new Function('document', 'localStorage', 'window',
    helpersSrc + ';paintDashboardTitles();');
  fn({ getElementById: id => (id === 'dashboardRoleTitle' ? card : null),
       querySelector: sel => (sel === '.top h1' ? h1 : null),
       addEventListener: () => {} },
     { getItem: k => (k in store ? store[k] : null) },
     { _crmView: view });
  return { card: card.innerHTML, h1: h1.textContent };
}
let r = paintWith('Admin', 'Tarun', 'dashboard');
ok(r.h1 === 'Business Dashboard' && r.card === 'Admin Dashboard',
  'admin on dashboard: Business Dashboard on top, Admin Dashboard card');
r = paintWith('Agent', 'Mansi', 'dashboard');
ok(r.h1 === 'Business Dashboard' && r.card === 'Mansi Dashboard',
  'agent on dashboard: Business Dashboard on top, own-name card');
r = paintWith('', '', 'dashboard');
ok(r.h1 === 'Business Dashboard' && r.card === 'My Dashboard',
  'signed-out: Business Dashboard on top, neutral card');
r = paintWith('Agent', 'Mansi', 'inbox');
ok(r.h1 === '' && r.card === 'Mansi Dashboard',
  'painter never overwrites another view heading (inbox title safe)');

// --- Nav stays usable; one logo; English only ---
ok(html.includes('data-view="dashboard"') &&
   html.includes('>▦ Dashboard</a>') &&
   html.includes('>Dashboard</button>'),
  'desktop/mobile nav item stays short Dashboard (no overflow)');
ok((html.match(/class="logo"/g) || []).length === 1, 'exactly one logo block');
ok(!/\b\d{10}\b/.test(helpersSrc.slice(helpersSrc.indexOf('Dashboard naming'))),
  'no phone number in dashboard-naming code');

console.log('ALL DASHBOARD NAMING TESTS PASSED (' + n + ' checks)');
