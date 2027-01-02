// Admin-only: subscribe the Facebook Page to lead + messaging webhook events
// (leadgen, messages, messaging_postbacks) so Meta Instant Form leads and
// Facebook/Instagram chats flow into the CRM automatically. If META_IG_ID is
// configured, the linked Instagram account is subscribed too (messages,
// messaging_postbacks). Page/IG ids come from env so a wrong account cannot
// be baked into code. Webhook callback URLs are set in the Meta app dashboard:
// Page/IG -> /api/webhook, Lead Ads -> /api/leadgen (or /api/webhook).
import { readSession, rateLimited, tooMany, audit } from './_lib.js';
import { pageIdCandidates } from './_lead.js';

export default async function handler(req, res) {
  const session = readSession(req);
  if (!session || session.role !== 'Admin' || session.preview) return res.status(403).json({ error: 'Admin access required.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (rateLimited(req, 'subscribe-page:' + session.uid, 5, 60 * 60 * 1000)) return tooMany(res);
  const page = process.env.META_PAGE_ID;
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!page || !token) return res.status(503).json({ error: 'META_PAGE_ID / PAGE_ACCESS_TOKEN not configured on the server.' });

  const accRes = await fetch('https://graph.facebook.com/v21.0/me/accounts', {
    headers: { Authorization: 'Bearer ' + token },
  });
  const acc = await accRes.json().catch(() => ({}));
  // META_PAGE_ID may hold the profile id while /me/accounts returns the
  // real Page id (Print Well Co. alias pair in _lead.js): match either,
  // subscribe the REAL id Graph returned, never the env alias.
  const candidates = pageIdCandidates(page);
  const p = (acc.data || []).find(x => candidates.includes(String(x.id)) && x.access_token);
  if (!p) {
    await audit(req, session, 'subscribe_page', null, page, { ok: false, reason: 'page_not_in_token' });
    return res.status(502).json({ error: 'Page not found in token accounts. Check META_PAGE_ID, token and Leads Access.' });
  }
  const fields = 'leadgen,messages,messaging_postbacks';
  const r = await fetch('https://graph.facebook.com/v21.0/' + encodeURIComponent(p.id) +
    '/subscribed_apps?subscribed_fields=' + fields, {
    method: 'POST', headers: { Authorization: 'Bearer ' + p.access_token },
  });
  const body = await r.json().catch(() => ({}));
  const out = { page: { ok: r.ok, fields, body } };

  const igId = process.env.META_IG_ID;
  if (igId) {
    const ir = await fetch('https://graph.facebook.com/v21.0/' + encodeURIComponent(igId) +
      '/subscribed_apps?subscribed_fields=messages,messaging_postbacks', {
      method: 'POST', headers: { Authorization: 'Bearer ' + p.access_token },
    });
    out.instagram = { ok: ir.ok, fields: 'messages,messaging_postbacks', body: await ir.json().catch(() => ({})) };
  }
  await audit(req, session, 'subscribe_page', null, page,
    { ok: r.ok, fields, instagram: igId ? out.instagram.ok : 'not_configured' });
  if (!r.ok) return res.status(502).json({ error: 'Meta rejected the Page subscription. Check app review and Page permissions.', ...out });
  return res.status(200).json({ ok: true, ...out });
}
