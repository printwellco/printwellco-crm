export default async function handler(req, res) {
  const page = '1654046221477905';
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ error: 'no token' });
  const r = await fetch('https://graph.facebook.com/v21.0/' + page + '/subscribed_apps?subscribed_fields=leadgen&access_token=' + token, { method: 'POST' });
  return res.status(200).json(await r.json());
}
