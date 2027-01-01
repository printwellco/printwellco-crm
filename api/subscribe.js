// Admin-only: subscribe the WhatsApp messaging accounts to this app's webhook.
// The token comes from the PAGE_ACCESS_TOKEN env var only.
// NOTE: the previous version of this file contained a hard-coded token literal
// in a public GitHub repo. That token must be treated as exposed and rotated
// in Meta before this version is deployed.
import { readSession, rateLimited, tooMany, audit } from './_lib.js';

export default async function handler(req, res) {
  const session = readSession(req);
  if (!session || session.role !== 'Admin' || session.preview) return res.status(403).json({ error: 'Admin access required.' });
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!token) return res.status(503).json({ error: 'PAGE_ACCESS_TOKEN is not configured on the server.' });
  if (rateLimited(req, 'subscribe:' + session.uid, 5, 60 * 60 * 1000)) return tooMany(res);
  const ids = String(process.env.WHATSAPP_ACCOUNT_IDS || '1815943886129889,1592386202620637').split(',').map(x => x.trim()).filter(Boolean);
  const out = {};
  for (const id of ids) {
    try {
      const r = await fetch('https://graph.facebook.com/v21.0/' + id + '/subscribed_apps', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
      });
      out[id] = { status: r.status, body: await r.json() };
    } catch (e) { out[id] = { error: 'request failed' }; }
  }
  await audit(req, session, 'subscribe_whatsapp', null, null, { accounts: ids.length });
  return res.status(200).json(out);
}
