// MyOperator Calling API polling tests. Fully offline: mocked fetch
// (no real API call, dummy token only) + in-memory PostgREST stub.
// Run: node tests/myoperator-polling.test.mjs
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

let n = 0;
const ok = (cond, name) => { assert.ok(cond, name); console.log('PASS', ++n, name); };
delete process.env.MYOPERATOR_API_TOKEN;
delete process.env.MYOPERATOR_COMPANY_ID;
delete process.env.MYOPERATOR_POOL_EXTENSIONS;
const poll = await import('../api/_myoperator-poll.js');
const mo = await import('../api/_myoperator.js');
const TOKEN = 'dummy-test-token-1234567890';
const NOW = Date.parse('2027-01-02T12:00:00.000Z');
const USERS = [
  { id: 1, name: 'Tarun', email: 'admin@example.com', role: 'Admin', rights: {} },
  { id: 2, name: 'Mansi', email: 'mansi@example.com', role: 'Agent',
    rights: { myoperator: { extension: '14' } } },
  { id: 3, name: 'Gagan', email: 'gagan@example.com', role: 'Agent',
    rights: { myoperator: { extension: '12' } } },
];

// ---- In-memory PostgREST stub ---------------------------------------------
function makeSb() {
  const calls = [], settings = {};
  const sbImpl = async (path, options = {}) => {
    const [table, qs = ''] = path.split('?');
    const q = new URLSearchParams(qs);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    if (table === 'crm_settings' && method === 'GET') {
      const key = (q.get('key') || '').replace('eq.', '');
      return { ok: true, body: settings[key] ? [{ value: settings[key] }] : [] };
    }
    if (table === 'crm_settings' && method === 'POST') {
      settings[body.key] = body.value;
      return { ok: true, body: [] };
    }
    if (table === 'crm_users') return { ok: true, body: USERS };
    if (table === 'crm_calls' && method === 'GET') {
      if ((q.get('select') || '').includes('recording_filename')) {
        return { ok: true, body: [] };
      }
      const pid = (q.get('provider_call_id') || '').replace('eq.', '');
      return { ok: true, body: calls.filter(c => c.provider_call_id === pid) };
    }
    if (table === 'crm_calls' && method === 'POST') {
      if (calls.some(c => c.provider_call_id === body.provider_call_id)) {
        return { ok: true, body: [] }; // ignore-duplicates
      }
      const row = { id: calls.length + 1, ...body };
      calls.push(row);
      return { ok: true, body: [row] };
    }
    if (table === 'crm_calls' && method === 'PATCH') {
      const id = Number((q.get('id') || '').replace('eq.', ''));
      const row = calls.find(c => c.id === id);
      if (!row) return { ok: true, body: [] };
      // Honour the guarded-write conditions like PostgREST would.
      for (const k of ['updated_at', 'agent', 'status']) {
        const cond = q.get(k);
        if (cond && cond.startsWith('eq.') &&
            String(row[k] || '') !== cond.slice(3) &&
            !(k === 'status' && !row[k] && cond === 'eq.unknown')) {
          return { ok: true, body: [] };
        }
      }
      const locked = q.get('agent_locked');
      if (locked && String(!!row.agent_locked) !== locked.replace('eq.', '')) {
        return { ok: true, body: [] };
      }
      Object.assign(row, body);
      return { ok: true, body: [row] };
    }
    return { ok: false, body: { code: 'stub_unhandled' } };
  };
  return { sbImpl, calls, settings };
}
const resp = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => headers[k.toLowerCase()] || null },
  json: async () => body,
});
const hit = (src) => ({ _source: src });

// ---- Normalization ---------------------------------------------------------
let r = poll.normalizeSearchHit(hit({
  _id: 'call-1', direction: 'inbound', caller_number: '9812345678',
  customer_name: 'Test Customer', _dsp: { name: 'Interested' },
  comments: 'Asked for hoodie rates', filename: 'rec-call-1.mp3',
  duration: 125, call_status: 'Answered',
  start_time: '2027-01-02 15:00:00', end_time: '2027-01-02 15:02:05',
  _ld: [
    { extension: '11', name: 'Service', status: 'no answer', duration: 0 },
    { extension: '14', name: 'Mansi Mam', email: 'mansi.mam@example.com',
      status: 'answered', duration: 125 },
  ],
}));
ok(r.provider_call_id === 'call-1' && r.direction === 'incoming' &&
   r.customer_phone === '+919812345678' && r.status === 'answered' &&
   r.duration_seconds === 125 && r.agent_extension === '14' &&
   r.agent_name === 'Mansi Mam',
  'search hit normalized (answered leg wins over service leg)');
ok(r.disposition === 'Interested — Asked for hoodie rates' &&
   r.recording_filename === 'rec-call-1.mp3' && r.recording_url === '' &&
   r.event_type === 'api_poll',
  '_dsp + comments mapped, filename kept for link refresh');
ok(poll.normalizeSearchHit(hit({ caller_number: '9812345678' })) === null,
  'hit without provider call id skipped (no fake row)');
ok(poll.normalizeSearchHit(hit({ _id: 'x', direction: 'incoming',
  caller_number: '+91 98798 76460' })) === null,
  'own public business line leg skipped (internal, not a customer)');
r = poll.normalizeSearchHit(hit({
  uuid: 'call-2', call_type: 'outbound', callee_number: '9812345678',
  duration: '02:30', status: 'completed', extension: '12',
  start_time: 1799999999, recording: 'rec2.mp3',
}));
ok(r.direction === 'outgoing' && r.duration_seconds === 150 &&
   r.status === 'answered' && r.agent_extension === '12' &&
   r.recording_filename === 'rec2.mp3',
  'outgoing alias variant normalized (mm:ss, filename in recording)');
r = poll.normalizeSearchHit(hit({
  id: 'call-3', direction: 'incoming', from: '9812345678',
  _missed: 1, duration: 0, start_time: '2027-01-02T10:00:00+05:30',
}));
ok(r.status === 'missed' && r.customer_phone === '+919812345678',
  'missed flag variant normalized');

// ---- Fail closed without token ---------------------------------------------
poll._resetPollStateForTests();
let fetchCalls = [];
const noFetch = async () => { fetchCalls.push(1); return resp({}); };
let out = await poll.pollMyOperatorCalls(
  { token: '', fetchImpl: noFetch, sbImpl: makeSb().sbImpl, now: NOW });
ok(!out.ok && out.configured === false && out.skipped === 'not_configured' &&
   fetchCalls.length === 0,
  'no token: honest not_configured, provider never called');
ok(poll.myOperatorPollStatus({ token: '' }).configured === false,
  'status reports configured:false without token');

// ---- Successful poll: pagination, mapping, pool, recording ------------------
poll._resetPollStateForTests();
const db1 = makeSb();
const searchBodies = [];
const manyHits = Array.from({ length: 100 }, (_, i) => hit({
  _id: 'bulk-' + i, direction: 'incoming', caller_number: '9812345678',
  duration: 0, status: 'missed', start_time: NOW / 1000 - 3600,
}));
const fetch1 = async (url, options = {}) => {
  if (url.includes('/search')) {
    const body = JSON.parse(options.body);
    searchBodies.push(body);
    if (body.log_from === 0) {
      return resp({ status: 'success',
        data: { total: 103, hits: manyHits } });
    }
    return resp({ status: 'success', data: { total: 103, hits: [
      hit({ _id: 'handled-1', direction: 'incoming',
        caller_number: '9812345678', duration: 90, status: 'answered',
        filename: 'handled-1.mp3', start_time: NOW / 1000 - 1800,
        _ld: [{ extension: '14', status: 'answered', duration: 90 }] }),
      hit({ _id: 'pool-1', direction: 'incoming',
        caller_number: '9812345678', duration: 0, status: 'missed',
        start_time: NOW / 1000 - 900,
        _ld: [{ extension: '11', name: 'Print Well Service',
          status: 'no answer', duration: 0 }] }),
      hit({ _id: 'unknown-1', direction: 'incoming',
        caller_number: '9812345678', duration: 60, status: 'answered',
        start_time: NOW / 1000 - 600,
        _ld: [{ extension: '99', name: 'Unknown Person',
          status: 'answered', duration: 60 }] }),
    ] } });
  }
  if (url.includes('/recordings/link')) {
    return resp({ status: 'success',
      data: { url: 'https://recordings.example.com/handled-1.mp3?sig=x' } });
  }
  if (url.includes('/user')) {
    return resp({ status: 'success', data: [
      { uuid: 'u14', extension: '14', name: 'Mansi Mam',
        email: 'mansi.mam@example.com' },
      { uuid: 'u11', extension: '11', name: 'Print Well Service' },
    ] });
  }
  throw new Error('unexpected url');
};
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch1,
  sbImpl: db1.sbImpl, now: NOW, users: USERS, poolExtensions: '11',
  recordingFilenameColumn: true });
ok(out.ok && out.fetched === 103 && out.inserted === 103 &&
   out.pages === 2 && out.truncated === false,
  'poll paginates log_from/page_size=100 until total reached');
ok(searchBodies[0].token === TOKEN && searchBodies[0].page_size === 100 &&
   searchBodies[0].log_from === 0 && searchBodies[1].log_from === 100 &&
   searchBodies[0].to === NOW / 1000 &&
   searchBodies[0].from === NOW / 1000 - 7 * 24 * 3600,
  'first poll window is bounded to last 7 days, unix seconds');
ok(!('company_id' in searchBodies[0]),
  'company_id omitted unless configured');
const handled = db1.calls.find(c => c.provider_call_id === 'handled-1');
ok(handled.agent === 'Mansi' && handled.agent_locked === true &&
   handled.agent_name === 'Mansi Mam' &&
   handled.recording_filename === 'handled-1.mp3' &&
   handled.recording_url.startsWith('https://recordings.example.com/'),
  'directory fills name, extension maps+locks to CRM agent, recording link stored https');
const poolRow = db1.calls.find(c => c.provider_call_id === 'pool-1');
ok(poolRow.agent === '' && !poolRow.agent_name && !poolRow.agent_extension,
  'pool extension identity cleared -> Unassigned claimable pool');
const unknownRow = db1.calls.find(c => c.provider_call_id === 'unknown-1');
ok(unknownRow.agent === '' && unknownRow.agent_extension === '99',
  'unknown handler kept unmapped (never guessed, admin never assigned)');
const mansiMapping = mo.agentMappingFor(
  { uid: 2, name: 'Mansi', email: 'mansi@example.com' }, USERS);
ok(mo.callVisibleToAgent(poolRow, mansiMapping) === true &&
   mo.callVisibleToAgent(unknownRow, mansiMapping) === false &&
   mo.callVisibleToAgent(handled, mansiMapping) === true,
  'scope preserved: pool visible, unknown-handler hidden, own locked visible');
ok(!JSON.stringify(out).includes(TOKEN) &&
   !JSON.stringify(poll.myOperatorPollStatus({ token: TOKEN })).includes(TOKEN) &&
   !JSON.stringify(db1.settings).includes(TOKEN),
  'token never appears in result, status or persisted state');

// ---- Throttle (memory + persisted) ------------------------------------------
const before = searchBodies.length;
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch1,
  sbImpl: db1.sbImpl, now: NOW + 30000, users: USERS });
ok(out.skipped === 'throttled' && searchBodies.length === before,
  'second poll within 60s throttled, provider not called');
poll._resetPollStateForTests(); // simulate a fresh serverless instance
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch1,
  sbImpl: db1.sbImpl, now: NOW + 30000, users: USERS });
ok(out.skipped === 'throttled' && searchBodies.length === before,
  'persisted state throttles a fresh instance too');

// ---- Dedupe + no-downgrade merge ---------------------------------------------
poll._resetPollStateForTests();
const db2 = makeSb();
db2.calls.push({ id: 1, provider: 'myoperator', provider_call_id: 'keep-1',
  event_type: 'disposition', direction: 'incoming',
  customer_phone: '+919812345678', customer_name: 'Test', agent: 'Gagan',
  agent_name: 'Gagan', agent_email: '', agent_extension: '12',
  agent_locked: true, status: 'answered', disposition: 'Order placed',
  started_at: new Date(NOW - 3600000).toISOString(), ended_at: null,
  duration_seconds: 180, recording_url: '', routing_source: 'MyOperator',
  routing_order: [], department: 'General',
  updated_at: new Date(NOW - 3500000).toISOString() });
const fetch2 = async (url) => url.includes('/search')
  ? resp({ data: { total: 1, hits: [hit({
      _id: 'keep-1', direction: 'incoming', caller_number: '9812345678',
      duration: 0, status: 'missed', _dsp: 'Not interested',
      start_time: (NOW - 3600000) / 1000,
      _ld: [{ extension: '14', name: 'Mansi Mam', status: 'missed' }],
    })] } })
  : resp({ data: [] });
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch2,
  sbImpl: db2.sbImpl, now: NOW, users: USERS, recordingFilenameColumn: true });
const kept = db2.calls[0];
ok(out.ok && out.deduped === 1 && db2.calls.length === 1 &&
   kept.status === 'answered' && kept.agent === 'Gagan' &&
   kept.agent_locked === true && kept.disposition === 'Order placed' &&
   kept.duration_seconds === 180,
  'stale missed poll row never downgrades answered/locked/disposition');

// ---- Body error on HTTP 200 + backoff ----------------------------------------
poll._resetPollStateForTests();
const db3 = makeSb();
let errFetches = 0;
const fetchErr = async () => { errFetches += 1;
  return resp({ status: 'error', message: 'invalid token' }); };
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchErr,
  sbImpl: db3.sbImpl, now: NOW, users: USERS });
ok(!out.ok && out.error === 'provider_error' && errFetches === 1,
  'body-level error on HTTP 200 counts as failure');
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchErr,
  sbImpl: db3.sbImpl, now: NOW + 30000, users: USERS });
ok(out.skipped === 'backoff' && errFetches === 1,
  'failure backs off instead of hammering the provider');

// ---- 429 backoff --------------------------------------------------------------
poll._resetPollStateForTests();
out = await poll.pollMyOperatorCalls({ token: TOKEN, users: USERS,
  sbImpl: makeSb().sbImpl, now: NOW,
  fetchImpl: async () => resp({}, 429, { 'retry-after': '120' }) });
ok(!out.ok && out.error === 'rate_limited' &&
   Date.parse(out.next_poll_at) - NOW >= 5 * 60 * 1000,
  '429 backs off at least 5 minutes');

// ---- Window after success + cron backfill -------------------------------------
poll._resetPollStateForTests();
const db4 = makeSb();
const windows = [];
const fetchWin = async (url, options = {}) => {
  if (url.includes('/search')) {
    windows.push(JSON.parse(options.body));
    return resp({ data: { total: 0, hits: [] } });
  }
  return resp({ data: [] });
};
await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchWin,
  sbImpl: db4.sbImpl, now: NOW, users: USERS });
await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchWin,
  sbImpl: db4.sbImpl, now: NOW + 3 * 3600000, users: USERS, force: true });
ok(windows[1].from === (NOW - 10 * 60000) / 1000,
  'later poll overlaps last success by 10 minutes');
await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchWin,
  sbImpl: db4.sbImpl, now: NOW + 4 * 3600000, users: USERS,
  force: true, windowDays: 30 });
ok(windows[2].from === (NOW + 4 * 3600000) / 1000 - 30 * 24 * 3600,
  'cron backfill windowDays widens the window (bounded 31)');

// ---- Recording refresh ---------------------------------------------------------
const db5 = makeSb();
db5.calls.push({ id: 7, provider_call_id: 'rec-1',
  recording_filename: 'rec-1.mp3', recording_url: '' });
let rec = await poll.refreshRecordingLink(db5.calls[0], { token: TOKEN,
  sbImpl: db5.sbImpl,
  fetchImpl: async () => resp({ url: 'https://recordings.example.com/fresh.mp3' }) });
ok(rec.status === 200 && rec.json.url.includes('fresh.mp3') &&
   db5.calls[0].recording_url.includes('fresh.mp3'),
  'recording refresh returns and stores a fresh https link');
rec = await poll.refreshRecordingLink({ id: 8, recording_filename: '' },
  { token: TOKEN, sbImpl: db5.sbImpl, fetchImpl: async () => resp({}) });
ok(rec.status === 404, 'no stored filename: honest 404, nothing invented');
rec = await poll.refreshRecordingLink(db5.calls[0],
  { token: '', sbImpl: db5.sbImpl, fetchImpl: async () => resp({}) });
ok(rec.status === 503, 'no token: recording refresh fails closed 503');
rec = await poll.refreshRecordingLink(db5.calls[0], { token: TOKEN,
  sbImpl: db5.sbImpl,
  fetchImpl: async () => resp({ url: 'http://insecure.example.com/x.mp3' }) });
ok(rec.status === 502, 'non-https recording link rejected');

// ---- sql/010 column not run yet: field stripped, ingest still works -----------
poll._resetPollStateForTests();
const db6 = makeSb();
out = await poll.pollMyOperatorCalls({ token: TOKEN, users: USERS,
  sbImpl: db6.sbImpl, now: NOW, recordingFilenameColumn: false,
  fetchImpl: async (url) => url.includes('/search')
    ? resp({ data: { total: 1, hits: [hit({
        _id: 'nocol-1', direction: 'incoming',
        caller_number: '9812345678', duration: 30, status: 'answered',
        filename: 'nocol-1.mp3', start_time: NOW / 1000 - 600 })] } })
    : resp({ url: 'https://recordings.example.com/nocol-1.mp3' }) });
ok(out.ok && out.inserted === 1 &&
   !('recording_filename' in db6.calls[0]) &&
   db6.calls[0].recording_url.startsWith('https://'),
  'before sql/010 the filename field is stripped, call still records');

// ---- M2: uuid/call_id wins over search-document _id -------------------------
r = poll.normalizeSearchHit({ _id: 'search-doc-1', _source: {
  _id: 'search-doc-1', uuid: 'call-uuid-1', call_id: 'call-uuid-1',
  direction: 'incoming', caller_number: '9812345678', duration: 10,
  status: 'answered', start_time: NOW / 1000 - 600 } });
ok(r.provider_call_id === 'call-uuid-1',
  'M2 both-fields hit: uuid wins over search-document _id');
r = poll.normalizeSearchHit({ _id: 'search-doc-2', _source: {
  call_id: 'call-id-2', direction: 'incoming',
  caller_number: '9812345678', duration: 10, status: 'answered',
  start_time: NOW / 1000 - 600 } });
ok(r.provider_call_id === 'call-id-2',
  'M2 hit-level _id never beats _source call_id');
ok(mo.normalizeMyOperatorCall({ _id: 'doc', uuid: 'call-uuid-1',
    call_id: 'call-uuid-1', caller_number: '9812345678' })
    .provider_call_id === 'call-uuid-1',
  'M2 webhook normalizer uses the same id precedence (one dedupe key)');
r = poll.normalizeSearchHit({ _source: {
  callid: 'call-id-3', _id: 'search-doc-3',
  direction: 'incoming', caller_number: '9812345678', duration: 10,
  status: 'answered', start_time: NOW / 1000 - 600 } });
ok(r.provider_call_id === 'call-id-3' &&
   mo.normalizeMyOperatorCall({ callid: 'call-id-3', _id: 'search-doc-3',
     caller_number: '9812345678' }).provider_call_id === 'call-id-3',
  'M2-residual _source callid beats _source _id, same as webhook');
r = poll.normalizeSearchHit({ uuid: 'call-uuid-4', _source: {
  _id: 'search-doc-4',
  direction: 'incoming', caller_number: '9812345678', duration: 10,
  status: 'answered', start_time: NOW / 1000 - 600 } });
ok(r.provider_call_id === 'call-uuid-4',
  'M2-residual hit-level uuid beats _source _id (key-by-key)');

// ---- M1: force/backfill skips throttle only, never backoff -------------------
poll._resetPollStateForTests();
const dbM1 = makeSb();
let m1Fetches = 0;
const fetch429 = async () => { m1Fetches += 1;
  return resp({}, 429, { 'retry-after': '120' }); };
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch429,
  sbImpl: dbM1.sbImpl, now: NOW, users: USERS });
ok(!out.ok && out.error === 'rate_limited' && m1Fetches === 1,
  'M1 setup: 429 sets provider backoff');
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch429,
  sbImpl: dbM1.sbImpl, now: NOW + 30000, users: USERS,
  windowDays: 1, force: true, skipThrottle: true });
ok(out.skipped === 'backoff' && m1Fetches === 1,
  'M1 cron backfill force does NOT skip 429 backoff (memory)');
poll._resetPollStateForTests(); // fresh instance, persisted backoff only
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetch429,
  sbImpl: dbM1.sbImpl, now: NOW + 90000, users: USERS,
  windowDays: 30, force: true, skipThrottle: true });
ok(out.skipped === 'backoff' && m1Fetches === 1,
  'M1 cron backfill force does NOT skip persisted backoff');
poll._resetPollStateForTests();
const dbM1b = makeSb();
let m1bFetches = 0;
const fetchEmpty = async (url) => { if (url.includes('/search')) m1bFetches += 1;
  return resp({ data: { total: 0, hits: [] } }); };
await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchEmpty,
  sbImpl: dbM1b.sbImpl, now: NOW, users: USERS });
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchEmpty,
  sbImpl: dbM1b.sbImpl, now: NOW + 30000, users: USERS, skipThrottle: true });
ok(out.ok && !out.skipped && m1bFetches === 2,
  'M1 skipThrottle still skips the plain 60s throttle after success');

// ---- L1: attempt claimed in persisted state before provider fetch ------------
poll._resetPollStateForTests();
const dbL1 = makeSb();
let claimSeenDuringFetch = null;
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbL1.sbImpl,
  now: NOW, users: USERS,
  fetchImpl: async (url) => {
    if (url.includes('/search')) {
      claimSeenDuringFetch =
        dbL1.settings.myoperator_poll &&
        dbL1.settings.myoperator_poll.last_attempt_at;
    }
    return resp({ data: { total: 0, hits: [] } });
  } });
ok(out.ok && claimSeenDuringFetch === new Date(NOW).toISOString(),
  'L1 last_attempt_at persisted before fetch (cross-instance claim)');

// ---- M3: budgets bound probe/reminders/recording/ingest -----------------------
ok(poll.POLL_BUDGETS.probe.timeBudgetMs <= 6000 &&
   poll.POLL_BUDGETS.probe.maxRecordingFetches === 0 &&
   poll.POLL_BUDGETS.reminders.timeBudgetMs <= 8000 &&
   poll.POLL_BUDGETS.probe.maxIngests <= 200,
  'M3 probe/reminders budgets are hard time/ingest boxes, probe defers recordings');
poll._resetPollStateForTests();
const dbM3 = makeSb();
let m3RecordingFetches = 0;
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbM3.sbImpl,
  now: NOW, users: USERS, recordingFilenameColumn: true,
  ...poll.POLL_BUDGETS.probe,
  fetchImpl: async (url) => {
    if (url.includes('/recordings/link')) { m3RecordingFetches += 1;
      return resp({ url: 'https://recordings.example.com/x.mp3' }); }
    return resp({ data: { total: 1, hits: [hit({
      uuid: 'probe-1', direction: 'incoming', caller_number: '9812345678',
      duration: 30, status: 'answered', filename: 'probe-1.mp3',
      start_time: NOW / 1000 - 600 })] } });
  } });
ok(out.ok && out.inserted === 1 && m3RecordingFetches === 0 &&
   out.deferred_recordings === 1 &&
   dbM3.calls[0].recording_filename === 'probe-1.mp3' &&
   !dbM3.calls[0].recording_url,
  'M3 probe poll defers recording prefetch, filename stored for Play refresh');

poll._resetPollStateForTests();
const dbCap = makeSb();
const capHits = Array.from({ length: 5 }, (_, i) => hit({
  uuid: 'cap-' + i, direction: 'incoming', caller_number: '9812345678',
  duration: 0, status: 'missed', start_time: NOW / 1000 - 600 }));
const fetchCap = async () => resp({ data: { total: 5, hits: capHits } });
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchCap,
  sbImpl: dbCap.sbImpl, now: NOW, users: USERS, maxIngests: 2 });
ok(out.ok && out.partial === true && out.inserted === 2 &&
   out.deferred_ingests === 3 &&
   poll.myOperatorPollStatus({ token: TOKEN }).last_success_at === null,
  'M3+L2 ingest cap defers rest, partial, last-success not advanced');
out = await poll.pollMyOperatorCalls({ token: TOKEN, fetchImpl: fetchCap,
  sbImpl: dbCap.sbImpl, now: NOW + 120000, users: USERS,
  skipThrottle: true, maxIngests: 10 });
ok(out.ok && out.partial === false && out.inserted === 3 &&
   out.deduped === 2 &&
   poll.myOperatorPollStatus({ token: TOKEN }).last_success_at !== null,
  'L2 next poll re-covers window, completes, only then advances success');

poll._resetPollStateForTests();
const dbBudget = makeSb();
let budgetClock = 0, budgetSearches = 0;
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbBudget.sbImpl,
  now: NOW, users: USERS, timeBudgetMs: 1000,
  budgetNow: () => budgetClock,
  fetchImpl: async (url) => {
    if (url.includes('/search')) { budgetSearches += 1;
      budgetClock = 999999; // provider ate the whole budget
      return resp({ data: { total: 200, hits: manyHits } }); }
    return resp({ data: [] });
  } });
ok(budgetSearches === 1 && out.truncated === true && out.partial === true &&
   out.pages === 1 && out.deferred_ingests === 95,
  'M3 time budget stops further pages/ingests, reported truncated+deferred');

poll._resetPollStateForTests();
const dbConc = makeSb();
let concNow = 0, concMax = 0;
const concHits = Array.from({ length: 10 }, (_, i) => hit({
  uuid: 'conc-' + i, direction: 'incoming', caller_number: '9812345678',
  duration: 30, status: 'answered', filename: 'conc-' + i + '.mp3',
  start_time: NOW / 1000 - 600 }));
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbConc.sbImpl,
  now: NOW, users: USERS, recordingFilenameColumn: true,
  maxRecordingFetches: 10,
  fetchImpl: async (url) => {
    if (url.includes('/recordings/link')) {
      concNow += 1; concMax = Math.max(concMax, concNow);
      await new Promise(res2 => setTimeout(res2, 5));
      concNow -= 1;
      return resp({ url: 'https://recordings.example.com/c.mp3' });
    }
    return resp({ data: { total: 10, hits: concHits } });
  } });
ok(out.ok && out.recording_fetches === 10 && concMax > 1 && concMax <= 4,
  'M3 recording prefetches parallel but concurrency-limited (max 4)');

// ---- L2: truncated / partial-error polls do not advance success --------------
poll._resetPollStateForTests();
const dbTrunc = makeSb();
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbTrunc.sbImpl,
  now: NOW, users: USERS, maxPages: 1,
  fetchImpl: async () => resp({ data: { total: 150, hits: manyHits } }) });
ok(out.ok && out.truncated === true && out.partial === true &&
   poll.myOperatorPollStatus({ token: TOKEN }).last_success_at === null &&
   /partial/.test(poll.myOperatorPollStatus({ token: TOKEN }).last_error),
  'L2 truncated poll reported partial, last-success not advanced');

poll._resetPollStateForTests();
const dbPartial = makeSb();
const sbPartial = async (path, options = {}) => {
  if (path.startsWith('crm_calls') && options.method === 'POST' &&
      JSON.parse(options.body).provider_call_id === 'bad-1') {
    return { ok: false, body: { code: 'stub_fail' } };
  }
  return dbPartial.sbImpl(path, options);
};
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: sbPartial,
  now: NOW, users: USERS,
  fetchImpl: async () => resp({ data: { total: 2, hits: [
    hit({ uuid: 'good-1', direction: 'incoming',
      caller_number: '9812345678', duration: 0, status: 'missed',
      start_time: NOW / 1000 - 600 }),
    hit({ uuid: 'bad-1', direction: 'incoming',
      caller_number: '9812345678', duration: 0, status: 'missed',
      start_time: NOW / 1000 - 500 }),
  ] } }) });
ok(out.ok && out.partial === true && out.errors === 1 && out.inserted === 1 &&
   poll.myOperatorPollStatus({ token: TOKEN }).last_success_at === null,
  'L2 partial ingest errors do not advance last-success');

// ---- L3: plain-text recording link ---------------------------------------------
const dbL3 = makeSb();
dbL3.calls.push({ id: 9, provider_call_id: 'rec-text',
  recording_filename: 'rec-text.mp3', recording_url: '' });
rec = await poll.refreshRecordingLink(dbL3.calls[0], { token: TOKEN,
  sbImpl: dbL3.sbImpl,
  fetchImpl: async () => ({ ok: true, status: 200,
    headers: { get: () => null },
    text: async () => 'https://recordings.example.com/plain.mp3',
    json: async () => { throw new Error('not json'); } }) });
ok(rec.status === 200 && rec.json.url.includes('plain.mp3'),
  'L3 plain-text bare recording URL accepted');
rec = await poll.refreshRecordingLink(dbL3.calls[0], { token: TOKEN,
  sbImpl: dbL3.sbImpl,
  fetchImpl: async () => ({ ok: true, status: 200,
    headers: { get: () => null },
    text: async () => 'http://insecure.example.com/plain.mp3',
    json: async () => { throw new Error('not json'); } }) });
ok(rec.status === 502, 'L3 plain-text non-https link still rejected');

// ---- L4: sql/010 probe false re-probed after TTL --------------------------------
mo._resetRecordingFilenameColumnCacheForTests();
const dbL4 = makeSb();
let l4Probes = 0;
const sbL4 = async (path, options = {}) => {
  if (path.includes('select=recording_filename')) {
    l4Probes += 1;
    return l4Probes === 1 ? { ok: false, body: {} }
      : { ok: true, body: [] };
  }
  return dbL4.sbImpl(path, options);
};
const l4Row = (id) => mo.normalizeMyOperatorCall({ uuid: id,
  direction: 'incoming', caller_number: '9812345678', duration: 30,
  status: 'answered', filename: id + '.mp3' });
await mo.ingestNormalizedMyOperatorCall(l4Row('l4-1'),
  { sbImpl: sbL4, users: USERS, counts: {}, predictRouting: false,
    now: 1000000, recordingFilenameColumnTtlMs: 1000 });
ok(!('recording_filename' in dbL4.calls[0]) && l4Probes === 1,
  'L4 pre-sql/010 filename stripped (probe false cached)');
await mo.ingestNormalizedMyOperatorCall(l4Row('l4-2'),
  { sbImpl: sbL4, users: USERS, counts: {}, predictRouting: false,
    now: 1000500, recordingFilenameColumnTtlMs: 1000 });
ok(l4Probes === 1, 'L4 cached false honoured inside TTL (no probe spam)');
await mo.ingestNormalizedMyOperatorCall(l4Row('l4-3'),
  { sbImpl: sbL4, users: USERS, counts: {}, predictRouting: false,
    now: 1002000, recordingFilenameColumnTtlMs: 1000 });
ok(l4Probes === 2 &&
   dbL4.calls.find(c => c.provider_call_id === 'l4-3')
     .recording_filename === 'l4-3.mp3',
  'L4 cached false re-probed after TTL, filename persists post-sql/010');
mo._resetRecordingFilenameColumnCacheForTests();

// ---- L5: merge never clobbers a fresh recording link -----------------------------
const l5Existing = { provider_call_id: 'l5-1', status: 'answered',
  agent: 'Mansi', agent_locked: true, duration_seconds: 60,
  recording_filename: 'l5.mp3',
  recording_url: 'https://recordings.example.com/fresh.mp3?sig=new',
  routing_order: [] };
let l5 = mo.mergeCallUpdate(l5Existing, { ...l5Existing,
  recording_url: 'https://recordings.example.com/stale.mp3?sig=old' });
ok(l5.recording_url.includes('fresh.mp3'),
  'L5 stale incoming link does not clobber stored fresh link');
l5 = mo.mergeCallUpdate(l5Existing, { ...l5Existing,
  recording_filename: 'l5-new.mp3',
  recording_url: 'https://recordings.example.com/newfile.mp3' });
ok(l5.recording_url.includes('newfile.mp3') &&
   l5.recording_filename === 'l5-new.mp3',
  'L5 changed recording file replaces link + filename');
l5 = mo.mergeCallUpdate({ ...l5Existing, recording_url: '' },
  { ...l5Existing,
    recording_url: 'https://recordings.example.com/first.mp3' });
ok(l5.recording_url.includes('first.mp3'),
  'L5 incoming link stored when none exists yet');

// ---- Shape fix: string/JSON hits, _cr/_cl, call_uid/log_id, split skips -----
r = poll.normalizeSearchHit(JSON.stringify({ _source: {
  call_uid: 'uid-1', _cr: '9812345678', _cl: '01140000000',
  _dir: 'incoming', _dur: 45, _st: 'answered', _fn: 'uid-1.mp3',
  _ts: NOW / 1000 - 600, _ld: [{ _ext: '14', _an: 'Mansi Mam',
    status: 'answered', duration: 45 }] } }));
ok(r && r.provider_call_id === 'uid-1' && r.customer_phone === '+919812345678' &&
   r.direction === 'incoming' && r.duration_seconds === 45 &&
   r.recording_filename === 'uid-1.mp3' && r.agent_extension === '14',
  'JSON-string hit + _cr/_cl/call_uid/_fn aliases normalized');
r = poll.normalizeSearchHit({ _source: JSON.stringify({
  log_id: 'log-9', _cr: { number: '9812345678' }, direction: 'incoming',
  duration: 0, status: 'missed', start_time: NOW / 1000 - 300 }) });
ok(r && r.provider_call_id === 'log-9' &&
   r.customer_phone === '+919812345678' && r.status === 'missed',
  'JSON-string _source + log_id + wrapped {number} caller normalized');
r = poll.normalizeSearchHit({ data: { call: {
  call_uid: 'nested-1', _cl: '9812345678', direction: 'outgoing',
  duration: 20, status: 'answered', start_time: NOW / 1000 - 300 } } });
ok(r && r.provider_call_id === 'nested-1' && r.direction === 'outgoing' &&
   r.customer_phone === '+919812345678',
  'nested data/call hit unwrapped recursively');
ok(poll.normalizeSearchHitWithReason('not json').reason === 'bad_shape' &&
   poll.normalizeSearchHitWithReason(null).reason === 'bad_shape' &&
   poll.normalizeSearchHitWithReason(hit({ _cr: '9812345678' })).reason === 'no_id' &&
   poll.normalizeSearchHitWithReason(hit({ call_uid: 'own-1',
     _cr: '+91 98798 76460', direction: 'incoming' })).reason === 'own_line',
  'skip reasons split: bad_shape / no_id / own_line');
ok(mo.normalizeMyOperatorCall({ call_uid: 'uid-1', _cr: '9812345678' })
    .provider_call_id === 'uid-1' &&
   mo.normalizeMyOperatorCall({ log_id: 'log-9', _cr: '9812345678' })
    .provider_call_id === 'log-9',
  'webhook normalizer shares call_uid/log_id dedupe precedence');

poll._resetPollStateForTests();
const dbShape = makeSb();
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbShape.sbImpl,
  now: NOW, users: USERS, recordingFilenameColumn: true,
  fetchImpl: async (url) => url.includes('/search')
    ? resp({ data: { total: 4, hits: [
        hit({ call_uid: 'ok-1', _cr: '9812345678', direction: 'incoming',
          duration: 10, status: 'answered', start_time: NOW / 1000 - 600 }),
        hit({ _cr: '9812345678', direction: 'incoming' }),
        hit({ call_uid: 'own-2', _cr: '+91 98798 76460',
          direction: 'incoming' }),
        'garbage-hit',
      ] } })
    : resp({ data: [] }) });
ok(out.ok && out.inserted === 1 && out.skipped_no_id === 1 &&
   out.skipped_own_line === 1 && out.skipped_bad_shape === 1 &&
   out.skipped_total === 3,
  'poll result splits skipped counters (no_id/own_line/bad_shape)');

// Shape debug: field names/types only, no values anywhere.
let shapeBody = null;
const shape = await poll.debugMyOperatorSearchShape({ token: TOKEN, now: NOW,
  fetchImpl: async (url, options) => { shapeBody = JSON.parse(options.body);
    return resp({ status: 'success', data: { total: 32, hits: [
      { _id: 'secret-doc-id', _source: { call_uid: 'secret-call-id',
        _cr: '9812345678', customer_name: 'Private Person',
        _ld: [{ extension: '14', name: 'Agent Private' }],
        'bad key with value 9812345678': 'x' } },
    ] } }); } });
const shapeJson = JSON.stringify(shape);
ok(shape.ok && shape.total === 32 && shape.hits_on_page === 1 &&
   shape.outcomes.normalized === 1 && shapeBody.page_size === 100,
  'shape debug bounded page, outcome counted');
ok(!shapeJson.includes('9812345678') && !shapeJson.includes('Private') &&
   !shapeJson.includes('secret-call-id') && !shapeJson.includes(TOKEN) &&
   shapeJson.includes('call_uid') && shapeJson.includes('_cr') &&
   shapeJson.includes('<redacted-key>'),
  'shape debug returns names/types only, values/token never leak');
const shapeNoToken = await poll.debugMyOperatorSearchShape({ token: '',
  fetchImpl: async () => { throw new Error('must not fetch'); } });
ok(!shapeNoToken.ok && shapeNoToken.configured === false,
  'shape debug fails closed without token, provider not called');


// ---- Real search shape (2027-01-02 live debug field names) -----------------
// _source: allcaller_id,caller_number,caller_number_raw,start_time,end_time,
// duration,seconds,type,event,filename,fileurl,status,department_name,
// comments,log_details[{received_by,transfered_to,status,duration,action}],
// _an,_ri,_ji,_cri,_ivid. No canonical id -> composite fallback dedupe.
const realHit = (over = {}) => ({ _index: 'calls', _type: '_doc',
  user_id: 'provider-user-uuid', _score: 1, _source: {
    allcaller_id: 'ac-1', source: 'heyo', company_id: 'co-1',
    caller_number_raw: '09812345678', _cm: '', caller_number: '9812345678',
    country: 'IN', state: 'Delhi', synced_time: NOW / 1000,
    start_time: '2027-01-02 16:00:00', _ms: 0, seconds: 125,
    end_time: '2027-01-02 16:02:05', duration: 125, _drm: '',
    type: 1, event: 1, filename: 'real-rec-1.mp3',
    fileurl: 'https://recordings.example.com/real-rec-1.mp3?sig=a',
    _ns: '', status: 1, department_name: 'Hoodies', department_id: 7,
    additional_parameters: {}, comments: ['Asked hoodie rates'],
    log_details: [
      { _an: 'Print Well Service', _wr: '', _rst: '', _ds: '', _did: '11',
        received_by: '11', transfered_to: '', status: 'no answer',
        start_time: '2027-01-02 16:00:00', end_time: '2027-01-02 16:00:20',
        duration: 0, action: 'ring' },
      { _an: 'Mansi Mam', _wr: '', _rst: '', _ds: '', _did: '14',
        received_by: 'Mansi Mam', transfered_to: '', status: 'answered',
        start_time: '2027-01-02 16:00:20', end_time: '2027-01-02 16:02:05',
        duration: 125, action: 'answer' },
    ],
    _an: 'Mansi Mam', _us: '', _tc: '', _ri: 'ri-1', _ji: 'ji-1',
    _ivid: 'iv-1', _cri: 'cri-1', _rv: '', ...over } });
r = poll.normalizeSearchHit(realHit());
ok(r && r.provider_call_id.startsWith('fallback-') &&
   r.customer_phone === '+919812345678' && r.direction === 'incoming' &&
   r.status === 'answered' && r.duration_seconds === 125 &&
   r.agent_name === 'Mansi Mam' && r.agent_extension === '14' &&
   r.recording_filename === 'real-rec-1.mp3' &&
   r.recording_url.includes('real-rec-1.mp3') &&
   r.disposition.includes('Asked hoodie rates'),
  'real search shape normalized (composite id, log_details, fileurl)');
ok(poll.normalizeSearchHit(realHit()).provider_call_id ===
   r.provider_call_id &&
   poll.normalizeSearchHit(realHit({ start_time: '2027-01-02 17:00:00' }))
     .provider_call_id !== r.provider_call_id,
  'composite id stable on re-sync, distinct per call time');
ok(mo.normalizeMyOperatorCall({ caller_number: '9812345678', type: 1,
    start_time: '2027-01-02 16:00:00', duration: 125,
    filename: 'real-rec-1.mp3',
    log_details: [{ received_by: 'Mansi Mam', _did: '14',
      status: 'answered', duration: 125 }] }).provider_call_id ===
   r.provider_call_id,
  'webhook fallback id matches polling composite (one dedupe row)');
r = poll.normalizeSearchHit(realHit({ duration: 0, seconds: 0, status: 2,
  filename: '', fileurl: '', _an: '', comments: '',
  start_time: '2027-01-02 16:10:00',
  log_details: [{ received_by: '11', _did: '11', status: 'no answer',
    duration: 0, action: 'ring' }] }));
ok(r && r.status === 'missed' && r.agent_extension === '11' &&
   r.agent_name === '',
  'real missed shape: numeric status, pool extension, no fake agent name');
ok(poll.normalizeSearchHitWithReason(realHit({ caller_number: '',
    caller_number_raw: '', start_time: '' })).reason === 'no_id',
  'real shape without customer/start still honest no_id');
// Architect High regression: ring 30s, explicit duration/seconds 0,
// leg missed -> missed + duration 0 (never ring time as talk time).
r = poll.normalizeSearchHit(realHit({ duration: 0, seconds: 0, status: 2,
  filename: '', fileurl: '', _an: '', comments: '',
  start_time: '2027-01-02 10:00:00', end_time: '2027-01-02 10:00:30',
  log_details: [{ received_by: '14', _did: '14', status: 'missed',
    start_time: '2027-01-02 10:00:00', end_time: '2027-01-02 10:00:30',
    duration: 0, action: 'ring' }] }));
ok(r && r.status === 'missed' && r.duration_seconds === 0,
  'ring-30s explicit-zero missed, duration stays 0');
// Pool/claimable path for that missed shape on ext 11.
r = poll.normalizeSearchHit(realHit({ duration: 0, seconds: 0, status: 2,
  filename: '', fileurl: '', _an: '', comments: '',
  start_time: '2027-01-02 10:05:00', end_time: '2027-01-02 10:05:30',
  log_details: [{ received_by: '11', _did: '11', status: 'missed',
    duration: 0, action: 'ring' }] }));
ok(r && r.status === 'missed' && r.duration_seconds === 0 &&
   r.agent_extension === '11' && !r.agent_locked,
  'ring-30s missed on pool ext stays claimable (unlocked)');
// Absent duration still derives from start/end (answered inference kept).
r = poll.normalizeSearchHit(realHit({ duration: '', seconds: '',
  status: 'answered', start_time: '2027-01-02 10:10:00',
  end_time: '2027-01-02 10:11:00', log_details: [] }));
ok(r && r.duration_seconds === 60 && r.status === 'answered',
  'absent duration still derives end-start');

// Full poll twice with real shape: insert then dedupe, scope + recording.
poll._resetPollStateForTests();
const dbReal = makeSb();
const realFetch = async (url) => url.includes('/search')
  ? resp({ status: 'success', data: { total: 3, hits: [
      realHit(),
      realHit({ caller_number: '9812345679', duration: 0, seconds: 0,
        status: 2, filename: '', fileurl: '', _an: '', comments: '',
        start_time: '2027-01-02 16:10:00',
        log_details: [{ received_by: '11', _did: '11',
          status: 'no answer', duration: 0 }] }),
      realHit({ caller_number: '9812345680', _an: 'Srikant Pw',
        start_time: '2027-01-02 16:20:00', filename: 'real-rec-3.mp3',
        fileurl: '',
        log_details: [{ received_by: 'Srikant Pw', _did: '13',
          status: 'answered', duration: 60 }] }),
    ] } })
  : url.includes('/recordings/link')
    ? resp({ status: 'success',
        data: { url: 'https://recordings.example.com/fresh.mp3?sig=b' } })
    : resp({ status: 'success', data: [] });
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbReal.sbImpl,
  now: NOW, users: USERS, poolExtensions: '11',
  recordingFilenameColumn: true, fetchImpl: realFetch });
ok(out.ok && out.inserted === 3 && out.skipped_no_id === 0 &&
   dbReal.calls.length === 3,
  'real-shape poll inserts all 3 (was 0/32 live)');
poll._resetPollStateForTests();
out = await poll.pollMyOperatorCalls({ token: TOKEN, sbImpl: dbReal.sbImpl,
  now: NOW + 120000, users: USERS, poolExtensions: '11',
  recordingFilenameColumn: true, fetchImpl: realFetch });
ok(out.ok && out.inserted === 0 && out.deduped === 3 &&
   dbReal.calls.length === 3,
  'real-shape re-sync dedupes, no duplicate rows');
const mansiCall = dbReal.calls.find(c => c.agent === 'Mansi');
const poolCall = dbReal.calls.find(c => c.status === 'missed');
const srikantCall = dbReal.calls.find(c => c.agent_extension === '13');
ok(mansiCall && mansiCall.agent_locked === true &&
   poolCall && !poolCall.agent && !poolCall.agent_name &&
   srikantCall && !srikantCall.agent,
  'mapping: Mansi locked, ext11 pool cleared, ext13 unmapped admin-only');
const scopeFor = (name, ext) => mo.scopeCallsForSession(dbReal.calls,
  { role: 'Agent', name }, { name, extension: ext, emails: [], names: [name] });
ok(scopeFor('Mansi', '14').some(c => c.id === mansiCall.id) &&
   !scopeFor('Gagan', '12').some(c => c.id === mansiCall.id) &&
   scopeFor('Gagan', '12').some(c => c.id === poolCall.id) &&
   !scopeFor('Mansi', '14').some(c => c.id === srikantCall.id) &&
   mo.scopeCallsForSession(dbReal.calls, { role: 'Admin', name: 'Tarun' })
     .length === 3,
  'scope: locked owner only, pool claimable, unknown admin-only');
const refresh = await poll.refreshRecordingLink(
  { id: mansiCall.id, recording_filename: mansiCall.recording_filename },
  { token: TOKEN, sbImpl: dbReal.sbImpl, fetchImpl: realFetch });
ok(refresh.status === 200 && refresh.json.url.includes('fresh.mp3'),
  'recording refresh-on-demand returns fresh temporary link');

// ---- Truth fix (2027-01-02 live vs MyOperator: 19 in/12 out,
// 12 connected/19 missed, ext11 most, ext10 admin, ext14 none;
// CRM showed all incoming/answered/ext0, recording opened no player)
r = poll.normalizeSearchHit(realHit({ type: 1, event: 2,
  start_time: '2027-01-02 15:00:00' }));
ok(r && r.direction === 'outgoing',
  'event=2 outgoing beats constant type=1 (was all incoming)');
r = poll.normalizeSearchHit(realHit({ type: 1, event: 1, status: 2,
  duration: 30, seconds: 0, filename: '', fileurl: '', _an: '',
  start_time: '2027-01-02 15:10:00', end_time: '2027-01-02 15:10:30',
  log_details: [{ _an: '', _did: 0, received_by: '11',
    transfered_to: '', status: 'no answer', duration: 30,
    action: 'ring' }] }));
ok(r && r.status === 'missed' && r.duration_seconds === 0 &&
   r.agent_extension === '11',
  'missed: seconds=0 talk beats ring duration=30, _did=0 does not shadow ext11');
r = poll.normalizeSearchHit(realHit({ status: 1, duration: 95,
  seconds: 80, _an: '', start_time: '2027-01-02 15:20:00',
  log_details: [{ _an: '', _did: 0, received_by: '10',
    status: 'answered', duration: 95 }] }));
ok(r && r.status === 'answered' && r.duration_seconds === 80 &&
   r.agent_extension === '10',
  'connected admin ext10, talk seconds used not total duration');
const corrected = mo.mergeCallUpdate(
  { provider_call_id: 'x', direction: 'incoming', status: 'answered',
    duration_seconds: 30, agent_extension: '0', agent_name: '',
    agent: '', agent_locked: false, event_type: 'api_poll' },
  { provider_call_id: 'x', direction: 'outgoing', status: 'missed',
    duration_seconds: 0, agent_extension: '11', agent_name: '',
    agent: '', agent_locked: false, event_type: 'api_poll' });
ok(corrected.direction === 'outgoing' && corrected.status === 'missed' &&
   corrected.duration_seconds === 0 &&
   corrected.agent_extension === '11',
  'api_poll re-sync corrects wrong answered/incoming/ext0 row');
const aggShape = await poll.debugMyOperatorSearchShape({ token: TOKEN,
  now: NOW, fetchImpl: async () => resp({ status: 'success',
    data: { total: 2, hits: [
      realHit({ type: 1, event: 2, status: 1 }),
      realHit({ type: 1, event: 1, status: 2, duration: 30,
        seconds: 0, filename: '', fileurl: '', _an: 'Private Name',
        start_time: '2027-01-02 15:30:00',
        log_details: [{ _an: 'Private Name', _did: 0,
          received_by: '11', status: 'no answer', duration: 30 }] }),
    ] } }) });
const agg = aggShape.aggregates || {};
ok(agg.event && agg.event['2'] === 1 && agg.event['1'] === 1 &&
   agg.status['2'] === 1 && agg.seconds_zero === 1 &&
   agg.filename_present === 1 &&
   agg.normalized_direction.outgoing === 1 &&
   agg.normalized_status.missed === 1 &&
   agg.leg_did['number:0'] === 1 &&
   agg.leg_received_by['string:11'] >= 1,
  'debug aggregates: event/status/seconds/filename/leg counts');
ok(!JSON.stringify(aggShape).includes('Private Name') &&
   !JSON.stringify(aggShape).includes('9812345678') &&
   !JSON.stringify(aggShape).includes('real-rec-1'),
  'debug aggregates leak no name/phone/filename');


// ---- Authoritative numeric status + received_by array + _us -------------
r = poll.normalizeSearchHit(realHit({ status: 1, duration: 30, seconds: 0,
  start_time: '2027-01-02 14:00:00',
  log_details: [{ received_by: ['11', '12'], _did: 0, status: 'missed',
    duration: 0 }] }));
ok(r && r.status === 'answered' && r.recording_filename === 'real-rec-1.mp3',
  'status=1 authoritative answered despite seconds=0/leg missed');
r = poll.normalizeSearchHit(realHit({ status: 2, duration: 125, seconds: 125,
  start_time: '2027-01-02 14:10:00',
  log_details: [{ received_by: [{ extension: '12', name: 'Gagan' }],
    status: 'answered', duration: 125 }] }));
ok(r && r.status === 'missed' && r.duration_seconds === 0 &&
   r.recording_filename === '' && r.recording_url === '' &&
   r.agent_extension === '12',
  'status=2 authoritative missed, recording stripped, array ext mapped');
r = poll.normalizeSearchHit(realHit({ status: 1, _an: '',
  _us: [{ extension: '14', name: 'Mansi Mam', email: 'mansi@example.com' }],
  start_time: '2027-01-02 14:20:00',
  log_details: [{ received_by: ['Mansi Mam'], _did: 0,
    status: 'answered', duration: 60 }] }));
ok(r && r.agent_extension === '14' && r.agent_name === 'Mansi Mam' &&
   r.agent_email === 'mansi@example.com',
  'ext/name/email mapped from top _us array');
r = poll.normalizeSearchHit(realHit({ status: 1, _an: '', _us: '12',
  start_time: '2027-01-02 14:25:00', log_details: [] }));
ok(r && r.agent_extension === '12', 'ext mapped from scalar _us');
const wh = mo.normalizeMyOperatorCall({ caller_number: '9812345678',
  event: 1, status: 2, seconds: 90, duration: 90,
  start_time: '2027-01-02 14:30:00', filename: 'no.mp3',
  fileurl: 'https://recordings.example.com/no.mp3',
  _us: [{ extension: '11', name: 'Print Well Service' }],
  log_details: [{ received_by: ['11', '12'], status: 'answered',
    duration: 90 }] });
ok(wh && wh.status === 'missed' && wh.duration_seconds === 0 &&
   wh.recording_filename === '' && wh.recording_url === '' &&
   wh.agent_extension === '11',
  'webhook: status=2 missed, recording stripped, array/_us ext');
const deepShape = await poll.debugMyOperatorSearchShape({ token: TOKEN,
  now: NOW, fetchImpl: async () => resp({ status: 'success',
    data: { total: 1, hits: [realHit({ _an: 'Private Name',
      _us: [{ extension: '14', name: 'Private Name' }],
      log_details: [{ received_by: [{ extension: '14',
        name: 'Private Name' }], _us: [{ ext: '14' }],
        status: 'answered', duration: 60 }] })] } }) });
const deepJson = JSON.stringify(deepShape);
ok(deepJson.includes('leg_received_by_keys') &&
   deepJson.includes('extension:number') === false &&
   deepJson.includes('extension:string') &&
   deepJson.includes('top_us_keys') && deepJson.includes('leg_us_keys') &&
   deepJson.includes('"received_by"') && deepJson.includes('"item"'),
  'debug deeper: received_by/_us item keys+types only');
ok(!deepJson.includes('Private Name') && !deepJson.includes('9812345678') &&
   !deepJson.includes('real-rec-1'),
  'debug deeper leaks no name/phone/filename');

// ---- Static guards --------------------------------------------------------------
const apiFiles = readdirSync(new URL('../api/', import.meta.url))
  .filter(f => f.endsWith('.js') && !f.startsWith('_'));
ok(apiFiles.length === 12, 'exactly 12 Vercel API functions (polling is underscore)');
const vercel = JSON.parse(readFileSync(
  new URL('../vercel.json', import.meta.url), 'utf8'));
ok(vercel.rewrites.some(rw => rw.source === '/api/myoperator-sync' &&
   rw.destination === '/api/reminders?sync=myoperator'),
  'cron sync rewrite reuses reminders dispatch');
const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
ok(!index.includes('developers.myoperator.co') &&
   index.includes('MYOPERATOR_API_TOKEN') &&
   index.includes('syncCallsUI') && index.includes('playRecordingUI') &&
   index.includes('<audio controls') && index.includes('Loading recording') &&
   index.includes('recordingErrorUI') &&
   !index.includes("window.open(j.url"),
  'UI shows env name + sync/recording actions, provider API stays server-side');
ok(!/[ऀ-ॿ]/.test(index), 'index.html stays English-only (no Devanagari)');
const personal = ['98917', '73857'].join('');
const sharedPattern = new RegExp('696' + '[0-9]{7}');
ok(!index.includes(personal) && !sharedPattern.test(index),
  'personal/shared numbers absent from UI');
const remindersSrc = readFileSync(
  new URL('../api/reminders.js', import.meta.url), 'utf8');
const dbSrc = readFileSync(new URL('../api/db.js', import.meta.url), 'utf8');
ok(remindersSrc.includes("req.query.debug === 'shape'") &&
   remindersSrc.indexOf('secretMatches(token') <
     remindersSrc.indexOf("req.query.debug === 'shape'"),
  'shape debug route sits behind cron-secret check');
ok(remindersSrc.includes('skipThrottle: true') &&
   !remindersSrc.includes('force: true'),
  'M1 reminders backfill uses skipThrottle, never force');
ok(remindersSrc.indexOf('Kiara self-heal') <
     remindersSrc.indexOf('POLL_BUDGETS.reminders') &&
   dbSrc.includes('POLL_BUDGETS.probe') &&
   dbSrc.includes('POLL_BUDGETS.manual'),
  'M3 Kiara self-heal runs before reminders poll; probe/manual time-boxed');

console.log('\nAll ' + n + ' MyOperator polling tests passed.');
