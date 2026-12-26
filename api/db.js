export default async function handler(req, res) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!base || !key) return res.status(500).json({ error: 'db not configured' });
  const table = req.query.table;
  if (req.query.id !== undefined && !/^\d+$/.test(String(req.query.id))) return res.status(400).json({ error: 'bad id' });
  if (!['crm_users','crm_followups','crm_leads','crm_orders','crm_campaigns','crm_chats','crm_messages'].includes(table)) return res.status(400).json({ error: 'bad table' });
  const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  try {
    if (req.method === 'GET') {
      const r = await fetch(base + '/rest/v1/' + table + '?select=*&order=id.asc', { headers });
      return res.status(r.status).json(await r.json());
    }
    if (req.method === 'POST') {
      const r = await fetch(base + '/rest/v1/' + table, { method: 'POST', headers, body: JSON.stringify(req.body) });
      return res.status(r.status).json(await r.json());
    }
    if (req.method === 'PATCH') {
      const id = req.query.id;
      const r = await fetch(base + '/rest/v1/' + table + '?id=eq.' + id, { method: 'PATCH', headers, body: JSON.stringify(req.body) });
      return res.status(r.status).json(await r.json());
    }
    if (req.method === 'DELETE') {
      const id = req.query.id;
      const r = await fetch(base + '/rest/v1/' + table + '?id=eq.' + id, { method: 'DELETE', headers });
      return res.status(200).json({ ok: r.ok });
    }
    return res.status(405).json({ error: 'method' });
  } catch (e) { return res.status(500).json({ error: String(e) }); }
}
