import { readSession, whatsappEnv, sb, dbConfig, kiaraEnabled, handoffResumeMs } from './_lib.js';

// GET /api/health -> public liveness only.
// GET /api/health?whatsapp=1 -> signed-in WhatsApp/Kiara status. This is
// the "Kiara kyun band hai" diagnostic: configured booleans, whether the
// token is actually accepted by Meta right now (a configured-but-expired
// token was indistinguishable from ON before), when Kiara last received /
// sent a message, and how many chats are parked in 'Needs Human'.
// No phone number (official, shared/test or personal), no phone-number id
// and no token value is ever returned. Existing route only — the Hobby
// plan's 12-function cap is already full, so no new api/*.js file.
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(r => setTimeout(() => r(null), ms))]);
}
export default async function handler(req, res) {
  const q = req.query || {};
  if (q.whatsapp === '1' || q.whatsapp === 'true') {
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: 'Not signed in.' });
    const wa = whatsappEnv();
    const configured = {
      token: !!wa.token,
      phone_number_id: !!wa.phoneNumberId,
      verify_token: !!wa.verifyToken,
      app_secret: !!wa.appSecret,
    };
    // The webhook rejects every event without an app secret, so it is part
    // of "integrated" — previously health said integrated while the
    // webhook was 503-ing every message.
    const integrated = configured.token && configured.phone_number_id &&
      configured.verify_token && configured.app_secret;

    // Live token check: read the phone-number node (quality/verified name
    // only — never the display number). Graph 190 = expired/invalid token,
    // the classic "Kiara worked yesterday, off today" (Meta test tokens
    // expire in ~24h; a permanent system-user token is required).
    let tokenValid = null, tokenError = null, qualityRating = null;
    if (configured.token && configured.phone_number_id) {
      try {
        const r = await withTimeout(fetch(
          'https://graph.facebook.com/v21.0/' + wa.phoneNumberId +
          '?fields=quality_rating,verified_name',
          { headers: { Authorization: 'Bearer ' + wa.token } }), 5000);
        if (r) {
          const d = await r.json().catch(() => null);
          if (r.ok && d && !d.error) { tokenValid = true; qualityRating = d.quality_rating || null; }
          else { tokenValid = false; tokenError = String((d && d.error && d.error.code) || ('http_' + r.status)); }
        }
      } catch { tokenValid = null; tokenError = 'network'; }
    }

    // Last activity + parked handoffs (best-effort; DB down != Kiara down).
    let lastInboundAt = null, lastKiaraReplyAt = null, needsHumanChats = null;
    if (dbConfig()) {
      try {
        const [inb, out, nh] = await Promise.all([
          withTimeout(sb('crm_messages?select=created_at&sender=eq.customer&order=created_at.desc&limit=1'), 3000),
          withTimeout(sb('crm_messages?select=created_at&sender=in.(kiara,priya)&order=created_at.desc&limit=1'), 3000),
          withTimeout(sb('crm_chats?select=id&status=eq.Needs%20Human&limit=200'), 3000),
        ]);
        if (inb && Array.isArray(inb.body) && inb.body[0]) lastInboundAt = inb.body[0].created_at || null;
        if (out && Array.isArray(out.body) && out.body[0]) lastKiaraReplyAt = out.body[0].created_at || null;
        if (nh && Array.isArray(nh.body)) needsHumanChats = nh.body.length;
      } catch { /* diagnostics only */ }
    }

    const on = kiaraEnabled();
    return res.status(200).json({
      ok: true, whatsapp: {
        integrated,
        configured,
        kiara: on ? 'on' : 'off-kill-switch',
        kiara_24h: on && integrated && tokenValid === true,
        priya_24h: on && integrated && tokenValid === true, // legacy key
        priya: on ? 'on' : 'off-kill-switch', // legacy key
        token_valid: tokenValid,
        token_error: tokenError,
        quality_rating: qualityRating,
        handoff_auto_resume_hours: handoffResumeMs() / 3600000,
        needs_human_chats: needsHumanChats,
        last_customer_message_at: lastInboundAt,
        last_kiara_reply_at: lastKiaraReplyAt,
        last_priya_reply_at: lastKiaraReplyAt, // legacy key
        inbox: integrated ? 'shared-inbox-connected' : 'shared-inbox-not-configured',
        official_number: 'untouched-not-displayed',
        shared_number: 'not-displayed',
        note: !on
          ? 'Kiara kill switch KIARA_ENABLED is off on the server.'
          : tokenValid === false
            ? 'WhatsApp token is expired/invalid (Graph error ' + tokenError + '). Generate a permanent system-user token and update Vercel env.'
            : integrated
              ? 'Kiara is ON 24x7 on the shared/test inbox. Handoffs auto-resume after inactivity.'
              : 'WhatsApp is not fully configured on the server yet (see configured flags).',
      },
    });
  }
  return res.status(200).json({ ok: true, service: 'printwellco-crm', time: new Date().toISOString() });
}
