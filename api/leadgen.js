export default async function handler(req, res) {
  if (req.method === 'GET') {
    if (req.query['hub.verify_token'] === process.env.VERIFY_TOKEN)
      return res.status(200).send(req.query['hub.challenge']);
    return res.status(403).send('bad token');
  }
  try {
    const entries = (req.body && req.body.entry) || [];
    for (const e of entries) for (const ch of (e.changes || [])) {
      if (ch.field !== 'leadgen') continue;
      const leadId = ch.value && ch.value.leadgen_id;
      if (!leadId || !process.env.PAGE_ACCESS_TOKEN) continue;
      const acc = await (await fetch('https://graph.facebook.com/v21.0/me/accounts?access_token=' + process.env.PAGE_ACCESS_TOKEN)).json();
      const pg = (acc.data || []).find(x => x.id === '1654046221477905');
      const tok = pg ? pg.access_token : process.env.PAGE_ACCESS_TOKEN;
      const r = await fetch('https://graph.facebook.com/v21.0/' + leadId + '?access_token=' + tok);
      const lead = await r.json();
      const f = {};
      (lead.field_data || []).forEach(x => f[x.name] = (x.values || [])[0] || '');
      await fetch(process.env.SUPABASE_URL + '/rest/v1/crm_leads', {
        method: 'POST',
        headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: f.full_name || f.name || '', phone: f.phone_number || '', email: f.email || '',
          platform: lead.platform || '', campaign: lead.campaign_name || '', form: lead.form_id || '',
          address: f.street_address || '', source: 'Meta', status: 'New', agent: 'Jasmeet', lead_date: new Date().toISOString().slice(0, 10) })
      });
    }
  } catch (e) {}
  return res.status(200).json({ ok: true });
}
