// Print Well Co. CRM — MyOperator / Heyo calls + WhatsApp routing.
// Server only. Underscore file: NOT a Vercel function (12-function cap).
// Reached via vercel.json rewrite:
//   /api/myoperator-webhook -> /api/webhook?source=myoperator
// Heyo itself has no API; MyOperator (parent) Calling Webhooks POST JSON
// (Incall / After Call / Disposition, optional auth headers, 3 retries).
// The same fail-closed dispatch also accepts MyOperator WhatsApp message
// events if WhatsApp is routed through MyOperator as BSP.
//
// Honest boundary: actual ringing happens inside MyOperator/Heyo and
// the MyOperator hunt-group priority is the SOURCE OF TRUTH for who
// rings first. CRM priority weight is NOT call/ringing order and must
// not be copied into MyOperator as a ringing list; it only influences
// CRM assignment (predicted primary agent / claimable pool, WhatsApp
// chat assignment) together with department, current load and daily
// cap (reusing api/_lead.js). Set ringing priority directly in the
// MyOperator hunt group. The CRM records assignment + history.
// Kiara sending stays on the existing Meta path; if MyOperator becomes
// the BSP, the send path is an external decision (no credentials invented
// here). Kiara rules are unchanged: reply only to a customer-initiated
// message, quiet hours 21:00-09:00 IST block proactive sends, STOP opts out.
//
// Auth: shared secret header, fail closed. Env MYOPERATOR_WEBHOOK_SECRET
// must be set in Vercel and the same value sent by MyOperator as a custom
// header (X-MyOperator-Secret preferred; X-Webhook-Secret or
// Authorization: Bearer also accepted). Missing env -> 503, wrong/missing
// header -> 401. The secret is never logged or returned.
import crypto from 'node:crypto';
import { sb, dbConfig, canonicalPhone, isQuietHoursIST } from './_lib.js';
import { chooseAgent, agentAssignSettings, detectDepartment } from './_lead.js';

export const MYOPERATOR_WEBHOOK_PATH = '/api/myoperator-webhook';
export const MYOPERATOR_SECRET_ENV = 'MYOPERATOR_WEBHOOK_SECRET';

// ---- Auth (fail closed, timing-safe) ------------------------------------
export function verifyMyOperatorSecret(headers, envValue) {
  const expected = envValue === undefined
    ? process.env.MYOPERATOR_WEBHOOK_SECRET : envValue;
  if (!expected || String(expected).length < 12) {
    return { ok: false, status: 503,
      error: 'MyOperator webhook is not configured on the server.' };
  }
  const h = headers || {};
  const auth = String(h.authorization || h.Authorization || '');
  const given = String(
    h['x-myoperator-secret'] || h['x-webhook-secret'] ||
    (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '') || '');
  if (!given) return { ok: false, status: 401, error: 'Unauthorized.' };
  // Hash both sides to fixed length: timing-safe, no length leak.
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'Unauthorized.' };
  }
  return { ok: true, status: 200 };
}

// ---- Defensive payload helpers ------------------------------------------
const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
function flatten(payload) {
  // Merge common nesting: {data:{...}}, {call:{...}}, {message:{...}},
  // {event_data:{...}} — inner fields win, outer event/type kept.
  const p = (payload && typeof payload === 'object' && !Array.isArray(payload))
    ? payload : {};
  const out = { ...p };
  for (const k of ['data', 'call', 'message', 'event_data', 'payload', 'details']) {
    if (p[k] && typeof p[k] === 'object' && !Array.isArray(p[k])) {
      for (const [ik, iv] of Object.entries(p[k])) {
        if (out[ik] === undefined || out[ik] === '') out[ik] = iv;
      }
    }
  }
  return out;
}
function pick(p, keys) {
  for (const k of keys) {
    if (p[k] !== undefined && p[k] !== null && str(p[k]) !== '') return p[k];
  }
  return '';
}
export function parseCallTime(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' || /^\d{10,13}$/.test(str(v))) {
    const n = Number(v);
    const ms = n < 1e12 ? n * 1000 : n; // epoch seconds vs ms
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const s = str(v);
  // Naive "YYYY-MM-DD HH:mm:ss" from an Indian provider = IST wall time.
  const naive = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  const d = new Date(naive ? naive[1] + 'T' + naive[2] + '+05:30' : s);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
export function parseDurationSeconds(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v));
  const s = str(v);
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.round(Number(s)));
  const parts = s.split(':').map(x => Number(x));
  if (parts.length >= 2 && parts.every(Number.isFinite)) {
    return Math.max(0, parts.reduce((acc, x) => acc * 60 + x, 0));
  }
  const m = s.match(/(\d+)\s*(?:min|m)\b/i), sec = s.match(/(\d+)\s*(?:sec|s)\b/i);
  if (m || sec) return (m ? Number(m[1]) * 60 : 0) + (sec ? Number(sec[1]) : 0);
  return 0;
}
function normalizeDirection(v, p) {
  const s = str(v).toLowerCase();
  if (['in', 'inbound', 'incoming', 'received', '1'].includes(s)) return 'incoming';
  if (['out', 'outbound', 'outgoing', 'dialled', 'dialed', '2'].includes(s)) return 'outgoing';
  if (/inbound|incoming/.test(s)) return 'incoming';
  if (/outbound|outgoing/.test(s)) return 'outgoing';
  // Infer: a customer/caller field with no callee usually means inbound.
  if (pick(p, ['caller_number', 'caller', 'from_number'])) return 'incoming';
  return 'unknown';
}
function normalizeStatus(p, eventType, duration) {
  const raw = str(pick(p, ['call_status', 'status', 'disposition_status',
    'call_disposition', 'result', 'outcome'])).toLowerCase();
  if (/miss|no.?answer|unanswered|not.?answered|abandon/.test(raw)) return 'missed';
  if (/busy/.test(raw)) return 'busy';
  if (/fail|error|reject|declin|cancel/.test(raw)) return 'failed';
  if (/ring|in.?progress|ongoing|incall|in_call|started/.test(raw) ||
      /incall|in_call|ring/.test(eventType)) return 'ringing';
  if (/answer|connect|complete|success|ended|hangup|disposition/.test(raw) ||
      /after|disposition|complete|ended/.test(eventType)) {
    return duration > 0 ? 'answered' : 'completed';
  }
  if (duration > 0) return 'answered';
  return 'unknown';
}
function httpsUrl(v) {
  const s = str(v);
  return /^https:\/\/[^\s]+$/i.test(s) ? s.slice(0, 1000) : '';
}

// Normalize any MyOperator call webhook variant into a crm_calls row.
// Pure + defensive: unknown fields ignored, nothing invented.
export function normalizeMyOperatorCall(payload, eventHint = '') {
  const p = flatten(payload);
  const eventType = str(pick(p, ['event_type', 'event', 'webhook_type',
    'type', 'action']) || eventHint).toLowerCase().replace(/[\s-]+/g, '_');
  const direction = normalizeDirection(
    pick(p, ['direction', 'call_direction', 'call_type', 'type_of_call']), p);
  const caller = pick(p, ['caller_number', 'caller', 'from_number', 'from',
    'source_number', 'cli', 'customer_number', 'customer_phone', 'phone']);
  const callee = pick(p, ['callee_number', 'callee', 'to_number', 'to',
    'destination_number', 'called_number', 'customer_number',
    'customer_phone', 'phone']);
  const customerRaw = direction === 'outgoing' ? (callee || caller)
    : (caller || callee);
  const customerPhone = canonicalPhone(customerRaw) ||
    (str(customerRaw).replace(/\D/g, '').length >= 10
      ? '+' + str(customerRaw).replace(/\D/g, '') : '');
  const startedAt = parseCallTime(pick(p, ['start_time', 'started_at',
    'call_start_time', 'starttime', 'timestamp', 'created_at', 'time',
    'call_time', 'date_time']));
  const endedAt = parseCallTime(pick(p, ['end_time', 'ended_at',
    'call_end_time', 'endtime', 'hangup_time', 'completed_at']));
  let duration = parseDurationSeconds(pick(p, ['duration_seconds',
    'duration', 'call_duration', 'talk_time', 'billsec', 'duration_sec']));
  if (!duration && startedAt && endedAt) {
    duration = Math.max(0, Math.round(
      (Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  }
  let providerCallId = str(pick(p, ['call_id', 'uuid', 'call_uuid',
    'unique_id', 'uniqueid', 'id', 'callid', 'session_id', 'reference_id']));
  if (!providerCallId) {
    // Deterministic fallback so provider retries still dedupe to one row.
    if (!customerPhone && !startedAt) return null;
    providerCallId = 'fallback-' + crypto.createHash('sha256')
      .update([customerPhone, startedAt || '', direction].join('|'))
      .digest('hex').slice(0, 32);
  }
  const agentName = str(pick(p, ['agent_name', 'agent', 'executive_name',
    'user_name', 'handled_by', 'answered_by', 'employee_name'])).slice(0, 120);
  const agentEmail = str(pick(p, ['agent_email', 'executive_email',
    'user_email', 'email'])).toLowerCase().slice(0, 200);
  const agentExtension = str(pick(p, ['agent_extension', 'extension',
    'ext', 'agent_ext', 'executive_extension'])).slice(0, 40);
  return {
    provider: 'myoperator',
    provider_call_id: providerCallId.slice(0, 200),
    event_type: eventType.slice(0, 80) || 'call',
    direction,
    customer_phone: customerPhone,
    customer_name: str(pick(p, ['customer_name', 'caller_name', 'name',
      'contact_name'])).slice(0, 160),
    agent: '', // CRM agent name, resolved server-side (mapping/routing)
    agent_name: agentName,
    agent_email: agentEmail.includes('@') ? agentEmail : '',
    agent_extension: agentExtension,
    agent_locked: false,
    status: normalizeStatus(p, eventType, duration),
    disposition: str(pick(p, ['disposition', 'call_disposition',
      'disposition_name', 'wrap_up', 'notes'])).slice(0, 300),
    started_at: startedAt,
    ended_at: endedAt,
    duration_seconds: duration,
    recording_url: httpsUrl(pick(p, ['recording_url', 'recording',
      'call_recording_url', 'recording_link', 'audio_url'])),
    routing_source: 'MyOperator',
    routing_order: [],
    department: detectDepartment(str(pick(p, ['department', 'queue',
      'ivr_option', 'disposition', 'notes']))),
  };
}

// Dedupe/update merge for the same provider_call_id (Incall -> After Call
// -> Disposition, plus provider retries, possibly out of order). Pure.
// First-claim lock: once agent_locked, a later webhook never steals the
// call; before that, the agent who actually handled it (disposition /
// after-call) replaces the routing prediction.
export function mergeCallUpdate(existing, incoming) {
  if (!existing) return { ...incoming };
  const out = { ...existing };
  const terminal = ['answered', 'missed', 'busy', 'failed', 'completed'];
  // Terminal rank: a call that was answered/completed can never be
  // downgraded by a stale missed/busy/failed retry; a missed call can
  // still be corrected up to answered. Same-rank terminal flips keep
  // the first terminal state (stale retries do not rewrite history).
  const rank = (s) => (s === 'answered' || s === 'completed') ? 2
    : terminal.includes(s) ? 1 : 0;
  const incomingWinsTerminal = rank(incoming.status) > rank(existing.status);
  for (const k of ['customer_phone', 'customer_name', 'recording_url',
    'department']) {
    if (incoming[k]) out[k] = incoming[k];
  }
  // Provider handler identity: once locked, a stale/other event must
  // not overwrite who handled the call.
  if (!existing.agent_locked || !existing.agent ||
      incoming.agent === existing.agent) {
    for (const k of ['agent_name', 'agent_email', 'agent_extension']) {
      if (incoming[k]) out[k] = incoming[k];
    }
  }
  // Disposition: only a terminal event at least as strong as the stored
  // state may replace it; a ringing/stale retry never does.
  if (incoming.disposition &&
      (rank(incoming.status) >= rank(existing.status) &&
       rank(incoming.status) > 0 || !existing.disposition)) {
    out.disposition = incoming.disposition;
  }
  if (incoming.event_type) out.event_type = incoming.event_type;
  if (incoming.direction && incoming.direction !== 'unknown') {
    out.direction = incoming.direction;
  }
  if (incoming.started_at &&
      (!out.started_at || incoming.started_at < out.started_at)) {
    out.started_at = incoming.started_at;
  }
  if (incoming.ended_at &&
      (!out.ended_at || incoming.ended_at > out.ended_at)) {
    out.ended_at = incoming.ended_at;
  }
  out.duration_seconds = Math.max(Number(out.duration_seconds) || 0,
    Number(incoming.duration_seconds) || 0);
  if (incomingWinsTerminal) out.status = incoming.status;
  else if (!terminal.includes(out.status) && incoming.status &&
           rank(incoming.status) === 0) {
    out.status = incoming.status;
  }
  if (Array.isArray(existing.routing_order) && existing.routing_order.length) {
    out.routing_order = existing.routing_order;
  } else if (Array.isArray(incoming.routing_order)) {
    out.routing_order = incoming.routing_order;
  }
  if (existing.agent_locked && existing.agent) {
    out.agent = existing.agent;
    out.agent_locked = true;
  } else if (incoming.agent) {
    out.agent = incoming.agent;
    out.agent_locked = !!incoming.agent_locked;
  } else {
    out.agent = existing.agent || '';
    out.agent_locked = !!existing.agent_locked;
  }
  out.routing_source = 'MyOperator';
  out.provider = 'myoperator';
  out.provider_call_id = existing.provider_call_id;
  return out;
}

// ---- Routing priority (shared by WhatsApp chats + incoming calls) -------
// agents: crm_users rows (Admin excluded — Tarun is never assigned).
// Order = repeatedly apply the existing assignment engine (department
// match -> lowest load/weight, daily cap skipped), simulating one
// assignment each round. Pure + testable.
export function routingOrder(users, counts = {}, department = 'General',
  capCounts) {
  const agents = (Array.isArray(users) ? users : [])
    .filter(u => u && u.role === 'Agent' && str(u.name))
    .map(u => ({ name: str(u.name), ...agentAssignSettings(u) }));
  const load = { ...counts };
  const cap = { ...(capCounts || counts) };
  const order = [];
  for (let i = 0; i < agents.length; i++) {
    const next = chooseAgent(agents.filter(a => !order.includes(a.name)),
      load, department, cap);
    if (!next) break;
    order.push(next);
    load[next] = (load[next] || 0) + 1;
    cap[next] = (cap[next] || 0) + 1;
  }
  return order;
}
export function pickRoutedAgent(users, counts, department, capCounts) {
  return routingOrder(users, counts, department, capCounts)[0] || '';
}

// Map a MyOperator agent identity to a CRM agent. Mapping field: admin
// may store rights.myoperator {extension, email, name} on the agent's
// crm_users row; plain name/email match also works. Admin never matches.
function rightsOf(u) {
  let rights = (u && u.rights) || {};
  if (typeof rights === 'string') {
    try { rights = JSON.parse(rights); } catch { rights = {}; }
  }
  return (rights && typeof rights === 'object' && !Array.isArray(rights))
    ? rights : {};
}
export function mapProviderAgent(row, users) {
  const agents = (Array.isArray(users) ? users : [])
    .filter(u => u && u.role === 'Agent');
  const name = str(row && row.agent_name).toLowerCase();
  const email = str(row && row.agent_email).toLowerCase();
  const ext = str(row && row.agent_extension);
  // Strongest identifier first, across ALL agents: an extension match
  // beats another agent's email/name match (visibility depends on it).
  const checks = [
    (u, m) => ext && str(m.extension) === ext,
    (u, m) => email && (str(m.email).toLowerCase() === email ||
      str(u.email).toLowerCase() === email),
    (u, m) => name && (str(m.name).toLowerCase() === name ||
      str(u.name).toLowerCase() === name),
  ];
  for (const check of checks) {
    for (const u of agents) {
      const m = rightsOf(u).myoperator || {};
      if (check(u, m)) return str(u.name);
    }
  }
  return '';
}

// Validate an admin-set rights.myoperator mapping (server-side; the UI
// also caps lengths and escapes on render). Only these three keys,
// length-capped; an invalid email is dropped, never stored.
export function sanitizeMyOperatorMapping(m) {
  const src = (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
  const out = {};
  const extension = str(src.extension).slice(0, 40);
  const email = str(src.email).toLowerCase().slice(0, 200);
  const name = str(src.name).slice(0, 120);
  if (extension) out.extension = extension;
  if (email && /^[^\s@]+@[^\s@]+$/.test(email)) out.email = email;
  if (name) out.name = name;
  return out;
}

// Merge a rights patch over existing rights WITHOUT wiping keys the
// patch does not mention (edit-rights checkboxes, assign, target,
// myoperator). Nested assign/target/myoperator merge key-by-key, so a
// target-only save preserves the MyOperator mapping and a partial
// mapping update preserves the other mapping fields. Keys explicitly
// present in the patch (including empty strings = admin clearing a
// field) do overwrite.
export function mergeRightsPreserving(existing, patch) {
  const base = rightsOf({ rights: existing });
  const over = rightsOf({ rights: patch });
  const out = { ...base, ...over };
  for (const k of ['assign', 'target', 'myoperator']) {
    if (base[k] && typeof base[k] === 'object' &&
        over[k] && typeof over[k] === 'object') {
      out[k] = { ...base[k], ...over[k] };
    }
  }
  return out;
}
export function agentMappingFor(session, users) {
  const me = (Array.isArray(users) ? users : [])
    .find(u => u && (String(u.id) === String(session && session.uid) ||
      str(u.name) === str(session && session.name)));
  const m = rightsOf(me).myoperator || {};
  // Every identity that can mean "me" on the provider side: login
  // email, CRM email and the admin-set MyOperator email may all differ;
  // provider name may be the CRM name or the mapped MyOperator name.
  const emails = [...new Set([
    str(session && session.email).toLowerCase(),
    str(me && me.email).toLowerCase(),
    str(m.email).toLowerCase(),
  ].filter(Boolean))];
  const names = [...new Set([
    str(session && session.name),
    str(me && me.name),
    str(m.name),
  ].filter(Boolean))];
  return {
    name: str(session && session.name),
    email: emails[0] || '',
    emails,
    extension: str(m.extension),
    providerName: str(m.name),
    names,
  };
}
export function providerIdentityMatches(row, mapping) {
  const m = mapping || {};
  const emails = (Array.isArray(m.emails) && m.emails.length)
    ? m.emails : [m.email].filter(Boolean);
  const names = (Array.isArray(m.names) && m.names.length)
    ? m.names : [m.name, m.providerName].filter(Boolean);
  if (row.agent_email &&
      emails.includes(str(row.agent_email).toLowerCase())) return true;
  if (m.extension && str(row.agent_extension) === str(m.extension)) {
    return true;
  }
  if (row.agent_name && names.some(n =>
      str(n).toLowerCase() === str(row.agent_name).toLowerCase())) {
    return true;
  }
  return false;
}

// Claimable-pool model (ONE model for scope + claim + UI copy;
// decided in reviewer fix round, confirmed fixes round 2, 2027-01-02):
//   * LOCKED call with a CRM agent (claimed, actually handled, or
//     admin-reassigned): visible ONLY to that agent (+ admin). Provider
//     email/extension/name match NEVER overrides a locked assignment to
//     someone else — an admin reassign really takes the call (customer,
//     recording) away from the previous handler. (Finding 1.)
//   * UNLOCKED call with a CRM agent (routing prediction, incl. a
//     missed call): that agent is primary, but the call stays in the
//     shared claimable pool — every agent can see and claim it, first
//     claim locks it exclusively. A missed call is never stuck
//     invisible with one agent. (Finding 5; this pool visibility for
//     UNLOCKED predictions is the deliberate exception to finding 1's
//     deny rule, which applies to locked assignments.)
//   * Call with NO CRM agent and no provider identity: true Unassigned
//     pool, visible + claimable by any agent (shared-inbox rule).
//   * Call with NO CRM agent but a provider identity mapping to me
//     (extension / any of my emails / CRM or mapped name): visible +
//     claimable by me only — NOT pool-visible to other agents, because
//     the handler identity is known. This holds even if agent_locked
//     is set with agent still empty (handler known, CRM agent unset).
//   * Call with NO CRM agent and a provider identity mapping to
//     someone else / unknown: admin-only, never visible or claimable
//     by agents (no sequential-id enumeration). (Finding 2.)
// Server read scope: admin sees all; agents see exactly the above.
// Another agent's locked call never leaves the server.
export function callVisibleToAgent(row, mapping) {
  const m = mapping || {};
  if (row.agent) {
    if (row.agent_locked) return row.agent === m.name;
    return true; // unlocked prediction: primary + shared claimable pool
  }
  const hasProviderIdentity = !!(str(row.agent_name) ||
    str(row.agent_email) || str(row.agent_extension));
  if (!hasProviderIdentity) {
    // True Unassigned pool (a locked-but-agentless row with no handler
    // identity is admin-only until admin unassigns/reassigns it).
    return !row.agent_locked;
  }
  return providerIdentityMatches(row, m);
}
export function scopeCallsForSession(rows, session, mapping) {
  const list = Array.isArray(rows) ? rows : [];
  if (session && session.role === 'Admin') return list;
  const m = mapping || agentMappingFor(session, []);
  return list.filter(r => callVisibleToAgent(r, m));
}

// First claim wins; nobody can steal a locked call. An agent may claim
// ONLY a call inside their read scope (claimable pool above): unknown
// provider-agent calls and other agents' locked calls are not claimable
// by guessing a sequential id (403, no existence leak beyond that).
// Admin reassigns anyone (reassignCall below).
export function claimCall(row, session, mapping) {
  if (!row) return { ok: false, status: 404, error: 'Call not found.' };
  if (session && session.role === 'Admin') {
    return { ok: false, status: 400,
      error: 'Admin is never assigned calls. Reassign to an agent instead.' };
  }
  const me = str(session && session.name);
  if (!me) return { ok: false, status: 401, error: 'Not signed in.' };
  const m = mapping || agentMappingFor(session, []);
  if (!callVisibleToAgent(row, m)) {
    return { ok: false, status: 403,
      error: 'This call is not in your claimable pool.' };
  }
  if (row.agent_locked && row.agent && row.agent !== me) {
    return { ok: false, status: 409,
      error: 'This call is already assigned to another agent.' };
  }
  if (row.agent_locked && row.agent === me) {
    return { ok: true, already: true, row: { ...row } }; // idempotent
  }
  return { ok: true, row: { ...row, agent: me, agent_locked: true } };
}
export function reassignCall(row, session, targetName, users) {
  if (!session || session.role !== 'Admin') {
    return { ok: false, status: 403, error: 'Admin access required.' };
  }
  const target = str(targetName);
  const valid = (Array.isArray(users) ? users : [])
    .some(u => u && u.role === 'Agent' && str(u.name) === target);
  if (target && !valid) {
    return { ok: false, status: 400,
      error: 'Assign to an active agent or Unassigned. Admin is never assigned.' };
  }
  return { ok: true,
    row: { ...row, agent: target, agent_locked: !!target } };
}

// ---- MyOperator WhatsApp message events ---------------------------------
export function normalizeMyOperatorWhatsApp(payload) {
  const p = flatten(payload);
  const eventType = str(pick(p, ['event_type', 'event', 'webhook_type',
    'type'])).toLowerCase();
  const channel = str(pick(p, ['channel', 'source', 'platform'])).toLowerCase();
  const looksWhatsApp = /whatsapp|wa_message|message/.test(eventType) ||
    channel === 'whatsapp' ||
    (pick(p, ['message_id', 'wa_message_id', 'wamid']) &&
      pick(p, ['message_text', 'text', 'body', 'message_body']));
  if (!looksWhatsApp || /call|incall|disposition/.test(eventType)) return null;
  const directionRaw = str(pick(p, ['direction', 'message_direction']))
    .toLowerCase();
  const direction = /out|sent/.test(directionRaw) ? 'outgoing' : 'incoming';
  const customerRaw = direction === 'outgoing'
    ? pick(p, ['to_number', 'to', 'customer_number', 'customer_phone', 'phone'])
    : pick(p, ['from_number', 'from', 'customer_number', 'customer_phone',
        'sender_number', 'phone']);
  const phone = canonicalPhone(customerRaw);
  if (!phone) return null;
  const text = str(pick(p, ['message_text', 'text', 'body', 'message_body',
    'caption'])).slice(0, 4000);
  const messageId = str(pick(p, ['message_id', 'wa_message_id', 'wamid',
    'id'])).slice(0, 200);
  return {
    provider: 'myoperator',
    message_id: messageId ||
      'myop-wa-' + crypto.createHash('sha256')
        .update([phone, text, str(pick(p, ['timestamp', 'created_at']))]
          .join('|')).digest('hex').slice(0, 32),
    direction,
    customer_phone: phone,
    customer_name: str(pick(p, ['customer_name', 'sender_name', 'name',
      'contact_name'])).slice(0, 160),
    text,
    agent_name: str(pick(p, ['agent_name', 'agent', 'executive_name']))
      .slice(0, 120),
    agent_email: str(pick(p, ['agent_email', 'executive_email']))
      .toLowerCase().slice(0, 200),
    agent_extension: str(pick(p, ['agent_extension', 'extension']))
      .slice(0, 40),
    sent_at: parseCallTime(pick(p, ['timestamp', 'created_at', 'sent_at',
      'time'])) || new Date().toISOString(),
    department: detectDepartment(text),
  };
}
export function isStopOptOut(text) {
  return /^\s*(stop|unsubscribe|opt[\s-]?out)\s*[.!]?\s*$/i.test(str(text));
}
// Kiara gate for a MyOperator-routed chat. Recording/assignment always
// happen; a REPLY is allowed only to a customer-initiated message, never
// after STOP, and proactive sends are blocked in quiet hours. (A reply to
// the customer's own message at night follows the existing CRM rule.)
export function kiaraGateForMyOperator({ text, customerInitiated, now } = {}) {
  if (isStopOptOut(text)) {
    return { allowReply: false, optOut: true, reason: 'Customer opted out (STOP).' };
  }
  if (!customerInitiated) {
    if (isQuietHoursIST(now === undefined ? Date.now() : now)) {
      return { allowReply: false, optOut: false,
        reason: 'Quiet hours 21:00-09:00 IST: proactive message blocked.' };
    }
    return { allowReply: false, optOut: false,
      reason: 'Kiara replies only to a customer-initiated message.' };
  }
  return { allowReply: true, optOut: false, reason: 'Customer-initiated message.' };
}

// ---- DB ingestion (service-role only, via api/_lib.js sb) ---------------
function istDayStartUtc(nowMs = Date.now()) {
  const ist = new Date(nowMs + 5.5 * 3600 * 1000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600 * 1000).toISOString();
}
async function loadUsers(sbImpl) {
  const r = await sbImpl('crm_users?select=id,name,email,role,rights&order=id.asc&limit=200');
  return (r.ok && Array.isArray(r.body)) ? r.body : [];
}
async function todayCounts(sbImpl) {
  const counts = {};
  const since = encodeURIComponent(istDayStartUtc());
  for (const path of [
    'crm_leads?select=agent&created_at=gte.' + since + '&limit=2000',
    'crm_calls?select=agent&started_at=gte.' + since + '&limit=2000',
  ]) {
    try {
      const r = await sbImpl(path);
      for (const row of (r.ok && Array.isArray(r.body) ? r.body : [])) {
        if (row.agent) counts[row.agent] = (counts[row.agent] || 0) + 1;
      }
    } catch { /* counts are best-effort; routing still ordered */ }
  }
  return counts;
}

export async function ingestMyOperatorCall(payload, deps = {}) {
  const sbImpl = deps.sbImpl || sb;
  const row = normalizeMyOperatorCall(payload, deps.eventHint || '');
  if (!row) return { status: 400, json: { ok: false, error: 'Unrecognised call payload.' } };
  const users = deps.users || await loadUsers(sbImpl);
  const mapped = mapProviderAgent(row, users);
  const isTerminal = ['answered', 'completed', 'missed', 'busy', 'failed']
    .includes(row.status) || /after|disposition/.test(row.event_type);
  if (mapped) {
    row.agent = mapped;
    row.agent_locked = isTerminal; // handler locks; ringing prediction does not
  }
  if (!row.agent && row.direction === 'incoming') {
    const counts = deps.counts || await todayCounts(sbImpl);
    row.routing_order = routingOrder(users, counts, row.department);
    row.agent = row.routing_order[0] || '';
    row.agent_locked = false;
  } else if (!row.routing_order.length) {
    const counts = deps.counts || {};
    row.routing_order = routingOrder(users, counts, row.department);
  }
  // Guarded read-merge-write (reviewer High 3): never upsert stale
  // state over a concurrent claim/disposition. Existing row -> PATCH
  // guarded on the exact updated_at just read; no match means someone
  // wrote in between, so re-read, re-merge (merge preserves the locked
  // agent, terminal status and disposition) and retry. New row ->
  // insert ignore-duplicates; a concurrent insert returns empty and
  // falls into the same merge loop. Exhausted retries -> 503 so the
  // provider retries the event instead of losing it.
  for (let attempt = 0; attempt < 4; attempt++) {
    const existingR = await sbImpl('crm_calls?provider_call_id=eq.' +
      encodeURIComponent(row.provider_call_id) + '&select=*&limit=1');
    if (!existingR.ok) {
      return { status: 503, json: { ok: false,
        error: 'Calls table is not ready. Run sql/009_myoperator_calls.sql.' } };
    }
    const existing = Array.isArray(existingR.body) ? existingR.body[0] : null;
    const merged = mergeCallUpdate(existing, row);
    delete merged.id; delete merged.created_at;
    const prevUpdated = existing ? Date.parse(existing.updated_at || '') : NaN;
    merged.updated_at = new Date(Math.max(Date.now(),
      Number.isFinite(prevUpdated) ? prevUpdated + 1 : 0)).toISOString();
    if (!existing) {
      const ins = await sbImpl('crm_calls?on_conflict=provider_call_id', {
        method: 'POST',
        headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify(merged),
      });
      if (!ins.ok) {
        return { status: 503, json: { ok: false,
          error: 'Calls table is not ready. Run sql/009_myoperator_calls.sql.' } };
      }
      if (Array.isArray(ins.body) && ins.body.length) {
        return { status: 200, json: { ok: true, deduped: false,
          provider_call_id: merged.provider_call_id,
          agent: merged.agent || '',
          routing_order: merged.routing_order || [] } };
      }
      continue; // concurrent insert won: re-read and merge into it
    }
    // Guard on EVERYTHING a concurrent writer could change that we
    // merged from: updated_at (claim/reassign/webhook all bump it;
    // sql/009 also has a touch trigger) AND agent + agent_locked +
    // status exactly as read — so even a writer that forgot to bump
    // updated_at cannot be overwritten from this stale read. A stale
    // agent/agent_locked=false is therefore never written over a
    // stored locked row; guard miss re-reads and re-merges instead.
    const guard = (existing.updated_at
      ? '&updated_at=eq.' + encodeURIComponent(existing.updated_at) : '') +
      '&agent_locked=eq.' + (existing.agent_locked ? 'true' : 'false') +
      '&agent=eq.' + encodeURIComponent(existing.agent || '') +
      '&status=eq.' + encodeURIComponent(existing.status || 'unknown');
    const up = await sbImpl('crm_calls?id=eq.' + existing.id + guard, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(merged),
    });
    if (!up.ok) {
      return { status: 503, json: { ok: false,
        error: 'Calls table is not ready. Run sql/009_myoperator_calls.sql.' } };
    }
    if (Array.isArray(up.body) && up.body.length) {
      return { status: 200, json: { ok: true, deduped: true,
        provider_call_id: merged.provider_call_id,
        agent: merged.agent || '',
        routing_order: merged.routing_order || [] } };
    }
    // Guard matched nothing: a claim/disposition landed between read
    // and write. Loop re-reads and re-merges so the lock survives.
  }
  return { status: 503, json: { ok: false,
    error: 'Call update conflicted with a concurrent update. Retry.' } };
}

export async function ingestMyOperatorWhatsApp(payload, deps = {}) {
  const sbImpl = deps.sbImpl || sb;
  const msg = normalizeMyOperatorWhatsApp(payload);
  if (!msg) return { status: 400, json: { ok: false, error: 'Unrecognised WhatsApp payload.' } };
  // Dedupe by provider message id (crm_messages.wa_message_id UNIQUE).
  const dup = await sbImpl('crm_messages?wa_message_id=eq.' +
    encodeURIComponent(msg.message_id) + '&select=id&limit=1');
  if (dup.ok && Array.isArray(dup.body) && dup.body.length) {
    return { status: 200, json: { ok: true, deduped: true } };
  }
  const users = deps.users || await loadUsers(sbImpl);
  const digits = msg.customer_phone.replace(/\D/g, '').slice(-10);
  // Existing chat/lead agent wins (no stealing); else priority routing.
  let agent = mapProviderAgent(msg, users);
  const chatR = await sbImpl('crm_chats?select=id,phone,agent,status&phone=ilike.*' +
    digits + '*&limit=5');
  const chat = (chatR.ok && Array.isArray(chatR.body) ? chatR.body : [])
    .find(c => String(c.phone || '').replace(/\D/g, '').slice(-10) === digits);
  if (!agent && chat && chat.agent) agent = chat.agent;
  let routing = [];
  if (!agent) {
    const counts = deps.counts || await todayCounts(sbImpl);
    routing = routingOrder(users, counts, msg.department);
    agent = routing[0] || '';
  }
  const gate = kiaraGateForMyOperator({
    text: msg.text, customerInitiated: msg.direction === 'incoming' });
  const status = gate.optOut ? 'Needs Human' : undefined;
  let chatId = chat && chat.id;
  if (chat) {
    const patch = { last_message: msg.text, updated_at: msg.sent_at };
    if (!chat.agent && agent) patch.agent = agent;
    if (msg.customer_name) patch.name = msg.customer_name;
    if (status) patch.status = status;
    await sbImpl('crm_chats?id=eq.' + chat.id,
      { method: 'PATCH', body: JSON.stringify(patch) });
  } else {
    const ins = await sbImpl('crm_chats', { method: 'POST',
      body: JSON.stringify({ name: msg.customer_name || msg.customer_phone,
        phone: msg.customer_phone, agent: agent || '',
        status: status || 'Open', last_message: msg.text,
        updated_at: msg.sent_at }) });
    chatId = ins.ok && Array.isArray(ins.body) && ins.body[0]
      ? ins.body[0].id : null;
  }
  const sender = msg.direction === 'incoming' ? 'customer' : 'agent';
  const insMsg = await sbImpl('crm_messages?on_conflict=wa_message_id', {
    method: 'POST',
    headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
    body: JSON.stringify({ phone: msg.customer_phone, sender,
      body: msg.text, text: msg.text, agent: agent || '',
      direction: msg.direction === 'incoming' ? 'inbound' : 'outbound',
      wa_message_id: msg.message_id, created_at: msg.sent_at,
      ...(chatId ? { chat_id: chatId } : {}) }),
  });
  if (!insMsg.ok) {
    return { status: 502, json: { ok: false, error: 'Message could not be recorded.' } };
  }
  // Lead: one per customer, existing agent kept, unassigned gets routing.
  try {
    const leadR = await sbImpl('crm_leads?select=id,phone,agent&phone=ilike.*' +
      digits + '*&limit=20');
    const lead = (leadR.ok && Array.isArray(leadR.body) ? leadR.body : [])
      .find(l => String(l.phone || '').replace(/\D/g, '').slice(-10) === digits);
    if (lead && !lead.agent && agent) {
      await sbImpl('crm_leads?id=eq.' + lead.id,
        { method: 'PATCH', body: JSON.stringify({ agent }) });
    } else if (!lead && msg.direction === 'incoming') {
      await sbImpl('crm_leads?on_conflict=source_lead_id', {
        method: 'POST',
        headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify({ name: msg.customer_name || 'WhatsApp customer',
          phone: msg.customer_phone, email: '', address: '', platform: '',
          campaign: '', form: '', requirement: msg.text.slice(0, 500),
          notes: 'MyOperator WhatsApp chat lead', source: 'WhatsApp',
          created_by: 'meta', status: 'New', agent: agent || '',
          lead_date: new Date().toISOString().slice(0, 10),
          source_lead_id: 'wa:' + msg.customer_phone }),
      });
    }
  } catch { /* lead step must not lose the recorded message */ }
  // No Kiara send from here: recording + assignment only. If MyOperator is
  // the BSP, the send API is an external decision; the existing Meta/Kiara
  // flow is untouched. gate tells the caller whether a reply is allowed.
  return { status: 200, json: { ok: true, deduped: false, agent: agent || '',
    routing_source: 'MyOperator', routing_order: routing,
    kiara_reply_allowed: gate.allowReply, opt_out: gate.optOut } };
}

// Webhook entry: auth first (fail closed), then WhatsApp vs call dispatch.
// raw may be a Buffer/string (webhook.js reads raw for Meta signatures)
// or an already-parsed object (tests).
export async function handleMyOperatorWebhook(req, res, raw, deps = {}) {
  const auth = verifyMyOperatorSecret(req && req.headers,
    deps.secret === undefined ? undefined : deps.secret);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (!deps.sbImpl && !dbConfig()) {
    return res.status(503).json({ error: 'Server is not configured.' });
  }
  let payload = raw;
  if (Buffer.isBuffer(raw) || typeof raw === 'string') {
    try { payload = JSON.parse(raw.toString('utf8')); }
    catch { return res.status(400).json({ error: 'Invalid JSON.' }); }
  }
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'Invalid JSON.' });
  }
  // Some providers batch events in an array.
  const events = Array.isArray(payload) ? payload
    : Array.isArray(payload.events) ? payload.events : [payload];
  let last = { status: 400, json: { ok: false, error: 'Unrecognised payload.' } };
  for (const ev of events.slice(0, 20)) {
    last = normalizeMyOperatorWhatsApp(ev)
      ? await ingestMyOperatorWhatsApp(ev, deps)
      : await ingestMyOperatorCall(ev, deps);
    if (last.status >= 500) break; // let the provider retry the batch
  }
  return res.status(last.status).json(last.json);
}
