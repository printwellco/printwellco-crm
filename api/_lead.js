// Shared Meta lead import: used by the leadgen webhook and the admin backfill.
// Dedupe key is the Meta leadgen id (crm_leads.source_lead_id, UNIQUE).
import crypto from 'node:crypto';
import { sb, maskPhone } from './_lib.js';

export function normalizePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return '+91' + d;
  if (d.length === 12 && d.startsWith('91')) return '+' + d;
  if (d.length > 10) return '+' + d;
  return String(raw || '').trim();
}

// Department + weighted-equal assignment (Tarun 2 Jan 2027).
// Admin (Tarun) NEVER gets a lead: no eligible agent => Unassigned ('').
// Agent settings live in crm_users.rights.assign {department, weight,
// daily_cap} as JSON string (same form as edit-rights; no migration).
// Department match first (hoodie lead -> Hoodies agent), then the agent
// with the lowest (today's assigned leads / weight) wins, so equal weights
// split evenly (10 leads/3 agents ~3-4 each, 50 ~16-17 each) and a higher
// weight takes proportionally more (e.g. weight 3 vs 1/1 of 25 leads -> 15
// vs 5/5). Daily cap (0 = unlimited) is respected; all capped => ''.
export const DEPARTMENTS = ['Hoodies','T-shirts','Joining Kits','Magnetic Badges','Corporate Gifting','General'];
export function detectDepartment(text) {
  const t = String(text || '').toLowerCase();
  if (/hoodie/.test(t)) return 'Hoodies';
  if (/joining|welcome kit|employee kit/.test(t)) return 'Joining Kits';
  if (/magnetic|name badge|badge/.test(t)) return 'Magnetic Badges';
  if (/t-?shirt|tee\b/.test(t)) return 'T-shirts';
  if (/corporate|gifting|gift/.test(t)) return 'Corporate Gifting';
  return 'General';
}
export function agentAssignSettings(u) {
  let rights = (u && u.rights) || {};
  if (typeof rights === 'string') { try { rights = JSON.parse(rights); } catch { rights = {}; } }
  const a = (rights && typeof rights === 'object' && rights.assign) || {};
  const weight = Math.min(100, Math.max(0.1, Number(a.weight) || 1));
  const cap = Math.max(0, Math.floor(Number(a.daily_cap) || 0));
  const department = DEPARTMENTS.includes(a.department) ? a.department : 'General';
  return { department, weight, daily_cap: cap };
}
export function chooseAgent(agents, counts, department, capCounts) {
  // agents: [{name, department, weight, daily_cap}] in id order.
  // counts = workload score (open assigned leads); capCounts = leads
  // assigned today (daily-cap check). They differ during backfill of old
  // unassigned leads: fairness uses total open workload, the cap uses
  // today's assignments only. Defaults keep the original behaviour.
  const cap = capCounts || counts;
  let pool = agents.filter(a => !a.daily_cap || (cap[a.name] || 0) < a.daily_cap);
  if (!pool.length) return '';
  const dept = pool.filter(a => a.department === department);
  if (dept.length) pool = dept;
  else {
    const general = pool.filter(a => a.department === 'General');
    if (general.length && department !== 'General') pool = general;
  }
  let best = pool[0], bestScore = Infinity;
  for (const a of pool) {
    const score = (counts[a.name] || 0) / a.weight;
    if (score < bestScore - 1e-9) { best = a; bestScore = score; }
  }
  return best.name;
}
function istDayStartUtc() {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600 * 1000).toISOString();
}
// Cap-consuming backlog assignments recorded today (see distributor).
// Returns {agentName: count}; best-effort, {} on any read failure.
async function readCapLedger(dayStart) {
  const out = {};
  try {
    const led = await sb('crm_audit_log?select=detail' +
      '&action=eq.distribute_cap_ledger&created_at=gte.' +
      encodeURIComponent(dayStart) + '&limit=500');
    if (led.ok && Array.isArray(led.body)) {
      for (const row of led.body) {
        const per = (row.detail && row.detail.perAgent) || {};
        for (const [name, n] of Object.entries(per)) {
          if (Number(n) > 0) out[name] = (out[name] || 0) + Number(n);
        }
      }
    }
  } catch { /* best-effort */ }
  return out;
}
export async function pickAgent(contextText) {
  const r = await sb('crm_users?select=name,role,rights&order=id.asc');
  const users = Array.isArray(r.body) ? r.body : [];
  const agents = users.filter(u => u.role === 'Agent')
    .map(u => ({ name: u.name, ...agentAssignSettings(u) }));
  if (!agents.length) return ''; // never the admin
  const today = await sb('crm_leads?select=agent&created_at=gte.' + encodeURIComponent(istDayStartUtc()) + '&limit=2000');
  const counts = {};
  for (const row of (Array.isArray(today.body) ? today.body : [])) {
    if (row.agent) counts[row.agent] = (counts[row.agent] || 0) + 1;
  }
  // Backlog assigned today also counts against the daily cap, so a new
  // lead cannot push an agent past cap after a distribution filled it.
  const ledger = await readCapLedger(istDayStartUtc());
  for (const [name, n] of Object.entries(ledger))
    counts[name] = (counts[name] || 0) + n;
  return chooseAgent(agents, counts, detectDepartment(contextText));
}

// ---- Unassigned-work distribution (new-agent fix, 2 Jan 2027) ------------
// Root cause of "new agent login is empty": agent scope is own-name only
// (api/db.js), and nothing ever assigned the existing Unassigned backlog
// (181 leads) when an agent was created or first signed in. This planner
// distributes that backlog across ALL current agents by department match,
// then priority weight against open workload, respecting the daily cap
// (cap counts today's assignments, including this run). Admin never gets
// work; rows held by an admin or a removed/unknown name count as
// unassigned. Linked follow-ups/chats follow their lead's agent (phone
// match) so an agent never gets a lead without its reminder, or a chat
// for another agent's customer. Pure function: fully unit-tested.
const CLOSED_LEAD = ['lost', 'order confirmed', 'order confirm', 'delivered', 'closed'];
const CLOSED_CART = ['converted', 'cancelled', 'expired'];
const last10Of = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const identityOf = (v) => {
  const raw = String(v || '').trim();
  if (/^(fb|ig):/.test(raw)) return raw;
  const ch = raw.match(/\((fb:[A-Za-z0-9._-]+|ig:[A-Za-z0-9._-]+)\)/);
  if (ch) return ch[1];
  const d = last10Of(raw);
  return d.length === 10 ? d : '';
};
export function planUnassignedDistribution(input = {}) {
  const agents = Array.isArray(input.agents) ? input.agents : [];
  const agentNames = new Set(agents.map(a => a.name));
  const workload = { ...(input.workload || {}) };
  const capCounts = { ...(input.todayCounts || {}) };
  const out = { leads: [], followups: [], chats: [], carts: [],
    remaining: { leads: 0, followups: 0, chats: 0, carts: 0 } };
  if (!agents.length) {
    out.remaining = {
      leads: (input.leads || []).length, followups: (input.followups || []).length,
      chats: (input.chats || []).length, carts: (input.carts || []).length };
    return out;
  }
  const isFree = (row) => !agentNames.has(String((row && row.agent) || '').trim());
  const bump = (name, cap = true) => {
    workload[name] = (workload[name] || 0) + 1;
    if (cap) capCounts[name] = (capCounts[name] || 0) + 1;
  };
  // Leads: open first, newest first (fresh leads are worth most when a cap
  // limits the run); closed/lost last so they never eat cap ahead of work.
  const leads = (Array.isArray(input.leads) ? input.leads : []).filter(isFree)
    .slice().sort((a, b) => {
      const ca = CLOSED_LEAD.includes(String(a.status || '').trim().toLowerCase()) ? 1 : 0;
      const cb = CLOSED_LEAD.includes(String(b.status || '').trim().toLowerCase()) ? 1 : 0;
      return ca - cb || (Number(b.id) || 0) - (Number(a.id) || 0);
    });
  const leadAgentByPhone = new Map();
  // Already-assigned leads anchor their follow-ups/chats. The caller passes
  // input.anchors restricted to system/Meta/admin-created leads (reviewer
  // fix): an agent-created lead with another customer's phone must never
  // pull that customer's chat/follow-ups to its creator (same eligibility
  // rule as webhook echo credit). Without anchors, derive from leads.
  const anchorRows = Array.isArray(input.anchors) ? input.anchors
    : (Array.isArray(input.leads) ? input.leads : []);
  const unassignedLeadByPhone = new Set();
  for (const l of anchorRows) {
    const a = String(l.agent || '').trim();
    const idn = identityOf(l.phone);
    if (!idn) continue;
    if (a && agentNames.has(a)) {
      if (!leadAgentByPhone.has(idn)) leadAgentByPhone.set(idn, a);
    } else {
      // Eligible lead sits Unassigned (or admin/removed-held): its
      // follow-ups are Unassigned too, never left on a stale agent and
      // never standalone-assigned away from the lead (reviewer fix).
      // If the lead itself is distributed below, the assigned anchor
      // wins and the follow-up follows it in the same plan.
      unassignedLeadByPhone.add(idn);
    }
  }
  // Preserve NULL agent exactly: PostgREST agent=eq. matches '' only, never
  // NULL, so a null-agent row planned with from='' would never assign.
  const fromOf = (row) => row.agent == null ? null : String(row.agent);
  for (const l of leads) {
    const dept = detectDepartment([l.campaign, l.requirement, l.form].join(' '));
    const name = chooseAgent(agents, workload, dept, capCounts);
    if (!name) { out.remaining.leads++; continue; }
    out.leads.push({ id: l.id, agent: name, from: fromOf(l) });
    bump(name);
    const idn = identityOf(l.phone);
    if (idn && !leadAgentByPhone.has(idn)) leadAgentByPhone.set(idn, name);
  }
  // Abandoned carts (only stuck/due ones are passed in by the caller):
  // same engine; a cart counts against workload + cap like a lead.
  const cartAgentByPhone = new Map();
  for (const c of (Array.isArray(input.carts) ? input.carts : [])) {
    if (!isFree(c) || CLOSED_CART.includes(String(c.status || '').toLowerCase())) continue;
    const dept = detectDepartment(c.item_summary || '');
    const name = chooseAgent(agents, workload, dept, capCounts);
    if (!name) { out.remaining.carts++; continue; }
    out.carts.push({ id: c.id, agent: name, from: c.agent == null ? null : String(c.agent) });
    bump(name);
    const idn = identityOf(c.phone);
    if (idn) cartAgentByPhone.set(idn, name);
  }
  // Pending follow-ups: the agent ALWAYS follows the linked lead/cart
  // agent when the customer matches (no double cap count — it is the
  // same work), even when the stored name is the admin (Tarun) or a
  // different valid agent left over from before a lead reassignment
  // (2 Jan bug: leads showed Mansi/Gagan, follow-ups still Tarun).
  // Standalone follow-ups with no linked lead go through the engine
  // when unassigned/admin-held/orphaned, and count once. A standalone
  // follow-up already with a valid agent is left alone. Done
  // follow-ups are history and never move.
  const followups = (Array.isArray(input.followups) ? input.followups : [])
    .filter(f => !f.done)
    .slice().sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
  for (const f of followups) {
    const idn = identityOf(f.phone) || identityOf(f.name);
    const linked = idn && (leadAgentByPhone.get(idn) || cartAgentByPhone.get(idn));
    if (linked) {
      if (String(f.agent || '').trim() !== linked)
        out.followups.push({ id: f.id, agent: linked, from: fromOf(f) });
      continue;
    }
    if (idn && unassignedLeadByPhone.has(idn)) {
      if (String(f.agent || '').trim() !== '')
        out.followups.push({ id: f.id, agent: '', from: fromOf(f) });
      continue;
    }
    if (!isFree(f)) continue;
    const name = chooseAgent(agents, workload,
      detectDepartment(f.note || ''), capCounts);
    if (!name) { out.remaining.followups++; continue; }
    out.followups.push({ id: f.id, agent: name, from: fromOf(f), standalone: true });
    bump(name);
  }
  // Open chats: follow the customer's lead/cart agent; standalone chats
  // use workload only (daily cap is a lead cap — a waiting customer chat
  // must always get an owner, and unassigned chats stay claimable anyway).
  const chatAgentByIdentity = new Map();
  for (const c of (Array.isArray(input.chats) ? input.chats : [])) {
    if (!isFree(c) || String(c.status || '').toLowerCase() === 'closed') continue;
    const idn = identityOf(c.phone);
    // Duplicate chat rows for one customer must land with ONE agent:
    // messages are scoped by phone, so splitting duplicates would give
    // two agents the same customer's thread.
    const linked = idn && (leadAgentByPhone.get(idn) || cartAgentByPhone.get(idn) ||
      chatAgentByIdentity.get(idn));
    const name = linked || chooseAgent(agents, workload,
      detectDepartment(c.last_message || ''), {});
    if (!name) { out.remaining.chats++; continue; }
    out.chats.push({ id: c.id, agent: name, from: fromOf(c) });
    if (idn && !chatAgentByIdentity.has(idn)) chatAgentByIdentity.set(idn, name);
    if (!linked) bump(name, false);
  }
  return out;
}

// Apply the plan with guarded updates: every PATCH re-checks the old agent
// value, so two simultaneous logins/creates can never double-assign or
// steal a row another run just claimed. Counts come from returned rows.
async function applyAssignments(table, rows, extra = {}) {
  const groups = new Map();
  for (const r of rows) {
    const key = r.agent + '\u0000' + (r.from === null ? '\u0001null' : r.from);
    if (!groups.has(key)) groups.set(key, { agent: r.agent, from: r.from, ids: [] });
    groups.get(key).ids.push(r.id);
  }
  const doneIds = new Set();
  for (const g of groups.values()) {
    for (let i = 0; i < g.ids.length; i += 100) {
      const ids = g.ids.slice(i, i + 100).join(',');
      const guard = g.from === null ? '&agent=is.null'
        : '&agent=eq.' + encodeURIComponent(g.from);
      const r = await sb(table + '?id=in.(' + ids + ')' + guard, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ agent: g.agent, ...extra }),
      });
      if (r.ok && Array.isArray(r.body)) r.body.forEach(row => doneIds.add(row.id));
    }
  }
  return doneIds;
}

// Distribute all unassigned work to current agents. Called when an agent
// is created, when assignment settings change, and on every (non-preview)
// login — so an agent created before this fix (Mansi) gets the backlog on
// her next sign-in with no admin step. Idempotent: assigned leads are
// never touched; a pending follow-up whose stored agent differs from
// its lead's agent is synced to the lead agent. Best-effort: callers
// must not fail login/create on this.
export async function distributeUnassignedWork(nowMs = Date.now()) {
  const zero = { leads: 0, followups: 0, chats: 0, carts: 0,
    remaining: { leads: 0, followups: 0, chats: 0, carts: 0 } };
  const usersR = await sb('crm_users?select=name,role,rights&order=id.asc&limit=200');
  const users = Array.isArray(usersR.body) ? usersR.body : [];
  const agents = users.filter(u => u.role === 'Agent' && String(u.name || '').trim())
    .map(u => ({ name: String(u.name).trim(), ...agentAssignSettings(u) }));
  if (!agents.length) return zero;
  const agentNames = new Set(agents.map(a => a.name));
  const [leadsR, fuR, chatsR, cartsR] = await Promise.all([
    sb('crm_leads?select=id,agent,status,phone,campaign,requirement,form,created_at,created_by,source,source_lead_id&order=id.desc&limit=2000'),
    sb('crm_followups?select=id,agent,phone,name,note,time,done&done=eq.false&order=id.desc&limit=2000'),
    sb('crm_chats?select=id,agent,phone,status,last_message&order=id.desc&limit=1000'),
    // Table exists only after sql/006; a missing table must not block leads.
    sb('crm_abandoned_carts?select=id,agent,status,followup_status,followup_id,phone,item_summary,abandoned_at,checkout_id,customer_name,email,cart_value&order=id.desc&limit=1000'),
  ]);
  const leads = Array.isArray(leadsR.body) ? leadsR.body : [];
  const followups = Array.isArray(fuR.body) ? fuR.body : [];
  const chats = Array.isArray(chatsR.body) ? chatsR.body : [];
  const allCarts = Array.isArray(cartsR.body) ? cartsR.body : [];
  // Only carts the +35min engine already failed on (no_agent/failed) or
  // that are past due: assigning a fresh cart early would flip its status
  // and block Kiara's +30-minute message in the cart tick.
  const carts = allCarts.filter(c =>
    !agentNames.has(String(c.agent || '').trim()) &&
    !CLOSED_CART.includes(String(c.status || '').toLowerCase()) &&
    (['no_agent', 'failed'].includes(String(c.followup_status || '')) ||
     Date.parse(c.abandoned_at || '') <= nowMs - 35 * 60 * 1000));
  const workload = {}, todayCounts = {};
  const dayStart = istDayStartUtc();
  for (const l of leads) {
    const a = String(l.agent || '').trim();
    if (!agentNames.has(a)) continue;
    if (!CLOSED_LEAD.includes(String(l.status || '').trim().toLowerCase()))
      workload[a] = (workload[a] || 0) + 1;
    if (String(l.created_at || '') >= dayStart)
      todayCounts[a] = (todayCounts[a] || 0) + 1;
  }
  // Daily-cap ledger (reviewer fix): todayCounts above only sees leads
  // CREATED today, so old backlog assigned this morning would not count
  // on the next login and each re-login could hand out another cap-full
  // batch the same day. Every distribution records its cap-consuming
  // backlog assignments (old leads, standalone follow-ups, carts whose
  // lead was not newly created) in crm_audit_log; read today's back here.
  // Best-effort: a missing/unreadable audit table degrades to the old
  // behaviour, never blocks distribution.
  const ledgerCounts = await readCapLedger(dayStart);
  for (const [name, n] of Object.entries(ledgerCounts)) {
    if (agentNames.has(name))
      todayCounts[name] = (todayCounts[name] || 0) + n;
  }
  // Anchor eligibility mirrors webhook echo credit: only Meta/admin/system
  // leads (or legacy Meta leads) may pull a customer's chat/follow-ups to
  // their agent; an agent-planted lead cannot.
  const anchors = leads.filter(l =>
    ['meta', 'admin', 'system'].includes(l.created_by) ||
    (l.source === 'Meta' && String(l.source_lead_id || '').trim()));
  const plan = planUnassignedDistribution(
    { agents, leads, followups, chats, carts, workload, todayCounts, anchors });
  const counts = { ...zero, remaining: plan.remaining, perAgent: {} };
  const ledger = (name) => { counts.perAgent[name] = (counts.perAgent[name] || 0) + 1; };
  const leadById = new Map(leads.map(l => [l.id, l]));
  const doneLeads = await applyAssignments('crm_leads', plan.leads);
  counts.leads = doneLeads.size;
  for (const a of plan.leads) {
    // Old backlog lead: not in the next run's created-today count, so ledger it.
    if (doneLeads.has(a.id) &&
        String((leadById.get(a.id) || {}).created_at || '') < dayStart) ledger(a.agent);
  }
  const doneFus = await applyAssignments('crm_followups', plan.followups);
  counts.followups = doneFus.size;
  for (const a of plan.followups) {
    // Standalone follow-ups consumed cap but create no lead row to count.
    if (a.standalone && doneFus.has(a.id)) ledger(a.agent);
  }
  // No updated_at bump on chats: assignment alone must not reset the
  // Kiara handoff auto-resume clock or reorder the inbox.
  counts.chats = (await applyAssignments('crm_chats', plan.chats)).size;
  // Carts: assign + create the lead/follow-up the +35 engine would have
  // created (dedupe markers identical to api/_abandoned-cart.js), so the
  // agent sees cart + lead + reminder together, never a bare cart row.
  const cartById = new Map(carts.map(c => [c.id, c]));
  for (const a of plan.carts) {
    const cart = cartById.get(a.id);
    if (!cart) continue;
    const guard = a.from === null ? '&agent=is.null'
      : '&agent=eq.' + encodeURIComponent(a.from);
    const claimed = await sb('crm_abandoned_carts?id=eq.' + a.id + guard, {
      method: 'PATCH', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ agent: a.agent, status: 'assigned',
        assigned_at: new Date(nowMs).toISOString(),
        updated_at: new Date(nowMs).toISOString() }),
    });
    if (!claimed.ok || !Array.isArray(claimed.body) || !claimed.body.length) continue;
    counts.carts++;
    let leadId = null, followupId = cart.followup_id || null, cartLedgered = false;
    try {
      const lead = await sb('crm_leads?on_conflict=source_lead_id', {
        method: 'POST',
        headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify({
          name: cart.customer_name || 'Abandoned cart customer',
          phone: cart.phone, email: cart.email || '', address: '',
          platform: 'Shopify', campaign: '', form: '',
          requirement: 'Abandoned cart: ' + (cart.item_summary || 'item'),
          notes: 'Abandoned checkout ' + cart.checkout_id,
          source: 'Abandoned Cart', created_by: 'system', status: 'New',
          agent: a.agent, value: cart.cart_value || 0,
          lead_date: new Date(nowMs).toISOString().slice(0, 10),
          source_lead_id: 'cart:' + cart.checkout_id }) });
      if (lead.ok && Array.isArray(lead.body) && lead.body[0]) leadId = lead.body[0].id;
      if (!followupId) {
        const marker = '[cart:' + cart.checkout_id + ']';
        const existing = await sb('crm_followups?select=id&note=ilike.*' +
          encodeURIComponent(marker) + '*&limit=1');
        followupId = Array.isArray(existing.body) && existing.body[0]
          ? existing.body[0].id : null;
        if (!followupId) {
          const fu = await sb('crm_followups', { method: 'POST', body: JSON.stringify({
            name: (cart.customer_name || 'Customer') + ' (' + cart.phone + ')',
            phone: cart.phone, agent: a.agent,
            time: new Date(nowMs).toISOString(), done: false,
            note: 'Abandoned cart follow-up: ' + (cart.item_summary || 'item') +
              ' ' + marker }) });
          followupId = fu.ok && Array.isArray(fu.body) && fu.body[0]
            ? fu.body[0].id : null;
        }
      }
      await sb('crm_abandoned_carts?id=eq.' + a.id, { method: 'PATCH',
        body: JSON.stringify({ ...(leadId ? { lead_id: leadId } : {}),
          ...(followupId ? { followup_id: followupId } : {}),
          followup_status: followupId ? 'assigned' : 'failed',
          updated_at: new Date(nowMs).toISOString() }) });
    } catch { /* cart is assigned and visible; lead/follow-up repair in tick */ }
    // A newly created cart lead (created today) counts itself on the next run;
    // a deduped/failed lead does not, so ledger the cart's cap use.
    if (!leadId && !cartLedgered) { ledger(a.agent); cartLedgered = true; }
  }
  if (Object.keys(counts.perAgent).length) {
    try {
      await sb('crm_audit_log', { method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ actor_email: 'system', actor_role: 'System',
          action: 'distribute_cap_ledger', table_name: 'crm_leads',
          record_id: null, detail: { perAgent: counts.perAgent } }) });
    } catch { /* best-effort; see ledger read above */ }
  }
  return counts;
}

const KNOWN = ['full_name', 'name', 'phone_number', 'whatsapp_number', 'email', 'street_address'];

export async function importMetaLead(lead) {
  // lead: Graph API object {id, created_time, platform, campaign_name, form_id, field_data[]}
  const f = {};
  for (const x of lead.field_data || []) f[x.name] = (x.values || [])[0] || '';
  const extras = Object.entries(f)
    .filter(([k, v]) => !KNOWN.includes(k) && v)
    .map(([k, v]) => k.replace(/_/g, ' ') + ': ' + v);
  const phone = normalizePhone(f.phone_number || f.whatsapp_number || '');
  const leadDate = (lead.created_time || new Date().toISOString()).slice(0, 10);
  // Same lead imported twice through different routes (Leads Center CSV
  // id vs Graph leadgen id) has different source_lead_id values, so the
  // unique index cannot catch it and the customer repeated on the agent
  // dashboard with two follow-ups. Same phone + same form + same lead
  // date = the same submission: report duplicate, create nothing. A
  // genuine repeat enquiry on another date still imports.
  try {
    const digits = phone.replace(/\D/g, '').slice(-10);
    if (digits.length === 10 && lead.form_id) {
      const ex = await sb('crm_leads?select=id,phone,form,lead_date,source,requirement' +
        '&phone=ilike.*' + digits + '*&limit=20');
      // Reviewer guard: same phone/form/day with a DIFFERENT set of
      // form answers is a genuine second submission, not a duplicate.
      const normReq = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const newReq = normReq(extras.join(' | '));
      const dup = Array.isArray(ex.body) && ex.body.some(x =>
        String(x.phone || '').replace(/\D/g, '').slice(-10) === digits &&
        String(x.form || '') === String(lead.form_id) &&
        String(x.lead_date || '').slice(0, 10) === leadDate &&
        (!newReq || !normReq(x.requirement) || normReq(x.requirement) === newReq));
      if (dup) return { ok: true, inserted: false, duplicate: true,
        phone: maskPhone(phone), agent: '' };
    }
  } catch { /* pre-check is best-effort; unique index still guards */ }
  const row = {
    name: f.full_name || f.name || '',
    phone,
    email: f.email || '',
    address: f.street_address || '',
    platform: lead.platform || '',
    campaign: lead.campaign_name || '',
    form: lead.form_id || '',
    requirement: extras.join(' | '),
    notes: 'Meta Instant Form lead ' + lead.id,
    source: 'Meta',
    created_by: 'meta', // server-set; qualifies for echo credit (webhook.js)
    status: 'New',
    agent: await pickAgent((lead.campaign_name||'') + ' ' + extras.join(' ')),
    lead_date: leadDate,
    source_lead_id: String(lead.id),
  };
  // Insert; on unique conflict (duplicate webhook/backfill) report duplicate.
  const r = await sb('crm_leads?on_conflict=source_lead_id', {
    method: 'POST',
    headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
    body: JSON.stringify(row),
  });
  if (!r.ok) return { ok: false, status: r.status, phone: maskPhone(row.phone) };
  const inserted = Array.isArray(r.body) && r.body.length > 0;
  if (inserted) {
    // First-response follow-up so the lead is never left without a reminder.
    const due = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await sb('crm_followups', {
      method: 'POST',
      body: JSON.stringify({
        name: row.name + ' (' + row.phone + ')', phone: row.phone,
        agent: row.agent, time: due, done: false,
        note: 'New Meta lead: ' + (row.requirement || row.campaign || 'Instant Form enquiry'),
      }),
    });
  }
  return { ok: true, inserted, duplicate: !inserted, phone: maskPhone(row.phone), agent: row.agent };
}

// ---- Graph lead fetching with Page-token resolution + sanitized errors ----
// PAGE_ACCESS_TOKEN in Vercel may be a USER/system-user token rather than a
// Page token; /{form_id}/leads then fails HTTP 400 even though the token
// looks valid. Resolve the real Page token via /me/accounts matching
// META_PAGE_ID and use that for lead fetches; fall back to the raw token
// (it may already be a Page token, in which case /me/accounts can error or
// come back empty). Tokens/secrets/PII never appear in returned errors.
const GRAPH = 'https://graph.facebook.com/v21.0';
const LEAD_FIELDS = 'id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic,field_data';

function scrubText(value, secrets = []) {
  let s = String(value == null ? '' : value);
  for (const secret of secrets) {
    if (secret && secret.length >= 8) s = s.split(secret).join('[redacted]');
  }
  return s
    .replace(/EAA[A-Za-z0-9_-]{10,}/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/(?:\+?91[\s-]?)?\b[6-9]\d{9}\b/g, '[phone]')
    .replace(/(?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]\d{5}\b/g, '[phone]')
    .slice(0, 300);
}

// Graph error body -> {code, error_subcode, type, message, http_status} only.
// fbtrace_id and any other fields are dropped; message is scrubbed.
export function sanitizeGraphError(body, httpStatus, secrets = []) {
  const e = (body && typeof body === 'object' && body.error && typeof body.error === 'object')
    ? body.error : {};
  const num = (v) => (Number.isFinite(Number(v)) && v != null && v !== '' ? Number(v) : null);
  return {
    code: num(e.code),
    error_subcode: num(e.error_subcode),
    type: e.type ? scrubText(e.type, secrets).replace(/[^A-Za-z0-9_ -]/g, '').slice(0, 60) : null,
    message: e.message ? scrubText(e.message, secrets) : null,
    http_status: httpStatus != null ? Number(httpStatus) : null,
  };
}

// Actionable next step for the admin, keyed on the Graph error. Pure text,
// no ids/secrets. pageMatched === false means META_PAGE_ID was not among
// the token's /me/accounts Pages (or the accounts lookup failed).
export function graphErrorHint(graphError, context = {}) {
  const code = graphError && graphError.code;
  const sub = graphError && graphError.error_subcode;
  const msg = String((graphError && graphError.message) || '').toLowerCase();
  if (code === 190 || [458, 459, 460, 463, 467].includes(sub)) {
    return 'Token expired or invalid (Graph 190): rotate PAGE_ACCESS_TOKEN in Meta ' +
      '(the old token is exposed and must be replaced anyway), update it in Vercel, then retry.';
  }
  if (code === 200 || code === 10 || code === 294 || msg.includes('leads_retrieval') ||
      msg.includes('permission')) {
    return 'Permission missing: the app/token needs the leads_retrieval permission AND a ' +
      'Leads Access grant — in Meta Business Settings > Leads Access, assign the Page/form ' +
      'leads to this CRM app (or system user), then retry. A Page admin must approve the grant.';
  }
  if (code === 100 || code === 803 || sub === 33 || msg.includes('does not exist') ||
      msg.includes('unsupported get request')) {
    return 'Page/form mismatch: this form may not belong to the Page in META_PAGE_ID, or the ' +
      'token is not for that Page. Confirm the form_id in Ads Manager/Leads Center and that ' +
      'META_PAGE_ID is the Page running the ad, then run diagnose.';
  }
  if ([4, 17, 32, 613].includes(code)) {
    return 'Meta rate limit: wait a few minutes and retry the backfill (dedupe makes re-runs safe).';
  }
  if (context.pageMatched === false) {
    return 'META_PAGE_ID was not found in this token\'s /me/accounts Pages, so the raw token ' +
      'was used. Check META_PAGE_ID is the ad Page and the token belongs to a user/system ' +
      'user with access to that Page (plus the Leads Access grant), then run diagnose.';
  }
  return 'Run POST /api/meta-backfill with {diagnose:true, form_id} to see token type/scopes, ' +
    'Page match and form access, then fix the flagged item.';
}

async function graphGet(path, token, secrets = []) {
  let r;
  try {
    r = await fetch(GRAPH + path, {
      headers: { Authorization: 'Bearer ' + token },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(15000) : undefined,
    });
  } catch {
    return { ok: false, status: 0, body: null,
      error: { code: null, error_subcode: null, type: 'NetworkError',
        message: 'Graph request failed (network/timeout).', http_status: 0 } };
  }
  const body = await r.json().catch(() => null);
  if (!r.ok) {
    // Scrub the configured raw token/app secret too, not just the token in
    // use — a Graph message could echo either.
    return { ok: false, status: r.status, body: null,
      error: sanitizeGraphError(body, r.status,
        [token, process.env.PAGE_ACCESS_TOKEN, process.env.META_APP_SECRET, ...secrets]) };
  }
  return { ok: true, status: r.status, body, error: null };
}

// Cache only a successful Page match (warm serverless reuse); keyed by a
// hash of the raw token + Page id so a rotated token never hits a stale entry.
let pageTokenCache = null;
// Print Well Co. Page: profile id 61588951273873 (facebook.com URL) vs real
// Page id 1117997291399992 (/me/accounts). META_PAGE_ID was set to the
// profile id, so the Page-token match always failed and lead fetch used the
// raw token -> Graph 100/33. Accept either id for this Page.
const PAGE_ID_ALIASES = { '61588951273873': '1117997291399992', '1117997291399992': '61588951273873' };
export function pageIdCandidates(pageId) {
  const id = String(pageId || '');
  return PAGE_ID_ALIASES[id] ? [id, PAGE_ID_ALIASES[id]] : [id];
}
export function clearPageTokenCache() { pageTokenCache = null; }

export async function resolvePageAccessToken(options = {}) {
  const raw = process.env.PAGE_ACCESS_TOKEN || '';
  const pageId = process.env.META_PAGE_ID || '';
  const base = { token: raw, source: 'raw', page_matched: null,
    accounts_count: null, account_page_ids: null, accounts_error: null };
  if (!raw || !pageId) return base;
  const cacheKey = crypto.createHash('sha256').update(raw + '|' + pageId).digest('hex');
  if (!options.fresh && pageTokenCache && pageTokenCache.key === cacheKey &&
      pageTokenCache.expires > Date.now()) {
    return { ...pageTokenCache.value };
  }
  const acc = await graphGet('/me/accounts?fields=id,name,access_token,tasks&limit=100', raw);
  if (!acc.ok) return { ...base, page_matched: false, accounts_error: acc.error };
  const pages = Array.isArray(acc.body && acc.body.data) ? acc.body.data : [];
  const candidates = pageIdCandidates(pageId);
  const match = pages.find(p => candidates.includes(String(p.id)) && p.access_token);
  const value = {
    token: match ? match.access_token : raw,
    source: match ? 'page' : 'raw',
    page_matched: !!match,
    accounts_count: pages.length,
    account_page_ids: pages.map(p => String(p.id)),
    accounts_error: null,
  };
  if (match) {
    pageTokenCache = { key: cacheKey, expires: Date.now() + 5 * 60 * 1000, value };
  }
  return { ...value };
}

// Campaign insights (impressions/reach/clicks/spend) from the ad account.
// Uses the raw token (user/system-user token with ads_read); a Page token
// cannot read ad insights. Account id: META_AD_ACCOUNT_ID env, else the
// account already linked from the CRM Ads Manager button. Errors are
// sanitized (never token/PII) and returned for the UI to surface.
export function parseCampaignInsights(body, campaignName) {
  const rows = Array.isArray(body && body.data) ? body.data : [];
  const want = String(campaignName || '').trim().toLowerCase();
  const row = rows.find(r => String(r.campaign_name || '').trim().toLowerCase() === want) || null;
  if (!row) return null;
  const num = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
  return {
    views: num(row.impressions), reach: num(row.reach),
    clicks: num(row.clicks), spent: num(row.spend),
  };
}
export async function fetchCampaignInsights(campaignName) {
  const raw = process.env.PAGE_ACCESS_TOKEN || '';
  if (!raw) return { ok: false, insights: null,
    graph_error: { code: null, error_subcode: null, type: 'ConfigError',
      message: 'PAGE_ACCESS_TOKEN is not configured on the server.', http_status: null },
    hint: 'Set PAGE_ACCESS_TOKEN in Vercel, then insights sync on the next 30-second auto-sync.' };
  const acct = String(process.env.META_AD_ACCOUNT_ID || '4065868013678941').replace(/^act_/, '');
  if (!/^\d{5,25}$/.test(acct)) return { ok: false, insights: null,
    graph_error: { code: null, error_subcode: null, type: 'ConfigError',
      message: 'META_AD_ACCOUNT_ID is not a numeric ad account id.', http_status: null },
    hint: 'Set META_AD_ACCOUNT_ID in Vercel to the numeric ad account id.' };
  const path = '/act_' + acct + '/insights?level=campaign&date_preset=maximum&limit=100' +
    '&fields=campaign_id,campaign_name,impressions,reach,clicks,spend';
  const r = await graphGet(path, raw);
  if (!r.ok) return { ok: false, insights: null, graph_error: r.error,
    hint: 'Campaign insights could not be read (the token may need ads_read on the ad account). ' +
      'Seeded 31 Dec values stay shown; fix token access and insights sync on the next 30-second auto-sync.' };
  const insights = parseCampaignInsights(r.body, campaignName);
  if (!insights) return { ok: false, insights: null,
    graph_error: { code: null, error_subcode: null, type: 'NotFound',
      message: 'Campaign not found in ad account insights.', http_status: 200 },
    hint: 'Check the campaign name in Ads Manager matches the CRM campaign name exactly.' };
  return { ok: true, insights, graph_error: null, hint: null };
}

export async function fetchGraphLeadDetailed(leadgenId, resolved) {
  const r0 = resolved || await resolvePageAccessToken();
  if (!r0.token) {
    return { lead: null, token_source: r0.source, page_matched: r0.page_matched,
      graph_error: { code: null, error_subcode: null, type: 'ConfigError',
        message: 'PAGE_ACCESS_TOKEN is not configured on the server.', http_status: null },
      hint: 'Set PAGE_ACCESS_TOKEN (rotated token) in Vercel, then retry.' };
  }
  const r = await graphGet('/' + encodeURIComponent(leadgenId) + '?fields=' + LEAD_FIELDS, r0.token);
  if (!r.ok) {
    return { lead: null, token_source: r0.source, page_matched: r0.page_matched,
      accounts_error: r0.accounts_error || null, graph_error: r.error,
      hint: graphErrorHint(r.error, { pageMatched: r0.page_matched }) };
  }
  return { lead: r.body, token_source: r0.source, page_matched: r0.page_matched,
    graph_error: null, hint: null };
}

export async function fetchGraphLead(leadgenId) {
  const { lead } = await fetchGraphLeadDetailed(leadgenId);
  return lead;
}

// All leads for one Instant Form (max 5 pages x 100). On a mid-paging
// failure the leads already fetched are returned with incomplete:true so
// the caller can import them (dedupe-safe) instead of losing the page.
export async function fetchFormLeads(formId, resolved, options = {}) {
  const pageLimit = Math.min(100, Math.max(1, Number(options.limit) || 100));
  const r0 = resolved || await resolvePageAccessToken();
  const out = { leads: [], token_source: r0.source, page_matched: r0.page_matched,
    accounts_error: r0.accounts_error || null, graph_error: null, hint: null, incomplete: false };
  if (!r0.token) {
    out.graph_error = { code: null, error_subcode: null, type: 'ConfigError',
      message: 'PAGE_ACCESS_TOKEN is not configured on the server.', http_status: null };
    out.hint = 'Set PAGE_ACCESS_TOKEN (rotated token) in Vercel, then retry.';
    return out;
  }
  let after = null;
  for (let page = 0; page < (options.limit ? 1 : 5); page++) {
    // Rebuild paging URLs from the cursor instead of following paging.next,
    // which embeds the access token in the URL.
    const path = '/' + encodeURIComponent(formId) + '/leads?fields=' + LEAD_FIELDS +
      '&limit=' + pageLimit + (after ? '&after=' + encodeURIComponent(after) : '');
    const r = await graphGet(path, r0.token);
    if (!r.ok) {
      out.graph_error = r.error;
      out.hint = graphErrorHint(r.error, { pageMatched: r0.page_matched });
      out.incomplete = out.leads.length > 0;
      return out;
    }
    out.leads = out.leads.concat(Array.isArray(r.body.data) ? r.body.data : []);
    after = r.body.paging && r.body.paging.cursors && r.body.paging.cursors.after
      && r.body.paging.next ? r.body.paging.cursors.after : null;
    if (!after) break;
  }
  if (after) {
    // 5-page cap reached with more leads behind the cursor: never report a
    // truncated import as complete (a re-run re-fetches the same first 500).
    out.incomplete = true;
    out.hint = 'More than 500 leads on this form: only the first 500 were fetched ' +
      'and imported. Older leads beyond that were not imported; export them from ' +
      'Leads Center if they are still needed.';
  }
  return out;
}

// Admin diagnostic: what token is configured, does it match META_PAGE_ID,
// can it see the form. Returns types/scopes/expiry and booleans only —
// never the token, app secret, user id or any lead/PII data.
export async function diagnoseMetaLeadAccess(formId) {
  const raw = process.env.PAGE_ACCESS_TOKEN || '';
  const pageId = process.env.META_PAGE_ID || '';
  const appId = process.env.META_APP_ID || '';
  const appSecret = process.env.META_APP_SECRET || '';
  const resolved = await resolvePageAccessToken({ fresh: true });
  const diag = {
    configured: {
      page_access_token_present: !!raw,
      meta_page_id_present: !!pageId,
      meta_page_id: pageId || null,
      meta_app_id_present: !!appId,
      meta_app_secret_present: !!appSecret,
    },
    token_source: resolved.source,
    page_matched: resolved.page_matched,
    accounts_count: resolved.accounts_count,
    account_page_ids: resolved.account_page_ids,
    accounts_error: resolved.accounts_error,
    token_debug: null,
    me: null,
    form: null,
    hint: null,
  };
  if (!raw) {
    diag.hint = 'PAGE_ACCESS_TOKEN is not configured in Vercel.';
    return diag;
  }
  if (appId && appSecret) {
    // debug_token needs an app access token (app_id|app_secret); it travels
    // only in this server-side Graph call and is never returned/logged.
    const appToken = appId + '|' + appSecret;
    const debugOne = async (inputToken) => {
      const r = await graphGet('/debug_token?input_token=' + encodeURIComponent(inputToken),
        appToken, [appSecret, raw, resolved.token]);
      if (!r.ok) return { error: r.error };
      const d = (r.body && r.body.data) || {};
      return {
        type: d.type || null, // USER / PAGE / SYSTEM_USER / APP
        app_id: d.app_id ? String(d.app_id) : null,
        is_valid: d.is_valid === true,
        expires_at: d.expires_at || 0, // 0 = never (typical Page token)
        data_access_expires_at: d.data_access_expires_at || 0,
        scopes: Array.isArray(d.scopes) ? d.scopes.map(String) : [],
        granular_scopes: Array.isArray(d.granular_scopes)
          ? d.granular_scopes.map(g => ({ scope: String(g.scope || ''),
              target_ids: Array.isArray(g.target_ids) ? g.target_ids.map(String) : [] }))
          : [],
        error: d.error ? sanitizeGraphError({ error: d.error }, null,
          [appSecret, raw, resolved.token]) : null,
      };
    };
    diag.token_debug = { configured_token: await debugOne(raw) };
    if (resolved.source === 'page' && resolved.token !== raw) {
      diag.token_debug.resolved_page_token = await debugOne(resolved.token);
    }
  } else {
    // No app credentials: /me tells us whether the raw token already IS the
    // Page. The id itself is returned only when it is the configured Page.
    const me = await graphGet('/me?fields=id', raw);
    diag.token_debug = { unavailable_reason:
      'META_APP_ID/META_APP_SECRET not configured; set META_APP_ID in Vercel for token type/scopes/expiry.' };
    diag.me = me.ok
      ? { matches_meta_page_id: !!pageId && String(me.body.id) === String(pageId),
          id: pageId && String(me.body.id) === String(pageId) ? String(me.body.id) : null }
      : { matches_meta_page_id: false, id: null, error: me.error };
  }
  if (formId && /^\d{5,25}$/.test(String(formId))) {
    const meta = await graphGet('/' + encodeURIComponent(formId) + '?fields=id,name,status',
      resolved.token);
    diag.form = {
      form_id: String(formId),
      metadata_ok: meta.ok,
      name: meta.ok ? (meta.body.name || null) : null,
      status: meta.ok ? (meta.body.status || null) : null,
      metadata_error: meta.ok ? null : meta.error,
      on_configured_page: null,
      page_forms_error: null,
    };
    if (pageId) {
      const forms = await graphGet('/' + encodeURIComponent(pageId) +
        '/leadgen_forms?fields=id,name,status&limit=100', resolved.token);
      if (forms.ok) {
        const list = Array.isArray(forms.body.data) ? forms.body.data : [];
        diag.form.on_configured_page = list.some(f => String(f.id) === String(formId));
        diag.form.page_forms_count = list.length;
      } else {
        diag.form.page_forms_error = forms.error;
      }
    }
    const formError = diag.form.metadata_error || diag.form.page_forms_error;
    if (formError) diag.hint = graphErrorHint(formError, { pageMatched: resolved.page_matched });
    else if (diag.form.on_configured_page === false) {
      diag.hint = graphErrorHint({ code: 100 }, { pageMatched: resolved.page_matched });
    }
  }
  if (!diag.hint && !pageId) {
    diag.hint = 'META_PAGE_ID is not configured in Vercel: set it to the Page running ' +
      'the ad so the Page token can be resolved, then run diagnose again.';
  }
  // A raw token that already IS the Page token fails /me/accounts by design;
  // that is not a Page mismatch when /me, debug_token type or the form check
  // proves the Page, so do not flag it as one.
  const dbg0 = diag.token_debug && diag.token_debug.configured_token;
  const pageProven = (diag.me && diag.me.matches_meta_page_id) ||
    (dbg0 && dbg0.type === 'PAGE') ||
    (diag.form && diag.form.on_configured_page === true);
  if (!diag.hint && resolved.page_matched === false && !pageProven) {
    diag.hint = graphErrorHint(resolved.accounts_error || {}, { pageMatched: false });
  }
  const dbg = diag.token_debug && diag.token_debug.configured_token;
  if (!diag.hint && dbg && dbg.is_valid === false) {
    diag.hint = graphErrorHint(dbg.error && dbg.error.code ? dbg.error : { code: 190 }, {});
  }
  if (!diag.hint && dbg && Array.isArray(dbg.scopes) && dbg.scopes.length &&
      !dbg.scopes.includes('leads_retrieval')) {
    diag.hint = graphErrorHint({ code: 200, message: 'leads_retrieval scope missing' }, {});
  }
  return diag;
}
