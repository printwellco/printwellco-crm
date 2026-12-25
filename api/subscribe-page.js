export default async function handler(req, res) {
  const page = '1654046221477905';
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ error: 'no token' });
  const acc = await (await fetch('https://graph.facebook.com/v21.0/me/accounts?access_token=' + token)).json();
  const p = (acc.data || []).find(x => x.id === page);
  if (!p) return res.status(200).json({ error: 'page not in accounts', accounts: (acc.data || []).map(x => x.id), detail: acc.error || null });
  const r = await fetch('https://graph.facebook.com/v21.0/' + page + '/subscribed_apps?subscribed_fields=leadgen&access_token=' + p.access_token, { method: 'POST' });
  return res.status(200).json(await r.json());
}
