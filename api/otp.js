export default async function handler(req, res) {
  const base = process.env.SUPABASE_URL || 'https://rinnciixskplvracswar.supabase.co', key = process.env.SUPABASE_ANON_KEY;
  const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  const { action, email, otp, newpass } = req.body || {};
  try {
    const r = await fetch(base + '/rest/v1/crm_users?email=eq.' + encodeURIComponent(email) + '&select=*', { headers });
    const users = await r.json();
    if (!Array.isArray(users) || !users.length) return res.status(404).json({ error: 'No account with this email' });
    const u = users[0];
    if (action === 'send') {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await fetch(base + '/rest/v1/crm_users?id=eq.' + u.id, { method: 'PATCH', headers, body: JSON.stringify({ otp: code, otp_expires: new Date(Date.now() + 10 * 60000).toISOString() }) });
      const phone = '91' + String(u.phone || '').replace(/\D/g, '').slice(-10);
      const wr = await fetch('https://graph.facebook.com/v21.0/' + process.env.PHONE_NUMBER_ID + '/messages', {
        method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body: 'Print Well Co. CRM password reset OTP: ' + code + ' (valid 10 minutes). Do not share.' } })
      });
      if (!wr.ok) return res.status(502).json({ error: 'OTP could not be sent. Ask admin to reset your password.' });
      return res.json({ ok: true, sentTo: 'WhatsApp ending ' + phone.slice(-4) });
    }
    if (action === 'verify') {
      if (!u.otp || u.otp !== otp || new Date(u.otp_expires) < new Date()) return res.status(400).json({ error: 'Invalid or expired OTP' });
      await fetch(base + '/rest/v1/crm_users?id=eq.' + u.id, { method: 'PATCH', headers, body: JSON.stringify({ otp: 'VERIFIED', otp_expires: new Date(Date.now() + 10 * 60000).toISOString() }) });
      return res.json({ ok: true });
    }
    if (action === 'reset') {
      if (u.otp !== 'VERIFIED' || new Date(u.otp_expires) < new Date()) return res.status(400).json({ error: 'OTP not verified' });
      await fetch(base + '/rest/v1/crm_users?id=eq.' + u.id, { method: 'PATCH', headers, body: JSON.stringify({ pass: newpass, otp: null }) });
      return res.json({ ok: true });
    }
    return res.status(400).json({ error: 'bad action' });
  } catch (e) { return res.status(500).json({ error: String(e) }); }
}
