import { readSession, whatsappEnv, whatsappAccountIds,
  whatsappSubscribeToken, sb, dbConfig, kiaraEnabled,
  handoffResumeMs } from './_lib.js';
import { COEXISTENCE_FIELDS, coexistenceEnvPresence,
  coexistenceMissingEnv } from './_coexistence.js';

// GET /api/health -> public liveness only.
// GET /api/health?whatsapp=1 -> signed-in WhatsApp/Kiara status. This is
// the "Kiara kyun band hai" diagnostic: configured booleans, whether the
// token is actually accepted by Meta right now (a configured-but-expired
// token was indistinguishable from ON before), when Kiara last received /
// sent a message, and how many chats are parked in 'Needs Human'.
// Admin sessions additionally get the exact Meta-side diagnosis (2 Jan:
// a website 'Hi' never reached the inbox while the webhook route itself
// was alive): which number the server sends from (last 4 only), whether
// the WABA subscription carries messages + smb_message_echoes, and
// whether the app webhook subscription points at this CRM with the
// messages field — so one Meta-dashboard sitting can fix it. No full
// phone number (official, shared/test or personal), no token/secret
// value is ever returned. Existing route only — the Hobby plan's
// 12-function cap is already full, so no new api/*.js file.
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(r => setTimeout(() => r(null), ms))]);
}
async function graphJson(url, token) {
  try {
    const r = await withTimeout(fetch(url,
      { headers: { Authorization: 'Bearer ' + token } }), 5000);
    if (!r) return null;
    const d = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, body: d };
  } catch { return null; }
}
export default async function handler(req, res) {
  const q = req.query || {};
  if (q.whatsapp === '1' || q.whatsapp === 'true') {
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: 'Not signed in.' });
    const isAdmin = session.role === 'Admin' && !session.preview;
    const wa = whatsappEnv();
    const wabaIds = whatsappAccountIds();
    const configured = {
      token: !!wa.token,
      phone_number_id: !!wa.phoneNumberId,
      verify_token: !!wa.verifyToken,
      app_secret: !!wa.appSecret,
      whatsapp_account_ids: wabaIds.length,
      subscribe_token: !!whatsappSubscribeToken(),
      meta_app_id: !!process.env.META_APP_ID,
      meta_embedded_signup_config_id:
        !!process.env.META_EMBEDDED_SIGNUP_CONFIG_ID,
    };
    // The webhook rejects every event without an app secret, so it is part
    // of "integrated" — previously health said integrated while the
    // webhook was 503-ing every message.
    const integrated = configured.token && configured.phone_number_id &&
      configured.verify_token && configured.app_secret;

    // Live token check: read the phone-number node. Graph 190 =
    // expired/invalid token, the classic "Kiara worked yesterday, off
    // today" (Meta test tokens expire in ~24h; a permanent system-user
    // token is required). Display number is reduced to last-4 for the
    // admin diagnosis (which number does the server actually send
    // from — shared inbox vs test number) and never returned in full.
    let tokenValid = null, tokenError = null, qualityRating = null;
    let displayLast4 = null, verifiedName = null;
    if (configured.token && configured.phone_number_id) {
      const r = await graphJson('https://graph.facebook.com/v21.0/' +
        wa.phoneNumberId +
        '?fields=quality_rating,verified_name,display_phone_number',
        wa.token);
      if (r) {
        const d = r.body;
        if (r.ok && d && !d.error) {
          tokenValid = true;
          qualityRating = d.quality_rating || null;
          verifiedName = d.verified_name || null;
          const digits = String(d.display_phone_number || '').replace(/\D/g, '');
          displayLast4 = digits.length >= 4 ? digits.slice(-4) : null;
        } else {
          tokenValid = false;
          tokenError = String((d && d.error && d.error.code) || ('http_' + r.status));
        }
      }
    }

    // Admin-only Meta-side subscription diagnosis. Two independent
    // subscriptions must BOTH exist or inbound silently never arrives:
    //  1) WABA -> app subscription with fields messages +
    //     smb_message_echoes (GET /{waba-id}/subscribed_apps), and
    //  2) app webhook subscription object=whatsapp_business_account
    //     with the messages field and callback = this CRM /webhook
    //     (GET /{app-id}/subscriptions with the app access token).
    // subscription_ok is tri-state: false only when Meta conclusively
    // reports a missing piece; null when it cannot be checked.
    let subscription = null, appWebhook = null;
    const diagnosis = [];
    if (isAdmin) {
      if (!configured.token) diagnosis.push('WHATSAPP_TOKEN is missing in Vercel env.');
      if (!configured.phone_number_id) diagnosis.push('WHATSAPP_PHONE_NUMBER_ID is missing in Vercel env.');
      if (!configured.verify_token) diagnosis.push('WHATSAPP_VERIFY_TOKEN is missing in Vercel env — Meta callback verification will fail.');
      if (!configured.app_secret) diagnosis.push('WHATSAPP_APP_SECRET/META_APP_SECRET is missing in Vercel env — the webhook rejects every event (503).');
      if (tokenValid === false) diagnosis.push('WhatsApp token is expired/invalid (Graph error ' + tokenError + '). Generate a permanent system-user token in Meta Business Settings and update WHATSAPP_TOKEN in Vercel, then redeploy.');
      if (displayLast4) diagnosis.push('Server sends Kiara replies from the WhatsApp number ending ' + displayLast4 + ' — this must be the same number the website WhatsApp button opens (shared inbox). If the button opens a different number, inbound goes to that number\'s account, not this one.');
      const subToken = whatsappSubscribeToken();
      if (!wabaIds.length) {
        subscription = { ok: false, fields: [], missing_fields: [...COEXISTENCE_FIELDS],
          error: 'WHATSAPP_ACCOUNT_IDS not configured' };
        diagnosis.push('WHATSAPP_ACCOUNT_IDS is missing in Vercel env — set it to the WhatsApp Business Account (messaging account) id that owns the shared inbox number, then use Settings > Connect WhatsApp Webhooks (POST /api/subscribe).');
      } else if (subToken) {
        const perAccount = {};
        const allFields = new Set();
        let conclusive = true;
        for (const id of wabaIds) {
          const r = await graphJson('https://graph.facebook.com/v21.0/' +
            id + '/subscribed_apps', subToken);
          if (!r || !r.ok || !Array.isArray(r.body && r.body.data)) {
            conclusive = false;
            perAccount[id] = { ok: false,
              error: String((r && r.body && r.body.error && r.body.error.code) ||
                (r ? 'http_' + r.status : 'network')) };
            continue;
          }
          const fields = [...new Set(r.body.data.flatMap(x =>
            x.subscribed_fields || []))];
          fields.forEach(f => allFields.add(f));
          perAccount[id] = { ok: true, subscribed_fields: fields,
            apps: r.body.data.map(x => String(x.id || '')).filter(Boolean) };
        }
        // Every configured account must carry both fields; a union
        // across accounts would mask the sending account missing one.
        const missing = [...new Set(wabaIds.flatMap(id => {
          const a = perAccount[id];
          const have = new Set((a && a.subscribed_fields) || []);
          return COEXISTENCE_FIELDS.filter(f => !have.has(f));
        }))];
        subscription = { ok: conclusive ? missing.length === 0 : null,
          fields: [...allFields], missing_fields: missing,
          accounts: perAccount };
        if (conclusive && missing.length) {
          diagnosis.push('WABA subscription is missing webhook field(s): ' +
            missing.join(', ') + '. POST /api/subscribe (admin, Settings) subscribes all coexistence fields; without messages, customer messages never reach the CRM.');
        } else if (!conclusive) {
          diagnosis.push('WABA subscription could not be read from Meta (token permission or wrong WHATSAPP_ACCOUNT_IDS). Verify the messaging account id and that the system-user token has whatsapp_business_management.');
        }
      } else {
        subscription = { ok: null, fields: [], missing_fields: [],
          error: 'no subscribe token configured' };
        diagnosis.push('No WhatsApp subscribe token configured (WHATSAPP_SYSTEM_TOKEN) — subscription cannot be checked or repaired from the CRM.');
      }
      const appId = process.env.META_APP_ID || '';
      const appSecret = process.env.META_APP_SECRET || wa.appSecret || '';
      if (appId && appSecret) {
        const r = await graphJson('https://graph.facebook.com/v21.0/' +
          appId + '/subscriptions', appId + '|' + appSecret);
        if (r && r.ok && Array.isArray(r.body && r.body.data)) {
          const waSub = r.body.data.find(x =>
            x.object === 'whatsapp_business_account') || null;
          const fields = waSub && Array.isArray(waSub.fields)
            ? waSub.fields.map(f => String((f && f.name) || f)) : [];
          const callback = waSub ? String(waSub.callback_url || '') : '';
          let callbackPath = '', callbackHost = '';
          try { const u = new URL(callback);
            callbackPath = u.pathname; callbackHost = u.hostname;
          } catch { /* keep '' */ }
          appWebhook = { present: !!waSub, active: !!(waSub && waSub.active),
            fields, callback_path: callbackPath || null,
            callback_is_crm_webhook: callbackHost === 'printwellco-crm.vercel.app' &&
              /\/webhook$/.test(callbackPath),
            messages_field: fields.includes('messages') };
          if (!waSub) diagnosis.push('Meta app has no whatsapp_business_account webhook subscription. In the app dashboard (WhatsApp > Configuration) set callback URL https://printwellco-crm.vercel.app/webhook with the WHATSAPP_VERIFY_TOKEN value, then subscribe the messages field.');
          else {
            if (!appWebhook.active) diagnosis.push('Meta app WhatsApp webhook subscription exists but is inactive — re-verify the callback in the app dashboard (WhatsApp > Configuration).');
            if (!appWebhook.messages_field) diagnosis.push('Meta app WhatsApp webhook is not subscribed to the messages field — subscribe it in the app dashboard (WhatsApp > Configuration > Webhook fields).');
            if (callback && !appWebhook.callback_is_crm_webhook) diagnosis.push('Meta app WhatsApp callback URL is not https://printwellco-crm.vercel.app/webhook (path ' + (callbackPath || '(unparseable)') + ') — inbound is being sent elsewhere. Set callback to https://printwellco-crm.vercel.app/webhook.');
          }
        } else {
          appWebhook = { present: null,
            error: String((r && r.body && r.body.error && r.body.error.code) ||
              (r ? 'http_' + r.status : 'network')) };
          diagnosis.push('App webhook subscription could not be read (META_APP_ID/app secret mismatch?). Confirm META_APP_ID is the WhatsApp app and the secret matches that app — a wrong app secret also makes the webhook reject every event with 401.');
        }
      }
      if (!configured.meta_embedded_signup_config_id) diagnosis.push('META_EMBEDDED_SIGNUP_CONFIG_ID is not set in Vercel env — the Connect Shared WhatsApp (coexistence QR) flow cannot start. Create the Embedded Signup configuration in the Meta app dashboard (Facebook Login for Business > Configurations) and set its id in Vercel. Do NOT use the standard add-phone-number flow for the shared number.');
      if (!(appId && appSecret)) {
        diagnosis.push('META_APP_ID is not set in Vercel env — app webhook callback/fields cannot be verified from the CRM. Set META_APP_ID to the WhatsApp app id.');
      }
    }
    const subscriptionOk = subscription ? subscription.ok : null;
    const appWebhookOk = appWebhook
      ? (appWebhook.present === null ? null
        : !!(appWebhook.present && appWebhook.active &&
            appWebhook.messages_field &&
            (!appWebhook.callback_path || appWebhook.callback_is_crm_webhook)))
      : null;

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
    if (isAdmin && integrated && tokenValid === true &&
        subscriptionOk !== false && appWebhookOk !== false &&
        !lastInboundAt) {
      diagnosis.push('Server config looks complete but no customer message has ever been recorded — send one test message to the shared inbox number and re-check; if last_customer_message_at stays empty, Meta is not delivering to the callback (check app dashboard webhook delivery logs / recent errors).');
    }

    const on = kiaraEnabled();
    const kiara24h = on && integrated && tokenValid === true &&
      subscriptionOk !== false && appWebhookOk !== false;
    return res.status(200).json({
      ok: true, whatsapp: {
        integrated,
        configured,
        kiara: on ? 'on' : 'off-kill-switch',
        kiara_24h: kiara24h,
        priya_24h: kiara24h, // legacy key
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
        // Admin-only exact diagnosis (agents never receive these).
        ...(isAdmin ? {
          coexistence_env: coexistenceEnvPresence(),
          coexistence_missing_env: coexistenceMissingEnv(),
          display_last4: displayLast4,
          verified_name: verifiedName,
          phone_number_id_last4: wa.phoneNumberId
            ? String(wa.phoneNumberId).slice(-4) : null,
          subscription,
          app_webhook: appWebhook,
          diagnosis,
        } : {}),
        note: !on
          ? 'Kiara kill switch KIARA_ENABLED is off on the server.'
          : tokenValid === false
            ? 'WhatsApp token is expired/invalid (Graph error ' + tokenError + '). Generate a permanent system-user token and update Vercel env.'
            : subscriptionOk === false || appWebhookOk === false
              ? 'Kiara code is ON but Meta is not delivering customer messages to the CRM — see diagnosis.'
              : integrated
                ? 'Kiara is ON 24x7 on the shared/test inbox. Handoffs auto-resume after inactivity.'
                : 'WhatsApp is not fully configured on the server yet (see configured flags).',
      },
    });
  }
  return res.status(200).json({ ok: true, service: 'printwellco-crm', time: new Date().toISOString() });
}
