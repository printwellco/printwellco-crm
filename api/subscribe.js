// Admin-only: subscribe the WhatsApp messaging accounts to this app's webhook.
// The token comes from the PAGE_ACCESS_TOKEN env var only.
// NOTE: the previous version of this file contained a hard-coded token literal
// in a public GitHub repo. That token must be treated as exposed and rotated
// in Meta before this version is deployed.
import { readSession, rateLimited, tooMany, audit } from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const session = readSession(req);
  if (!session || session.role !== 'Admin' || session.preview) return res.status(403).json({ error: 'Admin access required.' });
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!token) return res.status(503).json({ error: 'PAGE_ACCESS_TOKEN is not configured on the server.' });
  if (rateLimited(req, 'subscribe:' + session.uid, 5, 60 * 60 * 1000)) return tooMany(res);
  const ids = String(process.env.WHATSAPP_ACCOUNT_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!ids.length) return res.status(503).json({ error: 'WHATSAPP_ACCOUNT_IDS is not configured on the server.' });
  // Kiara needs BOTH fields on the WABA subscription: 'messages' (customer
  // inbound) and 'smb_message_echoes' (agent replies typed in the shared
  // inbox, for CRM recording + Mark Done). The old call sent no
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
            body: 'subscribed_fields=' + encodeURIComponent('messages,smb_message_echoes'),
          });
      out[id] = { status: r.status, body: await r.json() };
    } catch (e) { out[id] = { error: 'request failed' }; }
  }
  await audit(req, session, checkOnly ? 'check_whatsapp_subscription' : 'subscribe_whatsapp', null, null, { accounts: ids.length });
  return res.status(200).json(out);
}
