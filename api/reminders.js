import crypto from 'node:crypto';
import { whatsappEnv, kiaraEnabled, handoffResumeMs, isQuietHoursIST } from './_lib.js';
function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}
import shopifySyncHandler from './_shopify-sync.js';
import abandonedCartHandler, { runCartTick } from './_abandoned-cart.js';
import { pollMyOperatorCalls, POLL_BUDGETS,
  debugMyOperatorSearchShape } from './_myoperator-poll.js';
// nowMs is injectable for tests only (epoch ms, or a clock function
// for mid-tick 21:00 IST crossing tests); Vercel calls
// handler(req, res) and the live clock is used (re-read at every
// send, so a tick that starts at 20:59 IST still stops sending once
// 21:00 IST arrives). It is never read from the request, so a caller
// cannot spoof daytime to bypass quiet hours.
export default async function handler(req, res, nowMs) {
  const clock = typeof nowMs === 'function' ? nowMs
    : Number.isFinite(nowMs) ? () => nowMs : () => Date.now();
  // /api/shopify-sync rewrites here (see vercel.json): Hobby function cap.
  if (req.query && req.query.sync === 'shopify') return shopifySyncHandler(req, res);
  // /api/abandoned-cart rewrites here (see vercel.json): Hobby function cap.
  if (req.query && req.query.cart === '1') return abandonedCartHandler(req, res, nowMs);
  // Fail closed: without CRON_SECRET set in Vercel env, send nothing (503) rather than run unauthenticated.
  // Vercel Cron (vercel.json) sends Authorization: Bearer <CRON_SECRET> automatically,
  // but the Hobby plan allows cron only once/day (daily safety net in vercel.json).
  // The real 2-minute cadence must come from an external scheduler calling this
  // endpoint with Authorization: Bearer <CRON_SECRET> or x-cron-secret header.
  if (!process.env.CRON_SECRET || process.env.CRON_SECRET.length < 16) return res.status(503).json({error:'CRON_SECRET not configured'});
  const bearer = String(req.headers.authorization || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  if (!secretMatches(token, process.env.CRON_SECRET) && !secretMatches(req.headers['x-cron-secret'], process.env.CRON_SECRET)) return res.status(401).json({error:'unauthorized'});
  // /api/myoperator-sync rewrites here (see vercel.json): authenticated
  // cron trigger for MyOperator Calling API polling (no new Vercel
  // function). Call-history sync only — nothing is sent to any
  // customer — so it runs before the quiet-hours return and does not
  // need WhatsApp env. Throttled/backed-off inside the poller; the
  // optional days=1..31 backfill is cron-secret-only (never browser)
  // and skips ONLY the 60s throttle — provider/429 backoff is always
  // respected (M1). Time-boxed like every poll trigger (M3).
  if (req.query && req.query.sync === 'myoperator') {
    // Shape debug: cron-secret only (checked above), field names +
    // types only, no values/customer data, nothing ingested.
    if (req.query.debug === 'shape') {
      const shape = await debugMyOperatorSearchShape();
      return res.status(shape.configured === false ? 503 : 200)
        .json({ myoperator_shape: shape });
    }
    const days = Math.min(31, Math.max(0,
      Math.floor(Number(req.query.days) || 0)));
    const polled = await pollMyOperatorCalls(days
      ? { ...POLL_BUDGETS.cron, windowDays: days, skipThrottle: true,
          timeBudgetMs: 25000, maxIngests: 2000 }
      : { ...POLL_BUDGETS.cron });
    return res.status(polled.configured === false ? 503 : 200)
      .json({ myoperator: polled });
  }
  // Quiet hours 21:00-09:00 IST (Tarun, 2027-01-02): send NOTHING
  // proactive at night — no agent reminder, no admin escalation, no
  // abandoned-cart tick, no Kiara self-heal write. Return before any
  // database read/write so [reminded:]/[escalated:] markers and all
  // internal CRM data stay untouched; the same follow-ups are picked
  // up again by the first tick at/after 09:00 IST.
  if (isQuietHoursIST(clock())) return res.status(200).json({ quiet_hours: true, sent: 0, escalated: 0,
    deferred: 'Pending follow-up reminders, admin escalations and abandoned-cart actions stay queued in the CRM and resume at 09:00 IST. Nothing is sent to any customer at night.' });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({error:'database not configured'});
  const wa = whatsappEnv(); // WHATSAPP_PHONE_NUMBER_ID/PHONE_NUMBER_ID + WHATSAPP_TOKEN
  if (!wa.phoneNumberId || !wa.token) return res.status(503).json({error:'WhatsApp sending not configured'});
  const base = process.env.SUPABASE_URL.replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const H = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  // PostgREST returns an error OBJECT (not an array) on failure — e.g. a bad
  // key, a missing column, or RLS. Never iterate it blindly: that crashed
  // this endpoint with FUNCTION_INVOCATION_FAILED on 2 Jan 2027 and no
  // reminder was sent. Surface the PostgREST code so the cause is visible
  // in the response/logs without leaking any secret or row data.
  async function sbList(path) {
    let r;
    try { r = await fetch(base + '/rest/v1/' + path, { headers: H }); }
    catch { return { error: 'database unreachable' }; }
    let body = null;
    try { body = await r.json(); } catch { body = null; }
    if (!r.ok || !Array.isArray(body)) {
      const code = body && typeof body === 'object' ? String(body.code || r.status) : String(r.status);
      console.error('reminders: database query failed', path.split('?')[0], 'status', r.status, 'code', code);
      return { error: 'database query failed', code };
    }
    return { rows: body };
  }
  const usersRes = await sbList('crm_users?select=*');
  if (usersRes.error) return res.status(502).json(usersRes);
  const fusRes = await sbList('crm_followups?select=*&done=eq.false');
  if (fusRes.error) return res.status(502).json(fusRes);
  const users = usersRes.rows, fus = fusRes.rows;
  // Follow-up agent follows the lead (2 Jan): a stored name left over
  // from before a reassignment (incl. the admin, Tarun) must not decide
  // who gets reminded. Resolve each follow-up's agent from its linked
  // eligible lead (Meta/admin/system, newest first) when that lead sits
  // with a current Agent; persist the sync so the tab heals too.
  // Best-effort: a failed leads read keeps the stored name.
  const agentNames = new Set(users.filter(u => u.role === 'Agent')
    .map(u => String(u.name || '').trim()).filter(Boolean));
  const leadAgentByIdentity = new Map();
  const leadsRes = await sbList('crm_leads?select=phone,agent,created_by,source,source_lead_id' +
    '&order=id.desc&limit=2000');
  const identityOf = (v) => {
    const raw = String(v || '').trim();
    if (/^(fb|ig):/.test(raw)) return raw;
    const ch = raw.match(/\((fb:[A-Za-z0-9._-]+|ig:[A-Za-z0-9._-]+)\)/);
    if (ch) return ch[1];
    const d = raw.replace(/\D/g, '').slice(-10);
    return d.length === 10 ? 'ph:' + d : '';
  };
  if (!leadsRes.error) {
    for (const l of leadsRes.rows) {
      const eligible = ['meta', 'admin', 'system'].includes(l.created_by) ||
        (l.source === 'Meta' && String(l.source_lead_id || '').trim());
      const a = String(l.agent || '').trim();
      const idn = identityOf(l.phone);
      // Newest eligible lead decides: a current Agent, or '' when that
      // lead is Unassigned/admin-held (reviewer fix — a stale stored
      // agent must not be reminded for an unassigned lead).
      if (eligible && idn && !leadAgentByIdentity.has(idn))
        leadAgentByIdentity.set(idn, agentNames.has(a) ? a : '');
    }
  }
  const now = clock(); let sent = 0, escalated = 0;
  const REMIND_BEFORE_MS = 5 * 60 * 1000;   // first reminder 5 minutes before
  const ESCALATE_AFTER_MS = 10 * 60 * 1000; // missed by 10 minutes -> admin too
  const REPEAT_MS = 110000;                 // repeat roughly every 2 minutes until done
  const phoneOf = u => (u && u.phone ? '91' + String(u.phone).replace(/\D/g, '').slice(-10) : null);
  // Follow-up times are stored as UTC ISO. Legacy naive values (no offset) are
  // IST wall time (Asia/Kolkata, UTC+05:30) — this server runs in UTC, so a
  // naive value must never be parsed as UTC or reminders fire 5.5 hours late.
  const parseFuTime = v => {
    let t = String(v || '');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(t)) t += (t.length === 16 ? ':00' : '') + '+05:30';
    const ms = Date.parse(t); return isNaN(ms) ? 0 : ms;
  };
  const fuTimeIST = v => { const ms = parseFuTime(v);
    return ms ? new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' IST' : ''; };
  const cleanNote = n => (n || '').replace(/ \[(reminded|escalated):[^\]]*\]/g, '');
  // Internal reminders ONLY: recipients come from crm_users
  // (agent/admin), never from the follow-up's customer phone. The
  // guard below refuses if a recipient ever equals the customer.
  async function sendWhatsApp(phone, body, customerPhone) {
    const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    if (customerPhone && digits(phone) === digits(customerPhone)) return false;
    // Last-line guard, re-read on the live clock: even if this tick
    // started before 21:00 IST, no reminder/escalation leaves during
    // quiet hours. Returning false means no marker is written either.
    if (isQuietHoursIST(clock())) return false;
    try {
      const r = await fetch('https://graph.facebook.com/v21.0/' + wa.phoneNumberId + '/messages', {
        method: 'POST', headers: { Authorization: 'Bearer ' + wa.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body } })
      });
      return r.ok;
    } catch { return false; }
  }
  for (const f of fus) {
    const t = parseFuTime(f.time);
    if (!t || t - now > REMIND_BEFORE_MS || now - t > 7 * 24 * 3600 * 1000) continue;
    const linkedAgent = leadAgentByIdentity.get(identityOf(f.phone) || identityOf(f.name));
    if (linkedAgent !== undefined && String(f.agent || '').trim() !== linkedAgent) {
      f.agent = linkedAgent;
      try {
        await fetch(base + '/rest/v1/crm_followups?id=eq.' + encodeURIComponent(f.id),
          { method: 'PATCH', headers: H,
            body: JSON.stringify({ agent: linkedAgent }) });
      } catch { /* reminder below still goes to the right agent */ }
    }
    // Agent reminder ONLY to a current Agent. An admin-held, removed or
    // unassigned follow-up sends no agent reminder (never to Tarun as
    // if he were the agent); the missed escalation below still alerts
    // the admin in his admin role.
    const agent = users.find(u => u.role === 'Agent' &&
      String(u.name || '').trim() === String(f.agent || '').trim()) || null;
    const admin = users.find(u => u.role === 'Admin');
    const mins = Math.round((t - now) / 60000);
    const when = mins > 0 ? 'in ' + mins + ' min' : mins === 0 ? 'now' : Math.abs(mins) + ' min overdue';
    const markers = [];
    // Agent reminder: 5 min before, then repeats every ~2 min until Mark Done.
    const m = (f.note || '').match(/\[reminded:([^\]]+)\]/);
    if (!(m && now - new Date(m[1]).getTime() < REPEAT_MS)) {
      const phone = phoneOf(agent);
      if (phone && await sendWhatsApp(phone,
        'Follow-up Reminder (' + when + '): ' + f.name + '\n' + cleanNote(f.note) +
        '\nTime: ' + fuTimeIST(f.time) + '\nOpen CRM: https://printwellco-crm.vercel.app', f.phone)) {
        sent++; markers.push('[reminded:' + new Date(clock()).toISOString() + ']');
      }
    }
    // Admin escalation: missed by more than 10 minutes, repeats every ~2 min
    // until done. Skipped when the agent already is the admin (no double send).
    if (now - t > ESCALATE_AFTER_MS && admin && (!agent || admin.id !== agent.id)) {
      const e = (f.note || '').match(/\[escalated:([^\]]+)\]/);
      if (!(e && now - new Date(e[1]).getTime() < REPEAT_MS)) {
        const phone = phoneOf(admin);
        if (phone && await sendWhatsApp(phone,
          'Admin Alert: ' + (agent ? agent.name : 'Unassigned') + ' missed follow-up with ' + f.name +
          ' (' + Math.abs(mins) + ' min overdue)\n' + cleanNote(f.note) +
          '\nOpen CRM: https://printwellco-crm.vercel.app', f.phone)) {
          escalated++; markers.push('[escalated:' + new Date(clock()).toISOString() + ']');
        }
      }
    }
    // Marker bookkeeping for a send Meta already accepted before
    // 21:00 IST completes even if the tick crossed into quiet hours
    // during that send, so the 09:00 resume does not duplicate it.
    // A withheld send adds no marker (sendWhatsApp returned false).
    if (markers.length) {
      try {
        const pr = await fetch(base + '/rest/v1/crm_followups?id=eq.' + encodeURIComponent(f.id), { method: 'PATCH', headers: H,
          body: JSON.stringify({ note: cleanNote(f.note) + ' ' + markers.join(' ') }) });
        if (!pr.ok) console.error('reminders: marker write failed', 'status', pr.status);
      } catch { console.error('reminders: marker write failed', 'network'); }
    }
  }
  // Abandoned-cart due actions (+30 Kiara / +35 assignment) ride the same
  // scheduler cadence, best-effort: cart failure (e.g. sql/006 not run yet,
  // feature disabled) never breaks reminders. Tick every minute for 30/35.
  let cart = null;
  try { cart = await runCartTick(clock); } catch { cart = { skipped_reason: 'error' }; }
  // Kiara self-heal on the same scheduler tick (no new Vercel function —
  // Hobby cap is full; external scheduler calls this every ~2 min, Vercel
  // cron daily is only the safety net):
  //  1) Auto-resume 'Needs Human' chats idle past the resume window, so a
  //     handoff nobody picked up never leaves Kiara off for that customer.
  //  2) Token validity probe: an expired token (Graph 190) is logged every
  //     tick instead of failing silently until a customer complains.
  // Best-effort: self-heal failure never breaks reminders.
  let kiara = { enabled: kiaraEnabled(), resumed: 0, token_valid: null };
  // A tick that crossed into quiet hours mid-run stops here too: the
  // cart tick above already refused, and no self-heal write happens
  // at night. Sends already made before 21:00 IST stand as counted.
  if (isQuietHoursIST(clock()))
    return res.status(200).json({ quiet_hours: true, sent, escalated, cart, kiara,
      myoperator: { ok: true, skipped: 'quiet_hours' } });
  try {
    const cutoff = new Date(now - handoffResumeMs()).toISOString();
    const stale = await sbList('crm_chats?select=id&status=eq.Needs%20Human&updated_at=lt.' +
      encodeURIComponent(cutoff) + '&limit=100');
    if (stale.rows && stale.rows.length) {
      const pr = await fetch(base + '/rest/v1/crm_chats?status=eq.Needs%20Human&updated_at=lt.' +
        encodeURIComponent(cutoff), { method: 'PATCH', headers: H,
        body: JSON.stringify({ status: 'Open' }) });
      if (pr.ok) kiara.resumed = stale.rows.length;
      else console.error('kiara self-heal: resume patch failed', 'status', pr.status);
    }
    const tr = await fetch('https://graph.facebook.com/v21.0/' + wa.phoneNumberId +
      '?fields=quality_rating', { headers: { Authorization: 'Bearer ' + wa.token } });
    kiara.token_valid = tr.ok;
    if (!tr.ok) {
      const d = await tr.json().catch(() => null);
      kiara.token_error = String((d && d.error && d.error.code) || ('http_' + tr.status));
      console.error('kiara self-heal: WhatsApp token invalid, graph error', kiara.token_error);
    }
  } catch { kiara.error = 'self-heal failed'; }
  // MyOperator call-history polling rides the same tick AFTER Kiara
  // self-heal (M3: a slow provider must never delay Kiara), throttled
  // to once/60s with backoff and hard time-boxed inside the poller;
  // no token = honest configured:false, never a fake sync.
  // Best-effort like the cart. (Night ticks return at quiet hours
  // above; the dedicated /api/myoperator-sync endpoint and the
  // signed-in probe still sync history at night.)
  let myoperator = null;
  try { myoperator = await pollMyOperatorCalls({ ...POLL_BUDGETS.reminders }); }
  catch { myoperator = { ok: false, error: 'poll_error' }; }
  return res.status(200).json({ quiet_hours: false, sent, escalated, cart, kiara, myoperator });
}
