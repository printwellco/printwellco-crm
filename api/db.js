// Authenticated CRM data API. Every request needs a valid JWT session cookie.
// This is NOT a generic proxy: tables, fields and row scope are allowlisted here.
// Server-enforced rules (hiding a button in the UI is not a rule):
//  - No/invalid/expired JWT -> 401. Nothing is readable or writable anonymously.
//  - Agents NEVER delete anything (any table), cannot write users or
//    orders (Shopify orders are read-only for every agent; campaigns
//    stay admin-only). Edit rights are enforced here, not just in UI.
//  - Agents see and edit ONLY rows assigned to them (agent = their name):
//    leads, follow-ups, abandoned carts. They cannot reassign a lead,
//    cannot take another agent's lead, new rows are forced to themselves.
//    Shared inbox exception: UNASSIGNED chats (agent ''/null) are visible
//    to every agent and claimable (PATCH {claim:true}, guarded so only
//    one agent wins); another agent's chats/messages are never returned.
//  - Unassigned backlog auto-distributes to agents (department / priority
//    weight / daily cap, api/_lead.js) when an agent is created, when
//    assignment settings change, and on login (api/auth.js) — a new agent
//    never lands on an empty dashboard while Unassigned work exists.
//  - Agent user-list = only their own row. Admin sees everything.
//  - Password fields are never returned or stored in plain text. Creating an
//    agent in AUTH_MODE=supabase creates the Supabase Auth user first.
//  - Chats/messages are READ-ONLY for agents (POST/PATCH -> 403, audit-logged):
//    only the WhatsApp webhook (server-side, bypasses this API) and the admin
//    can write them, so an agent cannot fake an outbound message.
//  - Mark Done gate (agents): follow-up done only when a reply (WhatsApp,
//    Facebook or Instagram) recorded in crm_messages with sender='agent'
//    AND agent = the follow-up's own agent, to that customer's exact
//    identity (phone, or fb:<PSID>/ig:<IGSID>), at/after follow-up creation
//    (else HTTP 409). Historical replies, another agent's reply, inbound
//    customer messages and Kiara bot replies (sender='kiara') never unlock it.
//    Admin may override (owner account); every override is audit-logged.
//  - Follow-up identity is immutable for agents: PATCH strips name/phone/agent
//    (renaming a follow-up to a phone with an old outbound reply was a bypass).
//    POST always creates done=false for every role (no create-already-done).
//    `done` is normalized server-side (true/'true'/1/'1'/... -> boolean true,
//    anything else -> false) BEFORE the gate, so a string "true" cannot slip
//    past the gate and be cast to boolean by PostgREST.
//  - Lead identity is immutable for agents: PATCH strips phone/source/
//    source_lead_id (plus agent); POST strips source/source_lead_id, forces
//    source='Manual' and server-sets created_by='agent' (admin POST sets
//    created_by='admin'; Meta import sets 'meta'). Only Meta/admin-created
//    leads may credit an agent for a WhatsApp echo (api/webhook.js), so an
//    agent cannot plant/repoint a lead at another customer to steal credit
//    or chat visibility. Admin may edit identity; field names are audited.
//  - Removed agents: deleting a crm_users agent reassigns their leads,
//    chats and pending follow-ups to Unassigned ('') — never to the
//    admin, who holds no work — then distribution hands them to agents.
//    A removed name never keeps showing as assigned. Work orphaned by an
//    earlier removal (before this rule) is cleaned the same way on the
//    next admin user-list load. Admin assignment to a name that is not a
//    current user is rejected (400).
//  - Writes are rate-limited per user; every write/delete is audit-logged.
import { sb, supaAuth, authMode, readSession, sanitizeRows, hashPassword,
  dbConfig, rateLimited, tooMany, audit, withDefaultAgentRights,
  agentHasRight, canonicalPhone, identityKey, parseAgentTarget } from './_lib.js';
import sendMessageHandler from './_send-message.js';
import { distributeUnassignedWork } from './_lead.js';
import { scopeCallsForSession, claimCall, reassignCall,
  agentMappingFor, mergeRightsPreserving, callVisibleToAgent,
  sanitizeMyOperatorMapping } from './_myoperator.js';
import { pollMyOperatorCalls, myOperatorPollStatusAsync,
  refreshRecordingLink, POLL_BUDGETS } from './_myoperator-poll.js';
import crypto from 'node:crypto';

const TABLES = {
  crm_users:     { adminOnlyWrite: true,  fields: ['name', 'email', 'phone', 'role', 'rights', 'target_amount', 'target_matured_count'] },
  crm_leads:     { agentScoped: true, fields: ['name', 'phone', 'email', 'address', 'source', 'platform', 'campaign', 'form', 'requirement', 'notes', 'status', 'agent', 'value', 'lead_date', 'source_lead_id'] },
  crm_followups: { agentScoped: true, fields: ['name', 'phone', 'note', 'agent', 'time', 'done'] },
  crm_orders:    { adminOnlyWrite: true, fields: ['order_no', 'customer', 'email', 'phone', 'address', 'items', 'total', 'payment', 'fulfilment', 'order_date'] },
  crm_campaigns: { adminOnlyRead: true, adminOnlyWrite: true, fields: ['name', 'status', 'start_date', 'views', 'reach', 'clicks', 'spent', 'budget', 'result'] },
  crm_chats:     { agentScoped: true, agentReadOnly: true, fields: ['name', 'phone', 'agent', 'status', 'last_message', 'updated_at'] },
  crm_messages:  { agentScoped: true, agentReadOnly: true, fields: ['chat_id', 'phone', 'sender', 'body', 'text', 'agent', 'direction', 'wa_message_id', 'created_at'] },
  // Abandoned carts: agents see only carts assigned to them and may patch
  // only their note / follow-up status. Creating a cart is server-only
  // (ingest with CRON_SECRET); identity, timers and send state are never
  // client-writable. Settings (template/offer config) are admin-only.
  crm_abandoned_carts: { agentScoped: true, serverCreateOnly: true, fields: ['agent_note', 'followup_status'] },
  crm_settings:  { adminOnlyRead: true, adminOnlyWrite: true, fields: ['key', 'value'] },
  // MyOperator/Heyo calls (sql/009): created only by the fail-closed
  // webhook. Agents read own + Unassigned claimable calls (special GET
  // below, incl. provider name/email/extension mapping) and may only
  // claim; admin reads all and can reassign anyone (never to admin).
  crm_calls:     { agentScoped: true, agentReadOnly: true, serverCreateOnly: true, fields: ['agent'] },
};

function pick(table, body) {
  const out = {};
  for (const f of TABLES[table].fields) {
    if (body && Object.prototype.hasOwnProperty.call(body, f)) out[f] = body[f];
  }
  return out;
}

async function fetchRow(table, id) {
  const r = await sb(table + '?id=eq.' + encodeURIComponent(id) + '&select=*');
  return Array.isArray(r.body) ? r.body[0] : null;
}

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
// Canonical identity (api/_lib.js): +91/91/0/spaces/dashes variants of
// one customer are ONE identity everywhere (chats, messages, claim,
// send, Mark Done).
// Identities that have a chat row assigned to ANOTHER agent. An
// unassigned duplicate row for the same customer must never expose
// that agent's thread to the pool (duplicate-phone leak). Paged scan
// (1000/page, 50000 ceiling) instead of the old newest-1000 cap; a
// read failure or ceiling hit FAILS CLOSED (throws -> 500, nothing
// leaks) rather than returning a partial taint set.
async function fetchPaged(basePath, cap = 50000) {
  const rows = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    const sep = basePath.includes('?') ? '&' : '?';
    const r = await sb(basePath + sep + 'limit=1000&offset=' + offset);
    if (!r.ok || !Array.isArray(r.body)) throw new Error('paged read failed');
    rows.push(...r.body);
    if (r.body.length < 1000) return rows;
  }
  throw new Error('paged read ceiling');
}
async function taintedIdentities(sessionName) {
  const rows = await fetchPaged('crm_chats?select=phone,agent&order=id.desc');
  const tainted = new Set();
  for (const c of rows) {
    const a = String(c.agent || '').trim();
    if (a && a !== sessionName) tainted.add(identityKey(c.phone));
  }
  return tainted;
}
// Rights read FAILS CLOSED: a DB error / missing user row is an error
// (caller returns 502), never "defaults". Only a readable row with no
// saved rights means defaults apply.
async function sessionRights(session) {
  try {
    const r = await sb('crm_users?id=eq.' + encodeURIComponent(session.uid) +
      '&select=rights&limit=1');
    if (!r.ok || !Array.isArray(r.body) || !r.body[0]) {
      return { rights: null, error: true };
    }
    return { rights: r.body[0].rights, error: false };
  } catch { return { rights: null, error: true }; }
}
// Client note text can never forge a stamped history entry: bracket
// stamps at line starts are neutralised before the server appends its
// own author + IST stamp.
function sanitizeNoteText(v) {
  return String(v || '').split('\n').map(line =>
    line.replace(/^\s*\[/, '(').replace(/\s+—\s+by\s+[^\n]*$/, '')).join('\n').trim();
}
function istStamp(d = new Date()) {
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
}

// Normalize a client-supplied `done` to a real boolean before the Mark Done
// gate and before anything reaches PostgREST (which would cast "true"/1 to
// boolean true). Only recognized truthy values mean done; everything else
// (false/'false'/0/null/objects/garbage) is false, so no type-juggling
// value can both skip the gate and land as done=true in the database.
function normalizeDone(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    return ['true', 't', 'yes', 'y', 'on', '1'].includes(v.trim().toLowerCase());
  }
  return false;
}

// Gate is bound to THIS follow-up: its own agent, its customer's phone, and a
// reply recorded at/after the follow-up was created. Every condition is
// re-checked in code (the query filter alone is never trusted). Fail closed:
// no phone, no created_at (run sql/004 before deploy), or a DB error -> 409.
const CHANNEL_ID = /^(fb|ig):[A-Za-z0-9._-]+$/;
function fuIdentity(fu) {
  const phone = String((fu && fu.phone) || '').trim();
  if (CHANNEL_ID.test(phone)) return phone;
  // Legacy FB/IG follow-ups stored identity only in the name: "Name (fb:123)".
  const m = String((fu && fu.name) || '').match(/\((fb:[A-Za-z0-9._-]+|ig:[A-Za-z0-9._-]+)\)/);
  return m ? m[1] : '';
}
async function markDoneAllowed(fu) {
  if (!fu || !fu.agent) return false;
  const identity = fuIdentity(fu); // fb:/ig: channel identity, exact match only
  const digits = identity ? '' : (last10(fu.phone) || last10(fu.name)); // name fallback: legacy rows pre-004
  if (!identity && digits.length < 10) return false;
  const createdMs = Date.parse(fu.created_at || '');
  if (!Number.isFinite(createdMs)) return false;
  const q = 'crm_messages?select=id,phone,sender,agent,created_at' +
    '&agent=eq.' + encodeURIComponent(fu.agent) +
    '&sender=eq.agent' +
    (identity ? '&phone=eq.' + encodeURIComponent(identity)
              : '&phone=ilike.*' + digits + '*') +
    '&created_at=gte.' + encodeURIComponent(new Date(createdMs).toISOString()) +
    '&order=created_at.desc&limit=50';
  const m = await sb(q);
  if (!Array.isArray(m.body)) return false;
  return m.body.some(row => row.sender === 'agent' && row.agent === fu.agent &&
    (identity
      ? String(row.phone || '').trim() === identity
      : identityKey(row.phone) === 'ph:' + digits) &&
    Number.isFinite(Date.parse(row.created_at || '')) &&
    Date.parse(row.created_at) >= createdMs);
}

// ---- Removed-agent reassignment -------------------------------------------
// Assignment is by agent NAME string on leads/chats/follow-ups, so deleting
// the login alone left the removed name showing everywhere. Everything
// pending goes to Unassigned ('') — the admin (Tarun) never holds leads,
// chats or follow-ups (2 Jan: follow-ups parked on Tarun kept showing his
// name after the leads moved to Mansi/Gagan). Distribution then hands the
// work to current agents. Done follow-ups and message history keep the
// old name (history, not assignment).
async function reassignRemovedAgent(name) {
  const enc = encodeURIComponent(name);
  const counts = { leads: 0, chats: 0, followups: 0 };
  const jobs = [
    ['leads', 'crm_leads?agent=eq.' + enc, { agent: '' }],
    ['chats', 'crm_chats?agent=eq.' + enc, { agent: '' }],
    ['followups', 'crm_followups?agent=eq.' + enc + '&done=eq.false',
      { agent: '' }],
  ];
  for (const [key, path, body] of jobs) {
    const r = await sb(path, { method: 'PATCH', body: JSON.stringify(body) });
    if (r.ok && Array.isArray(r.body)) counts[key] = r.body.length;
  }
  return counts;
}
async function activeUserNames() {
  const r = await sb('crm_users?select=name,role&order=id.asc&limit=200');
  if (!r.ok || !Array.isArray(r.body)) return null;
  return r.body.map(u => String(u.name || '').trim()).filter(Boolean);
}
// Self-heal for agents removed before reassignment existed: any lead/chat/
// pending-follow-up agent name that is not a current user is reassigned.
// Throttled per warm instance; the first admin load after deploy cleans up.
let _orphanCheckAt = 0;
async function cleanupOrphanAssignments(req, session) {
  const now = Date.now();
  if (now - _orphanCheckAt < 60000) return;
  _orphanCheckAt = now;
  const names = await activeUserNames();
  if (!names || !names.length) return; // never wipe assignments on a bad read
  const active = new Set(names);
  // Admin never holds leads/chats (Tarun 2 Jan): unassign any such rows.
  const usersR = await sb('crm_users?select=name,role&limit=200');
  const adminNames = (usersR.ok && Array.isArray(usersR.body))
    ? usersR.body.filter(u => u.role === 'Admin').map(u => String(u.name || '').trim()).filter(Boolean)
    : [];
  for (const name of adminNames) {
    const enc = encodeURIComponent(name);
    const counts = { leads: 0, chats: 0 };
    for (const [key, path] of [['leads', 'crm_leads?agent=eq.' + enc],
                               ['chats', 'crm_chats?agent=eq.' + enc]]) {
      const r = await sb(path, { method: 'PATCH', body: JSON.stringify({ agent: '' }) });
      if (r.ok && Array.isArray(r.body)) counts[key] = r.body.length;
    }
    if (counts.leads || counts.chats) {
      await audit(req, session, 'unassign_admin_leads', 'crm_users', null,
        { admin: name, ...counts });
    }
  }
  const orphans = new Set();
  for (const path of ['crm_leads?select=agent&limit=1000',
                      'crm_chats?select=agent&limit=1000',
                      'crm_followups?select=agent&done=eq.false&limit=1000']) {
    const r = await sb(path);
    if (!r.ok || !Array.isArray(r.body)) return;
    for (const row of r.body) {
      const a = String(row.agent || '').trim();
      if (a && !active.has(a)) orphans.add(a);
    }
  }
  for (const name of orphans) {
    const counts = await reassignRemovedAgent(name);
    await audit(req, session, 'reassign_removed_agent', 'crm_users', null,
      { removed_agent: name, ...counts });
  }
}
// Admin may only assign to a current user (or Unassigned ''). Returns an
// error string, or null when the assignment is allowed / not applicable.
async function assignmentError(table, row) {
  if (!['crm_leads', 'crm_chats', 'crm_followups'].includes(table)) return null;
  if (!row || !('agent' in row)) return null;
  const agent = String(row.agent || '').trim();
  row.agent = agent;
  if (!agent) return null;
  const usersR = await sb('crm_users?select=name,role&order=id.asc&limit=200');
  const users = (usersR.ok && Array.isArray(usersR.body)) ? usersR.body : null;
  if (users) {
    const target = users.find(u => String(u.name || '').trim() === agent);
    if (target && target.role === 'Admin') {
      return 'Admin cannot be assigned leads or follow-ups. Assign to an agent or Unassigned.';
    }
  }
  const names = users ? users.map(u => String(u.name || '').trim()).filter(Boolean) : null;
  // Fail closed: an unreadable/empty team list cannot prove the target is
  // an active agent (not the admin / a removed agent), so the assignment
  // is refused with a visible error instead of landing unchecked.
  if (!names || !names.length) {
    return 'Could not verify the team list. Assignment not saved - please retry.';
  }
  if (!names.includes(agent)) {
    return agent + ' is not a current team member. Assign to an active agent or Unassigned.';
  }
  return null;
}

// ---- Follow-up agent follows the lead (2 Jan 2027) ------------------------
// A follow-up row stores its own agent name; nothing updated it when the
// lead was reassigned/distributed, so the Follow-ups tab kept showing the
// old name (Tarun) while the lead already sat with Mansi/Gagan. Rules:
// pending follow-up agent = the lead's current agent; admin never holds
// one; no lead agent -> Unassigned. Enforced at every write that can move
// a lead (admin create/reassign below), in the distribution planner
// (api/_lead.js, runs on agent create/settings/login), and self-healed
// when the admin opens the Follow-ups tab (healFollowupAgents).
function leadIdentityKey(v) {
  const raw = String(v || '').trim();
  if (/^(fb|ig):/.test(raw)) return raw;
  const d = last10(raw);
  return d.length === 10 ? 'ph:' + d : '';
}
function fuIdentityKey(f) {
  const ch = fuIdentity(f);
  if (ch) return ch;
  const d = last10(f && f.phone) || last10(f && f.name);
  return d.length === 10 ? 'ph:' + d : '';
}
async function cascadeLeadAgent(lead, oldAgent) {
  const counts = { followups: 0, chats: 0 };
  const key = leadIdentityKey(lead && lead.phone);
  if (!key || key.startsWith('raw:')) return counts;
  const newAgent = String((lead && lead.agent) || '').trim();
  const fuR = await sb('crm_followups?select=id,phone,name,agent,done' +
    '&done=eq.false&order=id.desc&limit=2000');
  if (fuR.ok && Array.isArray(fuR.body)) {
    const ids = fuR.body
      .filter(f => fuIdentityKey(f) === key &&
        String(f.agent || '').trim() !== newAgent)
      .map(f => f.id);
    for (let i = 0; i < ids.length; i += 100) {
      const r = await sb('crm_followups?id=in.(' + ids.slice(i, i + 100).join(',') +
        ')&done=eq.false', { method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ agent: newAgent }) });
      if (r.ok && Array.isArray(r.body)) counts.followups += r.body.length;
    }
  }
  // The chat thread follows too when it sat with the old agent or nobody,
  // so the new agent can actually reply (Mark Done needs their reply).
  // A chat deliberately held by a third agent is never stolen.
  const chatR = await sb('crm_chats?select=id,phone,agent,status' +
    '&order=id.desc&limit=1000');
  if (chatR.ok && Array.isArray(chatR.body)) {
    const old = String(oldAgent || '').trim();
    const ids = chatR.body
      .filter(c => leadIdentityKey(c.phone) === key &&
        String(c.status || '').toLowerCase() !== 'closed' &&
        ['', old].includes(String(c.agent || '').trim()) &&
        String(c.agent || '').trim() !== newAgent)
      .map(c => c.id);
    for (let i = 0; i < ids.length; i += 100) {
      const r = await sb('crm_chats?id=in.(' + ids.slice(i, i + 100).join(',') + ')',
        { method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ agent: newAgent,
            updated_at: new Date().toISOString() }) });
      if (r.ok && Array.isArray(r.body)) counts.chats += r.body.length;
    }
  }
  return counts;
}
// Self-heal for rows written before the cascade existed (stored agent =
// Tarun/another agent while the lead already moved): the distribution
// planner syncs linked follow-ups to the lead agent and assigns
// admin-held/standalone ones to agents. Throttled per warm instance;
// runs when the admin loads follow-ups, so the tab never shows a stale
// name after deploy — no manual SQL needed.
let _fuHealAt = 0;
async function healFollowupAgents(req, session) {
  const now = Date.now();
  if (now - _fuHealAt < 30000) return;
  _fuHealAt = now;
  const dist = await distributeUnassignedWork();
  if (dist && (dist.followups || dist.leads || dist.chats || dist.carts)) {
    await audit(req, session, 'distribute_unassigned', 'crm_followups', null,
      { trigger: 'followup_view_heal', ...dist });
  }
}

const DEPARTMENTS = ['Hoodies','T-shirts','Joining Kits','Magnetic Badges','Corporate Gifting','General'];
function parseRights(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string' && v.trim()) {
    try { const o = JSON.parse(v); return (o && typeof o === 'object') ? o : {}; }
    catch { return {}; }
  }
  return {};
}
function sanitizeAssignRights(row) {
  if (!row || (!('rights' in row) && !('target_amount' in row) &&
      !('target_matured_count' in row))) return;
  const rights = parseRights(row.rights);
  const a = rights.assign;
  if (a && typeof a === 'object') {
    rights.assign = {
      department: DEPARTMENTS.includes(a.department) ? a.department : 'General',
      weight: Math.min(100, Math.max(0.1, Number(a.weight) || 1)),
      daily_cap: Math.max(0, Math.min(10000, Math.floor(Number(a.daily_cap) || 0))),
    };
  } else delete rights.assign;
  // MyOperator mapping (admin-only: crm_users is adminOnlyWrite, so an
  // agent can never edit their own mapping). Length-capped, invalid
  // email dropped; empty mapping removed so clearing fields works.
  if ('myoperator' in rights) {
    const m = sanitizeMyOperatorMapping(rights.myoperator);
    if (Object.keys(m).length) rights.myoperator = m;
    else delete rights.myoperator;
  }
  // Agent target: admin-only (crm_users is adminOnlyWrite), stored in
  // rights.target and mirrored to sql/008 columns when they exist.
  if ('target' in rights || 'target_amount' in row || 'target_matured_count' in row) {
    const t = parseAgentTarget({ target: {
      amount: 'target_amount' in row ? row.target_amount
        : (rights.target || {}).amount,
      matured: 'target_matured_count' in row ? row.target_matured_count
        : (rights.target || {}).matured } });
    rights.target = t;
    row.target_amount = t.amount;
    row.target_matured_count = t.matured;
  }
  row.rights = JSON.stringify(rights); // canonical form (edit-rights already string)
}


// ---- Real-time sync probe (2 Jan 2027) -----------------------------------
// GET /api/db?sync=probe -> tiny signature per table (count + truncated
// SHA-256 of the selected fields, hashed server-side; only count+sig are
// returned, never row/customer data). The signed-in CRM polls this
// every 5 seconds and runs the full refresh only when a signature
// changes, so a new Meta lead / Shopify order / chat / follow-up shows
// within ~5s without re-downloading every table every 5s. Scope matches
// the table GETs exactly: agents only ever hash their own rows (plus the
// unassigned chat pool and read-only orders); campaigns stay admin-only.
async function syncProbe(req, res, session, isAdmin) {
  if (rateLimited(req, 'db-probe:' + session.uid, 60, 60 * 1000)) return tooMany(res);
  // MyOperator API polling rides the signed-in probe: server-side
  // throttled to once per 60s with backoff (api/_myoperator-poll.js),
  // so the 5s probe cadence never hammers MyOperator. Awaited (not
  // fire-and-forget, which serverless may freeze after the response)
  // but hard time-boxed (M3 POLL_BUDGETS.probe: 6s, no recording
  // prefetch) so a slow provider cannot stall the 5s probe, and
  // failure never fails the probe. No token configured = honest
  // configured:false in the response, no fake sync.
  let myoperator = null;
  try {
    const polled = await pollMyOperatorCalls({ ...POLL_BUDGETS.probe });
    myoperator = { configured: !!polled.configured, ok: !!polled.ok,
      skipped: polled.skipped || '', error: polled.error || '',
      inserted: polled.inserted || 0, deduped: polled.deduped || 0 };
  } catch { myoperator = { configured: false, ok: false, error: 'poll_error' }; }
  const scope = isAdmin ? '' : '&agent=eq.' + encodeURIComponent(session.name);
  const jobs = {
    leads: 'crm_leads?select=id,status,agent,value,notes,requirement&order=id.desc&limit=1000' + scope,
    followups: 'crm_followups?select=id,done,time,agent,note&order=id.desc&limit=1000' + scope,
    // Agent chat probe also hashes the unassigned pool, so a new claimable
    // chat (or another agent claiming one) refreshes the inbox within ~5s.
    chats: isAdmin
      ? 'crm_chats?select=id,status,agent,last_message&order=id.desc&limit=1000'
      : null,
    orders: 'crm_orders?select=id,order_no,payment,fulfilment,total&order=id.desc&limit=1000', // agents read orders too
    campaigns: isAdmin ? 'crm_campaigns?select=id,views,clicks,spent,result&order=id.desc&limit=1000' : null,
    // Admin edits to an agent (target/priority/department/rights in rights)
    // must reach that agent's open CRM within ~5s: hash the users rows
    // (agent: own row only, so no other agent's settings leak via timing).
    users: isAdmin
      ? 'crm_users?select=id,name,role,rights&order=id.asc&limit=200'
      : 'crm_users?select=id,name,role,rights&id=eq.' + encodeURIComponent(session.uid),
  };
  const keys = Object.keys(jobs).filter(k => jobs[k]);
  const results = await Promise.all(keys.map(k => sb(jobs[k])));
  if (!isAdmin) {
    const chatJobs = [
      'crm_chats?select=id,status,agent,last_message&agent=eq.' +
        encodeURIComponent(session.name) + '&order=id.desc&limit=1000',
      'crm_chats?select=id,status,agent,last_message&agent=eq.&order=id.desc&limit=1000',
      'crm_chats?select=id,status,agent,last_message&agent=is.null&order=id.desc&limit=1000',
    ];
    const chatResults = await Promise.all(chatJobs.map(q => sb(q)));
    const byId = new Map();
    for (const r of chatResults) {
      if (!r.ok || !Array.isArray(r.body)) {
        return res.status(502).json({ error: 'database query failed' });
      }
      for (const row of r.body) byId.set(row.id, row);
    }
    const rows = [...byId.values()].sort((a, b) => b.id - a.id);
    keys.push('chats');
    results.push({ ok: true, body: rows });
  }
  const out = { ok: true, at: new Date().toISOString(), tables: {} };
  for (let i = 0; i < keys.length; i++) {
    const r = results[i];
    if (!r.ok || !Array.isArray(r.body)) {
      return res.status(502).json({ error: 'database query failed' });
    }
    out.tables[keys[i]] = {
      count: r.body.length,
      sig: crypto.createHash('sha256').update(JSON.stringify(r.body)).digest('hex').slice(0, 16),
    };
  }
  for (const k of Object.keys(jobs)) if (!jobs[k] && !out.tables[k]) out.tables[k] = null;
  // Calls signature (scoped exactly like the crm_calls GET): a new or
  // updated MyOperator call refreshes an open CRM within one probe.
  // Failure (e.g. sql/009 pending) reports null, never fails the probe.
  try {
    const cr = await sb('crm_calls?select=id,status,agent,agent_locked,' +
      'agent_name,agent_email,agent_extension,updated_at' +
      '&order=id.desc&limit=1000');
    if (cr.ok && Array.isArray(cr.body)) {
      let rows = cr.body;
      if (!isAdmin) {
        const usersR = await sb('crm_users?select=id,name,email,role,rights&limit=200');
        const mapping = agentMappingFor(session,
          usersR.ok && Array.isArray(usersR.body) ? usersR.body : []);
        rows = scopeCallsForSession(rows, session, mapping);
      }
      out.tables.calls = { count: rows.length,
        sig: crypto.createHash('sha256')
          .update(JSON.stringify(rows)).digest('hex').slice(0, 16) };
    } else out.tables.calls = null;
  } catch { out.tables.calls = null; }
  out.myoperator = myoperator;
  return res.status(200).json(out);
}

export default async function handler(req, res) {
  // POST /api/send-message rewrites here (see vercel.json): Hobby function cap.
  if (req.query && req.query.send === 'message') return sendMessageHandler(req, res);
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  const isAdmin = session.role === 'Admin';

  if (req.method === 'GET' && req.query && req.query.sync === 'probe') {
    try { return await syncProbe(req, res, session, isAdmin); }
    catch { return res.status(502).json({ error: 'database query failed' }); }
  }

  // MyOperator polling dispatch (no new Vercel function): honest sync
  // status, manual throttled sync (Refresh Calls), and recording-link
  // refresh. All signed-in only; recording refresh is agent-scope
  // checked exactly like the crm_calls read scope. The API token
  // never leaves the server.
  if (req.query && req.query.calls) {
    try {
      if (req.method === 'GET' && req.query.calls === 'status') {
        return res.status(200).json({ ok: true,
          myoperator: await myOperatorPollStatusAsync({}) });
      }
      if (req.method === 'POST' && req.query.calls === 'sync') {
        if (rateLimited(req, 'myop-sync:' + session.uid, 6, 60 * 1000)) {
          return tooMany(res);
        }
        const polled = await pollMyOperatorCalls(
          { ...POLL_BUDGETS.manual });
        return res.status(200).json({ ...polled,
          myoperator: await myOperatorPollStatusAsync({}) });
      }
      if (req.method === 'GET' && req.query.calls === 'recording') {
        if (rateLimited(req, 'myop-rec:' + session.uid, 30, 60 * 1000)) {
          return tooMany(res);
        }
        if (!/^\d+$/.test(String(req.query.id || ''))) {
          return res.status(400).json({ error: 'Bad id.' });
        }
        const row = await fetchRow('crm_calls', req.query.id);
        if (!row) return res.status(404).json({ error: 'Call not found.' });
        if (!isAdmin) {
          const usersR = await sb('crm_users?select=id,name,email,role,rights&limit=200');
          const mapping = agentMappingFor(session,
            usersR.ok && Array.isArray(usersR.body) ? usersR.body : []);
          if (!callVisibleToAgent(row, mapping)) {
            return res.status(403).json(
              { error: 'This call is not in your scope.' });
          }
        }
        const out = await refreshRecordingLink(row, {});
        if (out.status === 200) {
          try { await audit(req, session, 'refresh_recording',
            'crm_calls', row.id); } catch { /* audit is best-effort here */ }
        }
        return res.status(out.status).json(out.json);
      }
      return res.status(400).json({ error: 'Unknown calls action.' });
    } catch {
      return res.status(502).json({ error: 'MyOperator sync failed. Try again shortly.' });
    }
  }

  const table = req.query.table;
  if (!TABLES[table]) return res.status(400).json({ error: 'Unknown table.' });
  if (req.query.id !== undefined && !/^\d+$/.test(String(req.query.id))) {
    return res.status(400).json({ error: 'Bad id.' });
  }
  const id = req.query.id;
  const scoped = TABLES[table].agentScoped && !isAdmin;

  try {
    if (req.method === 'GET') {
      if (TABLES[table].adminOnlyRead && !isAdmin) return res.status(403).json({ error: 'Admin access required.' });
      // Newest-first + limit, reversed back to ascending for the UI:
      // PostgREST caps a response at ~1000 rows, so oldest-first ordering
      // would silently hide the NEWEST leads/messages as tables grow.
      const newest = (rows) => Array.isArray(rows) ? rows.slice().reverse() : rows;
      if (scoped && table === 'crm_messages') {
        // Agent sees the full thread of chats assigned to them plus the
        // claimable Unassigned pool, matched by CANONICAL identity so a
        // message stored as 98765... / 098765... / +91 98765... is the
        // same thread. Any identity another agent holds (any format
        // duplicate) is excluded entirely. Messages are paged newest
        // first and filtered server-side by identity before anything
        // is returned — another agent's rows never leave the server.
        const chatScopes = await Promise.all([
          fetchPaged('crm_chats?select=phone&agent=eq.' +
            encodeURIComponent(session.name) + '&order=id.desc'),
          fetchPaged('crm_chats?select=phone&agent=eq.&order=id.desc'),
          fetchPaged('crm_chats?select=phone&agent=is.null&order=id.desc'),
        ]);
        const tainted = await taintedIdentities(session.name);
        const allowed = new Set();
        for (const c of chatScopes.flat()) {
          const k = identityKey(c.phone);
          if (k && !tainted.has(k)) allowed.add(k);
        }
        // Chat row missing (webhook recording hiccup) must not hide a
        // thread whose messages are assigned to this agent; the inbox
        // synthesises the row. Tainted identities stay excluded.
        try {
          const ownMsgs = await fetchPaged('crm_messages?select=phone&agent=eq.' +
            encodeURIComponent(session.name) + '&order=id.desc');
          for (const m of ownMsgs) {
            const k = identityKey(m.phone);
            if (k && !tainted.has(k)) allowed.add(k);
          }
        } catch { /* chat-scope above still applies */ }
        const byId = new Map();
        for (let offset = 0; offset < 50000 && byId.size < 1000; offset += 1000) {
          const r = await sb('crm_messages?select=*&order=id.desc&limit=1000&offset=' + offset);
          if (!r.ok || !Array.isArray(r.body)) {
            return res.status(502).json({ error: 'database query failed' });
          }
          for (const row of r.body) {
            if (allowed.has(identityKey(row.phone))) byId.set(row.id, row);
          }
          if (r.body.length < 1000) break;
        }
        const rows = [...byId.values()].sort((a, b) => a.id - b.id).slice(-1000);
        return res.status(200).json(sanitizeRows(table, rows));
      }
      if (scoped && table === 'crm_chats') {
        // Shared inbox: own chats + unassigned (claimable) chats only,
        // paged, with duplicate-identity taint exclusion.
        const parts = await Promise.all([
          fetchPaged('crm_chats?agent=eq.' + encodeURIComponent(session.name) +
            '&select=*&order=id.desc'),
          fetchPaged('crm_chats?agent=eq.&select=*&order=id.desc'),
          fetchPaged('crm_chats?agent=is.null&select=*&order=id.desc'),
        ]);
        const byId = new Map();
        for (const part of parts) for (const row of part) byId.set(row.id, row);
        const tainted = await taintedIdentities(session.name);
        const rows = [...byId.values()]
          .filter(c => String(c.agent || '').trim() === session.name ||
            !tainted.has(identityKey(c.phone)))
          .sort((a, b) => a.id - b.id).slice(-1000);
        return res.status(200).json(sanitizeRows(table, rows));
      }
      if (table === 'crm_calls' && scoped) {
        // Own calls + unlocked claimable pool (predicted primary or
        // Unassigned). Final scopeCallsForSession filter is the guard:
        // a locked call of another agent, and unknown-provider-agent
        // calls, never leave the server.
        const usersR = await sb('crm_users?select=id,name,email,role,rights&limit=200');
        const mapping = agentMappingFor(session,
          usersR.ok && Array.isArray(usersR.body) ? usersR.body : []);
        // Claimable-pool model: own calls (incl. locked) + every
        // UNLOCKED call (predicted primary stays claimable by the pool,
        // first claim locks). scopeCallsForSession below removes
        // unknown-provider-agent rows and any other agent's locked call.
        const parts = [
          'crm_calls?agent=eq.' + encodeURIComponent(session.name) + '&select=*&order=id.desc',
          'crm_calls?agent_locked=eq.false&select=*&order=id.desc',
        ];
        for (const e of (mapping.emails || [])) {
          parts.push('crm_calls?agent_email=eq.' +
            encodeURIComponent(e) + '&select=*&order=id.desc');
        }
        if (mapping.extension) parts.push('crm_calls?agent_extension=eq.' +
          encodeURIComponent(mapping.extension) + '&select=*&order=id.desc');
        for (const nm of (mapping.names || [])) {
          parts.push('crm_calls?agent_name=eq.' +
            encodeURIComponent(nm) + '&select=*&order=id.desc');
        }
        const fetched = await Promise.all(parts.map(x => fetchPaged(x)));
        const byId = new Map();
        for (const part of fetched) for (const row of part) byId.set(row.id, row);
        const rows = scopeCallsForSession([...byId.values()], session, mapping)
          .sort((a, b) => a.id - b.id).slice(-1000);
        return res.status(200).json(rows);
      }
      if (table === 'crm_followups' && isAdmin) {
        try { await healFollowupAgents(req, session); } catch { /* list still returns */ }
      }
      let path = table + '?select=*&order=id.desc&limit=1000';
      if (table === 'crm_users' && !isAdmin) {
        path = 'crm_users?id=eq.' + encodeURIComponent(session.uid) + '&select=id,name,email,phone,role,rights';
      } else if (scoped) {
        path = table + '?agent=eq.' + encodeURIComponent(session.name) + '&select=*&order=id.desc&limit=1000';
      }
      const r = await sb(path);
      if (table === 'crm_users' && isAdmin && r.ok) {
        try { await cleanupOrphanAssignments(req, session); } catch { /* list still returns */ }
      }
      if (table === 'crm_followups' && isAdmin && r.ok && Array.isArray(r.body)) {
        // Last-line display guard: a pending follow-up still stored on an
        // admin name (no agent exists yet, heal could not place it) reads
        // as Unassigned, never as the admin. Done rows keep history.
        const usersR = await sb('crm_users?select=name,role&limit=200');
        const adminNames = new Set((usersR.ok && Array.isArray(usersR.body)
          ? usersR.body : []).filter(u => u.role === 'Admin')
          .map(u => String(u.name || '').trim()));
        if (adminNames.size) {
          for (const f of r.body) {
            if (!normalizeDone(f.done) &&
                adminNames.has(String(f.agent || '').trim())) f.agent = '';
          }
        }
      }
      return res.status(r.status).json(sanitizeRows(table, newest(r.body)));
    }

    // Temporary preview viewer session: reads only, never writes real data.
    if (session.preview) {
      await audit(req, session, 'write_denied_preview', table, id);
      return res.status(403).json({ error: 'Preview login is read-only.' });
    }
    // First-login / admin-reset temporary password: no CRM writes until
    // the agent sets their own password (change-password re-issues the
    // session without this flag).
    if (session.mcp) {
      return res.status(403).json({
        error: 'Please set your own password first, then continue.',
        must_change_password: true });
    }
    // All mutations below: rate-limit per signed-in user.
    if (rateLimited(req, 'db-write:' + session.uid, 300, 60 * 1000)) return tooMany(res);

    // Claim an unassigned shared-inbox chat: the ONE agent chat write.
    // Body must be exactly {claim:true}; the update is guarded on the chat
    // still being unassigned, so a race has exactly one winner and an
    // agent can never claim (steal) another agent's chat.
    if (req.method === 'PATCH' && table === 'crm_chats' && !isAdmin &&
        req.body && req.body.claim === true &&
        Object.keys(req.body).length === 1) {
      if (!id) return res.status(400).json({ error: 'Id is required.' });
      // Guard on the EXACT current value (covers '', NULL and whitespace):
      // if another agent claimed it after this read, the PATCH matches
      // nothing and the claim is denied — exactly one winner.
      const cur = await sb('crm_chats?select=agent,phone&id=eq.' + id + '&limit=1');
      const curAgent = (cur.ok && Array.isArray(cur.body) && cur.body[0])
        ? cur.body[0].agent : undefined;
      const curPhone = (cur.ok && Array.isArray(cur.body) && cur.body[0])
        ? cur.body[0].phone : '';
      const dupTainted = curPhone
        ? (await taintedIdentities(session.name)).has(identityKey(curPhone))
        : false;
      if (curAgent !== undefined && !String(curAgent || '').trim() && !dupTainted) {
        const guard = curAgent === null ? '&agent=is.null'
          : '&agent=eq.' + encodeURIComponent(curAgent);
        const r = await sb('crm_chats?id=eq.' + id + guard, {
          method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ agent: session.name,
            updated_at: new Date().toISOString() }),
        });
        if (r.ok && Array.isArray(r.body) && r.body.length) {
          // Duplicate-row race: another agent may have claimed a
          // format-variant duplicate at the same moment. If so, roll
          // this claim back and deny — one customer, one agent.
          const nowTainted = curPhone
            ? (await taintedIdentities(session.name)).has(identityKey(curPhone))
            : false;
          if (nowTainted) {
            await sb('crm_chats?id=eq.' + id + '&agent=eq.' +
              encodeURIComponent(session.name), { method: 'PATCH',
              body: JSON.stringify({ agent: curAgent }) });
            await audit(req, session, 'claim_chat_denied_duplicate_race', table, id);
            return res.status(409).json({
              error: 'This chat is already assigned to another agent. Refresh the inbox.' });
          }
          await audit(req, session, 'claim_chat', table, id);
          return res.status(200).json(sanitizeRows(table, r.body));
        }
      }
      await audit(req, session, 'claim_chat_denied', table, id);
      return res.status(409).json({
        error: 'This chat is already assigned to another agent. Refresh the inbox.' });
    }

    // Calls: first claim wins (agent), admin reassigns anyone. These are
    // the only crm_calls writes from the browser; rows are webhook-created.
    if (req.method === 'PATCH' && table === 'crm_calls' &&
        req.body && (req.body.claim === true || 'reassign_agent' in req.body)) {
      if (!id) return res.status(400).json({ error: 'Id is required.' });
      const cur = await fetchRow('crm_calls', id);
      if (!cur) return res.status(404).json({ error: 'Call not found.' });
      let verdict;
      if (req.body.claim === true) {
        // Scope check inside claimCall: only calls in the caller's
        // claimable pool can be claimed (no sequential-id guessing).
        const usersR = await sb('crm_users?select=id,name,email,role,rights&limit=200');
        const mapping = agentMappingFor(session,
          usersR.ok && Array.isArray(usersR.body) ? usersR.body : []);
        verdict = claimCall(cur, session, mapping);
      } else {
        const usersR = await sb('crm_users?select=name,role&limit=200');
        verdict = reassignCall(cur, session, req.body.reassign_agent,
          usersR.ok && Array.isArray(usersR.body) ? usersR.body : []);
      }
      if (!verdict.ok) {
        await audit(req, session, 'call_assign_denied', table, id);
        return res.status(verdict.status).json({ error: verdict.error });
      }
      if (verdict.already) return res.status(200).json([cur]);
      // Guarded update: a claim only lands if the call is still in
      // exactly the state read (agent + lock unchanged; race = exactly
      // one winner, second claim matches nothing -> 409). Covers the
      // provider-mapped handler row (locked, agent still empty).
      let guard = '';
      if (req.body.claim === true && !isAdmin) {
        guard = '&agent_locked=eq.' + (cur.agent_locked ? 'true' : 'false') +
          '&agent=eq.' + encodeURIComponent(cur.agent || '');
      }
      const r = await sb('crm_calls?id=eq.' + id + guard, {
        method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ agent: verdict.row.agent,
          agent_locked: verdict.row.agent_locked,
          updated_at: new Date().toISOString() }),
      });
      if (!r.ok || !Array.isArray(r.body) || !r.body.length) {
        await audit(req, session, 'call_assign_denied_race', table, id);
        return res.status(409).json({
          error: 'This call is already assigned to another agent. Refresh Calls.' });
      }
      await audit(req, session,
        req.body.claim === true ? 'claim_call' : 'reassign_call', table, id,
        { agent: verdict.row.agent });
      return res.status(200).json(r.body);
    }

    // Agents can read their chats/messages but never write them: a fake
    // outbound row would otherwise unlock the Mark Done gate below.
    if (req.method === 'PATCH' && table === 'crm_calls') {
      // Only claim/reassign above may change a call; no generic edit
      // (prevents admin self-assignment or history tampering).
      return res.status(403).json({ error: 'Calls are read-only. Use claim or reassign.' });
    }
    if ((req.method === 'POST' || req.method === 'PATCH') &&
        TABLES[table].agentReadOnly && !isAdmin) {
      await audit(req, session, 'write_denied_agent_readonly', table, id);
      return res.status(403).json({ error: 'Chats and messages are read-only for agents.' });
    }

    if (req.method === 'POST') {
      if (TABLES[table].adminOnlyWrite && !isAdmin) return res.status(403).json({ error: 'Admin access required.' });
      if (TABLES[table].serverCreateOnly) return res.status(403).json({ error: 'This record is created by the system.' });
      const row = pick(table, req.body || {});
      if (!isAdmin && table === 'crm_leads') {
        const sr = await sessionRights(session);
        if (sr.error) return res.status(502).json({ error: 'Permissions could not be checked. Try again.' });
        if (!agentHasRight(sr.rights, 'add_lead')) {
          await audit(req, session, 'write_denied_rights', table, null, { right: 'add_lead' });
          return res.status(403).json({ error: 'You do not have permission to add leads. Ask the admin.' });
        }
      }
      if (table === 'crm_leads' && 'notes' in row) {
        row.notes = sanitizeNoteText(row.notes).slice(0, 4000);
      }
      if (scoped) row.agent = session.name; // agent-created rows belong to the agent
      if (table === 'crm_leads') {
        // Creator marker is server-set only (never in the field allowlist).
        // Agents cannot forge a Meta lead: source/source_lead_id are stripped
        // and source is forced to 'Manual', so their leads never qualify for
        // echo credit. Phone is kept (agent must be able to call the lead
        // they entered); it cannot be changed later (PATCH strips it).
        row.created_by = isAdmin ? 'admin' : 'agent';
        if (!isAdmin) {
          delete row.source_lead_id;
          row.source = 'Manual';
        }
      }
      if (table === 'crm_followups') {
        row.done = false; // never create-already-done, any role: Mark Done goes through the gate
        const identity = fuIdentity(row);
        if (identity) row.phone = identity; // fb:/ig: is an identity, never a dialable number
        else {
          const d = last10(row.phone) || last10(row.name);
          if (d.length === 10) row.phone = '+91' + d; else delete row.phone;
        }
      }
      if (isAdmin) {
        const aErr = await assignmentError(table, row);
        if (aErr) return res.status(400).json({ error: aErr });
      }
      if (table === 'crm_users') {
        const pass = String((req.body || {}).pass || (req.body || {}).password || '');
        if (!row.email || pass.length < 8) {
          return res.status(400).json({ error: 'Agent email and an 8+ character password are required.' });
        }
        row.email = String(row.email).trim().toLowerCase();
        row.role = row.role === 'Admin' ? 'Admin' : 'Agent';
        if (authMode() === 'supabase') {
          const created = await supaAuth('admin/users', {
            method: 'POST',
            body: JSON.stringify({ email: row.email, password: pass, email_confirm: true }),
          });
          if (!created.ok || !created.body || !created.body.id) {
            return res.status(502).json({ error: 'Agent login could not be created. Check the email is not already in use.' });
          }
          row.auth_user_id = created.body.id;
        } else {
          row.pass_hash = hashPassword(pass);
        }
      }
      if (table === 'crm_users') {
        // Auto-setup: default edit rights + assignment settings, and a
        // forced password change on first login — no manual step.
        if (row.role === 'Agent') row.rights = JSON.stringify(withDefaultAgentRights(row.rights));
        row.must_change_password = true;
      }
      if (table === 'crm_users') sanitizeAssignRights(row);
      let r = await sb(table, { method: 'POST', body: JSON.stringify(row) });
      if (!r.ok && table === 'crm_users' &&
          ('must_change_password' in row || 'target_amount' in row)) {
        // sql/007+008 not run yet: retry without the new columns
        // (target still persists inside rights.target).
        const retry = { ...row }; delete retry.must_change_password;
        delete retry.target_amount; delete retry.target_matured_count;
        const r2 = await sb(table, { method: 'POST', body: JSON.stringify(retry) });
        if (r2.ok) r = r2;
      }
      if (r.ok) await audit(req, session, 'create', table,
        Array.isArray(r.body) && r.body[0] && r.body[0].id,
        { fields: Object.keys(row) }); // field names only, never values
      // A lead created already assigned pulls its pending follow-ups to
      // the same agent (stored names from before the lead existed).
      if (r.ok && table === 'crm_leads' && String(row.agent || '').trim()) {
        try {
          const casc = await cascadeLeadAgent(row, '');
          if (casc.followups || casc.chats) {
            await audit(req, session, 'cascade_lead_agent', table,
              Array.isArray(r.body) && r.body[0] && r.body[0].id,
              { agent: row.agent, ...casc });
          }
        } catch { /* distribution on next login/view self-heals */ }
      }
      // New agent: immediately distribute the Unassigned backlog by
      // department / priority weight / daily cap, so their first login
      // already has leads, follow-ups, chats and carts. Best-effort —
      // login also distributes, so a failure here self-heals.
      if (r.ok && table === 'crm_users' && row.role === 'Agent') {
        try {
          const dist = await distributeUnassignedWork();
          await audit(req, session, 'distribute_unassigned', table,
            Array.isArray(r.body) && r.body[0] && r.body[0].id,
            { trigger: 'agent_created', ...dist });
        } catch { /* login distribution is the safety net */ }
      }
      return res.status(r.status).json(sanitizeRows(table, r.body));
    }

    if (req.method === 'PATCH') {
      if (!id) return res.status(400).json({ error: 'Id is required.' });
      if (TABLES[table].adminOnlyWrite && !isAdmin) return res.status(403).json({ error: 'Admin access required.' });
      const row = pick(table, req.body || {});
      let existing = null;
      if (scoped || table === 'crm_followups' || table === 'crm_leads') existing = await fetchRow(table, id);
      if (scoped) {
        if (!existing || existing.agent !== session.name) {
          await audit(req, session, 'patch_denied_not_assigned', table, id);
          return res.status(403).json({ error: 'This record is not assigned to you.' });
        }
        delete row.agent; // agents cannot reassign / steal / dump a lead
        if (table === 'crm_leads') {
          // Lead identity is immutable for agents: repointing phone/source/
          // source_lead_id at another customer would steal echo credit and
          // chat visibility for that customer. Admin may edit (audited).
          delete row.phone;
          delete row.source;
          delete row.source_lead_id;
        }
        if (table === 'crm_followups') {
          // Customer identity is immutable for agents: renaming the follow-up
          // (or swapping its phone) must not point the gate at another chat.
          delete row.name;
          delete row.phone;
        }
      }
      // Server-enforced edit rights (UI disabling is not a rule).
      // Missing right keys fall back to defaults; an explicit false
      // saved by admin blocks the field here.
      if (!isAdmin && table === 'crm_leads') {
        const sr = await sessionRights(session);
        if (sr.error) return res.status(502).json({ error: 'Permissions could not be checked. Try again.' });
        const rights = sr.rights;
        const fieldRight = { requirement: 'edit_requirement',
          status: 'edit_status', value: 'edit_value', notes: 'edit_notes' };
        for (const [field, right] of Object.entries(fieldRight)) {
          if (field in row && !agentHasRight(rights, right)) {
            await audit(req, session, 'write_denied_rights', table, id, { right });
            return res.status(403).json({
              error: 'You do not have permission to edit this field. Ask the admin.' });
          }
        }
        if (req.body && (req.body.append_note || req.body.append_call) &&
            !agentHasRight(rights, 'edit_notes')) {
          await audit(req, session, 'write_denied_rights', table, id, { right: 'edit_notes' });
          return res.status(403).json({
            error: 'You do not have permission to add notes. Ask the admin.' });
        }
      }
      // Server-append ONLY for lead notes / call-baatein: author and
      // IST stamp come from the session, client stamp/author text is
      // stripped, and a direct notes PATCH that changes history is
      // rejected for every role (identical value is stripped as a
      // no-op). The append itself is a conditional update (guarded on
      // the exact previous notes, retried) further below, so
      // simultaneous admin+agent appends cannot lose an entry.
      let appendEntry = null;
      if (table === 'crm_leads' && req.body &&
          (req.body.append_note || req.body.append_call)) {
        if (!existing) return res.status(404).json({ error: 'Lead not found.' });
        delete row.notes; // client notes never ride along with an append
        if (req.body.append_call) {
          const c = req.body.append_call || {};
          const disp = sanitizeNoteText(c.disposition).slice(0, 120);
          const summary = sanitizeNoteText(c.summary).slice(0, 1000);
          if (!disp) return res.status(400).json({ error: 'Call outcome is required.' });
          appendEntry = '[' + istStamp() + '] Call: ' + disp +
            (summary ? ' — Baat: ' + summary : '') + ' — by ' + session.name;
        } else {
          const note = sanitizeNoteText(req.body.append_note).slice(0, 2000);
          if (!note) return res.status(400).json({ error: 'Write a note first.' });
          appendEntry = '[' + istStamp() + '] Note: ' + note + ' — by ' + session.name;
        }
      } else if (table === 'crm_leads' && 'notes' in row) {
        if (!existing) return res.status(404).json({ error: 'Lead not found.' });
        if (String(row.notes || '') === String(existing.notes || '')) {
          delete row.notes; // unchanged echo from a form: no-op
        } else {
          await audit(req, session, 'notes_direct_patch_denied', table, id);
          return res.status(403).json({
            error: 'Notes history is server-append only. Add a new note instead of editing notes directly.' });
        }
      }
      if (table === 'crm_abandoned_carts') {
        // 'done' is never client-settable: it syncs only from the real
        // follow-up Mark Done gate below, so the cart badge cannot be faked.
        if ('followup_status' in row &&
            !['assigned', 'contacted'].includes(row.followup_status))
          return res.status(400).json({ error: 'Invalid follow-up status.' });
        if ('agent_note' in row) row.agent_note = String(row.agent_note || '').slice(0, 2000);
      }
      if (isAdmin) {
        const aErr = await assignmentError(table, row);
        if (aErr) return res.status(400).json({ error: aErr });
      }
      if (table === 'crm_users' && row.email) row.email = String(row.email).trim().toLowerCase();
      if (table === 'crm_followups' && 'done' in row) row.done = normalizeDone(row.done);
      if (table === 'crm_followups' && row.done === true &&
          !(existing && normalizeDone(existing.done))) {
        if (!isAdmin && !(await markDoneAllowed(existing))) {
          await audit(req, session, 'mark_done_denied', table, id);
          return res.status(409).json({
            error: 'Reply to this customer first (WhatsApp, Facebook or Instagram). Mark Done unlocks after your reply is recorded.',
          });
        }
        if (isAdmin) await audit(req, session, 'mark_done_admin_override', table, id);
      }
      if (table === 'crm_users' && ('rights' in row ||
          'target_amount' in row || 'target_matured_count' in row)) {
        // Merge rights so editing assignment settings never wipes edit-rights
        // and vice versa (string or object form both accepted). A target-only
        // PATCH also merges, so target_amount mirrors into rights.target
        // without wiping the agent's saved rights.
        const cur = await fetchRow('crm_users', id);
        // Deep-preserving merge: assignment/target saves never wipe
        // rights.myoperator or the edit-rights checkboxes (and a
        // partial mapping update keeps the other mapping fields).
        if (cur) row.rights = mergeRightsPreserving(cur.rights, row.rights);
        sanitizeAssignRights(row);
      }
      if (table === 'crm_followups' && 'done' in row) {
        // done_at is set only on the false->true transition; a repeat
        // done PATCH never overwrites the first completion time.
        if (row.done && !(existing && normalizeDone(existing.done))) {
          row.done_at = new Date().toISOString();
        } else if (!row.done) row.done_at = null;
      }
      let r;
      if (appendEntry) {
        // Optimistic concurrency: PATCH only if notes still equal the
        // value we read; on a lost race re-read and append after the
        // winner's entry. Bounded retries, then 409 (never overwrite).
        r = null;
        for (let attempt = 0; attempt < 5 && !r; attempt++) {
          const cur = attempt === 0 ? existing : await fetchRow(table, id);
          if (!cur) return res.status(404).json({ error: 'Lead not found.' });
          if (scoped && cur.agent !== session.name) {
            return res.status(403).json({ error: 'This record is not assigned to you.' });
          }
          const prev = String(cur.notes || '');
          const guard = cur.notes == null ? '&notes=is.null'
            : '&notes=eq.' + encodeURIComponent(prev);
          const body = { ...row,
            notes: prev.replace(/\s+$/, '')
              ? prev.replace(/\s+$/, '') + '\n' + appendEntry : appendEntry };
          const up = await sb(table + '?id=eq.' + id + guard, {
            method: 'PATCH', headers: { Prefer: 'return=representation' },
            body: JSON.stringify(body) });
          if (up.ok && Array.isArray(up.body) && up.body.length) r = up;
          else if (!up.ok) r = up;
        }
        if (!r) return res.status(409).json({
          error: 'Another note was just added. Refresh and add your note again.' });
      } else {
        r = await sb(table + '?id=eq.' + id, { method: 'PATCH', body: JSON.stringify(row) });
      }
      if (!r.ok && table === 'crm_users' &&
          ('target_amount' in row || 'target_matured_count' in row)) {
        // sql/008 not run yet: target still saved in rights.target.
        const retry = { ...row };
        delete retry.target_amount; delete retry.target_matured_count;
        const r2 = await sb(table + '?id=eq.' + id,
          { method: 'PATCH', body: JSON.stringify(retry) });
        if (r2.ok) r = r2;
      }
      if (!r.ok && table === 'crm_followups' && 'done_at' in row) {
        const retry = { ...row }; delete retry.done_at; // sql/007 pending
        const r2 = await sb(table + '?id=eq.' + id,
          { method: 'PATCH', body: JSON.stringify(retry) });
        if (r2.ok) r = r2;
      }
      // Assignment-settings change (department/weight/cap) can unlock
      // backlog that was capped or department-blocked: redistribute.
      if (r.ok && table === 'crm_users' && 'rights' in row) {
        try {
          const dist = await distributeUnassignedWork();
          await audit(req, session, 'distribute_unassigned', table, id,
            { trigger: 'assign_settings', ...dist });
        } catch { /* login distribution is the safety net */ }
      }
      // Lead reassigned (or unassigned) by admin: linked pending
      // follow-ups move to the new agent in the same request, so the
      // Follow-ups tab and the agent's list change immediately; the 5s
      // probe (followups hash includes agent) refreshes other logins.
      if (r.ok && table === 'crm_leads' && 'agent' in row && existing &&
          String(existing.agent || '').trim() !== String(row.agent || '').trim()) {
        try {
          const casc = await cascadeLeadAgent(
            { phone: row.phone || existing.phone, agent: row.agent },
            existing.agent);
          if (casc.followups || casc.chats) {
            await audit(req, session, 'cascade_lead_agent', table, id,
              { from: String(existing.agent || ''), to: String(row.agent || ''),
                ...casc });
          }
        } catch { /* distribution on next login/view self-heals */ }
      }
      if (r.ok && table === 'crm_followups' && 'done' in row) {
        // Keep the abandoned-cart badge in sync with the gated follow-up.
        // Best-effort: before sql/006 runs this table may not exist yet.
        try {
          await sb('crm_abandoned_carts?followup_id=eq.' + id + '&status=eq.assigned',
            { method: 'PATCH', body: JSON.stringify({
              followup_status: row.done ? 'done' : 'assigned',
              updated_at: new Date().toISOString() }) });
        } catch { /* cart sync never blocks Mark Done */ }
      }
      if (r.ok) await audit(req, session, 'update', table, id, { fields: Object.keys(row) });
      return res.status(r.status).json(sanitizeRows(table, r.body));
    }

    if (req.method === 'DELETE') {
      if (!isAdmin) {
        await audit(req, session, 'delete_denied_agent', table, id);
        return res.status(403).json({ error: 'Only the admin can delete records.' });
      }
      if (!id) return res.status(400).json({ error: 'Id is required.' });
      let reassigned = null;
      if (table === 'crm_users') {
        const victim = await fetchRow(table, id);
        if (victim && victim.role !== 'Admin' && victim.name) {
          reassigned = await reassignRemovedAgent(String(victim.name).trim());
          await audit(req, session, 'reassign_removed_agent', table, id,
            { removed_agent: String(victim.name).trim(), ...reassigned });
        }
      }
      const r = await sb(table + '?id=eq.' + id, { method: 'DELETE' });
      if (r.ok) await audit(req, session, 'delete', table, id);
      if (r.ok && reassigned) {
        // Removed agent's work is Unassigned now: hand it to the
        // remaining agents immediately instead of parking it.
        try {
          const dist = await distributeUnassignedWork();
          await audit(req, session, 'distribute_unassigned', table, id,
            { trigger: 'agent_removed', ...dist });
        } catch { /* next login/view distribution self-heals */ }
      }
      return res.status(r.ok ? 200 : r.status).json(
        reassigned ? { ok: r.ok, reassigned } : { ok: r.ok });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
