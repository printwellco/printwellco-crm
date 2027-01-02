// Print Well Co. CRM — MyOperator Calling API polling (server only).
// Underscore file: NOT a Vercel function (12-function cap stays exact).
//
// Why polling: MyOperator Calling Webhooks are greyed out on the Heyo
// Pro plan until MyOperator support enables them, so call history is
// pulled from the Calling API instead. The webhook path
// (api/_myoperator.js) stays live and both paths write the SAME
// crm_calls rows through the SAME merge/scope rules — dedupe key is
// provider_call_id, so a call seen by webhook and polling is one row.
//
// API (developers.myoperator.co):
//   POST /search            body {token, from, to, log_from, page_size}
//                           from/to = unix seconds, page_size max 100,
//                           log_from = offset. Response data.total +
//                           data.hits[]._source (short field names,
//                           incl. _dsp disposition, _ld leg details,
//                           comments, filename = recording file).
//   GET  /recordings/link?token=&file=  -> temporary https url.
//   GET  /user?token=       -> agents (uuid / extension / name / email).
//
// Secret handling: MYOPERATOR_API_TOKEN is server-only env. It is sent
// only to developers.myoperator.co (body for /search, query for the
// two GETs, exactly as their docs require) and is NEVER returned to
// the browser, stored in the DB, or written to logs. Error messages
// here are fixed strings / status codes only — provider response
// bodies are never echoed (they could contain the token or numbers).
// MYOPERATOR_COMPANY_ID is optional and only sent when set; the
// search API works on the token alone. Click-to-call (OBD) is NOT
// implemented: it needs MYOPERATOR_OBD_API_KEY +
// MYOPERATOR_OBD_SECRET_TOKEN + company id + the OBD endpoint/agent
// uuid mapping confirmed from MyOperator docs first. Until then the
// UI keeps plain tel: links (agent's own phone dials).
//
// Throttle/backoff: at most one poll per 60s. State is kept in memory
// AND persisted best-effort in crm_settings key 'myoperator_poll'
// (last attempt/success/error/backoff) so separate serverless
// instances mostly share the throttle and the overlap window. The
// attempt is claimed in persisted state BEFORE the provider fetch
// (L1), narrowing the cross-instance race to the claim write itself.
// Honest limit: two instances can still race that claim, so two polls
// in the same minute are possible in the worst case — the
// provider_call_id dedupe + no-downgrade merge make that harmless
// (same rows updated, never duplicated or downgraded). Failures back
// off exponentially (60s doubling, cap 30 min); HTTP 429 backs off at
// least 5 min (Retry-After honoured, capped 30 min). A body-level
// error (status/error fields) counts as failure even on HTTP 200.
// force/skipThrottle (cron backfill) skips ONLY the plain 60s
// throttle; it NEVER skips provider/429 backoff (M1).
//
// Time budget (M3): every poll is bounded — total wall-clock budget,
// pages, recording-link prefetches and ingests all have caps, fetch
// timeouts are capped to the remaining budget, and recording/ingest
// work runs with small bounded concurrency. The 5s signed-in probe
// uses POLL_BUDGETS.probe (no recording prefetch: filename is stored
// and Play refreshes on demand), the reminders tick runs Kiara
// self-heal first and then POLL_BUDGETS.reminders, so a slow provider
// can no longer stall either path unboundedly. Work deferred by the
// budget is reported (partial/deferred_*), never faked complete.
//
// Window: since last success minus 10 min overlap (late dispositions
// and recordings still land), at least the last 2 hours, at most
// 7 days per regular poll (first poll = last 7 days). A cron caller
// with the cron secret may request a wider one-off backfill
// (days=1..31); the signed-in probe/Refresh trigger never can.
// Pagination: page_size 100, bounded pages (5 regular = 500 calls,
// 20 for backfill); if total exceeds the bound the result says
// truncated:true instead of pretending completeness.
import crypto from 'node:crypto';
import { sb, canonicalPhone } from './_lib.js';
import { parseCallTime, parseDurationSeconds, mergeCallUpdate,
  ingestNormalizedMyOperatorCall, loadMyOperatorUsers } from './_myoperator.js';
import { detectDepartment } from './_lead.js';

export const MYOPERATOR_TOKEN_ENV = 'MYOPERATOR_API_TOKEN';
export const MYOPERATOR_COMPANY_ENV = 'MYOPERATOR_COMPANY_ID';
export const MYOPERATOR_POOL_EXTENSIONS_ENV = 'MYOPERATOR_POOL_EXTENSIONS';
const SEARCH_URL = 'https://developers.myoperator.co/search';
const RECORDING_LINK_URL = 'https://developers.myoperator.co/recordings/link';
const USER_URL = 'https://developers.myoperator.co/user';
export const POLL_MIN_INTERVAL_MS = 60 * 1000;
const OVERLAP_MS = 10 * 60 * 1000;
const MIN_WINDOW_MS = 2 * 3600 * 1000;
const MAX_WINDOW_MS = 7 * 24 * 3600 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const MAX_PAGES_BACKFILL = 20;
const MAX_RECORDING_FETCHES = 10;
const RECORDING_CONCURRENCY = 4;
const INGEST_CONCURRENCY = 5;
const DEFAULT_TIME_BUDGET_MS = 12000;
const DEFAULT_MAX_INGESTS = 500;
// Per-trigger budgets (M3). Probe: 5s cadence, so hard 6s box and no
// recording prefetch. Reminders: Kiara self-heal already ran first.
// Manual Refresh / cron: operator-invoked, wider but still bounded.
export const POLL_BUDGETS = {
  probe: { timeBudgetMs: 6000, maxPages: MAX_PAGES,
    maxRecordingFetches: 0, maxIngests: 200 },
  reminders: { timeBudgetMs: 8000, maxPages: MAX_PAGES,
    maxRecordingFetches: 5, maxIngests: 200 },
  manual: { timeBudgetMs: 12000, maxPages: MAX_PAGES,
    maxRecordingFetches: MAX_RECORDING_FETCHES, maxIngests: 500 },
  cron: { timeBudgetMs: 20000, maxPages: MAX_PAGES,
    maxRecordingFetches: MAX_RECORDING_FETCHES, maxIngests: 500 },
};
const SETTINGS_KEY = 'myoperator_poll';
// Our own public business line: a "customer" equal to it is an
// internal/forwarded leg, never a customer call row.
const OWN_PUBLIC_LINE_LAST10 = '9879876460';

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
// Provider fields sometimes arrive wrapped: {number:'...'}, {value:..},
// {id:..}. Unwrap one level to a scalar; never stringify an object
// into "[object Object]" and treat it as a phone/id.
function scalar(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v)) return v.length ? scalar(v[0]) : '';
    for (const k of ['number', 'value', 'id', 'name', 'label', 'text']) {
      if (v[k] !== undefined && v[k] !== null && typeof v[k] !== 'object' &&
          str(v[k]) !== '') return v[k];
    }
    return '';
  }
  return v;
}
function pick(p, keys) {
  for (const k of keys) {
    if (p && p[k] !== undefined && p[k] !== null) {
      const v = scalar(p[k]);
      if (str(v) !== '') return v;
    }
  }
  return '';
}
// Provider identity fields (received_by/_us/_an) may be scalar, array
// of scalars, or array/object with extension/name/email keys. Flatten
// defensively; short numeric = extension, other string = name.
function identityOf(v, out = { extension: '', name: '', email: '' }, depth = 0) {
  if (v === null || v === undefined || depth > 3) return out;
  if (Array.isArray(v)) { for (const x of v) identityOf(x, out, depth + 1); return out; }
  if (typeof v === 'object') {
    const ext = str(scalar(v.extension ?? v.ext ?? v._ext ??
      v.agent_extension ?? v.extension_number ?? v._did));
    if (!out.extension && /^\d{1,6}$/.test(ext) && Number(ext) > 0) out.extension = ext;
    const name = str(scalar(v.name ?? v.agent_name ?? v.user_name ??
      v._an ?? v.label));
    if (!out.name && name && !/^\d{1,6}$/.test(name)) out.name = name.slice(0, 120);
    const email = str(scalar(v.email ?? v.agent_email ?? v.user_email)).toLowerCase();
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
// Explicit talk duration incl. 0: present means provider stated it, so
// ring time (end-start) must never overwrite it (missed-call High fix).
function explicitDuration(p, keys) {
  for (const k of keys) {
    if (p && p[k] !== undefined && p[k] !== null) {
      const v = scalar(p[k]);
      if (str(v) !== '') return { present: true,
        value: parseDurationSeconds(v) };
    }
  }
  return { present: false, value: 0 };
}
// A hit (or its _source) may be a JSON string, or nested under
// data/call/log/details. Parse/unwrap defensively, bounded depth.
function asObject(v, depth = 0) {
  if (depth > 3 || v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return null;
    try { return asObject(JSON.parse(t), depth + 1); } catch { return null; }
  }
  if (Array.isArray(v)) return v.length ? asObject(v[0], depth + 1) : null;
  return typeof v === 'object' ? v : null;
}
function unwrapHit(hit, depth = 0) {
  const h = asObject(hit);
  if (!h) return null;
  if (depth < 3) {
    for (const k of ['_source', 'source', 'data', 'call', 'log', 'details',
                     'record', 'result']) {
      const inner = asObject(h[k]);
      if (inner && Object.keys(inner).length) {
        // Recurse (data:{call:{...}}), inner fields win, hit-level
        // keys (e.g. _id/uuid) stay visible for id precedence.
        const deeper = unwrapHit(inner, depth + 1);
        return { src: { ...h, ...(deeper ? deeper.src : inner) }, hit: h };
      }
    }
  }
  return { src: h, hit: h };
}
export function myOperatorToken(deps = {}) {
  const t = deps.token !== undefined ? deps.token
    : process.env.MYOPERATOR_API_TOKEN;
  return str(t).length >= 8 ? str(t) : '';
}
export function myOperatorPollConfigured(deps = {}) {
  return !!myOperatorToken(deps);
}

// ---- _source normalization (defensive, alias-driven) ---------------------
function legList(src) {
  // Direct access: pick() scalar-unwraps and would destroy the array.
  let raw = '';
  for (const k of ['_ld', 'ld', 'leg_details', 'log_details', 'legs', 'legdetails',
                   '_legs', 'call_legs']) {
    if (src && src[k] !== undefined && src[k] !== null && src[k] !== '') {
      raw = src[k]; break;
    }
  }
  if (Array.isArray(raw)) return raw.filter(x => x && typeof x === 'object');
  if (raw && typeof raw === 'object') return [raw];
  if (typeof raw === 'string' &&
      (raw.trim().startsWith('[') || raw.trim().startsWith('{'))) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(x => x && typeof x === 'object');
      if (parsed && typeof parsed === 'object') return [parsed];
    } catch { /* unknown leg format: ignore, top-level fields still map */ }
  }
  return [];
}
function legAgent(leg) {
  // Real search shape: log_details[].received_by / transfered_to carry
  // the handler — a short numeric value is an extension, else a name.
  const received = identityOf([leg && leg.received_by,
    leg && leg.transfered_to, leg && leg.transferred_to, leg && leg._us]);
  const receivedExt = received.extension;
  return {
    name: (identityOf([leg && leg.agent_name, leg && leg.name,
      leg && leg.executive_name, leg && leg.user_name, leg && leg._an,
      leg && leg.an, leg && leg.agent]).name || received.name).slice(0, 120),
    email: (str(pick(leg, ['agent_email', 'email', 'executive_email',
      'user_email', '_ae', 'ae'])).toLowerCase() || received.email).slice(0, 200),
    // _did can be 0 (department id, live ext-0 bug): a zero/oversized
    // value must never shadow received_by's real extension.
    extension: ((() => { const e = str(pick(leg,
      ['agent_extension', 'extension', 'ext', '_ext', 'agent_ext',
       'executive_extension', '_did']));
      return /^\d{1,6}$/.test(e) && Number(e) > 0 ? e : ''; })() ||
      receivedExt).slice(0, 40),
    duration: explicitDuration(leg, ['duration', 'duration_seconds',
      'talk_time', 'billsec', '_dur', 'dur']).value,
    durationPresent: explicitDuration(leg, ['duration',
      'duration_seconds', 'talk_time', 'billsec', '_dur', 'dur']).present,
    status: str(pick(leg, ['status', 'call_status', '_st', 'st',
      'leg_status', 'action', '_rst'])).toLowerCase(),
  };
}
function bestLeg(src) {
  const legs = legList(src).map(legAgent)
    .filter(l => l.name || l.email || l.extension);
  if (!legs.length) return null;
  // The handler is the leg that actually talked: answered/connected
  // first, then longest talk time, then the last identified leg.
  const answered = legs.filter(l =>
    /answer|connect|complete|success/.test(l.status) || l.duration > 0);
  const pool = answered.length ? answered : legs;
  return pool.slice().sort((a, b) => b.duration - a.duration)[0];
}
function dispositionText(src) {
  let dsp = pick(src, ['_dsp', 'dsp', 'disposition', '_disposition',
    'disposition_name', 'wrap_up', '_dis', 'dis', 'wrapup',
    'disposition_code']);
  if (dsp && typeof dsp === 'object') {
    dsp = pick(dsp, ['name', 'value', 'disposition', 'label', 'title']);
  }
  const commentRaw = src && (src.comments !== undefined ? src.comments
    : src.comment !== undefined ? src.comment : '');
  const comment = (Array.isArray(commentRaw)
    ? commentRaw.map(x => str(scalar(x))).filter(Boolean).join('; ')
    : str(pick(src, ['comments', 'comment', '_comments', '_cm',
        'cm', 'notes', 'remark', 'remarks']))).slice(0, 300);
  const parts = [str(dsp), comment].filter(Boolean);
  return [...new Set(parts)].join(' — ').slice(0, 300);
}
function directionOf(src) {
  // Docs: event 1=incoming, 2=outgoing. `type` is a record type
  // (live: constant, shadowed event -> all incoming), so event and
  // explicit direction win; numeric type alone is never direction.
  const ev = str(pick(src, ['event'])).toLowerCase();
  if (ev === '1' || /inbound|incoming/.test(ev)) return 'incoming';
  if (ev === '2' || /outbound|outgoing/.test(ev)) return 'outgoing';
  const raw = str(pick(src, ['direction', '_dir', 'dir', 'call_direction',
    'call_type', '_type', 'type_of_call', '_d', 'call_dir'])).toLowerCase();
  if (['in', 'inbound', 'incoming', 'received', '1'].includes(raw) ||
      /inbound|incoming/.test(raw)) return 'incoming';
  if (['out', 'outbound', 'outgoing', 'dialled', 'dialed', '2'].includes(raw) ||
      /outbound|outgoing/.test(raw)) return 'outgoing';
  if (pick(src, ['caller_number', 'caller', '_cli', 'cli', '_cr'])) return 'incoming';
  return 'unknown';
}
function statusOf(src, duration) {
  // Authoritative provider codes (live-verified): 1=answered, 2=missed.
  // They win over duration/leg inference in both directions.
  const code = str(scalar(src && src.status));
  if (code === '1') return 'answered';
  if (code === '2') return 'missed';
  const raw = str(pick(src, ['call_status', 'status', '_st', 'st',
    '_status', 'disposition_status', 'result', 'outcome', '_cs',
    'call_result', 'final_status'])).toLowerCase();
  const missedFlag = pick(src, ['_missed', 'missed', 'is_missed']);
  if (missedFlag === true || str(missedFlag) === '1' ||
      /miss|no.?answer|unanswered|not.?answered|abandon/.test(raw)) return 'missed';
  if (/busy/.test(raw)) return 'busy';
  if (/fail|error|reject|declin|cancel/.test(raw)) return 'failed';
  if (/ring|in.?progress|ongoing|incall|in_call|started/.test(raw)) return 'ringing';
  if (duration > 0 || /answer|connect|complete|success|ended|hangup/.test(raw)) {
    return duration > 0 ? 'answered' : 'completed';
  }
  if (/^\d+$/.test(raw)) return 'unknown'; // other codes: no guess
  return 'unknown';
}

// One search hit -> crm_calls row shape (same as webhook normalization)
// plus recording_filename. Reason-coded variant so the poll result can
// split skipped counters honestly (no_id vs own_line vs bad_shape)
// instead of lumping every skip into skipped_no_id (first live sync:
// 32 hits, all counted no_id, shape unknown). Polling never invents a
// row it cannot dedupe.
export function normalizeSearchHitWithReason(hit) {
  const unwrapped = unwrapHit(hit);
  if (!unwrapped) return { row: null, reason: 'bad_shape' };
  const { src } = unwrapped;
  hit = unwrapped.hit;
  // M2: canonical call identity first (uuid/call_id/.../callid — the
  // identical precedence as the webhook normalizer, so webhook and
  // polling dedupe to one row). A search-document _id is only a
  // last-resort fallback. Resolve key-by-key across _source and the
  // hit level: a canonical key anywhere (e.g. hit-level uuid) beats
  // _id anywhere (e.g. _source._id); for the same key, _source wins.
  const idKeys = ['uuid', 'call_id', 'call_uuid', 'call_uid', 'unique_id',
    'uniqueid', '_uid', 'uid', '_cid', 'cid', 'session_id', 'log_id',
    '_log_id', 'call_log_id', 'reference_id', 'id', 'callid', '_id'];
  let providerCallId = '';
  for (const key of idKeys) {
    providerCallId = str(pick(src, [key]) ||
      (hit && pick(hit, [key])));
    if (providerCallId) break;
  }
  providerCallId = providerCallId.slice(0, 200);
  const direction = directionOf(src);
  // Short provider names: _cr = caller, _cl = callee (search _source).
  const caller = pick(src, ['caller_number', 'caller_number_raw', 'caller', '_cr', 'cr',
    'from_number', 'from', '_from', 'source_number', 'src', '_src',
    'cli', '_cli', 'customer_number', 'customer_phone', 'phone']);
  const callee = pick(src, ['callee_number', 'callee', '_cl', 'cl',
    'to_number', 'to', '_to', 'destination_number', 'called_number',
    'dst', '_dst', 'customer_number', 'customer_phone', 'phone']);
  const customerRaw = direction === 'outgoing' ? (callee || caller)
    : (caller || callee);
  const digits = str(customerRaw).replace(/\D/g, '');
  if (digits.slice(-10) === OWN_PUBLIC_LINE_LAST10) {
    return { row: null, reason: 'own_line' }; // internal leg
  }
  const customerPhone = canonicalPhone(customerRaw) ||
    (digits.length >= 10 ? '+' + digits : '');
  const leg = bestLeg(src);
  const topIdentity = identityOf([src._us, src._an, src.an, src.agent,
    src._agent, src.executive, src.handled_by, src.answered_by]);
  const agentName = (str(pick(src, ['agent_name', 'executive_name',
    'user_name', 'employee_name', 'handled_by_name']))
    || topIdentity.name || (leg ? leg.name : '')).slice(0, 120);
  const agentEmailRaw = (str(pick(src, ['agent_email', 'executive_email',
    'user_email', '_ae', 'ae', 'email', '_email'])) || topIdentity.email ||
    (leg ? leg.email : '')).toLowerCase();
  const topExt = str(pick(src, ['agent_extension', 'extension',
    'ext', '_ext', 'agent_ext', 'executive_extension', '_ex', 'ex',
    'extension_number']));
  const agentExtension = ((/^\d{1,6}$/.test(topExt) &&
      Number(topExt) > 0 ? topExt : '')
    || topIdentity.extension || (leg ? leg.extension : '')).slice(0, 40);
  const startedAt = parseCallTime(pick(src, ['start_time', 'started_at',
    'call_start_time', '_ts', 'ts', 'timestamp', 'created_at', 'call_time',
    'date_time', '_stime', 'stime', 'start', 'time', '_ct', 'call_date',
    'date', '_date', 'ring_time', 'initiated_at']));
  if (!providerCallId) {
    // Real search _source has NO canonical id field (candidates
    // allcaller_id/_ri/_ji/_cri/_ivid have unverified semantics — never
    // guess one as unique). Deterministic composite, IDENTICAL formula
    // to the webhook fallback, so re-syncs and webhook retries dedupe
    // to one row. Requires customer + start time; else honest no_id.
    if (!customerPhone || !startedAt) return { row: null, reason: 'no_id' };
    providerCallId = 'fallback-' + crypto.createHash('sha256')
      .update([customerPhone, startedAt, direction].join('|'))
      .digest('hex').slice(0, 32);
  }
  const endedAt = parseCallTime(pick(src, ['end_time', 'ended_at',
    'call_end_time', 'hangup_time', 'completed_at', '_etime', 'etime',
    'end', '_et', 'hangup_at', 'disconnected_at']));
  // `seconds` = talk seconds; `duration` can include ring time
  // (live: missed calls showed answered). Talk field wins.
  const topDuration = explicitDuration(src, ['duration_seconds',
    'talk_time', 'billsec', '_billsec', 'seconds', 'duration_sec',
    'talk_duration', 'conversation_duration', 'answered_duration',
    'duration', 'call_duration', '_dur', 'dur', '_bs']);
  let duration = topDuration.value;
  const explicitZero = (topDuration.present && duration === 0) ||
    (!topDuration.present && !!(leg && leg.durationPresent &&
      leg.duration === 0));
  if (!topDuration.present && leg) duration = leg.duration;
  if (!topDuration.present && !(leg && leg.durationPresent) &&
      startedAt && endedAt) {
    duration = Math.max(0, Math.round(
      (Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  }
  const finalStatus = (() => {
      const code = str(scalar(src && src.status));
      if (code === '1') return 'answered';
      if (code === '2') return 'missed';
      const topRaw = str(pick(src, ['call_status', 'status', '_st', 'st',
        '_status', 'result', 'outcome', '_cs'])).toLowerCase();
      if (explicitZero && (/miss|no.?answer|unanswer|abandon/.test(topRaw) ||
          (leg && /miss|no.?answer|unanswer|abandon/.test(leg.status)) ||
          pick(src, ['_missed', 'missed', 'is_missed']) === true ||
          str(pick(src, ['_missed', 'missed', 'is_missed'])) === '1')) {
        return 'missed';
      }
      const st = statusOf(src, duration);
      if (st !== 'unknown' || !leg) return st;
      if (/miss|no.?answer|unanswer|abandon/.test(leg.status)) return 'missed';
      if (/busy/.test(leg.status)) return 'busy';
      if (/fail|reject|declin|cancel/.test(leg.status)) return 'failed';
      return duration > 0 ? 'answered' : st; })();
  if (finalStatus === 'missed') duration = 0;
  const recordingRaw = str(pick(src, ['filename', '_filename',
    'recording_filename', 'recording_file', 'file', '_file', '_fn',
    '_rec', 'rec_file', 'audio_file', 'voice_file']));
  const recordingUrlRaw = str(pick(src, ['fileurl', 'file_url', 'recording_url', 'recording_link',
    'call_recording_url', 'audio_url', 'recording', '_recording_url']));
  const recordingUrl = /^https:\/\/[^\s]+$/i.test(recordingUrlRaw)
    ? recordingUrlRaw.slice(0, 1000) : '';
  // A non-URL "recording" value is the provider filename.
  const recordingFilename = (recordingRaw ||
    (recordingUrlRaw && !recordingUrl ? recordingUrlRaw : '')).slice(0, 300);
  return { row: {
    provider: 'myoperator',
    provider_call_id: providerCallId,
    event_type: 'api_poll',
    direction,
    customer_phone: customerPhone,
    customer_name: str(pick(src, ['customer_name', 'caller_name',
      'contact_name', '_cn', 'cn'])).slice(0, 160),
    agent: '', // resolved server-side (mapping; no routing prediction)
    agent_name: agentName,
    agent_email: agentEmailRaw.includes('@') ? agentEmailRaw : '',
    agent_extension: agentExtension,
    agent_locked: false,
    status: finalStatus,
    disposition: dispositionText(src),
    started_at: startedAt,
    ended_at: endedAt,
    duration_seconds: duration,
    // Recordings exist only for answered calls; a filename on a
    // missed/other row is provider noise, never shown/playable.
    recording_url: finalStatus === 'answered' ? recordingUrl : '',
    recording_filename: finalStatus === 'answered' ? recordingFilename : '',
    routing_source: 'MyOperator',
    routing_order: [],
    department: detectDepartment(str(pick(src, ['department_name', 'department', 'queue',
      '_dept', 'dept', 'ivr_option', '_q', '_ivr'])) + ' ' +
      dispositionText(src)),
  }, reason: '' };
}
export function normalizeSearchHit(hit) {
  return normalizeSearchHitWithReason(hit).row;
}

// ---- Provider HTTP (token never logged / echoed) --------------------------
async function fetchJson(fetchImpl, url, options, timeoutMs) {
  const ctrl = typeof AbortController !== 'undefined'
    ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      ...options, ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    let body = null;
    if (typeof res.text === 'function') {
      // Read once as text, then parse: a plain-text body (e.g. a bare
      // recording URL, L3) survives instead of dying in res.json().
      try {
        const text = await res.text();
        try { body = JSON.parse(text); } catch { body = text; }
      } catch { body = null; }
    } else {
      try { body = await res.json(); } catch { body = null; }
    }
    return { res, body };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function bodyError(body) {
  if (!body || typeof body !== 'object') return 'bad_response';
  if (body.success === false) return 'provider_error';
  const s = body.status;
  if (s === 0 || s === false ||
      (typeof s === 'string' && /^(error|fail|failed)$/i.test(s.trim()))) {
    return 'provider_error';
  }
  if (body.error) return 'provider_error';
  return '';
}
function retryAfterMs(res) {
  try {
    const v = res && res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('retry-after') : null;
    const secs = Number(v);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(secs * 1000, 30 * 60 * 1000);
    }
  } catch { /* header unreadable: default backoff applies */ }
  return 0;
}

// Temporary recording link for one filename. Returns https url or ''.
export async function fetchRecordingLink(filename, deps = {}) {
  const token = myOperatorToken(deps);
  const file = str(filename);
  if (!token || !file) return '';
  const fetchImpl = deps.fetchImpl || fetch;
  const url = RECORDING_LINK_URL + '?token=' + encodeURIComponent(token) +
    '&file=' + encodeURIComponent(file);
  try {
    const { res, body } = await fetchJson(fetchImpl, url,
      { method: 'GET' }, deps.timeoutMs || 8000);
    if (!res.ok) return '';
    // L3: plain-text bare URL is accepted before the object check.
    if (typeof body === 'string') {
      const bare = body.trim();
      return /^https:\/\/[^\s]+$/i.test(bare) ? bare.slice(0, 1000) : '';
    }
    if (bodyError(body)) return '';
    const found = typeof body === 'string' ? body
      : str(pick(body, ['url', 'link', 'recording_url', 'recording_link']) ||
          (body.data && typeof body.data === 'object'
            ? pick(body.data, ['url', 'link', 'recording_url'])
            : body.data));
    return /^https:\/\/[^\s]+$/i.test(found) ? found.slice(0, 1000) : '';
  } catch { return ''; }
}

// Agent directory (uuid/extension/name/email), cached 1h in memory.
// Used only to fill a missing agent name/email from the extension the
// search hit already carried; mapping to a CRM agent still happens via
// rights.myoperator / name / email in api/_myoperator.js. Failure is
// non-fatal: hits still ingest with whatever identity they carried.
let directoryCache = { at: 0, byExtension: new Map() };
export async function fetchAgentDirectory(deps = {}) {
  const now = deps.now || Date.now();
  if (directoryCache.byExtension.size &&
      now - directoryCache.at < 3600 * 1000 && !deps.forceDirectory) {
    return directoryCache.byExtension;
  }
  const token = myOperatorToken(deps);
  if (!token) return directoryCache.byExtension;
  const fetchImpl = deps.fetchImpl || fetch;
  try {
    const { res, body } = await fetchJson(fetchImpl,
      USER_URL + '?token=' + encodeURIComponent(token),
      { method: 'GET' }, deps.timeoutMs || 8000);
    if (!res.ok || bodyError(body)) return directoryCache.byExtension;
    const list = Array.isArray(body) ? body
      : Array.isArray(body.data) ? body.data
      : Array.isArray(body.users) ? body.users
      : Array.isArray(body.data && body.data.users) ? body.data.users : [];
    const map = new Map();
    for (const u of list) {
      if (!u || typeof u !== 'object') continue;
      const ext = str(pick(u, ['extension', 'ext', 'agent_extension',
        'extension_number']));
      if (!ext) continue;
      map.set(ext, {
        name: str(pick(u, ['name', 'agent_name', 'user_name'])).slice(0, 120),
        email: str(pick(u, ['email', 'agent_email', 'user_email']))
          .toLowerCase().slice(0, 200),
        uuid: str(pick(u, ['uuid', 'id', 'user_id'])).slice(0, 200),
      });
    }
    if (map.size) directoryCache = { at: now, byExtension: map };
    return directoryCache.byExtension;
  } catch { return directoryCache.byExtension; }
}

// ---- Poll state (memory + crm_settings, best-effort) ----------------------
let memState = { lastAttemptAt: 0, lastSuccessAt: 0, lastError: '',
  backoffUntil: 0, failures: 0, inFlight: false, lastResult: null };
export function _resetPollStateForTests() {
  memState = { lastAttemptAt: 0, lastSuccessAt: 0, lastError: '',
    backoffUntil: 0, failures: 0, inFlight: false, lastResult: null };
  directoryCache = { at: 0, byExtension: new Map() };
}
async function readPersistedState(sbImpl) {
  try {
    const r = await sbImpl('crm_settings?select=value&key=eq.' +
      SETTINGS_KEY + '&limit=1');
    const v = r.ok && Array.isArray(r.body) && r.body[0]
      ? r.body[0].value : null;
    if (!v || typeof v !== 'object') return null;
    return {
      lastAttemptAt: Date.parse(v.last_attempt_at || '') || 0,
      lastSuccessAt: Date.parse(v.last_success_at || '') || 0,
      lastError: str(v.last_error).slice(0, 80),
      backoffUntil: Date.parse(v.backoff_until || '') || 0,
      failures: Number(v.consecutive_failures) || 0,
    };
  } catch { return null; }
}
async function persistState(sbImpl, state) {
  try {
    await sbImpl('crm_settings?on_conflict=key', {
      method: 'POST',
      headers: { Prefer: 'return=minimal,resolution=merge-duplicates' },
      body: JSON.stringify({
        key: SETTINGS_KEY,
        value: {
          last_attempt_at: state.lastAttemptAt
            ? new Date(state.lastAttemptAt).toISOString() : null,
          last_success_at: state.lastSuccessAt
            ? new Date(state.lastSuccessAt).toISOString() : null,
          last_error: state.lastError || '',
          backoff_until: state.backoffUntil
            ? new Date(state.backoffUntil).toISOString() : null,
          consecutive_failures: state.failures || 0,
        },
        updated_by: 'myoperator-poll',
        updated_at: new Date().toISOString(),
      }),
    });
  } catch { /* settings table unavailable: in-memory throttle still applies */ }
}
export function myOperatorPollStatus(deps = {}) {
  return {
    configured: myOperatorPollConfigured(deps),
    last_attempt_at: memState.lastAttemptAt
      ? new Date(memState.lastAttemptAt).toISOString() : null,
    last_success_at: memState.lastSuccessAt
      ? new Date(memState.lastSuccessAt).toISOString() : null,
    last_error: memState.lastError || '',
    backoff_until: memState.backoffUntil > (deps.now || Date.now())
      ? new Date(memState.backoffUntil).toISOString() : null,
    last_result: memState.lastResult,
  };
}

// Status for the signed-in CRM (Calls tab / Settings). Memory merged
// with persisted state so a cold instance still reports honestly.
// Never includes the token or any provider response body.
export async function myOperatorPollStatusAsync(deps = {}) {
  const base = myOperatorPollStatus(deps);
  if (deps.skipPersistedState) return base;
  const persisted = await readPersistedState(deps.sbImpl || sb);
  if (!persisted) return base;
  const iso = (ms) => ms ? new Date(ms).toISOString() : null;
  return {
    ...base,
    last_attempt_at: iso(Math.max(memState.lastAttemptAt,
      persisted.lastAttemptAt)),
    last_success_at: iso(Math.max(memState.lastSuccessAt,
      persisted.lastSuccessAt)),
    last_error: base.last_error || persisted.lastError || '',
    backoff_until: persisted.backoffUntil > (deps.now || Date.now())
      ? iso(persisted.backoffUntil) : base.backoff_until,
  };
}

// ---- The poll --------------------------------------------------------------
// deps: {token, companyId, fetchImpl, sbImpl, now, windowDays (cron
// backfill only, caller enforces), force/skipThrottle (skips ONLY the
// 60s throttle, never backoff — M1), users, timeBudgetMs, maxPages,
// maxRecordingFetches, maxIngests, budgetNow (tests)}
export async function pollMyOperatorCalls(deps = {}) {
  const now = deps.now || Date.now();
  const sbImpl = deps.sbImpl || sb;
  const fetchImpl = deps.fetchImpl || fetch;
  const token = myOperatorToken(deps);
  if (!token) {
    return { ok: false, configured: false, skipped: 'not_configured',
      error: 'MyOperator API token is not configured on the server.' };
  }
  if (memState.inFlight) {
    return { ok: true, configured: true, skipped: 'in_flight' };
  }
  // M1: force/skipThrottle bypasses only the plain 60s throttle.
  // Provider/429 backoff is ALWAYS respected, memory and persisted.
  const skipThrottle = !!(deps.skipThrottle || deps.force);
  // Cheap in-memory checks first (probe calls this every few
  // seconds). Backoff is reported before plain throttle so the UI
  // status stays honest about a failing sync.
  if (memState.backoffUntil > now) {
    return { ok: false, configured: true, skipped: 'backoff',
      error: memState.lastError || 'provider_error',
      next_poll_at: new Date(memState.backoffUntil).toISOString() };
  }
  if (!skipThrottle && memState.lastAttemptAt &&
      now - memState.lastAttemptAt < POLL_MIN_INTERVAL_MS) {
    return { ok: true, configured: true, skipped: 'throttled',
      next_poll_at: new Date(memState.lastAttemptAt +
        POLL_MIN_INTERVAL_MS).toISOString() };
  }
  // Cross-instance state: another instance may have polled just now.
  const persisted = deps.skipPersistedState
    ? null : await readPersistedState(sbImpl);
  if (persisted) {
    memState.lastAttemptAt = Math.max(memState.lastAttemptAt,
      persisted.lastAttemptAt);
    memState.lastSuccessAt = Math.max(memState.lastSuccessAt,
      persisted.lastSuccessAt);
    memState.backoffUntil = Math.max(memState.backoffUntil,
      persisted.backoffUntil);
    if (!memState.lastError) memState.lastError = persisted.lastError;
    memState.failures = Math.max(memState.failures, persisted.failures);
    if (persisted.backoffUntil > now) {
      return { ok: false, configured: true, skipped: 'backoff',
        error: memState.lastError || 'provider_error',
        next_poll_at: new Date(persisted.backoffUntil).toISOString() };
    }
    if (!skipThrottle && persisted.lastAttemptAt &&
        now - persisted.lastAttemptAt < POLL_MIN_INTERVAL_MS) {
      return { ok: true, configured: true, skipped: 'throttled',
        next_poll_at: new Date(persisted.lastAttemptAt +
          POLL_MIN_INTERVAL_MS).toISOString() };
    }
  }

  const backfillDays = Math.min(31, Math.max(0,
    Math.floor(Number(deps.windowDays) || 0)));
  const windowMs = backfillDays
    ? backfillDays * 24 * 3600 * 1000
    : Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS,
        memState.lastSuccessAt
          ? now - (memState.lastSuccessAt - OVERLAP_MS) : MAX_WINDOW_MS));
  const fromSec = Math.floor((now - windowMs) / 1000);
  const toSec = Math.floor(now / 1000);
  // M3 bounds: pages / recordings / ingests / total time all capped.
  // Cron backfill (authenticated) may page wider to recover a
  // truncated window; browser triggers never pass windowDays.
  const maxPages = backfillDays ? MAX_PAGES_BACKFILL
    : Math.max(1, Math.min(MAX_PAGES,
        Math.floor(Number(deps.maxPages) || MAX_PAGES)));
  const maxRecordingFetches = Math.max(0, Math.min(MAX_RECORDING_FETCHES,
    deps.maxRecordingFetches === undefined ? MAX_RECORDING_FETCHES
      : Math.floor(Number(deps.maxRecordingFetches) || 0)));
  const maxIngests = Math.max(1,
    Math.floor(Number(deps.maxIngests) ||
      (backfillDays ? MAX_PAGES_BACKFILL * PAGE_SIZE
        : DEFAULT_MAX_INGESTS)));
  const timeBudgetMs = Math.max(500,
    Math.floor(Number(deps.timeBudgetMs) ||
      (backfillDays ? 25000 : DEFAULT_TIME_BUDGET_MS)));
  const budgetNow = deps.budgetNow || (() => Date.now());
  const budgetStart = budgetNow();
  const remainingMs = () => timeBudgetMs - (budgetNow() - budgetStart);
  const companyId = str(deps.companyId !== undefined ? deps.companyId
    : process.env.MYOPERATOR_COMPANY_ID);

  memState.inFlight = true;
  memState.lastAttemptAt = now;
  const fail = async (code, retryMs = 0) => {
    memState.failures += 1;
    const backoff = Math.max(retryMs,
      Math.min(30 * 60 * 1000,
        POLL_MIN_INTERVAL_MS * Math.pow(2, memState.failures - 1)));
    memState.backoffUntil = now + backoff;
    memState.lastError = code;
    memState.inFlight = false;
    if (!deps.skipPersistedState) await persistState(sbImpl, memState);
    return { ok: false, configured: true, error: code,
      next_poll_at: new Date(memState.backoffUntil).toISOString() };
  };

  try {
    // L1: claim the attempt in persisted state BEFORE fetching, so
    // other instances probing during this poll see the throttle
    // instead of polling concurrently for the whole poll duration.
    if (!deps.skipPersistedState) await persistState(sbImpl, memState);
    const rowsById = new Map();
    let total = null, pages = 0, skippedNoId = 0, skippedOwnLine = 0,
      skippedBadShape = 0, budgetExceeded = false;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0 && remainingMs() <= 0) { budgetExceeded = true; break; }
      const payload = { token, from: fromSec, to: toSec,
        log_from: page * PAGE_SIZE, page_size: PAGE_SIZE };
      if (companyId) payload.company_id = companyId;
      let res, body;
      try {
        ({ res, body } = await fetchJson(fetchImpl, SEARCH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }, Math.max(250, Math.min(deps.timeoutMs || 10000, remainingMs()))));
      } catch {
        return await fail('network_error');
      }
      if (res.status === 429) {
        return await fail('rate_limited',
          Math.max(5 * 60 * 1000, retryAfterMs(res)));
      }
      if (!res.ok) return await fail('http_' + res.status);
      const bErr = bodyError(body);
      if (bErr) return await fail(bErr);
      const parsedBody = asObject(body) || body;
      const data = (parsedBody && typeof parsedBody === 'object' &&
          asObject(parsedBody.data))
        ? asObject(parsedBody.data) : parsedBody;
      const hitsRaw = (data && data.hits !== undefined) ? data.hits
        : (parsedBody && parsedBody.hits !== undefined)
          ? parsedBody.hits : data;
      const hits = Array.isArray(hitsRaw) ? hitsRaw
        : (hitsRaw && typeof hitsRaw === 'object')
          ? Object.values(hitsRaw)
          : (typeof hitsRaw === 'string' && asObject(hitsRaw))
            ? [hitsRaw] : null;
      if (!hits) return await fail('bad_response');
      const rawTotal = (data && data.total !== undefined) ? data.total
        : (parsedBody && parsedBody.total);
      total = (rawTotal && typeof rawTotal === 'object')
        ? Number(rawTotal.value) : Number(rawTotal);
      if (!Number.isFinite(total)) total = null;
      pages += 1;
      for (const hit of hits) {
        const { row, reason } = normalizeSearchHitWithReason(hit);
        if (!row) {
          if (reason === 'own_line') skippedOwnLine += 1;
          else if (reason === 'bad_shape') skippedBadShape += 1;
          else skippedNoId += 1;
          continue;
        }
        const prev = rowsById.get(row.provider_call_id);
        rowsById.set(row.provider_call_id,
          prev ? mergeCallUpdate(prev, row) : row);
      }
      if (hits.length < PAGE_SIZE) break;
      if (total !== null && (page + 1) * PAGE_SIZE >= total) break;
    }
    const truncated = budgetExceeded ||
      (total !== null && total > pages * PAGE_SIZE);

    // Fill missing agent name/email from the extension directory
    // (skipped when the budget is spent; identity on the hit still maps).
    const rows = [...rowsById.values()];
    if (remainingMs() > 0 &&
        rows.some(r => r.agent_extension && (!r.agent_name || !r.agent_email))) {
      const directory = await fetchAgentDirectory({ ...deps, now,
        timeoutMs: Math.max(250, Math.min(3000, remainingMs())) });
      for (const r of rows) {
        const d = r.agent_extension && directory.get(r.agent_extension);
        if (!d) continue;
        if (!r.agent_name && d.name) r.agent_name = d.name;
        if (!r.agent_email && d.email && d.email.includes('@')) {
          r.agent_email = d.email;
        }
      }
    }

    // Pool extensions (MYOPERATOR_POOL_EXTENSIONS, comma-separated,
    // e.g. the service/hunt extension): the handler identity is the
    // shared service line, not a person, so it is cleared and the
    // call lands in the true Unassigned claimable pool. Any other
    // unmapped handler identity stays admin-visible only (scope rule
    // in api/_myoperator.js) — never guessed into the pool.
    const poolExts = new Set(str(deps.poolExtensions !== undefined
      ? deps.poolExtensions
      : process.env.MYOPERATOR_POOL_EXTENSIONS)
      .split(',').map(x => x.trim()).filter(Boolean));
    if (poolExts.size) {
      for (const r of rows) {
        if (r.agent_extension && poolExts.has(r.agent_extension)) {
          r.agent_name = ''; r.agent_email = ''; r.agent_extension = '';
        }
      }
    }

    // Recording links are temporary: prefetch a bounded number with
    // bounded concurrency (M3; probe budget prefetches none). The
    // filename is stored either way, refresh-on-demand covers the
    // rest/expiry, so deferring here loses nothing.
    const recordingQueue = rows.filter(
      r => r.recording_filename && !r.recording_url);
    let recordingFetches = 0;
    const recordingTargets = recordingQueue.slice(0, maxRecordingFetches);
    for (let i = 0; i < recordingTargets.length;
         i += RECORDING_CONCURRENCY) {
      if (remainingMs() <= 0) { budgetExceeded = true; break; }
      const batch = recordingTargets.slice(i, i + RECORDING_CONCURRENCY);
      recordingFetches += batch.length;
      await Promise.all(batch.map(async (r) => {
        r.recording_url = await fetchRecordingLink(r.recording_filename,
          { ...deps,
            timeoutMs: Math.max(250, Math.min(3000, remainingMs())) });
      }));
    }
    const deferredRecordings = recordingQueue.length - recordingFetches;

    // Ingest with bounded concurrency and a hard count/time cap.
    // Rows beyond the cap are deferred to the next poll (the window
    // does not advance past them — L2 below), never silently dropped
    // from the report.
    const users = deps.users || await loadMyOperatorUsers(sbImpl);
    let inserted = 0, deduped = 0, errors = 0, ingested = 0;
    const ingestRows = rows.slice(0, maxIngests);
    for (let i = 0; i < ingestRows.length; i += INGEST_CONCURRENCY) {
      if (i > 0 && remainingMs() <= 0) { budgetExceeded = true; break; }
      const batch = ingestRows.slice(i, i + INGEST_CONCURRENCY);
      const outs = await Promise.all(batch.map((row) =>
        // Historical fact, not live ringing: known handler maps +
        // locks, unknown handler stays in the Unassigned claimable
        // pool (no routing prediction for a call that already
        // happened, admin is never assigned). Merge preserves any
        // existing claim/lock.
        ingestNormalizedMyOperatorCall(row, {
          sbImpl, users, counts: {}, predictRouting: false, now,
          recordingFilenameColumn: deps.recordingFilenameColumn,
          recordingFilenameColumnTtlMs:
            deps.recordingFilenameColumnTtlMs,
        }).catch(() => ({ status: 503, json: {} }))));
      for (const out of outs) {
        ingested += 1;
        if (out.status === 200 && out.json.deduped) deduped += 1;
        else if (out.status === 200) inserted += 1;
        else errors += 1;
      }
    }
    const deferredIngests = rows.length - ingested;
    if (errors && !inserted && !deduped && rows.length) {
      return await fail('calls_table_not_ready');
    }
    // L2: partial/truncated/deferred work must NOT advance
    // lastSuccessAt (or reset failures) beyond the covered window —
    // the next poll re-covers the same window (dedupe makes the
    // overlap harmless) instead of silently moving past missing rows.
    // Only a complete poll advances the success marker.
    const partial = truncated || errors > 0 || deferredIngests > 0;
    if (!partial) {
      memState.lastSuccessAt = now;
      memState.failures = 0;
      memState.backoffUntil = 0;
      memState.lastError = '';
    } else {
      memState.lastError = truncated
        ? 'partial sync (too many calls in window), will retry'
        : errors ? 'partial sync (some calls failed), will retry'
        : 'partial sync (time budget), will retry';
    }
    memState.inFlight = false;
    const result = { ok: true, configured: true, fetched: rows.length,
      inserted, deduped, skipped_no_id: skippedNoId,
      skipped_own_line: skippedOwnLine, skipped_bad_shape: skippedBadShape,
      skipped_total: skippedNoId + skippedOwnLine + skippedBadShape, errors,
      pages, total, truncated, partial,
      budget_exceeded: budgetExceeded,
      deferred_ingests: deferredIngests,
      deferred_recordings: deferredRecordings,
      recording_fetches: recordingFetches,
      window_from: new Date(fromSec * 1000).toISOString(),
      window_to: new Date(toSec * 1000).toISOString(),
      synced_at: new Date(now).toISOString() };
    memState.lastResult = { fetched: result.fetched,
      inserted, deduped, truncated, partial, errors,
      synced_at: result.synced_at };
    if (!deps.skipPersistedState) await persistState(sbImpl, memState);
    return result;
  } catch {
    return await fail('poll_error');
  } finally {
    memState.inFlight = false;
  }
}

// ---- Shape debug (cron-secret caller only, enforced in reminders.js) ----
// First live sync returned total:32, fetched:0 — every hit skipped.
// This returns FIELD NAMES + TYPES ONLY from one bounded search page:
// no values, no customer data, no token, nothing ingested/persisted.
// Key names are sanitised so a value can never smuggle itself out as
// a "key". Use after deploy to learn the real _source shape, then map
// aliases from evidence instead of guessing.
function safeKey(k) {
  const s = String(k).slice(0, 64);
  return /^[A-Za-z0-9_.\-]+$/.test(s) ? s : '<redacted-key>';
}
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v; // string/number/boolean/object/undefined
}
function shapeOf(v, depth = 0) {
  // Keys + types only, deeper (depth 5) so log_details[].received_by[]
  // and _us item shapes are visible without any values.
  if (depth > 5) return { type: typeOf(v) };
  if (Array.isArray(v)) {
    return { type: 'array',
      item: v.length ? shapeOf(v[0], depth + 1) : { type: 'empty' } };
  }
  const obj = asObject(v);
  if (!obj) return { type: typeOf(v) };
  const fields = {};
  for (const k of Object.keys(obj).slice(0, 80)) {
    const val = obj[k];
    fields[safeKey(k)] = (val && typeof val === 'object')
      ? shapeOf(val, depth + 1)
      : (typeof val === 'string' && asObject(val))
        ? { type: 'json-string', fields: shapeOf(val, depth + 1).fields }
        : { type: typeOf(val) };
  }
  return { type: 'object', fields };
}
export async function debugMyOperatorSearchShape(deps = {}) {
  const token = myOperatorToken(deps);
  if (!token) {
    return { ok: false, configured: false,
      error: 'MyOperator API token is not configured on the server.' };
  }
  const now = deps.now || Date.now();
  const fetchImpl = deps.fetchImpl || fetch;
  const payload = { token, from: Math.floor((now - MAX_WINDOW_MS) / 1000),
    to: Math.floor(now / 1000), log_from: 0, page_size: 100 };
  const companyId = str(deps.companyId !== undefined ? deps.companyId
    : process.env.MYOPERATOR_COMPANY_ID);
  if (companyId) payload.company_id = companyId;
  let res, body;
  try {
    ({ res, body } = await fetchJson(fetchImpl, SEARCH_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, deps.timeoutMs || 10000));
  } catch { return { ok: false, configured: true, error: 'network_error' }; }
  if (res.status === 429) {
    return { ok: false, configured: true, error: 'rate_limited' };
  }
  if (!res.ok) return { ok: false, configured: true, error: 'http_' + res.status };
  const bErr = bodyError(body);
  if (bErr) return { ok: false, configured: true, error: bErr };
  const parsedBody = asObject(body) || body;
  const data = (parsedBody && asObject(parsedBody.data))
    ? asObject(parsedBody.data) : parsedBody;
  const hitsRaw = (data && data.hits !== undefined) ? data.hits
    : (parsedBody && parsedBody.hits !== undefined)
      ? parsedBody.hits : data;
  const hits = Array.isArray(hitsRaw) ? hitsRaw
    : (hitsRaw && typeof hitsRaw === 'object') ? Object.values(hitsRaw)
    : [];
  const outcomes = { normalized: 0, no_id: 0, own_line: 0, bad_shape: 0 };
  // Aggregates to verify mapping vs MyOperator truth: counts of small
  // numeric codes + zero/nonzero + presence only. No customer data,
  // no names/phones/filenames; leg identity fields report type and
  // small numeric (extension-sized) values only.
  const bump = (m, k) => { m[k] = (m[k] || 0) + 1; };
  const smallNum = (v) => { const n = Number(scalar(v));
    return Number.isFinite(n) && Math.abs(n) < 1000 &&
      str(scalar(v)) !== '' ? String(n) : 'non-numeric'; };
  const agg = { type: {}, event: {}, status: {}, event_x_status: {},
    duration_zero: 0, duration_nonzero: 0, seconds_zero: 0,
    seconds_nonzero: 0, seconds_absent: 0, filename_present: 0,
    fileurl_present: 0, status_x_filename: {},
    seconds_zero_x_filename: 0, normalized_direction: {},
    normalized_status: {}, normalized_extension: {},
    leg_received_by: {}, leg_transfered_to: {}, leg_did: {},
    leg_an_type: {}, leg_status: {}, leg_duration_zero: 0,
    leg_received_by_items: {}, leg_received_by_keys: {},
    top_us: {}, top_us_keys: {}, leg_us: {}, leg_us_keys: {},
    leg_duration_nonzero: 0, legs_total: 0 };
  for (const hit of hits) {
    const { row, reason } = normalizeSearchHitWithReason(hit);
    if (row) { outcomes.normalized += 1;
      bump(agg.normalized_direction, row.direction);
      bump(agg.normalized_status, row.status);
      bump(agg.normalized_extension,
        row.agent_extension || 'none');
    } else outcomes[reason] = (outcomes[reason] || 0) + 1;
    const unwrapped = unwrapHit(hit);
    if (!unwrapped) continue;
    const src = unwrapped.src;
    bump(agg.type, smallNum(src.type));
    bump(agg.event, smallNum(src.event));
    bump(agg.status, smallNum(src.status));
    bump(agg.event_x_status,
      smallNum(src.event) + '|' + smallNum(src.status));
    const dur = explicitDuration(src, ['duration']);
    if (dur.present && dur.value === 0) agg.duration_zero += 1;
    else if (dur.present) agg.duration_nonzero += 1;
    const sec = explicitDuration(src, ['seconds']);
    if (!sec.present) agg.seconds_absent += 1;
    else if (sec.value === 0) agg.seconds_zero += 1;
    else agg.seconds_nonzero += 1;
    const hasFile = !!str(pick(src, ['filename']));
    if (hasFile) agg.filename_present += 1;
    if (str(pick(src, ['fileurl']))) agg.fileurl_present += 1;
    bump(agg.status_x_filename,
      smallNum(src.status) + '|' + (hasFile ? 'file' : 'nofile'));
    if (sec.present && sec.value === 0 && hasFile) {
      agg.seconds_zero_x_filename += 1;
    }
    bump(agg.top_us, typeOf(src._us));
    if (src._us && typeof src._us === 'object') {
      const usItems = Array.isArray(src._us) ? src._us : [src._us];
      for (const item of usItems) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          for (const k of Object.keys(item).slice(0, 40)) {
            bump(agg.top_us_keys, safeKey(k) + ':' + typeOf(item[k]));
          }
        } else bump(agg.top_us_keys, 'item:' + typeOf(item) +
          ':' + smallNum(item));
      }
    }
    for (const leg of legList(src)) {
      agg.legs_total += 1;
      for (const [field, map] of [['received_by', agg.leg_received_by],
          ['transfered_to', agg.leg_transfered_to],
          ['_did', agg.leg_did]]) {
        const v = leg[field];
        bump(map, typeOf(v) + ':' + smallNum(v));
      }
      bump(agg.leg_an_type, typeOf(leg._an));
      const rbItems = Array.isArray(leg.received_by)
        ? leg.received_by : [leg.received_by];
      for (const item of rbItems) {
        bump(agg.leg_received_by_items,
          typeOf(item) + ':' + smallNum(item));
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          for (const k of Object.keys(item).slice(0, 40)) {
            bump(agg.leg_received_by_keys,
              safeKey(k) + ':' + typeOf(item[k]));
          }
        }
      }
      bump(agg.leg_us, typeOf(leg._us));
      if (leg._us && typeof leg._us === 'object') {
        const usItems = Array.isArray(leg._us) ? leg._us : [leg._us];
        for (const item of usItems) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            for (const k of Object.keys(item).slice(0, 40)) {
              bump(agg.leg_us_keys, safeKey(k) + ':' + typeOf(item[k]));
            }
          } else bump(agg.leg_us_keys, 'item:' + typeOf(item) +
            ':' + smallNum(item));
        }
      }
      const ls = str(pick(leg, ['status', 'action'])).toLowerCase();
      bump(agg.leg_status,
        /^[a-z ]{1,24}$/.test(ls) ? ls : 'other');
      const ld = explicitDuration(leg, ['duration']);
      if (ld.present && ld.value === 0) agg.leg_duration_zero += 1;
      else if (ld.present) agg.leg_duration_nonzero += 1;
    }
  }
  const rawTotal = (data && data.total !== undefined) ? data.total
    : (parsedBody && parsedBody.total);
  const total = (rawTotal && typeof rawTotal === 'object')
    ? Number(rawTotal.value) : Number(rawTotal);
  return { ok: true, configured: true, debug: 'shape_only_no_values',
    total: Number.isFinite(total) ? total : null,
    hits_on_page: hits.length, outcomes, aggregates: agg,
    body_shape: shapeOf(parsedBody),
    first_hit_shape: hits.length ? shapeOf(hits[0]) : null };
}

// Refresh-on-demand: fresh temporary link for a stored filename.
// Caller (api/db.js) enforces session + agent scope before calling.
export async function refreshRecordingLink(row, deps = {}) {
  const sbImpl = deps.sbImpl || sb;
  if (!myOperatorToken(deps)) {
    return { status: 503, json: { ok: false,
      error: 'MyOperator API token is not configured on the server.' } };
  }
  const filename = str(row && row.recording_filename);
  if (!filename) {
    return { status: 404, json: { ok: false,
      error: 'No recording file is stored for this call.' } };
  }
  const url = await fetchRecordingLink(filename, deps);
  if (!url) {
    return { status: 502, json: { ok: false,
      error: 'Recording link could not be fetched from MyOperator. Try again shortly.' } };
  }
  // Store the fresh temporary link (https only, enforced above). The
  // filename stays, so the next expiry can refresh again.
  try {
    await sbImpl('crm_calls?id=eq.' + encodeURIComponent(row.id), {
      method: 'PATCH',
      body: JSON.stringify({ recording_url: url,
        updated_at: new Date().toISOString() }),
    });
  } catch { /* link still returned; next refresh re-fetches */ }
  return { status: 200, json: { ok: true, url,
    note: 'Temporary MyOperator link. If it expires, tap Play recording again to refresh it.' } };
}
