// Admin-only: subscribe the Facebook Page to leadgen webhook events.
// Page id comes from META_PAGE_ID env so a wrong Page cannot be baked into code.
// (Previous code hard-coded a Page id that does not match the Print Well Co.
// Page id in business records — verify META_PAGE_ID before running this.)
import { readSession, rateLimited, tooMany, audit } from './_lib.js';

export default async function handler(req, res) {
  const session = readSession(req);
  if (!session || session.role !== 'Admin' || session.preview) return res.status(403).json({ error: 'Admin access required.' });
  if (rateLimited(req, 'subscribe-page:' + session.uid, 5, 60 * 60 * 1000)) return tooMany(res);
  const page = process.env.META_PAGE_ID;
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!page || !token) return res.status(503).json({ error: 'META_PAGE_ID / PAGE_ACCESS_TOKEN not configured on the server.' });
  const acc = await (await fetch('https://graph.facebook.com/v21.0/me/accounts', {
    headers: { Authorization: 'Bearer ' + token },
  })).json();
  const p = (acc.data || []).find(x => x.id === page);
  if (!p) return res.status(200).json({ error: 'Page not found in token accounts. Check META_PAGE_ID and Leads Access.' });
  const r = await fetch('https://graph.facebook.com/v21.0/' + page + '/subscribed_apps?subscribed_fields=leadgen', {
    method: 'POST', headers: { Authorization: 'Bearer ' + p.access_token },
  });
  const body = await r.json();
  await audit(req, session, 'subscribe_page_leadgen', null, page, { ok: r.ok });
  return res.status(200).json(body);
}
