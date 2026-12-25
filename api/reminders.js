export default async function handler(req, res) {
  const base = process.env.SUPABASE_URL, key = process.env.SUPABASE_ANON_KEY;
  const H = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const users = await (await fetch(base + '/rest/v1/crm_users?select=*', { headers: H })).json();
  const fus = await (await fetch(base + '/rest/v1/crm_followups?select=*&done=eq.false', { headers: H })).json();
  const now = Date.now(); let sent = 0;
  for (const f of (fus || [])) {
    const t = new Date(f.time).getTime();
    if (!t || t - now > 5 * 60 * 1000 || t - now < -30 * 60 * 1000) continue;
    
    const agent = (users || []).find(u => u.name === f.agent) || (users || []).find(u => u.role === 'Admin');
    const phone = agent && agent.phone ? '91' + String(agent.phone).replace(/\D/g, '').slice(-10) : null;
    if (!phone) continue;
    const r = await fetch('https://graph.facebook.com/v21.0/' + process.env.PHONE_NUMBER_ID + '/messages', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: 'text',
        text: { body: 'Follow-up Reminder (5 min): ' + f.name + '\n' + (f.note || '') + '\nTime: ' + f.time + '\nOpen CRM: https://printwellco-crm.vercel.app' } })
    });
    if (r.ok) { sent++;
      await fetch(base + '/rest/v1/crm_followups?id=eq.' + f.id, { method: 'PATCH', headers: H,
        body: JSON.stringify({ note: (f.note || '').replace(/ \[reminded:[^\]]*\]/,'') + ' [reminded:' + new Date().toISOString() + ']' }) });
    }
  }
  return res.status(200).json({ sent });
}
