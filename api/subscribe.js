// Admin-only: subscribe the WhatsApp messaging accounts to this app's webhook.
// The token comes from the PAGE_ACCESS_TOKEN env var only.
// NOTE: the previous version of this file contained a hard-coded token literal
// in a public GitHub repo. That token must be treated as exposed and rotated
// in Meta before this version is deployed.
import { readSession, rateLimited, tooMany, audit, whatsappAccountIds,
  whatsappSubscribeToken } from './_lib.js';
import { COEXISTENCE_FIELDS, coexistenceConfig, coexistenceExchange,
  coexistenceVerify } from './_coexistence.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const session = readSession(req);
  if (!session || session.role !== 'Admin' || session.preview) return res.status(403).json({ error: 'Admin access required.' });
  // Permanent system-user token preferred (WHATSAPP_SYSTEM_TOKEN /
  // META_SYSTEM_USER_TOKEN), Page token only as fallback. The token
  // value is never returned in the response.
  // Kiara coexistence (Embedded Signup) actions share this route — the
  // 12-function cap is full, so no new api file. Admin-only (checked
  // above), fail-closed inside _coexistence.js, token never returned.
  // Dispatched BEFORE the subscribe-token gate: config needs no token
  // and exchange uses the short-lived signup token, so a missing/rotated
  // system token must not block Step 1/2 (verify fail-closes itself).
  const action = String((req.body && req.body.action) || '');
  if (action.startsWith('coexistence_')) {
    if (rateLimited(req, 'coexistence:' + session.uid, 30, 60 * 60 * 1000)) return tooMany(res);
    const r = action === 'coexistence_config' ? coexistenceConfig()
      : action === 'coexistence_exchange' ? await coexistenceExchange(req.body)
      : action === 'coexistence_verify' ? await coexistenceVerify()
      : { status: 400, json: { ok: false, error: 'Unknown coexistence action.' } };
    await audit(req, session, action, null, null,
      { ok: !!(r.json && r.json.ok),
        waba_last4: (r.json && r.json.waba_last4) || null });
    return res.status(r.status).json(r.json);
  }
  const token = whatsappSubscribeToken();
  if (!token) return res.status(503).json({ error: 'WhatsApp subscribe token is not configured on the server (set WHATSAPP_SYSTEM_TOKEN).' });
  if (rateLimited(req, 'subscribe:' + session.uid, 5, 60 * 60 * 1000)) return tooMany(res);
  const ids = whatsappAccountIds();
  if (!ids.length) return res.status(503).json({ error: 'WHATSAPP_ACCOUNT_IDS is not configured on the server.' });
  // Kiara coexistence needs ALL FIVE fields on the WABA subscription:
  // 'messages' (customer inbound), 'smb_message_echoes' (agent replies
  // typed in the shared inbox app, for CRM recording + Mark Done),
  // 'smb_app_state_sync' (contacts), 'history' (past chats) and
  // 'account_update' (disconnect/offboard notices). The old call sent no
  // subscribed_fields, so whatever Meta defaulted to was assumed — a
  // missing 'messages' field looks exactly like "Kiara is off" while the
  // webhook itself is healthy. Body {check:true} reads the current
  // subscription instead of changing it.
  const checkOnly = !!(req.body && req.body.check);
  const out = {};
  for (const id of ids) {
    try {
      const r = checkOnly
        ? await fetch('https://graph.facebook.com/v21.0/' + id + '/subscribed_apps', {
            headers: { Authorization: 'Bearer ' + token },
          })
        : await fetch('https://graph.facebook.com/v21.0/' + id + '/subscribed_apps', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'subscribed_fields=' + encodeURIComponent(COEXISTENCE_FIELDS.join(',')),
          });
      const body = await r.json().catch(() => ({}));
      let subs = Array.isArray(body.data) ? body.data : [];
      // A subscribe POST response usually carries no field list, so
      // read the subscription back and report missing fields in BOTH
      // modes (never a false "nothing missing").
      if (!checkOnly && r.ok && !subs.length) {
        const chk = await fetch('https://graph.facebook.com/v21.0/' + id + '/subscribed_apps', {
          headers: { Authorization: 'Bearer ' + token },
        });
        const chkBody = await chk.json().catch(() => ({}));
        if (Array.isArray(chkBody.data)) subs = chkBody.data;
      }
      const fields = [...new Set(subs.flatMap(x =>
        x.subscribed_fields || []))];
      out[id] = { status: r.status, ok: r.ok,
        subscribed_fields: fields,
        missing_fields: COEXISTENCE_FIELDS.filter(f => !fields.includes(f)),
        error: body.error ? (body.error.message || 'Meta error') : undefined };
    } catch (e) { out[id] = { error: 'request failed' }; }
  }
  await audit(req, session, checkOnly ? 'check_whatsapp_subscription' : 'subscribe_whatsapp', null, null, { accounts: ids.length });
  return res.status(200).json(out);
}
