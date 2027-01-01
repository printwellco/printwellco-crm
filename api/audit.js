// GET /api/audit — admin-only, latest 200 audit entries (who did what, when).
import { sb, readSession, dbConfig } from './_lib.js';

export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  if (session.role !== 'Admin') return res.status(403).json({ error: 'Admin access required.' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  const r = await sb('crm_audit_log?select=*&order=id.desc&limit=200');
  return res.status(r.status).json(r.body);
}
