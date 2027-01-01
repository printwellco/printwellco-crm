// Admin-only backfill for Meta Instant Form leads that never reached the CRM
// (for example the 31 Dec "Print Well — Local Staff Hoodies" campaign leads).
// POST /api/meta-backfill {form_id:"..."}  -> imports that form's leads
// POST /api/meta-backfill {leadgen_ids:["...","..."]} -> imports listed leads
// Dedupe on source_lead_id makes re-running safe. Phone numbers are masked
// in the response; full details live only in the CRM behind login.
import { readSession, rateLimited, tooMany, audit } from './_lib.js';
import { fetchGraphLead, importMetaLead } from './_lead.js';

export default async function handler(req, res) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  if ((session.role !== 'Admin' || session.preview)) return res.status(403).json({ error: 'Admin access required.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (rateLimited(req, 'meta-backfill:' + session.uid, 10, 60 * 60 * 1000)) return tooMany(res);
  if (!process.env.PAGE_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'PAGE_ACCESS_TOKEN is not configured on the server.' });
  }
  const { form_id, leadgen_ids } = req.body || {};
  let leads = [];
  try {
    if (Array.isArray(leadgen_ids) && leadgen_ids.length) {
      for (const id of leadgen_ids.slice(0, 100)) {
        const lead = await fetchGraphLead(id);
        if (lead) leads.push(lead);
      }
    } else if (form_id && /^\d{5,25}$/.test(String(form_id))) {
      const fields = 'id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic,field_data';
      let url = 'https://graph.facebook.com/v21.0/' + encodeURIComponent(form_id) +
        '/leads?fields=' + fields + '&limit=100';
      for (let page = 0; page < 5 && url; page++) {
        const r = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.PAGE_ACCESS_TOKEN } });
        if (!r.ok) return res.status(502).json({ error: 'Meta lead fetch failed (HTTP ' + r.status + '). Check token and Leads Access.' });
        const j = await r.json();
        leads = leads.concat(j.data || []);
        url = j.paging && j.paging.next ? j.paging.next : null;
      }
    } else {
      return res.status(400).json({ error: 'Provide a numeric form_id or leadgen_ids.' });
    }
  } catch (e) {
    return res.status(502).json({ error: 'Meta lead fetch failed. Try again.' });
  }

  let inserted = 0, duplicates = 0, failed = 0;
  const detail = [];
  for (const lead of leads) {
    const r = await importMetaLead(lead);
    if (!r.ok) failed++;
    else if (r.inserted) inserted++;
    else duplicates++;
    detail.push({ leadgen_id: String(lead.id), inserted: !!r.inserted, duplicate: !!r.duplicate, phone: r.phone });
  }
  await audit(req, session, 'meta_backfill', 'crm_leads', null, { found: leads.length, inserted, duplicates, failed });
  return res.status(200).json({ ok: true, found: leads.length, inserted, duplicates, failed, detail });
}
