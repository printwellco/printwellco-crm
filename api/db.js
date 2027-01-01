// Authenticated CRM data API. Every request needs a valid JWT session cookie.
// This is NOT a generic proxy: tables, fields and row scope are allowlisted here.
// Server-enforced rules (hiding a button in the UI is not a rule):
//  - No/invalid/expired JWT -> 401. Nothing is readable or writable anonymously.
//  - Agents NEVER delete anything (any table), cannot write users,
//    cannot read orders/campaigns (admin-only tabs).
//  - Agents see and edit ONLY rows assigned to them (agent = their name):
//    leads, follow-ups, chats, messages. They cannot reassign a lead,
//    cannot take another agent's lead, new rows are forced to themselves.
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
//    customer messages and Priya bot replies (sender='priya') never unlock it.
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
//  - Removed agents: deleting a crm_users agent reassigns their leads and
//    chats to Unassigned ('') and pending follow-ups to the admin, so a
//    removed name never keeps showing as assigned. Work orphaned by an
//    earlier removal (before this rule) is cleaned the same way on the
//    next admin user-list load. Admin assignment to a name that is not a
//    current user is rejected (400).
//  - Writes are rate-limited per user; every write/delete is audit-logged.
import { sb, supaAuth, authMode, readSession, sanitizeRows, hashPassword,
  dbConfig, rateLimited, tooMany, audit } from './_lib.js';
import sendMessageHandler from './_send-message.js';
import crypto from 'node:crypto';

const TABLES = {
  crm_users:     { adminOnlyWrite: true,  fields: ['name', 'email', 'phone', 'role', 'rights'] },
  crm_leads:     { agentScoped: true, fields: ['name', 'phone', 'email', 'address', 'source', 'platform', 'campaign', 'form', 'requirement', 'notes', 'status', 'agent', 'value', 'lead_date', 'source_lead_id'] },
  crm_followups: { agentScoped: true, fields: ['name', 'phone', 'note', 'agent', 'time', 'done'] },
  crm_orders:    { adminOnlyRead: true, adminOnlyWrite: true, fields: ['order_no', 'customer', 'email', 'phone', 'address', 'items', 'total', 'payment', 'fulfilment', 'order_date'] },
  crm_campaigns: { adminOnlyRead: true, adminOnlyWrite: true, fields: ['name', 'status', 'start_date', 'views', 'reach', 'clicks', 'spent', 'budget', 'result'] },
  crm_chats:     { agentScoped: true, agentReadOnly: true, fields: ['name', 'phone', 'agent', 'status', 'last_message', 'updated_at'] },
  crm_messages:  { agentScoped: true, agentReadOnly: true, fields: ['chat_id', 'phone', 'sender', 'body', 'text', 'agent', 'direction', 'wa_message_id', 'created_at'] },
  // Abandoned carts: agents see only carts assigned to them and may patch
  // only their note / follow-up status. Creating a cart is server-only
  // (ingest with CRON_SECRET); identity, timers and send state are never
  // client-writable. Settings (template/offer config) are admin-only.
  crm_abandoned_carts: { agentScoped: true, serverCreateOnly: true, fields: ['agent_note', 'followup_status'] },
  crm_settings:  { adminOnlyRead: true, adminOnlyWrite: true, fields: ['key', 'value'] },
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
      : /^\+?91\d{10}$/.test(String(row.phone || '').replace(/[\s-]/g, '')) &&
        last10(row.phone) === digits) &&
    Number.isFinite(Date.parse(row.created_at || '')) &&
    Date.parse(row.created_at) >= createdMs);
}

// ---- Removed-agent reassignment -------------------------------------------
// Assignment is by agent NAME string on leads/chats/follow-ups, so deleting
// the login alone left the removed name showing everywhere. Leads/chats go
// to Unassigned (admin reassigns from the ⚠ Unassigned filter); pending
// follow-ups go to the admin so reminders are never orphaned. Done
// follow-ups and message history keep the old name (history, not assignment).
async function reassignRemovedAgent(name, adminName) {
  const enc = encodeURIComponent(name);
  const counts = { leads: 0, chats: 0, followups: 0 };
  const jobs = [
    ['leads', 'crm_leads?agent=eq.' + enc, { agent: '' }],
    ['chats', 'crm_chats?agent=eq.' + enc, { agent: '' }],
    ['followups', 'crm_followups?agent=eq.' + enc + '&done=eq.false',
      { agent: adminName || '' }],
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
    const counts = await reassignRemovedAgent(name, session.name);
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
  if (users && table !== 'crm_followups') {
    const target = users.find(u => String(u.name || '').trim() === agent);
    if (target && target.role === 'Admin') {
      return 'Admin cannot be assigned leads. Assign to an agent or Unassigned.';
    }
  }
  const names = users ? users.map(u => String(u.name || '').trim()).filter(Boolean) : null;
  // Empty/unreadable team list = bad read (admin session implies at least
  // the admin row exists): do not block work on it. A readable list that
  // simply lacks the name is the removed-agent case and is rejected.
  if (!names || !names.length) return null;
  if (!names.includes(agent)) {
    return agent + ' is not a current team member. Assign to an active agent or Unassigned.';
  }
  return null;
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
  if (!row || !('rights' in row)) return;
  const rights = parseRights(row.rights);
  const a = rights.assign;
  if (a && typeof a === 'object') {
    rights.assign = {
      department: DEPARTMENTS.includes(a.department) ? a.department : 'General',
      weight: Math.min(100, Math.max(0.1, Number(a.weight) || 1)),
      daily_cap: Math.max(0, Math.min(10000, Math.floor(Number(a.daily_cap) || 0))),
    };
  } else delete rights.assign;
  row.rights = JSON.stringify(rights); // canonical form (edit-rights already string)
}


// ---- Real-time sync probe (2 Jan 2027) -----------------------------------
// GET /api/db?sync=probe -> tiny signature per table (count + hash of
// id/status fields only, NO customer data). The signed-in CRM polls this
// every 5 seconds and runs the full refresh only when a signature
// changes, so a new Meta lead / Shopify order / chat / follow-up shows
// within ~5s without re-downloading every table every 5s. Scope matches
// the table GETs exactly: agents only ever hash their own rows, orders
// and campaigns stay admin-only (null for agents).
async function syncProbe(req, res, session, isAdmin) {
  if (rateLimited(req, 'db-probe:' + session.uid, 60, 60 * 1000)) return tooMany(res);
  const scope = isAdmin ? '' : '&agent=eq.' + encodeURIComponent(session.name);
  const jobs = {
    leads: 'crm_leads?select=id,status,agent,value&order=id.desc&limit=1000' + scope,
    followups: 'crm_followups?select=id,done,time,agent&order=id.desc&limit=1000' + scope,
    chats: 'crm_chats?select=id,status,agent,last_message&order=id.desc&limit=1000' + scope,
    orders: isAdmin ? 'crm_orders?select=id,order_no,payment,fulfilment,total&order=id.desc&limit=1000' : null,
    campaigns: isAdmin ? 'crm_campaigns?select=id,views,clicks,spent,result&order=id.desc&limit=1000' : null,
  };
  const keys = Object.keys(jobs).filter(k => jobs[k]);
  const results = await Promise.all(keys.map(k => sb(jobs[k])));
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
  for (const k of Object.keys(jobs)) if (!jobs[k]) out.tables[k] = null;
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
        // Agent sees the full thread of chats assigned to them: customer,
        // Priya (sender='priya', agent='') and echo rows included. Scope is
        // by assigned chat identity, never by message agent alone. Own
        // agent rows are merged too (chat reassigned since). Nothing from
        // another agent's chats is ever queried.
        const chatsR = await sb('crm_chats?select=phone&agent=eq.' +
          encodeURIComponent(session.name) + '&order=id.desc&limit=1000');
        const phones = [...new Set((Array.isArray(chatsR.body) ? chatsR.body : [])
          .map(c => String(c.phone || '').trim()).filter(Boolean))];
        const byId = new Map();
        const collect = (rows) => { if (Array.isArray(rows)) for (const row of rows) byId.set(row.id, row); };
        const own = await sb('crm_messages?select=*&agent=eq.' +
          encodeURIComponent(session.name) + '&order=id.desc&limit=1000');
        if (!own.ok) return res.status(own.status).json(sanitizeRows(table, own.body));
        collect(own.body);
        for (let i = 0; i < phones.length; i += 50) {
          const batch = phones.slice(i, i + 50)
            .map(p => encodeURIComponent(p)).join(',');
          const r = await sb('crm_messages?select=*&phone=in.(' + batch +
            ')&order=id.desc&limit=1000');
          if (!r.ok) return res.status(r.status).json(sanitizeRows(table, r.body));
          collect(r.body);
        }
        const rows = [...byId.values()].sort((a, b) => a.id - b.id).slice(-1000);
        return res.status(200).json(sanitizeRows(table, rows));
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
      return res.status(r.status).json(sanitizeRows(table, newest(r.body)));
    }

    // Temporary preview viewer session: reads only, never writes real data.
    if (session.preview) {
      await audit(req, session, 'write_denied_preview', table, id);
      return res.status(403).json({ error: 'Preview login is read-only.' });
    }
    // All mutations below: rate-limit per signed-in user.
    if (rateLimited(req, 'db-write:' + session.uid, 300, 60 * 1000)) return tooMany(res);

    // Agents can read their chats/messages but never write them: a fake
    // outbound row would otherwise unlock the Mark Done gate below.
    if ((req.method === 'POST' || req.method === 'PATCH') &&
        TABLES[table].agentReadOnly && !isAdmin) {
      await audit(req, session, 'write_denied_agent_readonly', table, id);
      return res.status(403).json({ error: 'Chats and messages are read-only for agents.' });
    }

    if (req.method === 'POST') {
      if (TABLES[table].adminOnlyWrite && !isAdmin) return res.status(403).json({ error: 'Admin access required.' });
      if (TABLES[table].serverCreateOnly) return res.status(403).json({ error: 'This record is created by the system.' });
      const row = pick(table, req.body || {});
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
      if (table === 'crm_users') sanitizeAssignRights(row);
      const r = await sb(table, { method: 'POST', body: JSON.stringify(row) });
      if (r.ok) await audit(req, session, 'create', table,
        Array.isArray(r.body) && r.body[0] && r.body[0].id,
        { fields: Object.keys(row) }); // field names only, never values
      return res.status(r.status).json(sanitizeRows(table, r.body));
    }

    if (req.method === 'PATCH') {
      if (!id) return res.status(400).json({ error: 'Id is required.' });
      if (TABLES[table].adminOnlyWrite && !isAdmin) return res.status(403).json({ error: 'Admin access required.' });
      const row = pick(table, req.body || {});
      let existing = null;
      if (scoped || table === 'crm_followups') existing = await fetchRow(table, id);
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
      if (table === 'crm_users' && 'rights' in row) {
        // Merge rights so editing assignment settings never wipes edit-rights
        // and vice versa (string or object form both accepted).
        const cur = await fetchRow('crm_users', id);
        if (cur) row.rights = { ...parseRights(cur.rights), ...parseRights(row.rights) };
        sanitizeAssignRights(row);
      }
      const r = await sb(table + '?id=eq.' + id, { method: 'PATCH', body: JSON.stringify(row) });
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
          reassigned = await reassignRemovedAgent(
            String(victim.name).trim(), session.name);
          await audit(req, session, 'reassign_removed_agent', table, id,
            { removed_agent: String(victim.name).trim(), ...reassigned });
        }
      }
      const r = await sb(table + '?id=eq.' + id, { method: 'DELETE' });
      if (r.ok) await audit(req, session, 'delete', table, id);
      return res.status(r.ok ? 200 : r.status).json(
        reassigned ? { ok: r.ok, reassigned } : { ok: r.ok });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
