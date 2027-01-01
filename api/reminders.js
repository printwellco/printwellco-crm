import crypto from 'node:crypto';
import { whatsappEnv, kiaraEnabled, handoffResumeMs } from './_lib.js';
function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}
import shopifySyncHandler from './_shopify-sync.js';
import abandonedCartHandler, { runCartTick } from './_abandoned-cart.js';
export default async function handler(req, res) {
  // /api/shopify-sync rewrites here (see vercel.json): Hobby function cap.
  if (req.query && req.query.sync === 'shopify') return shopifySyncHandler(req, res);
  // /api/abandoned-cart rewrites here (see vercel.json): Hobby function cap.
  if (req.query && req.query.cart === '1') return abandonedCartHandler(req, res);
  // Fail closed: without CRON_SECRET set in Vercel env, send nothing (503) rather than run unauthenticated.
  // Vercel Cron (vercel.json) sends Authorization: Bearer <CRON_SECRET> automatically,
  // but the Hobby plan allows cron only once/day (daily safety net in vercel.json).
  // The real 2-minute cadence must come from an external scheduler calling this
  // endpoint with Authorization: Bearer <CRON_SECRET> or x-cron-secret header.
  if (!process.env.CRON_SECRET || process.env.CRON_SECRET.length < 16) return res.status(503).json({error:'CRON_SECRET not configured'});
  const bearer = String(req.headers.authorization || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  if (!secretMatches(token, process.env.CRON_SECRET) && !secretMatches(req.headers['x-cron-secret'], process.env.CRON_SECRET)) return res.status(401).json({error:'unauthorized'});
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
  const now = Date.now(); let sent = 0, escalated = 0;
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
  async function sendWhatsApp(phone, body) {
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
    const agent = users.find(u => u.name === f.agent) || users.find(u => u.role === 'Admin');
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
        '\nTime: ' + fuTimeIST(f.time) + '\nOpen CRM: https://printwellco-crm.vercel.app')) {
        sent++; markers.push('[reminded:' + new Date().toISOString() + ']');
      }
    }
    // Admin escalation: missed by more than 10 minutes, repeats every ~2 min
    // until done. Skipped when the agent already is the admin (no double send).
    if (now - t > ESCALATE_AFTER_MS && admin && (!agent || admin.id !== agent.id)) {
      const e = (f.note || '').match(/\[escalated:([^\]]+)\]/);
      if (!(e && now - new Date(e[1]).getTime() < REPEAT_MS)) {
        const phone = phoneOf(admin);
        if (phone && await sendWhatsApp(phone,
          'Admin Alert: ' + (f.agent || 'Agent') + ' missed follow-up with ' + f.name +
          ' (' + Math.abs(mins) + ' min overdue)\n' + cleanNote(f.note) +
          '\nOpen CRM: https://printwellco-crm.vercel.app')) {
          escalated++; markers.push('[escalated:' + new Date().toISOString() + ']');
        }
      }
    }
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
  try { cart = await runCartTick(); } catch { cart = { skipped_reason: 'error' }; }

  // Kiara self-heal on the same scheduler tick (no new Vercel function —
  // Hobby cap is full; external scheduler calls this every ~2 min, Vercel
  // cron daily is only the safety net):
  //  1) Auto-resume 'Needs Human' chats idle past the resume window, so a
  //     handoff nobody picked up never leaves Kiara off for that customer.
  //  2) Token validity probe: an expired token (Graph 190) is logged every
  //     tick instead of failing silently until a customer complains.
  // Best-effort: self-heal failure never breaks reminders.
  let kiara = { enabled: kiaraEnabled(), resumed: 0, token_valid: null };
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
  return res.status(200).json({ sent, escalated, cart, kiara });
}
