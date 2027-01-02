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
// Kiara sending: Meta path for Meta-sourced chats; MyOperator send API
// (api/_myoperator-whatsapp.js) for chats recorded source='myoperator',
// env-gated and dormant until a webhook event arrives. Never both send
// paths on the same number. Kiara rules unchanged: reply only to a
// customer-initiated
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
  for (const k of ['data', 'call', 'message', 'event_data', 'payload', 'details', 'conversation']) {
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
// Explicit talk duration incl. 0 (missed-call High fix, same as polling).
function explicitDuration(p, keys) {
  for (const k of keys) {
    if (p && p[k] !== undefined && p[k] !== null && str(p[k]) !== '') {
      return { present: true, value: parseDurationSeconds(p[k]) };
    }
  }
  return { present: false, value: 0 };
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
function identityOf(v, out = { extension: '', name: '', email: '' }, depth = 0) {
  if (v === null || v === undefined || depth > 3) return out;
  if (Array.isArray(v)) { for (const x of v) identityOf(x, out, depth + 1); return out; }
  if (typeof v === 'object') {
    const ext = str(v.extension ?? v.ext ?? v._ext ?? v.agent_extension ??
      v.extension_number ?? v._did);
    if (!out.extension && /^\d{1,6}$/.test(ext) && Number(ext) > 0) out.extension = ext;
    const name = str(v.name ?? v.agent_name ?? v.user_name ?? v._an ?? v.label);
    if (!out.name && name && !/^\d{1,6}$/.test(name)) out.name = name.slice(0, 120);
    const email = str(v.email ?? v.agent_email ?? v.user_email).toLowerCase();
    if (!out.email && email.includes('@')) out.email = email.slice(0, 200);
    for (const k of ['received_by', 'transfered_to', 'transferred_to',
                     '_us', 'user', 'users', 'agent']) {
      if (v[k] !== undefined) identityOf(v[k], out, depth + 1);
    }
    return out;
  }
  const t = str(v);
  if (/^\d{1,6}$/.test(t) && Number(t) > 0) { if (!out.extension) out.extension = t; }
  else if (t.includes('@')) { if (!out.email) out.email = t.toLowerCase().slice(0, 200); }
  else if (t && !out.name) out.name = t.slice(0, 120);
  return out;
}
function normalizeStatus(p, eventType, duration, legStatus = '', explicitZero = false) {
  const code = str(p && p.status);
  if (code === '1') return 'answered'; // authoritative provider code
  if (code === '2') return 'missed';
  const raw = str(pick(p, ['call_status', 'status', 'disposition_status',
    'call_disposition', 'result', 'outcome'])).toLowerCase();
  if (/miss|no.?answer|unanswered|not.?answered|abandon/.test(raw)) return 'missed';
  if (explicitZero && /miss|no.?answer|unanswered|not.?answered|abandon/
      .test(str(legStatus).toLowerCase())) return 'missed';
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
  // event 1=incoming/2=outgoing (docs) beats record `type`.
  const direction = normalizeDirection(
    pick(p, ['direction', 'event', 'call_direction', 'call_type',
      'type_of_call']), p);
  const caller = pick(p, ['caller_number', 'caller_number_raw', 'caller', '_cr', 'cr',
    'from_number', 'from',
    'source_number', 'cli', 'customer_number', 'customer_phone', 'phone']);
  const callee = pick(p, ['callee_number', 'callee', '_cl', 'cl',
    'to_number', 'to',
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
  const topDuration = explicitDuration(p, ['duration_seconds',
    'talk_time', 'billsec', 'seconds', 'duration_sec', 'duration',
    'call_duration']);
  let duration = topDuration.value;
  const earlyLegs = Array.isArray(p.log_details) ? p.log_details
    : Array.isArray(p._ld) ? p._ld : [];
  const legDuration = earlyLegs.filter(x => x && typeof x === 'object')
    .map(x => explicitDuration(x, ['duration', 'duration_seconds',
      'talk_time', 'billsec'])).find(x => x.present);
  const explicitZero = (topDuration.present && duration === 0) ||
    (!topDuration.present && !!(legDuration && legDuration.value === 0));
  if (!topDuration.present && legDuration) duration = legDuration.value;
  if (!topDuration.present && !legDuration && startedAt && endedAt) {
    duration = Math.max(0, Math.round(
      (Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  }
  // Canonical call identity precedence, identical to API polling
  // (api/_myoperator-poll.js M2): uuid/call_id first, document _id
  // last, so webhook and polling dedupe to the same row.
  let providerCallId = str(pick(p, ['uuid', 'call_id', 'call_uuid',
    'call_uid', 'unique_id', 'uniqueid', '_uid', 'uid', '_cid', 'cid',
    'session_id', 'log_id', '_log_id', 'call_log_id', 'reference_id',
    'id', 'callid', '_id']));
  if (!providerCallId) {
    // Deterministic fallback so provider retries still dedupe to one row.
    if (!customerPhone && !startedAt) return null;
    providerCallId = 'fallback-' + crypto.createHash('sha256')
      .update([customerPhone, startedAt || '', direction].join('|'))
      .digest('hex').slice(0, 32);
  }
  const legs = Array.isArray(p.log_details) ? p.log_details
    : Array.isArray(p._ld) ? p._ld : [];
  const leg = legs.filter(x => x && typeof x === 'object')
    .sort((a, b) => parseDurationSeconds(b.duration) -
      parseDurationSeconds(a.duration))[0] || {};
  const received = identityOf([leg.received_by, leg.transfered_to,
    leg.transferred_to, leg._us]);
  const topIdentity = identityOf([p._us, p._an, p.agent, p.handled_by,
    p.answered_by]);
  const agentName = (str(pick(p, ['agent_name', 'executive_name',
    'user_name', 'employee_name'])) || topIdentity.name ||
    identityOf([leg._an, leg.agent_name, leg.name]).name ||
    received.name).slice(0, 120);
  const agentEmail = (str(pick(p, ['agent_email', 'executive_email',
    'user_email', 'email'])).toLowerCase() || topIdentity.email ||
    received.email).slice(0, 200);
  const extOf = (v) => { const e = str(v);
    return /^\d{1,6}$/.test(e) && Number(e) > 0 ? e : ''; };
  const agentExtension = (extOf(pick(p, ['agent_extension', 'extension',
    'ext', 'agent_ext', 'executive_extension'])) ||
    extOf(pick(leg, ['extension', 'ext', '_ext', '_did'])) ||
    topIdentity.extension || received.extension).slice(0, 40);
  const finalStatus = normalizeStatus(p, eventType, duration,
    str(pick(leg, ['status', 'call_status', 'action', '_rst'])),
    explicitZero);
  if (finalStatus === 'missed') duration = 0;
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
    status: finalStatus,
    disposition: str(pick(p, ['disposition', 'call_disposition',
      'disposition_name', 'wrap_up', 'comments', 'comment', 'notes'])).slice(0, 300),
    started_at: startedAt,
    ended_at: endedAt,
    duration_seconds: duration,
    recording_url: finalStatus === 'answered'
      ? httpsUrl(pick(p, ['fileurl', 'file_url', 'recording_url',
          'call_recording_url', 'recording_link', 'audio_url'])) : '',
    // Provider recording filename (API polling refreshes a temporary
    // link from it). A non-URL 'recording' value is the filename.
    recording_filename: finalStatus === 'answered'
      ? str(pick(p, ['filename', 'recording_filename', 'recording_file']) ||
          (/^https:\/\//i.test(str(pick(p, ['recording'])))
            ? '' : pick(p, ['recording']))).slice(0, 300) : '',
    routing_source: 'MyOperator',
    routing_order: [],
    department: detectDepartment(str(pick(p, ['department_name', 'department', 'queue',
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
  for (const k of ['customer_phone', 'customer_name',
    'recording_filename', 'department']) {
    if (incoming[k]) out[k] = incoming[k];
  }
  // L5: never clobber a stored recording link with an incoming one
  // for the same/unknown file — the stored link may be a just-
  // refreshed temporary URL and the incoming one a stale search-hit
  // URL. Replace only when there is no usable stored link, or the
  // recording file itself changed. Play refresh-on-demand re-fetches
  // a fresh link when the stored one expires.
  if (incoming.recording_url &&
      (!/^https:\/\/[^\s]+$/i.test(str(existing.recording_url)) ||
       (incoming.recording_filename && existing.recording_filename &&
        incoming.recording_filename !== existing.recording_filename))) {
    out.recording_url = incoming.recording_url;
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
  // API poll = provider history truth: it may correct a wrong
  // answered/incoming/ext-0 row from an earlier mapping bug.
  // Webhook retries keep no-downgrade protection.
  const pollTruth = incoming.event_type === 'api_poll' &&
    !existing.agent_locked && !existing.agent;
  out.duration_seconds = pollTruth
    ? (Number(incoming.duration_seconds) || 0)
    : Math.max(Number(out.duration_seconds) || 0,
        Number(incoming.duration_seconds) || 0);
  if (pollTruth && terminal.includes(incoming.status)) {
    out.status = incoming.status;
    if (incoming.status !== 'answered') {
      out.recording_url = ''; out.recording_filename = '';
    }
    if (!incoming.agent_extension) out.agent_extension = '';
    if (!incoming.agent_name) out.agent_name = '';
  } else if (incomingWinsTerminal) out.status = incoming.status;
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
    conversation_id: str(pick(p, ['conversation_id']) ||
      (payload && payload.conversation && payload.conversation.id) ||
      (payload && payload.data && payload.data.conversation &&
        payload.data.conversation.id)).slice(0, 200),
    event_type: eventType,
  };
}

// Non-message WhatsApp webhook events: delivery/read/failed statuses and
// conversation assigned/resolved. Defensive shapes; unknown -> null so the
// caller falls through to call ingestion / 400, never inventing a chat.
export function normalizeMyOperatorWhatsAppEvent(payload) {
  const msg = normalizeMyOperatorWhatsApp(payload);
  if (msg && msg.text) return { kind: 'message', msg };
  const p = flatten(payload);
  const eventType = str(pick(p, ['event_type', 'event', 'webhook_type',
    'type'])).toLowerCase();
  const status = str(pick(p, ['message_status', 'status', 'delivery_status']))
    .toLowerCase();
  const conversationId = str(pick(p, ['conversation_id']) ||
    (payload && payload.conversation && payload.conversation.id)).slice(0, 200);
  const customerRaw = pick(p, ['customer_number', 'customer_phone', 'phone',
    'from_number', 'from', 'to_number', 'to']);
  const phone = canonicalPhone(customerRaw);
  if (/delivered|read|failed|sent/.test(status) ||
      /message.*(delivered|read|failed|status)/.test(eventType)) {
    return { kind: 'status', status: status || eventType,
      message_id: str(pick(p, ['message_id', 'wa_message_id', 'wamid', 'id']))
        .slice(0, 200),
      conversation_id: conversationId, customer_phone: phone || '' };
  }
  if (/conversation/.test(eventType) &&
      /assign|resolved|closed|reopen|open/.test(eventType + ' ' + status)) {
    if (!phone && !conversationId) return null;
    return { kind: 'conversation', event_type: eventType, status,
      conversation_id: conversationId, customer_phone: phone || '',
      agent_name: str(pick(p, ['agent_name', 'assignee_name', 'agent']))
        .slice(0, 120),
      agent_email: str(pick(p, ['agent_email', 'assignee_email']))
        .toLowerCase().slice(0, 200),
      agent_extension: str(pick(p, ['agent_extension', 'extension']))
        .slice(0, 40) };
  }
  return msg ? { kind: 'message', msg } : null;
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
export async function loadMyOperatorUsers(sbImpl) {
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
  const row = normalizeMyOperatorCall(payload, deps.eventHint || '');
  if (!row) return { status: 400, json: { ok: false, error: 'Unrecognised call payload.' } };
  return ingestNormalizedMyOperatorCall(row, deps);
}

// recording_filename column arrives with sql/010; until it is run the
// field must be stripped or PostgREST rejects the whole write (which
// would also break webhook ingestion). Probed per instance and cached;
// deps.recordingFilenameColumn overrides (tests). L4: a cached
// "missing" (false) is re-probed after a TTL so warm instances pick
// the column up soon after sql/010 runs instead of stripping the
// filename until they recycle; "present" (true) caches for the
// instance lifetime (the column will not disappear).
let recordingFilenameColumnCache = null; // {value, at}
export function _resetRecordingFilenameColumnCacheForTests() {
  recordingFilenameColumnCache = null;
}
async function recordingFilenameSupported(sbImpl, deps) {
  if (deps.recordingFilenameColumn !== undefined) {
    return !!deps.recordingFilenameColumn;
  }
  const nowMs = Number(deps.now) || Date.now();
  const ttlMs = Math.max(0,
    Number(deps.recordingFilenameColumnTtlMs) || 5 * 60 * 1000);
  if (recordingFilenameColumnCache &&
      (recordingFilenameColumnCache.value ||
       nowMs - recordingFilenameColumnCache.at < ttlMs)) {
    return recordingFilenameColumnCache.value;
  }
  let value = false;
  try {
    const r = await sbImpl('crm_calls?select=recording_filename&limit=1');
    value = !!r.ok;
  } catch { value = false; }
  recordingFilenameColumnCache = { value, at: nowMs };
  return value;
}

// Shared write path for webhook events AND API polling rows: same
// provider mapping, same merge/no-downgrade, same guarded write.
// deps.predictRouting=false (polling): a historical call with no
// known handler stays Unassigned claimable pool instead of getting a
// routing prediction; admin is never assigned either way.
export async function ingestNormalizedMyOperatorCall(row, deps = {}) {
  const sbImpl = deps.sbImpl || sb;
  const users = deps.users || await loadMyOperatorUsers(sbImpl);
  const mapped = mapProviderAgent(row, users);
  const isTerminal = ['answered', 'completed', 'missed', 'busy', 'failed']
    .includes(row.status) || /after|disposition/.test(row.event_type);
  if (mapped) {
    row.agent = mapped;
    row.agent_locked = isTerminal; // handler locks; ringing prediction does not
  }
  if (!row.agent && row.direction === 'incoming' &&
      deps.predictRouting !== false) {
    const counts = deps.counts || await todayCounts(sbImpl);
    row.routing_order = routingOrder(users, counts, row.department);
    row.agent = row.routing_order[0] || '';
    row.agent_locked = false;
  } else if (!row.routing_order.length && deps.predictRouting !== false) {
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
    if (!merged.recording_filename ||
        !(await recordingFilenameSupported(sbImpl, deps))) {
      delete merged.recording_filename;
    }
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

// crm_chats.source / provider_conversation_id arrive with
// sql/011_myoperator_whatsapp.sql. Until it runs, writes strip both
// fields (probe cached, re-probed after TTL like recording_filename).
let chatSourceColumnCache = null;
export function _resetChatSourceColumnCacheForTests() {
  chatSourceColumnCache = null;
}
async function chatSourceSupported(sbImpl, deps) {
  if (deps.chatSourceColumn !== undefined) return !!deps.chatSourceColumn;
  const nowMs = Number(deps.now) || Date.now();
  if (chatSourceColumnCache &&
      (chatSourceColumnCache.value ||
       nowMs - chatSourceColumnCache.at < 5 * 60 * 1000)) {
    return chatSourceColumnCache.value;
  }
  let value = false;
  try {
    const r = await sbImpl(
      'crm_chats?select=source,provider_conversation_id&limit=1');
    value = !!r.ok;
  } catch { value = false; }
  chatSourceColumnCache = { value, at: nowMs };
  return value;
}
function sourceFields(msg) {
  return { source: 'myoperator',
    ...(msg.conversation_id
      ? { provider_conversation_id: msg.conversation_id } : {}) };
}

// Delivery/read/failed + conversation assigned/resolved events.
// No message row is invented: a failed delivery flags the chat Needs
// Human so an agent sees it; assignment never steals a chat another
// agent already holds in the CRM (claim rules unchanged), and admin
// is never assigned.
export async function ingestMyOperatorWhatsAppEvent(payload, deps = {}) {
  const sbImpl = deps.sbImpl || sb;
  const ev = normalizeMyOperatorWhatsAppEvent(payload);
  if (!ev) return { status: 400, json: { ok: false,
    error: 'Unrecognised WhatsApp payload.' } };
  if (ev.kind === 'message') return ingestMyOperatorWhatsApp(payload, deps);
  const digits = String(ev.customer_phone || '').replace(/\D/g, '').slice(-10);
  let chat = null;
  if (digits.length === 10) {
    const chatR = await sbImpl(
      'crm_chats?select=id,phone,agent,status&phone=ilike.*' + digits +
      '*&limit=5');
    chat = (chatR.ok && Array.isArray(chatR.body) ? chatR.body : [])
      .find(c => String(c.phone || '').replace(/\D/g, '').slice(-10) === digits) || null;
  }
  if (ev.kind === 'status') {
    if (/failed/.test(ev.status) && chat) {
      await sbImpl('crm_chats?id=eq.' + chat.id, { method: 'PATCH',
        body: JSON.stringify({ status: 'Needs Human',
          updated_at: new Date().toISOString() }) });
    }
    return { status: 200, json: { ok: true, event: 'status',
      delivery_status: ev.status } };
  }
  // conversation event
  if (!chat) return { status: 200, json: { ok: true,
    event: 'conversation', recorded: false } };
  const patch = { updated_at: new Date().toISOString() };
  if (/resolved|closed/.test(ev.event_type + ' ' + ev.status)) {
    patch.status = 'Closed';
  } else if (/reopen|open/.test(ev.event_type + ' ' + ev.status) &&
      chat.status === 'Closed') {
    patch.status = 'Open';
  }
  if (/assign/.test(ev.event_type)) {
    const users = deps.users || await loadMyOperatorUsers(sbImpl);
    const mapped = mapProviderAgent(ev, users);
    if (mapped && !chat.agent) patch.agent = mapped;
  }
  if (await chatSourceSupported(sbImpl, deps)) {
    Object.assign(patch, sourceFields(ev));
  }
  await sbImpl('crm_chats?id=eq.' + chat.id,
    { method: 'PATCH', body: JSON.stringify(patch) });
  return { status: 200, json: { ok: true, event: 'conversation',
    recorded: true } };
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
  const users = deps.users || await loadMyOperatorUsers(sbImpl);
  const digits = msg.customer_phone.replace(/\D/g, '').slice(-10);
  // Existing chat/lead agent wins (no stealing); else priority routing.
  let agent = mapProviderAgent(msg, users);
  const chatR = await sbImpl('crm_chats?select=id,phone,agent,status,updated_at&phone=ilike.*' +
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
  const status = gate.optOut ? 'Closed'
    : (msg.direction === 'incoming' && chat && chat.status === 'Closed')
      ? 'Open' : undefined;
  const withSource = await chatSourceSupported(sbImpl, deps);
  let chatId = chat && chat.id;
  if (chat) {
    const patch = { last_message: msg.text, updated_at: msg.sent_at };
    if (!chat.agent && agent) patch.agent = agent;
    if (msg.customer_name) patch.name = msg.customer_name;
    if (status) patch.status = status;
    if (withSource) Object.assign(patch, sourceFields(msg));
    await sbImpl('crm_chats?id=eq.' + chat.id,
      { method: 'PATCH', body: JSON.stringify(patch) });
  } else {
    const ins = await sbImpl('crm_chats', { method: 'POST',
      body: JSON.stringify({ name: msg.customer_name || msg.customer_phone,
        phone: msg.customer_phone, agent: agent || '',
        status: status || 'Open', last_message: msg.text,
        updated_at: msg.sent_at,
        ...(withSource ? sourceFields(msg) : {}) }) });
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
  // Kiara over MyOperator: dormant until a real webhook event arrives
  // (this code path) AND the caller enables it (webhook.js checks
  // MYOPERATOR_WHATSAPP_KIARA_ENABLED + kiaraEnabled()). Reply only to a
  // customer-initiated message; STOP gets one confirmation then Closed;
  // quiet hours never block a reply to the customer's own message and
  // proactive sends do not exist here. The outbound row is recorded
  // only after provider acceptance; failure is recorded honestly as
  // NOT delivered + Needs Human, never as a sent Kiara reply.
  let kiara = { attempted: false };
  if (msg.direction === 'incoming' && typeof deps.kiaraReply === 'function' &&
      (gate.allowReply || gate.optOut)) {
    try {
      const out = await deps.kiaraReply({ msg, agent, chat,
        optOut: gate.optOut });
      if (out && out.text) {
        kiara = { attempted: true, sent: !!out.sentId,
          handoff: out.handoff || null };
        const body = out.sentId ? out.text
          : '[Kiara reply NOT delivered — WhatsApp error ' +
            String(out.errorCode || 'unknown').slice(0, 60) + '] ' + out.text;
        await sbImpl('crm_messages?on_conflict=wa_message_id', {
          method: 'POST',
          headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
          body: JSON.stringify({ phone: msg.customer_phone, sender: 'kiara',
            body, text: body, agent: '', direction: 'outbound',
            wa_message_id: out.sentId || ('myop-kiara-failed-' + msg.message_id),
            created_at: new Date().toISOString(),
            ...(chatId ? { chat_id: chatId } : {}) }),
        });
        const chatStatus = gate.optOut ? 'Closed'
          : !out.sentId ? 'Needs Human'
          : out.handoff ? 'Needs Human' : undefined;
        if (chatStatus && chatId) {
          await sbImpl('crm_chats?id=eq.' + chatId, { method: 'PATCH',
            body: JSON.stringify({ status: chatStatus,
              last_message: body, updated_at: new Date().toISOString() }) });
        }
      } else if (out && out.handoff && chatId && !gate.optOut) {
        kiara = { attempted: true, sent: false, handoff: out.handoff };
        await sbImpl('crm_chats?id=eq.' + chatId, { method: 'PATCH',
          body: JSON.stringify({ status: 'Needs Human',
            updated_at: new Date().toISOString() }) });
      }
    } catch { kiara = { attempted: true, sent: false, error: 'kiara_failed' }; }
  }
  return { status: 200, json: { ok: true, deduped: false, agent: agent || '',
    routing_source: 'MyOperator', routing_order: routing,
    kiara_reply_allowed: gate.allowReply, opt_out: gate.optOut, kiara } };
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
    last = normalizeMyOperatorWhatsAppEvent(ev)
      ? await ingestMyOperatorWhatsAppEvent(ev, deps)
      : await ingestMyOperatorCall(ev, deps);
    if (last.status >= 500) break; // let the provider retry the batch
  }
  return res.status(last.status).json(last.json);
}
