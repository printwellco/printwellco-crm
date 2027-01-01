// GET /api/audit — admin-only, latest 200 audit entries (who did what, when).
// /api/reports rewrites here as ?reports=1 (Vercel Hobby 12-function cap):
// dispatched to api/_reports.js BEFORE the admin check, because agents use
// Reports too (own-leads export requests); _reports.js enforces its own
// session/role/approval rules on every action.
import { sb, readSession, dbConfig } from './_lib.js';
import reportsHandler from './_reports.js';
import { activityHandler } from './_activity.js';

export default async function handler(req, res) {
  if (req.query && req.query.reports === '1') return reportsHandler(req, res);
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  if (session.role !== 'Admin') return res.status(403).json({ error: 'Admin access required.' });
  // Unified admin activity timeline + recorded Kiara test preview.
  // Server-enforced Admin-only above; agents never receive this data.
  if (req.query && req.query.activity === '1') {
    if (session.preview && req.method !== 'GET') {
      return res.status(403).json({ error: 'Preview login is read-only.' });
    }
    try { return await activityHandler(req, res, session); }
    catch { return res.status(502).json({ error: 'Activity could not be loaded.' }); }
  }
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  const r = await sb('crm_audit_log?select=*&order=id.desc&limit=200');
  return res.status(r.status).json(r.body);
}
