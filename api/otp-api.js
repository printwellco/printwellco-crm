export default async function handler(req, res) {
  const base = process.env.SUPABASE_URL || 'https://rinnciixskplvracswar.supabase.co', key = process.env.SUPABASE_ANON_KEY;
  const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  const { action, email, otp, newpass } = req.body || {};
  try {
    const r = await fetch(base + '/rest/v1/crm_users?email=eq.' + encodeURIComponent(email) + '&select=*', { headers });
    const users = await r.json();
    if (!users.length) return res.status(404).json({ error: 'No account with this email' });
    const u = users[0];
    if (action === 'send') {
      const sr = await fetch(base + '/auth/v1/otp', { method: 'POST', headers, body: JSON.stringify({ email, create_user: true }) });
      if (!sr.ok) { const t = await sr.text(); return res.status(502).json({ error: 'OTP email could not be sent. Try again in a minute.' }); }
      return res.json({ ok: true, sentTo: email });
    }
    if (action === 'verify') {
      const vr = await fetch(base + '/auth/v1/verify', { method: 'POST', headers, body: JSON.stringify({ type: 'email', email, token: otp }) });
      if (!vr.ok) return res.status(400).json({ error: 'Invalid or expired OTP' });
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
